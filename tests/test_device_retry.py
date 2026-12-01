"""Transient MyChron errors, silent reconnects and orderly cancellation. Fake sockets only: no network or device."""
import errno
import json
from pathlib import Path
import struct
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import mychron as m
from app_core import device_service
from app_core.analysis_service import AnalysisService, DEVICE_KINDS
from app_core.jobs import Cancellation, Cancelled
from app_core.library import Library
from app_core.paths import Paths

HELLO_REPLY = m.frame(b"STCP", b"\0\0\0\0\x06\x09\0\0")
LIST = m.command(0x24, 2)


def header(request, size=0):
    body = bytearray(request[12:76])
    struct.pack_into("<I", body, 16, size)
    return m.frame(b"STCP", body)


def transfer_wire(request, data, chunk_size=m.CHUNK_DATA):
    chunks = [m.frame(b"STCP", struct.pack("<I", offset) + data[offset:offset + chunk_size])
              for offset in range(0, len(data), chunk_size)]
    return header(request) + header(request, len(data)) + b"".join(chunks)


def listing(files):
    text = "name,size,date\n" + "".join(f"{name},{len(data)},2026-11-01\n" for name, data in files.items())
    return transfer_wire(LIST, text.encode())


def read(name, data, chunk_size=m.CHUNK_DATA):
    return transfer_wire(m.command(2, 4, "1:/mem/" + name), data, chunk_size)


class FakeTCP:
    """Fragmented TCP stream; reset_after: bytes delivered before the peer resets the connection."""
    def __init__(self, wire, reset_after=None):
        self.wire = bytearray(wire)
        self.delivered = 0
        self.reset_after = reset_after
        self.sent = []
        self.closed = False

    def recv(self, count):
        if self.reset_after is not None and self.delivered >= self.reset_after:
            raise ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")
        count = min(count, 4096)
        if self.reset_after is not None:
            count = min(count, self.reset_after - self.delivered)
        result = bytes(self.wire[:count])
        del self.wire[:count]
        self.delivered += len(result)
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


class FakeUDP:
    """UDP keepalive socket that never gets a status: the device may not answer it."""
    def __init__(self, *args):
        self.closed = False

    def bind(self, address):
        pass

    def connect(self, address):
        pass

    def settimeout(self, value):
        pass

    def send(self, data):
        return len(data)

    def recv(self, size):
        time.sleep(.01)
        raise TimeoutError("timed out")

    def close(self):
        self.closed = True


class TransientClassificationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.log = m.RunLog(self.temp.name)
        self.addCleanup(self.log.close)
        self.client = m.Client("10.0.0.1", self.log, keepalive=False)

    def test_out_of_step_replies_are_transient(self):
        # 01.12.2026: a reply meant for another request right after a cut-off connection.
        self.client.tcp = FakeTCP(header(m.command(2, 4, "1:/mem/a_1.xrz")))
        with self.assertRaisesRegex(m.MyChronTransientError, "Первый заголовок не подтверждает запрошенную команду"):
            self.client.transfer(LIST, m.io.BytesIO())
        self.client.tcp = FakeTCP(b"")
        with self.assertRaisesRegex(m.MyChronTransientError, "закрыл соединение"):
            self.client.receive()
        self.client.tcp = FakeTCP(b"garbage-bytes-here")
        with self.assertRaisesRegex(m.MyChronTransientError, "Неизвестный заголовок кадра"):
            self.client.receive()

    def test_data_errors_are_not_transient(self):
        body = b"\0\0\0\0"
        self.client.tcp = FakeTCP(b"<hSTCP" + struct.pack("<I", 4) + b"\0>" + body + b"<STCP\x01\x00>")
        with self.assertRaisesRegex(m.MyChronError, "checksum") as caught:
            self.client.receive()
        self.assertNotIsInstance(caught.exception, m.MyChronTransientError)
        request = m.command(2, 4, "1:/mem/a_1.xrz")
        self.client.tcp = FakeTCP(header(request) + header(request, 8))
        with self.assertRaisesRegex(m.MyChronError, "Размер в списке") as caught:
            self.client.transfer(request, m.io.BytesIO(), expected_size=4)
        self.assertNotIsInstance(caught.exception, m.MyChronTransientError)

    def test_policy_denial_timeout_and_logic_errors_are_never_retried(self):
        transient = device_service.transient_error
        self.assertTrue(transient(ConnectionResetError(errno.ECONNRESET, "reset")))
        self.assertTrue(transient(BrokenPipeError(errno.EPIPE, "broken pipe")))
        self.assertTrue(transient(m.MyChronTransientError("Первый заголовок не подтверждает запрошенную команду")))
        for error in (OSError(errno.EHOSTUNREACH, "No route to host"), PermissionError(errno.EPERM, "denied"),
                      OSError(errno.EACCES, "denied"), TimeoutError("timed out"),
                      ConnectionRefusedError(errno.ECONNREFUSED, "refused"), ConnectionError("device disconnected"),
                      m.MyChronError("Истёк таймаут получения кадра"), ValueError("Неподдерживаемый формат записи")):
            self.assertFalse(transient(error), error)

    def test_checkpoint_stops_between_exchanges(self):
        request = m.command(2, 4, "1:/mem/a_1.xrz")
        data = b"x" * (m.CHUNK_DATA + 10)
        sock = self.client.tcp = FakeTCP(transfer_wire(request, data))
        calls = []

        def checkpoint():
            calls.append(1)
            if len(calls) == 3:  # Before the second block: the first reply was read in full.
                raise device_service.Stopped("Задание отменено")
        self.client.checkpoint = checkpoint
        out = m.io.BytesIO()
        with self.assertRaises(device_service.Stopped):
            self.client.transfer(request, out)
        self.assertEqual(out.getvalue(), data[:m.CHUNK_DATA])
        self.assertEqual(sock.sent, [request, m.frame(b"STCP", bytes(4))])


class RetryTests(unittest.TestCase):
    """execute() over the real Client and fake sockets: one TCP socket per connection attempt."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.stage = Path(self.temp.name)
        device_service.STOP.clear()
        self.addCleanup(device_service.STOP.clear)
        patcher = patch.object(device_service, "RETRY_DELAYS", (0, 0))
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_execute(self, sockets, **request):
        connections = iter(sockets)
        opened = []

        def connect(address, timeout, **options):
            sock = next(connections)
            opened.append(sock)
            return sock
        with patch.object(m.socket, "create_connection", side_effect=connect), \
                patch.object(m.socket, "socket", FakeUDP):
            result = device_service.execute({"stage": str(self.stage), "host": "10.0.0.1", **request})
        return result, opened

    def events(self):
        lines = next(self.stage.glob("device/*/events.jsonl")).read_text().splitlines()
        return [json.loads(line) for line in lines]

    def test_list_retries_after_a_reply_meant_for_another_connection(self):
        files = {"a_1.xrz": b"one"}
        stale = FakeTCP(HELLO_REPLY + header(m.command(2, 4, "1:/mem/a_9.xrz")))
        result, opened = self.run_execute([stale, FakeTCP(HELLO_REPLY + listing(files))], kind="list")
        self.assertEqual([row["name"] for row in result["sessions"]], ["a_1.xrz"])
        self.assertEqual(result["device_retries"],
                         ["MyChronTransientError: Первый заголовок не подтверждает запрошенную команду"])
        self.assertTrue(all(sock.closed for sock in opened))
        retry = [event for event in self.events() if event["event"] == "retry"]
        self.assertEqual([(event["attempt"], event["delay"]) for event in retry], [(1, 0)])

    def test_download_restarts_the_reset_recording_and_keeps_verified_ones(self):
        # Like 01.12.2026: the connection is reset a second into the transfer, after the first blocks.
        first, second = b"A" * 100, b"B" * (3 * 1000)
        files = {"a_1.xrz": first, "a_2.xrz": second}
        wire = HELLO_REPLY + listing(files) + read("a_1.xrz", first) + read("a_2.xrz", second, 1000)
        broken = FakeTCP(wire, reset_after=len(wire) - 1500)
        fresh = FakeTCP(HELLO_REPLY + listing(files) + read("a_2.xrz", second, 1000))
        result, opened = self.run_execute([broken, fresh], kind="download", names=["a_1.xrz", "a_2.xrz"])
        self.assertEqual([Path(path).read_bytes() for path in result["paths"]], [first, second])
        self.assertEqual(result["device_retries"], ["ConnectionResetError: [Errno 54] Connection reset by peer"])
        # The fresh connection lists again and reads only the interrupted recording, from the start.
        reads = [data for data in fresh.sent if data.startswith(b"<hSTNC") and b"1:/mem/" in data]
        self.assertEqual(reads, [m.command(2, 4, "1:/mem/a_2.xrz")])
        self.assertEqual(list(Path(result["paths"][0]).parent.glob("*.part")), [])
        progress = json.loads((self.stage / "download-progress.json").read_text())
        self.assertEqual((progress["downloaded"], progress["bytes_done"]), (2, len(first) + len(second)))
        self.assertEqual(progress["device_retries"], result["device_retries"])

    def test_gives_up_after_the_last_retry(self):
        sockets = [FakeTCP(HELLO_REPLY, reset_after=len(HELLO_REPLY)) for _ in range(3)]
        with self.assertRaises(ConnectionResetError):
            self.run_execute(sockets, kind="list")
        self.assertEqual(len([event for event in self.events() if event["event"] == "retry"]), 2)

    def test_no_retry_for_policy_denial_or_logic_errors(self):
        for error in (OSError(errno.EHOSTUNREACH, "No route to host"), TimeoutError("timed out")):
            with self.subTest(error=error), \
                    patch.object(m.socket, "create_connection", side_effect=error) as connect:
                with self.assertRaises(type(error)):
                    device_service.execute({"stage": str(self.stage), "host": "10.0.0.1", "kind": "list"})
                self.assertEqual(connect.call_count, 1)
        files = {"a_1.xrz": b"one"}
        with self.assertRaisesRegex(ValueError, "отсутствует в свежем списке"):
            self.run_execute([FakeTCP(HELLO_REPLY + listing(files))], kind="download", names=["a_7.xrz"])

    def test_stop_request_ends_before_connecting_and_during_the_retry_pause(self):
        device_service.STOP.set()
        with self.assertRaises(device_service.Stopped), \
                patch.object(m.socket, "create_connection") as connect:
            device_service.execute({"stage": str(self.stage), "host": "10.0.0.1", "kind": "list"})
        connect.assert_not_called()
        device_service.STOP.clear()

        class StopOnReset(FakeTCP):
            def recv(self, count):
                try:
                    return super().recv(count)
                except ConnectionResetError:
                    device_service.STOP.set()  # The job is cancelled while the connection breaks.
                    raise
        with self.assertRaises(device_service.Stopped):
            self.run_execute([StopOnReset(HELLO_REPLY, reset_after=len(HELLO_REPLY))], kind="list")

    def test_discovery_opens_no_new_connection_after_stop(self):
        device_service.STOP.set()
        wifi = ("en0", "10.0.0.2", m.ipaddress.IPv4Network("10.0.0.0/24"), ["10.0.0.1"])
        with patch.object(device_service, "wifi_network", return_value=wifi), \
                patch.object(m.socket, "create_connection") as connect, \
                self.assertRaises(device_service.Stopped):
            device_service.execute({"kind": "discovery"})
        connect.assert_not_called()


class WorkerSignalTests(unittest.TestCase):
    def test_sigterm_asks_the_device_worker_to_stop_instead_of_killing_it(self):
        import io
        import os
        import signal
        from app_backend import worker
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        previous = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        self.addCleanup(device_service.STOP.clear)
        device_service.STOP.clear()

        def execute(request):
            os.kill(os.getpid(), signal.SIGTERM)  # What AnalysisService does on cancel.
            return {"stopped": device_service.STOP.wait(2)}
        request = {"kind": "list", "stage": tmp.name, "data_dir": str(Path(tmp.name) / "library"), "host": "10.0.0.1"}
        with patch.object(device_service, "execute", side_effect=execute), \
                patch("sys.stdin", io.StringIO(json.dumps(request) + "\n")):
            self.assertEqual(worker.main(), 0)
        self.assertEqual(json.loads((Path(tmp.name) / "result.json").read_text()), {"stopped": True})


class DeviceSlotTests(unittest.TestCase):
    """AnalysisService: one device worker at a time, and a pause after a cancelled or failed one."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.library = Library(Paths(Path(self.tmp.name) / "library"))
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self.library.close)
        self.service = AnalysisService(self.library)

    def test_device_workers_never_overlap(self):
        self.assertEqual(DEVICE_KINDS, {"discovery", "list", "download"})
        active, overlaps = [], []

        def worker(request, cancel, on_progress=None, stage=None):
            active.append(request["kind"])
            if len(active) > 1:
                overlaps.append(list(active))
            time.sleep(.05)
            active.remove(request["kind"])
            return {}, None
        with patch.object(self.service, "_worker", side_effect=worker):
            threads = [threading.Thread(target=self.service.worker, args=({"kind": kind}, Cancellation()))
                       for kind in ("discovery", "list", "download", "list")]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
        self.assertEqual(overlaps, [])

    def test_pause_after_an_aborted_device_worker_but_not_for_analysis(self):
        calls = []

        def worker(request, cancel, on_progress=None, stage=None):
            calls.append((request["kind"], time.monotonic()))
            if request.get("fail"):
                raise Cancelled("Задание отменено")
            return {}, None
        with patch.object(self.service, "_worker", side_effect=worker), \
                patch("app_core.analysis_service.DEVICE_SETTLE_AFTER_ABORT", .3):
            self.service.worker({"kind": "list"}, Cancellation())
            self.service.worker({"kind": "list"}, Cancellation())
            self.assertLess(calls[1][1] - calls[0][1], .2)  # A clean end needs no pause.
            with self.assertRaises(Cancelled):
                self.service.worker({"kind": "discovery", "fail": True}, Cancellation())
            aborted = time.monotonic()
            self.service.worker({"kind": "analyze"}, Cancellation())
            self.assertLess(calls[-1][1] - aborted, .2)  # Analysis does not touch the device.
            self.service.worker({"kind": "list"}, Cancellation())
            self.assertGreaterEqual(calls[-1][1] - aborted, .29)
            # A cancelled job does not keep waiting for the pause.
            self.service.device_ready_at = time.monotonic() + 5
            cancel = Cancellation()
            cancel.event.set()
            with self.assertRaises(Cancelled):
                self.service.worker({"kind": "list"}, cancel)


if __name__ == "__main__":
    unittest.main()
