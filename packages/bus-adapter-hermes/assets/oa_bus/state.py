"""The gateway roots this plugin has linked, kept across a gateway restart.

A messaging chat's session survives a restart with the same session id and key, but its first
turn is the only thing that opens a link. So each root's (session id, key, platform, last turn)
is kept in a small owner-only file next to the plugin, and the roots active in the last 7 days
are linked again when the plugin loads in a gateway process.
"""

import json
import os
import stat
import sys
import tempfile
import threading
import time

STORE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gateway_roots.json")
MAX_ROOTS = 20
MAX_AGE_S = 7 * 24 * 3600


class RootStore:
    def __init__(self, path=None, clock=time.time):
        self.path = path or STORE_FILE
        self._clock = clock
        self._lock = threading.Lock()

    def _read(self):
        try:
            # Only our own owner-only regular file: anything else is not ours to trust.
            # On Windows, POSIX mode bits are synthesized (0o666), so skip 0o077
            # while still rejecting symlinks, non-regular files, and swapped paths.
            st = os.lstat(self.path)
            if not stat.S_ISREG(st.st_mode) or st.st_ino == 0:
                return {}
            if sys.platform != "win32":
                if st.st_mode & 0o077:
                    return {}
                if hasattr(os, "getuid") and st.st_uid != os.getuid():
                    return {}
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(self.path, flags)
            try:
                fst = os.fstat(fd)
                if (
                    not stat.S_ISREG(fst.st_mode)
                    or fst.st_ino == 0
                    or fst.st_dev != st.st_dev
                    or fst.st_ino != st.st_ino
                ):
                    return {}
                if sys.platform != "win32":
                    if fst.st_mode & 0o077:
                        return {}
                    if hasattr(os, "getuid") and fst.st_uid != os.getuid():
                        return {}
                st_after = os.lstat(self.path)
                if (
                    not stat.S_ISREG(st_after.st_mode)
                    or st_after.st_dev != fst.st_dev
                    or st_after.st_ino != fst.st_ino
                ):
                    return {}
                with os.fdopen(fd, "r", encoding="utf-8") as f:
                    fd = -1
                    data = json.load(f)
            finally:
                if fd >= 0:
                    os.close(fd)
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict):
            return {}
        return {
            k: v for k, v in data.items()
            if isinstance(k, str) and isinstance(v, dict)
            and all(isinstance(v.get(f), str) and v[f] for f in ("session_id", "key", "platform", "chat_type"))
            and isinstance(v.get("last_turn"), (int, float))
        }

    def _write(self, data):
        if sys.platform != "win32" and not hasattr(os, "fchmod"):
            raise OSError("cannot make the file owner-only here")
        d = os.path.dirname(self.path)
        fd, tmp = tempfile.mkstemp(dir=d, prefix=".roots-")
        try:
            if hasattr(os, "fchmod"):
                os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                fd = -1
                json.dump(data, f)
            os.replace(tmp, self.path)
        except BaseException:
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def upsert(self, root, session_id, key, platform, chat_type):
        """Never raises: a store that cannot be written only costs the restart restore."""
        try:
            with self._lock:
                data = self._read()
                # One key is one chat: another root stored under it is the old one.
                for other in [r for r, e in data.items() if e["key"] == key and r != root]:
                    del data[other]
                data[root] = {"session_id": session_id, "key": key, "platform": platform,
                              "chat_type": chat_type, "last_turn": self._clock()}
                if len(data) > MAX_ROOTS:
                    for old in sorted(data, key=lambda r: data[r]["last_turn"])[: len(data) - MAX_ROOTS]:
                        del data[old]
                self._write(data)
        except Exception:
            pass

    def drop(self, root):
        try:
            with self._lock:
                data = self._read()
                if data.pop(root, None) is not None:
                    self._write(data)
        except Exception:
            pass

    def recent(self):
        """[(root, entry)] active in the last 7 days, newest first, at most MAX_ROOTS."""
        with self._lock:
            data = self._read()
        now = self._clock()
        live = [(r, e) for r, e in data.items() if 0 <= now - e["last_turn"] <= MAX_AGE_S]
        live.sort(key=lambda p: -p[1]["last_turn"])
        return live[:MAX_ROOTS]
