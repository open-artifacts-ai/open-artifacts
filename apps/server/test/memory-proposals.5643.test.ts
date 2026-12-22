// #5643: batched private memory proposals. Real routes, real saves, real D1.
import { env } from "cloudflare:workers";
import {
  type Member,
  type MemoryProposalsOutput,
  newId,
  R,
  type ReviewMemoryProposalsOutput,
  type StageMemoryProposalsOutput,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { loadMemory, saveMemory } from "../src/services/memory.js";
import { reviewMemoryProposals } from "../src/services/memory-proposals.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const FLAGS = "memory.enabled=true,folders.enabled=true";
const envFor = (hosted: boolean, flags: string) =>
  ({
    ...(env as object),
    PLAN: "paid",
    FEATURES: "spaces",
    ...(hosted ? { HOSTED: "1", TIER: "team" } : {}),
    FLAG_OVERRIDES: flags,
  }) as unknown as Env;
const ON = envFor(false, `${FLAGS},onboarding.context_bootstrap=true`);
const KEY = "github.com/acme/alpha";

const WORDS =
  "amber birch cedar daisy ember fjord grove heron ivory jade koala lotus maple nectar olive pearl quartz raven".split(
    " ",
  );
/** Items that share no words, so none looks like another. */
const item = (i: number, extra: object = {}) => ({
  title: `${WORDS[i]}${i}`,
  summary: `${WORDS[(i + 7) % WORDS.length]}${i}s`,
  body: `Rule about ${WORDS[i]}`,
  scope: "global",
  cadence: "onDemand",
  ...extra,
});

let n = 0;
async function person(role: "member" | "guest" = "member") {
  const u = await login(`p${n++}-${tag}@x.com`, role);
  return { ...u, user: (await getUser(env, u.userId)) as Member };
}
const stage = (auth: string, proposals: object[], e: Env = ON) =>
  api(app, R.memoryProposals, auth, { method: "POST", body: { proposals } }, e);
const staged = async (auth: string, proposals: object[], e: Env = ON) => {
  const r = await stage(auth, proposals, e);
  expect([200, 201]).toContain(r.status);
  return (await r.json()) as StageMemoryProposalsOutput;
};
const list = async (auth: string, e: Env = ON) => {
  const r = await api(app, R.memoryProposals, auth, {}, e);
  expect(r.status).toBe(200);
  return ((await r.json()) as MemoryProposalsOutput).batches;
};
const review = (auth: string, body: object, e: Env = ON) =>
  api(app, R.memoryProposalsReview, auth, { method: "POST", body }, e);
const reviewed = async (auth: string, body: object, e: Env = ON) => {
  const r = await review(auth, body, e);
  expect(r.status, await r.clone().text()).toBe(200);
  return (await r.json()) as ReviewMemoryProposalsOutput;
};
const edit = (auth: string, id: string, body: object, e: Env = ON) =>
  api(app, R.memoryProposal(id), auth, { method: "PATCH", body }, e);
const memories = async (userId: string) =>
  (
    await env.DB.prepare(
      "select a.id, a.title, a.visibility, a.owner_id as owner, coalesce(mm.always_on, 0) as alwaysOn from artifacts a left join memory_meta mm on mm.artifact_id = a.id where a.space_id = ? and a.deleted_at is null order by a.title",
    )
      .bind(userId)
      .all<{
        id: string;
        title: string;
        visibility: string;
        owner: string;
        alwaysOn: number;
      }>()
  ).results;

describe.each([false, true])("flag and access (hosted=%s)", (hosted) => {
  const on = envFor(hosted, `${FLAGS},onboarding.context_bootstrap=true`);

  it.each([
    ["the bootstrap flag", `${FLAGS},onboarding.context_bootstrap=false`],
    ["no override (the default)", FLAGS],
    ["memory", "memory.enabled=false,onboarding.context_bootstrap=true"],
  ])("answers 404 on every route with %s off", async (_, flags) => {
    const { cookie } = await person();
    const off = envFor(hosted, flags);
    const id = newId();
    for (const [method, path, body] of [
      ["GET", R.memoryProposals, undefined],
      ["POST", R.memoryProposals, { proposals: [item(0)] }],
      ["PATCH", R.memoryProposal(id), { title: "x" }],
      ["POST", R.memoryProposalsReview, { action: "dismiss", ids: [id] }],
      ["POST", R.memoryProposalsDistill, {}],
    ] as const) {
      const r = await api(app, path, cookie, { method, body }, off);
      expect(r.status, `${method} ${path}`).toBe(404);
    }
  });

  it("refuses anonymous callers, guests and restricted members", async () => {
    expect((await stage("", [item(0)], on)).status).toBe(401);
    const guest = await person("guest");
    expect((await stage(guest.cookie, [item(0)], on)).status).toBe(404);
    const capped = await person();
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(capped.userId)
      .run();
    expect((await stage(capped.cookie, [item(0)], on)).status).toBe(404);
    expect(
      (await api(app, R.memoryProposals, capped.cookie, {}, on)).status,
    ).toBe(404);
  });

  it("stages, lists, edits and approves for the owner alone", async () => {
    const [a, b] = [await person(), await person()];
    const s = await staged(a.cookie, [item(0), item(1)], on);
    expect(s).toMatchObject({ pending: 2, skipped: [] });
    const [first, second] = s.staged.map((x) => x.id) as [string, string];

    // B sees nothing of A's, and every write names it as missing.
    expect(await list(b.cookie, on)).toEqual([]);
    expect((await edit(b.cookie, first, { title: "mine" }, on)).status).toBe(
      404,
    );
    for (const body of [
      { action: "approve", items: [{ id: first }] },
      { action: "dismiss", ids: [first] },
      { action: "dismiss_all", batchId: s.batchId },
    ])
      expect((await review(b.cookie, body, on)).status).toBe(404);
    // One foreign id spoils the whole request: B's own item stays undecided.
    const own = (await staged(b.cookie, [item(2)], on)).staged[0]?.id;
    expect(
      (await review(b.cookie, { action: "dismiss", ids: [own, first] }, on))
        .status,
    ).toBe(404);
    expect((await list(b.cookie, on))[0]?.proposals).toHaveLength(1);

    const patched = await edit(a.cookie, first, { title: "Renamed rule" }, on);
    expect(await patched.json()).toMatchObject({ title: "Renamed rule" });
    const out = await reviewed(
      a.cookie,
      { action: "approve", items: [{ id: first }, { id: second }] },
      on,
    );
    expect(out.pending).toBe(0);
    expect(out.results.map((r) => r.status)).toEqual(["approved", "approved"]);
    expect(await memories(a.userId)).toMatchObject([
      { title: "Renamed rule", visibility: "private", owner: a.userId },
      { title: "birch1", visibility: "private", owner: a.userId },
    ]);
    expect(await memories(b.userId)).toEqual([]);
    expect(await list(a.cookie, on)).toEqual([]);
  });
});

describe("tokens", () => {
  it("a full key may stage; no key may read, edit or approve", async () => {
    const a = await person();
    const { token } = await createPat(env, a.userId, "scan");
    const { staged: s } = await staged(token, [
      item(0, { cadence: "alwaysOn" }),
    ]);
    const id = s[0]?.id as string;
    for (const r of [
      await api(app, R.memoryProposals, token, {}, ON),
      await edit(token, id, { title: "x" }),
      await review(token, {
        action: "approve",
        items: [{ id, confirmAlwaysOn: true }],
      }),
    ]) {
      expect(r.status).toBe(403);
      expect((await errOf(r)).code).toBe("human_session_required");
    }
    expect(await memories(a.userId)).toEqual([]);
    const { token: ro } = await createPat(env, a.userId, "ro", "read");
    expect((await stage(ro, [item(1)])).status).toBe(403);
  });
});

describe("staging", () => {
  it("keeps one open batch of at most 15", async () => {
    const a = await person();
    const s1 = await staged(
      a.cookie,
      Array.from({ length: 10 }, (_, i) => item(i)),
    );
    const s2 = await staged(
      a.cookie,
      Array.from({ length: 8 }, (_, i) => item(10 + i)),
    );
    expect(s2.batchId).toBe(s1.batchId);
    expect(s2.staged).toHaveLength(5);
    expect(s2.skipped.map((x) => [x.index, x.reason])).toEqual([
      [5, "batch_full"],
      [6, "batch_full"],
      [7, "batch_full"],
    ]);
    expect(s2.pending).toBe(15);
    expect(await list(a.cookie)).toHaveLength(1);
    expect(
      (
        await stage(
          a.cookie,
          Array.from({ length: 16 }, (_, i) => item(i)),
        )
      ).status,
    ).toBe(400);
  });

  it("holds the cap and one batch when scans race", async () => {
    const a = await person();
    await Promise.all(
      [0, 6, 12].map((from) =>
        staged(
          a.cookie,
          Array.from({ length: 6 }, (_, i) => item(from + i)),
        ),
      ),
    );
    const batches = await list(a.cookie);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.proposals).toHaveLength(15);
  });

  it("skips what is saved or waiting, never on one shared word", async () => {
    const a = await person();
    await saveMemory(
      ON,
      a.user,
      {
        title: "Prefers pnpm",
        summary: "Use pnpm for installs",
        body: "b",
      },
      null,
    );
    const again = { summary: "Use pnpm for installs", title: "Prefers pnpm" };
    const s = await staged(a.cookie, [
      item(0, again),
      item(1, { title: "Deploys", summary: "Use the installs page" }),
      item(1, { title: "deploys", summary: "Other words" }),
      // Another scope is another memory.
      item(2, { ...again, scope: "project", project: KEY }),
    ]);
    expect(s.staged.map((x) => x.title)).toEqual(["Deploys", "Prefers pnpm"]);
    expect(s.skipped).toMatchObject([
      {
        index: 0,
        reason: "duplicate_memory",
        match: { title: "Prefers pnpm" },
      },
      { index: 2, reason: "duplicate_proposal" },
    ]);
    // A repeat of the same request adds nothing.
    expect(
      (await staged(a.cookie, [item(1, { title: "Deploys" })])).staged,
    ).toEqual([]);
  });

  it("masks credentials the caller missed, and counts them", async () => {
    const a = await person();
    const key = ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
    await staged(a.cookie, [
      item(0, { body: `Deploy with ${key}`, redactionCount: 2 }),
    ]);
    const p = (await list(a.cookie))[0]?.proposals[0];
    expect(p).toMatchObject({
      body: "Deploy with [REDACTED:github_token]",
      redactionCount: 3,
    });
    const r = await edit(a.cookie, p?.id as string, { body: `Use ${key}` });
    expect(r.status).toBe(400);
    expect((await errOf(r)).details).toMatchObject({ reason: "secret" });
  });

  it("limits stage requests per minute", async () => {
    const a = await person();
    const codes: number[] = [];
    for (let i = 0; i < 22; i++)
      codes.push((await stage(a.cookie, [item(0)])).status);
    // 10 a minute. If the minute turns mid-loop, 20 pass and the rest are refused.
    expect(codes).toContain(429);
  });
});

describe("editing", () => {
  it("moves scope with its project and refuses half a move", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0)])).staged[0]?.id as string;
    expect((await edit(a.cookie, id, { scope: "project" })).status).toBe(400);
    expect(
      (await edit(a.cookie, id, { scope: "global", project: KEY })).status,
    ).toBe(400);
    expect(
      await (await edit(a.cookie, id, { project: KEY })).json(),
    ).toMatchObject({ scope: "project", project: KEY });
    expect(
      await (await edit(a.cookie, id, { scope: "global" })).json(),
    ).toMatchObject({ scope: "global", project: null });
  });

  it("refuses an edit once decided", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0)])).staged[0]?.id as string;
    await reviewed(a.cookie, { action: "dismiss", ids: [id] });
    expect((await edit(a.cookie, id, { title: "late" })).status).toBe(409);
  });
});

describe("review", () => {
  it("needs a confirmation per always-on item, before anything is saved", async () => {
    const a = await person();
    const s = await staged(a.cookie, [
      item(0),
      item(1, { cadence: "alwaysOn" }),
      item(2),
    ]);
    const [plain, rule, raised] = s.staged.map((x) => x.id) as string[];
    const r = await review(a.cookie, {
      action: "approve",
      items: [
        { id: plain },
        { id: rule },
        { id: raised, edits: { cadence: "alwaysOn" }, confirmAlwaysOn: false },
      ],
    });
    expect(r.status).toBe(400);
    expect((await errOf(r)).details).toEqual({
      reason: "confirm_always_on",
      ids: [rule, raised],
    });
    expect(await memories(a.userId)).toEqual([]);

    const out = await reviewed(a.cookie, {
      action: "approve",
      items: [{ id: plain }, { id: rule, confirmAlwaysOn: true }],
    });
    expect(out.results).toMatchObject([
      { id: plain, status: "approved", alwaysOn: false },
      { id: rule, status: "approved", alwaysOn: true },
    ]);
    // Really on, and with no Ask card left to answer.
    const loaded = await loadMemory(ON, a.user, {});
    expect(loaded.global.alwaysOn.map((x) => x.title)).toEqual(["birch1"]);
    const asks = await env.DB.prepare(
      "select status from ask_effects where actor_id = ?",
    )
      .bind(a.userId)
      .all();
    expect(asks.results).toEqual([{ status: "committed" }]);
  });

  it("saves once however often it is approved", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0)])).staged[0]?.id as string;
    const body = { action: "approve", items: [{ id }] };
    const race = await Promise.all(
      [1, 2, 3].map(() => reviewed(a.cookie, body)),
    );
    const later = await reviewed(a.cookie, body);
    const ids = [...race, later].map((o) => {
      const r = o.results[0];
      return r?.status === "approved" ? r.artifactId : r;
    });
    expect(new Set(ids).size).toBe(1);
    expect(await memories(a.userId)).toHaveLength(1);
  });

  it("applies inline edits, to a project too", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0)])).staged[0]?.id as string;
    await reviewed(a.cookie, {
      action: "approve",
      items: [{ id, edits: { title: "Alpha rule", project: KEY } }],
    });
    const loaded = await loadMemory(ON, a.user, { project: KEY as never });
    expect(loaded.project?.items.map((x) => x.title)).toEqual(["Alpha rule"]);
  });

  it("reports a memory saved since, and saves on confirmNew", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0)])).staged[0]?.id as string;
    await saveMemory(
      ON,
      a.user,
      { title: "amber0", summary: "saved elsewhere", body: "b" },
      null,
    );
    const first = await reviewed(a.cookie, {
      action: "approve",
      items: [{ id }],
    });
    expect(first).toMatchObject({
      pending: 1,
      results: [{ status: "failed", error: { code: "similar_exists" } }],
    });
    const second = await reviewed(a.cookie, {
      action: "approve",
      items: [{ id, confirmNew: true }],
    });
    expect(second.results[0]?.status).toBe("approved");
    expect(await memories(a.userId)).toHaveLength(2);
  });

  it("settles each id on its own, and reads the same on a retry", async () => {
    const a = await person();
    const s = await staged(a.cookie, [
      item(0),
      item(1),
      item(2),
      item(3, { cadence: "alwaysOn" }),
    ]);
    const [plain, similar, stale, rule] = s.staged.map((x) => x.id) as string[];
    const seen = (await list(a.cookie))[0]?.proposals.find(
      (p) => p.id === stale,
    );
    await saveMemory(
      ON,
      a.user,
      { title: "birch1", summary: "saved elsewhere", body: "b" },
      null,
    );
    // Another tab rewrites one after the owner read it.
    expect(
      (await edit(a.cookie, stale as string, { body: "new" })).status,
    ).toBe(200);
    const body = {
      action: "approve",
      items: [
        { id: plain },
        { id: similar, edits: { body: "edited" } },
        { id: stale, expectedUpdatedAt: seen?.updatedAt },
        { id: rule, confirmAlwaysOn: true },
      ],
    };
    const outcomes = (o: ReviewMemoryProposalsOutput) =>
      o.results.map((r) => [r.id, r.outcome]);
    const first = await reviewed(a.cookie, body);
    expect(outcomes(first)).toEqual([
      [plain, "saved"],
      [similar, "similar_exists"],
      [stale, "stale_edit"],
      [rule, "saved"],
    ]);
    // Nothing refused was saved or changed: the edit went with the save.
    const waiting = (await list(a.cookie)).flatMap((b) => b.proposals);
    expect(waiting.find((p) => p.id === similar)?.body).toBe(
      "Rule about birch",
    );
    expect(waiting.find((p) => p.id === stale)?.body).toBe("new");
    expect(outcomes(await reviewed(a.cookie, body))).toEqual(outcomes(first));
    // Shown the new text, the owner can approve it.
    const now = waiting.find((p) => p.id === stale)?.updatedAt;
    expect(
      outcomes(
        await reviewed(a.cookie, {
          action: "approve",
          items: [
            { id: stale, expectedUpdatedAt: now },
            { id: similar, confirmNew: true },
          ],
        }),
      ),
    ).toEqual([
      [stale, "saved"],
      [similar, "saved"],
    ]);
  });

  it("says when a memory was saved but could not be made always-on", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0, { cadence: "alwaysOn" })]))
      .staged[0]?.id as string;
    // The save commits; recording the always-on decision then fails.
    const DB = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare")
          return (sql: string) => {
            if (/insert into ask_effects/i.test(sql)) throw new Error("down");
            return target.prepare(sql);
          };
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const body = {
      action: "approve",
      items: [{ id, confirmAlwaysOn: true }],
    } as const;
    const out = await reviewMemoryProposals(
      { ...ON, DB } as Env,
      a.user,
      body as never,
    );
    expect(out.results).toMatchObject([
      {
        id,
        outcome: "saved_without_always_on",
        status: "approved",
        alwaysOn: false,
        alwaysOnError: { code: "internal" },
      },
    ]);
    expect(await memories(a.userId)).toHaveLength(1);
    expect((await reviewed(a.cookie, body)).results).toMatchObject([
      { outcome: "saved_without_always_on", alwaysOn: false },
    ]);
  });

  it("dismisses some or all, keeps no text, and opens a new batch after", async () => {
    const a = await person();
    const s = await staged(a.cookie, [item(0), item(1), item(2)]);
    const [x, y, z] = s.staged.map((i) => i.id) as string[];
    await reviewed(a.cookie, { action: "approve", items: [{ id: x }] });
    expect(
      (await reviewed(a.cookie, { action: "dismiss", ids: [y] })).pending,
    ).toBe(1);
    const all = await reviewed(a.cookie, {
      action: "dismiss_all",
      batchId: s.batchId,
    });
    expect(all).toEqual({
      results: [{ id: z, outcome: "dismissed", status: "dismissed" }],
      pending: 0,
    });
    // Repeats are safe, and a dismissal never undoes an approval.
    expect(
      (await reviewed(a.cookie, { action: "dismiss", ids: [x, y] })).results,
    ).toMatchObject([{ status: "approved" }, { status: "dismissed" }]);
    expect(
      (await reviewed(a.cookie, { action: "approve", items: [{ id: y }] }))
        .results,
    ).toMatchObject([{ outcome: "stale_edit", error: { code: "conflict" } }]);
    const rows = await env.DB.prepare(
      "select distinct summary, body, provenance_json as p from memory_proposals where owner_id = ?",
    )
      .bind(a.userId)
      .all();
    expect(rows.results).toEqual([{ summary: "", body: "", p: "{}" }]);
    expect(await memories(a.userId)).toHaveLength(1);
    expect((await staged(a.cookie, [item(5)])).batchId).not.toBe(s.batchId);
  });

  it("saves nothing for a member restricted before the write", async () => {
    const a = await person();
    const id = (await staged(a.cookie, [item(0)])).staged[0]?.id as string;
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(a.userId)
      .run();
    // The request was admitted while they were a full member.
    const out = await reviewMemoryProposals(ON, a.user, {
      action: "approve",
      items: [{ id }],
    });
    expect(out.results[0]?.status).toBe("failed");
    expect(await memories(a.userId)).toEqual([]);
    expect(out.pending).toBe(1);
  });
});
