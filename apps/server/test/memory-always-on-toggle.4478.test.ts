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
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { PLAN_KEY } from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import { invalidateAlwaysOnOverride } from "../src/flags/memory-limit.js";
import {
  ensureMemoryRoot,
  ensureProjectFolder,
  loadAlwaysOnForInstructions,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  saveMemory,
  setMemoryAlwaysOn,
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
      "select count(*) as n from memory_ask_proposals where artifact_id = ? and status = 'pending'",
    )
      .bind(id)
      .first<{ n: number }>()
  )?.n;

async function makeLegacy(proposalId: string) {
  await env.DB.batch([
    env.DB.prepare(
      "insert into memory_always_on_proposals select * from memory_ask_proposals where id=?",
    ).bind(proposalId),
    env.DB.prepare("delete from ask_effects where id=?").bind(proposalId),
  ]);
}

describe("#4478 Always-on toggle", () => {
  it("adopts a pending legacy proposal and replays its exact receipt", async () => {
    const { user, cookie } = await person("legacy4730");
    const saved = await save(user, `legacy-${tag}`);
    const made = await toggle(cookie, saved.id, true);
    const { proposal: p } = (await made.json()) as MemoryAlwaysOnToggleOutput;
    if (!p) throw new Error("missing proposal");
    await makeLegacy(p.proposalId);
    expect(await pendingCount(saved.id)).toBe(1);
    const confirm = () =>
      api(
        app,
        R.commentAnswer(saved.id, p.threadId, p.commentId),
        cookie,
        {
          method: "POST",
          body: { optionId: MEMORY_ALWAYS_ON_CONFIRM_PREFIX + p.proposalId },
        },
        ON,
      );
    const first = await confirm();
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await first.json()).toMatchObject({
      memoryAlwaysOn: { alwaysOn: true },
      ask: { irreversible: true },
    });
    expect(await pendingCount(saved.id)).toBe(0);
    const receipt = await env.DB.prepare(
      "select result_json from ask_effects where id=? and status='committed'",
    )
      .bind(p.proposalId)
      .first<string>("result_json");
    expect(await (await confirm()).json()).toMatchObject(
      JSON.parse(receipt ?? "null").result,
    );
    expect((await row(saved.id))?.v).toBe(1);
  });

  it("owner demotes an Always-on memory at once, in Global and in a project, with an audit row", async () => {
    const { user, cookie } = await person("d1");
    for (const extra of [{}, { project: KEY }]) {
      const title = `dem-${newId().slice(0, 4)}`;
      const saved = await save(user, title, {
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
      const loaded = async () =>
        (
          await loadAlwaysOnForInstructions(ON, user.id, undefined, {
            ...(extra.project ? { busNamespace: KEY } : {}),
          })
        ).map((i) => i.title);
      expect(await loaded()).toContain(title);

      const res = await toggle(cookie, saved.id, false);
      expect(res.status).toBe(200);
      expect((await res.json()) as MemoryAlwaysOnToggleOutput).toMatchObject({
        id: saved.id,
        alwaysOn: false,
      });
      expect((await row(saved.id))?.v).toBe(0);
      expect(await loaded()).not.toContain(title);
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
  it("a second Make Always-on on a pending item returns the same card and changes nothing (one version, one card)", async () => {
    const { user, cookie } = await person("p1");
    const saved = await save(user, `pend-${tag}`);
    const versionOf = async () =>
      (
        await env.DB.prepare(
          "select current_version as v from artifacts where id = ?",
        )
          .bind(saved.id)
          .first<{ v: number }>()
      )?.v;
    const first = await toggle(cookie, saved.id, true);
    expect(first.status).toBe(200);
    const one = (await first.json()) as MemoryAlwaysOnToggleOutput;
    const v1 = await versionOf();
    const second = await toggle(cookie, saved.id, true);
    expect(second.status).toBe(200);
    const two = (await second.json()) as MemoryAlwaysOnToggleOutput;
    expect(two.proposal).toEqual(one.proposal);
    expect(two.alwaysOn).toBe(false);
    expect(await versionOf()).toBe(v1);
    expect(await pendingCount(saved.id)).toBe(1);
    const cards = await env.DB.prepare(
      "select count(*) as n from memory_ask_proposals where artifact_id = ?",
    )
      .bind(saved.id)
      .first<{ n: number }>();
    expect(cards?.n).toBe(1);
  });

  it("withdraws a legacy proposal before the first pick without changing its legacy row", async () => {
    const { user, cookie } = await person("withdraw4730");
    const saved = await save(user, `withdraw-${tag}`);
    const { proposal } = (await (
      await toggle(cookie, saved.id, true)
    ).json()) as MemoryAlwaysOnToggleOutput;
    if (!proposal) throw new Error("missing proposal");
    await makeLegacy(proposal.proposalId);
    expect((await toggle(cookie, saved.id, false)).status).toBe(200);
    expect(await pendingCount(saved.id)).toBe(0);
    expect(
      await env.DB.prepare(`select e.status, e.ask_artifact_id, e.target_artifact_id, p.status as legacy
        from ask_effects e join memory_always_on_proposals p on p.id=e.id where e.id=?`)
        .bind(proposal.proposalId)
        .first(),
    ).toEqual({
      status: "cancelled",
      ask_artifact_id: saved.id,
      target_artifact_id: saved.id,
      legacy: "pending",
    });
  });

  it("Remove from Always-on on a pending item withdraws the proposal and its Ask card", async () => {
    const { user, cookie } = await person("w1");
    const saved = await save(user, `wd-${tag}`);
    const made = (await (
      await toggle(cookie, saved.id, true)
    ).json()) as MemoryAlwaysOnToggleOutput;
    expect(made.proposal?.status).toBe("pending");
    const res = await toggle(cookie, saved.id, false);
    expect(res.status).toBe(200);
    expect(await pendingCount(saved.id)).toBe(0);
    const st = await env.DB.prepare(
      "select status from memory_ask_proposals where id = ?",
    )
      .bind(made.proposal?.proposalId)
      .first<{ status: string }>();
    expect(st?.status).toBe("rejected");
    expect((await row(saved.id))?.v).toBe(0);
    // The Ask card is withdrawn: answering it is refused.
    const p = made.proposal;
    const answer = await api(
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
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect((await row(saved.id))?.v).toBe(0);
  });

  it("an expired memory is not found for the toggle", async () => {
    const { user, cookie } = await person("x1");
    const saved = await save(user, `exp-${tag}`);
    await env.DB.prepare(
      "update memory_meta set expires_at = ?1 where artifact_id = ?2",
    )
      .bind(Date.now() - 1000, saved.id)
      .run();
    expect((await toggle(cookie, saved.id, true)).status).toBe(404);
    expect(await pendingCount(saved.id)).toBe(0);
  });

  it("Remove from Always-on still works on a lapsed (view-only) plan, where a save is refused", async () => {
    const { user } = await person("v1");
    const saved = await save(user, `vo-${tag}`);
    const other = await save(user, `vo2-${tag}`);
    await env.DB.prepare(
      "update memory_meta set always_on = 1, always_on_version = (select current_version from artifacts where id = ?1), always_on_title = (select title from artifacts where id = ?1), always_on_chars = 10 where artifact_id = ?1",
    )
      .bind(saved.id)
      .run();
    const prev = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(PLAN_KEY)
      .first<{ value: string }>();
    const lapsed = JSON.stringify({
      tier: "solo",
      status: "lapsed",
      trialEndsAt: null,
      graceUntil: null,
      version: 2,
      asOf: Date.now(),
    });
    const hosted = {
      ...(ON as object),
      HOSTED: "1",
      OWNER_EMAIL: `nobody-${tag}@x.com`,
    } as unknown as Env;
    try {
      await env.DB.prepare(
        "insert into settings (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
      )
        .bind(PLAN_KEY, lapsed)
        .run();
      const billing = {
        fetch: async () => new Response("{}", { status: 200 }),
      } as unknown as Fetcher;
      await withBrokerProps({ props: { BILLING: billing } }, async () => {
        // A content save is refused on the view-only plan; the demote is not.
        await expect(
          setMemoryAlwaysOn(hosted, user, other.id, true),
        ).rejects.toBeTruthy();
        expect(await pendingCount(other.id)).toBe(0);
        expect((await row(saved.id))?.v).toBe(1);
        const out = await setMemoryAlwaysOn(hosted, user, saved.id, false);
        expect(out).toMatchObject({ id: saved.id, alwaysOn: false });
        expect((await row(saved.id))?.v).toBe(0);
      });
    } finally {
      if (prev)
        await env.DB.prepare("update settings set value = ?1 where key = ?2")
          .bind(prev.value, PLAN_KEY)
          .run();
      else
        await env.DB.prepare("delete from settings where key = ?1")
          .bind(PLAN_KEY)
          .run();
    }
  });
});
