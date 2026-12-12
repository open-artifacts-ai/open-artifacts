// #4478: the row menu's Always-on toggle. Real saves, real routes, real D1.
import { env } from "cloudflare:workers";
import {
  MEMORY_ALWAYS_ON_LIMIT_BOUNDS,
  MEMORY_ALWAYS_ON_LIMIT_SETTING,
  type Member,
  type MemoryAlwaysOnToggleOutput,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { invalidateAlwaysOnOverride } from "../src/flags/memory-limit.js";
import {
  ensureMemoryRoot,
  ensureProjectFolder,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
  FLAG_OVERRIDES:
    "labs.early_access=true,memory.enabled=true,folders.enabled=true",
} as unknown as Env;
const OFF = {
  ...(ON as object),
  FLAG_OVERRIDES: "labs.early_access=true,memory.enabled=false",
} as unknown as Env;
const AGENT = { name: "Scout", version: "1.0" } as never;
const KEY = "github.com/acme/alpha";

async function person(name: string) {
  const { userId, cookie } = await login(`${name}-${tag}@x.com`, "member");
  const user = (await getUser(env, userId)) as Member;
  await ensureMemoryRoot(ON, user.id);
  const proj = await ensureProjectFolder(ON, user.id, KEY as never);
  return { user, cookie, proj };
}

const save = (user: Member, title: string, extra: object = {}) =>
  saveMemory(
    ON,
    user,
    {
      title,
      summary: `${title} summary`,
      body: `${title} body`,
      confirmNew: true,
      ...extra,
    } as never,
    AGENT,
  );

const toggle = (cookie: string, id: string, alwaysOn: boolean, e: Env = ON) =>
  api(
    app,
    R.memoryAlwaysOn(id),
    cookie,
    { method: "POST", body: { alwaysOn } },
    e,
  );

const row = (id: string) =>
  env.DB.prepare("select always_on as v from memory_meta where artifact_id = ?")
    .bind(id)
    .first<{ v: number }>();

const pendingCount = async (id: string) =>
  (
    await env.DB.prepare(
      "select count(*) as n from memory_always_on_proposals where artifact_id = ? and status = 'pending'",
    )
      .bind(id)
      .first<{ n: number }>()
  )?.n;

describe("#4478 Always-on toggle", () => {
  it("owner demotes an Always-on memory at once, in Global and in a project, with an audit row", async () => {
    const { user, cookie } = await person("d1");
    for (const extra of [{}, { project: KEY }]) {
      const saved = await save(user, `dem-${newId().slice(0, 4)}`, {
        ...extra,
        alwaysOn: true,
      });
      const p = saved.alwaysOnProposal;
      const ok = await api(
        app,
        R.commentAnswer(saved.id, p?.threadId ?? "", p?.commentId ?? ""),
        cookie,
        {
          method: "POST",
          body: {
            optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${p?.proposalId}`,
          },
        },
        ON,
      );
      expect(ok.status).toBe(200);
      expect((await row(saved.id))?.v).toBe(1);

      const res = await toggle(cookie, saved.id, false);
      expect(res.status).toBe(200);
      expect((await res.json()) as MemoryAlwaysOnToggleOutput).toMatchObject({
        id: saved.id,
        alwaysOn: false,
      });
      expect((await row(saved.id))?.v).toBe(0);
      const a = await env.DB.prepare(
        "select actor_id as actor, detail from audit_events where action = 'memory.always_on_change' and target_id = ?",
      )
        .bind(saved.id)
        .first<{ actor: string; detail: string }>();
      expect(a?.actor).toBe(user.id);
      expect(JSON.parse(a?.detail ?? "{}")).toMatchObject({ to: "off" });
    }
  });

  it("Make Always-on opens a pending proposal; the rule stays off until confirmed", async () => {
    const { user, cookie, proj } = await person("m1");
    for (const extra of [{}, { project: KEY }]) {
      const saved = await save(user, `mk-${newId().slice(0, 4)}`, extra);
      void proj;
      expect((await row(saved.id))?.v).toBe(0);
      const res = await toggle(cookie, saved.id, true);
      expect(res.status).toBe(200);
      const body = (await res.json()) as MemoryAlwaysOnToggleOutput;
      expect(body.alwaysOn).toBe(false);
      expect(body.proposal?.status).toBe("pending");
      expect(body.proposal?.threadId).toBeTruthy();
      expect((await row(saved.id))?.v).toBe(0);
      expect(await pendingCount(saved.id)).toBe(1);
      const a = await env.DB.prepare(
        "select detail from audit_events where action = 'memory.always_on_change' and target_id = ?",
      )
        .bind(saved.id)
        .first<{ detail: string }>();
      expect(JSON.parse(a?.detail ?? "{}")).toMatchObject({ to: "proposed" });
    }
  });

  it("Make Always-on respects the per-session budget refusal", async () => {
    const { user, cookie } = await person("b1");
    const saved = await save(user, `big-${tag}`, {
      body: "x".repeat(MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min + 200),
    });
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
    )
      .bind(
        MEMORY_ALWAYS_ON_LIMIT_SETTING,
        String(MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min),
      )
      .run();
    invalidateAlwaysOnOverride(env);
    try {
      const res = await toggle(cookie, saved.id, true);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(["too_large", "memory_full"]).toContain((await errOf(res)).code);
      expect(await pendingCount(saved.id)).toBe(0);
    } finally {
      await env.DB.prepare("delete from settings where key = ?1")
        .bind(MEMORY_ALWAYS_ON_LIMIT_SETTING)
        .run();
      invalidateAlwaysOnOverride(env);
    }
  });

  it("a non-owner is refused and nothing changes; so is a bearer-less call and a disabled memory", async () => {
    const { user, cookie } = await person("n1");
    const { cookie: other } = await person("n2");
    const saved = await save(user, `own-${tag}`);
    const res = await toggle(other, saved.id, true);
    expect(res.status).toBe(404);
    expect(await pendingCount(saved.id)).toBe(0);
    expect((await toggle(cookie, saved.id, true, OFF)).status).toBe(404);
    expect(await pendingCount(saved.id)).toBe(0);
    const anon = await api(
      app,
      R.memoryAlwaysOn(saved.id),
      null,
      { method: "POST", body: { alwaysOn: true } },
      ON,
    );
    expect(anon.status).toBeGreaterThanOrEqual(401);
  });
});
