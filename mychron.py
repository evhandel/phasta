#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Protocol/codec adapted from Copyright (C) 2026 TheAngryRaven.
# Local read-only prototype and validation additions, 2026-10-27.
"""Offline, standard-library MyChron downloader. See README.md and THIRD_PARTY.md.

MyChron 6 compatibility is UNVERIFIED. No clock, configuration or delete writes.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import datetime as dt
import hashlib
import io
import ipaddress
import json
import math
from pathlib import Path
import re
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib

MAX_FRAME = 1024 * 1024
MAX_TRANSFER = 256 * 1024 * 1024
MAX_INFLATED = 1024 * 1024 * 1024
CHUNK_DATA = 65472


class MyChronError(Exception):
    pass


class MyChronTransientError(MyChronError):
    """The connection dropped or the device answered out of step with this request.

    Seen on a MyChron 6 right after another connection was closed or cut off: a reply that
    belongs to the previous connection, or a reset in the first second. A fresh connection
    after a short pause works, so the app retries these (app_core/device_service.py)."""


def frame(tag, payload):
    return (b"<h" + tag + struct.pack("<I", len(payload)) + b"\0>" + payload
            + b"<" + tag + struct.pack("<H", sum(payload) & 0xffff) + b">")


def command(op, sub, path=None, arg=0):
    # Explicit allowlist: READ, LIST and read-only INFO only.
    if (op, sub) not in ((2, 4), (0x24, 2), (0x10, 1)):
        raise MyChronError("Команда записи запрещена")
    body = bytearray(64)
    struct.pack_into("<HH", body, 8, op, sub)
    struct.pack_into("<I", body, 16, arg)
    body[24] = 1
    if path is not None:
        encoded = path.encode("ascii")
        if not encoded or len(encoded) > 31 or b"\0" in encoded:
            raise MyChronError("Путь должен занимать 1–31 ASCII-байт")
        body[32:32 + len(encoded)] = encoded
    return frame(b"STNC", body)


HELLO = frame(b"STCP", b"\0\0\0\0\x06\x08\0\0")


class RunLog:
    def __init__(self, root):
        root = Path(root)
        root.mkdir(parents=True, exist_ok=True)
        name = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
        self.path = root / name
        self.path.mkdir()
        self.lock = threading.Lock()
        self.events = (self.path / "events.jsonl").open("x", encoding="utf-8")
        self.rx = (self.path / "tcp-rx.bin").open("xb")
        self.tx = (self.path / "tcp-tx.bin").open("xb")

    def event(self, event, **data):
        with self.lock:
            self.events.write(json.dumps({"utc": dt.datetime.now(dt.timezone.utc).isoformat(),
                                          "event": event, **data}, ensure_ascii=False) + "\n")
            self.events.flush()

    def wire(self, direction, data):
        out = self.rx if direction == "rx" else self.tx
        out.write(data)
        out.flush()

    def json(self, name, value):
        (self.path / name).write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n",
                                      encoding="utf-8")

    def close(self):
        for stream in (self.events, self.rx, self.tx):
            stream.close()


class Client:
    def __init__(self, host, log, timeout=10, keepalive=True, port=2000, udp_port=36002,
                 source_ip=None, checkpoint=None):
        self.host, self.port, self.udp_port = host, port, udp_port
        self.log, self.timeout, self.keepalive = log, timeout, keepalive
        self.tcp = self.udp = self.worker = None
        self.stop = threading.Event()
        self.last_status = None
        self.source_ip = source_ip
        # checkpoint() runs between complete request/reply exchanges and may raise to stop
        # cleanly: the device never sees the socket vanish in the middle of a reply.
        self.checkpoint = checkpoint

    def __enter__(self):
        try:
            self.log.event("connect", host=self.host, port=self.port)
            options = {"source_address": (self.source_ip, 0)} if self.source_ip else {}
            self.tcp = socket.create_connection((self.host, self.port), self.timeout, **options)
            self.log.event("connected", local=self.tcp.getsockname(), peer=self.tcp.getpeername())
            self.send(HELLO)
            reply = self.receive()
            if len(reply) != 8 or reply[4:6] != b"\x06\x09":
                raise MyChronTransientError(f"Неизвестный HELLO: {reply.hex()}")
            if self.keepalive:
                self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                self.udp.bind((self.tcp.getsockname()[0], 0))
                self.udp.connect((self.host, self.udp_port))
                self.udp.settimeout(0.8)
                self.worker = threading.Thread(target=self._keepalive, daemon=True)
                self.worker.start()
            return self
        except BaseException:
            self.close()
            raise

    def __exit__(self, *args):
        self.close()

    def close(self):
        self.stop.set()
        if self.worker:
            self.worker.join(timeout=2)
        for sock in (self.tcp, self.udp):
            if sock:
                sock.close()
        self.tcp = self.udp = None

    def _keepalive(self):
        misses = 0
        while not self.stop.is_set():
            try:
                self.udp.send(b"aim-ka")
                data = self.udp.recv(4096)
                self.last_status = data
                (self.log.path / "udp-status.bin").write_bytes(data)
                self.log.event("udp_status", size=len(data))
                misses = 0
            except OSError as exc:
                misses += 1
                self.log.event("udp_miss", count=misses, error=str(exc))
                # UDP may differ on MyChron 6. TCP deadlines remain authoritative.
            self.stop.wait(1)

    def send(self, data):
        self.tcp.settimeout(self.timeout)
        self.log.wire("tx", data)
        self.tcp.sendall(data)

    def _exact(self, size, deadline):
        data = bytearray()
        while len(data) < size:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise MyChronError("Истёк таймаут получения кадра")
            self.tcp.settimeout(remaining)
            block = self.tcp.recv(size - len(data))
            if not block:
                raise MyChronTransientError("Прибор закрыл соединение до завершения ответа")
            self.log.wire("rx", block)
            data.extend(block)
        return bytes(data)

    def receive(self):
        deadline = time.monotonic() + self.timeout
        header = self._exact(12, deadline)
        if header[:2] != b"<h" or header[11:] != b">":
            # Out of step with the stream (for example the tail of a previous reply): not data corruption.
            raise MyChronTransientError(f"Неизвестный заголовок кадра: {header.hex()}")
        tag, size = header[2:6], struct.unpack_from("<I", header, 6)[0]
        if tag != b"STCP" or size > MAX_FRAME:
            raise MyChronError(f"Неожиданный кадр: tag={tag!r}, size={size}")
        body = self._exact(size, deadline)
        trailer = self._exact(8, deadline)
        expected = b"<" + tag + struct.pack("<H", sum(body) & 0xffff) + b">"
        if trailer != expected:
            raise MyChronError("Повреждён кадр: неверный trailer/checksum")
        self.log.event("frame", tag=tag.decode("ascii"), size=size)
        return body

    def transfer(self, request, output, expected_size=None, progress=False, on_bytes=None):
        # on_bytes(received, total) is called after the header and after each verified
        # block; read-only, the device gets the same offset acknowledgements.
        if self.checkpoint:
            self.checkpoint()
        self.send(request)
        h1 = self.receive()
        if len(h1) != 64 or h1[8:12] != request[20:24]:
            # A reply to some other request: the device is still answering a previous connection.
            raise MyChronTransientError("Первый заголовок не подтверждает запрошенную команду")
        h2 = self.receive()
        if len(h2) != 64:
            raise MyChronTransientError(f"Неизвестный заголовок передачи: {len(h2)} байт")
        total = struct.unpack_from("<I", h2, 16)[0]
        if total > MAX_TRANSFER:
            raise MyChronError(f"Размер {total} превышает лимит {MAX_TRANSFER}")
        self.log.event("transfer", total=total, listing_size=expected_size)
        if expected_size is not None and total != expected_size:
            raise MyChronError(f"Размер в списке ({expected_size}) != заголовку ({total}); скачайте свежий список")
        offset = 0
        digest = hashlib.sha256()
        last_report = 0
        if on_bytes:
            on_bytes(0, total)
        while offset < total:
            if self.checkpoint:
                self.checkpoint()
            self.send(frame(b"STCP", struct.pack("<I", offset)))
            chunk = self.receive()
            if len(chunk) < 5:
                raise MyChronError("Пустой или короткий блок данных")
            position = struct.unpack_from("<I", chunk)[0]
            payload = chunk[4:]
            if position != offset:
                raise MyChronError(f"Смещение блока {position}, ожидалось {offset}")
            if len(payload) > CHUNK_DATA or offset + len(payload) > total:
                raise MyChronError("Блок выходит за объявленный размер передачи")
            output.write(payload)
            digest.update(payload)
            offset += len(payload)
            if on_bytes:
                on_bytes(offset, total)
            if progress and (time.monotonic() - last_report > 0.5 or offset == total):
                print(f"\r  {offset:,} / {total:,} байт ({100 * offset / total:.0f}%)", end="", flush=True)
                last_report = time.monotonic()
        if progress and total:
            print()
        return {"bytes": offset, "sha256": digest.hexdigest()}

    def sessions(self):
        out = io.BytesIO()
        self.transfer(command(0x24, 2), out)
        raw = out.getvalue()
        (self.log.path / "sessions.raw").write_bytes(raw)
        rows = parse_sessions(raw)
        self.log.json("sessions.json", rows)
        return rows


def parse_sessions(raw):
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("latin1")
    match = re.search(r"name\s*,\s*size\s*,", text[:256], re.IGNORECASE)
    if not match:
        raise MyChronError("Не найден CSV-заголовок name,size; ответ сохранён в sessions.raw")
    reader = csv.DictReader(io.StringIO(text[match.start():].rstrip("\x00")), skipinitialspace=True)
    reader.fieldnames = [field.strip().lower() for field in reader.fieldnames]
    rows = list(reader)
    for row in rows:
        if None in row or any(value is None for value in row.values()):
            raise MyChronError("Неизвестная структура CSV; см. sessions.raw")
        row.update({key: value.strip() for key, value in row.items()})
        safe_name(row.get("name", ""))
        if not row.get("size", "").isascii() or not row["size"].isdigit():
            raise MyChronError(f"Неизвестный размер файла: {row.get('size')!r}")
    return rows


def safe_name(name):
    # Transport safety is independent of telemetry format. Real MyChron lists
    # mix .xrz and .hrz; unknown extensions must not block all other sessions.
    # Keep a single ASCII basename, with no traversal, separators or controls.
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8}", name):
        raise MyChronError(f"Неожиданное имя заезда: {name!r}")
    # Also enforce the command's remote path limit before sending anything.
    command(2, 4, "1:/mem/" + name)
    return name


def show_sessions(rows):
    print(f"Заездов: {len(rows)}")
    for index, row in enumerate(rows, 1):
        print(f"{index:>3}. {row['name']:<18} {row['size']:>10} байт  "
              f"{row.get('date', '')} {row.get('hour', '')}  "
              f"круги: {row.get('nlap') or '?'}  лучшее: {row.get('best') or '?'}  "
              f"{row.get('track_name', '')}")


def inflate_file(source, target):
    """Only accept a complete zlib stream producing the observed XRK signature.

    Search a small prefix for a wrapper, preserving all original XRZ bytes.
    Bound inflated size and reject trailing data rather than silently losing it.
    """
    if target.exists():
        raise MyChronError(f"XRK уже существует; оригинал XRZ сохранён: {target}")
    with source.open("rb") as stream:
        prefix = stream.read(64)
    candidates = [i for i in range(len(prefix) - 1)
                  if prefix[i] & 0x0f == 8 and prefix[i] >> 4 <= 7
                  and (prefix[i] * 256 + prefix[i + 1]) % 31 == 0
                  and not prefix[i + 1] & 0x20]
    partial = target.with_suffix(target.suffix + ".part")
    for offset in candidates:
        decoder = zlib.decompressobj()
        size, signature = 0, b""
        digest = hashlib.sha256()
        try:
            with source.open("rb") as src, partial.open("wb") as dst:
                src.seek(offset)
                while True:
                    block = src.read(65536)
                    if not block:
                        break
                    pending = block
                    while pending:
                        result = decoder.decompress(pending, min(1024 * 1024, MAX_INFLATED - size + 1))
                        pending = decoder.unconsumed_tail
                        size += len(result)
                        if size > MAX_INFLATED:
                            raise MyChronError("Распакованный файл превышает лимит 1 GiB")
                        signature = (signature + result[:6])[:6]
                        dst.write(result)
                        digest.update(result)
                    if decoder.eof:
                        if decoder.unused_data or src.read(1):
                            raise MyChronError("После zlib-потока есть неизвестные данные")
                        break
                if not decoder.eof or not signature.startswith(b"<hCNF"):
                    raise MyChronError("Неполный zlib-поток или неизвестная сигнатура XRK")
            partial.rename(target)
            return {"bytes": size, "sha256": digest.hexdigest(), "zlib_offset": offset}
        except (zlib.error, MyChronError):
            partial.unlink(missing_ok=True)
    raise MyChronError("Не удалось подтвердить формат XRK; оригинал XRZ сохранён")


def download(client, row, log, raw_only=False):
    name = safe_name(row["name"])
    directory = log.path / "downloads"
    directory.mkdir(exist_ok=True)
    target = directory / name
    partial = directory / (name + ".part")
    if target.exists() or partial.exists():
        raise MyChronError(f"Файл уже существует: {target}")
    print(f"Скачиваю {name}")
    with partial.open("xb") as out:
        meta = client.transfer(command(2, 4, "1:/mem/" + name), out,
                               expected_size=int(row["size"]), progress=True)
    if not meta["bytes"]:
        raise MyChronError("Пустой файл заезда; оставлен как .part")
    partial.rename(target)
    manifest = {"remote_path": "1:/mem/" + name, "listing": row, "original": meta,
                "checks": ["frame_checksum", "chunk_offsets", "transfer_size", "listing_size"],
                "telemetry_parsed": False}
    log.json(name + ".json", manifest)
    print(f"Оригинал: {target.resolve()}")
    if name.lower().endswith(".xrz") and not raw_only:
        xrk = target.with_suffix(".xrk")
        manifest["xrk"] = inflate_file(target, xrk)
        log.json(name + ".json", manifest)
        print(f"Распакован: {xrk.resolve()}")
    elif not raw_only and not name.lower().endswith(".xrk"):
        print(f"Формат {target.suffix} пока не разбирается; оригинал сохранён без преобразования.")
    print(f"SHA-256 оригинала: {meta['sha256']}")


def show_info(client, log):
    # Never send the 68-byte clock frame used by upstream device_info().
    # Some firmware may wait for it and time out; LIST doesn't use this handshake.
    print("Чтение info без установки часов; прошивка может не поддерживать такой запрос.")
    out = io.BytesIO()
    client.transfer(command(0x10, 1, arg=0x40), out)
    raw = out.getvalue()
    (log.path / "info.raw").write_bytes(raw)
    strings = [m.decode("ascii") for m in re.findall(rb"[\x20-\x7e]{8,}", raw)]
    log.json("info-strings.json", strings)
    print("Текстовые фрагменты ответа (поля модели/прошивки пока не интерпретируются):")
    for value in strings:
        print("  " + value)


def system_output(*args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=5, check=False)
    return result.stdout if result.returncode == 0 else ""


def wifi_network(interface=None):
    if sys.platform != "darwin":
        raise MyChronError("Автоопределение сети пока поддерживается только на macOS")
    if interface is None:
        ports = system_output("/usr/sbin/networksetup", "-listallhardwareports")
        for block in ports.split("\n\n"):
            if re.search(r"Wi-Fi|AirPort", block, re.IGNORECASE):
                match = re.search(r"Device:\s*(\S+)", block)
                if match:
                    interface = match.group(1)
                    break
    if not interface or not re.fullmatch(r"[a-z]+[0-9]+", interface):
        raise MyChronError("Не найден Wi-Fi-интерфейс. Выполни networksetup -listallhardwareports; затем discover --interface en0 (подставь свой Device)")
    config = system_output("/sbin/ifconfig", interface)
    match = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)\s+netmask\s+(0x[0-9a-fA-F]+|[\d.]+)", config)
    if not match:
        raise MyChronError(f"У {interface} нет IPv4. Подключись к Wi-Fi MyChron и дождись выдачи адреса")
    address, mask = match.groups()
    if mask.startswith("0x"):
        mask = str(ipaddress.IPv4Address(int(mask, 16)))
    network = ipaddress.IPv4Network(f"{address}/{mask}", strict=False)
    ip = ipaddress.IPv4Address(address)
    if ip.is_link_local:
        raise MyChronError(f"Mac получил {address}: DHCP не выдал адрес. Поиск не определит подсеть прибора; переподключи Wi-Fi/перезапусти MyChron. Резервная ручная настройка описана в README.md")
    if ip.is_loopback or ip.is_unspecified or network.prefixlen < 16:
        raise MyChronError(f"Необычная сеть {network}; автоматическое сканирование ограничено подсетями /16 и меньше")
    router = system_output("/usr/sbin/ipconfig", "getoption", interface, "router")
    neighbors = system_output("/usr/sbin/arp", "-an", "-i", interface)
    candidates = re.findall(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", router + "\n" + neighbors)
    # Include the subnet's first host even when DHCP didn't supply a router.
    candidates.append(str(network.network_address + 1))
    return interface, address, network, candidates


def discovery_targets(address, network, candidates, full=False):
    local = ipaddress.IPv4Address(address)
    # A /16 is common on these APs. First try router/ARP and the Mac's /24,
    # clearly disclose that wider on-link addresses need --full.
    sweep = network if full or network.prefixlen >= 24 else ipaddress.IPv4Network(f"{address}/24", strict=False)
    priority = []
    for value in candidates + [str(sweep.network_address + 1)]:
        try:
            ip = ipaddress.IPv4Address(value)
        except ValueError:
            continue
        if ip in network and ip != local and ip not in (network.network_address, network.broadcast_address) and str(ip) not in priority:
            priority.append(str(ip))
    rest = [str(ip) for ip in sweep.hosts() if ip != local and str(ip) not in priority]
    return priority, rest, sweep


class DiscoveryTrace:
    """One isolated trace per candidate; no interleaved TCP files across threads."""
    def __init__(self):
        self.connected = False
        self.rx = bytearray()

    def event(self, event, **data):
        if event == "connected":
            self.connected = True

    def wire(self, direction, data):
        if direction == "rx":
            self.rx.extend(data[:max(0, 512 - len(self.rx))])


def probe_candidate(host, source_ip, timeout, errors=None):
    """errors is an optional list: the errno of every failed TCP connect attempt
    is appended to it (None for a timeout). The app uses it to tell a macOS
    "Local Network" denial (instant EHOSTUNREACH on all addresses) from "not found"."""
    trace = DiscoveryTrace()
    try:
        with Client(host, trace, timeout=timeout, keepalive=False, source_ip=source_ip):
            return {"host": host, "status": "aim_hello", "reply_hex": trace.rx.hex()}
    except (OSError, MyChronError) as exc:
        if trace.connected:
            return {"host": host, "status": "tcp_open_unconfirmed", "error": str(exc),
                    "reply_hex": trace.rx.hex()}
        if errors is not None:
            errors.append(getattr(exc, "errno", None))
        return None


def discover(args, log):
    interface, address, network, candidates = wifi_network(args.interface)
    priority, rest, sweep = discovery_targets(address, network, candidates, args.full)
    print(f"Wi-Fi: {interface}, IP Mac: {address}, подсеть: {network}", flush=True)
    print(f"Поиск TCP :2000 с проверкой AiM HELLO; диапазон {sweep} + шлюз/ARP.", flush=True)
    if sweep != network:
        print("Это быстрый поиск части подсети. Если не найдётся — запусти discover --full.")
    log.event("discovery", interface=interface, address=address, network=str(network), sweep=str(sweep))
    results = []
    checked = 0
    total = len(priority) + len(rest)
    start = time.monotonic()

    def record(result):
        nonlocal checked
        checked += 1
        if result:
            results.append(result)
            log.event("candidate", **result)
            log.json("discovery.json", results)
            if result["status"] == "aim_hello":
                print(f"\nНайден прибор с протоколом AiM: {result['host']} (модель ещё не определена)", flush=True)
                print(f"  /opt/homebrew/bin/python3 mychron.py --host {result['host']} download", flush=True)
            else:
                print(f"\n{result['host']}: порт 2000 открыт, но AiM HELLO не подтверждён", flush=True)

    # Routers and known neighbors are cheap to try first. The usual AP case
    # stops immediately, without sweeping 65k addresses on a /16 network.
    for host in priority:
        record(probe_candidate(host, address, args.scan_timeout))
        if not args.full and results and results[-1]["status"] == "aim_hello":
            break
    else:
        # Submit only a bounded batch, so a /16 doesn't enqueue 65k futures.
        with ThreadPoolExecutor(max_workers=32) as pool:
            for offset in range(0, len(rest), 64):
                futures = [pool.submit(probe_candidate, host, address, args.scan_timeout)
                           for host in rest[offset:offset + 64]]
                for future in as_completed(futures):
                    record(future.result())
                print(f"\rПроверено {checked}/{total}, {time.monotonic() - start:.0f} с", end="", flush=True)
                if not args.full and any(item["status"] == "aim_hello" for item in results):
                    break
        print()
    log.json("discovery.json", results)
    found = [item for item in results if item["status"] == "aim_hello"]
    if found:
        print("\nКоманда скачивания (из папки проекта):")
        for item in found:
            print(f"  /opt/homebrew/bin/python3 mychron.py --host {item['host']} download")
        return 0
    print("MyChron не подтверждён. Проверь подключение к его Wi-Fi и закрой другие клиенты.")
    print("Если сеть верная, повтори: discover --full --scan-timeout 2")
    print("Отсутствие ответа не исключает прибор: он может быть занят или использовать другой протокол.")
    return 1


def positive_timeout(value):
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("таймаут должен быть положительным конечным числом")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(description="MyChron: чтение заездов по Wi-Fi (MyChron 6 ещё не проверен)")
    parser.add_argument("--host", default="10.0.0.1", help="IPv4 из меню прибора (по умолчанию 10.0.0.1)")
    parser.add_argument("--timeout", type=positive_timeout, default=10, help="таймаут одного кадра, секунды")
    parser.add_argument("--no-keepalive", action="store_true", help="диагностика без UDP aim-ka")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent / "runs")
    parser.add_argument("--raw-only", action="store_true", help="сохранить оригинал, не распаковывать XRZ")
    sub = parser.add_subparsers(dest="action", required=True)
    scan = sub.add_parser("discover", help="найти MyChron в подключённой Wi-Fi-сети macOS")
    scan.add_argument("--interface", help="интерфейс Wi-Fi, например en0; обычно определяется автоматически")
    scan.add_argument("--full", action="store_true", help="проверить всю Wi-Fi-подсеть (до /16); может занять несколько минут")
    scan.add_argument("--scan-timeout", type=positive_timeout, default=0.7, help="таймаут подключения/кадра на адрес, секунды")
    sub.add_parser("probe", help="проверить TCP HELLO и UDP; без запроса списка")
    sub.add_parser("list", help="получить список заездов и сохранить JSON")
    sub.add_parser("download", help="показать список и предложить выбрать заезд")
    get = sub.add_parser("get", help="скачать заезд по имени из актуального списка")
    get.add_argument("name")
    sub.add_parser("all", help="скачать все заезды последовательно")
    sub.add_parser("info", help="экспериментальное чтение сведений без синхронизации часов")
    args = parser.parse_args(argv)
    try:
        ipaddress.IPv4Address(args.host)
        if args.action == "get":
            safe_name(args.name)
    except (ValueError, MyChronError) as exc:
        parser.error(str(exc))
    log = RunLog(args.output)
    print(f"Журнал и файлы: {log.path.resolve()}", flush=True)
    log.event("start", action=args.action, host=args.host, version="prototype-1", clock_sync=False)
    try:
        if args.action == "discover":
            return discover(args, log)
        with Client(args.host, log, timeout=args.timeout, keepalive=not args.no_keepalive) as client:
            if args.action == "probe":
                print(f"TCP {args.host}:2000: HELLO подтверждён; IP Mac: {client.tcp.getsockname()[0]}")
                if not args.no_keepalive:
                    deadline = time.monotonic() + 2.5
                    while client.last_status is None and time.monotonic() < deadline:
                        time.sleep(0.1)
                    print(f"UDP: ответ {len(client.last_status)} байт" if client.last_status is not None
                          else "UDP: ответа нет; это ещё не доказывает недоступность чтения по TCP")
            elif args.action == "info":
                show_info(client, log)
            else:
                rows = client.sessions()
                show_sessions(rows)
                if args.action == "list":
                    return 0
                selected = rows
                if args.action == "get":
                    selected = [row for row in rows if row["name"] == args.name]
                    if not selected:
                        raise MyChronError("Имя не найдено в актуальном списке прибора")
                elif args.action == "download" and rows:
                    value = input("Номер заезда для скачивания (Enter — выход): ").strip()
                    if not value:
                        return 0
                    if not value.isascii() or not value.isdigit() or not 1 <= int(value) <= len(rows):
                        raise MyChronError("Неверный номер заезда; запустите download ещё раз")
                    selected = [rows[int(value) - 1]]
                for row in selected:
                    download(client, row, log, raw_only=args.raw_only)
        log.event("success")
        return 0
    except (MyChronError, OSError, EOFError, ValueError, subprocess.TimeoutExpired) as exc:
        log.event("error", type=type(exc).__name__, message=str(exc))
        print(f"\nОшибка: {exc}\nЖурнал: {log.path.resolve()}\n"
              "Проверь Wi-Fi и IP из меню прибора, закрой Race Studio и другие клиенты.\n"
              "При таймауте info попробуй list: info может требовать синхронизации часов, которую мы не отправляем.\n"
              "При зависании выключи/включи MyChron, подключись заново и повтори команду.", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        log.event("cancelled")
        if args.action == "discover":
            print("\nПоиск остановлен. Найденные адреса сохранены в discovery.json в папке журнала.", file=sys.stderr)
        else:
            print("\nОстановлено. Незавершённые загрузки остаются с расширением .part.", file=sys.stderr)
        return 130
    finally:
        log.close()


if __name__ == "__main__":
    sys.exit(main())
