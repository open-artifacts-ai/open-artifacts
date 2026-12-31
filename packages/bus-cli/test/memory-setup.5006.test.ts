import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import { status as statusCmd } from "../src/commands/status.ts";
import { memorySetupHint } from "../src/steps/machine-proxy.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const mentionsMemory =
  /\/memory\/mcp|open-artifacts-memory|load_memory|save_memory|Private Memory/;
const connected = (respond: () => Response, harness = false) => {
  const request = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) => respond(),
  );
  const ctx = fakeCtx({
    fetch: request as unknown as typeof fetch,
    status: async () => status(),
    which: (name) => harness && name === "pi",
    service: {
      kind: "launchd",
      ensure: async () => ({}),
      remove: async () => ({ unit: "launchd" }),
      cli: () => ["oa-bus"],
    },
  });
  mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
  const machine = JSON.stringify({
    hub: HUB,
    machine_id: "m",
    label: LABEL,
    machine_token: TOKEN,
  });
  writeFileSync(join(ctx.home, "machine.json"), machine, { mode: 0o600 });
  const config = join(ctx.userHome, ".claude.json");
  const original = JSON.stringify({
    mcpServers: { "open-artifacts-memory": { command: "custom-proxy" } },
  });
  writeFileSync(config, original, { mode: 0o600 });
  const checkPrivate = () => {
    expect(ctx.all().join("\n")).not.toContain(TOKEN.slice(11));
    expect(readFileSync(join(ctx.home, "machine.json"), "utf8")).toBe(machine);
    expect(readFileSync(config, "utf8")).toBe(original);
    expect(existsSync(join(ctx.home, "memory-credentials"))).toBe(false);
    expect(ctx.openBrowser).not.toHaveBeenCalled();
    for (const [, init] of request.mock.calls)
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
  };
  return { ctx, request, checkPrivate };
};

describe.each([
  ["status", statusCmd],
  ["doctor", doctor],
  [
    "install without harnesses",
    (ctx: ReturnType<typeof fakeCtx>) => install({ noService: true }, ctx),
  ],
] as const)("%s Memory discovery", (_, run) => {
  it("uses one bounded public health check, without changing the verdict or credentials", async () => {
    const { ctx, request, checkPrivate } = connected(() =>
      Response.json({
        ok: true,
        memory: true,
        url: "https://other.invalid/private",
      }),
    );
    expect(await run(ctx)).toBe(0);
    const out = ctx.all().join(" ");
    expect(out).toContain("open-artifacts");
    expect(out).toContain(`${HUB}/mcp`);
    expect(out).toContain("load_memory");
    expect(out).toContain("save_memory");
    expect(out).not.toContain("open-artifacts-memory");
    expect(out).not.toContain("other.invalid");
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(`${HUB}/healthz`);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get("X-OA-Bus-Capabilities")).toBe(
      "memory",
    );
    checkPrivate();
  });

  it("requires a healthy instance and literal true, even for an older or malformed response", async () => {
    for (const body of [
      { ok: true },
      { ok: true, memory: false },
      { ok: true, memory: "true" },
      { ok: false, memory: true },
      { ok: true, memory: true, problem: "unhealthy" },
    ]) {
      const { ctx, checkPrivate } = connected(() => Response.json(body));
      await run(ctx);
      expect(ctx.all().join("\n")).not.toMatch(mentionsMemory);
      checkPrivate();
    }
  });

  it("keeps the existing offline exit code and skips the hint", async () => {
    const { ctx, request, checkPrivate } = connected(() => {
      throw new Error("offline");
    });
    expect(await run(ctx)).toBe(run === doctor ? 1 : 0);
    expect(ctx.all().join("\n")).not.toMatch(mentionsMemory);
    expect(request).toHaveBeenCalledTimes(1);
    checkPrivate();
  });
});

it("uses the current skill from the approved instance during install, with no second probe", async () => {
  for (const endpoint of [
    `${HUB}/memory/mcp`,
    "https://other.invalid/memory/mcp",
    "",
  ]) {
    const { ctx, request, checkPrivate } = connected(
      () =>
        new Response(
          `---\nname: open-artifacts-bus-example-com\n---\nConnect \`${endpoint}\`\n`,
          { headers: { "content-type": "text/markdown" } },
        ),
      true,
    );
    expect(await install({ noService: true }, ctx)).toBe(0);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(`${HUB}/skill.md?harness=pi`);
    expect(request.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(mentionsMemory.test(ctx.all().join("\n"))).toBe(
      endpoint.startsWith(HUB),
    );
    checkPrivate();
  }
});

it("keeps JSON and check-only output free of setup advice", async () => {
  const { ctx, request } = connected(() =>
    Response.json({ ok: true, memory: true }),
  );
  expect(await statusCmd(ctx, { json: true })).toBe(0);
  expect(JSON.parse(ctx.raw())).toMatchObject({
    v: 1,
    verdict: "working",
    attention: [],
  });
  expect(ctx.raw()).not.toMatch(mentionsMemory);
  expect(request.mock.calls[0]?.[1]?.headers).toBeUndefined();
  const check = connected(() => Response.json({ ok: true, memory: true }));
  expect(await install({ check: true }, check.ctx)).toBe(0);
  expect(check.request).not.toHaveBeenCalled();
  expect(check.ctx.raw()).not.toMatch(mentionsMemory);
  const json = connected(() => Response.json({ ok: true, memory: true }));
  expect(await install({ json: true, noService: true }, json.ctx)).toBe(0);
  expect(json.request).not.toHaveBeenCalled();
  expect(json.ctx.all().join("\n")).not.toMatch(mentionsMemory);
});

it("skips advice when disconnected or revoked, even if the instance advertises Memory", async () => {
  for (const run of [doctor, statusCmd]) {
    for (const revoked of [false, true]) {
      const { ctx, checkPrivate } = connected(() =>
        Response.json({ ok: true, memory: true }),
      );
      if (revoked) writeFileSync(join(ctx.home, "revoked"), "{}");
      else ctx.status = async () => status({ hub: "connecting" });
      await run(ctx);
      expect(ctx.all().join("\n")).not.toMatch(mentionsMemory);
      checkPrivate();
    }
  }
});

it("ignores another origin's health response in doctor", async () => {
  const { ctx } = connected(() =>
    Object.defineProperty(Response.json({ ok: true, memory: true }), "url", {
      value: "https://other.invalid/healthz",
    }),
  );
  expect(await doctor(ctx)).toBe(0);
  expect(ctx.raw()).not.toMatch(mentionsMemory);
});

it("never displays credentials, malformed addresses or non-local HTTP in a Memory hint", () => {
  for (const hub of [
    "bad address",
    "http://example.org",
    "https://u:secret@example.org",
    `${HUB}?secret`,
    `${HUB}/private`,
  ])
    expect(memorySetupHint(hub)).toBeUndefined();
  expect(memorySetupHint("http://127.0.0.1:8787")).toContain(
    "http://127.0.0.1:8787/mcp",
  );
  expect(memorySetupHint("wss://bus.example.com/")).toContain(`${HUB}/mcp`);
  expect(
    memorySetupHint("https://a-long-name.open-artifacts.app", 38),
  ).toContain("/mcp on this instance");
});
