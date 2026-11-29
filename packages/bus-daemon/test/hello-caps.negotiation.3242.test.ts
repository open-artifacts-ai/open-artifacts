// #3242: daemon forward-compatible cap negotiation against legacy 16-cap hubs,
// new hubs advertising x-oa-bus-max-caps on 101 (0-RTT), and new hubs behind
// 101-stripping proxies via hello_ok.max_caps re-hello (1-RTT). Zero sleeps.
import {
  BUS_CAPS,
  BUS_MAX_CAPS_HEADER,
  type ClientFrame,
  LEGACY_MAX_CAPS,
  MAX_CAPS,
  type ServerFrame,
} from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  HUB_ALL_CAPS,
  HUB_EXTRA_CAPS,
  HUB_HELLO_CAPS,
  HubConnection,
  selectHelloCaps,
} from "../src/hub.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const EXTRA_20 = Array.from({ length: 20 }, (_, i) => `future_cap_${i}`);

async function startStub(opts: {
  upgradeMaxCaps?: string;
  onHello: (
    f: Extract<ClientFrame, { type: "hello" }>,
    send: (s: ServerFrame) => void,
    headers: Record<string, string | string[] | undefined>,
  ) => void;
}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
  if (opts.upgradeMaxCaps !== undefined) {
    wss.on("headers", (headers) => {
      headers.push(`${BUS_MAX_CAPS_HEADER}: ${opts.upgradeMaxCaps}`);
    });
  }
  const hellos: Extract<ClientFrame, { type: "hello" }>[] = [];
  const upgradeHeaders: Record<string, string | string[] | undefined>[] = [];
  wss.on("connection", (ws, req) => {
    upgradeHeaders.push(req.headers);
    ws.on("message", (d) => {
      const text = String(d);
      if (text === "ping") {
        ws.send("pong");
        return;
      }
      const f = JSON.parse(text) as ClientFrame;
      if (f.type === "hello") {
        hellos.push(f);
        opts.onHello(f, (s) => ws.send(JSON.stringify(s)), req.headers);
      }
    });
  });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as { port: number }).port;
  return { url: `ws://127.0.0.1:${port}/bus/connect`, hellos, upgradeHeaders };
}

function connectClient(
  url: string,
  extraCaps: readonly string[],
): {
  hub: HubConnection;
  frames: ServerFrame[];
  waitFrame: (n?: number) => Promise<ServerFrame>;
} {
  const frames: ServerFrame[] = [];
  const waiters: (() => void)[] = [];
  const hub = new HubConnection({
    url,
    token: "oa_machine_SECRETSECRETSECRET",
    label: "laptop",
    version: "0.290.0",
    sessions: () => ({ open: [], closed: [] }),
    onFrame: (f) => {
      frames.push(f);
      for (const w of waiters.splice(0)) w();
    },
    onRevoked: () => {},
    onOpen: () => {},
    backoffMs: () => 50,
    extraCaps,
  });
  cleanups.push(() => hub.stop());
  hub.start();
  const waitFrame = (n = 1) =>
    frames.length >= n
      ? Promise.resolve(frames[n - 1] as ServerFrame)
      : new Promise<ServerFrame>((resolve) => {
          const check = () => {
            if (frames.length >= n) resolve(frames[n - 1] as ServerFrame);
            else waiters.push(check);
          };
          waiters.push(check);
        });
  return { hub, frames, waitFrame };
}

const okBase = (
  id: string,
  over: Partial<Extract<ServerFrame, { type: "hello_ok" }>> = {},
) =>
  ({
    v: 1,
    id,
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "0.290.0",
    ...over,
  }) as Extract<ServerFrame, { type: "hello_ok" }>;

describe("daemon hello cap negotiation (#3242)", () => {
  it("selectHelloCaps stays at <= 16 for legacy hubs and expands up to min(hubMaxCaps, MAX_CAPS)", () => {
    expect(HUB_HELLO_CAPS.length).toBeLessThanOrEqual(LEGACY_MAX_CAPS);
    expect(HUB_EXTRA_CAPS).toContain(BUS_CAPS.waitingPermission);
    expect(HUB_ALL_CAPS.length).toBe(
      HUB_HELLO_CAPS.length + HUB_EXTRA_CAPS.length,
    );
    expect(selectHelloCaps(undefined, HUB_HELLO_CAPS, EXTRA_20)).toEqual([
      ...HUB_HELLO_CAPS,
    ]);
    expect(selectHelloCaps(16, HUB_HELLO_CAPS, EXTRA_20)).toEqual([
      ...HUB_HELLO_CAPS,
    ]);
    expect(selectHelloCaps(20, HUB_HELLO_CAPS, EXTRA_20)).toHaveLength(20);
    expect(selectHelloCaps(128, HUB_HELLO_CAPS, EXTRA_20)).toHaveLength(
      HUB_HELLO_CAPS.length + EXTRA_20.length,
    );
    const huge = Array.from({ length: 200 }, (_, i) => `c_${i}`);
    expect(selectHelloCaps(512, HUB_HELLO_CAPS, huge)).toHaveLength(MAX_CAPS);
  });

  it("legacy 16-cap hub (no 101 header, no max_caps): sends only 16 core caps and connects cleanly", async () => {
    const stub = await startStub({
      onHello: (f, send) => {
        if ((f.caps?.length ?? 0) > LEGACY_MAX_CAPS) {
          send({
            v: 1,
            id: f.id,
            type: "error",
            code: "bad_frame",
            message: "too many caps",
          });
          return;
        }
        send(okBase(f.id, { caps: [...HUB_HELLO_CAPS] }));
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    const frame = await client.waitFrame(1);
    expect(frame.type).toBe("hello_ok");
    expect(stub.upgradeHeaders[0]?.[BUS_MAX_CAPS_HEADER]).toBe(
      String(MAX_CAPS),
    );
    expect(stub.hellos).toHaveLength(1);
    expect(stub.hellos[0]?.caps).toEqual([...HUB_HELLO_CAPS]);
  });

  it("new hub (101 x-oa-bus-max-caps: 128): sends all 36 caps in ONE hello (0-RTT)", async () => {
    const stub = await startStub({
      upgradeMaxCaps: String(MAX_CAPS),
      onHello: (f, send) => {
        send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    const frame = await client.waitFrame(1);
    expect(frame.type).toBe("hello_ok");
    expect(stub.hellos).toHaveLength(1);
    expect(stub.hellos[0]?.caps).toEqual([...HUB_HELLO_CAPS, ...EXTRA_20]);
  });

  it("101-stripping proxy fallback (hello_ok.max_caps: 128): upgrades caps via single re-hello and dispatches only the final hello_ok", async () => {
    const stub = await startStub({
      onHello: (f, send) => {
        send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    const frame = await client.waitFrame(1);
    expect(frame.type).toBe("hello_ok");
    expect(stub.hellos).toHaveLength(2);
    expect(stub.hellos[0]?.caps).toEqual([...HUB_HELLO_CAPS]);
    expect(stub.hellos[1]?.caps).toEqual([...HUB_HELLO_CAPS, ...EXTRA_20]);
    expect(frame.type === "hello_ok" ? frame.caps : undefined).toEqual([
      ...HUB_HELLO_CAPS,
      ...EXTRA_20,
    ]);
    expect(client.frames).toHaveLength(1);
  });

  it("hub advertising smaller limit (101 x-oa-bus-max-caps: 20): clamps to 20 caps cleanly", async () => {
    const stub = await startStub({
      upgradeMaxCaps: "20",
      onHello: (f, send) => {
        send(okBase(f.id, { caps: f.caps, max_caps: 20 }));
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    const frame = await client.waitFrame(1);
    expect(frame.type).toBe("hello_ok");
    expect(stub.hellos).toHaveLength(1);
    expect(stub.hellos[0]?.caps).toHaveLength(20);
  });

  it("falls back to the first hello_ok if a follow-up cap upgrade hello is rejected", async () => {
    let n = 0;
    const stub = await startStub({
      onHello: (f, send) => {
        n++;
        if (n === 1) {
          send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
        } else {
          send({
            v: 1,
            id: f.id,
            type: "error",
            code: "bad_frame",
            message: "refused upgrade",
          });
        }
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    const frame = await client.waitFrame(1);
    expect(frame.type).toBe("hello_ok");
    expect(frame.type === "hello_ok" ? frame.caps : undefined).toEqual([
      ...HUB_HELLO_CAPS,
    ]);
    expect(stub.hellos).toHaveLength(2);
  });

  it("preserves frame order during 1-RTT proxy fallback when install_now and owner_away arrive between hello_ok replies", async () => {
    let n = 0;
    const stub = await startStub({
      onHello: (f, send) => {
        n++;
        if (n === 1) {
          send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
          // Hub pushes frames immediately after hello_ok #1, before hello #2 arrives.
          send({ v: 1, id: "now1", type: "install_now" });
          send({ v: 1, id: "away1", type: "owner_away", until: null });
        } else {
          send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
        }
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    await client.waitFrame(3);
    expect(stub.hellos).toHaveLength(2);
    expect(client.frames.map((f) => f.type)).toEqual([
      "hello_ok",
      "install_now",
      "owner_away",
    ]);
    const first = client.frames[0];
    expect(first?.type === "hello_ok" ? first.caps : undefined).toEqual([
      ...HUB_HELLO_CAPS,
      ...EXTRA_20,
    ]);
    expect(client.frames.filter((f) => f.type === "install_now")).toHaveLength(
      1,
    );
  });

  it("preserves frame order when the follow-up cap upgrade hello is rejected after an intervening push", async () => {
    let n = 0;
    const stub = await startStub({
      onHello: (f, send) => {
        n++;
        if (n === 1) {
          send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
          send({ v: 1, id: "now1", type: "install_now" });
          send({ v: 1, id: "away1", type: "owner_away", until: null });
        } else {
          send({
            v: 1,
            id: f.id,
            type: "error",
            code: "bad_frame",
            message: "refused upgrade",
          });
        }
      },
    });
    const client = connectClient(stub.url, EXTRA_20);
    await client.waitFrame(3);
    expect(stub.hellos).toHaveLength(2);
    expect(client.frames.map((f) => f.type)).toEqual([
      "hello_ok",
      "install_now",
      "owner_away",
    ]);
    const first = client.frames[0];
    expect(first?.type === "hello_ok" ? first.caps : undefined).toEqual([
      ...HUB_HELLO_CAPS,
    ]);
    expect(client.frames.filter((f) => f.type === "install_now")).toHaveLength(
      1,
    );
  });

  it("at the 256-frame overflow boundary, consumes a late follow-up hello reply without re-initializing and dispatches following frames", async () => {
    for (const lateKind of ["hello_ok", "error"] as const) {
      let releaseLate: (() => void) | undefined;
      let lateArmed!: () => void;
      const lateReady = new Promise<void>((r) => {
        lateArmed = r;
      });
      let n = 0;
      const stub = await startStub({
        onHello: (f, send) => {
          n++;
          if (n === 1) {
            send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
            for (let i = 0; i < 256; i++) {
              send({ v: 1, id: `away-${i}`, type: "owner_away", until: null });
            }
          } else {
            releaseLate = () => {
              if (lateKind === "hello_ok") {
                send(okBase(f.id, { caps: f.caps, max_caps: MAX_CAPS }));
              } else {
                send({
                  v: 1,
                  id: f.id,
                  type: "error",
                  code: "bad_frame",
                  message: "late refusal",
                });
              }
              send({ v: 1, id: "after-late", type: "install_now" });
            };
            lateArmed();
          }
        },
      });
      const client = connectClient(stub.url, EXTRA_20);
      // Bounded fallback flushes hello_ok #1 + 256 owner_away frames = 257 frames.
      await client.waitFrame(257);
      expect(client.frames[0]?.type).toBe("hello_ok");
      expect(client.frames.filter((f) => f.type === "hello_ok")).toHaveLength(
        1,
      );
      await lateReady;
      releaseLate?.();
      // Only the following ordinary frame (install_now) should arrive (258th frame).
      await client.waitFrame(258);
      expect(stub.hellos).toHaveLength(2);
      expect(client.frames).toHaveLength(258);
      expect(client.frames.filter((f) => f.type === "hello_ok")).toHaveLength(
        1,
      );
      expect(client.frames.filter((f) => f.type === "error")).toHaveLength(0);
      expect(client.frames[257]).toEqual({
        v: 1,
        id: "after-late",
        type: "install_now",
      });
    }
  });
});
