"""#1856 / #3593: Hermes proof durability, explicit home lookup, and symlinked HERMES_HOME.

Matches the other socket adapters (Pi, OpenCode v1, OpenClaw):
- An untaken link_proof offer retries on a timer (1, 2, 4, 8 s, then every 15 s) while the link
  is open, offering the same hash each time, and cancels on bind or close.
- A root keeps its proof value per origin across transient reconnects so the reconnected link
  re-offers the same hash for the same origin.
- During a transient disconnect (`_on_lost`), direct HTTP calls keep attaching the last bound proof,
  while managed stdio proxy calls stay unlinked until the new link re-verifies. Finalizing the
  root drops the proof and clears stored values; opening a new link clears the stale fallback so
  a different lane never inherits the old link's proof.
- `proof_servers(home=...)` respects an explicit `Link(home=...)` and resolves symlinked
  `HERMES_HOME` config paths cleanly while still rejecting other profiles.

Timers are injected and fired deterministically; zero sleeps.
"""

import hashlib
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import support
from oa_bus import link as link_mod
from oa_bus import proof as proof_mod
from oa_bus.bus import Bus
from oa_bus.link import Link
from oa_bus.proof import ARG
from oa_bus.roots import Roots
from test_proof import DEFAULT, ORIGIN, FakeDaemon, installed


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


class FakeScheduler:
    """Deterministic timer seam for Link(schedule=...): zero sleeps."""

    def __init__(self):
        self.timers = []

    def __call__(self, fn, delay_s):
        entry = {"delay": delay_s, "fn": fn, "cancelled": False}
        self.timers.append(entry)

        def cancel():
            entry["cancelled"] = True

        return cancel

    def live(self):
        return [t for t in self.timers if not t["cancelled"]]

    def fire_next(self):
        live = self.live()
        if not live:
            raise AssertionError("no pending timer")
        t = live[0]
        t["cancelled"] = True
        t["fn"]()
        return t["delay"]


class HermesProofDurability(unittest.TestCase):
    def setUp(self):
        self.patch_servers = patch.object(link_mod, "proof_servers", return_value=DEFAULT)
        self.servers = self.patch_servers.start()
        self.addCleanup(self.patch_servers.stop)
        self.home = tempfile.mkdtemp(prefix="oap3593-")
        self.addCleanup(shutil.rmtree, self.home, True)

    def daemon(self, **kw):
        d = FakeDaemon(self.home, **kw)
        self.addCleanup(d.close)
        return d

    def test_untaken_offer_retries_on_backoff_until_bound_with_same_hash(self):
        sched = FakeScheduler()
        d = self.daemon(answer="unbound")
        l = Link(
            "root-1",
            "/tmp",
            "hermes-x",
            "Fri Nov  6 21:00:00 2026",
            os.getpid(),
            lambda *a: None,
            lambda *a: None,
            lambda *a: None,
            home=self.home,
            schedule=sched,
        ).open()
        self.addCleanup(l.close)
        self.assertIsNone(l.proof)
        seen = [sched.fire_next() for _ in range(6)]
        self.assertEqual(seen, [1.0, 2.0, 4.0, 8.0, 15.0, 15.0])
        self.assertEqual(len(d.proofs), 7)
        self.assertEqual(len({f["hash"] for _, f in d.proofs}), 1)
        d.answer = "bound"
        sched.fire_next()
        self.assertEqual(sched.live(), [])
        self.assertIsNotNone(l.proof)
        self.assertEqual(sha(l.proof), d.proofs[0][1]["hash"])

    def test_close_cancels_pending_backoff_timer(self):
        sched = FakeScheduler()
        self.daemon(answer="error")
        l = Link(
            "root-1",
            "/tmp",
            "hermes-x",
            "Fri Nov  6 21:00:00 2026",
            os.getpid(),
            lambda *a: None,
            lambda *a: None,
            lambda *a: None,
            home=self.home,
            schedule=sched,
        ).open()
        self.assertEqual(len(sched.live()), 1)
        l.close()
        self.assertEqual(sched.live(), [])

    def test_root_reconnect_reoffers_same_proof_value_and_handles_transient_loss(self):
        sched = FakeScheduler()
        d = self.daemon(answer="bound")
        bus = Bus(
            Roots(lambda s: s),
            spawn=support.inline_spawn,
            start="t",
            codex_runtime=lambda: False,
            schedule=sched,
        )
        # Connect through real Link against FakeDaemon using root.proof_values.
        bus._connect = lambda root, on_d, on_n, on_l: Link(
            root.ref,
            "/tmp",
            "hermes-x",
            "t",
            os.getpid(),
            on_d,
            on_n,
            on_l,
            home=self.home,
            proof_values=root.proof_values,
            schedule=sched,
        ).open()
        bus._retry_later = lambda root, refused: None  # manual reconnect below

        first_link = bus.ensure("root-1")
        self.addCleanup(bus.close_all)
        first_proof = first_link.proof
        self.assertIsNotNone(first_proof)
        self.assertEqual(len(d.proofs), 1)

        # Direct HTTP server keeps the bound proof during a transient disconnect.
        _, reg_http, handlers_http, *_ = installed(bus=bus, names={"open-artifacts": (ORIGIN, False)})
        # Managed stdio proxy server withholds the proof while disconnected.
        _, reg_stdio, handlers_stdio, *_ = installed(bus=bus, names={"open-artifacts": (ORIGIN, True)})

        # Simulate transient disconnect (_on_lost).
        bus._on_lost(first_link)
        first_link.close()
        self.assertIsNone(bus.proof_for("root-1"))
        self.assertEqual(bus.proof_for_call("root-1"), (ORIGIN, first_proof, False))

        reg_http.dispatch("mcp__open_artifacts__get_artifact", {"id": "1"}, session_id="root-1")
        self.assertEqual(handlers_http.wire[-1][2], {"id": "1", ARG: first_proof})

        reg_stdio.dispatch("mcp__open_artifacts__get_artifact", {"id": "2"}, session_id="root-1")
        self.assertEqual(handlers_stdio.wire[-1][2], {"id": "2"})

        # Reconnect: offers the exact same proof hash for the same origin.
        second_link = bus.ensure("root-1")
        self.assertEqual(len(d.proofs), 2)
        self.assertEqual(d.proofs[1][1]["hash"], sha(first_proof))
        self.assertEqual(second_link.proof, first_proof)

        # Managed stdio proxy now sends the object form once re-verified on the open link.
        reg_stdio.dispatch("mcp__open_artifacts__get_artifact", {"id": "3"}, session_id="root-1")
        self.assertEqual(
            handlers_stdio.wire[-1][2],
            {"id": "3", ARG: {"origin": ORIGIN, "proof": first_proof}},
        )

    def test_new_link_on_different_lane_never_borrows_old_proof_and_finalize_clears_all(self):
        sched = FakeScheduler()
        d = self.daemon(answer="bound")
        bus = Bus(
            Roots(lambda s: s),
            spawn=support.inline_spawn,
            start="t",
            codex_runtime=lambda: False,
            schedule=sched,
        )
        bus._connect = lambda root, on_d, on_n, on_l: Link(
            root.ref,
            "/tmp",
            "hermes-x",
            "t",
            os.getpid(),
            on_d,
            on_n,
            on_l,
            home=self.home,
            proof_values=root.proof_values,
            schedule=sched,
        ).open()
        bus._retry_later = lambda root, refused: None

        first_link = bus.ensure("root-1")
        self.addCleanup(bus.close_all)
        bus._on_lost(first_link)
        first_link.close()
        self.assertIsNotNone(bus.proof_for_call("root-1"))

        # Next link cannot bind (e.g. different lane / hub down): stale last_proof must be cleared.
        d.answer = "unbound"
        bus.ensure("root-1")
        self.assertIsNone(bus.proof_for_call("root-1"))

        # Bind again, then finalize: close() drops both last_proof and proof_values.
        d.answer = "bound"
        sched.fire_next()
        self.assertIsNotNone(bus.proof_for_call("root-1"))
        bus.close("root-1")
        self.assertIsNone(bus.proof_for_call("root-1"))
        self.assertEqual(bus.state("root-1").proof_values, {})


class ProofServersHomeAndSymlink(unittest.TestCase):
    def test_explicit_home_argument_and_symlinked_hermes_home(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            real_hermes = root / "real-hermes"
            real_hermes.mkdir()
            link_hermes = root / "link-hermes"
            link_hermes.symlink_to(real_hermes)
            other_hermes = root / "other-hermes"
            other_hermes.mkdir()
            bus_dir = root / "custom-bus"
            bus_dir.mkdir()

            entry = {"command": "oa-bus", "args": ["mcp-artifacts", "--instance", ORIGIN]}
            rows = [
                {
                    "file": str(link_hermes / "config.yaml"),
                    "path": ["mcp_servers", "open-artifacts"],
                    "installed": entry,
                },
                {
                    "file": str(other_hermes / "config.yaml"),
                    "path": ["mcp_servers", "other-profile"],
                    "installed": entry,
                },
            ]
            (bus_dir / "hermes-machine-proxy.json").write_text(json.dumps(rows), encoding="utf-8")

            modules = {
                "hermes_cli.config": SimpleNamespace(
                    load_config=lambda: {"mcp_servers": {"open-artifacts": entry, "other-profile": entry}}
                ),
                # Hermes reports the resolved real path while install wrote the symlinked path.
                "hermes_constants": SimpleNamespace(get_hermes_home=lambda: real_hermes),
            }
            with patch.dict("sys.modules", modules), patch.dict(os.environ, OA_BUS_HOME=str(root / "unused")):
                # Explicit home reads custom-bus, matches symlinked HERMES_HOME, and rejects other-profile.
                self.assertEqual(proof_mod.proof_servers(home=str(bus_dir)), {"open-artifacts": (ORIGIN, True)})


if __name__ == "__main__":
    unittest.main()
