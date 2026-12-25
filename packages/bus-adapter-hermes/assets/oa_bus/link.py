"""One connection to the bus daemon, held open for one Hermes root session."""

import base64
import ctypes
import hashlib
import os
import socket
import sys
import threading
import time

from . import frames
from .proof import proof_servers
from .sockpath import bus_home, daemon_socket_path, is_named_pipe_path, socket_dir_problem

# The IPC marker (CONTRACT.md): the package version, stamped by the CLI's bundler.
CLIENT_VERSION = "0.0.0"

# Above the daemon's 10 s hub wait plus its 5 s wait for delivered.
REQUEST_TIMEOUT_S = 20.0
HELLO_TIMEOUT_S = 5.0
# The daemon is local and answers link_proof at once; past this the root stays unlinked.
PROOF_TIMEOUT_S = 2.0
# A link whose proof was not taken (the hub was down) tries again on a later turn, at most this often.
PROOF_RETRY_S = 60.0
# #3593: timer-driven retries of an untaken offer on the same open link: 1, 2, 4, 8 s, then 15 s.
PROOF_BACKOFF_S = (1.0, 2.0, 4.0, 8.0)
PROOF_BACKOFF_CAP_S = 15.0
_monotonic = time.monotonic
RECONNECT_S = 3.0
MAX_REFUSED_BACKOFF_S = 60.0


def retry_delay_s(refusals):
    """3 s while the daemon is down; after `refusals` refused hellos in a row, 3 s doubling to 60 s."""
    if refusals <= 1:
        return RECONNECT_S
    return min(RECONNECT_S * 2 ** (refusals - 1), MAX_REFUSED_BACKOFF_S)


class LinkError(Exception):
    def __init__(self, message, refused=False):
        super().__init__(message)
        self.refused = refused


_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_OPEN_EXISTING = 3
_FILE_FLAG_OVERLAPPED = 0x40000000
_ERROR_BROKEN_PIPE = 109
_ERROR_PIPE_BUSY = 231
_ERROR_PIPE_NOT_CONNECTED = 233
_ERROR_OPERATION_ABORTED = 995
_ERROR_IO_PENDING = 997
_WAIT_OBJECT_0 = 0
_WAIT_TIMEOUT = 0x00000102
_INFINITE = 0xFFFFFFFF


def _make_overlapped_struct():
    class _OVERLAPPED(ctypes.Structure):
        _fields_ = [
            ("Internal", ctypes.c_size_t),
            ("InternalHigh", ctypes.c_size_t),
            ("Offset", ctypes.c_uint32),
            ("OffsetHigh", ctypes.c_uint32),
            ("hEvent", ctypes.c_void_p),
        ]

    return _OVERLAPPED


_OVERLAPPED = _make_overlapped_struct()
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


def _load_kernel32():
    if sys.platform != "win32":
        raise OSError("Windows named pipes are only supported on win32")
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.argtypes = [
        ctypes.c_wchar_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
    ]
    k32.CreateFileW.restype = ctypes.c_void_p
    k32.WaitNamedPipeW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32]
    k32.WaitNamedPipeW.restype = ctypes.c_int
    k32.CreateEventW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_wchar_p]
    k32.CreateEventW.restype = ctypes.c_void_p
    k32.SetEvent.argtypes = [ctypes.c_void_p]
    k32.SetEvent.restype = ctypes.c_int
    k32.ResetEvent.argtypes = [ctypes.c_void_p]
    k32.ResetEvent.restype = ctypes.c_int
    k32.ReadFile.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.c_void_p,
    ]
    k32.ReadFile.restype = ctypes.c_int
    k32.WriteFile.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.c_void_p,
    ]
    k32.WriteFile.restype = ctypes.c_int
    k32.WaitForMultipleObjects.argtypes = [
        ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.c_int,
        ctypes.c_uint32,
    ]
    k32.WaitForMultipleObjects.restype = ctypes.c_uint32
    k32.GetOverlappedResult.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.c_int,
    ]
    k32.GetOverlappedResult.restype = ctypes.c_int
    k32.CancelIoEx.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    k32.CancelIoEx.restype = ctypes.c_int
    k32.CloseHandle.argtypes = [ctypes.c_void_p]
    k32.CloseHandle.restype = ctypes.c_int
    return k32


class _WindowsPipeTransport:
    """Bidirectional overlapped Windows named-pipe client matching Link's socket interface."""

    def __init__(self, path, timeout=None, kernel32=None, get_last_error=None):
        self._k32 = kernel32 if kernel32 is not None else _load_kernel32()
        self._get_last_error = get_last_error if get_last_error is not None else ctypes.get_last_error
        self._timeout = timeout
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._active_io = 0
        self._closed = False
        self._handle = None
        self._read_event = None
        self._write_event = None
        self._close_event = None
        self._connect(path, timeout)

    def _connect(self, path, timeout):
        deadline = None if timeout is None else (_monotonic() + max(0.0, float(timeout)))
        while True:
            handle = self._k32.CreateFileW(
                path,
                _GENERIC_READ | _GENERIC_WRITE,
                0,
                None,
                _OPEN_EXISTING,
                _FILE_FLAG_OVERLAPPED,
                None,
            )
            if handle is not None and handle != 0 and handle != _INVALID_HANDLE_VALUE:
                self._handle = handle
                break
            err = self._get_last_error()
            if err == _ERROR_PIPE_BUSY:
                if deadline is not None:
                    rem_ms = int((deadline - _monotonic()) * 1000)
                    if rem_ms <= 0:
                        raise TimeoutError(f"timed out connecting to named pipe {path}")
                    wait_ms = max(1, min(rem_ms, 5000))
                else:
                    wait_ms = 5000
                if self._k32.WaitNamedPipeW(path, wait_ms):
                    continue
                err = self._get_last_error()
            raise OSError(err, f"failed to open named pipe {path} (winerr={err})")

        self._read_event = self._k32.CreateEventW(None, 1, 0, None)
        self._write_event = self._k32.CreateEventW(None, 1, 0, None)
        self._close_event = self._k32.CreateEventW(None, 1, 0, None)
        if not self._read_event or not self._write_event or not self._close_event:
            self.close()
            raise OSError("failed to create Win32 overlapped pipe events")

    def settimeout(self, timeout):
        self._timeout = timeout

    def _timeout_ms(self):
        if self._timeout is None:
            return _INFINITE
        return max(1, int(float(self._timeout) * 1000))

    def _begin_io(self):
        with self._lock:
            if self._closed or self._handle is None:
                return None
            self._active_io += 1
            return self._handle

    def _end_io(self):
        with self._lock:
            self._active_io -= 1
            if self._active_io == 0:
                self._cond.notify_all()

    def _wait_overlapped(self, handle, ov, io_event):
        handles = (ctypes.c_void_p * 2)(io_event, self._close_event)
        res = self._k32.WaitForMultipleObjects(2, handles, 0, self._timeout_ms())
        got = ctypes.c_uint32(0)
        if res == _WAIT_OBJECT_0:
            ok = self._k32.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(got), 0)
            if ok:
                return got.value, 0
            return 0, self._get_last_error()
        self._k32.CancelIoEx(handle, ctypes.byref(ov))
        self._k32.GetOverlappedResult(handle, ctypes.byref(ov), ctypes.byref(got), 1)
        if res == _WAIT_TIMEOUT:
            raise TimeoutError("named pipe I/O timed out")
        return 0, _ERROR_OPERATION_ABORTED

    def recv(self, size):
        handle = self._begin_io()
        if handle is None:
            return b""
        try:
            self._k32.ResetEvent(self._read_event)
            buf = ctypes.create_string_buffer(size)
            got = ctypes.c_uint32(0)
            ov = _OVERLAPPED()
            ov.hEvent = self._read_event
            ok = self._k32.ReadFile(handle, buf, size, ctypes.byref(got), ctypes.byref(ov))
            if ok:
                return buf.raw[: got.value]
            err = self._get_last_error()
            if err == _ERROR_IO_PENDING:
                n, err = self._wait_overlapped(handle, ov, self._read_event)
                if err == 0:
                    return buf.raw[:n]
            if err in (_ERROR_BROKEN_PIPE, _ERROR_PIPE_NOT_CONNECTED, _ERROR_OPERATION_ABORTED):
                return b""
            raise OSError(err, f"named pipe read failed (winerr={err})")
        finally:
            self._end_io()

    def sendall(self, data):
        view = memoryview(data)
        total = len(view)
        offset = 0
        while offset < total:
            handle = self._begin_io()
            if handle is None:
                raise OSError("named pipe closed")
            try:
                self._k32.ResetEvent(self._write_event)
                chunk = bytes(view[offset:])
                buf = ctypes.create_string_buffer(chunk, len(chunk))
                written = ctypes.c_uint32(0)
                ov = _OVERLAPPED()
                ov.hEvent = self._write_event
                ok = self._k32.WriteFile(handle, buf, len(chunk), ctypes.byref(written), ctypes.byref(ov))
                if ok:
                    n = written.value
                else:
                    err = self._get_last_error()
                    if err == _ERROR_IO_PENDING:
                        n, err = self._wait_overlapped(handle, ov, self._write_event)
                        if err != 0:
                            raise OSError(err, f"named pipe write failed (winerr={err})")
                    else:
                        raise OSError(err, f"named pipe write failed (winerr={err})")
                if n <= 0:
                    raise OSError("named pipe closed during write")
                offset += n
            finally:
                self._end_io()

    def shutdown(self, _how=None):
        with self._lock:
            self._closed = True
            handle = self._handle
            close_event = self._close_event
        if close_event:
            self._k32.SetEvent(close_event)
        if handle:
            self._k32.CancelIoEx(handle, None)

    def close(self):
        self.shutdown()
        with self._cond:
            while self._active_io > 0:
                self._cond.wait(timeout=0.05)
            handle, self._handle = self._handle, None
            re, self._read_event = self._read_event, None
            we, self._write_event = self._write_event, None
            ce, self._close_event = self._close_event, None
        for h in (handle, re, we, ce):
            if h:
                self._k32.CloseHandle(h)


def _open_transport(path, timeout):
    if is_named_pipe_path(path) or sys.platform == "win32":
        return _WindowsPipeTransport(path, timeout=timeout)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(path)
    except OSError:
        sock.close()
        raise
    return sock


# #1608: the daemon's binding token per ref, in memory only. A reconnect is a new Link and echoes it.
_BIND_TOKENS = {}


class Link:
    """Connects and says hello in `open`; then `deliver` and `notice` frames arrive on a reader thread."""

    def __init__(self, ref, cwd, name, proc_start, pid, on_deliver, on_notice, on_lost,
                 home=None, proof_values=None, schedule=None):
        self.ref = ref
        self.welcome = {}
        # #1822: this link's proof, in memory only (never written or logged); set once the
        # daemon took its hash. When `proof_values` is shared by a root, a reconnect re-offers
        # the same value for the same origin (#3593).
        self.proof = None
        self.proof_origin = None
        self._proof_values = proof_values
        self._schedule = schedule
        self._proof_cancel = None
        self._proof_tries = 0
        self._candidates = None  # one proof per origin; a retry offers the same one
        self._tried_at = None
        self._proving = False
        self._hello = {
            "id": "hello",
            "type": "hello",
            "kind": "hermes",
            "client_version": CLIENT_VERSION,
            "agent_ref": ref,
            "pid": pid,
            "cwd": cwd,
            "proposed_name": name,
            "caps": ["mailbox", "pending", "follow", "link", "link_origin"],
            **({"bind_token": _BIND_TOKENS[ref]} if ref in _BIND_TOKENS else {}),
            "attest": {"proc_start": proc_start} if proc_start else {},
        }
        self._home = home if home is not None else bus_home()
        self._on_deliver = on_deliver
        self._on_notice = on_notice
        self._on_lost = on_lost
        self._sock = None
        self._wlock = threading.Lock()
        self._lock = threading.Lock()
        self._pending = {}
        self._seq = 0
        self._ended = False
        self._welcomed = threading.Event()
        self._refusal = None

    @property
    def closed(self):
        return self._ended

    def open(self):
        problem = socket_dir_problem(self._home)
        if problem:
            raise LinkError(problem)
        try:
            path = daemon_socket_path(self._home)
        except OSError as e:
            raise LinkError(f"the daemon is not reachable: {e}") from None
        if is_named_pipe_path(path) and path.lower().startswith("\\\\.\\pipe\\oa-bus-none-"):
            raise LinkError("the daemon is not reachable: pipe-secret missing")
        try:
            sock = _open_transport(path, HELLO_TIMEOUT_S)
        except OSError as e:
            raise LinkError(f"the daemon is not reachable: {e}") from None
        sock.settimeout(None)
        self._sock = sock
        threading.Thread(target=self._read, name="oa-bus-link", daemon=True).start()
        self._send(self._hello)
        if not self._welcomed.wait(HELLO_TIMEOUT_S):
            self._end(lost=False)
            raise LinkError(self._refusal or "the daemon did not answer hello")
        if self._refusal:
            self.close()
            raise LinkError(self._refusal, refused=True)
        self._prove()
        return self

    def _prove(self):
        """Makes this link's proof and tells the daemon its hash, for a daemon whose welcome listed
        `link`. Any failure leaves this root unlinked; the link and every tool keep working."""
        try:
            caps = self.welcome.get("caps")
            if not isinstance(caps, list) or "link" not in caps or "link_origin" not in caps:
                return
            self._candidates = self._proof_values if self._proof_values is not None else {}
            self._attempt()
        except Exception:
            pass

    def _disarm_proof(self):
        with self._lock:
            cancel, self._proof_cancel = self._proof_cancel, None
            self._proof_tries = 0
        if cancel is not None:
            try:
                cancel()
            except Exception:
                pass

    def _arm_proof(self):
        """#3593: retries an untaken offer on the same open link: 1, 2, 4, 8 s, then every 15 s."""
        with self._lock:
            if self._ended or self.proof is not None:
                return
            prev, self._proof_cancel = self._proof_cancel, None
            delay = (
                PROOF_BACKOFF_S[self._proof_tries]
                if self._proof_tries < len(PROOF_BACKOFF_S)
                else PROOF_BACKOFF_CAP_S
            )
            self._proof_tries += 1
        if prev is not None:
            try:
                prev()
            except Exception:
                pass

        def fire():
            with self._lock:
                self._proof_cancel = None
                if self._ended or self.proof is not None:
                    return
            self._attempt()

        if self._schedule is not None:
            cancel = self._schedule(fire, delay)
        else:
            t = threading.Timer(delay, fire)
            t.daemon = True
            t.start()
            cancel = t.cancel
        with self._lock:
            if self._ended or self.proof is not None:
                do_cancel = True
            else:
                self._proof_cancel = cancel
                do_cancel = False
        if do_cancel and cancel is not None:
            try:
                cancel()
            except Exception:
                pass

    def retry_proof(self):
        """A later turn: offers the same proof again when the daemon did not take it (its hub link
        was down), at most once per PROOF_RETRY_S. Does nothing once taken, or without the cap."""
        try:
            if self.proof is not None or self._candidates is None or self._ended:
                return
            if _monotonic() - self._tried_at < PROOF_RETRY_S:
                return
            self._attempt()
        except Exception:
            pass

    def _attempt(self):
        with self._lock:
            if self._proving or self.proof is not None or self._ended:
                return
            self._proving = True
        try:
            self._tried_at = _monotonic()
            for origin in dict.fromkeys(origin for origin, _ in proof_servers(self._home).values()):
                if self._ended:
                    break
                if origin not in self._candidates:
                    self._candidates[origin] = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode("ascii")
                candidate = self._candidates[origin]
                hash_ = hashlib.sha256(candidate.encode("ascii")).hexdigest()
                r = self.request({"type": "link_proof", "hash": hash_, "origin": origin}, PROOF_TIMEOUT_S)
                if r.get("type") == "link_proofed" and r.get("bound") is True and not self._ended:
                    self.proof_origin = origin
                    self.proof = candidate
                    break
        except Exception:
            pass
        finally:
            self._proving = False
        if self.proof is not None:
            self._disarm_proof()
        elif not self._ended:
            self._arm_proof()

    def _send(self, partial):
        data = frames.encode(partial)
        with self._wlock:
            if self._ended or self._sock is None:
                raise LinkError("the daemon connection closed")
            try:
                self._sock.sendall(data)
            except OSError:
                raise LinkError("the daemon connection closed") from None

    def request(self, partial, timeout=REQUEST_TIMEOUT_S):
        """Sends a frame and waits for the reply with its id."""
        with self._lock:
            if self._ended:
                raise LinkError("the daemon connection closed")
            self._seq += 1
            req_id = str(self._seq)
            slot = {"event": threading.Event(), "frame": None}
            self._pending[req_id] = slot
        try:
            self._send({**partial, "id": req_id})
            if not slot["event"].wait(timeout):
                raise LinkError(f"the daemon did not answer {partial.get('type')}")
            if slot["frame"] is None:
                raise LinkError("the daemon connection closed")
            return slot["frame"]
        finally:
            with self._lock:
                self._pending.pop(req_id, None)

    def ack(self, msg_id):
        """Fire-and-forget: the daemon answers an ack with nothing."""
        with self._lock:
            self._seq += 1
            n = self._seq
        self._send({"type": "ack", "id": f"ack-{n}", "msg_id": msg_id})

    def close(self):
        self._end(lost=False)

    def _end(self, lost):
        with self._lock:
            was_open = not self._ended
            self._ended = True
            pending = list(self._pending.values())
        self._disarm_proof()
        sock = self._sock
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            sock.close()
        for slot in pending:
            slot["event"].set()
        self._welcomed.set()
        if lost and was_open and self.welcome:
            self._on_lost(self)

    def _read(self):
        buf = b""
        try:
            while True:
                chunk = self._sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while True:
                    i = buf.find(b"\n")
                    if i == -1:
                        break
                    line, buf = buf[:i], buf[i + 1 :]
                    self._line(line)
                if len(buf) > frames.MAX_LINE_BYTES:
                    break
        except OSError:
            pass
        self._end(lost=True)

    def _line(self, line):
        try:
            f = frames.decode(line)
        except frames.FrameError:
            return
        if not self._welcomed.is_set():
            if f["type"] == "welcome":
                self.welcome = f
                if isinstance(f.get("bind_token"), str):
                    _BIND_TOKENS[self.ref] = f["bind_token"]
            else:
                self._refusal = str(f.get("message") or "the daemon refused hello")
            self._welcomed.set()
            return
        t = f["type"]
        if t == "deliver":
            self._on_deliver(f, self)
        elif t == "notice":
            self._on_notice(self, f["text"], f.get("msg_id"))
        else:
            with self._lock:
                slot = self._pending.get(f["id"])
            if slot is not None:
                slot["frame"] = f
                slot["event"].set()
