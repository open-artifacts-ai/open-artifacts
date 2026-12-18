import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  R,
  STREAM_MAX_FRAME_BYTES,
  STREAM_MAX_FRAMES_PER_SEC,
  STREAM_MAX_VIEWERS,
  STREAM_RING_BUFFER_SIZE,
  type StreamHealth,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { app } from "../src/app.js";
import { AUTHZ_AT_HEADER, SOCKET_TTL_MS } from "../src/runtime/do.js";
import { presenceStub, socketIndexStub } from "../src/runtime/presence.js";
import {
  STREAM_ACTIONS_HEADER,
  STREAM_ACTOR_HEADER,
  STREAM_MAX_ANON_VIEWERS,
  STREAM_MAX_VIEWERS_PER_ANON,
  STREAM_MAX_VIEWERS_PER_USER,
  STREAM_NAME_HEADER,
  STREAM_ROLE_HEADER,
  type StreamHub,
} from "../src/streams/hub.js";
import { api, fetchAndWait, login } from "./helpers.js";

const streamsEnv = () => ({
  ...env,
  FLAG_OVERRIDES: "artifacts.streams=true",
});

let seq = 0;
function hubStub(name?: string) {
  const ns = env.STREAM_HUB;
  if (!ns) throw new Error("STREAM_HUB unbound");
  const key =
    name ?? `owner:stream-${++seq}-${Math.random().toString(36).slice(2)}`;
  return ns.get(ns.idFromName(key));
}

interface WsClient {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  until: (pred: () => boolean) => Promise<void>;
  close: () => void;
}

function attachWs(ws: WebSocket): WsClient {
  ws.accept();
  const messages: Record<string, unknown>[] = [];
  const waiters = new Set<() => void>();
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") {
      try {
        messages.push(JSON.parse(e.data) as Record<string, unknown>);
      } catch {
        // ignore
      }
      for (const w of [...waiters]) w();
    }
  });
  const until = (pred: () => boolean) =>
    pred()
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const check = () => {
            if (pred()) {
              waiters.delete(check);
              resolve();
            }
          };
          waiters.add(check);
        });
  return {
    ws,
    messages,
    until,
    close: () => {
      try {
        ws.close(1000, "done");
      } catch {
        // already closed
      }
    },
  };
}

async function openHubSocket(
  stub: ReturnType<typeof hubStub>,
  opts: {
    role: "producer" | "viewer";
    stream: string;
    actor: string;
    actions?: string[];
    authzAt?: number | null;
  },
): Promise<{ status: number; client?: WsClient }> {
  const authzAt =
    opts.authzAt === undefined
      ? opts.actor.startsWith("u:")
        ? Date.now()
        : undefined
      : opts.authzAt;
  const headers: Record<string, string> = {
    Upgrade: "websocket",
    [STREAM_ROLE_HEADER]: opts.role,
    [STREAM_NAME_HEADER]: opts.stream,
    [STREAM_ACTOR_HEADER]: opts.actor,
    ...(authzAt != null ? { [AUTHZ_AT_HEADER]: String(authzAt) } : {}),
    ...(opts.actions?.length
      ? { [STREAM_ACTIONS_HEADER]: opts.actions.join(",") }
      : {}),
  };
  const res = await stub.fetch("https://stream-hub.internal/ws", { headers });
  if (res.status !== 101 || !res.webSocket) return { status: res.status };
  return { status: 101, client: attachWs(res.webSocket) };
}

async function createStreamArtifact(
  cookie: string,
  opts: {
    streams?: string[];
    visibility?: "private" | "team" | "public";
  } = {},
): Promise<string> {
  const res = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        title: "Live telemetry dashboard",
        format: "html",
        content: "<!doctype html><html><body>stream</body></html>",
        visibility: opts.visibility ?? "private",
        capabilities: opts.streams ? { streams: opts.streams } : {},
      },
    },
    streamsEnv(),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { id: string };
  return body.id;
}

describe("StreamHub Durable Object (#3998)", () => {
  it("enforces <= 5 frames/sec rate cap and counts accepted & refused frames", async () => {
    const stub = hubStub();
    await runInDurableObject(stub, (hub: StreamHub) => {
      (hub as unknown as { now: () => number }).now = () => 1_700_000_000_000;
    });

    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: "cpu",
      actor: "u:owner-1",
    });
    expect(prod.status).toBe(101);
    const view = await openHubSocket(stub, {
      role: "viewer",
      stream: "cpu",
      actor: "u:viewer-1",
    });
    expect(view.status).toBe(101);

    // Send 7 frames within the same 1s window: 5 accepted, 2 refused.
    for (let i = 1; i <= STREAM_MAX_FRAMES_PER_SEC + 2; i++) {
      prod.client!.ws.send(JSON.stringify({ cpu: i * 10 }));
    }

    await prod.client!.until(
      () =>
        prod.client!.messages.filter(
          (m) => m.type === "refused" && m.reason === "rate_limited",
        ).length === 2,
    );
    await view.client!.until(
      () =>
        view.client!.messages.filter((m) => m.type === "frame").length === 5,
    );

    const h = await stub.health("cpu");
    expect(h.producerConnected).toBe(true);
    expect(h.acceptedFrames).toBe(5);
    expect(h.refusedFrames).toBe(2);
    expect(h.activeViewers).toBe(1);
    expect(h.bufferedFrames).toBe(5);
    expect(h.lastFrameAt).toBe(1_700_000_000_000);

    prod.client!.close();
    view.client!.close();
  });

  it("enforces <= 16 KiB frame size cap", async () => {
    const stub = hubStub();
    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: "logs",
      actor: "u:owner-1",
    });
    const view = await openHubSocket(stub, {
      role: "viewer",
      stream: "logs",
      actor: "u:viewer-1",
    });

    // Oversized frame (> 16 KiB)
    const oversized = JSON.stringify({
      blob: "x".repeat(STREAM_MAX_FRAME_BYTES + 64),
    });
    prod.client!.ws.send(oversized);

    await prod.client!.until((() =>
      prod.client!.messages.some(
        (m) => m.type === "refused" && m.reason === "frame_too_large",
      )) as () => boolean);

    // Valid frame after oversized still succeeds
    prod.client!.ws.send(JSON.stringify({ ok: true }));
    await view.client!.until(() =>
      view.client!.messages.some((m) => m.type === "frame"),
    );

    const h = await stub.health("logs");
    expect(h.acceptedFrames).toBe(1);
    expect(h.refusedFrames).toBe(1);
    expect(
      view.client!.messages.filter((m) => m.type === "frame"),
    ).toHaveLength(1);

    prod.client!.close();
    view.client!.close();
  });

  it("keeps a bounded 200-frame ring buffer and replays latest 200 to late joiners", async () => {
    const stub = hubStub();
    let tick = 1_700_000_000_000;
    await runInDurableObject(stub, (hub: StreamHub) => {
      // Advance clock by 250ms per call (4 frames/sec, under the 5/sec cap).
      (hub as unknown as { now: () => number }).now = () => {
        tick += 250;
        return tick;
      };
    });

    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: "ring",
      actor: "u:owner-1",
    });
    const total = STREAM_RING_BUFFER_SIZE + 15;
    for (let i = 1; i <= total; i++) {
      prod.client!.ws.send(JSON.stringify({ n: i }));
    }

    // Wait for the DO to process all frames by checking health after an allowlist ack round-trip.
    prod.client!.ws.send(
      JSON.stringify({ type: "allowlist", actions: ["reset"] }),
    );
    await prod.client!.until(() =>
      prod.client!.messages.some((m) => m.type === "allowlist_ack"),
    );

    const h = await stub.health("ring");
    expect(h.acceptedFrames).toBe(total);
    expect(h.bufferedFrames).toBe(STREAM_RING_BUFFER_SIZE);

    // Late-joining viewer receives exactly the last 200 frames (seq 16..215).
    const lateViewer = await openHubSocket(stub, {
      role: "viewer",
      stream: "ring",
      actor: "u:late-1",
    });
    expect(lateViewer.status).toBe(101);
    await lateViewer.client!.until(
      () =>
        lateViewer.client!.messages.filter((m) => m.type === "frame").length ===
        STREAM_RING_BUFFER_SIZE,
    );
    const replayed = lateViewer.client!.messages.filter(
      (m) => m.type === "frame",
    );
    expect(replayed[0]?.seq).toBe(16);
    expect(replayed[replayed.length - 1]?.seq).toBe(total);

    prod.client!.close();
    lateViewer.client!.close();
  });

  it("caps concurrent viewers at 50 per stream", async () => {
    const stub = hubStub();
    const viewers: WsClient[] = [];
    for (let i = 0; i < STREAM_MAX_VIEWERS; i++) {
      const r = await openHubSocket(stub, {
        role: "viewer",
        stream: "crowded",
        actor: `u:v-${i}`,
      });
      expect(r.status).toBe(101);
      viewers.push(r.client!);
    }
    const over = await openHubSocket(stub, {
      role: "viewer",
      stream: "crowded",
      actor: "u:v-overflow",
    });
    expect(over.status).toBe(429);

    for (const v of viewers) v.close();
  });

  it("enforces separate anonymous pool and per-actor viewer caps without starving signed-in viewers", async () => {
    const stub = hubStub();
    const openSockets: WsClient[] = [];

    // 1. Per-actor cap for anonymous IP (3 max).
    for (let i = 0; i < STREAM_MAX_VIEWERS_PER_ANON; i++) {
      const r = await openHubSocket(stub, {
        role: "viewer",
        stream: "quotas",
        actor: "ip:203.0.113.10",
      });
      expect(r.status).toBe(101);
      openSockets.push(r.client!);
    }
    const overAnonActor = await openHubSocket(stub, {
      role: "viewer",
      stream: "quotas",
      actor: "ip:203.0.113.10",
    });
    expect(overAnonActor.status).toBe(429);

    // 2. Fill remaining anonymous pool up to STREAM_MAX_ANON_VIEWERS across distinct IPs.
    for (
      let i = STREAM_MAX_VIEWERS_PER_ANON;
      i < STREAM_MAX_ANON_VIEWERS;
      i++
    ) {
      const r = await openHubSocket(stub, {
        role: "viewer",
        stream: "quotas",
        actor: `ip:203.0.113.${20 + i}`,
      });
      expect(r.status).toBe(101);
      openSockets.push(r.client!);
    }
    const overAnonPool = await openHubSocket(stub, {
      role: "viewer",
      stream: "quotas",
      actor: "ip:198.51.100.99",
    });
    expect(overAnonPool.status).toBe(429);

    // 3. Authenticated viewer still connects even when anonymous pool is full, up to per-user cap.
    for (let i = 0; i < STREAM_MAX_VIEWERS_PER_USER; i++) {
      const r = await openHubSocket(stub, {
        role: "viewer",
        stream: "quotas",
        actor: "u:authed-1",
      });
      expect(r.status).toBe(101);
      openSockets.push(r.client!);
    }
    const overUserActor = await openHubSocket(stub, {
      role: "viewer",
      stream: "quotas",
      actor: "u:authed-1",
    });
    expect(overUserActor.status).toBe(429);

    for (const s of openSockets) s.close();
  });

  it("closes sockets past SOCKET_TTL_MS when alarm fires", async () => {
    const stub = hubStub();
    let nowMs = 1_700_000_000_000;
    await runInDurableObject(stub, (hub: StreamHub) => {
      (hub as unknown as { now: () => number }).now = () => nowMs;
    });

    const view = await openHubSocket(stub, {
      role: "viewer",
      stream: "ttl-test",
      actor: "u:ttl-viewer",
    });
    expect(view.status).toBe(101);
    const closed = new Promise<number>((resolve) => {
      view.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });

    // Advance past SOCKET_TTL_MS and run alarm().
    nowMs += SOCKET_TTL_MS + 1000;
    await runInDurableObject(stub, async (hub: StreamHub) => {
      await hub.alarm();
    });

    expect(await closed).toBe(4408);
  });

  it("handles producer reconnect with monotonic generation and webSocketError", async () => {
    const stub = hubStub();
    const view = await openHubSocket(stub, {
      role: "viewer",
      stream: "reconnect",
      actor: "u:viewer-1",
    });
    expect(view.status).toBe(101);

    const prod1 = await openHubSocket(stub, {
      role: "producer",
      stream: "reconnect",
      actor: "u:owner-1",
      actions: ["old_action"],
    });
    expect(prod1.status).toBe(101);
    const prod1Closed = new Promise<number>((resolve) => {
      prod1.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });

    // Replace producer 1 with producer 2.
    const prod2 = await openHubSocket(stub, {
      role: "producer",
      stream: "reconnect",
      actor: "u:owner-1",
      actions: ["new_action"],
    });
    expect(prod2.status).toBe(101);
    expect(await prod1Closed).toBe(4409);

    // Health and action dispatch reflect producer 2, never stale producer 1.
    const h = await stub.health("reconnect");
    expect(h.producerConnected).toBe(true);
    expect(h.allowedActions).toEqual(["new_action"]);
    expect(await stub.dispatchAction("old_action", "u:owner-1")).toEqual({
      ok: false,
      code: "action_not_allowed",
    });
    expect(await stub.dispatchAction("new_action", "u:owner-1")).toEqual({
      ok: true,
    });

    // Simulate active producer error via webSocketError -> viewer notified offline.
    await runInDurableObject(stub, (hub: StreamHub, state) => {
      const active = state.getWebSockets("role:producer").find((ws) => {
        const att = ws.deserializeAttachment() as { gen?: number } | null;
        return att?.gen === 2;
      });
      expect(active).toBeDefined();
      hub.webSocketError(active!, new Error("simulated socket error"));
    });
    await view.client!.until(() =>
      view.client!.messages.some(
        (m) => m.type === "status" && m.producerConnected === false,
      ),
    );

    // Health and action dispatch must immediately reflect producer offline after error.
    const afterErr = await stub.health("reconnect");
    expect(afterErr.producerConnected).toBe(false);
    expect(await stub.dispatchAction("new_action", "u:owner-1")).toEqual({
      ok: false,
      code: "producer_offline",
    });

    prod2.client!.close();
    view.client!.close();
  });

  it("supports 64-char stream names in UserPresence and closes sockets on revocation", async () => {
    const stream64 = `s${"a".repeat(63)}`;
    expect(stream64).toHaveLength(64);
    const ownerId = "owner64char12345";
    const viewerId = "viewer64char1234";
    const stub = hubStub(`${ownerId}:${stream64}`);

    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: stream64,
      actor: `u:${ownerId}`,
      authzAt: Date.now(),
    });
    expect(prod.status).toBe(101);
    const view = await openHubSocket(stub, {
      role: "viewer",
      stream: stream64,
      actor: `u:${viewerId}`,
      authzAt: Date.now(),
    });
    expect(view.status).toBe(101);

    prod.client!.ws.send(JSON.stringify({ ok: 64 }));
    await view.client!.until(() =>
      view.client!.messages.some((m) => m.type === "frame"),
    );

    const prodClosed = new Promise<number>((resolve) => {
      prod.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });
    const viewClosed = new Promise<number>((resolve) => {
      view.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });

    await presenceStub(env, ownerId)!.closeAll("revoked");
    expect(await prodClosed).toBe(4403);

    await presenceStub(env, viewerId)!.closeAll("revoked");
    expect(await viewClosed).toBe(4403);
  });

  it("requires X-OA-Authz-At for signed-in sockets and reports to INSTALL_INDEX for closeInstall", async () => {
    const stub = hubStub("idxowner12345678:install-index-test");

    // Signed-in connections without X-OA-Authz-At fail closed with 400.
    const missingProd = await openHubSocket(stub, {
      role: "producer",
      stream: "install-index-test",
      actor: "u:idxowner12345678",
      authzAt: null,
    });
    expect(missingProd.status).toBe(400);

    const missingViewer = await openHubSocket(stub, {
      role: "viewer",
      stream: "install-index-test",
      actor: "u:idxviewer1234567",
      authzAt: null,
    });
    expect(missingViewer.status).toBe(400);

    // Connect both a signed-in producer and an anonymous viewer.
    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: "install-index-test",
      actor: "u:idxowner12345678",
      authzAt: Date.now(),
    });
    expect(prod.status).toBe(101);
    const anonView = await openHubSocket(stub, {
      role: "viewer",
      stream: "install-index-test",
      actor: "ip:203.0.113.42",
    });
    expect(anonView.status).toBe(101);

    const prodClosed = new Promise<number>((resolve) => {
      prod.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });
    const anonClosed = new Promise<number>((resolve) => {
      anonView.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });

    // Install suspend closes both signed-in and anonymous StreamHub sockets.
    await socketIndexStub(env)!.closeInstall("install_suspended");
    expect(await prodClosed).toBe(4403);
    expect(await anonClosed).toBe(4403);
  });

  it("does not evict an active healthy producer when a revoked/stale reconnect arrives", async () => {
    const ownerId = "healthyowner1234";
    const stub = hubStub(`${ownerId}:revoked-reconnect`);

    // Healthy producer connects with a fresh authorization timestamp.
    const now = Date.now();
    const healthy = await openHubSocket(stub, {
      role: "producer",
      stream: "revoked-reconnect",
      actor: `u:${ownerId}`,
      actions: ["ping"],
      authzAt: now + 60_000,
    });
    expect(healthy.status).toBe(101);

    let healthyClosed = false;
    healthy.client!.ws.addEventListener("close", () => {
      healthyClosed = true;
    });

    // Mark user revoked at `now`, then attempt a stale reconnect with older authzAt.
    await presenceStub(env, ownerId)!.markRevoked();
    const stale = await openHubSocket(stub, {
      role: "producer",
      stream: "revoked-reconnect",
      actor: `u:${ownerId}`,
      actions: ["other"],
      authzAt: now - 60_000,
    });
    expect(stale.status).toBe(101);
    const staleCloseCode = await new Promise<number>((resolve) => {
      stale.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });
    expect(staleCloseCode).toBe(4403);

    // Healthy producer must remain connected and still accept actions.
    expect(healthyClosed).toBe(false);
    const h = await stub.health("revoked-reconnect");
    expect(h.producerConnected).toBe(true);
    expect(h.allowedActions).toEqual(["ping"]);
    expect(await stub.dispatchAction("ping", `u:${ownerId}`)).toEqual({
      ok: true,
    });

    healthy.client!.close();
  });

  it("linearizes producer UserPresence revocation during pending touchPresence without bumping gen", async () => {
    const ownerId = "linearizeowner12";
    const stub = hubStub(`${ownerId}:linearize-test`);

    const view = await openHubSocket(stub, {
      role: "viewer",
      stream: "linearize-test",
      actor: "u:viewer-lin",
    });
    expect(view.status).toBe(101);
    await view.client!.until(() =>
      view.client!.messages.some((m) => m.type === "status"),
    );

    // Intercept touchPresence so closeActor runs while the producer socket is pending (gen: 0).
    let closedCount = -1;
    await runInDurableObject(stub, (hub: StreamHub) => {
      const target = hub as unknown as {
        touchPresence: (actor: string, authzAt: number) => Promise<boolean>;
      };
      target.touchPresence = async (actor: string) => {
        closedCount = hub.closeActor(actor, "revoked_mid_handshake");
        return true;
      };
    });

    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: "linearize-test",
      actor: `u:${ownerId}`,
      authzAt: Date.now(),
    });
    expect(prod.status).toBe(101);
    const closeCode = await new Promise<number>((resolve) => {
      prod.client!.ws.addEventListener("close", (e) => resolve(e.code));
    });
    expect(closeCode).toBe(4403);
    expect(closedCount).toBe(1);

    // producerGen was never bumped and no producerConnected: true was broadcast.
    const storedGen = await runInDurableObject(stub, async (_hub, state) =>
      state.storage.get<number>("producerGen"),
    );
    expect(storedGen).toBeUndefined();
    const h = await stub.health("linearize-test");
    expect(h.producerConnected).toBe(false);
    expect(
      view.client!.messages.some(
        (m) => m.type === "status" && m.producerConnected === true,
      ),
    ).toBe(false);

    view.client!.close();
  });

  it("loads persisted producerGen from storage even after a delayed webSocketClose post-hibernation", async () => {
    const stub = hubStub("hibowner12345678:hib-gen-test");

    // Connect two producers so storage has producerGen = 2.
    const p1 = await openHubSocket(stub, {
      role: "producer",
      stream: "hib-gen-test",
      actor: "u:hibowner12345678",
    });
    expect(p1.status).toBe(101);
    const p2 = await openHubSocket(stub, {
      role: "producer",
      stream: "hib-gen-test",
      actor: "u:hibowner12345678",
    });
    expect(p2.status).toBe(101);
    p1.client!.close();
    p2.client!.close();

    // Simulate hibernation reset + delayed webSocketClose for gen 1 setting producerGen = 1.
    await runInDurableObject(stub, (hub: StreamHub) => {
      const internal = hub as unknown as {
        producerGen: number;
        producerGenLoaded: boolean;
        lastOfflineGen: number;
      };
      internal.producerGen = 0;
      internal.producerGenLoaded = false;
      internal.lastOfflineGen = 0;
      hub.webSocketClose({
        deserializeAttachment: () => ({
          kind: "producer",
          actor: "u:hibowner12345678",
          stream: "hib-gen-test",
          t: Date.now(),
          gen: 1,
        }),
      } as unknown as WebSocket);
      expect(internal.producerGen).toBe(1);
    });

    // Next producer must read storage (2) and receive gen 3, never reusing gen 2.
    const p3 = await openHubSocket(stub, {
      role: "producer",
      stream: "hib-gen-test",
      actor: "u:hibowner12345678",
    });
    expect(p3.status).toBe(101);
    const storedGen = await runInDurableObject(stub, async (_hub, state) =>
      state.storage.get<number>("producerGen"),
    );
    expect(storedGen).toBe(3);
    p3.client!.close();
  });

  it("rate-limits allowlist control frames uniformly with data frames", async () => {
    const stub = hubStub();
    await runInDurableObject(stub, (hub: StreamHub) => {
      (hub as unknown as { now: () => number }).now = () => 1_700_000_000_000;
    });
    const prod = await openHubSocket(stub, {
      role: "producer",
      stream: "rl-allowlist",
      actor: "u:owner-1",
    });
    expect(prod.status).toBe(101);

    for (let i = 0; i < STREAM_MAX_FRAMES_PER_SEC + 2; i++) {
      prod.client!.ws.send(
        JSON.stringify({ type: "allowlist", actions: [`act_${i}`] }),
      );
    }

    await prod.client!.until(
      () =>
        prod.client!.messages.filter(
          (m) => m.type === "refused" && m.reason === "rate_limited",
        ).length === 2,
    );
    expect(
      prod.client!.messages.filter((m) => m.type === "allowlist_ack"),
    ).toHaveLength(STREAM_MAX_FRAMES_PER_SEC);
    prod.client!.close();
  });
});

describe("Stream routes & stream_health MCP tool (#3998)", () => {
  it.each([
    ["flag-off", () => env],
    ["unbound", () => ({ ...streamsEnv(), STREAM_HUB: undefined })],
  ] as const)("fails closed for %s", async (scenario, getEnv) => {
    const e = getEnv();
    const owner = await login(`streams-${scenario}@example.com`, "owner");
    const artId = await createStreamArtifact(owner.cookie, {
      streams: ["metrics"],
      visibility: "public",
    });

    const viewerWs = await fetchAndWait(
      app,
      new Request(
        `https://app.localhost${R.artifactStream(artId, "metrics")}`,
        { headers: { Upgrade: "websocket", Cookie: owner.cookie } },
      ),
      e,
    );
    expect(viewerWs.status).toBe(404);

    const actionRes = await api(
      app,
      R.artifactStreamAction(artId, "metrics"),
      owner.cookie,
      { method: "POST", body: { action: "pause" } },
      e,
    );
    expect(actionRes.status).toBe(404);

    const prodWs = await fetchAndWait(
      app,
      new Request(`https://app.localhost${R.streamProducer("metrics")}`, {
        headers: { Upgrade: "websocket", Cookie: owner.cookie },
      }),
      e,
    );
    expect(prodWs.status).toBe(404);

    const healthRes = await api(
      app,
      R.streamHealth("metrics"),
      owner.cookie,
      {},
      e,
    );
    expect(healthRes.status).toBe(404);

    // Unauthenticated callers ALSO get 404 (not 401) when streams are disabled.
    const unauthProdWs = await fetchAndWait(
      app,
      new Request(`https://app.localhost${R.streamProducer("metrics")}`, {
        headers: { Upgrade: "websocket" },
      }),
      e,
    );
    expect(unauthProdWs.status).toBe(404);

    const unauthHealthRes = await api(
      app,
      R.streamHealth("metrics"),
      null,
      {},
      e,
    );
    expect(unauthHealthRes.status).toBe(404);

    // MCP stream_health tool also fails closed when streams are disabled.
    const patRes = await api(app, R.tokens, owner.cookie, {
      method: "POST",
      body: { label: "stream-off-pat" },
    });
    const { token } = (await patRes.json()) as { token: string };
    const { default: worker } = await import("../src/index.js");
    const workerApp = {
      fetch: (r: Request, e: typeof env, c: never) =>
        worker.fetch(r as never, e, c),
    };
    const mcpRes = await fetchAndWait(
      workerApp,
      new Request("https://app.localhost/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "stream_health", arguments: { stream: "metrics" } },
        }),
      }),
      e,
    );
    expect(mcpRes.status).toBe(200);
    const mcpText = await mcpRes.text();
    expect(mcpText).toContain('"isError":true');
    expect(mcpText).toContain("not_found");
  });

  it("enforces editor-only actions (viewer & anon 403) and allowlist-only action IDs (no shell strings)", async () => {
    const e = streamsEnv();
    const owner = await login("streams-owner@example.com", "owner");
    const editor = await login("streams-editor@example.com", "member");
    const viewer = await login("streams-viewer@example.com", "member");

    const artId = await createStreamArtifact(owner.cookie, {
      streams: ["build-metrics"],
      visibility: "public",
    });

    // Share with editor (editor role) and viewer (viewer role).
    const shareEditor = await api(
      app,
      R.shares(artId),
      owner.cookie,
      {
        method: "PUT",
        body: { email: "streams-editor@example.com", role: "editor" },
      },
      e,
    );
    expect(shareEditor.status).toBe(200);
    const shareViewer = await api(
      app,
      R.shares(artId),
      owner.cookie,
      {
        method: "PUT",
        body: { email: "streams-viewer@example.com", role: "viewer" },
      },
      e,
    );
    expect(shareViewer.status).toBe(200);

    // Connect producer with allowlist ["pause", "resume"].
    const prodRes = await fetchAndWait(
      app,
      new Request(
        `https://app.localhost${R.streamProducer("build-metrics")}?actions=pause,resume`,
        { headers: { Upgrade: "websocket", Cookie: owner.cookie } },
      ),
      e,
    );
    expect(prodRes.status).toBe(101);
    const prod = attachWs(prodRes.webSocket!);

    // 1. Anonymous visitor on public artifact: strictly refused 403.
    const anonAction = await api(
      app,
      R.artifactStreamAction(artId, "build-metrics"),
      null,
      { method: "POST", body: { action: "pause" } },
      e,
    );
    expect(anonAction.status).toBe(403);

    // 2. Signed-in read-only viewer: strictly refused 403.
    const viewerAction = await api(
      app,
      R.artifactStreamAction(artId, "build-metrics"),
      viewer.cookie,
      { method: "POST", body: { action: "pause" } },
      e,
    );
    expect(viewerAction.status).toBe(403);

    // 3. Arbitrary shell strings from owner: strictly refused 400.
    for (const bad of [
      "rm -rf /",
      "pause; echo pwned",
      "$(whoami)",
      "PAUSE",
      "a b",
      "",
    ]) {
      const badRes = await api(
        app,
        R.artifactStreamAction(artId, "build-metrics"),
        owner.cookie,
        { method: "POST", body: { action: bad } },
        e,
      );
      expect(badRes.status, `action ${JSON.stringify(bad)}`).toBe(400);
    }

    // 4. Valid format but NOT in producer's allowlist: strictly refused 403.
    const unlisted = await api(
      app,
      R.artifactStreamAction(artId, "build-metrics"),
      owner.cookie,
      { method: "POST", body: { action: "restart" } },
      e,
    );
    expect(unlisted.status).toBe(403);

    // 5. Editor sends allowlisted action "pause": 200 & forwarded to producer.
    const editorOk = await api(
      app,
      R.artifactStreamAction(artId, "build-metrics"),
      editor.cookie,
      { method: "POST", body: { action: "pause" } },
      e,
    );
    expect(editorOk.status).toBe(200);
    expect(await editorOk.json()).toEqual({ ok: true });

    await prod.until(() =>
      prod.messages.some((m) => m.type === "action" && m.action === "pause"),
    );
    const received = prod.messages.find(
      (m) => m.type === "action" && m.action === "pause",
    );
    expect(received?.actor).toBe(`u:${editor.userId}`);

    // 6. Undeclared stream capability on artifact: 403 capability_denied.
    const undeclared = await api(
      app,
      R.artifactStreamAction(artId, "other-stream"),
      owner.cookie,
      { method: "POST", body: { action: "pause" } },
      e,
    );
    expect(undeclared.status).toBe(403);

    // 7. Health endpoint & stream_health MCP tool report live state.
    const healthRes = await api(
      app,
      R.streamHealth("build-metrics"),
      owner.cookie,
      {},
      e,
    );
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as StreamHealth;
    expect(health.stream).toBe("build-metrics");
    expect(health.producerConnected).toBe(true);
    expect(health.allowedActions).toEqual(["pause", "resume"]);

    const patRes = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "stream-on-pat" } },
      e,
    );
    const { token } = (await patRes.json()) as { token: string };
    const { default: worker } = await import("../src/index.js");
    const workerApp = {
      fetch: (r: Request, e: typeof env, c: never) =>
        worker.fetch(r as never, e, c),
    };
    const mcpRes = await fetchAndWait(
      workerApp,
      new Request("https://app.localhost/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "stream_health",
            arguments: { stream: "build-metrics" },
          },
        }),
      }),
      e,
    );
    expect(mcpRes.status).toBe(200);
    const mcpText = await mcpRes.text();
    expect(mcpText).not.toContain('"isError":true');
    expect(mcpText).toContain("build-metrics");
    expect(mcpText).toContain("producer connected");

    prod.close();
  });

  it("rejects cross-origin WebSocket upgrades (403 csrf) and malformed actions query params (400)", async () => {
    const e = streamsEnv();
    const owner = await login("streams-cswsh@example.com", "owner");
    const artId = await createStreamArtifact(owner.cookie, {
      streams: ["cswsh"],
      visibility: "public",
    });

    // Cross-origin viewer WS -> 403 csrf
    const viewerCsrf = await fetchAndWait(
      app,
      new Request(`https://app.localhost${R.artifactStream(artId, "cswsh")}`, {
        headers: {
          Upgrade: "websocket",
          Cookie: owner.cookie,
          Origin: "https://evil.example",
        },
      }),
      e,
    );
    expect(viewerCsrf.status).toBe(403);
    expect(await viewerCsrf.json()).toMatchObject({
      error: { code: "csrf" },
    });

    // Cross-origin producer WS -> 403 csrf
    const prodCsrf = await fetchAndWait(
      app,
      new Request(`https://app.localhost${R.streamProducer("cswsh")}`, {
        headers: {
          Upgrade: "websocket",
          Cookie: owner.cookie,
          Origin: "https://evil.example",
        },
      }),
      e,
    );
    expect(prodCsrf.status).toBe(403);
    expect(await prodCsrf.json()).toMatchObject({
      error: { code: "csrf" },
    });

    // Unauthenticated producer & health when flag is ON -> 401
    const unauthProdOn = await fetchAndWait(
      app,
      new Request(`https://app.localhost${R.streamProducer("cswsh")}`, {
        headers: { Upgrade: "websocket" },
      }),
      e,
    );
    expect(unauthProdOn.status).toBe(401);
    const unauthHealthOn = await api(app, R.streamHealth("cswsh"), null, {}, e);
    expect(unauthHealthOn.status).toBe(401);

    // Malformed actions query param (CRLF injection & invalid action) -> 400 bad_request (never 500)
    for (const q of [
      "pause%0d%0aX-Injected:1",
      "INVALID_CAPS",
      "a".repeat(1025),
    ]) {
      const bad = await fetchAndWait(
        app,
        new Request(
          `https://app.localhost${R.streamProducer("cswsh")}?actions=${q}`,
          { headers: { Upgrade: "websocket", Cookie: owner.cookie } },
        ),
        e,
      );
      expect(bad.status, `actions=${q.slice(0, 32)}`).toBe(400);
    }
  });

  it("forbids shared-space managers from setting capabilities.streams on another user's artifact and clears streams on transfer", async () => {
    const e = { ...streamsEnv(), FEATURES: "spaces" };
    const admin = await login("streams-space-admin@example.com", "owner");
    const author = await login("streams-space-author@example.com", "member");
    const manager = await login("streams-space-mgr@example.com", "member");

    // Create a shared space and add both author and manager as space managers.
    const spRes = await api(
      app,
      R.spaces,
      admin.cookie,
      { method: "POST", body: { name: "Stream Security Space" } },
      e,
    );
    expect(spRes.status).toBe(201);
    const { id: spaceId } = (await spRes.json()) as { id: string };

    expect(
      (
        await api(
          app,
          R.spaceMember(spaceId, author.userId),
          admin.cookie,
          { method: "PUT", body: { role: "manager" } },
          e,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.spaceMember(spaceId, manager.userId),
          admin.cookie,
          { method: "PUT", body: { role: "manager" } },
          e,
        )
      ).status,
    ).toBe(200);

    // Author publishes an artifact in the shared space without streams.
    const pubRes = await api(
      app,
      R.artifacts,
      author.cookie,
      {
        method: "POST",
        body: {
          title: "Author Page",
          format: "html",
          content: "<!doctype html><html><body>hi</body></html>",
          spaceId,
        },
      },
      e,
    );
    expect(pubRes.status).toBe(201);
    const { id: artId } = (await pubRes.json()) as { id: string };

    // Shared-space manager tries to add capabilities.streams via PATCH -> 403 forbidden.
    const patchHijack = await api(
      app,
      R.artifact(artId),
      manager.cookie,
      { method: "PATCH", body: { capabilities: { streams: ["secret"] } } },
      e,
    );
    expect(patchHijack.status).toBe(403);

    // Shared-space manager tries to add capabilities.streams via new version publish -> 403 forbidden.
    const pubHijack = await api(
      app,
      R.versions(artId),
      manager.cookie,
      {
        method: "POST",
        body: {
          format: "html",
          content: "<!doctype html><html><body>v2</body></html>",
          capabilities: { streams: ["secret"] },
        },
      },
      e,
    );
    expect(pubHijack.status).toBe(403);

    // Owner CAN set capabilities.streams on their own artifact.
    const ownerPatch = await api(
      app,
      R.artifact(artId),
      author.cookie,
      { method: "PATCH", body: { capabilities: { streams: ["my-stream"] } } },
      e,
    );
    expect(ownerPatch.status).toBe(200);

    // Transferring a personal artifact with streams clears capabilities.streams.
    const personalId = await createStreamArtifact(author.cookie, {
      streams: ["personal-stream"],
    });
    const xfer = await api(
      app,
      R.transferArtifact(personalId),
      author.cookie,
      { method: "POST", body: { userId: manager.userId } },
      e,
    );
    expect(xfer.status).toBe(200);
    const after = (await xfer.json()) as {
      capabilities: { streams?: string[] };
    };
    expect(after.capabilities.streams).toBeUndefined();
  });

  it("strips capabilities.streams when copying a shared/public artifact", async () => {
    const e = streamsEnv();
    const author = await login("streams-copy-author@example.com", "owner");
    const copier = await login("streams-copy-copier@example.com", "member");

    const origId = await createStreamArtifact(author.cookie, {
      streams: ["author-metrics"],
      visibility: "public",
    });

    const copyRes = await api(
      app,
      `${R.artifact(origId)}/copy`,
      copier.cookie,
      { method: "POST", body: {} },
      e,
    );
    expect(copyRes.status).toBe(201);
    const copied = (await copyRes.json()) as {
      id: string;
      capabilities: { streams?: string[] };
    };
    expect(copied.capabilities.streams).toBeUndefined();

    // Copied artifact cannot connect to the copier's StreamHub under the stripped stream name.
    const viewerWs = await fetchAndWait(
      app,
      new Request(
        `https://app.localhost${R.artifactStream(copied.id, "author-metrics")}`,
        { headers: { Upgrade: "websocket", Cookie: copier.cookie } },
      ),
      e,
    );
    expect(viewerWs.status).toBe(403);
  });
});
