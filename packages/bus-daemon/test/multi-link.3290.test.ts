// #3290: a single Claude Code session authed to multiple Open Artifacts
// instances links under its own name on every connected instance, while
// keeping per-instance proof isolation (#2793 S4) and guest-on-first-use
// privacy (#2793 S3b). Waits are signals (frames arriving), never sleeps.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  daemonLinkProof,
  daemonLinkProofResult,
  daemonStatus,
} from "@oa/bus-ipc";
import { BUS_CAPS, PING, PONG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { watchUsedToolOf } from "../src/claude-guests.ts";
import { readPendingProofs, writePendingProof } from "../src/claude-pending.ts";
import { daemonHarness, deliverFrame, stopAll, wsServer } from "./helpers.ts";

afterEach(stopAll);

const TOKEN_B = `oa_machine_${"b".repeat(28)}7f3a`;
const TOKEN_C = `oa_machine_${"c".repeat(28)}9d1e`;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_B2 = "d".repeat(64);
const HASH_C = "c".repeat(64);
const SID = "s3290multi";

async function fakeHub() {
  const { wss, url, rejectUpgrades } = await wsServer();
  const raw: string[] = [];
  let sock: WebSocket | undefined;
  wss.on("connection", (ws) => {
    sock = ws;
    ws.on("message", (d) => {
      const text = String(d);
      if (text === PING) ws.send(PONG);
      else raw.push(text);
    });
  });
  const frames = () =>
    raw.map((t) => JSON.parse(t) as { type: string; [k: string]: unknown });
  return {
    url,
    origin: url.replace(/\/hub$/, ""),
    raw,
    of: (type: string) => frames().filter((f) => f.type === type),
    send: (f: object) =>
      (sock as WebSocket).send(JSON.stringify({ v: 1, ...f })),
    close: (code: number) => (sock as WebSocket).close(code),
    revoke: (code = 4403) => {
      rejectUpgrades(401);
      (sock as WebSocket).close(code);
    },
  };
}
type Hub = Awaited<ReturnType<typeof fakeHub>>;

const CAPS = [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.guest, BUS_CAPS.noticeMeta];
const helloOk = {
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1.2.0",
  caps: CAPS,
};

const sessionFile = (
  dir: string,
  pid: number,
  id: string,
  cwd: string,
  name = `name-${id}`,
) =>
  writeFileSync(
    join(dir, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: id,
      procStart: "t0",
      name,
      messagingSocketPath: "",
      cwd,
    }),
  );

const toolUse = (name: string) =>
  `${JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "tu1", name, input: {} }],
    },
  })}\n`;

async function setup(
  opts: {
    instances?: string[];
    hubWithPath?: boolean;
    seedSessions?: boolean;
    syncMs?: number;
    pendingDir?: string;
  } = {},
) {
  const names = opts.instances ?? ["b", "c"];
  const hubs = await Promise.all(names.map(() => fakeHub()));
  const home = mkdtempSync(join(tmpdir(), "ob-3290-"));
  mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
  names.forEach((n, i) => {
    const hub = hubs[i] as Hub;
    writeFileSync(
      join(home, "instances", `${n}.json`),
      JSON.stringify({
        name: n,
        hub: opts.hubWithPath ? hub.url : hub.origin,
        machine_id: "",
        label: "laptop",
        machine_token: n === "b" ? TOKEN_B : TOKEN_C,
      }),
      { mode: 0o600 },
    );
  });
  const sessions = mkdtempSync(join(tmpdir(), "ob-3290-s-"));
  const projects = mkdtempSync(join(tmpdir(), "ob-3290-p-"));
  const config = join(
    mkdtempSync(join(tmpdir(), "ob-3290-c-")),
    ".claude.json",
  );
  const filesDir = mkdtempSync(join(tmpdir(), "ob-3290-f-"));
  if (opts.seedSessions !== false) {
    sessionFile(sessions, 4242, SID, "/a/proj", "OA Product L");
    sessionFile(sessions, 4343, "sb", "/b/proj", "OA Staging L");
  }
  const logs: string[] = [];
  const h = await daemonHarness({
    instancesHome: home,
    homeLookup: (cwd) =>
      cwd.startsWith("/b/") ? { instance: "b" } : { instance: "main" },
    log: (m) => logs.push(m),
    claude: {
      sessionsDir: sessions,
      socketsDir: join(sessions, "r"),
      linksFile: join(filesDir, "claude-links.json"),
      guestsFile: join(filesDir, "claude-guests.json"),
      stashFile: join(filesDir, "claude-stash.json"),
      ...(opts.pendingDir ? { pendingDir: opts.pendingDir } : {}),
      projectsDir: projects,
      mcpConfigFile: config,
      syncMs: opts.syncMs ?? 20,
      procStart: () => "t0",
      isRunning: () => true,
    },
    transports: { "claude-code": async () => ({ ok: true }) },
  });
  const mainOrigin = `http://127.0.0.1:${(h.wss.address() as { port: number }).port}`;
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        "open-artifacts": { type: "http", url: `${mainOrigin}/mcp` },
        ...Object.fromEntries(
          names.map((n, i) => [
            `open-artifacts-${n}`,
            { type: "http", url: `${(hubs[i] as Hub).origin}/mcp` },
          ]),
        ),
      },
    }),
  );
  for (const n of names)
    await vi.waitFor(() => expect(h.daemon.hubs.get(n)?.open).toBe(true));
  h.toDaemon(helloOk);
  for (const hub of hubs) hub.send(helloOk);
  if (opts.seedSessions !== false) {
    await vi.waitFor(() => expect(h.of("agent_up").length).toBeGreaterThan(0));
    if (names.includes("b"))
      await vi.waitFor(() =>
        expect((hubs[0] as Hub).of("agent_up").length).toBeGreaterThan(0),
      );
  }
  return {
    h,
    hubs,
    hubB: hubs[0] as Hub,
    hubC: hubs[1] as Hub | undefined,
    sessions,
    projects,
    guestsFile: join(filesDir, "claude-guests.json"),
    logs,
  };
}

const proof = (
  h: { socketPath: string },
  pid: number,
  hash: string,
  instance?: string,
) =>
  daemonLinkProof({
    path: h.socketPath,
    pid,
    hash,
    ...(instance === undefined ? {} : { instance }),
  });

const writeTranscript = (
  projects: string,
  cwd: string,
  id: string,
  line: string,
) => {
  const dir = join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${id}.jsonl`), line);
};

describe("multi-instance linking (#3290)", () => {
  it("accepts proofs for all connected peer instances without sending frames early, then links as a guest on B and C under the session's own name", async () => {
    const s = await setup({ instances: ["b", "c"] });
    const hubC = s.hubC as Hub;

    // Helper calls for main, b, and c all return true so mcp-proof emits
    // X-OA-Agent-Proof-Token on every connected instance's MCP connection.
    expect(await proof(s.h, 4242, HASH_A)).toBe(true);
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    expect(await proof(s.h, 4242, HASH_C, "c")).toBe(true);

    // Home binds immediately; B and C receive ZERO frames before tool use.
    await vi.waitFor(() => expect(s.h.of("link_bind")).toHaveLength(1));
    expect(s.hubB.of("guest_up")).toEqual([]);
    expect(s.hubB.of("link_bind")).toEqual([]);
    expect(hubC.of("guest_up")).toEqual([]);
    expect(hubC.of("link_bind")).toEqual([]);

    // Stashing peer proofs does not pollute unbound_proofs or mark the session refused.
    const st = await daemonStatus({ path: s.h.socketPath, timeoutMs: 3000 });
    expect(st.unbound_proofs ?? []).toEqual([]);
    expect(
      st.claude_sessions?.find((x) => x.name === "OA Product L")?.state,
    ).toBe("linked");

    // First tool calls on B and C trigger proof_seen and link under the session's own name.
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__add_comment") +
        toolUse("mcp__open-artifacts-c__publish_artifact"),
    );
    s.hubB.send({ id: "pb", type: "proof_seen", hash: HASH_B });
    hubC.send({ id: "pc", type: "proof_seen", hash: HASH_C });

    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));
    await vi.waitFor(() => expect(hubC.of("link_bind")).toHaveLength(1));

    expect(s.hubB.of("guest_up")[0]).toMatchObject({
      kind: "claude-code",
      proposed_name: "OA Product L",
    });
    expect(hubC.of("guest_up")[0]).toMatchObject({
      kind: "claude-code",
      proposed_name: "OA Product L",
    });
    // Strict per-instance isolation: each hash only ever touched its own hub.
    expect(s.h.raw.join("\n")).not.toContain(HASH_B);
    expect(s.h.raw.join("\n")).not.toContain(HASH_C);
    expect(s.hubB.raw.join("\n")).not.toContain(HASH_A);
    expect(s.hubB.raw.join("\n")).not.toContain(HASH_C);
    expect(hubC.raw.join("\n")).not.toContain(HASH_A);
    expect(hubC.raw.join("\n")).not.toContain(HASH_B);
  });

  it("works symmetrically: a session homed on B links on main too", async () => {
    const s = await setup({ instances: ["b"] });
    expect(await proof(s.h, 4343, HASH_B, "b")).toBe(true);
    expect(await proof(s.h, 4343, HASH_A)).toBe(true);
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));
    expect(s.h.of("guest_up")).toEqual([]);

    writeTranscript(
      s.projects,
      "/b/proj",
      "sb",
      toolUse("mcp__open-artifacts__add_comment"),
    );
    s.h.toDaemon({ id: "pm", type: "proof_seen", hash: HASH_A });

    await vi.waitFor(() => expect(s.h.of("guest_up")).toHaveLength(1));
    await vi.waitFor(() => expect(s.h.of("link_bind")).toHaveLength(1));
    expect(s.h.of("guest_up")[0]).toMatchObject({
      kind: "claude-code",
      proposed_name: "OA Staging L",
    });
    expect(s.h.of("link_bind")[0]).toMatchObject({ hash: HASH_A });
  });

  it("re-proving on an instance where the session is already a guest immediately rebinds the new hash", async () => {
    const s = await setup({ instances: ["b"] });
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__add_comment"),
    );
    s.hubB.send({ id: "pb", type: "proof_seen", hash: HASH_B });
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));

    // Reconnect (/mcp Reconnect or 401 refresh) mints a new proof hash.
    expect(await proof(s.h, 4242, HASH_B2, "b")).toBe(true);
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(2));
    expect(s.hubB.of("link_bind")[1]).toMatchObject({ hash: HASH_B2 });
  });

  it("matches MCP entries even when an instance's saved hub URL carries a /hub path", async () => {
    const s = await setup({ instances: ["b"], hubWithPath: true });
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__add_comment"),
    );
    s.hubB.send({ id: "pb", type: "proof_seen", hash: HASH_B });
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));
  });

  it("claims pending proofs on proof_seen before the next sync tick", async () => {
    // Long sync interval so the test fails if onProofSeen relies on a timer tick.
    const s = await setup({
      instances: ["b"],
      seedSessions: false,
      syncMs: 60_000,
    });
    // Proof arrives before the session file exists -> lands in pendingProofs.
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    // Session starts and immediately calls B's tool before syncMs elapses.
    sessionFile(s.sessions, 4242, SID, "/a/proj", "Fast Starter");
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__publish_artifact"),
    );
    s.hubB.send({ id: "pb", type: "proof_seen", hash: HASH_B });
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));
    expect(s.hubB.of("guest_up")[0]).toMatchObject({
      proposed_name: "Fast Starter",
    });
  });

  it("uses a hub-assigned role name on guests and updates it in place on rename without guest_down", async () => {
    const s = await setup({ instances: ["b"] });
    const up = s.h.of("agent_up")[0] as { id: string; agent_ref: string };
    s.h.toDaemon({
      id: up.id,
      type: "agent_ok",
      agent_ref: up.agent_ref,
      bus_name: "OA Product L",
    });
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__add_comment"),
    );
    s.hubB.send({ id: "pb", type: "proof_seen", hash: HASH_B });
    await vi.waitFor(() => expect(s.hubB.of("guest_up")).toHaveLength(1));
    expect(s.hubB.of("guest_up")[0]).toMatchObject({
      proposed_name: "OA Product L",
    });

    // Hub-initiated role rename (#3389): sessionName stays old, busName becomes role name.
    s.h.toDaemon({
      id: "rn1",
      type: "renamed",
      agent_ref: SID,
      bus_name: "OA Lead W",
    });
    await vi.waitFor(() => expect(s.hubB.of("guest_up")).toHaveLength(2));
    expect(s.hubB.of("guest_up")[1]).toMatchObject({
      agent_ref: s.hubB.of("guest_up")[0]?.agent_ref,
      proposed_name: "OA Lead W",
    });
    expect(s.hubB.of("guest_down")).toEqual([]);
  });

  it("refuses unknown and revoked instances with explicit reason so mcp-proof reports link failure without emitting a proof", async () => {
    const s = await setup({ instances: ["b"] });
    expect(
      await daemonLinkProofResult({
        path: s.h.socketPath,
        pid: 4242,
        hash: HASH_C,
        instance: "nope",
      }),
    ).toEqual({ bound: false, reason: "not_added" });
    // Revoke B on the wire (401 on reconnect after close).
    s.hubB.revoke();
    await vi.waitFor(() =>
      expect(s.logs.some((l) => l.includes("revoked this machine"))).toBe(true),
    );
    expect(s.h.daemon.hubs.get("b")?.open).toBe(false);
    expect(
      await daemonLinkProofResult({
        path: s.h.socketPath,
        pid: 4242,
        hash: HASH_B,
        instance: "b",
      }),
    ).toEqual({ bound: false, reason: "revoked" });
    expect(s.logs.filter((l) => l.includes("dropped a proof")).length).toBe(2);
    expect(s.h.raw.join("\n")).not.toContain(HASH_C);
    expect(s.h.raw.join("\n")).not.toContain(HASH_B);
  });

  it("refuses unknown lanes before session adoption and adopts pendingProofs pids when discover is false (--alongside)", async () => {
    const s = await setup({ instances: ["b"], seedSessions: false });
    // Even before sessions/<pid>.json exists, an unknown instance is refused immediately.
    expect(
      await daemonLinkProofResult({
        path: s.h.socketPath,
        pid: 4242,
        hash: HASH_C,
        instance: "nope",
      }),
    ).toEqual({ bound: false, reason: "not_added" });

    // Start a second harness with discover: false (--alongside), send proofs
    // before the session file exists, then create the session file and fire proof_seen.
    const hubB2 = await fakeHub();
    const home = mkdtempSync(join(tmpdir(), "ob-3290-along-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: hubB2.origin,
        machine_id: "",
        label: "laptop",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );
    const sessions = mkdtempSync(join(tmpdir(), "ob-3290-along-s-"));
    const projects = mkdtempSync(join(tmpdir(), "ob-3290-along-p-"));
    const cfg = join(home, "claude.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        mcpServers: {
          "open-artifacts-b": { type: "http", url: `${hubB2.origin}/mcp` },
        },
      }),
    );
    const h2 = await daemonHarness({
      instancesHome: home,
      homeLookup: () => ({ instance: "main" }),
      claude: {
        sessionsDir: sessions,
        socketsDir: join(sessions, "r"),
        syncMs: 3_600_000,
        procStart: () => "t0",
        isRunning: () => true,
        discover: false,
        projectsDir: projects,
        mcpConfigFile: cfg,
      },
      transports: { "claude-code": async () => ({ ok: true }) },
    });
    await vi.waitFor(() => expect(h2.daemon.hubs.get("b")?.open).toBe(true));
    h2.toDaemon(helloOk);
    hubB2.send(helloOk);

    // Proofs arrive BEFORE session file exists (go into pendingProofs).
    expect(await proof(h2, 4242, HASH_A)).toBe(true);
    expect(await proof(h2, 4242, HASH_B, "b")).toBe(true);
    expect(
      await daemonLinkProofResult({
        path: h2.socketPath,
        pid: 4242,
        hash: HASH_C,
        instance: "nope",
      }),
    ).toEqual({ bound: false, reason: "not_added" });

    // Session file and B transcript appear; proof_seen triggers syncClaude()
    // which must adopt pid 4242 despite discover: false and link on both A and B.
    sessionFile(sessions, 4242, SID, "/a/proj", "Alongside Lead");
    writeTranscript(
      projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__publish_artifact"),
    );
    hubB2.send({ id: "pb", type: "proof_seen", hash: HASH_B });
    await vi.waitFor(() => expect(h2.of("agent_up")).toHaveLength(1));
    await vi.waitFor(() => expect(hubB2.of("link_bind")).toHaveLength(1));
    expect(hubB2.of("guest_up")[0]).toMatchObject({
      proposed_name: "Alongside Lead",
    });
  });

  it("watches an existing transcript when proof_seen beats Claude's JSONL tool_use flush", async () => {
    const s = await setup({ instances: ["b"] });
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    // Transcript already exists (user prompt written), but tool_use for B has NOT flushed yet.
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "publish to B" } })}\n`,
    );
    s.hubB.send({ id: "pb-early", type: "proof_seen", hash: HASH_B });
    // Flush the tool_use line right after proof_seen arrives; fs.watch wakes onProofSeen.
    queueMicrotask(() => {
      writeTranscript(
        s.projects,
        "/a/proj",
        SID,
        toolUse("mcp__open-artifacts-b__publish_artifact"),
      );
    });
    await vi.waitFor(() => expect(s.hubB.of("guest_up")).toHaveLength(1));
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));
    expect(s.hubB.of("link_bind")[0]).toMatchObject({ hash: HASH_B });
  });

  it("watchUsedToolOf cancel before setup and after setup both resolve false even after a matching append", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-3290-cancel-"));
    const prefix = "mcp__open-artifacts-b__";
    const userLine = `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`;

    // Case 1: cancel immediately while paused on the initial read, then append matching tool_use.
    const f1 = join(dir, "s1.jsonl");
    writeFileSync(f1, userLine);
    const w1 = watchUsedToolOf(f1, [prefix], 60_000);
    w1.cancel();
    appendFileSync(f1, toolUse(`${prefix}publish_artifact`));
    expect(await w1.promise).toBe(false);

    // Case 2: cancel while the initial read already finds a match (must still return false).
    const f2 = join(dir, "s2.jsonl");
    writeFileSync(f2, toolUse(`${prefix}publish_artifact`));
    const w2 = watchUsedToolOf(f2, [prefix], 60_000);
    w2.cancel();
    expect(await w2.promise).toBe(false);

    // Case 3: cancel after watcher setup (non-matching file, wait until initial read settles
    // via a second probe on the same file), then append matching tool_use.
    const f3 = join(dir, "s3.jsonl");
    writeFileSync(f3, userLine);
    const w3 = watchUsedToolOf(f3, [prefix], 60_000);
    // Let the initial async stream read finish so watch() is attached.
    expect(await watchUsedToolOf(f3, [prefix], 0).promise).toBe(false);
    await new Promise<void>((r) => setImmediate(r));
    w3.cancel();
    appendFileSync(f3, toolUse(`${prefix}publish_artifact`));
    expect(await w3.promise).toBe(false);
  });

  it("daemon.stop() cancels an in-flight transcript watch and never persists a guest after shutdown", async () => {
    const s = await setup({ instances: ["b"] });
    const guestsFile = s.guestsFile;
    expect(await proof(s.h, 4242, HASH_B, "b")).toBe(true);
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "publish to B" } })}\n`,
    );
    s.hubB.send({ id: "pb-stop", type: "proof_seen", hash: HASH_B });
    // An in-order deliver on hubB guarantees proof_seen has been received and
    // watchUsedToolOf is in flight before stop() runs.
    s.hubB.send(deliverFrame("1".repeat(16), "sb"));
    await vi.waitFor(() => expect(s.hubB.of("ack")).toHaveLength(1));
    await s.h.daemon.stop();
    // Matching tool_use arrives AFTER daemon.stop(): must never emit guest_up or write claude-guests.json.
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__publish_artifact"),
    );
    await new Promise<void>((r) => setImmediate(r));
    expect(s.hubB.of("guest_up")).toEqual([]);
    expect(existsSync(guestsFile)).toBe(false);
  });

  it("drains a spooled proof for a peer instance into the guest stash on daemon start (#3289 + #3290)", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-3290-pend-"));
    // Both a live peer instance ("b") and an unknown instance ("nope") spooled while daemon was down.
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH_B,
      at: Date.now(),
      procStart: "t0",
      instance: "b",
      reason: "daemon_unreachable",
    });
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH_C,
      at: Date.now(),
      procStart: "t0",
      instance: "nope",
      reason: "daemon_unreachable",
    });
    const s = await setup({ instances: ["b"], pendingDir });
    expect(readPendingProofs(pendingDir)).toEqual([]);
    expect(
      s.logs.some((l) => l.includes("stashed a proof for the instance b")),
    ).toBe(true);
    expect(
      s.logs.some((l) => l.includes("dropped a proof for the instance nope")),
    ).toBe(true);
    // First write on B fires proof_seen -> joins as guest using the drained peer stash.
    writeTranscript(
      s.projects,
      "/a/proj",
      SID,
      toolUse("mcp__open-artifacts-b__publish_artifact"),
    );
    s.hubB.send({ id: "pb-pend", type: "proof_seen", hash: HASH_B });
    await vi.waitFor(() => expect(s.hubB.of("guest_up")).toHaveLength(1));
    await vi.waitFor(() => expect(s.hubB.of("link_bind")).toHaveLength(1));
    expect(s.hubB.of("link_bind")[0]).toMatchObject({ hash: HASH_B });
  });
});
