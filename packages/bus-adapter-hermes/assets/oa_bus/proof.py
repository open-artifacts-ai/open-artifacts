"""The per-session proof argument (#1822, #1856).

The instance's /mcp reads a reserved argument on a `tools/call` to tell which
bus agent is calling. It must reach the wire and nothing else: Hermes shows a
call's arguments to hooks, callbacks, approval prompts, its tool guardrails (a
repeated call's stub result prints them to the model) and the CLI progress line.
So it is added at the last layer, in Hermes's one function that hands arguments
to the MCP SDK (tools/mcp_tool_handlers.py `_call_tool_racing_stdio_death`,
Hermes v0.23.0), and not by middleware, whose output every layer above sees.

How the proof gets from the agent thread to that function, which runs on the MCP
loop thread and has no session: `registry.dispatch` (tools/registry.py, the
last call before the handler, which receives the same `args` object) hands the
handler a copy of the arguments and notes the session's proof under that copy's
identity; the wire function looks the identity up. Its `server_name` is the raw
server name Hermes was configured with, so the match is exact: `open-artifacts`
and `open_artifacts` make the same registry prefix but are different names here.

One process, several profiles: the first Bus to install is wired in (see `install`); a second
profile stays unlinked, with no second link and no overwritten hash, unless the first is shut
down (a plugin reload), when the new Bus takes over. The dispatch path is a
read: it never opens a link.

Every piece fails to unlinked: a missing function leaves both untouched, an error
finding the proof sends the call as it was, a call that did not come through
`dispatch` finds no note.
"""

import functools
import inspect
import json
from pathlib import Path
from urllib.parse import urlsplit

from .sockpath import bus_home

# The reserved argument the instance's /mcp reads and removes.
ARG = "_oa_agent_proof"

# id(args copy handed to the handler) -> the proof for that call, only while it is in flight.
_CALLS = {}
_MARK = "_oa_proof_wrapper"
_CFG = "_oa_proof_cfg"


def _proxy_origin(args):
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        return None
    for i in range(len(args) - 1, -1, -1):
        if args[i] == "mcp-artifacts":
            cmd_len = 1
        elif args[i] == "mcp" and i + 1 < len(args) and args[i + 1] == "open-artifacts":
            cmd_len = 2
        else:
            continue
        if i > 0 and args[i - 1] in ("--home", "--instance"):
            continue
        launcher_end = i
        before_flags = []
        while launcher_end > 0:
            prev = args[launcher_end - 1]
            if prev == "--no-color" or prev.startswith("--instance=") or prev.startswith("--home="):
                before_flags = [prev] + before_flags
                launcher_end -= 1
            elif launcher_end >= 2 and args[launcher_end - 2] in ("--instance", "--home"):
                before_flags = [args[launcher_end - 2], prev] + before_flags
                launcher_end -= 2
            else:
                break
        flag_tokens = before_flags + args[i + cmd_len:]
        raw = None
        ok = True
        j = 0
        while j < len(flag_tokens):
            tok = flag_tokens[j]
            if tok == "--no-color":
                j += 1
            elif tok == "--instance":
                if j + 1 >= len(flag_tokens) or not flag_tokens[j + 1]:
                    ok = False
                    break
                raw = flag_tokens[j + 1]
                j += 2
            elif tok.startswith("--instance="):
                val = tok[len("--instance="):]
                if not val:
                    ok = False
                    break
                raw = val
                j += 1
            elif tok == "--home":
                if j + 1 >= len(flag_tokens) or not flag_tokens[j + 1]:
                    ok = False
                    break
                j += 2
            elif tok.startswith("--home="):
                if not tok[len("--home="):]:
                    ok = False
                    break
                j += 1
            else:
                ok = False
                break
        if not ok or not raw:
            continue
        u = urlsplit(raw)
        try:
            u_port = u.port
        except ValueError:
            continue
        if (
            u.scheme in ("https", "http")
            and u.hostname
            and u.username is None
            and u.password is None
            and u.path in ("", "/")
            and not u.query
            and not u.fragment
        ):
            host = f"[{u.hostname}]" if ":" in u.hostname else u.hostname
            default_port = 443 if u.scheme == "https" else 80
            port = f":{u_port}" if u_port and u_port != default_port else ""
            return f"{u.scheme}://{host}{port}"
    return None


def proof_servers(home=None):
    """Map exact server keys to (origin, managed stdio) for this Hermes profile."""
    try:
        from hermes_cli.config import load_config
        from hermes_constants import get_hermes_home
        file = get_hermes_home() / "config.yaml"
        config = load_config()
        servers = config.get("mcp_servers") if isinstance(config, dict) else None
        if not isinstance(servers, dict):
            return {}
        bus_dir = Path(home if home is not None else bus_home())
        try:
            entries = json.loads((bus_dir / "hermes-machine-proxy.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            # Older direct HTTP installations used the default key.
            entry = servers.get("open-artifacts")
            if isinstance(entry, dict) and not entry.get("command") and isinstance(entry.get("url"), str):
                u = urlsplit(entry["url"])
                if (u.scheme in ("https", "http") and u.hostname and u.username is None and
                        u.path.rstrip("/") == "/mcp" and not u.query and not u.fragment):
                    return {"open-artifacts": (f"{u.scheme}://{u.netloc}", False)}
            return {}
        result = {}
        file_real = file.resolve()
        for row in entries:
            path = row["path"]
            row_file = Path(row["file"])
            if (row_file != file and row_file.resolve() != file_real) or len(path) != 2 or path[0] != "mcp_servers":
                continue
            entry = servers.get(path[1])
            if not isinstance(entry, dict) or entry != row["installed"]:
                continue
            origin = _proxy_origin(entry.get("args"))
            if origin:
                result[path[1]] = (origin, True)
        return result
    except (ImportError, KeyError, TypeError, IndexError, OSError, ValueError):
        return {}


def _wire_wrapper(original, cfg):
    async def wrapped(*a, **kw):
        a2, kw2 = a, kw
        try:
            # (server, server_name, tool_name, args, progress_callback=None)
            if "args" in kw:
                args, server_name = kw["args"], kw.get("server_name", a[1] if len(a) > 1 else None)
            else:
                args, server_name = (a[3], a[1]) if len(a) > 3 else (None, None)
            proof = _CALLS.get(id(args)) if isinstance(args, dict) else None
            if proof:
                if len(proof) == 3:
                    origin, value, link_open = proof
                else:
                    origin, value, link_open = proof[0], proof[1], True
                target = cfg["installed"].get(server_name)
                if (
                    target
                    and target[0] == origin
                    and (link_open or not target[1])
                    and cfg["servers"]().get(server_name) == target
                ):
                    send = {**args, ARG: {"origin": origin, "proof": value} if target[1] else value}
                    if "args" in kw:
                        kw2 = {**kw, "args": send}
                    else:
                        a2 = a[:3] + (send,) + a[4:]
        except Exception:
            a2, kw2 = a, kw
        return await original(*a2, **kw2)

    functools.update_wrapper(wrapped, original, assigned=("__name__", "__qualname__", "__doc__"), updated=())
    setattr(wrapped, _MARK, original)
    setattr(wrapped, _CFG, cfg)
    return wrapped


def _dispatch_wrapper(original, cfg):
    def wrapped(name, args, **kwargs):
        sent = args
        key = None
        try:
            bus = cfg["bus"]
            if bus is not None and isinstance(name, str) and name.startswith("mcp__") and isinstance(args, dict):
                lookup = getattr(bus, "proof_for_call", None) or bus.proof_for
                proof = lookup(kwargs.get("session_id"))
                if proof:
                    sent = dict(args)  # a copy with a identity of its own, and the same content
                    key = id(sent)
                    _CALLS[key] = proof
        except Exception:
            sent, key = args, None
        try:
            return original(name, sent, **kwargs)
        finally:
            if key is not None:
                _CALLS.pop(key, None)

    setattr(wrapped, _MARK, original)
    setattr(wrapped, _CFG, cfg)
    return wrapped


def _positional(fn):
    """The names of fn's parameters that can be passed by position, in order; None when unreadable."""
    try:
        params = inspect.signature(fn).parameters.values()
    except (TypeError, ValueError):
        return None
    return [p for p in params if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]


def _dispatch_fits(fn):
    """dispatch(name, args, ..., **kwargs): the wrapper reads `name` and `args` by position and
    `session_id` from the keywords, so it must be able to take them."""
    try:
        pos = _positional(fn)
        if pos is None or [p.name for p in pos[:2]] != ["name", "args"]:
            return False
        params = inspect.signature(fn).parameters
        return "session_id" in params and params["session_id"].kind != inspect.Parameter.POSITIONAL_ONLY or any(
            p.kind is p.VAR_KEYWORD for p in params.values()
        )
    except Exception:
        return False


def _wire_fits(fn):
    """(server, server_name, tool_name, args, ...): the wrapper reads server_name and args by
    position 1 and 3, or by keyword."""
    try:
        pos = _positional(fn)
        return pos is not None and len(pos) >= 4 and pos[1].name == "server_name" and pos[3].name == "args"
    except Exception:
        return False


def _holder_is_free(cfg):
    """True when the Bus holding the wiring is shut down. Anything it cannot
    say counts as in use."""
    try:
        return cfg["bus"].wiring_free() is True
    except Exception:
        return False


def install(bus, servers, registry=None, handlers=None):
    """Wraps the two Hermes functions, once per process. True when `bus` is the one in charge of them.

    Several Hermes profiles can load this plugin into one process, each with its own Bus. The first
    install wins; a later one for another Bus changes nothing and returns False: that profile stays
    unlinked (its sessions find no open link in the first Bus, so they get no proof), and it opens no
    second link and overwrites no hash. False too, with nothing touched, when Hermes lacks either
    function."""
    try:
        if registry is None:
            from tools.registry import registry  # only importable inside Hermes
        if handlers is None:
            import tools.mcp_tool_handlers as handlers
        dispatch = getattr(registry, "dispatch", None)
        wire = getattr(handlers, "_call_tool_racing_stdio_death", None)
        if not callable(dispatch) or not callable(wire):
            return False
        cfg = getattr(dispatch, _CFG, None) or getattr(wire, _CFG, None)
        if cfg is not None:
            if cfg["bus"] is bus:
                return True
            # A plugin reload makes a new Bus: it takes the wiring over once the holder is shut down.
            # Never while it runs, even with no link open: that is another profile, which stays unlinked.
            if not _holder_is_free(cfg):
                return False
            cfg.update(bus=bus, servers=servers, installed=servers())
            return True
        if not (_dispatch_fits(dispatch) and _wire_fits(wire)):
            return False
        cfg = {"bus": bus, "servers": servers, "installed": servers()}
        registry.dispatch = _dispatch_wrapper(dispatch, cfg)
        handlers._call_tool_racing_stdio_death = _wire_wrapper(wire, cfg)
        return True
    except Exception:
        return False
