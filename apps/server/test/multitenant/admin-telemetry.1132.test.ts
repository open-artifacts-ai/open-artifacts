import { waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ADMIN_TELEMETRY_PATH, AdminTelemetrySnapshotSchema } from "@oa/shared";
import { expect, it } from "vitest";
import { ADMIN_OBSERVABILITY_PROPS } from "../../src/auth/broker-transport.js";
import type { SharedEnv } from "../../src/multitenant/env.js";
import shared from "../../src/multitenant/index.js";
import { createTrackedExecutionContext } from "../helpers.js";
import { tenant } from "./fixture.js";

const base = env as unknown as SharedEnv;

it("serves metadata-only telemetry with DO sqliteBytes through multitenant dispatch when ADMIN_OBSERVABILITY prop is set", async () => {
  const config = tenant("i1132mttelem");
  const req = () =>
    new Request(`https://${config.vars.APP_HOST}${ADMIN_TELEMETRY_PATH}`, {
      method: "GET",
    }) as Request<unknown, IncomingRequestCfProperties>;

  // Without ADMIN_OBSERVABILITY prop (and no bearer key): plain 404.
  const deniedCtx = createTrackedExecutionContext({ TENANT: config });
  const denied = await shared.fetch(req(), base, deniedCtx);
  await waitOnExecutionContext(deniedCtx);
  expect(denied.status).toBe(404);

  // With platform-injected ADMIN_OBSERVABILITY prop: 200 valid snapshot with
  // non-null sqliteBytes populated via WorkspaceDbDO meta.size_after fallback.
  const okCtx = createTrackedExecutionContext({
    TENANT: config,
    [ADMIN_OBSERVABILITY_PROPS]: true,
  });
  const ok = await shared.fetch(req(), base, okCtx);
  await waitOnExecutionContext(okCtx);
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("private, no-store");
  const snapshot = AdminTelemetrySnapshotSchema.parse(await ok.json());
  expect(snapshot.hosted).toBe(true);
  expect(snapshot.storage.sqliteBytes).not.toBeNull();
  expect(snapshot.storage.sqliteBytes as number).toBeGreaterThan(0);
  expect(snapshot.storage.vectorDimensions).toBeGreaterThan(0);
  expect(snapshot.errors).toEqual({ total24h: 0, total7d: 0, byCode: [] });
  expect(snapshot.aiCredits.byFeature).toEqual([]);
  expect(snapshot.supportAccess.members).toEqual([]);
});
