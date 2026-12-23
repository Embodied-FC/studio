"""Opt-in, local, read-only debugger transport for a running graph."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import subprocess
import sys
import threading


class DebugSession:
    """Publish JSONL without exposing a command or a process-control channel."""

    def __init__(self, target, graph, source_hash, *, directory=None, pid=None):
        if target not in ("offline", "mujoco", "booster", "ros2", "roboverse") or not graph or not re.fullmatch(
                r"[0-9a-f]{64}", source_hash):
            raise ValueError("invalid debugger identity")
        root = Path(directory or Path.home() / ".brain-studio" / "sessions")
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if root.is_symlink() or (os.name == "posix" and (
                root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077)):
            raise PermissionError(f"Debugger directory must be private (0700): {root}")
        self.path = root / (secrets.token_hex(16) + ".json")
        self.token = secrets.token_hex(32)
        self.server = socket.socket()
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(4)
        self.server.settimeout(.25)
        self.lock = threading.Lock()
        self.clients = set()
        self.header = None
        self.closed = False
        self.identity = dict(target=target, graph=graph, sourceHash=source_hash, pid=pid or os.getpid(),
                             port=self.server.getsockname()[1], token=self.token)

    def __enter__(self):
        try:
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except OSError:
            self.server.close()
            raise
        try:
            with os.fdopen(fd, "w") as stream:
                json.dump(self.identity, stream)
            threading.Thread(target=self._accept, daemon=True).start()
        except BaseException:
            self.__exit__()
            raise
        return self

    def _accept(self):
        while not self.closed:
            try:
                client, _ = self.server.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            try:
                client.settimeout(1)
                token = b""
                while len(token) < 64:
                    part = client.recv(64 - len(token))
                    if not part:
                        break
                    token += part
                if secrets.compare_digest(self.token.encode(), token):
                    with self.lock:
                        if not self.closed and len(self.clients) < 8:
                            client.setblocking(False)
                            client.sendall(b'{"ready":true}\n' + (self.header or b""))
                            self.clients.add(client)
                            continue
            except OSError:
                pass
            client.close()

    def publish(self, record):
        self._line(json.dumps(record, allow_nan=False, separators=(",", ":")).encode() + b"\n")

    def _line(self, line):
        if len(line) > 1048577 or not line.endswith(b"\n"):
            raise ValueError("trace requires newline-delimited records up to 1 MiB")
        with self.lock:
            if self.header is None:
                self.header = line if json.loads(line).get("kind") == "header" else b""
            for client in tuple(self.clients):
                try:
                    client.sendall(line)
                except OSError:  # Slow observers cannot back-pressure the producer.
                    self.clients.remove(client)
                    client.close()

    def __exit__(self, *exc):
        self.path.unlink(missing_ok=True)
        with self.lock:
            self.closed = True
            self.server.close()
            for client in self.clients:
                client.close()
            self.clients.clear()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True)
    parser.add_argument("--graph", required=True)
    parser.add_argument("--hash", required=True)
    parser.add_argument("--directory")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if len(args.command) < 2 or args.command[0] != "--":
        parser.error("expected -- followed by a JSONL producer")
    child = subprocess.Popen(args.command[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    stopping = threading.Event()

    def stop(*_):
        if not stopping.is_set():
            stopping.set()
            child.stdin.close()
            if child.poll() is None:
                child.terminate()
                # XML adapters shut down both their Brain and relay before returning.
                timer = threading.Timer(10, lambda: child.kill() if child.poll() is None else None)
                timer.daemon = True
                timer.start()

    def watch_owner():
        os.read(0, 1)
        stop()

    signal.signal(signal.SIGTERM, stop)
    threading.Thread(target=watch_owner, daemon=True).start()
    try:
        with DebugSession(args.target, args.graph, args.hash, directory=args.directory, pid=child.pid) as session:
            print(json.dumps({"debugPid": child.pid}), flush=True)
            while line := child.stdout.readline(1048578):
                session._line(line)
                sys.stdout.buffer.write(line)
                sys.stdout.buffer.flush()
        return child.wait()
    finally:
        stop()
        child.wait()


if __name__ == "__main__":
    sys.exit(main())
