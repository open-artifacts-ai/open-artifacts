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
import {
  STREAM_ACTIONS_HEADER,
  STREAM_ACTOR_HEADER,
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
  },
): Promise<{ status: number; client?: WsClient }> {
  const headers: Record<string, string> = {
    Upgrade: "websocket",
    [STREAM_ROLE_HEADER]: opts.role,
    [STREAM_NAME_HEADER]: opts.stream,
    [STREAM_ACTOR_HEADER]: opts.actor,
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
});

describe("Stream routes & stream_health MCP tool (#3998)", () => {
  it("fails closed (404 / isError) when artifacts.streams is false (default)", async () => {
    const owner = await login("streams-off@example.com", "owner");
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
    );
    expect(viewerWs.status).toBe(404);

    const actionRes = await api(
      app,
      R.artifactStreamAction(artId, "metrics"),
      owner.cookie,
      { method: "POST", body: { action: "pause" } },
    );
    expect(actionRes.status).toBe(404);

    const prodWs = await fetchAndWait(
      app,
      new Request(`https://app.localhost${R.streamProducer("metrics")}`, {
        headers: { Upgrade: "websocket", Cookie: owner.cookie },
      }),
    );
    expect(prodWs.status).toBe(404);

    const healthRes = await api(app, R.streamHealth("metrics"), owner.cookie);
    expect(healthRes.status).toBe(404);

    // MCP stream_health tool also fails closed when flag is off.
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
});
