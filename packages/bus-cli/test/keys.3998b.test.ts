// #3998 Slice 3b: `oa-bus keys create --scope stream`. The CLI opens a pending
// request with its machine token, prints the browser link and code, polls with
// the request's own secret (backoff on slow down), and gets the key exactly
// once. Fake network and fake clock: no sockets, no sleeping.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "../src/index.ts";
import { main } from "../src/main.ts";
import { fakeCtx, HUB, TOKEN } from "./fake.ts";

const SECRET = "p".repeat(43);
const KEY = `oa_pat_${"k".repeat(40)}`;
const created = (over: Record<string, unknown> = {}) =>
  Response.json({
    pollSecret: SECRET,
    userCode: "K7M4-9Q2P",
    approveUrl: `${new URL(HUB).origin}/bus/stream-keys/approve/req1`,
    expiresAt: new Date(1_000_000 + 600_000).toISOString(),
    intervalSec: 3,
    ...over,
  });

function setup(polls: (Response | Error)[], first: Response = created()) {
  const ctx = fakeCtx();
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({ hub: HUB, label: "mac", machine_token: TOKEN }),
    { mode: 0o600 },
  );
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...polls];
  ctx.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (String(url).endsWith("/requests")) return first;
    const n = queue.shift();
    if (!n) throw new Error("unexpected poll");
    if (n instanceof Error) throw n;
    return n;
  }) as unknown as typeof fetch;
  return { ctx, calls };
}
const status = (s: Record<string, unknown>) => Response.json(s);
const argv = (...extra: string[]) => [
  "keys",
  "create",
  "--scope",
  "stream",
  "--name",
  "ci-build-logs",
  ...extra,
];

describe("oa-bus keys create (#3998 Slice 3b)", () => {
  it("parses, and refuses what it cannot take", () => {
    expect(parse(argv("--label", "ci", "--key-file", "k.txt"))).toMatchObject({
      cmd: "keys",
      scope: "stream",
      name: "ci-build-logs",
      label: "ci",
      keyFile: "k.txt",
    });
    expect(() => parse(["keys", "create", "--scope", "stream"])).toThrow(
      /usage/,
    );
    expect(() => parse(["keys", "list"])).toThrow(/usage/);
    expect(() => parse(argv("--key", "x"))).toThrow();
    expect(() => parse(argv("--token", "x"))).toThrow();
  });

  it("prints the link and code, polls with the machine token and secret, prints the key once", async () => {
    const { ctx, calls } = setup([
      status({ status: "pending" }),
      status({ status: "pending" }),
      status({
        status: "approved",
        key: KEY,
        stream: "ci-build-logs",
        keyId: "id1",
      }),
    ]);
    const code = await main(argv(), () => ctx);
    expect(code).toBe(0);
    // The key is the only thing on stdout.
    expect(ctx.out()).toEqual([KEY]);
    const err = ctx.err().join("\n");
    expect(err).toContain("/bus/stream-keys/approve/req1");
    expect(err).toContain("K7M4-9Q2P");
    expect(err).not.toContain(KEY);
    // Every request carries the machine token in a header; the secret and the
    // key are never in a URL.
    for (const c of calls) {
      expect((c.init.headers as Record<string, string>).authorization).toBe(
        `Bearer ${TOKEN}`,
      );
      expect(c.url).not.toContain(SECRET);
    }
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      stream: "ci-build-logs",
    });
    expect(JSON.parse(calls[1]?.init.body as string)).toEqual({
      pollSecret: SECRET,
    });
    // Three polls, one interval apart (fake clock, nothing slept).
    const waits = (ctx.sleep as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0],
    );
    expect(waits).toEqual([3000, 3000, 3000]);
  });

  it("sends the label and writes the key to a new owner-only file", async () => {
    const { ctx, calls } = setup([
      status({
        status: "approved",
        key: KEY,
        stream: "ci-build-logs",
        keyId: "id1",
      }),
    ]);
    const file = join(ctx.userHome, "stream.key");
    const code = await main(
      argv("--label", "ci box", "--key-file", file),
      () => ctx,
    );
    expect(code).toBe(0);
    expect(JSON.parse(calls[0]?.init.body as string).label).toBe("ci box");
    expect(readFileSync(file, "utf8")).toBe(`${KEY}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The key is on neither stream; the next step names the file, not the key.
    expect(ctx.raw()).not.toContain(KEY);
    expect(ctx.err().join("\n")).not.toContain(KEY);
    expect(ctx.err().join("\n")).toContain("--key-file");
  });

  it("never overwrites a file, and never loses the key to a file error", async () => {
    const { ctx } = setup([
      status({
        status: "approved",
        key: KEY,
        stream: "ci-build-logs",
        keyId: "id1",
      }),
    ]);
    const file = join(ctx.userHome, "taken.key");
    writeFileSync(file, "keep me");
    const code = await main(argv("--key-file", file), () => ctx);
    expect(code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("keep me");
    expect(ctx.out()).toEqual([KEY]);
  });

  it("backs off when told to slow down, and recovers", async () => {
    const slow = () =>
      Response.json({ error: { code: "rate_limited" } }, { status: 429 });
    const { ctx } = setup([
      slow(),
      slow(),
      slow(),
      slow(),
      slow(),
      slow(),
      status({ status: "pending" }),
      status({
        status: "approved",
        key: KEY,
        stream: "ci-build-logs",
        keyId: "i",
      }),
    ]);
    expect(await main(argv(), () => ctx)).toBe(0);
    const waits = (ctx.sleep as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0],
    );
    // 3s first; each slow down doubles the wait (capped at 30s); a good poll resets it.
    expect(waits).toEqual([
      3000, 6000, 12000, 24000, 30000, 30000, 30000, 3000,
    ]);
  });

  it("gives up after repeated network failures", async () => {
    const down = () => new Error("ECONNRESET");
    const { ctx } = setup([down(), down(), down(), down(), down()]);
    expect(await main(argv(), () => ctx)).toBe(1);
    expect(ctx.out()).toEqual([]);
    expect(ctx.err().join("\n")).toMatch(/Lost the connection/);
  });

  it("stops cleanly on denied, expired, failed and already claimed", async () => {
    for (const [s, re] of [
      [{ status: "denied" }, /denied/],
      [{ status: "expired" }, /expired/],
      [{ status: "failed", reason: "too many keys" }, /too many keys/],
      [{ status: "claimed" }, /already handed out/],
    ] as const) {
      const { ctx } = setup([status(s)]);
      expect(await main(argv(), () => ctx)).toBe(1);
      expect(ctx.out()).toEqual([]);
      expect(ctx.err().join("\n")).toMatch(re);
    }
  });

  it("stops at the request's own deadline even if the hub keeps saying pending", async () => {
    const pending = Array.from({ length: 400 }, () =>
      status({ status: "pending" }),
    );
    const { ctx } = setup(pending);
    expect(await main(argv(), () => ctx)).toBe(1);
    expect(ctx.err().join("\n")).toMatch(/expired/);
  });

  it("maps the hub's refusals: flag off, 401, 429", async () => {
    for (const [st, re] of [
      [404, /live streams turned on/],
      [401, /did not accept/],
      [429, /Too many/],
    ] as const) {
      const { ctx } = setup([], new Response("{}", { status: st }));
      expect(await main(argv(), () => ctx)).toBe(1);
      expect(ctx.err().join("\n")).toMatch(re);
    }
  });

  it("refuses an approval link that is not the hub's own", async () => {
    const { ctx } = setup(
      [],
      created({ approveUrl: "https://evil.example/bus/stream-keys/approve/x" }),
    );
    expect(await main(argv(), () => ctx)).toBe(1);
    expect(ctx.err().join("\n")).not.toContain("evil.example");
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("needs a signed-in machine and a valid stream name", async () => {
    const ctx = fakeCtx();
    expect(await main(argv(), () => ctx)).toBe(1);
    expect(ctx.err().join("\n")).toMatch(/not signed in/);
    const { ctx: c2 } = setup([]);
    expect(
      await main(
        ["keys", "create", "--scope", "stream", "--name", "Bad Name"],
        () => c2,
      ),
    ).toBe(1);
    expect(
      await main(
        ["keys", "create", "--scope", "read", "--name", "x"],
        () => c2,
      ),
    ).toBe(1);
    expect(c2.fetch).not.toHaveBeenCalled();
  });
});
