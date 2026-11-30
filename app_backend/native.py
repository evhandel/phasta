"""Private backend -> native shell channel over stdout/stdin (protocol 1).

Secrets (refresh token) travel only over these pipes and are never written to stderr or the log.
"""
import json
import secrets
import sys
import threading

from app_core.community_auth import CommunityError

KEYCHAIN_TIMEOUT = 60  # the login keychain without an entitlement may wait for a system prompt response


class NativeChannel:
    def __init__(self, stream=None, timeout=KEYCHAIN_TIMEOUT):
        self.stream = stream or sys.stdout
        self.timeout = timeout
        self.write_lock = threading.Lock()
        self.lock = threading.Lock()
        self.pending = {}
        self.closed = False

    def emit(self, event):
        line = json.dumps(dict(event, protocol=1)) + "\n"
        with self.write_lock:
            self.stream.write(line)
            self.stream.flush()

    def keychain(self, operation, account, value=None):
        request = secrets.token_hex(16)
        done, slot = threading.Event(), {}
        with self.lock:
            if self.closed:
                raise CommunityError("Связка ключей macOS недоступна: приложение завершается.")
            self.pending[request] = (done, slot)
        try:
            event = {"event": "keychain", "request": request, "operation": operation, "account": account}
            if value is not None:
                event["value"] = value
            self.emit(event)
            if not done.wait(self.timeout):
                raise CommunityError("Связка ключей macOS не ответила.")
        finally:
            with self.lock:
                self.pending.pop(request, None)
        status = slot.get("status")
        if status != 0:
            raise CommunityError(f"Ошибка доступа к связке ключей macOS ({status})")
        return slot.get("value")

    def resolve(self, message):
        request, status, value = message.get("request"), message.get("status"), message.get("value")
        if not isinstance(request, str) or type(status) is not int or (value is not None and not isinstance(value, str)):
            return
        with self.lock:
            waiter = self.pending.get(request)
        if waiter:
            waiter[1].update(status=status, value=value)
            waiter[0].set()

    def close(self):
        with self.lock:
            self.closed = True
            waiters = list(self.pending.values())
        for done, slot in waiters:
            slot.setdefault("status", "closed")
            done.set()
