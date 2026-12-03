import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import {
  publish,
  purgeDeleted,
  purgeNow,
  undelete,
} from "../src/services/artifacts.js";
import { fencePurge } from "../src/services/upload-staging.js";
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

beforeEach(async () => {
  await env.DB.prepare(
    "delete from settings where key in ('cron_daily_ran','upload_purge_artifact_cursor')",
  ).run();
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
    const purge = (await waits[0]) as any;
    expect(purge.boundaries.map((r: any) => r.boundary).sort()).toEqual([
      "delivery",
      "purge",
      "retention",
      "uploads",
    ]);
    expect(purge.complete).toBe(true);
    expect(purge.parent.census.statements).toBeLessThanOrEqual(48);
    for (const child of purge.boundaries)
      expect(child.census.statements).toBeLessThanOrEqual(48);
    expect(
      purge.every(
        (s: PromiseSettledResult<unknown>) => s.status === "fulfilled",
      ),
    ).toBe(true);
    waits.length = 0;
    await worker.scheduled?.({} as ScheduledController, env, ctx);
    expect(waits).toHaveLength(0); // The same completed UTC day is idempotent.
    f.mockRestore();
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

it("retention ignores a stale purge fence on an unexpired artifact", async () => {
  const kept = await mk("fenced but young", 1);
  await env.DB.prepare(
    "insert into upload_purge_fences (artifact_id) values (?)",
  )
    .bind(kept)
    .run();
  await purgeDeleted(env, Date.now(), true);
  expect(
    await count("select count(*) n from artifacts where id = ?", kept),
  ).toBe(1);
  expect(await r2Keys(kept)).toBe(2);
});

it.each(["hosted", "daily-only"])(
  "daily purge backlog makes progress every day: %s",
  async (mode) => {
    await purgeDeleted(env, Date.now());
    await env.DB.prepare(
      "delete from settings where key = 'cron_daily_ran'",
    ).run();
    const ids = await Promise.all([
      mk("backlog one", 40),
      mk("backlog two", 40),
      mk("backlog three", 40),
    ]);
    const base = Date.now();
    const clock = vi.spyOn(Date, "now");
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("", { status: 429 }));
    try {
      for (let day = 0; day < 3; day++) {
        const at = base + day * DAY;
        clock.mockReturnValue(at);
        const sentinel = `daily-${mode}-${day}`;
        await env.DB.prepare(
          "insert into login_codes (email_key, request_id, code_hash, expires_at, created_at) values (?, ?, ?, ?, ?)",
        )
          .bind(sentinel, sentinel, "inert", at - 1, at - DAY)
          .run();
        await env.DB.prepare(
          "insert into audit_events (id, at, actor_kind, action, target_type) values (?, ?, 'system', 'artifact.delete', 'artifact')",
        )
          .bind(sentinel, at - 401 * DAY)
          .run();
        const waits: Promise<unknown>[] = [];
        const ctx = {
          waitUntil: (p: Promise<unknown>) => waits.push(p),
          passThroughOnException() {},
        } as unknown as ExecutionContext;
        await worker.scheduled?.(
          { cron: "17 3 * * *", scheduledTime: at } as ScheduledController,
          { ...env, HOSTED: mode === "hosted" ? "1" : undefined },
          ctx,
        );
        await Promise.all(waits);
        const remaining = await env.DB.prepare(
          "select count(*) n from artifacts where id in (select value from json_each(?))",
        )
          .bind(JSON.stringify(ids))
          .first<number>("n");
        expect(remaining).toBe(2 - day);
        expect(
          await env.DB.prepare(
            "select count(*) n from login_codes where request_id = ?",
          )
            .bind(sentinel)
            .first("n"),
        ).toBe(0);
        expect(
          await env.DB.prepare(
            "select count(*) n from audit_events where id = ?",
          )
            .bind(sentinel)
            .first("n"),
        ).toBe(0);
      }
    } finally {
      clock.mockRestore();
      network.mockRestore();
    }
  },
);

it("restoring a young artifact clears a stale fence and defeats later purge acquisition", async () => {
  const id = await mk("restore fenced", 1);
  await env.DB.prepare(
    "insert into upload_purge_fences (artifact_id) values (?)",
  )
    .bind(id)
    .run();
  await undelete(env, user, id);
  expect(
    await env.DB.prepare(
      "select 1 from upload_purge_fences where artifact_id = ?",
    )
      .bind(id)
      .first(),
  ).toBeNull();
  expect(await fencePurge(env, id, Date.now() - 30 * DAY)).toBe(false);
  await purgeDeleted(env, Date.now());
  expect(await r2Keys(id)).toBe(2);
});

it("explicit manual purge persists an age-independent marker for an interrupted retry", async () => {
  const id = await mk("manual retry", 1);
  const FILES = new Proxy(env.FILES, {
    get(target, prop) {
      if (prop === "list")
        return async () => {
          throw new Error("injected storage failure");
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await expect(purgeNow({ ...env, FILES }, id)).rejects.toThrow(
    "injected storage failure",
  );
  expect(
    await env.DB.prepare(
      "select purge_now from upload_purge_fences where artifact_id = ?",
    )
      .bind(id)
      .first("purge_now"),
  ).toBe(1);
  await expect(undelete(env, user, id)).rejects.toThrow();
  await purgeDeleted(env, Date.now());
  expect(await count("select count(*) n from artifacts where id = ?", id)).toBe(
    0,
  );
  expect(await r2Keys(id)).toBe(0);
});
