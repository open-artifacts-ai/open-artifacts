// #1856: a Pi session proves which bus agent it is on the instance's /mcp.
// The extension registers the /mcp server with pi.registerMcpServer(), with
// the proof header only once the daemon says its own link took the proof hash.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINK_PROOF_HEADER } from "@oa/bus-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import oa_bus from "../assets/oa-bus.ts";
import { PI_EXTENSION } from "../src/index.ts";

type Frame = Record<string, unknown> & { type: string; id: string };
const servers: Server[] = [];
const sockets: Socket[] = [];
const shutdowns: (() => Promise<void>)[] = [];
let home: string;

/** What a `link_proof` is answered with, by call number (0-based) across the daemon. */
type Answer = (n: number, hash: string) => Record<string, unknown> | undefined;
const bound: Answer = () => ({ type: "link_proofed", bound: true });

async function daemon(caps: string[] | undefined, answer: Answer = bound) {
  const frames: Frame[][] = [];
  let proofs = 0;
  let settledSeq = 0;
  const server = createServer((sock) => {
    const mine: Frame[] = [];
    frames.push(mine);
    sockets.push(sock);
    let buf = "";
    sock.on("data", (c) => {
      buf += c.toString();
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        const f = JSON.parse(buf.slice(0, i)) as Frame;
        buf = buf.slice(i + 1);
        mine.push(f);
        const send = (o: object) =>
          sock.write(`${JSON.stringify({ v: 1, id: f.id, ...o })}\n`);
        if (f.type === "hello")
          send({
            type: "welcome",
            agent_ref: f.agent_ref,
            bus_name: "x",
            namespace: "ns",
            global: false,
            ...(caps ? { caps } : {}),
          });
        else if (f.type === "link_proof") {
          const a = answer(proofs++, String(f.hash));
          if (a) send(a);
        } else if (f.type === "self")
          send({ type: "agent", agent: { name: "x", global: false } });
      }
    });
  });
  await new Promise<void>((r) =>
    server.listen(join(home, "daemon.sock"), () => r()),
  );
  servers.push(server);
  return {
    frames,
    proofFrames: () =>
      frames.flatMap((c) => c.filter((f) => f.type === "link_proof")),
    drop: () => sockets.at(-1)?.destroy(),
    /**
     * Ends an absence check on an event, not a wait: a delivery is pushed to
     * the newest session link and its ack comes back after every frame that
     * link wrote before it, and after the daemon's answers were handled.
     */
    settled: async () => {
      const n = frames.length - 1;
      const msg_id = `settle-${++settledSeq}`;
      sockets
        .at(-1)
        ?.write(
          `${JSON.stringify({ v: 1, id: "0", type: "deliver", msg_id, from_name: "p", namespace: "ns", body: "settle" })}\n`,
        );
      await vi.waitFor(() =>
        expect(
          frames[n]?.some((f) => f.type === "ack" && f.msg_id === msg_id),
        ).toBe(true),
      );
    },
  };
}

/**
 * Advances the faked clock in steps until `done`; the 3 s reconnect timer and
 * the real socket close settle in between. Bounded at 10 s of faked time.
 */
async function advanceUntil(done: () => boolean) {
  let faked = 0;
  await vi.waitFor(
    async () => {
      await vi.advanceTimersByTimeAsync(500);
      faked += 500;
      expect(faked).toBeLessThanOrEqual(10_000);
      expect(done()).toBe(true);
    },
    { timeout: 5_000, interval: 5 },
  );
}

const ENTRY = {
  name: "open-artifacts",
  // The hub origin install matched the entry on: the header goes only to it.
  origin: "https://oa.example.com",
  config: {
    type: "http",
    url: "https://oa.example.com/mcp",
    headers: { Authorization: "Bearer ${OA_TOKEN}" },
    exposure: "direct",
  },
};
const writeEntry = (entry: unknown = ENTRY) =>
  writeFileSync(join(home, "pi-mcp-entry.json"), JSON.stringify(entry));

type Reg = { name: string; config: Record<string, unknown> };
const proofOf = (r: Reg) =>
  (r.config.headers as Record<string, string> | undefined)?.[LINK_PROOF_HEADER];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let session = "pi-sess-1";
const ctx = (id = session) => ({
  cwd: "/work/repo",
  sessionManager: { getSessionId: () => id, getSessionName: () => "My Pi" },
});
type C = ReturnType<typeof ctx>;

/** A fake Pi; `mcp: false` is one without registerMcpServer (omp, older Pi). */
function pi(opts: { mcp?: boolean; agent?: { kind: string } } = {}) {
  const handlers = new Map<string, ((e: unknown, c: C) => unknown)[]>();
  const regs: Reg[] = [];
  const unregs: string[] = [];
  oa_bus({
    registerTool: () => {},
    on: (e: string, h: (e: unknown, c: C) => unknown) =>
      handlers.set(e, [...(handlers.get(e) ?? []), h]),
    sendMessage: () => {},
    ...(opts.mcp === false
      ? {}
      : {
          registerMcpServer: (name: string, config: Reg["config"]) =>
            regs.push({ name, config: structuredClone(config) }),
          unregisterMcpServer: (name: string) => unregs.push(name),
        }),
  } as never);
  const emit = async (e: string, c: C | Record<string, unknown> = ctx()) => {
    const full = { ...c, ...(opts.agent ? { agent: opts.agent } : {}) } as C;
    for (const h of handlers.get(e) ?? []) await h({}, full);
  };
  shutdowns.push(() => emit("session_shutdown"));
  return { emit, regs, unregs };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ob-pi1856-"));
  vi.stubEnv("OA_BUS_HOME", home);
  session = "pi-sess-1";
});
afterEach(async () => {
  for (const s of shutdowns.splice(0)) await s();
  vi.useRealTimers();
  for (const s of sockets.splice(0)) s.destroy();
  await Promise.all(
    servers.splice(0).map((s) => new Promise((r) => s.close(r))),
  );
  vi.unstubAllEnvs();
});

describe("pi session proof on /mcp (#1856)", () => {
  it("keeps the proof header name the server reads", () => {
    expect(readFileSync(PI_EXTENSION, "utf8")).toContain(
      `"${LINK_PROOF_HEADER}"`,
    );
  });

  it("lists the link cap in hello", async () => {
    const d = await daemon(["link"]);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(d.frames[0]?.[0]?.caps).toContain("link"));
  });

  it("registers the entry with no header first, then with the proof once the daemon bound it", async () => {
    writeEntry();
    const d = await daemon(["link"]);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs.length).toBeGreaterThanOrEqual(2));
    const [first, second] = p.regs;
    // The first one is the plain entry: the server works unlinked.
    expect(first.name).toBe("open-artifacts");
    expect(first.config).toEqual(ENTRY.config);
    // The second adds the header beside the entry's own, and nothing else changes.
    const proof = proofOf(second);
    expect(proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.config).toEqual({
      ...ENTRY.config,
      headers: { ...ENTRY.config.headers, [LINK_PROOF_HEADER]: proof },
    });
    // One helloed frame: the hash only, no pid, never the proof itself.
    const [frame] = d.proofFrames();
    expect(frame.type).toBe("link_proof");
    expect(frame.hash).toBe(sha(proof as string));
    expect(frame).not.toHaveProperty("pid");
    expect(JSON.stringify(d.frames)).not.toContain(proof as string);
  });

  it("registers no header before the daemon has answered", async () => {
    writeEntry();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The daemon takes the frame and never answers.
    const d = await daemon(["link"], () => undefined);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(d.proofFrames()).toHaveLength(1));
    for (const r of p.regs) expect(proofOf(r)).toBeUndefined();
    // Past the 2 s the session waits for an answer: it gives up, still plain.
    await vi.advanceTimersByTimeAsync(2_001);
    expect(p.regs.length).toBeGreaterThanOrEqual(1);
    for (const r of p.regs) expect(proofOf(r)).toBeUndefined();
  });

  it("registers no header when the daemon says it did not bind, and retries at most once a minute", async () => {
    writeEntry();
    vi.useFakeTimers({ toFake: ["Date"] });
    const d = await daemon(["link"], (n) =>
      n === 0
        ? { type: "link_proofed", bound: false }
        : { type: "link_proofed", bound: true },
    );
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(d.proofFrames()).toHaveLength(1));
    // Turns inside the minute do not offer again.
    vi.setSystemTime(Date.now() + 30_000);
    await p.emit("turn_start");
    await p.emit("turn_start");
    expect(d.proofFrames()).toHaveLength(1);
    for (const r of p.regs) expect(proofOf(r)).toBeUndefined();
    // After it, one more offer of the same proof; once bound, the header appears.
    vi.setSystemTime(Date.now() + 31_000);
    await p.emit("turn_start");
    await vi.waitFor(() => expect(d.proofFrames()).toHaveLength(2));
    expect(d.proofFrames()[1].hash).toBe(d.proofFrames()[0].hash);
    await vi.waitFor(() => expect(p.regs.some(proofOf)).toBe(true));
    // Bound: later turns do not offer again.
    vi.setSystemTime(Date.now() + 120_000);
    await p.emit("turn_start");
    expect(d.proofFrames()).toHaveLength(2);
  });

  it("an older daemon (no link in welcome) gets no frame and no header", async () => {
    writeEntry();
    const d = await daemon(undefined);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs.length).toBeGreaterThanOrEqual(1));
    await vi.waitFor(() => expect(d.frames).toHaveLength(1));
    await d.settled();
    expect(d.proofFrames()).toHaveLength(0);
    for (const r of p.regs) expect(proofOf(r)).toBeUndefined();
  });

  it("registers the plain entry with no daemon at all", async () => {
    writeEntry();
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs).toHaveLength(1));
    expect(p.regs[0].config).toEqual(ENTRY.config);
  });

  it("a link loss keeps the last header (no Pi reconnect), and the next bind replaces it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    writeEntry();
    const d = await daemon(["link"]);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs.some(proofOf)).toBe(true));
    const first = p.regs.map(proofOf).find(Boolean) as string;
    d.drop();
    // The link comes back after the retry delay (3 s) with a new proof.
    await advanceUntil(() => p.regs.map(proofOf).filter(Boolean).length === 2);
    const second = p.regs.map(proofOf).filter(Boolean)[1] as string;
    expect(second).not.toBe(first);
    expect(d.proofFrames().map((f) => f.hash)).toEqual([
      sha(first),
      sha(second),
    ]);
    // Never a plain registration in between: that would reconnect the MCP server.
    const seq = p.regs.map((r) => proofOf(r) ?? "-");
    expect(seq.slice(seq.indexOf(first))).toEqual([first, second]);
  });

  it("two sessions in one process get different proofs, each hashed to its own link", async () => {
    writeEntry();
    const d = await daemon(["link"]);
    const a = pi();
    const b = pi();
    await a.emit("session_start", ctx("pi-sess-A"));
    await b.emit("session_start", ctx("pi-sess-B"));
    await vi.waitFor(() => expect(a.regs.some(proofOf)).toBe(true));
    await vi.waitFor(() => expect(b.regs.some(proofOf)).toBe(true));
    const pa = a.regs.map(proofOf).find(Boolean) as string;
    const pb = b.regs.map(proofOf).find(Boolean) as string;
    expect(pa).not.toBe(pb);
    // Each proof's hash went on the connection of the session that holds it.
    const owner = (hash: string) =>
      d.frames.findIndex((c) =>
        c.some((f) => f.type === "link_proof" && f.hash === hash),
      );
    const ha = d.frames.findIndex((c) =>
      c.some((f) => f.type === "hello" && f.agent_ref === "pi-sess-A"),
    );
    const hb = d.frames.findIndex((c) =>
      c.some((f) => f.type === "hello" && f.agent_ref === "pi-sess-B"),
    );
    expect(owner(sha(pa))).toBe(ha);
    expect(owner(sha(pb))).toBe(hb);
  });

  it("one session that switches to another gets a new proof and drops the old header", async () => {
    writeEntry();
    await daemon(["link"]);
    const p = pi();
    await p.emit("session_start", ctx("pi-sess-A"));
    await vi.waitFor(() => expect(p.regs.some(proofOf)).toBe(true));
    const a = p.regs.map(proofOf).find(Boolean) as string;
    await p.emit("session_shutdown", ctx("pi-sess-A"));
    await p.emit("session_start", ctx("pi-sess-B"));
    await vi.waitFor(() =>
      expect(p.regs.map(proofOf).filter(Boolean)).toHaveLength(2),
    );
    expect(p.regs.map(proofOf).filter(Boolean)[1]).not.toBe(a);
  });

  it("a proof answered after the link closed is never registered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    writeEntry();
    const d = await daemon(["link"], () => undefined);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(d.proofFrames()).toHaveLength(1));
    d.drop();
    // The lost link's offer has ended once the session offers on its new link.
    await advanceUntil(() => d.proofFrames().length === 2);
    for (const r of p.regs) expect(proofOf(r)).toBeUndefined();
  });

  it("shutdown puts the plain entry back, so no proof outlives the session", async () => {
    writeEntry();
    await daemon(["link"]);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs.some(proofOf)).toBe(true));
    await p.emit("session_shutdown");
    expect(proofOf(p.regs.at(-1) as Reg)).toBeUndefined();
  });

  it("does nothing without the install's entry file, on omp, or on a Pi with no registerMcpServer", async () => {
    // No entry file.
    const d = await daemon(["link"]);
    const none = pi();
    await none.emit("session_start");
    await vi.waitFor(() => expect(d.frames).toHaveLength(1));
    await d.settled();
    expect(none.regs).toHaveLength(0);
    expect(d.proofFrames()).toHaveLength(0);
    // The entry exists: omp and an old Pi still link and send no proof.
    writeEntry();
    const omp = pi({ agent: { kind: "main" } });
    await omp.emit("session_start", ctx("omp-1"));
    const old = pi({ mcp: false });
    await old.emit("session_start", ctx("old-1"));
    await vi.waitFor(() => expect(d.frames).toHaveLength(3));
    await d.settled();
    expect(omp.regs).toHaveLength(0);
    expect(d.proofFrames()).toHaveLength(0);
  });

  it("strips a proof header the user set, in the plain and the proven registration", async () => {
    writeEntry({
      ...ENTRY,
      config: {
        ...ENTRY.config,
        headers: {
          Authorization: "Bearer x",
          "x-oa-agent-proof-token": "someone-elses",
        },
      },
    });
    await daemon(["link"]);
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs.some(proofOf)).toBe(true));
    for (const r of p.regs) {
      const h = r.config.headers as Record<string, string>;
      expect(Object.keys(h).filter((k) => /proof/i.test(k))).toEqual(
        proofOf(r) ? [LINK_PROOF_HEADER] : [],
      );
      expect(JSON.stringify(h)).not.toContain("someone-elses");
      expect(h.Authorization).toBe("Bearer x");
    }
  });

  it("an entry that is not on the hub's origin is registered plain and sends no proof", async () => {
    for (const bad of [
      { ...ENTRY, config: { ...ENTRY.config, url: "https://evil.test/mcp" } },
      { name: ENTRY.name, config: ENTRY.config },
      { ...ENTRY, config: { ...ENTRY.config, url: "not a url" } },
    ]) {
      writeEntry(bad);
      const d = await daemon(["link"]);
      const p = pi();
      await p.emit("session_start");
      await vi.waitFor(() => expect(d.frames).toHaveLength(1));
      await vi.waitFor(() => expect(p.regs.length).toBeGreaterThan(0));
      await d.settled();
      expect(d.proofFrames()).toHaveLength(0);
      for (const r of p.regs) expect(proofOf(r)).toBeUndefined();
      await p.emit("session_shutdown");
      sockets.splice(0).forEach((x) => void x.destroy());
      await Promise.all(
        servers.splice(0).map((x) => new Promise((r) => x.close(r))),
      );
    }
  });

  it("an entry file it cannot use leaves Pi as it was", async () => {
    const d = await daemon(["link"]);
    const bads = [
      "not json",
      JSON.stringify({ name: "bad name!", config: {} }),
      JSON.stringify({ name: "x", config: "nope" }),
    ];
    for (const [i, bad] of bads.entries()) {
      writeFileSync(join(home, "pi-mcp-entry.json"), bad);
      const p = pi();
      await p.emit("session_start");
      await vi.waitFor(() => expect(d.frames).toHaveLength(i + 1));
      await d.settled();
      expect(p.regs).toHaveLength(0);
    }
  });

  it("a registerMcpServer that throws does not break the link", async () => {
    writeEntry();
    const d = await daemon(["link"]);
    const handlers = new Map<string, ((e: unknown, c: C) => unknown)[]>();
    oa_bus({
      registerTool: () => {},
      on: (e: string, h: (e: unknown, c: C) => unknown) =>
        handlers.set(e, [...(handlers.get(e) ?? []), h]),
      sendMessage: () => {},
      registerMcpServer: () => {
        throw new Error("conflict");
      },
    } as never);
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx());
    await vi.waitFor(() => expect(d.frames).toHaveLength(1));
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx());
  });

  it("sets direct toolExposure for create_upload and publish_artifact while preserving user overrides (#3167)", async () => {
    writeEntry({
      ...ENTRY,
      config: {
        type: "http",
        url: ENTRY.config.url,
        headers: ENTRY.config.headers,
      },
    });
    const p1 = pi();
    await p1.emit("session_start");
    expect(p1.regs.at(-1)?.config.toolExposure).toEqual({
      create_upload: "direct",
      publish_artifact: "direct",
    });
    await p1.emit("session_shutdown");

    writeEntry({
      ...ENTRY,
      config: {
        type: "http",
        url: ENTRY.config.url,
        headers: ENTRY.config.headers,
        toolExposure: {
          create_upload: "codemode",
          delete_artifact: "hidden",
        },
      },
    });
    const p2 = pi();
    await p2.emit("session_start");
    expect(p2.regs.at(-1)?.config.toolExposure).toEqual({
      create_upload: "codemode",
      publish_artifact: "direct",
      delete_artifact: "hidden",
    });
    await p2.emit("session_shutdown");

    // Explicit server-level exposure ("hidden", "deferred", "codemode") is left untouched.
    for (const exposure of ["hidden", "deferred", "codemode"]) {
      writeEntry({
        ...ENTRY,
        config: {
          type: "http",
          url: ENTRY.config.url,
          headers: ENTRY.config.headers,
          exposure,
        },
      });
      const px = pi();
      await px.emit("session_start");
      expect(px.regs.at(-1)?.config.toolExposure, exposure).toBeUndefined();
      await px.emit("session_shutdown");
    }

    // Wildcard toolExposure rule (publish_* = hidden) must not be overridden by an exact default.
    writeEntry({
      ...ENTRY,
      config: {
        type: "http",
        url: ENTRY.config.url,
        headers: ENTRY.config.headers,
        toolExposure: { "publish_*": "hidden" },
      },
    });
    const p4 = pi();
    await p4.emit("session_start");
    expect(p4.regs.at(-1)?.config.toolExposure).toEqual({
      "publish_*": "hidden",
      create_upload: "direct",
    });
    await p4.emit("session_shutdown");

    // Catch-all wildcard ("*") covers both tools and leaves toolExposure untouched.
    writeEntry({
      ...ENTRY,
      config: {
        type: "http",
        url: ENTRY.config.url,
        headers: ENTRY.config.headers,
        toolExposure: { "*": "codemode" },
      },
    });
    const p5 = pi();
    await p5.emit("session_start");
    expect(p5.regs.at(-1)?.config.toolExposure).toEqual({ "*": "codemode" });
    await p5.emit("session_shutdown");
  });
});
