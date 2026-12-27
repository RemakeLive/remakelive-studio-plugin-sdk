#!/usr/bin/env python3
"""Simulate the TikTools process host against the compiled Perry plugin."""

from __future__ import annotations

import json
import os
import socket
import struct
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BIN = ROOT / "dist" / "perry-process-plugin"
PROTOCOL = 1
MAX_FRAME = 16 * 1024 * 1024


def encode_frame(value: object) -> bytes:
    payload = json.dumps(value, separators=(",", ":")).encode("utf-8")
    if len(payload) > MAX_FRAME:
        raise RuntimeError("frame too large")
    return struct.pack("<I", len(payload)) + payload


def read_exact(stream, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf)) if hasattr(stream, "read") else stream.recv(size - len(buf))
        if not chunk:
            raise RuntimeError(f"short read: wanted {size}, got {len(buf)}")
        buf.extend(chunk)
    return bytes(buf)


def read_frame(stream) -> object:
    header = read_exact(stream, 4)
    (length,) = struct.unpack("<I", header)
    if length > MAX_FRAME:
        raise RuntimeError("frame too large")
    payload = read_exact(stream, length)
    return json.loads(payload.decode("utf-8"))


class HostCallServer:
    def __init__(self) -> None:
        self.token = "perry-example-token"
        self.calls: list[object] = []
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(1)
        self.addr = f"127.0.0.1:{self._sock.getsockname()[1]}"
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        conn, _ = self._sock.accept()
        conn.settimeout(10)
        try:
            handshake = read_frame(conn)
            if handshake != self.token:
                raise RuntimeError(f"bad handshake: {handshake!r}")
            while True:
                try:
                    request = read_frame(conn)
                except RuntimeError:
                    break
                self.calls.append(request)
                if not isinstance(request, dict):
                    break
                response = {
                    "protocolVersion": PROTOCOL,
                    "id": request.get("id"),
                    "ok": True,
                    "result": {"status": "ok", "method": request.get("payload", {}).get("method")},
                }
                conn.sendall(encode_frame(response))
        finally:
            conn.close()

    def close(self) -> None:
        self._sock.close()


def request(call_id: str, payload: object) -> dict:
    return {
        "protocolVersion": PROTOCOL,
        "id": call_id,
        "method": "call",
        "payload": payload,
    }


def expect(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def main() -> int:
    binary = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_BIN
    expect(binary.is_file(), f"missing plugin binary: {binary}")

    manifest = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
    expect(manifest["runtime"] == "process", "manifest runtime must be process")
    expect(manifest["entry"] == "dist/perry-process-plugin", "manifest entry must name the binary")
    expect(manifest["protocolVersion"] == PROTOCOL, "manifest protocolVersion must be 1")

    host = HostCallServer()
    env = {
        "PATH": os.environ.get("PATH", ""),
        "TIKTOOLS_PLUGIN_ID": "perry.example",
        "TIKTOOLS_PLUGIN_VERSION": "0.1.0",
        "TIKTOOLS_PLUGIN_DIRECTORY": str(ROOT),
        "TIKTOOLS_PLUGIN_DATA_DIR": str(ROOT / "dist" / "data"),
        "TIKTOOLS_PLUGIN_STORAGE_FILE": str(ROOT / "dist" / "data" / "storage.json"),
        "TIKTOOLS_PLUGIN_CAPABILITIES": "host.call,events.enrich",
        "TIKTOOLS_PLUGIN_PERMISSIONS": "",
        "TIKTOOLS_PLUGIN_HOST_CALL_ADDR": host.addr,
        "TIKTOOLS_PLUGIN_HOST_CALL_TOKEN": host.token,
    }
    child = subprocess.Popen(
        [str(binary)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    assert child.stdin is not None and child.stdout is not None and child.stderr is not None

    def call(call_id: str, payload: object) -> dict:
        child.stdin.write(encode_frame(request(call_id, payload)))
        child.stdin.flush()
        response = read_frame(child.stdout)
        expect(isinstance(response, dict), "response must be an object")
        assert isinstance(response, dict)
        expect(response.get("protocolVersion") == PROTOCOL, f"protocol mismatch: {response}")
        expect(response.get("id") == call_id, f"id mismatch: {response}")
        expect(response.get("ok") is True, f"call failed: {response}")
        return response

    try:
        hello = call(
            "1",
            {
                "type": "action",
                "action": {"typeId": "perry.hello", "config": {"message": "Hello from the Perry plugin"}},
                "event": {},
            },
        )
        expect(
            hello["result"]["summary"] == "Hello from the Perry plugin (perry.example)",
            f"unexpected hello result: {hello}",
        )

        poll = call("2", {"type": "poll"})
        expect(poll["result"] == {"events": [], "logs": []}, f"unexpected poll result: {poll}")

        enrich = call(
            "3",
            {
                "type": "enrich",
                "request": {
                    "processorId": "perry.annotate",
                    "event": {"data": {"comment": "hola"}},
                },
            },
        )
        expect(
            enrich["result"]["annotations"]["perry"]["commentLength"] == 4,
            f"unexpected enrich result: {enrich}",
        )

        event = call("4", {"type": "event", "event": {"topic": "live.chat", "data": {}}})
        expect(event["result"] == {}, f"unexpected event result: {event}")

        status = call(
            "5",
            {"type": "action", "action": {"typeId": "perry.host-status", "config": {}}, "event": {}},
        )
        expect(status["result"]["result"]["status"] == "ok", f"host.call failed: {status}")
        expect(len(host.calls) == 1, f"expected one host.call, got {host.calls}")
        host_call = host.calls[0]
        expect(isinstance(host_call, dict), "host.call frame must be an object")
        assert isinstance(host_call, dict)
        expect(host_call.get("method") == "host.call", f"unexpected reverse method: {host_call}")
        expect(
            host_call.get("payload", {}).get("method") == "remote.host.status",
            f"unexpected host method: {host_call}",
        )

        child.stdin.close()
        exit_code = child.wait(timeout=10)
        stderr = child.stderr.read().decode("utf-8", errors="replace")
        expect(exit_code == 0, f"plugin exited {exit_code}: {stderr}")
        expect("perry process plugin perry.example" in stderr, f"missing stderr ready log: {stderr}")
        expect("observed event live.chat" in stderr, f"missing event log: {stderr}")
        leftover = child.stdout.read()
        expect(leftover == b"", f"stdout contained non-frame bytes: {leftover!r}")
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)
        host.close()

    print("perry process plugin protocol checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
