// #4336: the configurable Memory Always-on character limit contracts (bounds,
// clamping, the Early Access view/patch schemas, the audit line) and the
// MSW mock that serves Settings > Experimental's panel.
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type AuditEvent,
  approxTokens,
  clampAlwaysOnCeiling,
  EarlyAccessPatchSchema,
  EarlyAccessViewSchema,
  effectiveAlwaysOnLimit,
  formatAuditSentence,
  MEMORY_ALWAYS_ON_LIMIT_BOUNDS,
  MEMORY_ALWAYS_ON_LIMIT_CONFIG,
  MEMORY_ALWAYS_ON_LIMIT_PRESETS,
  MEMORY_ALWAYS_ON_LIMIT_SETTING,
  MEMORY_LIMITS,
} from "../src/index.js";
import { createHandlers } from "../src/mocks/handlers.js";

const { min: MIN, hardMax: HARD_MAX } = MEMORY_ALWAYS_ON_LIMIT_BOUNDS;
const DEFAULT = MEMORY_LIMITS.alwaysOnChars;

describe("bounds and helpers", () => {
  it("names the Quonfig config and the D1 settings key", () => {
    expect(MEMORY_ALWAYS_ON_LIMIT_CONFIG).toBe("memory.always_on_max_chars");
    expect(MEMORY_ALWAYS_ON_LIMIT_SETTING).toBe("memory_always_on_limit");
  });

  it("bounds: 1,500 minimum, a hard maximum above the default, presets within", () => {
    expect(MIN).toBe(1_500);
    expect(HARD_MAX).toBeGreaterThan(DEFAULT);
    // The global memory scope holds 256 KB; the hard max stays under it.
    expect(HARD_MAX).toBeLessThan(MEMORY_LIMITS.globalBytes);
    expect([...MEMORY_ALWAYS_ON_LIMIT_PRESETS]).toEqual([
      1_500, 10_000, 50_000, 100_000,
    ]);
  });

  it("approxTokens is chars / 4, rounded", () => {
    expect(approxTokens(100_000)).toBe(25_000);
    expect(approxTokens(771)).toBe(193);
    expect(approxTokens(0)).toBe(0);
  });

  it("clampAlwaysOnCeiling clamps integers and falls back on garbage", () => {
    expect(clampAlwaysOnCeiling(100_000)).toBe(100_000);
    expect(clampAlwaysOnCeiling("150000")).toBe(150_000);
    expect(clampAlwaysOnCeiling(10)).toBe(MIN);
    expect(clampAlwaysOnCeiling(-1)).toBe(MIN);
    expect(clampAlwaysOnCeiling(10_000_000)).toBe(HARD_MAX);
    for (const bad of [
      undefined,
      null,
      1.5,
      "1e5",
      "abc",
      true,
      {},
      Number.NaN,
    ])
      expect(clampAlwaysOnCeiling(bad), String(bad)).toBe(DEFAULT);
  });

  it("effectiveAlwaysOnLimit: the ceiling, or the override clamped into [min, ceiling]", () => {
    expect(effectiveAlwaysOnLimit(DEFAULT, null)).toBe(DEFAULT);
    expect(effectiveAlwaysOnLimit(DEFAULT, 10_000)).toBe(10_000);
    expect(effectiveAlwaysOnLimit(DEFAULT, 500)).toBe(MIN);
    expect(effectiveAlwaysOnLimit(50_000, 90_000)).toBe(50_000);
  });
});

describe("schemas", () => {
  it("the view's panel is optional (absent while memory is off)", () => {
    expect(
      EarlyAccessViewSchema.safeParse({ autoEnroll: false, features: [] })
        .success,
    ).toBe(true);
    const v = EarlyAccessViewSchema.parse({
      autoEnroll: false,
      features: [],
      memoryAlwaysOn: {
        limit: 10_000,
        defaultLimit: DEFAULT,
        min: MIN,
        max: DEFAULT,
        override: 10_000,
        usageChars: 14_200,
        usageCount: 5,
      },
    });
    expect(v.memoryAlwaysOn?.usageChars).toBe(14_200);
  });

  it("the patch takes a whole number or null, and nothing else", () => {
    expect(
      EarlyAccessPatchSchema.safeParse({ memoryAlwaysOnLimit: 10_000 }).success,
    ).toBe(true);
    expect(
      EarlyAccessPatchSchema.safeParse({ memoryAlwaysOnLimit: null }).success,
    ).toBe(true);
    for (const bad of [1.5, "10000", true])
      expect(
        EarlyAccessPatchSchema.safeParse({ memoryAlwaysOnLimit: bad }).success,
        String(bad),
      ).toBe(false);
  });

  it("the audit line names the new limit, or the reset", () => {
    const ev = (detail: Record<string, unknown>): AuditEvent => ({
      id: "evt_1",
      at: "2026-12-11T00:00:00.000Z",
      actor: { kind: "user", id: "UsrRawId12345678", email: "o@x.com" },
      action: "settings.memory_always_on_limit_updated",
      target: { type: "settings", id: "memory_always_on_limit" },
      spaceId: null,
      reason: null,
      detail,
    });
    expect(formatAuditSentence(ev({ from: null, to: 10_000 }))).toBe(
      "Set the Always-on memory limit to 10,000 characters",
    );
    expect(formatAuditSentence(ev({ from: 10_000, to: null }))).toBe(
      "Reset the Always-on memory limit to the default",
    );
  });
});

describe("mock: Settings > Experimental's Always-on limit", () => {
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());
  const H = {
    "content-type": "application/json",
    "x-oa-request": "1",
    cookie: "s=1",
  };
  const url = "http://localhost/api/v1/settings/early-access";
  const get = async () => (await fetch(url, { headers: H })).json();
  const patch = (body: unknown) =>
    fetch(url, { method: "PATCH", headers: H, body: JSON.stringify(body) });
  const flags = { "labs.early_access": true, "memory.enabled": true };

  it("serves the panel while memory is on, and not while it is off", async () => {
    server.use(...createHandlers({ flags }));
    expect((await get()).memoryAlwaysOn).toMatchObject({
      limit: DEFAULT,
      override: null,
      usageChars: 771,
    });
    server.resetHandlers();
    server.use(
      ...createHandlers({
        flags: { "labs.early_access": true, "memory.enabled": false },
      }),
    );
    expect((await get()).memoryAlwaysOn).toBeUndefined();
  });

  it("PATCH sets, validates and resets the limit; failPatch answers 500", async () => {
    server.use(...createHandlers({ flags }));
    const set = await (await patch({ memoryAlwaysOnLimit: 10_000 })).json();
    expect(set.memoryAlwaysOn).toMatchObject({
      limit: 10_000,
      override: 10_000,
    });
    expect((await patch({ memoryAlwaysOnLimit: 250_000 })).status).toBe(400);
    expect((await patch({ memoryAlwaysOnLimit: 10 })).status).toBe(400);
    const reset = await (await patch({ memoryAlwaysOnLimit: null })).json();
    expect(reset.memoryAlwaysOn).toMatchObject({
      limit: DEFAULT,
      override: null,
    });
    server.resetHandlers();
    server.use(
      ...createHandlers({ flags, memoryAlwaysOn: { failPatch: true } }),
    );
    expect((await patch({ memoryAlwaysOnLimit: 50_000 })).status).toBe(500);
  });
});
