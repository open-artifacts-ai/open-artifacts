"""Tests for Windows named-pipe secret derivation and Hermes named-pipe Link transport."""

import ctypes
import hashlib
import json
import os
import queue
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

import support  # noqa: F401 - puts assets/ on sys.path
from oa_bus import link as link_mod
from oa_bus.link import Link, LinkError, _WindowsPipeTransport
from oa_bus.sockpath import PIPE_SECRET_FILE, daemon_socket_path, read_pipe_secret


class PipeSecretTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="oab-win-sec-")
        self.addCleanup(shutil.rmtree, self.home, True)

    def test_client_read_never_creates_pipe_secret_and_returns_unguessable_missing_path(self):
        self.assertIsNone(read_pipe_secret(self.home))
        missing1 = daemon_socket_path(self.home, "win32")
        missing2 = daemon_socket_path(self.home, "win32")
        self.assertRegex(missing1, r"^\\\\\.\\pipe\\oa-bus-none-[0-9a-f]{24}$")
        self.assertRegex(missing2, r"^\\\\\.\\pipe\\oa-bus-none-[0-9a-f]{24}$")
        self.assertNotEqual(missing1, missing2)
        self.assertFalse(os.path.exists(os.path.join(self.home, PIPE_SECRET_FILE)))

    def test_pipe_name_cannot_be_derived_from_home_alone_and_changes_on_secret_rotation(self):
        secret_file = os.path.join(self.home, PIPE_SECRET_FILE)
        first = secrets.token_hex(32)
        with open(secret_file, "w", encoding="utf-8") as f:
            f.write(f"{first}\n")

        pipe1 = daemon_socket_path(self.home, "win32")
        self.assertRegex(pipe1, r"^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$")
        self.assertEqual(daemon_socket_path(self.home, "win32"), pipe1)

        home_only = hashlib.sha256(
            os.path.realpath(self.home).replace("/", "\\").rstrip("\\").lower().encode("utf-8")
        ).hexdigest()[:24]
        self.assertNotEqual(pipe1, f"\\\\.\\pipe\\oa-bus-{home_only}")

        rotated = ("b" if first == "a" * 64 else "a") * 64
        with open(secret_file, "w", encoding="utf-8") as f:
            f.write(f"{rotated}\n")
        pipe2 = daemon_socket_path(self.home, "win32")
        self.assertRegex(pipe2, r"^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$")
        self.assertNotEqual(pipe2, pipe1)

    def test_refuses_symlink_at_pipe_secret(self):
        target = os.path.join(self.home, "real")
        with open(target, "w", encoding="utf-8") as f:
            f.write("a" * 64 + "\n")
        os.symlink(target, os.path.join(self.home, PIPE_SECRET_FILE))
        with self.assertRaises(OSError):
            read_pipe_secret(self.home)
        with self.assertRaises(OSError):
            daemon_socket_path(self.home, "win32")


class _FakeKernel32:
    """In-memory overlapped Win32 named-pipe kernel32 double for cross-platform tests."""

    def __init__(self, busy_once=False, fail_open_err=None):
        self.busy_once = busy_once
        self.fail_open_err = fail_open_err
        self.waited_busy = 0
        self.last_error = 0
        self.next_handle = 100
        self.events = {}
        self.open_handles = set()
        self.cond = threading.Condition()
        self.inbox = queue.Queue()
        self.outbox = []
        self.pending_reads = {}
        self.canceled = False
        self.broken = False

    def _new_handle(self):
        h = self.next_handle
        self.next_handle += 1
        self.open_handles.add(h)
        return h

    def CreateFileW(self, path, access, share, sec, disp, flags, tmpl):
        if self.fail_open_err is not None:
            self.last_error = self.fail_open_err
            return link_mod._INVALID_HANDLE_VALUE
        if self.busy_once:
            self.busy_once = False
            self.last_error = link_mod._ERROR_PIPE_BUSY
            return link_mod._INVALID_HANDLE_VALUE
        self.last_error = 0
        return self._new_handle()

    def WaitNamedPipeW(self, path, timeout_ms):
        self.waited_busy += 1
        return 1

    def CreateEventW(self, sec, manual, initial, name):
        h = self._new_handle()
        ev = threading.Event()
        if initial:
            ev.set()
        self.events[h] = ev
        return h

    def SetEvent(self, h):
        with self.cond:
            if h in self.events:
                self.events[h].set()
            self.cond.notify_all()
        return 1

    def ResetEvent(self, h):
        with self.cond:
            if h in self.events:
                self.events[h].clear()
        return 1

    def ReadFile(self, handle, buf, size, got_ptr, ov_ptr):
        if self.broken:
            self.last_error = link_mod._ERROR_BROKEN_PIPE
            return 0
        try:
            chunk = self.inbox.get_nowait()
        except queue.Empty:
            # Simulate overlapped pending read until data arrives or close fires.
            ov = ctypes.cast(ov_ptr, ctypes.POINTER(link_mod._OVERLAPPED)).contents
            ev = self.events[ov.hEvent]
            self.pending_reads[ov.hEvent] = (buf, size)

            def _deliver():
                try:
                    data = self.inbox.get(timeout=2.0)
                except queue.Empty:
                    return
                if data is None:
                    self.pending_reads[ov.hEvent] = (None, 0)
                else:
                    n = min(len(data), size)
                    ctypes.memmove(buf, data, n)
                    self.pending_reads[ov.hEvent] = (data, n)
                self.SetEvent(ov.hEvent)

            threading.Thread(target=_deliver, daemon=True).start()
            self.last_error = link_mod._ERROR_IO_PENDING
            return 0

        if chunk is None:
            self.last_error = link_mod._ERROR_BROKEN_PIPE
            return 0
        n = min(len(chunk), size)
        ctypes.memmove(buf, chunk, n)
        got_ptr._obj.value = n
        self.last_error = 0
        return 1

    def WriteFile(self, handle, buf, size, written_ptr, ov_ptr):
        if self.broken:
            self.last_error = link_mod._ERROR_BROKEN_PIPE
            return 0
        raw = ctypes.string_at(buf, size)
        self.outbox.append(raw)
        written_ptr._obj.value = len(raw)
        self.last_error = 0
        return 1

    def WaitForMultipleObjects(self, count, handles, wait_all, timeout_ms):
        io_ev = self.events[handles[0]]
        close_ev = self.events[handles[1]]
        deadline = None if timeout_ms == link_mod._INFINITE else (link_mod._monotonic() + timeout_ms / 1000.0)
        with self.cond:
            while True:
                if io_ev.is_set():
                    return link_mod._WAIT_OBJECT_0
                if close_ev.is_set():
                    return link_mod._WAIT_OBJECT_0 + 1
                if deadline is not None:
                    rem = deadline - link_mod._monotonic()
                    if rem <= 0:
                        return link_mod._WAIT_TIMEOUT
                    self.cond.wait(timeout=rem)
                else:
                    self.cond.wait()

    def GetOverlappedResult(self, handle, ov_ptr, got_ptr, wait):
        ov = ctypes.cast(ov_ptr, ctypes.POINTER(link_mod._OVERLAPPED)).contents
        data, n = self.pending_reads.pop(ov.hEvent, (None, 0))
        if self.canceled or data is None:
            self.last_error = link_mod._ERROR_BROKEN_PIPE if data is None else link_mod._ERROR_OPERATION_ABORTED
            return 0
        got_ptr._obj.value = n
        self.last_error = 0
        return 1

    def CancelIoEx(self, handle, ov_ptr):
        self.canceled = True
        return 1

    def CloseHandle(self, h):
        self.open_handles.discard(h)
        return 1


class WindowsNamedPipeTransportTests(unittest.TestCase):
    def test_retries_pipe_busy_handles_overlapped_read_and_write_and_closes_cleanly(self):
        k32 = _FakeKernel32(busy_once=True)
        t = _WindowsPipeTransport(
            r"\\.\pipe\oa-bus-0123456789abcdef01234567",
            timeout=2.0,
            kernel32=k32,
            get_last_error=lambda: k32.last_error,
        )
        self.assertEqual(k32.waited_busy, 1)

        t.sendall(b'{"type":"hello"}\n')
        self.assertEqual(k32.outbox, [b'{"type":"hello"}\n'])

        # Overlapped pending read resolves once server pushes a frame.
        got = []
        done = threading.Event()

        def reader():
            got.append(t.recv(4096))
            done.set()

        th = threading.Thread(target=reader, daemon=True)
        th.start()
        k32.inbox.put(b'{"v":1,"id":"hello","type":"welcome"}\n')
        self.assertTrue(done.wait(3.0))
        self.assertEqual(got, [b'{"v":1,"id":"hello","type":"welcome"}\n'])

        # Broken pipe returns clean EOF.
        k32.broken = True
        self.assertEqual(t.recv(4096), b"")

        t.close()
        self.assertEqual(k32.open_handles, set())

    def test_open_error_raises_oserror(self):
        k32 = _FakeKernel32(fail_open_err=2)
        with self.assertRaises(OSError):
            _WindowsPipeTransport(
                r"\\.\pipe\oa-bus-missing",
                timeout=1.0,
                kernel32=k32,
                get_last_error=lambda: k32.last_error,
            )

    def test_link_uses_named_pipe_transport_without_af_unix(self):
        """Even when socket.AF_UNIX does not exist (CPython on Windows), Link.open uses the pipe transport."""
        home = tempfile.mkdtemp(prefix="oab-win-link-")
        self.addCleanup(shutil.rmtree, home, True)
        pipe_path = daemon_socket_path(home, "win32", "a" * 64)

        class _InMemoryPipe:
            def __init__(self):
                self._in = queue.Queue()
                self._closed = False
                self.sent = []

            def settimeout(self, _t):
                pass

            def sendall(self, data):
                if self._closed:
                    raise OSError("closed")
                self.sent.append(data)
                for line in data.splitlines():
                    f = json.loads(line)
                    if f["type"] == "hello":
                        self._in.put(
                            (
                                json.dumps(
                                    {
                                        "v": 1,
                                        "id": "hello",
                                        "type": "welcome",
                                        "agent_ref": f["agent_ref"],
                                        "bus_name": "hermes-win",
                                        "namespace": "ns",
                                        "global": False,
                                    }
                                )
                                + "\n"
                            ).encode("utf-8")
                        )
                    elif f["type"] == "list":
                        self._in.put(
                            (json.dumps({"v": 1, "id": f["id"], "type": "roster", "agents": []}) + "\n").encode(
                                "utf-8"
                            )
                        )

            def recv(self, _n):
                chunk = self._in.get()
                return b"" if chunk is None else chunk

            def shutdown(self, _how=None):
                self._closed = True
                self._in.put(None)

            def close(self):
                self.shutdown()

        opened = []

        def fake_win_pipe(path, timeout=None):
            opened.append((path, timeout))
            return _InMemoryPipe()

        had_af_unix = hasattr(socket, "AF_UNIX")
        orig_af_unix = getattr(socket, "AF_UNIX", None)
        with (
            mock.patch.object(link_mod, "daemon_socket_path", return_value=pipe_path),
            mock.patch.object(link_mod, "socket_dir_problem", return_value=None),
            mock.patch.object(link_mod, "_WindowsPipeTransport", side_effect=fake_win_pipe),
        ):
            # Simulate CPython on Windows where socket.AF_UNIX does not exist at all.
            if had_af_unix:
                delattr(socket, "AF_UNIX")
            try:
                link = Link(
                    "root-win",
                    r"C:\repo",
                    "hermes-win",
                    None,
                    os.getpid(),
                    lambda *a: None,
                    lambda *a: None,
                    lambda *a: None,
                    home=home,
                ).open()
                self.addCleanup(link.close)
                self.assertEqual(opened[0][0], pipe_path)
                self.assertEqual(link.welcome["bus_name"], "hermes-win")
                self.assertEqual(link.request({"type": "list"})["agents"], [])
            finally:
                if had_af_unix:
                    setattr(socket, "AF_UNIX", orig_af_unix)

    def test_unreachable_named_pipe_raises_link_error_not_attribute_error(self):
        home = tempfile.mkdtemp(prefix="oab-win-err-")
        self.addCleanup(shutil.rmtree, home, True)
        pipe_path = daemon_socket_path(home, "win32", "b" * 64)
        with (
            mock.patch.object(link_mod, "daemon_socket_path", return_value=pipe_path),
            mock.patch.object(link_mod, "socket_dir_problem", return_value=None),
            mock.patch.object(link_mod, "_WindowsPipeTransport", side_effect=OSError(2, "not found")),
        ):
            with self.assertRaises(LinkError):
                Link(
                    "root-win",
                    r"C:\repo",
                    "hermes-win",
                    None,
                    os.getpid(),
                    lambda *a: None,
                    lambda *a: None,
                    lambda *a: None,
                    home=home,
                ).open()

    def test_missing_pipe_secret_raises_link_error_without_creating_file(self):
        home = tempfile.mkdtemp(prefix="oab-win-missing-")
        self.addCleanup(shutil.rmtree, home, True)
        with (
            mock.patch.object(
                link_mod,
                "daemon_socket_path",
                side_effect=lambda h: daemon_socket_path(h, "win32"),
            ),
            mock.patch.object(link_mod, "socket_dir_problem", return_value=None),
        ):
            with self.assertRaises(LinkError) as ctx:
                Link(
                    "root-win",
                    r"C:\repo",
                    "hermes-win",
                    None,
                    os.getpid(),
                    lambda *a: None,
                    lambda *a: None,
                    lambda *a: None,
                    home=home,
                ).open()
        self.assertIn("pipe-secret missing", str(ctx.exception))
        self.assertFalse(os.path.exists(os.path.join(home, PIPE_SECRET_FILE)))

    @unittest.skipUnless(sys.platform == "win32", "live Windows named pipe test")
    def test_live_windows_named_pipe_roundtrip_with_node_server(self):
        home = tempfile.mkdtemp(prefix="oab-win-live-")
        self.addCleanup(shutil.rmtree, home, True)
        with open(os.path.join(home, PIPE_SECRET_FILE), "w", encoding="utf-8") as f:
            f.write(f"{secrets.token_hex(32)}\n")
        pipe_path = daemon_socket_path(home, "win32")
        node_script = (
            "const net = require('net');"
            "const s = net.createServer((sock) => {"
            "  let buf = '';"
            "  sock.on('data', (d) => {"
            "    buf += d.toString('utf8');"
            "    let i;"
            "    while ((i = buf.indexOf('\\n')) !== -1) {"
            "      const f = JSON.parse(buf.slice(0, i));"
            "      buf = buf.slice(i + 1);"
            "      if (f.type === 'hello') {"
            "        sock.write(JSON.stringify({v:1,id:'hello',type:'welcome',agent_ref:f.agent_ref,bus_name:'win-live',namespace:'ns',global:false}) + '\\n');"
            "      } else if (f.type === 'list') {"
            "        sock.write(JSON.stringify({v:1,id:f.id,type:'roster',agents:[]}) + '\\n');"
            "      }"
            "    }"
            "  });"
            "});"
            "s.listen(process.argv[1], () => console.log('READY'));"
        )
        proc = subprocess.Popen(
            ["node", "-e", node_script, pipe_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(lambda: (proc.kill(), proc.wait()))
        ready = proc.stdout.readline().strip()
        self.assertEqual(ready, "READY")

        link = Link(
            "root-live",
            home,
            "hermes-live",
            None,
            os.getpid(),
            lambda *a: None,
            lambda *a: None,
            lambda *a: None,
            home=home,
        ).open()
        self.addCleanup(link.close)
        self.assertEqual(link.welcome["bus_name"], "win-live")
        self.assertEqual(link.request({"type": "list"})["agents"], [])


if __name__ == "__main__":
    unittest.main()
