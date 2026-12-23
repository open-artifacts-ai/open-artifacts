import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { publish, purgeDeleted } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

const DAY = 86400_000;
const tag = newId().slice(0, 6).toLowerCase();
let user: NonNullable<Awaited<ReturnType<typeof getUser>>>;

const mk = async (title: string, daysAgo: number) => {
  const r = await publish(
    env,
    user,
    { title, format: "markdown", content: title } as never,
    null,
  );
  await publish(
    env,
    user,
    { id: r.id, format: "markdown", content: `${title} 2` } as never,
    null,
  );
  await env.FILES.put(`thumbs/${r.id}.webp`, new Uint8Array([1]));
  // Publish left an FTS row (B8); purge must remove it.
  await env.DB.prepare("update artifacts set deleted_at = ? where id = ?")
    .bind(Date.now() - daysAgo * DAY, r.id)
    .run();
  return r.id;
};
const count = async (sql: string, id: string) =>
  (await env.DB.prepare(sql).bind(id).first<{ n: number }>())?.n;
const r2Keys = async (id: string) =>
  (await env.FILES.list({ prefix: `files/${id}/` })).objects.length;

beforeAll(async () => {
  const l = await login(`cron-${tag}@x.com`);
  const u = await getUser(env, l.userId);
  if (!u) throw new Error("no user");
  user = u;
});

describe("purgeDeleted", () => {
  it("purges artifacts deleted 31 days ago and keeps 29-day-old ones", async () => {
    const gone = await mk("gone", 31);
    const kept = await mk("kept", 29);
    expect(await r2Keys(gone)).toBe(2);

    const n = await purgeDeleted(env, Date.now());
    expect(n).toBeGreaterThanOrEqual(1);

    expect(await r2Keys(gone)).toBe(0);
    expect(await env.FILES.head(`thumbs/${gone}.webp`)).toBeNull();
    expect(
      await count("select count(*) n from artifacts where id = ?", gone),
    ).toBe(0);
    expect(
      await count(
        "select count(*) n from versions where artifact_id = ?",
        gone,
      ),
    ).toBe(0);
    expect(
      await count(
        "select count(*) n from artifact_search where artifact_id = ?",
        gone,
      ),
    ).toBe(0);

    expect(await r2Keys(kept)).toBe(2);
    expect(await env.FILES.head(`thumbs/${kept}.webp`)).not.toBeNull();
    expect(
      await count("select count(*) n from artifacts where id = ?", kept),
    ).toBe(1);
    expect(
      await count(
        "select count(*) n from versions where artifact_id = ?",
        kept,
      ),
    ).toBe(2);
  });

  it("scheduled() runs purge and sweep under ctx.waitUntil, and index wires it", async () => {
    const gone = await mk("gone2", 40);
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    // B3's release check: no real network from tests.
    const f = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("", { status: 429 }));
    // Through index's entry, which wraps env for read retries (db/retry.ts)
    // and calls cron's scheduled.
    await worker.scheduled?.({} as ScheduledController, env, ctx);
    expect(waits).toHaveLength(1);
    const settled = (await waits[0]) as PromiseSettledResult<unknown>[];
    f.mockRestore();
    expect(settled.map((s) => s.status)).toEqual([
      "fulfilled",
      "fulfilled", // sweepConfirmEffects (#1499; purgeFolders and revokeOutboxBackstop run in the first entry, in that order)
      "fulfilled",
      "fulfilled", // sweepSupersededInlineEditKeys (#4143)
      "fulfilled", // sweepPictures (#2508)
      "fulfilled", // sweepSystemAsks (#4730)
      "fulfilled", // sweepInboxLater (#2762)
      "fulfilled", // sweepEmailEvents (#2650)
      "fulfilled",
      "fulfilled", // sweepOAuthStore (expired rows, old tombstones)
      "fulfilled", // C3: reindexStale
      "fulfilled", // sweepEmailCounters
      "fulfilled", // sweepLoginCodes (P2)
      "fulfilled", // sweepRevokedSessions (#3874)
      "fulfilled", // checkLatestRelease (B3)
      "fulfilled", // expirePending (P3 T12 directory confirm)
      "fulfilled", // sweepAuditEvents (400-day audit retention)
      "fulfilled", // sweepGithubData (#2619)
      "fulfilled", // rewrapByok (#5711; nothing saved here)
      "fulfilled", // checkGithubAppPermissions (#2619 Step 2; null when unconfigured)
      "fulfilled", // sendSetupReminders (#2632)
      "fulfilled", // backfillActivation (#2879)
      "fulfilled", // lapseHeld (#2577)
      "fulfilled", // reconcileHeld (#2851)
      "fulfilled", // kickSync (P3 T13; a no-op with sync off)
      "fulfilled", // marks the day for RECOVERY_CRON's daily slot (O1)
    ]);
    expect(
      await count("select count(*) n from artifacts where id = ?", gone),
    ).toBe(0);
  });

  it("the daily run lapses a held request past its expiry (#2577)", async () => {
    const owner = await login(`cron-own-${tag}@x.com`);
    const a = await publish(
      env,
      user,
      { title: "held", format: "markdown", content: "x" } as never,
      null,
    );
    const rid = newId();
    const mkItem = async (id: string, expires: number) =>
      env.DB.prepare(
        `insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at)
         values (?1, ?2, 't', ?1, 'k', 'mention', 'held', ?3, ?4)`,
      )
        .bind(id, rid, Date.now() - 8 * DAY, expires)
        .run();
    await env.DB.prepare(
      `insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at)
       values (?1, ?2, ?3, ?4, ?5, ?5)`,
    )
      .bind(rid, owner.userId, user.id, a.id, Date.now() - 8 * DAY)
      .run();
    const late = newId();
    const live = newId();
    await mkItem(late, Date.now() - DAY);
    await mkItem(live, Date.now() + DAY);
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const f = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("", { status: 429 }));
    await worker.scheduled?.({} as ScheduledController, env, ctx);
    await Promise.all(waits);
    f.mockRestore();
    const state = async (id: string) =>
      (
        await env.DB.prepare(
          "select state from held_request_items where id = ?1",
        )
          .bind(id)
          .first<{ state: string }>()
      )?.state;
    expect(await state(late)).toBe("lapsed");
    expect(await state(live)).toBe("held");
  });
});
