import { env } from "cloudflare:workers";
import {
  DASHBOARD_AUTO_RELOAD_FLAG,
  R,
  STALE_TAB_RELOAD_FLAG,
} from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { DASHBOARD_BUILD } from "../src/version.gen.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

it("reuses the normal /me rollout without a Quonfig probe on API traffic", async () => {
  const { cookie } = await login("reload-flags@example.com", "member");
  const get = (path: string) =>
    fetchAndWait(
      app,
      new Request(`http://app.localhost${path}`, { headers: { cookie } }),
      { ...env, QUONFIG_SDK_KEY: "test-4951", FLAG_OVERRIDES: undefined },
    );
  const fetchFlags = vi.fn(async () =>
    Response.json({
      configs: [
        {
          key: STALE_TAB_RELOAD_FLAG,
          type: "feature_flag",
          valueType: "bool",
          default: {
            rules: [{ criteria: [], value: { type: "bool", value: true } }],
          },
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetchFlags);
  try {
    const cold = await get(R.tokens);
    expect(cold.status).toBe(200);
    expect(cold.headers.has("X-OA-Build")).toBe(false);
    expect(fetchFlags).not.toHaveBeenCalled();
    expect((await get(R.me)).headers.get("X-OA-Build")).toBe(DASHBOARD_BUILD);
    expect((await get(R.tokens)).headers.get("X-OA-Build")).toBe(
      DASHBOARD_BUILD,
    );
    expect(fetchFlags).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe.each([undefined, "1"])("stale tab notice (HOSTED=%s)", (HOSTED) => {
  it("reports the same build to signed-in guests and admins", async () => {
    const get = (cookie: string) =>
      fetchAndWait(
        app,
        new Request(`http://app.localhost${R.me}`, { headers: { cookie } }),
        { ...env, HOSTED, FLAG_OVERRIDES: STALE_TAB_RELOAD_FLAG },
      );
    for (const role of ["guest", "admin", "owner"] as const) {
      const { cookie } = await login(
        `reload-${HOSTED ?? "self"}-${role}@example.com`,
        role,
      );
      const response = await get(cookie);
      expect(response.status).toBe(200);
      expect(response.headers.get("X-OA-Build")).toBe(DASHBOARD_BUILD);
    }
    const anonymous = await get("");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.has("X-OA-Build")).toBe(false);
  });

  it.each([false, true])(
    "gates the deployed build on ordinary responses (on=%s)",
    async (on) => {
      const { cookie } = await login(
        `reload-${HOSTED ?? "self"}-${on}@example.com`,
        "member",
      );
      const get = (path: string) =>
        fetchAndWait(
          app,
          new Request(`http://app.localhost${path}`, { headers: { cookie } }),
          {
            ...env,
            HOSTED,
            QUONFIG_SDK_KEY: undefined,
            FLAG_OVERRIDES: on ? STALE_TAB_RELOAD_FLAG : undefined,
          },
        );
      const me = await get(R.me);
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({
        flags: { [STALE_TAB_RELOAD_FLAG]: on },
      });
      expect(DASHBOARD_BUILD).toMatch(/^\d+\.\d+\.\d+(?:\+\d+)?$/);
      expect(me.headers.get("X-OA-Build")).toBe(on ? DASHBOARD_BUILD : null);
      const list = await get(R.artifacts);
      expect(list.status).toBe(200);
      expect(list.headers.get("X-OA-Build")).toBe(on ? DASHBOARD_BUILD : null);
      const missing = await get(R.artifact("0000000000000000"));
      expect(missing.status).toBe(404);
      expect(missing.headers.get("X-OA-Build")).toBe(
        on ? DASHBOARD_BUILD : null,
      );
      expect((await get("/healthz")).headers.has("X-OA-Build")).toBe(false);
    },
  );

  it("emits X-OA-Build when dashboard.auto_reload is enabled alone", async () => {
    const { cookie } = await login(
      `auto-reload-${HOSTED ?? "self"}@example.com`,
      "member",
    );
    const get = (path: string) =>
      fetchAndWait(
        app,
        new Request(`http://app.localhost${path}`, { headers: { cookie } }),
        {
          ...env,
          HOSTED,
          QUONFIG_SDK_KEY: undefined,
          FLAG_OVERRIDES: DASHBOARD_AUTO_RELOAD_FLAG,
        },
      );
    const me = await get(R.me);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      flags: {
        [STALE_TAB_RELOAD_FLAG]: false,
        [DASHBOARD_AUTO_RELOAD_FLAG]: true,
      },
    });
    expect(me.headers.get("X-OA-Build")).toBe(DASHBOARD_BUILD);
    const list = await get(R.artifacts);
    expect(list.status).toBe(200);
    expect(list.headers.get("X-OA-Build")).toBe(DASHBOARD_BUILD);
    const missing = await get(R.artifact("0000000000000000"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("X-OA-Build")).toBe(DASHBOARD_BUILD);
    expect((await get("/healthz")).headers.has("X-OA-Build")).toBe(false);
  });
});

it("emits X-OA-Build from cached dashboard.auto_reload alone without extra flag fetches", async () => {
  const { cookie } = await login("auto-reload-cache@example.com", "member");
  const get = (path: string) =>
    fetchAndWait(
      app,
      new Request(`http://app.localhost${path}`, { headers: { cookie } }),
      { ...env, QUONFIG_SDK_KEY: "test-5739", FLAG_OVERRIDES: undefined },
    );
  const fetchFlags = vi.fn(async () =>
    Response.json({
      configs: [
        {
          key: DASHBOARD_AUTO_RELOAD_FLAG,
          type: "feature_flag",
          valueType: "bool",
          default: {
            rules: [{ criteria: [], value: { type: "bool", value: true } }],
          },
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetchFlags);
  try {
    const cold = await get(R.tokens);
    expect(cold.status).toBe(200);
    expect(cold.headers.has("X-OA-Build")).toBe(false);
    expect(fetchFlags).not.toHaveBeenCalled();
    expect((await get(R.me)).headers.get("X-OA-Build")).toBe(DASHBOARD_BUILD);
    expect((await get(R.tokens)).headers.get("X-OA-Build")).toBe(
      DASHBOARD_BUILD,
    );
    expect(fetchFlags).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
