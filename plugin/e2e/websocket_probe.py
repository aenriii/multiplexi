"""Just enough of a websocket client to talk to the relay's sync socket in tests."""

import base64
import json
import os
import socket
import struct
from urllib.parse import urlparse


class Socket:
    def __init__(self, relay: str, pid: str):
        u = urlparse(relay)
        self.sock = socket.create_connection((u.hostname, u.port or 80), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /v1/p/{pid}/ws HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.sock.recv(1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise RuntimeError(head.decode(errors="replace"))

    def send(self, msg: dict) -> None:
        data = json.dumps(msg).encode()
        mask = os.urandom(4)
        n = len(data)
        head = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n))
        self.sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n: int) -> bytes:
        out = b""
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise ConnectionError("closed")
            out += chunk
        return out

    def recv(self) -> dict:
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(n)
            if b0 & 0x0F == 1:
                return json.loads(payload)
            if b0 & 0x0F == 8:
                raise ConnectionError("closed by relay")

    def wait(self, type_: str) -> dict:
        while (m := self.recv())["type"] != type_:
            pass
        return m

    def close(self) -> None:
        self.sock.close()


def welcome(relay: str, pid: str) -> dict:
    s = Socket(relay, pid)
    s.send({"type": "hello", "name": "e2e"})
    w = s.wait("welcome")
    s.close()
    return w


def command(relay: str, pid: str, op: str, **extra) -> dict:
    s = Socket(relay, pid)
    s.send({"type": "hello", "name": "e2e"})
    w = s.wait("welcome")
    s.send({"type": "cmd", "seq": w["state"]["seq"], "op": op, **extra})
    m = s.recv()
    while m["type"] not in ("state", "nack"):
        m = s.recv()
    s.close()
    return m
