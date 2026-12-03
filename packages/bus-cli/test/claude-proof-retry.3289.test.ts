// #3289: `oa-bus mcp-proof` spools transient failures (daemon unreachable/timeout
// or process_not_matched) for automatic daemon retry while still emitting the proof
// header to Claude Code, so the session links automatically once the daemon answers
// with zero manual /mcp reconnect. Zero sleeps: signals and fake clock only.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import { claudePendingDir, readPendingProofs, runDaemon } from "@oa/bus-daemon";
import { daemonLinkProofResult } from "@oa/bus-ipc";
import { describe, expect, it, vi } from "vitest";
import { mcpProof, type ProofDeps } from "../src/commands/mcp-proof.ts";
import { fakeCtx, TOKEN } from "./fake.ts";

const SECRET = "oa_pat_NOT_A_REAL_TOKEN";
const PROOF = Buffer.alloc(32, 9).toString("base64url");
const HASH = createHash("sha256").update(PROOF).digest("hex");

const tree: Record<number, { ppid: number; name: string }> = {
  50: { ppid: 40, name: "sh" },
  40: { ppid: 30, name: "claude" },
  30: { ppid: 1, name: "zsh" },
};

const installedCtx = (over: Parameters<typeof fakeCtx>[0] = {}) => {
  const ctx = fakeCtx(over);
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: "https://oa.example.com",
      machine_id: "m1",
      label: "laptop",
      machine_token: TOKEN,
    }),
    { mode: 0o600 },
  );
  return ctx;
};

const proofDeps = (over: Partial<ProofDeps> = {}): ProofDeps => ({
  proc: (pid) => tree[pid] ?? null,
  procStart: () => "t0",
  link: async () => ({ bound: true }),
  random: () => Buffer.alloc(32, 9),
  ppid: 50,
  ...over,
});

describe("oa-bus mcp-proof transient retry spool (#3289)", () => {
  it("spools hash (never raw proof) and still emits proof header on daemon timeout", async () => {
    const ctx = installedCtx();
    const code = await mcpProof(
      {},
      ctx,
      proofDeps({
        link: async () => {
          throw new Error("daemon did not answer link_proof");
        },
      }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    const pending = readPendingProofs(claudePendingDir(ctx.home));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.entry).toMatchObject({
      v: 1,
      pid: 40,
      hash: HASH,
      procStart: "t0",
      reason: "daemon_unreachable",
    });
    // 0600 file and raw proof never written to disk or event log.
    const file = pending[0]?.file as string;
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain(PROOF);
    const ev = readFileSync(join(ctx.home, "logs", "events.log"), "utf8");
    expect(ev).toContain("reason=daemon_unreachable");
    expect(ev).toContain("code=timeout");
    expect(ev).toContain("state=retrying");
    expect(ev).not.toContain(PROOF);
    expect(ev).not.toContain(HASH);
  });

  it("spools hash with original procStart and still emits proof header on transient process_not_matched (no_process_start)", async () => {
    const ctx = installedCtx();
    const f = join(mkdtempSync(join(tmpdir(), "ob-tok-")), "token");
    writeFileSync(f, `${SECRET}\n`);
    const code = await mcpProof(
      { tokenFile: f, instance: "staging" },
      ctx,
      proofDeps({
        procStart: () => "t0",
        link: async () => ({ bound: false, reason: "no_process_start" }),
      }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      Authorization: `Bearer ${SECRET}`,
      "X-OA-Agent-Proof-Token": PROOF,
    });
    const pending = readPendingProofs(claudePendingDir(ctx.home));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.entry).toMatchObject({
      pid: 40,
      hash: HASH,
      procStart: "t0",
      instance: "staging",
      reason: "process_not_matched",
    });
  });

  it("refuses to spool or emit proof header when original procStart cannot be read (missing-start)", async () => {
    for (const link of [
      async () => ({ bound: false, reason: "no_process_start" }),
      async () => {
        throw new Error("daemon did not answer link_proof");
      },
    ]) {
      const ctx = installedCtx();
      const code = await mcpProof(
        {},
        ctx,
        proofDeps({
          procStart: () => null,
          link,
        }),
      );
      expect(code).toBe(0);
      expect(JSON.parse(ctx.raw())).toEqual({});
      expect(readPendingProofs(claudePendingDir(ctx.home))).toHaveLength(0);
      const ev = readFileSync(join(ctx.home, "logs", "events.log"), "utf8");
      expect(ev).not.toContain("state=retrying");
    }
  });

  it("captures original procStart BEFORE async link and refuses replacement identity if PID is reused mid-flight", async () => {
    // Case A: PID reused while link() is in flight ("t0" -> "t-reused"):
    // must NOT spool the replacement start time or emit the proof header.
    let currentStart: string | null = "t0";
    const ctxA = installedCtx();
    const codeA = await mcpProof(
      {},
      ctxA,
      proofDeps({
        procStart: () => currentStart,
        link: async () => {
          currentStart = "t-reused";
          throw new Error("daemon did not answer link_proof");
        },
      }),
    );
    expect(codeA).toBe(0);
    expect(JSON.parse(ctxA.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctxA.home))).toHaveLength(0);

    // Case B: procStart was unreadable before link(), then a replacement PID
    // appears with "t-reused" while link() is in flight: must NOT spool.
    currentStart = null;
    const ctxB = installedCtx();
    const codeB = await mcpProof(
      {},
      ctxB,
      proofDeps({
        procStart: () => currentStart,
        link: async () => {
          currentStart = "t-reused";
          return { bound: false, reason: "no_process_start" };
        },
      }),
    );
    expect(codeB).toBe(0);
    expect(JSON.parse(ctxB.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctxB.home))).toHaveLength(0);

    // Case C: original procStart "t0" captured before link(), then ps becomes
    // transiently unreadable (null) during link(): spools ONLY original "t0".
    currentStart = "t0";
    const ctxC = installedCtx();
    const codeC = await mcpProof(
      {},
      ctxC,
      proofDeps({
        procStart: () => currentStart,
        link: async () => {
          currentStart = null;
          return { bound: false, reason: "no_process_start" };
        },
      }),
    );
    expect(codeC).toBe(0);
    expect(JSON.parse(ctxC.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    const pendingC = readPendingProofs(claudePendingDir(ctxC.home));
    expect(pendingC).toHaveLength(1);
    expect(pendingC[0]?.entry.procStart).toBe("t0");
  });

  it("retries a transient first procStart null read before IPC while original Claude ancestor holds, and still rejects PID reuse", async () => {
    // 1. First procStart read returns null, second read recovers "t0" before IPC,
    //    and daemon times out -> spools hash with "t0" and emits proof header.
    let linkStarted = false;
    let callsBeforeLink = 0;
    let reads = 0;
    const ctxOk = installedCtx();
    const codeOk = await mcpProof(
      {},
      ctxOk,
      proofDeps({
        procStart: () => {
          reads += 1;
          if (!linkStarted) callsBeforeLink += 1;
          return reads === 1 ? null : "t0";
        },
        link: async () => {
          linkStarted = true;
          throw new Error("daemon did not answer link_proof");
        },
      }),
    );
    expect(codeOk).toBe(0);
    expect(callsBeforeLink).toBe(2);
    expect(JSON.parse(ctxOk.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    const pendingOk = readPendingProofs(claudePendingDir(ctxOk.home));
    expect(pendingOk).toHaveLength(1);
    expect(pendingOk[0]?.entry).toMatchObject({
      v: 1,
      pid: 40,
      hash: HASH,
      procStart: "t0",
      reason: "daemon_unreachable",
    });
    const evOk = readFileSync(join(ctxOk.home, "logs", "events.log"), "utf8");
    expect(evOk).toContain("reason=daemon_unreachable");
    expect(evOk).toContain("state=retrying");

    // 2. First read misses AND ancestor exits (reparented to pid 1) before retry ->
    //    detected lost ancestry must skip IPC (even against a responsive daemon
    //    that would return bound: true), emit no proof header, and spool nothing.
    const reparentedTree: Record<number, { ppid: number; name: string }> = {
      50: { ppid: 40, name: "sh" },
      40: { ppid: 30, name: "claude" },
      30: { ppid: 1, name: "zsh" },
    };
    let reads2 = 0;
    const link2 = vi.fn(async () => ({ bound: true }));
    const ctxDead = installedCtx();
    const codeDead = await mcpProof(
      {},
      ctxDead,
      proofDeps({
        proc: (pid) => reparentedTree[pid] ?? null,
        procStart: () => {
          reads2 += 1;
          if (reads2 === 1) {
            // Original Claude (40) exited: sh (50) is reparented to init (1),
            // even if another process later reuses pid 40.
            reparentedTree[50] = { ppid: 1, name: "sh" };
            return null;
          }
          return "t-reused";
        },
        link: link2,
      }),
    );
    expect(codeDead).toBe(0);
    expect(reads2).toBe(1);
    expect(link2).not.toHaveBeenCalled();
    expect(JSON.parse(ctxDead.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctxDead.home))).toHaveLength(0);
    expect(
      readFileSync(join(ctxDead.home, "logs", "events.log"), "utf8"),
    ).toContain("reason=no_claude_ancestor");

    // 3. Direct-parent Claude (ppid === claude) exits and currentPpid reparents
    //    to 1 during the retry read -> post-read ancestor check catches lost
    //    ancestry, skips IPC against a responsive daemon, and emits no header.
    let livePpid = 40;
    let reads3 = 0;
    const link3 = vi.fn(async () => ({ bound: true }));
    const ctxDirect = installedCtx();
    const codeDirect = await mcpProof(
      {},
      ctxDirect,
      proofDeps({
        ppid: 40,
        currentPpid: () => livePpid,
        proc: (pid) =>
          pid === 40 ? { ppid: 1, name: "claude" } : (tree[pid] ?? null),
        procStart: () => {
          reads3 += 1;
          if (reads3 === 1) return null;
          // Ancestor died right before/during the second read: OS reparents helper to 1.
          livePpid = 1;
          return "t-reused";
        },
        link: link3,
      }),
    );
    expect(codeDirect).toBe(0);
    expect(link3).not.toHaveBeenCalled();
    expect(JSON.parse(ctxDirect.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctxDirect.home))).toHaveLength(0);

    // 3b. Unreadable start time (all reads null) while Claude ancestor STILL
    //     holds is distinguished from lost ancestry: still calls responsive
    //     daemon IPC and emits proof header when daemon binds live.
    const linkMissing = vi.fn(async () => ({ bound: true }));
    const ctxMissing = installedCtx();
    const codeMissing = await mcpProof(
      {},
      ctxMissing,
      proofDeps({
        procStart: () => null,
        link: linkMissing,
      }),
    );
    expect(codeMissing).toBe(0);
    expect(linkMissing).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ctxMissing.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    expect(readPendingProofs(claudePendingDir(ctxMissing.home))).toHaveLength(
      0,
    );

    // 4. First read misses, second recovers "t0" before IPC, then PID is reused
    //    ("t-reused") while link() is in flight -> still rejected.
    let reads4 = 0;
    let duringLink = false;
    const ctxReuse = installedCtx();
    const codeReuse = await mcpProof(
      {},
      ctxReuse,
      proofDeps({
        procStart: () => {
          reads4 += 1;
          if (duringLink) return "t-reused";
          return reads4 === 1 ? null : "t0";
        },
        link: async () => {
          duringLink = true;
          throw new Error("daemon did not answer link_proof");
        },
      }),
    );
    expect(codeReuse).toBe(0);
    expect(JSON.parse(ctxReuse.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctxReuse.home))).toHaveLength(0);

    // 5. First read recovers "t0", then Claude exits during link() (afterStart=null
    //    and ancestor reparented to 1) -> does NOT spool a dead session.
    const dyingTree: Record<number, { ppid: number; name: string }> = {
      50: { ppid: 40, name: "sh" },
      40: { ppid: 30, name: "claude" },
      30: { ppid: 1, name: "zsh" },
    };
    let reads5 = 0;
    let died = false;
    const ctxDied = installedCtx();
    const codeDied = await mcpProof(
      {},
      ctxDied,
      proofDeps({
        proc: (pid) => dyingTree[pid] ?? null,
        procStart: () => {
          reads5 += 1;
          if (died) return null;
          return reads5 === 1 ? null : "t0";
        },
        link: async () => {
          died = true;
          dyingTree[50] = { ppid: 1, name: "sh" };
          throw new Error("daemon did not answer link_proof");
        },
      }),
    );
    expect(codeDied).toBe(0);
    expect(JSON.parse(ctxDied.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctxDied.home))).toHaveLength(0);

    // 6. Valid start time + responsive daemon, and readProc transiently returns
    //    null once during the ancestry recheck before recovering -> retries
    //    the inconclusive recheck and binds the live Claude session cleanly.
    let recheckStarted = false;
    let recheckMisses = 0;
    const linkRecover = vi.fn(async () => ({ bound: true }));
    const ctxRecover = installedCtx();
    const codeRecover = await mcpProof(
      {},
      ctxRecover,
      proofDeps({
        proc: (pid) => {
          if (recheckStarted && recheckMisses === 0) {
            recheckMisses += 1;
            return null;
          }
          return tree[pid] ?? null;
        },
        procStart: () => {
          recheckStarted = true;
          return "t0";
        },
        link: linkRecover,
      }),
    );
    expect(codeRecover).toBe(0);
    expect(recheckMisses).toBe(1);
    expect(linkRecover).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ctxRecover.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    expect(readPendingProofs(claudePendingDir(ctxRecover.home))).toHaveLength(
      0,
    );

    // 7. Valid start time + responsive daemon, but readProc keeps returning null
    //    on every recheck attempt -> requires successful revalidation before
    //    binding (skips IPC, emits no proof header, logs process_table_error).
    let blockRecheck = false;
    const linkInconclusive = vi.fn(async () => ({ bound: true }));
    const ctxInconclusive = installedCtx();
    const codeInconclusive = await mcpProof(
      {},
      ctxInconclusive,
      proofDeps({
        proc: (pid) => (blockRecheck ? null : (tree[pid] ?? null)),
        procStart: () => {
          blockRecheck = true;
          return "t0";
        },
        link: linkInconclusive,
      }),
    );
    expect(codeInconclusive).toBe(0);
    expect(linkInconclusive).not.toHaveBeenCalled();
    expect(JSON.parse(ctxInconclusive.raw())).toEqual({});
    expect(
      readPendingProofs(claudePendingDir(ctxInconclusive.home)),
    ).toHaveLength(0);
    expect(
      readFileSync(join(ctxInconclusive.home, "logs", "events.log"), "utf8"),
    ).toContain("reason=process_table_error");
  });

  it("does NOT spool or emit proof header on permanent wrong_instance refusal", async () => {
    const ctx = installedCtx();
    const code = await mcpProof(
      { instance: "other" },
      ctx,
      proofDeps({
        link: async () => ({ bound: false, reason: "wrong_instance" }),
      }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctx.home))).toHaveLength(0);
  });

  it("does NOT spool or emit proof header when no bus is installed (no machine.json)", async () => {
    const ctx = fakeCtx();
    const code = await mcpProof(
      {},
      ctx,
      proofDeps({
        link: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({});
    expect(readPendingProofs(claudePendingDir(ctx.home))).toHaveLength(0);
  });

  it("does not spool when link succeeded immediately", async () => {
    const ctx = installedCtx();
    const link = vi.fn(async () => ({ bound: true }));
    const code = await mcpProof({}, ctx, proofDeps({ link }));
    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    expect(readPendingProofs(claudePendingDir(ctx.home))).toHaveLength(0);
  });

  it("end-to-end: mcp-proof run while daemon is down spools hash and real daemon binds it on start", async () => {
    const ctx = installedCtx({ now: () => Date.now() });
    // 1. Daemon is not running: real daemonLinkProofResult hits ENOENT.
    const code = await mcpProof(
      {},
      ctx,
      proofDeps({
        link: (pid, hash, instance) =>
          daemonLinkProofResult({
            path: daemonSocketPath(ctx.home),
            pid,
            hash,
            ...(instance === undefined ? {} : { instance }),
          }),
      }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(ctx.raw())).toEqual({
      "X-OA-Agent-Proof-Token": PROOF,
    });
    expect(readPendingProofs(claudePendingDir(ctx.home))).toHaveLength(1);

    // 2. Daemon starts up with session file for pid 40; binds hash on startup sync.
    const tmp = mkdtempSync(join(tmpdir(), "ob-e2e-3289-"));
    const sessionsDir = join(tmp, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "40.json"),
      JSON.stringify({
        pid: 40,
        sessionId: "s-e2e",
        procStart: "t0",
        name: "E2E Claude",
        messagingSocketPath: "",
        cwd: "/repo",
      }),
    );
    const daemon = await runDaemon({
      config: {
        hub: "http://127.0.0.1:1",
        machine_id: "m1",
        label: "laptop",
        machine_token: TOKEN,
      },
      socketPath: join(tmp, "d.sock"),
      sentFile: join(tmp, "sent.json"),
      announcedFile: join(tmp, "announced.json"),
      attest: () => ({ ok: true }),
      resolveNamespace: () => ({
        namespace: "ns",
        global: false,
        source: "cwd",
      }),
      hub: { backoffMs: () => 60_000 },
      claude: {
        sessionsDir,
        discover: false,
        homeOf: () => undefined,
        socketsDir: join(tmp, "r"),
        heldFile: join(tmp, "held.json"),
        linksFile: join(tmp, "links.json"),
        guestsFile: join(tmp, "guests.json"),
        stashFile: join(tmp, "stash.json"),
        projectsDir: join(tmp, "projects"),
        mcpConfigFile: join(tmp, ".claude.json"),
        pendingDir: claudePendingDir(ctx.home),
        syncMs: 60_000,
        procStart: () => "t0",
        isRunning: () => true,
      },
      opencode: {
        presenceDir: join(tmp, "ot"),
        spawn: async () => {
          throw new Error("no opencode");
        },
        version: async () => "2.0.32",
        uncertainFile: join(tmp, "ou.json"),
      },
      codex: {
        home: join(tmp, "cx"),
        discover: false,
        resolveBin: () => undefined,
        run: async () => {
          throw new Error("no codex");
        },
        takenFile: join(tmp, "ct.json"),
        agentsFile: join(tmp, "ca.json"),
        awayFile: join(tmp, "cw.json"),
        wokenFile: join(tmp, "cn.json"),
      },
      antigravity: {
        cliHome: join(tmp, "agcli"),
        agentsFile: join(tmp, "ag.json"),
        discover: false,
        pids: () => [],
        pluginHome: () => null,
      },
    });
    try {
      expect(daemon.agents.byRef("s-e2e")?.linkHashes).toContain(HASH);
      expect(readPendingProofs(claudePendingDir(ctx.home))).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });
});
