// #3998 Slice 2: `oa-bus stream` (the producer engine, with fake sockets,
// children and fake timers) and `oa-bus keys create`. No real sockets, no real
// clock, no sleeps.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STREAM_MAX_FRAME_BYTES } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { producerUrl } from "../src/commands/stream.ts";
import { parse } from "../src/index.ts";
import { main } from "../src/main.ts";
import {
  buildAllowlist,
  loadAllowConfig,
  parseAllowSpec,
  splitArgv,
} from "../src/stream/allow.ts";
import {
  ACTION_TIMEOUT_MS,
  BACKOFF_MAX_MS,
  backoffMs,
  type Child,
  type ConnHandlers,
  MIN_FRAME_INTERVAL_MS,
  runProducer,
  STABLE_MS,
  type StreamIo,
} from "../src/stream/producer.ts";
import { fakeCtx, HUB, TOKEN } from "./fake.ts";

// ---------- fakes ----------

type FakeConn = {
  h: ConnHandlers;
  sent: string[];
  closed: boolean;
};

function fakeChild() {
  let out: (c: string) => void = () => {};
  let exit: (c: number | null) => void = () => {};
  const child: Child & {
    emit(c: string): void;
    finish(code: number | null): void;
    killed: boolean;
  } = {
    killed: false,
    onStdout: (cb) => {
      out = cb;
    },
    onExit: (cb) => {
      exit = cb;
    },
    kill() {
      this.killed = true;
    },
    emit: (c) => out(c),
    finish: (code) => exit(code),
  };
  return child;
}

function harness(allow: Record<string, string[]> = {}) {
  const conns: FakeConn[] = [];
  const run = fakeChild();
  const actions: {
    argv: string[];
    stdin: string;
    env: Record<string, string>;
    child: ReturnType<typeof fakeChild>;
  }[] = [];
  const warns: string[] = [];
  const infos: string[] = [];
  let terminate: () => void = () => {};
  const io: StreamIo = {
    connect: (h) => {
      const c: FakeConn = { h, sent: [], closed: false };
      conns.push(c);
      return {
        send: (t) => c.sent.push(t),
        close: () => {
          c.closed = true;
        },
      };
    },
    spawnRun: () => run,
    spawnAction: (a) => {
      const child = fakeChild();
      actions.push({ ...a, child });
      return child;
    },
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    random: () => 0.5,
    warn: (m) => warns.push(m),
    info: (m) => infos.push(m),
    onTerminate: (cb) => {
      terminate = cb;
    },
  };
  const map = new Map(
    Object.entries(allow).map(([id, argv]) => [id, { id, argv }]),
  );
  const done = runProducer({ stream: "metrics", allow: map }, io);
  return {
    conns,
    run,
    actions,
    warns,
    infos,
    done,
    terminate: () => terminate(),
    live: () => conns[conns.length - 1] as FakeConn,
    open() {
      this.live().h.open();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

const line = (o: unknown) => `${JSON.stringify(o)}\n`;

// ---------- frames ----------

describe("frame forwarding", () => {
  it("forwards each stdout JSON line as a frame, splitting chunks on newlines", async () => {
    const t = harness();
    t.open();
    t.run.emit('{"a":1}\n{"b"');
    expect(t.live().sent).toEqual(['{"a":1}']);
    await vi.advanceTimersByTimeAsync(MIN_FRAME_INTERVAL_MS);
    t.run.emit(":2}\n");
    expect(t.live().sent).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("drops non-JSON lines with a stderr warning and keeps going", () => {
    const t = harness();
    t.open();
    t.run.emit("hello world\n");
    t.run.emit(line({ ok: true }));
    expect(t.live().sent).toEqual(['{"ok":true}']);
    expect(t.warns.some((w) => w.includes("non-JSON"))).toBe(true);
  });

  it("drops a line over 16 KiB and counts it", () => {
    const t = harness();
    t.open();
    t.run.emit(
      `${JSON.stringify({ big: "x".repeat(STREAM_MAX_FRAME_BYTES) })}\n`,
    );
    expect(t.live().sent).toEqual([]);
    expect(t.warns.some((w) => w.includes("over"))).toBe(true);
    t.run.emit(line({ ok: 1 }));
    expect(t.live().sent).toEqual(['{"ok":1}']);
  });

  it("drops a line that never ends without growing memory, and recovers at the next line", () => {
    const t = harness();
    t.open();
    t.run.emit("x".repeat(STREAM_MAX_FRAME_BYTES * 5));
    t.run.emit("tail-of-the-long-line\n");
    t.run.emit(line({ ok: 1 }));
    expect(t.live().sent).toEqual(['{"ok":1}']);
  });

  it("never sends the reserved allowlist control frame", () => {
    const t = harness();
    t.open();
    t.run.emit(line({ type: "allowlist", actions: ["rm"] }));
    expect(t.live().sent).toEqual([]);
    expect(t.warns.some((w) => w.includes("reserved"))).toBe(true);
  });

  it("stays under the hub's 5 frames a second and coalesces to the latest, with a count", async () => {
    const t = harness();
    t.open();
    for (let i = 0; i < 50; i++) t.run.emit(line({ i }));
    // One went out at once; the rest wait in a single slot (latest wins).
    expect(t.live().sent).toEqual(['{"i":0}']);
    await vi.advanceTimersByTimeAsync(MIN_FRAME_INTERVAL_MS);
    expect(t.live().sent).toEqual(['{"i":0}', '{"i":49}']);
    // Over any one second, never more than 4 frames.
    for (let s = 0; s < 3; s++) {
      for (let i = 0; i < 100; i++) {
        t.run.emit(line({ s, i }));
        await vi.advanceTimersByTimeAsync(10);
      }
    }
    const stamps = t.live().sent.length;
    expect(stamps).toBeLessThanOrEqual(2 + 4 * 3 + 4);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.warns.some((w) => w.includes("coalesced"))).toBe(true);
  });

  it("drops frames while disconnected instead of queueing", async () => {
    const t = harness();
    t.run.emit(line({ early: 1 }));
    t.open();
    expect(t.live().sent).toEqual([]);
    t.run.emit(line({ late: 1 }));
    expect(t.live().sent).toEqual(['{"late":1}']);
  });

  it("flushes the last frame before it exits with the command's code", async () => {
    const t = harness();
    t.open();
    t.run.emit(line({ a: 1 }));
    t.run.emit(line({ a: 2 }));
    t.run.finish(3);
    await vi.advanceTimersByTimeAsync(MIN_FRAME_INTERVAL_MS);
    expect(await t.done).toBe(3);
    expect(t.live().sent).toEqual(['{"a":1}', '{"a":2}']);
    expect(t.live().closed).toBe(true);
  });

  it("a hub refusal is counted and shown, never retried", () => {
    const t = harness();
    t.open();
    t.live().h.message(
      JSON.stringify({ type: "refused", reason: "rate_limited" }),
    );
    expect(t.warns.some((w) => w.includes("rate_limited"))).toBe(true);
  });
});

// ---------- reconnect ----------

describe("reconnect with backoff", () => {
  it("backoff doubles from 1s, is capped, and jitters inside [cap/2, cap]", () => {
    expect(backoffMs(0, () => 0)).toBe(500);
    expect(backoffMs(0, () => 1)).toBe(1000);
    expect(backoffMs(1, () => 0)).toBe(1000);
    expect(backoffMs(3, () => 0.5)).toBe(6000);
    expect(backoffMs(40, () => 1)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(40, () => 0)).toBe(BACKOFF_MAX_MS / 2);
  });

  it("reconnects after a drop, with growing delays, and resets once a connection holds", async () => {
    const t = harness();
    expect(t.conns).toHaveLength(1);
    t.live().h.close(1006);
    // random()=0.5: first delay = 750ms.
    await vi.advanceTimersByTimeAsync(749);
    expect(t.conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.conns).toHaveLength(2);
    // Second drop before it held: the next delay doubles (1500ms).
    t.live().h.close(1006);
    await vi.advanceTimersByTimeAsync(1499);
    expect(t.conns).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.conns).toHaveLength(3);
    // This one opens and holds: the backoff starts over (750ms).
    t.open();
    await vi.advanceTimersByTimeAsync(STABLE_MS);
    t.live().h.close(1006);
    await vi.advanceTimersByTimeAsync(750);
    expect(t.conns).toHaveLength(4);
  });

  it("a key the hub refuses (401, 403, 404) or revokes (4403) ends it without retrying", async () => {
    for (const status of [401, 403, 404]) {
      const t = harness();
      t.live().h.rejected(status);
      expect(await t.done).toBe(1);
      expect(t.conns).toHaveLength(1);
    }
    const t = harness();
    t.open();
    t.live().h.close(4403);
    expect(await t.done).toBe(1);
  });

  it("kills the command when the hub refuses the key, and when it closes it with 4403", async () => {
    const refused = harness();
    refused.live().h.rejected(403);
    expect(await refused.done).toBe(1);
    expect(refused.run.killed).toBe(true);
    const revoked = harness();
    revoked.open();
    revoked.live().h.close(4403);
    expect(await revoked.done).toBe(1);
    expect(revoked.run.killed).toBe(true);
  });

  it("does not kill a command that already exited", async () => {
    const t = harness();
    t.open();
    t.run.finish(0);
    expect(await t.done).toBe(0);
    expect(t.run.killed).toBe(false);
  });

  it("a 5xx upgrade answer retries", async () => {
    const t = harness();
    t.live().h.rejected(503);
    await vi.advanceTimersByTimeAsync(750);
    expect(t.conns).toHaveLength(2);
  });

  it("SIGTERM stops the command and ends with no timer left behind", async () => {
    const t = harness();
    t.open();
    t.terminate();
    expect(await t.done).toBe(130);
    expect(t.run.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------- actions ----------

describe("allowlisted callbacks", () => {
  const act = (action: unknown, extra: object = {}) =>
    JSON.stringify({ type: "action", action, actor: "u:abc", ts: 5, ...extra });

  it("runs an allowlisted action as a program with its argv, the payload only on stdin and env", () => {
    const t = harness({ pause: ["/usr/bin/pause-it", "--soft"] });
    t.open();
    t.live().h.message(act("pause"));
    expect(t.actions).toHaveLength(1);
    const a = t.actions[0] as (typeof t.actions)[number];
    expect(a.argv).toEqual(["/usr/bin/pause-it", "--soft"]);
    expect(JSON.parse(a.stdin)).toMatchObject({
      action: "pause",
      actor: "u:abc",
    });
    expect(a.env).toMatchObject({
      OA_STREAM_ACTION: "pause",
      OA_STREAM_NAME: "metrics",
    });
  });

  it("rejects an unknown action and logs it; nothing runs", () => {
    const t = harness({ pause: ["pause-it"] });
    t.open();
    t.live().h.message(act("reboot"));
    t.live().h.message(act("constructor"));
    t.live().h.message(act("__proto__"));
    expect(t.actions).toHaveLength(0);
    expect(t.warns.filter((w) => w.includes("rejected"))).toHaveLength(3);
    expect(t.warns[0]).toContain("not in the local allowlist");
  });

  it("rejects ids that are not plain ids, even if they look like commands", () => {
    const t = harness({ pause: ["pause-it"] });
    t.open();
    for (const bad of [
      "pause; rm -rf /",
      "$(id)",
      "pause && id",
      "a b",
      "",
      5,
      null,
      "pause\n",
    ])
      t.live().h.message(act(bad));
    expect(t.actions).toHaveLength(0);
  });

  it("a hostile id or actor never reaches a program as an argument or a shell", () => {
    const t = harness({ pause: ["pause-it", "--soft"] });
    t.open();
    t.live().h.message(
      act("pause", { actor: "u:x; $(touch /tmp/pwn) `id` \u001b[31m" }),
    );
    const a = t.actions[0] as (typeof t.actions)[number];
    expect(a.argv).toEqual(["pause-it", "--soft"]);
    expect(a.env.OA_STREAM_ACTOR).not.toContain(String.fromCharCode(27));
  });

  it("caps concurrent actions and stops one that hangs", async () => {
    const t = harness({ slow: ["slow"] });
    t.open();
    t.live().h.message(act("slow"));
    t.live().h.message(act("slow"));
    t.live().h.message(act("slow"));
    expect(t.actions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS);
    expect((t.actions[0] as (typeof t.actions)[number]).child.killed).toBe(
      true,
    );
  });
});

describe("allowlist parsing", () => {
  it("splits an argv without a shell: operators are plain characters", () => {
    expect(splitArgv(`a b  "c d" 'e f' g\\ h`)).toEqual([
      "a",
      "b",
      "c d",
      "e f",
      "g h",
    ]);
    expect(splitArgv("run; rm -rf / | cat $(id) `x` && y")).toEqual([
      "run;",
      "rm",
      "-rf",
      "/",
      "|",
      "cat",
      "$(id)",
      "`x`",
      "&&",
      "y",
    ]);
    expect(() => splitArgv('a "b')).toThrow();
    expect(() => splitArgv("a \\")).toThrow();
  });

  it("parses id=command and refuses bad ids and empty commands", () => {
    expect(parseAllowSpec("pause=/bin/pause --soft")).toEqual({
      id: "pause",
      argv: ["/bin/pause", "--soft"],
    });
    expect(parseAllowSpec("a=b=c")).toEqual({ id: "a", argv: ["b=c"] });
    for (const bad of [
      "pause",
      "=x",
      "Pause=x",
      "a b=x",
      "pause=",
      "pause=   ",
    ])
      expect(() => parseAllowSpec(bad), bad).toThrow();
  });

  it("refuses a repeated id and more than 64 actions", () => {
    const e = (id: string) => ({ id, argv: ["x"] });
    expect(() => buildAllowlist([e("a"), e("a")])).toThrow(/twice/);
    const many = Array.from({ length: 65 }, (_, i) => e(`a${i}`));
    expect(() => buildAllowlist(many)).toThrow(/at most/);
  });

  it("loads a JSON config with command strings and argv arrays", () => {
    const ctx = fakeCtx();
    mkdirSync(ctx.userHome, { recursive: true });
    const f = join(ctx.userHome, "allow.json");
    writeFileSync(
      f,
      JSON.stringify({
        actions: { pause: "pause-it --soft", reset: ["/bin/reset", "a b"] },
      }),
    );
    expect(loadAllowConfig(f)).toEqual([
      { id: "pause", argv: ["pause-it", "--soft"] },
      { id: "reset", argv: ["/bin/reset", "a b"] },
    ]);
    writeFileSync(f, JSON.stringify({ actions: { "bad id": "x" } }));
    expect(() => loadAllowConfig(f)).toThrow();
    writeFileSync(f, "not json");
    expect(() => loadAllowConfig(f)).toThrow();
  });
});

// ---------- command line ----------

describe("parse", () => {
  it("parses stream with its repeatable flags", () => {
    expect(
      parse([
        "stream",
        "metrics",
        "--run",
        "node feed.js",
        "--allow-action",
        "pause=pause-it",
        "--allow-action",
        "reset=reset-it",
        "--allow-config",
        "a.json",
        "--key-file",
        "k",
        "--instance",
        "https://x.example",
      ]),
    ).toMatchObject({
      cmd: "stream",
      name: "metrics",
      run: "node feed.js",
      allowActions: ["pause=pause-it", "reset=reset-it"],
      allowConfig: "a.json",
      keyFile: "k",
      hub: "https://x.example",
    });
  });

  it("needs a name and --run, and takes no key on the command line", () => {
    expect(() => parse(["stream", "--run", "x"])).toThrow(/usage/);
    expect(() => parse(["stream", "metrics"])).toThrow(/usage/);
    expect(() =>
      parse(["stream", "metrics", "--run", "x", "--key", "k"]),
    ).toThrow();
    expect(() =>
      parse(["stream", "metrics", "--run", "x", "--scope", "stream"]),
    ).toThrow();
    expect(() => parse(["keys", "create"])).toThrow(/usage: .* keys create/);
  });

  it("builds the producer URL on the instance origin with the declared actions", () => {
    expect(producerUrl("https://bus.example.com/x", "m", ["a", "b"])).toBe(
      "wss://bus.example.com/api/v1/streams/m/producer?actions=a%2Cb",
    );
    expect(producerUrl("http://localhost:8787", "m", [])).toBe(
      "ws://localhost:8787/api/v1/streams/m/producer",
    );
  });
});

// ---------- keys create / stream refusals ----------

function withMachine() {
  const ctx = fakeCtx();
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({ hub: HUB, label: "mac", machine_token: TOKEN }),
    { mode: 0o600 },
  );
  return ctx;
}

describe("oa-bus stream refusals", () => {
  it("stops before any socket when there is no key", async () => {
    const ctx = withMachine();
    const code = await main(["stream", "metrics", "--run", "true"], () => ctx);
    expect(code).toBe(1);
    expect(ctx.err().join("\n")).toMatch(/No stream key/);
    expect(ctx.err().join("\n")).toMatch(/POST \/api\/v1\/tokens/);
  });

  it("stops on a bad allow-action", async () => {
    const ctx = withMachine();
    ctx.env = { OA_STREAM_KEY: "oa_pat_x" };
    const code = await main(
      ["stream", "metrics", "--run", "true", "--allow-action", "Bad Id=x"],
      () => ctx,
    );
    expect(code).toBe(1);
    expect(ctx.err().join("\n")).toMatch(/bad action id/);
  });
});
