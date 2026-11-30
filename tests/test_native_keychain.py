"""Refresh-token bridge backend -> Swift shell (KeychainStore.swift) over private stdin/stdout."""
import http.client
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from app_backend.native import NativeChannel
from app_core.community_auth import CommunityError, DriverAuth, KeychainItem, MemoryStore

ROOT = Path(__file__).resolve().parent.parent


class FakeShell(io.StringIO):
    """Answers keychain events like the shell: stores values by account."""

    def __init__(self, status=0, silent=False):
        super().__init__()
        self.channel, self.items, self.status, self.silent, self.events = None, {}, status, silent, []

    def write(self, line):
        event = json.loads(line)
        self.events.append(event)
        if event.get("event") == "keychain" and not self.silent:
            threading.Thread(target=self.reply, args=(event,), daemon=True).start()
        return len(line)

    def reply(self, event):
        account, value = event["account"], None
        if self.status == 0:
            if event["operation"] == "write":
                self.items[account] = event["value"]
            elif event["operation"] == "delete":
                self.items.pop(account, None)
            else:
                value = self.items.get(account)
        self.channel.resolve({"command": "keychain_result", "request": event["request"],
                              "status": self.status, **({"value": value} if value is not None else {})})


def channel_with(shell, timeout=2):
    channel = NativeChannel(shell, timeout=timeout)
    shell.channel = channel
    return channel


class NativeChannelTests(unittest.TestCase):
    def test_round_trip_through_shell(self):
        shell = FakeShell()
        item = KeychainItem(channel_with(shell), "issuer|client|aud")
        self.assertIsNone(item.read())
        item.write("refresh-1")
        self.assertEqual(item.read(), "refresh-1")
        item.delete()
        self.assertIsNone(item.read())
        self.assertTrue(all(e["protocol"] == 1 and len(e["request"]) == 32 for e in shell.events))
        self.assertEqual([("value" in e) for e in shell.events], [False, True, False, False, False])

    def test_security_error_is_reported_without_secret(self):
        shell = FakeShell(status=-25293)
        item = KeychainItem(channel_with(shell), "account")
        with self.assertRaises(CommunityError) as raised:
            item.write("secret-refresh")
        self.assertIn("-25293", str(raised.exception))
        self.assertNotIn("secret-refresh", str(raised.exception))

    def test_timeout_and_close_release_waiters(self):
        with self.assertRaises(CommunityError):
            KeychainItem(channel_with(FakeShell(silent=True), timeout=.05), "a").read()
        channel = channel_with(FakeShell(silent=True), timeout=30)
        errors = []
        waiter = threading.Thread(target=lambda: self.capture(errors, channel))
        waiter.start()
        deadline = time.monotonic() + 2
        while not channel.pending and time.monotonic() < deadline:
            time.sleep(.01)
        channel.close()
        waiter.join(2)
        self.assertFalse(waiter.is_alive())
        self.assertIsInstance(errors[0], CommunityError)
        with self.assertRaises(CommunityError):
            channel.keychain("read", "a")

    @staticmethod
    def capture(errors, channel):
        try:
            channel.keychain("read", "a")
        except CommunityError as exc:
            errors.append(exc)

    def test_stale_or_malformed_replies_are_ignored(self):
        channel = channel_with(FakeShell(silent=True), timeout=.05)
        channel.resolve({"request": "0" * 32, "status": 0})
        channel.resolve({"request": None, "status": "0"})
        self.assertEqual(channel.pending, {})

    def test_driver_auth_store_selection(self):
        bridge = channel_with(FakeShell())
        native = DriverAuth("https://tenant.invalid", "client", keychain=bridge, audience="aud")
        self.assertIsInstance(native.store, KeychainItem)
        self.assertEqual(native.store.account, "https://tenant.invalid|client|aud")
        self.assertIsInstance(DriverAuth("https://tenant.invalid", "client").store, MemoryStore)
        self.assertIsNone(DriverAuth.from_domain("", "").store)


class BackendProtocolTests(unittest.TestCase):
    def test_backend_asks_shell_for_refresh_token(self):
        with tempfile.TemporaryDirectory() as data:
            env = dict(os.environ, LAPSCOPE_DATA_DIR=data, PYTHONPATH=str(ROOT))
            for key in ("AUTH0_DOMAIN", "AUTH0_CLIENT_ID", "PHASTA_API_URL"):
                env.pop(key, None)
            process = subprocess.Popen([sys.executable, "-m", "app_backend", "--data-dir", data], cwd=ROOT, env=env,
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            try:
                token = "a" * 64
                process.stdin.write(json.dumps({"protocol": 1, "token": token, "parent_pid": os.getpid(), "keychain": 1}) + "\n")
                process.stdin.flush()
                port = json.loads(process.stdout.readline())["port"]
                result = {}

                def call():
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
                    connection.request("GET", "/api/v1/community/auth", headers={"Cookie": "lapscope_session=" + token})
                    response = connection.getresponse()
                    result.update(status=response.status, body=json.loads(response.read()))
                    connection.close()
                request = threading.Thread(target=call)
                request.start()
                event = json.loads(process.stdout.readline())
                self.assertEqual((event["protocol"], event["event"], event["operation"]), (1, "keychain", "read"))
                self.assertNotIn("value", event)
                process.stdin.write(json.dumps({"command": "keychain_result", "request": event["request"], "status": 0}) + "\n")
                process.stdin.flush()
                request.join(20)
                self.assertEqual(result["status"], 200)
                self.assertFalse(result["body"]["authenticated"])
            finally:
                process.stdin.close()
                process.wait(10)
                process.stdout.close()

    def test_native_apple_sheet_round_trip(self):
        """apple_native: 1 -> the backend asks for the Apple sheet; cancellation arrives as a sign-in error without an exchange."""
        import queue
        with tempfile.TemporaryDirectory() as data:
            env = dict(os.environ, LAPSCOPE_DATA_DIR=data, PYTHONPATH=str(ROOT))
            for key in ("AUTH0_DOMAIN", "AUTH0_CLIENT_ID", "PHASTA_API_URL"):
                env.pop(key, None)
            process = subprocess.Popen([sys.executable, "-m", "app_backend", "--data-dir", data], cwd=ROOT, env=env,
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            try:
                # There is no embedded community-public.json in the sources: enable Apple via a local setting.
                Path(data, "community.json").write_text(json.dumps({"apple_enabled": True}))
                token = "b" * 64
                process.stdin.write(json.dumps({"protocol": 1, "token": token, "parent_pid": os.getpid(),
                                                "keychain": 1, "apple_native": 1}) + "\n")
                process.stdin.flush()
                port = json.loads(process.stdout.readline())["port"]
                events = queue.Queue()

                def shell():
                    # The shell answers Keychain with "empty" and hands Apple events to the test.
                    for line in process.stdout:
                        event = json.loads(line)
                        if event.get("event") == "keychain":
                            process.stdin.write(json.dumps({"command": "keychain_result", "request": event["request"],
                                                            "status": 0}) + "\n")
                            process.stdin.flush()
                        else:
                            events.put(event)
                threading.Thread(target=shell, daemon=True).start()

                def call(method, path, body=None):
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
                    payload = json.dumps(body).encode() if body is not None else None
                    connection.request(method, "/api/v1/community/" + path, body=payload,
                                       headers={"Cookie": "lapscope_session=" + token, "Content-Type": "application/json"})
                    response = connection.getresponse()
                    result = (response.status, json.loads(response.read()))
                    connection.close()
                    return result

                status, body = call("GET", "auth")
                self.assertEqual(status, 200)
                self.assertEqual(body["providers"][0], "apple")
                self.assertTrue(body["native_apple"])
                self.assertEqual(call("POST", "login", {})[1], {"pending": True})
                shown = events.get(timeout=10)
                self.assertEqual((shown["event"], shown["show"]), ("apple_signin", True))
                process.stdin.write(json.dumps({"command": "apple_result", "attempt": shown["attempt"], "error": "canceled"}) + "\n")
                process.stdin.flush()
                closed = events.get(timeout=10)
                self.assertEqual((closed["event"], closed["show"], closed["attempt"]), ("apple_signin", False, shown["attempt"]))
                status, body = call("GET", "auth")
                self.assertFalse(body["authenticated"])
                self.assertIn("Вход отменён", body["error"])
            finally:
                process.stdin.close()
                process.wait(10)
                process.stdout.close()


if __name__ == "__main__":
    unittest.main()
