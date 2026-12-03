import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { DAILY_CRON, scheduled } from "../src/cron.js";
import {
  BACKFILLED_KEY,
  resetOAuthStoreMarkers,
} from "../src/mcp/oauth-store.js";
import { register } from "./mcp-helpers.js";

it("drains saturated retention/client/picture backlogs through real daily dispatch within each boundary budget", async () => {
  const now = Date.UTC(2100, 2, 1),
    day = 86400000;
  const e = { ...env, OAUTH_STORE: "d1" as const };
  resetOAuthStoreMarkers();
  await env.DB.prepare(
    "insert into settings(key,value) values (?,'1') on conflict(key) do nothing",
  )
    .bind(BACKFILLED_KEY)
    .run();
  const clients = await Promise.all(
    Array.from({ length: 6 }, (_, i) => register(`retention-${i}`, e)),
  );
  await env.DB.prepare(
    "update counters set day='2000-01-01' where key in(select 'client:'||value from json_each(?))",
  )
    .bind(JSON.stringify(clients))
    .run();
  await env.DB.prepare(
    "insert into audit_events(id,at,actor_kind,action,target_type,target_id) with recursive x(i) as(select 1 union all select i+1 from x where i<5001) select 'retention-audit-'||i,1,'system','local.retention','artifact','local' from x",
  ).run();
  await env.DB.prepare(
    "insert into oauth_kv(key,value,expires_at) with recursive x(i) as(select 1 union all select i+1 from x where i<5001) select 'token:retention-'||i,'',1 from x",
  ).run();
  await env.DB.prepare(
    "insert into comment_pictures(id,artifact_id,user_id,type,r2_key,bytes,created_at) with recursive x(i) as(select 1 union all select i+1 from x where i<501) select 'retention-picture-'||i,'local','local','image/png','local/retention-picture-'||i,1,1 from x",
  ).run();
  await env.DB.batch([
    env.DB.prepare(
      "insert into login_codes(email_key,request_id,code_hash,expires_at,created_at) values('retention','local','local',1,1)",
    ),
    env.DB.prepare(
      "insert into counters(key,day,n) values('email:retention','2000-01-01',1)",
    ),
    env.DB.prepare(
      "insert into share_email_events_seen(event_id,created_at) values('retention',1)",
    ),
    env.DB.prepare(
      "insert into share_email_messages(message_id,user_id,created_at) values('retention','local',1)",
    ),
    env.DB.prepare(
      "insert into share_email_pauses(user_id,until_at,reason,created_at) values('retention',1,'local',1)",
    ),
  ]);
  const f = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("", { status: 429 }));
  try {
    for (let d = 0; d < 2; d++) {
      const at = now + d * day,
        clock = vi.spyOn(Date, "now").mockReturnValue(at),
        waits: Promise<unknown>[] = [];
      try {
        await scheduled({ cron: DAILY_CRON, scheduledTime: at }, e, {
          waitUntil: (p: Promise<unknown>) => waits.push(p),
          passThroughOnException() {},
        } as unknown as ExecutionContext);
        const report = (await Promise.all(waits))[0] as any;
        expect(report.boundaries.map((r: any) => r.boundary).sort()).toEqual([
          "delivery",
          "purge",
          "retention",
          "uploads",
        ]);
        console.warn(
          "RETENTION_SATURATED_DAY",
          JSON.stringify({
            d,
            ...report.parent,
            boundaries: report.boundaries,
            complete: report.complete,
          }),
        );
        expect(report.complete).toBe(true);
        expect(report.parent.census.statements).toBeLessThanOrEqual(48);
        for (const child of report.boundaries)
          expect(child.census.statements).toBeLessThanOrEqual(48);
        expect(
          await env.DB.prepare(
            "select count(*) n from audit_events where id like 'retention-audit-%'",
          ).first("n"),
        ).toBe(d === 0 ? 1 : 0);
        expect(
          await env.DB.prepare(
            "select count(*) n from oauth_kv where key like 'token:retention-%'",
          ).first("n"),
        ).toBe(d === 0 ? 1 : 0);
        expect(
          await env.DB.prepare(
            "select count(*) n from comment_pictures where id like 'retention-picture-%'",
          ).first("n"),
        ).toBe(d === 0 ? 1 : 0);
        expect(
          await env.DB.prepare(
            "select count(*) n from counters where key in(select 'client:'||value from json_each(?))",
          )
            .bind(JSON.stringify(clients))
            .first("n"),
        ).toBe(d === 0 ? 3 : 0);
      } finally {
        clock.mockRestore();
      }
    }
  } finally {
    f.mockRestore();
  }
  for (const table of [
    "login_codes",
    "share_email_events_seen",
    "share_email_messages",
    "share_email_pauses",
  ])
    expect(
      await env.DB.prepare(`select count(*) n from ${table}`).first("n"),
    ).toBe(0);
  expect(
    await env.DB.prepare(
      "select n from counters where key='email:retention'",
    ).first("n"),
  ).toBeNull();
});
