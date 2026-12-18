// #3593 Phase 1: a link's proof survives a transient daemon restart, the same
// value is offered again on the new link, and an untaken offer retries on a
// timer (1, 2, 4, 8 s, then 15 s). No sleeps: timers are injected and fired by hand.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTER_CAPS, type DaemonClient } from "@oa/bus-ipc";
import { LINK_PROOF_ARG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOaBusPlugin,
  OPENCODE_V1_ORIGIN_FILE,
  readV1Origin,
  type V1Bus,
  type V1SdkClient,
} from "../src/index.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeLink(answers: { bound: boolean }) {
  let closeCb: (() => void) | undefined;
  let state: "open" | "closed" = "open";
  const hashes: string[] = [];
  let hold = false;
  const deferred: { res: (f: unknown) => void; rej: (e: Error) => void }[] = [];
  const client = {
    welcome: {
      v: 1,
      id: "h",
      type: "welcome",
      agent_ref: "ses_1",
      bus_name: "cs-1",
      namespace: "ns",
      global: false,
      caps: [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin],
    },
    get state() {
      return state;
    },
    request: async (f: { type: string; hash?: string }) => {
      if (f.type === "link_proof") {
        hashes.push(String(f.hash));
        if (hold) return new Promise((res, rej) => deferred.push({ res, rej }));
        return { v: 1, id: "1", type: "link_proofed", bound: answers.bound };
      }
      if (f.type === "habits")
        return { v: 1, id: "1", type: "habits", rules: null };
      return { v: 1, id: "1", type: "error", code: "bad_frame", message: "x" };
    },
    ack: () => {},
    rename: () => {},
    onDeliver: () => {},
    onNotice: () => {},
    onAgyDeliver: () => {},
    agyFailed: () => {},
    agyUnknown: () => {},
    onClose: (cb: () => void) => {
      closeCb = cb;
    },
    close: () => {
      if (state === "closed") return;
      state = "closed";
      closeCb?.();
    },
  } as unknown as DaemonClient;
  return {
    client,
    hashes,
    /** The next link_proof reply waits until `settle` or `fail`. */
    holdNext: () => {
      hold = true;
    },
    settle: (bound: boolean) =>
      deferred.shift()?.res({ v: 1, id: "1", type: "link_proofed", bound }),
    fail: () => deferred.shift()?.rej(new Error("closed")),
    drop: () => {
      state = "closed";
      closeCb?.();
    },
  };
}

async function setup(answers = { bound: true }) {
  const dir = mkdtempSync(join(tmpdir(), "oa-v1-3593-"));
  temps.push(dir);
  writeFileSync(
    join(dir, OPENCODE_V1_ORIGIN_FILE),
    JSON.stringify({ origin: "https://artifacts.example.com" }),
  );
  const links: ReturnType<typeof fakeLink>[] = [];
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  let up = true;
  let randoms = 0;
  let bus: V1Bus | undefined;
  const sdk: V1SdkClient = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id, directory: "/repo" } }),
      promptAsync: async () => ({ data: {} }),
    },
    config: {
      get: async () => ({
        data: {
          mcp: {
            "open-artifacts": {
              type: "remote",
              url: "https://artifacts.example.com/mcp",
            },
          },
        },
      }),
    },
  } as V1SdkClient;
  const plugin = createOaBusPlugin({
    kind: "cyberstrike",
    connect: async () => {
      if (!up) throw new Error("daemon down");
      const l = fakeLink(answers);
      links.push(l);
      return l.client;
    },
    busDeps: {
      reconnectMs: 0,
      mcpOrigin: () => readV1Origin(dir),
      random: () => Buffer.alloc(32, ++randoms),
      schedule: (fn, ms) => {
        const t = { ms, fn, cancelled: false };
        timers.push(t);
        return () => {
          t.cancelled = true;
        };
      },
    },
    onBus: (b) => {
      bus = b;
    },
  });
  const hooks = await plugin({ client: sdk, directory: "/repo" });
  await hooks.event({
    event: {
      type: "session.created",
      properties: { info: { id: "ses_1", directory: "/repo" } },
    },
  });
  const root = { id: "ses_1", directory: "/repo" };
  const call = async () => {
    const args: Record<string, unknown> = {};
    await hooks["tool.execute.before"](
      { tool: "open-artifacts_get_artifact", sessionID: "ses_1", callID: "c" },
      { args },
    );
    return args[LINK_PROOF_ARG] as string | undefined;
  };
  const live = () => timers.filter((t) => !t.cancelled);
  return {
    links,
    timers,
    live,
    call,
    root,
    bus: () => bus as V1Bus,
    setUp: (v: boolean) => {
      up = v;
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};

describe("#3593 v1 proof durability", () => {
  it("A: a closed link keeps attaching the last bound proof", async () => {
    const s = await setup();
    await s.bus().ensure(s.root);
    const before = await s.call();
    expect(before).toMatch(/^[A-Za-z0-9_-]{43}$/);
    s.setUp(false);
    s.links[0]?.drop();
    expect(await s.call()).toBe(before);
    s.bus().closeAll();
  });

  it("B: a reconnect of the same session re-offers the same proof value", async () => {
    const s = await setup();
    await s.bus().ensure(s.root);
    const first = await s.call();
    s.links[0]?.drop();
    await s.bus().ensure(s.root);
    expect(s.links).toHaveLength(2);
    expect(s.links[0]?.hashes).toEqual([sha(first as string)]);
    expect(s.links[1]?.hashes).toEqual([sha(first as string)]);
    expect(await s.call()).toBe(first);
    s.bus().closeAll();
  });

  it("withholds the previous remote proof when a new connection refuses its origin", async () => {
    const answers = { bound: true };
    const s = await setup(answers);
    await s.bus().ensure(s.root);
    expect(await s.call()).toBeDefined();
    answers.bound = false;
    s.links[0]?.drop();
    await s.bus().ensure(s.root);
    expect(await s.call()).toBeUndefined();
    s.bus().closeAll();
  });

  it("B: a session removed and created again gets a fresh value", async () => {
    const s = await setup();
    await s.bus().ensure(s.root);
    const first = await s.call();
    s.bus().closeAll();
    await s.bus().ensure(s.root);
    expect(await s.call()).not.toBe(first);
    s.bus().closeAll();
  });

  it("C: an untaken offer retries 1, 2, 4, 8 s then every 15 s, and stops once bound", async () => {
    const answers = { bound: false };
    const s = await setup(answers);
    await s.bus().ensure(s.root);
    const link = s.links[0];
    expect(link?.hashes).toHaveLength(1);
    expect(await s.call()).toBeUndefined();
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      const t = s.live()[0];
      expect(s.live()).toHaveLength(1);
      seen.push(t?.ms as number);
      if (t) t.cancelled = true; // fired timers are spent
      t?.fn();
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(seen).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
    expect(link?.hashes).toHaveLength(7);
    expect(new Set(link?.hashes).size).toBe(1);
    answers.bound = true;
    const last = s.live()[0];
    if (last) last.cancelled = true;
    last?.fn();
    await new Promise<void>((r) => setImmediate(r));
    expect(link?.hashes).toHaveLength(8);
    expect(s.live()).toHaveLength(0);
    expect(await s.call()).toBeDefined();
    s.bus().closeAll();
  });

  it("C: a close cancels the pending retry", async () => {
    const s = await setup({ bound: false });
    await s.bus().ensure(s.root);
    expect(s.live()).toHaveLength(1);
    s.setUp(false);
    s.links[0]?.drop();
    expect(s.live()).toHaveLength(0);
    s.bus().closeAll();
  });

  for (const how of ["unbound reply", "rejection"] as const) {
    it(`C: an older offer settling late (${how}) leaves the new link's retry armed`, async () => {
      const s = await setup({ bound: false });
      await s.bus().ensure(s.root);
      const l1 = s.links[0];
      await settle();
      // Offer 1: the first retry on link 1, its reply held.
      l1?.holdNext();
      const t1 = s.live()[0];
      if (!t1) throw new Error("no retry timer");
      t1.cancelled = true;
      t1.fn();
      while (l1?.hashes.length !== 2)
        await new Promise<void>((r) => setImmediate(r));
      // Link 1 closes, link 2 opens; offer 2 is not taken and arms its retry.
      l1.drop();
      await s.bus().ensure(s.root);
      await settle();
      const l2 = s.links[1];
      expect(l2?.hashes).toHaveLength(1);
      expect(s.live()).toHaveLength(1);
      const armed = s.live()[0];
      // Now offer 1 settles late.
      if (how === "rejection") l1.fail();
      else l1.settle(false);
      for (let i = 0; i < 20; i++)
        await new Promise<void>((r) => setImmediate(r));
      expect(s.live()).toEqual([armed]);
      // Fired with no turn or tool call: link 2 gets its link_proof.
      if (armed) armed.cancelled = true;
      armed?.fn();
      while (l2?.hashes.length !== 2)
        await new Promise<void>((r) => setImmediate(r));
      s.bus().closeAll();
    });
  }
});
