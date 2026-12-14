// #4549: Inbox > Decisions reads (default list, preset pill counts,
// is:changed, group=page, text search and facets) make ZERO Durable Object
// reads for a member: the ask's live state (withdrawn/replaced, was, final
// answer) is materialized on each `user_words` decision row. Rows from before
// that projection are read from their DO, strictly bounded, until the
// backfill marker re-projects them.
import { env } from "cloudflare:workers";
import {
  InboxFacetsResponseSchema,
  type InboxSearchResponse,
  InboxSearchResponseSchema,
  type Member,
  newId,
  R,
  viewerPath,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { scanFirstComments } from "../src/services/first-comment-scan.js";
import { LEGACY_DECISION_HYDRATE_MAX } from "../src/services/inbox-search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { addThread } from "./legacy-signoff.js";

const app = createApp();
const E = env as unknown as Env;
const E_ON = {
  ...E,
  FLAG_OVERRIDES: "inbox.search_v2=true,folders.enabled=true",
} as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

const OPTS = [
  { id: "yes", label: "Yes, ship it" },
  { id: "no", label: "Hold back" },
];
const SIGNOFF = [
  { id: "ready", label: "Ready" },
  { id: "not_yet", label: "Not yet" },
];

async function mkPage(owner: U, title: string): Promise<string> {
  const a = await publish(
    E_ON,
    owner.member,
    {
      title,
      format: "html",
      content: "<p>hello</p>",
      comments: true,
      visibility: "private",
    } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

/** An env whose artifact DO stubs count every method call. */
function countingEnv() {
  const counter = { calls: 0 };
  const raw = E_ON.ARTIFACT_RUNTIME;
  const e = {
    ...E_ON,
    ARTIFACT_RUNTIME: {
      idFromName: (name: string) => raw.idFromName(name),
      get(id: DurableObjectId) {
        const stub = raw.get(id);
        return new Proxy(stub, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (typeof val !== "function" || typeof prop !== "string")
              return val;
            return (...args: unknown[]) => {
              counter.calls += 1;
              return (
                target as unknown as Record<
                  string,
                  (...a: unknown[]) => unknown
                >
              )[prop]?.(...args);
            };
          },
        });
      },
    },
  } as unknown as Env;
  return { env: e, counter };
}

async function search(cookie: string, params: Record<string, string>, e: Env) {
  const qs = new URLSearchParams(params).toString();
  const r = await api(app, `${R.inboxSearch}?${qs}`, cookie, {}, e);
  expect(r.status).toBe(200);
  return InboxSearchResponseSchema.parse(await r.json());
}
async function facets(cookie: string, params: Record<string, string>, e: Env) {
  const qs = new URLSearchParams(params).toString();
  const r = await api(app, `${R.inboxFacets}?${qs}`, cookie, {}, e);
  expect(r.status).toBe(200);
  return InboxFacetsResponseSchema.parse(await r.json());
}

const decided = (items: InboxSearchResponse["items"]) =>
  items.filter((i) => i.decision?.status === "decided");

describe("Inbox > Decisions reads make no DO calls (#4549)", () => {
  let alice: U;
  let bob: U;
  let page: string;
  let page2: string;
  let changedCommentId: string;
  let changedThreadId: string;

  beforeAll(async () => {
    alice = await mk("alice-4549");
    bob = await mk("bob-4549");
    page = await mkPage(alice, "Launch plan 4549");
    page2 = await mkPage(alice, "Pricing 4549");
    for (const p of [page, page2])
      await putShare(E_ON, alice.member, p, {
        email: bob.email,
        role: "editor",
      });
    const aliceWho = { kind: "user" as const, id: alice.userId, typed: true };
    const aliceView = {
      userId: alice.userId,
      short: null,
      owner: true,
      moderator: true,
    };
    const askBob = async (p: string, question: string) => {
      const t = await addThread(
        E_ON,
        { id: p, format: "html", currentVersion: 1 } as never,
        aliceWho,
        aliceView,
        {
          anchor: { kind: "note" },
          body: question,
          ask: {
            question,
            options: OPTS,
            to: [{ key: bob.userId }],
            decider: { key: bob.userId },
          },
        },
        { moderator: true },
      );
      return { threadId: t.id, commentId: t.comments[0]?.id ?? "" };
    };
    const pick = async (
      p: string,
      a: { threadId: string; commentId: string },
      optionId: string,
    ) => {
      const r = await api(
        app,
        R.commentAnswer(p, a.threadId, a.commentId),
        bob.cookie,
        { method: "POST", body: { optionId } },
        E_ON,
      );
      expect(r.status).toBe(200);
    };

    // A plain decision, and one bob changed (yes -> no).
    await pick(page, await askBob(page, "Ship the beta on Monday?"), "yes");
    const changed = await askBob(page2, "Raise the Pro price?");
    await pick(page2, changed, "yes");
    await pick(page2, changed, "no");
    changedCommentId = changed.commentId;
    changedThreadId = changed.threadId;

    // A sign-off bob voted on that alice then withdrew: not a decision.
    const signoff = async (question: string) => {
      const t = await addThread(
        E_ON,
        { id: page, format: "html", currentVersion: 1 } as never,
        aliceWho,
        aliceView,
        {
          anchor: { kind: "note" },
          body: question,
          ask: {
            shape: "signoff",
            question,
            options: SIGNOFF,
            to: [{ key: alice.userId }, { key: bob.userId }],
          },
        },
        { moderator: true },
      );
      const a = { threadId: t.id, commentId: t.comments[0]?.id ?? "" };
      await pick(page, a, "ready");
      return a;
    };
    const withdrawn = await signoff("Sign off on the withdrawn copy?");
    const w = await api(
      app,
      R.commentWithdraw(page, withdrawn.threadId, withdrawn.commentId),
      alice.cookie,
      { method: "POST", body: {} },
      E_ON,
    );
    expect(w.status).toBe(200);
  });

  it("projects the ask state onto every decision row", async () => {
    const { results } = await E.DB.prepare(
      "select kind, question, ask_state, ask_was from user_words where user_id = ?1 and kind in ('decision','own_words_answer','signoff_vote') order by at",
    )
      .bind(bob.userId)
      .all<{
        kind: string;
        question: string;
        ask_state: string | null;
        ask_was: string | null;
      }>();
    expect(results.length).toBeGreaterThanOrEqual(3);
    for (const r of results) expect(r.ask_state).not.toBeNull();
    const byQ = new Map(results.map((r) => [r.question, r]));
    expect(byQ.get("Sign off on the withdrawn copy?")?.ask_state).toBe(
      "withdrawn",
    );
    expect(
      JSON.parse(byQ.get("Raise the Pro price?")?.ask_was ?? "null"),
    ).toMatchObject({ optionId: "yes", label: "Yes, ship it" });
  });

  it("list, preset counts, is:changed, group=page, text search and facets: zero DO reads", async () => {
    const { env: e, counter } = countingEnv();

    const all = await search(bob.cookie, { scope: "decisions" }, e);
    const dec = decided(all.items);
    expect(dec.map((i) => i.decision?.question).sort()).toEqual([
      "Raise the Pro price?",
      "Ship the beta on Monday?",
    ]);
    const ch = dec.find((i) => i.decision?.commentId === changedCommentId);
    expect(ch?.decision).toMatchObject({
      answer: "Hold back",
      changed: true,
      was: { optionId: "yes", label: "Yes, ship it" },
    });

    // The four preset pills (limit=1 each).
    for (const q of ["", "is:open", "is:decided", "is:changed"])
      await search(bob.cookie, { scope: "decisions", q, limit: "1" }, e);
    const changedOnly = await search(
      bob.cookie,
      { scope: "decisions", q: "is:changed" },
      e,
    );
    expect(changedOnly.total).toBe(1);

    const grouped = await search(
      bob.cookie,
      { scope: "decisions", group: "page" },
      e,
    );
    expect(decided(grouped.items)).toHaveLength(2);

    const text = await search(bob.cookie, { scope: "decisions", q: "beta" }, e);
    expect(decided(text.items).map((i) => i.decision?.question)).toEqual([
      "Ship the beta on Monday?",
    ]);

    const pages = await facets(
      bob.cookie,
      { kind: "page", scope: "decisions" },
      e,
    );
    expect(pages.facets.length).toBeGreaterThanOrEqual(2);
    await facets(bob.cookie, { kind: "from", scope: "decisions" }, e);
    await search(bob.cookie, { scope: "all" }, e);

    expect(counter.calls).toBe(0);
  });

  it("rows from before the projection: DO reads stay bounded, and the backfill marker restores zero", async () => {
    await E.DB.prepare(
      "update user_words set ask_state = null, ask_was = null, ask_final = null where user_id = ?1",
    )
      .bind(bob.userId)
      .run();
    const { env: e, counter } = countingEnv();
    const before = await search(
      bob.cookie,
      { scope: "decisions", q: "is:changed" },
      e,
    );
    // Hydration still finds the change, from at most the bounded legacy reads.
    expect(before.total).toBe(1);
    expect(counter.calls).toBeGreaterThan(0);
    expect(counter.calls).toBeLessThanOrEqual(LEGACY_DECISION_HYDRATE_MAX * 2);

    // The migration's marker hands over to the user_words backfill, whose
    // passes re-project every page.
    await E.DB.prepare(
      "insert or replace into settings (key, value) values ('user_words_ask_state_backfill', '')",
    ).run();
    await E.DB.prepare(
      "delete from settings where key = 'user_words_backfill'",
    ).run();
    await scanFirstComments(E_ON);
    expect(
      await E.DB.prepare(
        "select key from settings where key = 'user_words_ask_state_backfill'",
      ).first(),
    ).toBeNull();
    for (let i = 0; i < 50; i++) {
      const left = await E.DB.prepare(
        "select 1 from settings where key = 'user_words_backfill'",
      ).first();
      if (!left) break;
      await scanFirstComments(E_ON);
    }
    const { results } = await E.DB.prepare(
      "select ask_state from user_words where user_id = ?1 and kind in ('decision','signoff_vote')",
    )
      .bind(bob.userId)
      .all<{ ask_state: string | null }>();
    for (const r of results) expect(r.ask_state).not.toBeNull();

    counter.calls = 0;
    const after = await search(
      bob.cookie,
      { scope: "decisions", q: "is:changed" },
      e,
    );
    expect(after.total).toBe(1);
    expect(counter.calls).toBe(0);
  });

  it("finds older decisions past 100 newer live answers until access is revoked (#4720)", async () => {
    await E.DB.prepare(
      "update versions set agent_identity = ? where artifact_id = ?",
    )
      .bind(JSON.stringify({ namespace: "acme/billing_service" }), page2)
      .run();
    // Equal timestamps force the history cursor to break ties within one page.
    await E.DB.prepare(
      `insert into user_words (artifact_id, thread_id, comment_id, kind,
        user_id, at, question, text, guest_text, eligible, keywords, guest_keywords, ask_state)
       select ?1, 'thread-' || value, 'answer-' || value, 'decision',
        ?2, ?3, 'Launch date?', 'Monday', 'Monday', 0, '[]', '[]', 'live'
       from json_each(?4)`,
    )
      .bind(
        page,
        bob.userId,
        new Date(Date.now() + 1000).toISOString(),
        JSON.stringify(Array.from({ length: 205 }, (_, i) => i)),
      )
      .run();

    const { env: e, counter } = countingEnv();
    const changed = () =>
      search(bob.cookie, { scope: "all", q: "is:changed price" }, e);
    const suggest = () =>
      facets(bob.cookie, { scope: "decisions", kind: "page", q: "Pricing" }, e);
    const result = await changed();
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      artifact: { id: page2 },
      href: `${viewerPath(page2)}?thread=${changedThreadId}`,
      decision: {
        commentId: changedCommentId,
        answer: "Hold back",
        was: { optionId: "yes", label: "Yes, ship it" },
      },
    });
    for (const [scope, q] of [
      ["decisions", "price"],
      ["all", "is:decided price"],
      ["needs_you", "is:decided price"],
      ["decisions", "project:billing-service folder:none from:me"],
      ["all", `is:decided page:${page2}`],
    ] as const) {
      expect(
        (await search(bob.cookie, { scope, q }, e)).items[0]?.decision
          ?.commentId,
      ).toBe(changedCommentId);
    }
    expect((await suggest()).facets).toMatchObject([{ id: page2 }]);
    await deleteShare(E_ON, alice.member, page2, bob.email);
    expect((await changed()).total).toBe(0);
    expect((await suggest()).facets).toEqual([]);
    expect(counter.calls).toBe(0);
  });
});
