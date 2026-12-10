"""Where the bus daemon listens, and this process's start time.

Port of the socket-path block in the Pi extension (a test holds the two to the
same answers). The Pi extension's `procStart` is `ps -o lstart=` in UTC.
"""

import errno
import hashlib
import os
import re
import secrets
import stat
import subprocess
import sys

# sun_path holds 104 bytes on macOS and 108 on Linux, NUL included.
MAX_SOCKET_PATH = 107 if sys.platform.startswith("linux") else 103


def canonical_home(p):
    """The deepest existing ancestor through realpath, the rest appended as is."""
    rest = []
    cur = p
    while True:
        try:
            real = os.path.realpath(cur, strict=True)
            return os.path.join(real, *rest) if rest else real
        except OSError:
            parent = os.path.dirname(cur)
            if parent == cur:
                return p
            rest.insert(0, os.path.basename(cur))
            cur = parent


def is_named_pipe_path(path):
    lower = path.lower()
    return lower.startswith("\\\\.\\pipe\\") or lower.startswith("\\\\?\\pipe\\")


def unsafe_socket_dir(d, platform=None):
    """Why a socket folder must not be used, or None when it is safe."""
    plat = sys.platform if platform is None else platform
    is_win = plat.startswith("win32")
    try:
        st = os.lstat(d)
    except OSError:
        return None
    if not is_win and hasattr(os, "getuid") and st.st_uid != os.getuid():
        return "belongs to another user"
    if stat.S_ISLNK(st.st_mode):
        return "is a symlink"
    if not stat.S_ISDIR(st.st_mode):
        return "is not a folder"
    if not is_win:
        mode = stat.S_IMODE(st.st_mode)
        if mode != 0o700:
            return f"is open to other users (mode {mode:o})"
    return None


def socket_base(platform=None, run_dir=None):
    plat = sys.platform if platform is None else platform
    if not plat.startswith("linux"):
        return "/tmp"
    run = run_dir if run_dir is not None else f"/run/user/{os.getuid()}"
    try:
        if stat.S_ISDIR(os.lstat(run).st_mode) and not unsafe_socket_dir(run, plat):
            return run
    except OSError:
        pass
    return "/tmp"


def short_socket_dir(home):
    digest = hashlib.sha256(canonical_home(home).encode("utf-8")).hexdigest()
    uid = os.getuid() if hasattr(os, "getuid") else 0
    return os.path.join(socket_base(), f"oa-bus-{uid}-{digest[:8]}")


def _fits(p):
    return len(p.encode("utf-8")) <= MAX_SOCKET_PATH


PIPE_SECRET_FILE = "pipe-secret"
_PIPE_SECRET_RE = re.compile(r"^[0-9a-f]{64}$")


def _normalize_windows_home(home):
    return canonical_home(home).replace("/", "\\").rstrip("\\").lower()


def _read_pipe_secret(path):
    try:
        st = os.lstat(path)
    except OSError as e:
        if e.errno == errno.ENOENT:
            return None
        raise
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise OSError(f"{path} is not a regular file")
    with open(path, "r", encoding="utf-8") as f:
        text = f.read().strip()
    return text if _PIPE_SECRET_RE.match(text) else None


def pipe_secret(home):
    """Loads or atomically generates a 32-byte hex pipe secret under <home>/pipe-secret."""
    d = canonical_home(home)
    path = os.path.join(d, PIPE_SECRET_FILE)
    existing = _read_pipe_secret(path)
    if existing:
        return existing

    os.makedirs(d, mode=0o700, exist_ok=True)
    generated = secrets.token_hex(32)
    tmp = os.path.join(d, f".{PIPE_SECRET_FILE}.{os.getpid()}.{secrets.token_hex(8)}.tmp")
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
    fd = os.open(tmp, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(f"{generated}\n")
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise

    try:
        os.link(tmp, path)
        return generated
    except OSError as e:
        if e.errno == errno.EEXIST:
            raced = _read_pipe_secret(path)
            if raced:
                return raced
            os.replace(tmp, path)
            return generated
        if e.errno in (errno.EPERM, errno.ENOTSUP, errno.EXDEV):
            try:
                direct_fd = os.open(path, flags, 0o600)
                with os.fdopen(direct_fd, "w", encoding="utf-8") as f:
                    f.write(f"{generated}\n")
                return generated
            except OSError as direct_err:
                if direct_err.errno == errno.EEXIST:
                    raced = _read_pipe_secret(path)
                    if raced:
                        return raced
                raise
        raise
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def daemon_socket_path(home, platform=None, secret=None):
    plat = sys.platform if platform is None else platform
    if plat.startswith("win32"):
        sec = pipe_secret(home) if secret is None else secret
        digest = hashlib.sha256(f"{sec}\0{_normalize_windows_home(home)}".encode("utf-8")).hexdigest()[:24]
        return f"\\\\.\\pipe\\oa-bus-{digest}"
    plain = os.path.join(canonical_home(home), "daemon.sock")
    return plain if _fits(plain) else os.path.join(short_socket_dir(home), "daemon.sock")


def socket_dir_problem(home, platform=None):
    """Why the daemon socket for `home` must not be dialed, or None."""
    plat = sys.platform if platform is None else platform
    if plat.startswith("win32"):
        return None
    sock = daemon_socket_path(home, plat)
    if is_named_pipe_path(sock):
        return None
    d = short_socket_dir(home)
    if os.path.dirname(sock) != d:
        return None
    why = unsafe_socket_dir(d, plat)
    return f"{d} {why}" if why else None


def bus_home():
    env = os.environ.get("OA_BUS_HOME")
    return os.path.abspath(env or os.path.join(os.path.expanduser("~"), ".oa-bus"))


def proc_start(pid=None):
    """Process start time in the form the daemon re-reads to attest this process."""
    target = os.getpid() if pid is None else int(pid)
    if target <= 0:
        return None
    if sys.platform == "win32":
        sys_root = os.environ.get("SystemRoot") or os.environ.get("WINDIR")
        ps = (
            os.path.join(sys_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
            if sys_root
            else "powershell.exe"
        )
        script = (
            f'$p = Get-CimInstance Win32_Process -Filter "ProcessId={target}"; '
            "if ($p -and $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }"
        )
        try:
            out = subprocess.run(
                [ps, "-NoProfile", "-NonInteractive", "-Command", script],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            ).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return None
        return out or None
    env = {**os.environ, "TZ": "UTC", "LC_ALL": "C"}
    try:
        out = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(target)],
            capture_output=True,
            text=True,
            env=env,
            timeout=5,
            check=False,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return out or None
