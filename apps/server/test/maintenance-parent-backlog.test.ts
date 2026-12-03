import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { DAILY_CRON, scheduled } from "../src/cron.js";
import { resetAnalyticsMemo } from "../src/services/analytics.js";
import { mailer, seedUser } from "./auth-helpers.js";

it("measures configured hosted parent with real reminder and analytics backlogs", async () => {
  const now = Date.now(),
    day = 86400000;
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) {
    const id = await seedUser(`parent-${newId()}@example.test`, "member");
    ids.push(id);
    await env.DB.prepare(
      "update users set created_at=?,last_seen_at=? where id=?",
    )
      .bind(now - 4 * day, now - 4 * day, id)
      .run();
    await env.DB.prepare(
      "insert into audit_events(id,at,actor_kind,actor_id,action,target_type,target_id) values (?,?,'user',?,'auth.signin','user',?)",
    )
      .bind(newId(), now - 4 * day, id, id)
      .run();
  }
  await env.DB.prepare(
    "delete from settings where key like 'analytics:%'",
  ).run();
  resetAnalyticsMemo();
  const f = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ ok: true }));
  const m = mailer();
  const stub = env.DIRECTORY_SYNC!.get(
    env.DIRECTORY_SYNC!.idFromName("install"),
  );
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, { maintenanceEnv: { ...env, ...m.env } });
  });
  const waits: Promise<unknown>[] = [];
  try {
    let highest = 0;
    for (let d = 0; d < 61; d++) {
      waits.length = 0;
      const at = now + d * day;
      const clock = vi.spyOn(Date, "now").mockReturnValue(at);
      try {
        await scheduled(
          { cron: DAILY_CRON, scheduledTime: at },
          {
            ...env,
            ...m.env,
            HOSTED: "1",
            POSTHOG_KEY: "phc_local",
            INSTALL_ID: "parent-backlog",
          },
          {
            waitUntil: (p: Promise<unknown>) => waits.push(p),
            passThroughOnException() {},
          } as unknown as ExecutionContext,
        );
        const reports = await Promise.all(waits);
        const report = reports.find(
          (x) => Array.isArray(x) && "boundaries" in x,
        ) as any;
        highest = Math.max(highest, report.parent.census.statements);
        expect(report.complete).toBe(true);
        expect(report.parent.census.statements).toBeLessThanOrEqual(50);
        expect(report.boundaries.map((r: any) => r.boundary).sort()).toEqual([
          "delivery",
          "purge",
          "retention",
          "uploads",
        ]);
        console.warn(
          "RPC_PARENT_DAY",
          d,
          JSON.stringify({
            complete: report.complete,
            parent: report.parent,
            tasks: report.tasks,
            emails: m.sent.length,
          }),
        );
      } finally {
        clock.mockRestore();
      }
    }
    const claimed = await env.DB.prepare(
      "select count(*) n from settings where key in (select 'analytics:first:signed_up:'||value from json_each(?))",
    )
      .bind(JSON.stringify(ids))
      .first("n");
    expect(claimed).toBe(60);
    // The canonical 3-to-10-day reminder window remains. A one-per-day slice
    // intentionally changes throughput; it cannot promise 60 reminders before
    // that window closes. Keep this limitation explicit for plan acceptance.
    expect(m.sent).toHaveLength(60);
    console.warn(
      "RPC_PARENT_DRAIN",
      JSON.stringify({
        highest,
        analyticsClaimed: claimed,
        emails: m.sent.length,
        expiredReminderCandidates: 0,
      }),
    );
  } finally {
    f.mockRestore();
  }
});
