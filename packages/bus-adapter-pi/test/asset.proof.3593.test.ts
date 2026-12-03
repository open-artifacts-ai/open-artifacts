// #3593 Phase 1: a Pi session keeps one proof value across daemon restarts
// (the header never changes), and an offer the daemon did not take retries on a
// timer: 1, 2, 4, 8 s, then every 15 s, until it binds. Fake timers only; no sleeps.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINK_PROOF_HEADER } from "@oa/bus-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import oa_bus from "../assets/oa-bus.ts";

type Frame = Record<string, unknown> & { type: string; id: string };
const servers: Server[] = [];
const sockets: Socket[] = [];
const shutdowns: (() => Promise<void>)[] = [];
let home: string;
let bindFrom = 0;
/** The link_proof with this 1-based number gets no reply. */
let holdAt = 0;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function daemon() {
  const proofs: string[] = [];
  const server = createServer((sock) => {
    sockets.push(sock);
    let buf = "";
    sock.on("data", (c) => {
      buf += c.toString();
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        const f = JSON.parse(buf.slice(0, i)) as Frame;
        buf = buf.slice(i + 1);
        const send = (o: object) =>
          sock.write(`${JSON.stringify({ v: 1, id: f.id, ...o })}\n`);
        if (f.type === "hello")
          send({
            type: "welcome",
            agent_ref: f.agent_ref,
            bus_name: "x",
            namespace: "ns",
            global: false,
            caps: ["link"],
          });
        else if (f.type === "link_proof") {
          proofs.push(String(f.hash));
          if (proofs.length !== holdAt)
            send({ type: "link_proofed", bound: proofs.length > bindFrom });
        } else if (f.type === "habits") send({ type: "habits", rules: null });
        else if (f.type === "self")
          send({ type: "agent", agent: { name: "x", global: false } });
      }
    });
  });
  await new Promise<void>((r) =>
    server.listen(join(home, "daemon.sock"), () => r()),
  );
  servers.push(server);
  return { proofs, drop: () => sockets.at(-1)?.destroy() };
}

type Reg = { name: string; config: Record<string, unknown> };
const proofOf = (r: Reg) =>
  (r.config.headers as Record<string, string> | undefined)?.[LINK_PROOF_HEADER];
const ctx = () => ({
  cwd: "/work/repo",
  sessionManager: { getSessionId: () => "pi-3593", getSessionName: () => "P" },
});

function pi() {
  const handlers = new Map<string, ((e: unknown, c: unknown) => unknown)[]>();
  const regs: Reg[] = [];
  oa_bus({
    registerTool: () => {},
    on: (e: string, h: (e: unknown, c: unknown) => unknown) =>
      handlers.set(e, [...(handlers.get(e) ?? []), h]),
    sendMessage: () => {},
    registerMcpServer: (name: string, config: Reg["config"]) =>
      regs.push({ name, config: structuredClone(config) }),
    unregisterMcpServer: () => {},
  } as never);
  const emit = async (e: string) => {
    for (const h of handlers.get(e) ?? []) await h({}, ctx());
  };
  shutdowns.push(() => emit("session_shutdown"));
  return { emit, regs };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ob-pi3593-"));
  vi.stubEnv("OA_BUS_HOME", home);
  bindFrom = 0;
  holdAt = 0;
  writeFileSync(
    join(home, "pi-mcp-entry.json"),
    JSON.stringify({
      name: "open-artifacts",
      origin: "https://oa.example.com",
      config: { type: "http", url: "https://oa.example.com/mcp" },
    }),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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

describe("pi proof durability (#3593)", () => {
  it("A+B: a daemon restart keeps the header and offers the same value on the new link", async () => {
    const d = await daemon();
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(p.regs.some(proofOf)).toBe(true));
    const first = p.regs.map(proofOf).find(Boolean) as string;
    const before = p.regs.length;
    d.drop();
    let faked = 0;
    await vi.waitFor(
      async () => {
        await vi.advanceTimersByTimeAsync(500);
        faked += 500;
        expect(faked).toBeLessThanOrEqual(10_000);
        expect(d.proofs).toHaveLength(2);
      },
      { timeout: 5_000, interval: 5 },
    );
    expect(d.proofs).toEqual([sha(first), sha(first)]);
    // No header change, so no new registration that would make Pi reconnect its MCP server.
    expect(p.regs).toHaveLength(before);
    for (const r of p.regs.slice(p.regs.findIndex(proofOf)))
      expect(proofOf(r)).toBe(first);
  });

  it("C: an untaken offer retries after 1, 2, 4, 8 s, then every 15 s, until bound", async () => {
    bindFrom = 7;
    const d = await daemon();
    const p = pi();
    await p.emit("session_start");
    // vi.waitFor would advance the faked clock; yield to the event loop instead.
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 2_000 && !done(); i++)
        await new Promise<void>((r) => setImmediate(r));
      expect(done()).toBe(true);
    };
    // One timer left means the retry is armed (the daemon's answer was handled).
    await until(() => d.proofs.length === 1 && vi.getTimerCount() === 1);
    expect(p.regs.some(proofOf)).toBe(false);
    let n = 1;
    for (const ms of [1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) {
      // Just short of the delay: no retry; at the delay: exactly one.
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(d.proofs).toHaveLength(n);
      await vi.advanceTimersByTimeAsync(1);
      n++;
      await until(() => d.proofs.length === n && vi.getTimerCount() === 1);
    }
    expect(new Set(d.proofs).size).toBe(1);
    // The eighth offer binds: the header appears and the retries stop.
    await vi.advanceTimersByTimeAsync(15_000);
    await until(() => d.proofs.length === 8 && p.regs.some(proofOf));
    await until(() => vi.getTimerCount() === 0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(d.proofs).toHaveLength(8);
  });

  it("C: a link that closes stops the retries", async () => {
    bindFrom = 99;
    const d = await daemon();
    const p = pi();
    await p.emit("session_start");
    await vi.waitFor(() => expect(d.proofs).toHaveLength(1));
    await p.emit("session_shutdown");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(d.proofs).toHaveLength(1);
  });

  it("C: a held offer on a link that closes leaves the next link's retry armed", async () => {
    bindFrom = 99;
    holdAt = 2;
    const d = await daemon();
    const p = pi();
    await p.emit("session_start");
    // vi.waitFor would advance the faked clock; yield to the event loop instead.
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 2_000 && !done(); i++)
        await new Promise<void>((r) => setImmediate(r));
      expect(done()).toBe(true);
    };
    await until(() => d.proofs.length === 1 && vi.getTimerCount() === 1);
    // The first retry is the held offer; its link then closes.
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => d.proofs.length === 2);
    d.drop();
    // The reconnect (3 s) opens link 2; its offer is not taken and arms a retry.
    for (let faked = 0; d.proofs.length < 3 && faked < 10_000; faked += 500) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise<void>((r) => setImmediate(r));
    }
    await until(() => d.proofs.length === 3 && vi.getTimerCount() === 1);
    // Fired with no turn: link 2 gets its link_proof.
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => d.proofs.length === 4);
  });
});
