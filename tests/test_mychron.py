# SPDX-License-Identifier: GPL-3.0-or-later
import contextlib
import errno
import io
import ipaddress
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch
import zlib

import mychron as m


def header(request, size=0):
    body = bytearray(request[12:76])
    struct.pack_into("<I", body, 16, size)
    return m.frame(b"STCP", body)


def transfer_wire(request, data, chunk_size=m.CHUNK_DATA):
    chunks = [m.frame(b"STCP", struct.pack("<I", offset) + data[offset:offset + chunk_size])
              for offset in range(0, len(data), chunk_size)]
    return header(request) + header(request, len(data)) + b"".join(chunks)


class FakeSocket:
    """Fragmented TCP stream, with outgoing bytes recorded independently."""
    def __init__(self, wire=b"", fragment=17):
        self.wire = bytearray(wire)
        self.sent = []
        self.fragment = fragment
        self.closed = False

    def recv(self, count):
        count = min(count, self.fragment)
        result = bytes(self.wire[:count])
        del self.wire[:count]
        return result

    def sendall(self, data):
        self.sent.append(data)

    def settimeout(self, value):
        pass

    def getsockname(self):
        return ("10.0.0.2", 10000)

    def getpeername(self):
        return ("10.0.0.1", 2000)

    def close(self):
        self.closed = True


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.log = m.RunLog(self.temp.name)
        self.addCleanup(self.log.close)
        self.client = m.Client("10.0.0.1", self.log, keepalive=False)

    def feed(self, wire, fragment=17):
        self.client.tcp = FakeSocket(wire, fragment)
        return self.client.tcp

    def test_hello_matches_published_capture(self):
        self.assertEqual(m.HELLO.hex(), "3c685354435008000000003e00000000060800003c535443500e003e")

    def test_multichunk_fragmented_transfer_and_ack_offsets(self):
        data = bytes(range(256)) * 1319  # 337,664 B, the published transfer size.
        request = m.command(2, 4, "0:/tkk/al.ria")
        sock = self.feed(transfer_wire(request, data), fragment=127)
        out = io.BytesIO()
        result = self.client.transfer(request, out, expected_size=len(data))
        self.assertEqual(out.getvalue(), data)
        self.assertEqual(result["bytes"], 337664)
        self.assertEqual([struct.unpack("<I", msg[12:16])[0] for msg in sock.sent[1:]],
                         [0, 65472, 130944, 196416, 261888, 327360])
        self.assertFalse(sock.wire)

    def test_transfer_reports_verified_bytes_of_current_file(self):
        data = bytes(range(256)) * 600  # 153,600 bytes: three blocks.
        request = m.command(2, 4, "1:/mem/a_1.xrz")
        sock = self.feed(transfer_wire(request, data), fragment=4096)
        seen = []
        self.client.transfer(request, io.BytesIO(), expected_size=len(data),
                             on_bytes=lambda received, total: seen.append((received, total)))
        self.assertEqual(seen, [(0, 153600), (65472, 153600), (130944, 153600), (153600, 153600)])
        # The callback adds no commands: only the request and offset acknowledgements.
        self.assertEqual(len(sock.sent), 1 + 3)

    def test_trailer_split_across_reads(self):
        self.feed(m.frame(b"STCP", b"one") + m.frame(b"STCP", b"two"), fragment=1)
        self.assertEqual(self.client.receive(), b"one")
        self.assertEqual(self.client.receive(), b"two")

    def test_bad_checksum(self):
        wire = bytearray(m.frame(b"STCP", b"payload"))
        wire[-3] ^= 1
        self.feed(wire)
        with self.assertRaisesRegex(m.MyChronError, "checksum"):
            self.client.receive()

    def test_missing_trailer_fails(self):
        self.feed(m.frame(b"STCP", b"payload")[:-8])
        with self.assertRaisesRegex(m.MyChronError, "закрыл"):
            self.client.receive()

    def test_large_frame_rejected_before_reading_body(self):
        self.feed(b"<hSTCP" + struct.pack("<I", m.MAX_FRAME + 1) + b"\0>")
        with self.assertRaisesRegex(m.MyChronError, "Неожиданный кадр"):
            self.client.receive()

    def test_wrong_chunk_offset(self):
        request = m.command(0x24, 2)
        self.feed(header(request) + header(request, 5) + m.frame(b"STCP", struct.pack("<I", 2) + b"hello"))
        with self.assertRaisesRegex(m.MyChronError, "Смещение"):
            self.client.transfer(request, io.BytesIO())

    def test_empty_chunk(self):
        request = m.command(0x24, 2)
        self.feed(header(request) + header(request, 5) + m.frame(b"STCP", bytes(4)))
        with self.assertRaisesRegex(m.MyChronError, "Пустой"):
            self.client.transfer(request, io.BytesIO())

    def test_oversized_chunk(self):
        request = m.command(0x24, 2)
        self.feed(header(request) + header(request, 3) + m.frame(b"STCP", bytes(4) + b"hello"))
        with self.assertRaisesRegex(m.MyChronError, "выходит"):
            self.client.transfer(request, io.BytesIO())

    def test_listing_size_mismatch(self):
        request = m.command(0x24, 2)
        sock = self.feed(transfer_wire(request, b"abc"))
        with self.assertRaisesRegex(m.MyChronError, "Размер в списке"):
            self.client.transfer(request, io.BytesIO(), expected_size=4)
        self.assertEqual(sock.sent, [request])

    def test_wrong_command_echo(self):
        self.feed(header(m.command(0x24, 2)))
        with self.assertRaisesRegex(m.MyChronError, "не подтверждает"):
            self.client.transfer(m.command(2, 4, "1:/mem/a_1.xrz"), io.BytesIO())

    def test_partial_download_never_published(self):
        request = m.command(2, 4, "1:/mem/a_1.xrz")
        self.feed(header(request) + header(request, 8) + m.frame(b"STCP", bytes(4) + b"half"))
        with self.assertRaises(m.MyChronError), contextlib.redirect_stdout(io.StringIO()):
            m.download(self.client, {"name": "a_1.xrz", "size": "8"}, self.log)
        self.assertFalse((self.log.path / "downloads/a_1.xrz").exists())
        self.assertEqual((self.log.path / "downloads/a_1.xrz.part").read_bytes(), b"half")

    def test_info_never_sends_clock(self):
        request = m.command(0x10, 1, arg=0x40)
        sock = self.feed(transfer_wire(request, b"hardware=test"))
        with contextlib.redirect_stdout(io.StringIO()):
            m.show_info(self.client, self.log)
        self.assertEqual(sock.sent, [request, m.frame(b"STCP", bytes(4))])

    def test_bad_hello_closes_socket(self):
        sock = FakeSocket(m.frame(b"STCP", bytes(8)))
        with patch.object(m.socket, "create_connection", return_value=sock):
            with self.assertRaisesRegex(m.MyChronError, "HELLO"):
                with self.client:
                    pass
        self.assertTrue(sock.closed)

    def test_cli_download_original_and_xrk(self):
        xrk = b"<hCNF " + bytes(range(256)) * 300
        xrz = zlib.compress(xrk)
        listing = f'name,size,date,hour,nlap,best,track_name\r\na_1.xrz,{len(xrz)},27/10/2026,12:00,5,49.21,"Track, A"\r\n'.encode()
        wire = (m.frame(b"STCP", b"\0\0\0\0\x06\x09\0\0")
                + transfer_wire(m.command(0x24, 2), listing)
                + transfer_wire(m.command(2, 4, "1:/mem/a_1.xrz"), xrz))
        sock = FakeSocket(wire)
        output = Path(self.temp.name) / "cli"
        with patch.object(m.socket, "create_connection", return_value=sock), contextlib.redirect_stdout(io.StringIO()):
            code = m.main(["--no-keepalive", "--output", str(output), "get", "a_1.xrz"])
        self.assertEqual(code, 0)
        run = next(output.iterdir())
        self.assertEqual((run / "downloads/a_1.xrz").read_bytes(), xrz)
        self.assertEqual((run / "downloads/a_1.xrk").read_bytes(), xrk)
        self.assertEqual(json.loads((run / "sessions.json").read_text())[0]["track_name"], "Track, A")
        self.assertTrue(sock.closed)
        # No STCP clock frames (68 B), writes or delete commands.
        commands = [struct.unpack("<HH", packet[20:24]) for packet in sock.sent if packet[2:6] == b"STNC"]
        self.assertEqual(commands, [(0x24, 2), (2, 4)])
        self.assertTrue(all(len(packet[12:-8]) in (4, 8, 64) for packet in sock.sent))

    def test_mixed_listing_can_download_hrz_without_conversion(self):
        original = b"unknown HRZ content: preserve exactly\x00\xff"
        listing = (f"name,size,date,nlap,track_name,\r\n"
                   f"a_0252.xrz,2069903,25/10/2026,9,Pomposa K2,\r\n"
                   f"a_0202.hrz,{len(original)},24/09/2026,0,,\r\n").encode()
        wire = (m.frame(b"STCP", b"\0\0\0\0\x06\x09\0\0")
                + transfer_wire(m.command(0x24, 2), listing)
                + transfer_wire(m.command(2, 4, "1:/mem/a_0202.hrz"), original))
        output = Path(self.temp.name) / "mixed"
        with patch.object(m.socket, "create_connection", return_value=FakeSocket(wire)), contextlib.redirect_stdout(io.StringIO()):
            code = m.main(["--no-keepalive", "--output", str(output), "get", "a_0202.hrz"])
        self.assertEqual(code, 0)
        run = next(output.iterdir())
        self.assertEqual((run / "downloads/a_0202.hrz").read_bytes(), original)
        self.assertEqual(len(list((run / "downloads").iterdir())), 1)
        self.assertEqual(len(json.loads((run / "sessions.json").read_text())), 2)
        meta = json.loads((run / "a_0202.hrz.json").read_text())
        self.assertEqual(meta["original"]["bytes"], len(original))
        self.assertFalse(meta["telemetry_parsed"])


class DiscoveryTests(unittest.TestCase):
    def test_wifi_detection_static_address_and_hex_mask(self):
        outputs = ["Hardware Port: Wi-Fi\nDevice: en7\nEthernet Address: aa:bb\n",
                   "en7: flags=8863\n\tinet 10.0.2.10 netmask 0xffff0000 broadcast 10.0.255.255\n",
                   "", "? (10.0.0.1) at aa:bb on en7 ifscope [ethernet]\n"]
        with patch.object(m.sys, "platform", "darwin"), patch.object(m, "system_output", side_effect=outputs):
            interface, address, network, candidates = m.wifi_network()
        self.assertEqual((interface, address, str(network)), ("en7", "10.0.2.10", "10.0.0.0/16"))
        self.assertIn("10.0.0.1", candidates)

    def test_link_local_address_explains_dhcp_failure(self):
        with patch.object(m.sys, "platform", "darwin"), patch.object(m, "system_output", return_value="inet 169.254.1.2 netmask 0xffff0000"):
            with self.assertRaisesRegex(m.MyChronError, "DHCP"):
                m.wifi_network("en0")

    def test_targets_stay_on_link_and_skip_self(self):
        network = ipaddress.IPv4Network("10.0.0.0/16")
        priority, rest, sweep = m.discovery_targets("10.0.2.10", network,
            ["10.0.0.1", "8.8.8.8", "10.0.2.10", "10.0.255.255", "invalid", "10.0.0.1"])
        self.assertEqual(priority, ["10.0.0.1", "10.0.2.1"])
        self.assertEqual(str(sweep), "10.0.2.0/24")
        self.assertEqual(len(rest), 252)
        self.assertNotIn("10.0.2.10", rest)
        self.assertTrue(all(ipaddress.IPv4Address(ip) in network for ip in priority + rest))

    def test_full_targets_cover_actual_subnet(self):
        network = ipaddress.IPv4Network("10.0.0.0/23")
        priority, rest, sweep = m.discovery_targets("10.0.1.20", network, [], full=True)
        self.assertEqual(sweep, network)
        self.assertEqual(len(set(priority + rest)), 509)
        self.assertIn("10.0.0.255", rest)

    def test_valid_hello_and_source_binding(self):
        sock = FakeSocket(m.frame(b"STCP", b"\0\0\0\0\x06\x09\0\0"))
        with patch.object(m.socket, "create_connection", return_value=sock) as connect:
            result = m.probe_candidate("10.0.0.1", "10.0.0.2", 0.7)
        self.assertEqual(result["status"], "aim_hello")
        connect.assert_called_once_with(("10.0.0.1", 2000), 0.7, source_address=("10.0.0.2", 0))
        self.assertTrue(sock.closed)
        self.assertEqual(sock.sent, [m.HELLO])

    def test_open_tcp_is_not_mistaken_for_aim(self):
        sock = FakeSocket(b"HTTP/1.1 400 Bad Request")
        with patch.object(m.socket, "create_connection", return_value=sock):
            result = m.probe_candidate("10.0.0.1", "10.0.0.2", 0.7)
        self.assertEqual(result["status"], "tcp_open_unconfirmed")
        with patch.object(m.socket, "create_connection", side_effect=ConnectionRefusedError):
            self.assertIsNone(m.probe_candidate("10.0.0.1", "10.0.0.2", 0.7))

    def test_cli_discovery_stops_on_gateway_and_saves_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            wifi = ("en0", "10.0.0.2", ipaddress.IPv4Network("10.0.0.0/16"), ["10.0.0.1"])
            with patch.object(m, "wifi_network", return_value=wifi), patch.object(m, "probe_candidate", return_value={"host": "10.0.0.1", "status": "aim_hello"}) as probe, contextlib.redirect_stdout(io.StringIO()) as output:
                code = m.main(["--output", tmp, "discover"])
            self.assertEqual(code, 0)
            self.assertEqual(probe.call_count, 1)
            self.assertIn("--host 10.0.0.1 download", output.getvalue())
            saved = json.loads(next(Path(tmp).glob("*/discovery.json")).read_text())
            self.assertEqual(saved[0]["status"], "aim_hello")


    def test_probe_reports_connect_errno_for_local_network_check(self):
        errors = []
        denied = OSError(errno.EHOSTUNREACH, "No route to host")
        with patch.object(m.socket, "create_connection", side_effect=denied):
            self.assertIsNone(m.probe_candidate("10.0.0.1", "10.0.0.2", 0.7, errors))
        with patch.object(m.socket, "create_connection", side_effect=TimeoutError("timed out")):
            self.assertIsNone(m.probe_candidate("10.0.0.3", "10.0.0.2", 0.7, errors))
        self.assertEqual(errors, [errno.EHOSTUNREACH, None])


class LocalNetworkDiscoveryTests(unittest.TestCase):
    """Fake sockets: "Local Network" denied != device not found. No network or device needed."""
    wifi = ("en0", "10.0.0.2", ipaddress.IPv4Network("10.0.0.0/24"), ["10.0.0.1"])

    def discover(self, side_effect, full=False):
        from app_core import device_service
        calls = []

        def connect(address, timeout, **options):
            calls.append(address[0])
            return side_effect(address[0])
        with patch.object(device_service, "wifi_network", return_value=self.wifi), \
                patch.object(m.socket, "create_connection", side_effect=connect):
            return device_service.execute({"kind": "discovery", "full": full}), calls

    def test_policy_denial_on_every_address_is_reported_separately_and_stops_early(self):
        def denied(host):
            raise OSError(errno.EHOSTUNREACH, "No route to host")
        result, calls = self.discover(denied)
        self.assertEqual(result["devices"], [])
        self.assertIs(result["local_network_denied"], True)
        # The /24 scan is not run to the end: after the first batch it is clear everything is rejected.
        self.assertLess(len(calls), 100)

    def test_eperm_is_also_policy_denial(self):
        def denied(host):
            raise PermissionError(errno.EPERM, "Operation not permitted")
        result, _ = self.discover(denied)
        self.assertIs(result.get("local_network_denied"), True)

    def test_timeouts_and_refusals_mean_not_found(self):
        def absent(host):
            if host.endswith(".1"):
                raise ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
            raise TimeoutError("timed out")
        result, calls = self.discover(absent)
        self.assertEqual(result["devices"], [])
        self.assertNotIn("local_network_denied", result)
        self.assertEqual(len(calls), 253)  # An ordinary "not found": the whole /24 minus itself.

    def test_mixed_errors_are_not_reported_as_denied(self):
        def mixed(host):
            if host == "10.0.0.1":
                raise TimeoutError("timed out")
            raise OSError(errno.EHOSTUNREACH, "No route to host")
        result, _ = self.discover(mixed)
        self.assertNotIn("local_network_denied", result)

    def test_found_device_wins_over_denied_attempts(self):
        def gateway(host):
            if host == "10.0.0.1":
                return FakeSocket(m.frame(b"STCP", b"\0\0\0\0\x06\x09\0\0"))
            raise OSError(errno.EHOSTUNREACH, "No route to host")
        result, calls = self.discover(gateway)
        self.assertEqual([item["host"] for item in result["devices"]], ["10.0.0.1"])
        self.assertNotIn("local_network_denied", result)
        self.assertEqual(calls, ["10.0.0.1"])


class FileTests(unittest.TestCase):
    def test_csv_spacing_prefix_and_empty_list(self):
        self.assertEqual(m.parse_sessions(b"\0\0\0\0name, size, date\r\n"), [])
        rows = m.parse_sessions(b"name, size, date\r\na_1.xrz, 20, 27/10/2026\r\n")
        self.assertEqual(rows[0]["size"], "20")

    def test_unsafe_names_and_write_opcodes_rejected(self):
        for name in ("../a.xrz", "a/b.xrz", "a\x00.xrz", "a" * 40 + ".xrz",
                     "../a.hrz", "a\\b.hrz", "a.hrz\n", "a..hrz", "a.hrz/other"):
            with self.subTest(name=name), self.assertRaises(m.MyChronError):
                m.safe_name(name)
        with self.assertRaises(m.MyChronError):
            m.command(1, 4, "0:/lgo.N/splash.bmp")

    def test_extension_does_not_determine_filename_safety(self):
        for name in ("a_0202.hrz", "a_0202.HRZ", "a_1.bin", "a_0252.xrz"):
            with self.subTest(name=name):
                self.assertEqual(m.safe_name(name), name)

    def test_zlib_levels_wrappers_and_invalid_streams(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, target = Path(tmp) / "a.xrz", Path(tmp) / "a.xrk"
            xrk = b"<hCNF " + b"0123456789" * 100000
            for level in (0, 1, 6, 9):
                with self.subTest(level=level):
                    source.write_bytes(b"wrapper" + zlib.compress(xrk, level))
                    meta = m.inflate_file(source, target)
                    self.assertEqual(target.read_bytes(), xrk)
                    self.assertEqual(meta["zlib_offset"], 7)
                    with self.assertRaisesRegex(m.MyChronError, "уже существует"):
                        m.inflate_file(source, target)
                    self.assertEqual(target.read_bytes(), xrk)
                    target.unlink()
            for broken in (zlib.compress(xrk)[:-1], zlib.compress(xrk) + b"junk", zlib.compress(b"not XRK")):
                with self.subTest(broken=broken[:10]):
                    source.write_bytes(broken)
                    with self.assertRaises(m.MyChronError):
                        m.inflate_file(source, target)
                    self.assertFalse(target.exists())
                    self.assertEqual(source.read_bytes(), broken)

    def test_inflated_size_limit(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(m, "MAX_INFLATED", 100):
            source, target = Path(tmp) / "a.xrz", Path(tmp) / "a.xrk"
            source.write_bytes(zlib.compress(b"<hCNF " + b"x" * 1000))
            with self.assertRaises(m.MyChronError):
                m.inflate_file(source, target)
            self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
