import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { get as httpGet, createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { tokenHash } from "../src/config.ts";
import { HubConnection, type HubOptions } from "../src/hub.ts";
import { runDaemon } from "../src/index.ts";
import {
  closeAll,
  daemonHarness,
  eventCounter,
  PROBE,
  probeWs,
  stopAll,
  wsServer,
} from "./helpers.ts";

const servers: WebSocketServer[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))),
  );
  await closeAll();
});

async function listen(wss: WebSocketServer): Promise<string> {
  servers.push(wss);
  if (!wss.address()) {
    await new Promise<void>((r) => wss.once("listening", () => r()));
  }
  const addr = wss.address() as { port: number };
  return `ws://127.0.0.1:${addr.port}/hub`;
}

/** The http twin of `probeWs`: answered after any upgrade the daemon began before it. */
async function probeHttp(base: string) {
  await new Promise<void>((resolve, reject) => {
    httpGet(`${base}${PROBE}`, (res) => {
      res.resume();
      res.once("end", () => resolve());
    }).on("error", reject);
  });
}
const fakeTimers = () =>
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

const types = (seen: unknown[]) =>
  seen.map((f) => (f as { type: string }).type);

function opts(url: string, over: Partial<HubOptions> = {}): HubOptions {
  return {
    url,
    token: "oa_machine_x",
    label: "laptop",
    version: "0.1.0",
    sessions: () => ({ open: ["a1"], closed: ["b2"] }),
    onFrame: () => {},
    onRevoked: () => {},
    onOpen: () => {},
    backoffMs: () => 10,
    ...over,
  };
}

describe("hub connection", () => {
  it("sends hello, then sessions on every reconnect", async () => {
    const seen: unknown[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss.on("connection", (ws, req) => {
      expect(req.headers.authorization).toBe("Bearer oa_machine_x");
      ws.on("message", (d) => seen.push(JSON.parse(String(d))));
    });
    const hub = new HubConnection(opts(await listen(wss)));
    hub.start();
    await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2));
    expect(seen[0]).toMatchObject({
      v: 1,
      type: "hello",
      machine_label: "laptop",
    });
    expect(seen[1]).toMatchObject({
      v: 1,
      type: "sessions",
      open: ["a1"],
      closed: ["b2"],
    });
    wss.clients.forEach((c) => {
      c.close();
    });
    await vi.waitFor(() =>
      expect(types(seen).filter((t) => t === "hello").length).toBe(2),
    );
    await vi.waitFor(() =>
      expect(types(seen).filter((t) => t === "sessions").length).toBe(2),
    );
    hub.stop();
  });

  it("reconnects on close 4403 without reporting revocation when upgrade still succeeds (#4833)", async () => {
    const { wss, url } = await wsServer();
    let connections = 0;
    wss.on("connection", (ws, req) => {
      if (req.url === PROBE) return;
      connections++;
      if (connections === 1) ws.close(4403, "access changed");
    });
    const onRevoked = vi.fn();
    let opens = 0;
    let secondOpen!: () => void;
    const gotSecondOpen = new Promise<void>((r) => {
      secondOpen = r;
    });
    const hub = new HubConnection(
      opts(url, {
        backoffMs: () => 0,
        onRevoked,
        onOpen: () => {
          opens++;
          if (opens === 2) secondOpen();
        },
      }),
    );
    hub.start();
    await gotSecondOpen;
    expect(onRevoked).not.toHaveBeenCalled();
    expect(hub.open).toBe(true);
    expect(connections).toBe(2);
    hub.stop();
  });

  it("stops and reports revocation when close 4403 is followed by HTTP 401 on reconnect (#4833)", async () => {
    const { wss, url, upgradeAttempts, rejectUpgrades } = await wsServer();
    let connections = 0;
    wss.on("connection", (ws, req) => {
      if (req.url === PROBE) return;
      connections++;
      rejectUpgrades(401);
      ws.close(4403, "revoked");
    });
    let closed!: () => void;
    const gotClose = new Promise<void>((r) => {
      closed = r;
    });
    let revoked!: () => void;
    const gotRevoked = new Promise<void>((r) => {
      revoked = r;
    });
    const onRevoked = vi.fn(revoked);
    fakeTimers();
    try {
      const hub = new HubConnection(
        opts(url, { backoffMs: () => 20, onClose: closed, onRevoked }),
      );
      hub.start();
      await gotClose;
      await Promise.resolve(); // close handler scheduled the reconnect timer
      await vi.advanceTimersByTimeAsync(20);
      await gotRevoked;
      expect(onRevoked).toHaveBeenCalledOnce();
      expect(hub.reconnecting).toBe(false);
      // A reconnect timer, if one were set after the 401, would fire in this minute.
      await vi.advanceTimersByTimeAsync(60_000);
      await probeWs(url);
      expect(connections).toBe(1);
      expect(upgradeAttempts.map((a) => a.status)).toEqual([101, 401]);
      hub.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([4403, 1012])(
    "repeated hello_ok + immediate %d close backs off exponentially and resets only after stableMs (#4833)",
    async (closeCode) => {
      const { wss, url, upgradeAttempts } = await wsServer();
      let holdOpen = false;
      let currentWs: WebSocket | undefined;
      wss.on("connection", (ws, req) => {
        if (req.url === PROBE) return;
        currentWs = ws;
        ws.on("message", (d) => {
          const msg = JSON.parse(String(d)) as { id: string; type: string };
          if (msg.type !== "hello") return;
          ws.send(
            JSON.stringify({
              v: 1,
              id: msg.id,
              type: "hello_ok",
              machine_id: "1".repeat(16),
              machine_label: "laptop",
              server_version: "1.2.0",
            }),
          );
          if (!holdOpen) ws.close(closeCode, "access changed");
        });
      });
      const helloOkSeen = eventCounter();
      const closedSeen = eventCounter();
      const onRevoked = vi.fn();
      vi.spyOn(Math, "random").mockReturnValue(1);
      fakeTimers();
      const hub = new HubConnection(
        opts(url, {
          // Exercise defaultBackoff: with Math.random() === 1, delays are 500, 1000, 2000, 4000...
          backoffMs: undefined,
          stableMs: 10_000,
          onFrame: (f) => {
            if (f.type === "hello_ok") helloOkSeen.hook();
          },
          onClose: () => closedSeen.hook(),
          onRevoked,
        }),
      );
      try {
        hub.start();
        // Attempt 0: connect #1 gets hello_ok, immediately closes -> 500 ms backoff.
        await helloOkSeen.reach(1);
        await closedSeen.reach(1);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(499);
        await probeWs(url);
        expect(upgradeAttempts).toHaveLength(1);

        // Attempt 1: connect #2 gets hello_ok, immediately closes -> 1000 ms backoff
        // (would loop at 500 ms if hello_ok wrongly reset backoff).
        await vi.advanceTimersByTimeAsync(1);
        await helloOkSeen.reach(2);
        await closedSeen.reach(2);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(999);
        await probeWs(url);
        expect(upgradeAttempts).toHaveLength(2);

        // Attempt 2: connect #3 gets hello_ok, immediately closes -> 2000 ms backoff.
        await vi.advanceTimersByTimeAsync(1);
        await helloOkSeen.reach(3);
        await closedSeen.reach(3);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1999);
        await probeWs(url);
        expect(upgradeAttempts).toHaveLength(3);

        // Attempt 3: connect #4 stays open for 9_999 ms (just shy of stableMs), then closes ->
        // stability timer was cleared on close, so backoff keeps growing (4000 ms).
        holdOpen = true;
        await vi.advanceTimersByTimeAsync(1);
        await helloOkSeen.reach(4);
        expect(hub.open).toBe(true);
        await vi.advanceTimersByTimeAsync(9_999);
        currentWs?.close(closeCode, "access changed");
        await closedSeen.reach(4);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(3999);
        await probeWs(url);
        expect(upgradeAttempts).toHaveLength(4);

        // Connect #5 stays open past stableMs (10_000 ms) -> backoff resets to attempt 0 (500 ms).
        await vi.advanceTimersByTimeAsync(1);
        await helloOkSeen.reach(5);
        expect(hub.open).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);
        currentWs?.close(closeCode, "access changed");
        await closedSeen.reach(5);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(499);
        await probeWs(url);
        expect(upgradeAttempts).toHaveLength(5);

        await vi.advanceTimersByTimeAsync(1);
        await helloOkSeen.reach(6);
        expect(upgradeAttempts).toHaveLength(6);
        expect(onRevoked).not.toHaveBeenCalled();

        // Stopping clears pending stability/reconnect timers: no further connects.
        hub.stop();
        await vi.advanceTimersByTimeAsync(60_000);
        await probeWs(url);
        expect(upgradeAttempts).toHaveLength(6);
      } finally {
        hub.stop();
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    },
  );

  it("does not reconnect when stop() lands during a backoff timer", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let connections = 0;
    wss.on("connection", (ws, req) => {
      if (req.url === PROBE) return;
      connections++;
      ws.close();
    });
    let closed!: () => void;
    const gotClose = new Promise<void>((r) => {
      closed = r;
    });
    const url = await listen(wss);
    fakeTimers();
    try {
      const hub = new HubConnection(
        opts(url, { backoffMs: () => 60, onClose: closed }),
      );
      hub.start();
      await gotClose;
      await Promise.resolve(); // the close handler ran on: the backoff is set
      expect(hub.reconnecting).toBe(true);
      hub.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      await probeWs(url);
      expect(connections).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers decoded frames and survives a throwing onFrame", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss.on("connection", (ws) => {
      ws.send("not json");
      ws.send(JSON.stringify({ v: 1, id: "x", type: "hello" })); // daemon->hub type
      ws.send(
        JSON.stringify({
          v: 1,
          id: "1",
          type: "roster_changed",
          namespace: "n",
        }),
      );
      ws.send(
        JSON.stringify({
          v: 1,
          id: "2",
          type: "roster_changed",
          namespace: "m",
        }),
      );
    });
    const got: unknown[] = [];
    const log = vi.fn();
    const hub = new HubConnection(
      opts(await listen(wss), {
        log,
        onFrame: (f) => {
          got.push(f);
          throw new Error("consumer bug");
        },
      }),
    );
    hub.start();
    await vi.waitFor(() => expect(got.length).toBe(2));
    expect(got[0]).toMatchObject({ type: "roster_changed", namespace: "n" });
    expect(hub.open).toBe(true);
    expect(JSON.stringify(log.mock.calls)).not.toContain("oa_machine_x");
    hub.stop();
  });
});

describe("a frame the encoder refuses", () => {
  it("is not sent, is logged without its body, and the daemon keeps going", async () => {
    const { encodeFrame } = await import("@oa/bus-protocol");
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const url = await listen(wss);
    const seen: { type: string; body?: string }[] = [];
    wss.on("connection", (ws) =>
      ws.on("message", (d) => seen.push(JSON.parse(String(d)))),
    );
    const log = vi.fn();
    let opened!: () => void;
    const open = new Promise<void>((r) => {
      opened = r;
    });
    const hub = new HubConnection(
      opts(url, {
        log,
        onOpen: () => opened(),
        encode: (f) => {
          if (f.type === "send") throw new RangeError("lone surrogate");
          return encodeFrame(f);
        },
      }),
    );
    hub.start();
    await open;
    const ok = hub.send({
      v: 1,
      id: "s1",
      type: "send",
      from_ref: "a1",
      to_name: "peer",
      body: "SECRET-BODY",
    });
    expect(ok).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/could not encode/));
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET-BODY");
    expect(hub.send({ v: 1, id: "l1", type: "list", from_ref: "a1" })).toBe(
      true,
    );
    await vi.waitFor(() => expect(types(seen)).toContain("list"));
    expect(types(seen)).not.toContain("send");
    hub.stop();
  });
});

describe("pacing and rate limits", () => {
  it("queues a burst behind hello and sessions, paced, and refuses when closed", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const seen: { type: string; at: number }[] = [];
    wss.on("connection", (ws) =>
      ws.on("message", (d) =>
        seen.push({ type: JSON.parse(String(d)).type, at: Date.now() }),
      ),
    );
    const accepted: boolean[] = [];
    let opened!: () => void;
    const open = new Promise<void>((r) => {
      opened = r;
    });
    const h2: HubConnection = new HubConnection(
      opts(await listen(wss), {
        onOpen: () => {
          for (let i = 0; i < 60; i++)
            accepted.push(
              h2.send({ v: 1, id: `l${i}`, type: "list", from_ref: "a1" }),
            );
          opened();
        },
      }),
    );
    expect(h2.send({ v: 1, id: "l0", type: "list", from_ref: "a1" })).toBe(
      false,
    );
    h2.start();
    await open;
    expect(accepted.every(Boolean)).toBe(true);
    await vi.waitFor(() => expect(seen.length).toBe(62), { timeout: 5000 });
    expect(types(seen).slice(0, 2)).toEqual(["hello", "sessions"]);
    // 62 frames at 35/s after a burst of 5: well over a second.
    expect(seen[61].at - seen[0].at).toBeGreaterThan(1000);
    h2.stop();
  });

  it("drops what is queued when the link closes", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let conns = 0;
    const seen: { conn: number; id: string }[] = [];
    wss.on("connection", (ws, req) => {
      if (req.url === PROBE) return;
      conns++;
      const conn = conns;
      ws.on("message", (d) =>
        seen.push({ conn, id: JSON.parse(String(d)).id }),
      );
    });
    let opened!: () => void;
    const open = new Promise<void>((r) => {
      opened = r;
    });
    let reopened!: () => void;
    const reopen = new Promise<void>((r) => {
      reopened = r;
    });
    let dropped!: () => void;
    const drop = new Promise<void>((r) => {
      dropped = r;
    });
    const url = await listen(wss);
    // The pacer refills on the clock: fake it, so "the queue never replays"
    // is checked past every refill it could have, with no real wait.
    fakeTimers();
    try {
      const hub = new HubConnection(
        opts(url, {
          onOpen: () => {
            if (conns > 1) return reopened();
            for (let i = 0; i < 50; i++)
              hub.send({
                v: 1,
                id: `queued-${i}`,
                type: "list",
                from_ref: "a1",
              });
            opened();
          },
          onClose: () => dropped(),
          backoffMs: () => 10,
        }),
      );
      hub.start();
      await open;
      for (const c of wss.clients) c.terminate();
      await drop;
      await vi.advanceTimersByTimeAsync(10); // the backoff
      await reopen;
      await vi.advanceTimersByTimeAsync(5_000); // far past every refill
      await probeWs(url);
      // What the first link had not written is never replayed on the second.
      // (Matched on a prefix frameId() never makes: a random hello id can start with "q".)
      expect(
        seen.filter((f) => f.conn === 1 && f.id.startsWith("queued-")).length,
      ).toBeLessThan(50);
      expect(
        seen.filter((f) => f.conn === 2 && f.id.startsWith("queued-")),
      ).toEqual([]);
      hub.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits longer after a 'rate limited' close and logs it once", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const at: number[] = [];
    wss.on("connection", (ws) => {
      at.push(Date.now());
      ws.close(1008, "rate limited");
    });
    const log = vi.fn();
    const hub = new HubConnection(
      opts(await listen(wss), {
        log,
        backoffMs: () => 10,
        rateLimitedMs: 300,
      }),
    );
    hub.start();
    await vi.waitFor(() => expect(at.length).toBe(3), { timeout: 3000 });
    await vi.waitFor(() => expect(hub.lastError).toBe("rate limited"));
    hub.stop();
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(290);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(290);
    expect(log.mock.calls.filter(([m]) => /rate limited/.test(m))).toHaveLength(
      1,
    );
  });

  it.each([["bad frame"], [""]])(
    "a 4429 close (reason %j) waits at least the cooldown",
    async (reason) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      const at: number[] = [];
      wss.on("connection", (ws) => {
        at.push(Date.now());
        ws.close(LIMITS.rateLimitCloseCode, reason);
      });
      const hub = new HubConnection(
        opts(await listen(wss), { backoffMs: () => 10, rateLimitedMs: 300 }),
      );
      hub.start();
      // Read before the second connection opens: its `open` clears lastError.
      await vi.waitFor(() => expect(hub.lastError).toBe("rate limited"));
      await vi.waitFor(() => expect(at.length).toBe(2), { timeout: 3000 });
      hub.stop();
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(290);
    },
  );

  it.each([
    [0, 1],
    [1, 1.5],
  ])(
    "the default cooldown is the shared one plus jitter (random %d)",
    async (random, factor) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      wss.on("connection", (ws) => ws.close(LIMITS.rateLimitCloseCode));
      const hub = new HubConnection(
        opts(await listen(wss), { backoffMs: () => 10, stableMs: 60_000 }),
      );
      const spy = vi.spyOn(globalThis, "setTimeout");
      vi.spyOn(Math, "random").mockReturnValue(random);
      hub.start();
      const expected = LIMITS.rateLimitCooldownMs * factor;
      await vi.waitFor(() =>
        expect(spy.mock.calls.map(([, ms]) => ms)).toContain(expected),
      );
      hub.stop();
      vi.restoreAllMocks();
    },
  );

  it("an upgrade answered 429 is a cooldown, never a revoke", async () => {
    const at: number[] = [];
    const { createServer } = await import("node:http");
    const http = createServer((_req, res) => {
      at.push(Date.now());
      res.writeHead(429).end();
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const port = (http.address() as { port: number }).port;
    const onRevoked = vi.fn();
    const hub = new HubConnection(
      opts(`ws://127.0.0.1:${port}`, {
        backoffMs: () => 10,
        rateLimitedMs: 300,
        onRevoked,
      }),
    );
    hub.start();
    await vi.waitFor(() => expect(at.length).toBe(2), { timeout: 3000 });
    hub.stop();
    http.close();
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(290);
    expect(hub.lastError).toBe("rate limited");
    expect(onRevoked).not.toHaveBeenCalled();
  });

  it("an upgrade answered 401 revokes", async () => {
    const { createServer } = await import("node:http");
    const http = createServer((_req, res) =>
      res.writeHead(401, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { code: "unauthorized", message: "Invalid machine token" },
        }),
      ),
    );
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const port = (http.address() as { port: number }).port;
    const onRevoked = vi.fn();
    const hub = new HubConnection(
      opts(`ws://127.0.0.1:${port}`, { onRevoked }),
    );
    hub.start();
    await vi.waitFor(() => expect(onRevoked).toHaveBeenCalled());
    hub.stop();
    http.close();
  });

  it("a plain 1008 close keeps the normal backoff", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const at: number[] = [];
    wss.on("connection", (ws) => {
      at.push(Date.now());
      ws.close(1008, "bad frame");
    });
    const hub = new HubConnection(
      opts(await listen(wss), { backoffMs: () => 10, rateLimitedMs: 5000 }),
    );
    hub.start();
    await vi.waitFor(() => expect(at.length).toBeGreaterThanOrEqual(2), {
      timeout: 2000,
    });
    expect(at[1] - at[0]).toBeLessThan(1000);
    hub.stop();
  });
});

describe("revoke paths: the daemon's marker and whether it reconnects", () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(stops.splice(0).map((s) => s()));
    await stopAll();
  });

  const TOKEN = "oa_machine_SECRETSECRETSECRET";

  /** A daemon on an empty temp home: the harness's hub, or `hub` (never answered 101). */
  async function daemon(hub?: string, backoffMs?: () => number) {
    const home = mkdtempSync(join(tmpdir(), "ob-rv-"));
    vi.stubEnv("OA_BUS_HOME", home);
    const marker = join(home, "revoked");
    const onRevoked = vi.fn();
    /** Settles when the daemon reports the revoke: no polling. */
    const revoked = new Promise<void>((r) => {
      onRevoked.mockImplementation(() => r());
    });
    if (!hub) {
      const h = await daemonHarness({
        revokedFile: marker,
        onRevoked,
        ...(backoffMs ? { hub: { backoffMs } } : {}),
      });
      return { h, marker, onRevoked, revoked };
    }
    const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
    const d = await runDaemon({
      config: { hub, machine_id: "m1", label: "laptop", machine_token: TOKEN },
      socketPath: join(tmp("ob-d-"), "d.sock"),
      revokedFile: marker,
      onRevoked,
      hub: { backoffMs: backoffMs ?? (() => 20) },
      sentFile: join(tmp("ob-sf-"), "sent.json"),
      // #3028: never the real ~/.oa-bus/announced.json.
      announcedFile: join(tmp("ob-an-"), "announced.json"),
      attest: () => ({ ok: true }),
      resolveNamespace: () => ({
        namespace: "ns",
        global: false,
        source: "cwd",
      }),
      claude: {
        sessionsDir: tmp("ob-cs-"),
        socketsDir: join(tmp("ob-cr-"), "r"),
        heldFile: join(tmp("ob-ch-"), "held.json"),
      },
      opencode: {
        presenceDir: tmp("ob-ot-"),
        spawn: async () => {
          throw new Error("no opencode in tests");
        },
        version: async () => "2.0.32",
        uncertainFile: join(tmp("ob-ou-"), "u.json"),
      },
    });
    stops.push(d.stop);
    return { h: undefined, marker, onRevoked, revoked };
  }

  /** An HTTP server answering every upgrade with `status`; counts the attempts. */
  async function refusing(status: number, body = "") {
    const hits = { n: 0, seen: eventCounter() };
    const http = httpServer((req, res) => {
      // The probe is not an attempt: see `probeHttp`.
      if (req.url === PROBE) return void res.writeHead(204).end();
      hits.n++;
      hits.seen.hook();
      res.writeHead(status).end(body);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const port = (http.address() as { port: number }).port;
    return { http, hits, url: `http://127.0.0.1:${port}` };
  }

  it("an upgrade answered 401 is a revoke: marker written, no reconnect", async () => {
    const hub = await refusing(
      401,
      JSON.stringify({
        error: { code: "unauthorized", message: "Invalid machine token" },
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { marker, onRevoked, revoked } = await daemon(hub.url);
      await revoked;
      process.exitCode = 0;
      expect(onRevoked).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(marker, "utf8")).token_sha256).toBe(
        tokenHash(TOKEN),
      );
      // A reconnect timer, if one were set, would fire in this minute.
      await vi.advanceTimersByTimeAsync(60_000);
      await probeHttp(hub.url);
      expect(hub.hits.n).toBe(1);
    } finally {
      vi.useRealTimers();
      hub.http.close();
    }
  });

  it("an upgrade answered 403 is transient: no marker, it reconnects with backoff", async () => {
    const hub = await refusing(403, "<html>Error 1020: Access denied</html>");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Each backoff the daemon asks for is moved on at once.
      const { marker, onRevoked } = await daemon(hub.url, () => {
        queueMicrotask(() => vi.advanceTimersByTime(20));
        return 20;
      });
      await hub.hits.seen.reach(3);
      expect(onRevoked).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.useRealTimers();
      hub.http.close();
    }
  });

  it(`a live socket closed with ${LIMITS.revokeCloseCode} reconnects without writing a revoked marker when the token is still valid (#4833)`, async () => {
    const { h, marker, onRevoked } = await daemon();
    if (!h) throw new Error("harness expected");
    const first = h.hubSock();
    first?.close(LIMITS.revokeCloseCode, "access changed");
    // Reconnects automatically and sends a second hello; no revoked marker written.
    await h.next("hello", 2);
    expect(h.daemon.hub.open).toBe(true);
    expect(onRevoked).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });

  it(`a live socket closed with ${LIMITS.revokeCloseCode} followed by HTTP 401 on reconnect is a revoke: marker written, no further reconnect (#4833)`, async () => {
    let backoffScheduled!: () => void;
    const gotBackoff = new Promise<void>((r) => {
      backoffScheduled = r;
    });
    const { h, marker, onRevoked, revoked } = await daemon(undefined, () => {
      backoffScheduled();
      return 20;
    });
    if (!h) throw new Error("harness expected");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.revoke(LIMITS.revokeCloseCode, "revoked");
      await gotBackoff;
      await Promise.resolve(); // close handler scheduled the reconnect timer
      await vi.advanceTimersByTimeAsync(20);
      await revoked;
      process.exitCode = 0;
      expect(onRevoked).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(marker, "utf8")).token_sha256).toBe(
        tokenHash(TOKEN),
      );
      // A reconnect timer, if one were set after the 401, would fire in this minute;
      // a probe upgrade queues behind any connect it began.
      await vi.advanceTimersByTimeAsync(60_000);
      const probe = new WebSocket(
        `ws://127.0.0.1:${(h.wss.address() as { port: number }).port}${PROBE}`,
      );
      await new Promise<void>((r) => probe.once("open", () => r()));
      probe.close();
      expect(h.upgrades).toHaveLength(2); // the first link and the probe: no redial
      // Total HTTP upgrade attempts (including rejected 401s): initial 101 + single rejected 401.
      expect(h.upgradeAttempts.map((a) => a.status)).toEqual([101, 401]);
    } finally {
      vi.useRealTimers();
    }
  });
});
