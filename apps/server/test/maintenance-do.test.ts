import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("dispatches cold/warm on the existing install object, survives off/reset, and serializes separate maintenance meters", async () => {
  const stub = env.DIRECTORY_SYNC!.get(
    env.DIRECTORY_SYNC!.idFromName("install"),
  );
  const now = Date.now();
  await stub.kick("cron", "off", true);
  const cold = await stub.maintenance("uploads", { at: now });
  expect(cold.complete).toBe(true);
  await stub.reset();
  const reports = await Promise.all(
    ["uploads", "purge", "stages", "retention"].map((job) =>
      stub.maintenance(job as "uploads", { at: now, oauthStore: "d1" }),
    ),
  );
  expect(new Set([cold, ...reports].map((r) => r.invocation)).size).toBe(5);
  expect(reports.map((r) => r.boundary)).toEqual([
    "uploads",
    "purge",
    "stages",
    "retention",
  ]);
  for (const r of reports) {
    expect(r.complete).toBe(true);
    expect(r.census.statements).toBeLessThanOrEqual(50);
  }
  for (const [job, at] of [
    ["arbitrary-sql", now],
    ["uploads", NaN],
  ] as const) {
    const rejected = await stub.maintenance(job as "uploads", { at });
    expect(rejected).toMatchObject({
      boundary: "invalid",
      error: "invalid_maintenance_request",
      complete: false,
      census: { statements: 0 },
    });
  }
  expect((await stub.maintenance("uploads", { at: now })).complete).toBe(true);
});
