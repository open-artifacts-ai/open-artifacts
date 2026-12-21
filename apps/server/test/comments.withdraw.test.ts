import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type Member,
  newId,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { acquireAnswerLock } from "../src/runtime/comments-store.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import {
  addReply,
  addThread,
  answerAsk,
  type CommentViewer,
  type CommentWho,
  editComment,
  withdrawAsk,
} from "../src/services/comments.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login, requestCallerFor } from "./helpers.js";

// #2511: withdraw, replace (on this page and across pages) and edit.

const E = env as unknown as Env;
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(
  prefix: string,
  role: "member" | "guest" = "member",
): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const member = (await getUser(E, l.userId)) as Member;
  return { ...l, member, email };
}
let owner: U;
let viewer: U;
let other: U;
let guest: U;
beforeAll(async () => {
  owner = await mk("wd-owner");
  viewer = await mk("wd-viewer");
  other = await mk("wd-other");
  guest = await mk("wd-guest", "guest");
});

const agent = (name: string) => ({
  name,
  version: null,
  via: { kind: "token" as const, id: `tok-${name}` },
  identity: {
    identityId: `id-${name}-${tag}`,
    namespace: "ns",
    name,
    kind: "claude-code",
  },
});
const person = (u: U): CommentWho => ({
  kind: "user",
  id: u.userId,
  typed: true,
});
const asAgent = (u: U, name: string): CommentWho => ({
  kind: "user",
  id: u.userId,
  agent: agent(name),
});
const view = (w: CommentWho, u: U): CommentViewer => ({
  userId: u.userId,
  short: null,
  moderator: true,
  agent: w.kind === "user" && w.typed !== true ? (w.agent ?? null) : undefined,
  caller: requestCallerFor(callerOf(u.member)),
});
const OPTS = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
];
const art = (id: string) =>
  ({ id, format: "html", currentVersion: 1 }) as never;

async function page(title = "doc", shareOther = true) {
  const a = await publish(
    E,
    owner.member,
    {
      title,
      format: "html",
      content: "<p>x</p>",
      comments: "everyone",
    } as never,
    null,
    undefined,
    "create",
  );
  for (const u of shareOther ? [viewer, other] : [viewer])
    await putShare(E, owner.member, a.id, {
      email: u.email,
      role: "commenter",
    });
  return a.id;
}
const ask = async (id: string, who: CommentWho, extra: object = {}) => {
  const t = (await addThread(
    E,
    art(id),
    who,
    view(who, owner),
    {
      anchor: { kind: "note" },
      body: "Which?",
      ask: {
        question: "Which one?",
        options: OPTS,
        to: [{ key: viewer.userId }],
        ...extra,
      },
    },
    { moderator: true },
  )) as Thread;
  return { t, c: t.comments[0]?.id as string };
};
const rows = async (id: string, c: string) =>
  (
    await E.DB.prepare(
      "select count(*) as n from artifact_asks where artifact_id = ? and comment_id = ?",
    )
      .bind(id, c)
      .first<{ n: number }>()
  )?.n;
const pick = (id: string, t: string, c: string, opt = "a") =>
  answerAsk(
    E,
    id,
    t,
    c,
    person(viewer),
    { userId: viewer.userId, short: null },
    opt,
    undefined,
    { interactive: false },
    { canDecide: false, guest: false },
  );

describe("Assistant withdrawal precondition (#5429)", () => {
  async function fixture(own = true) {
    const id = await page();
    const bot: CommentWho = {
      kind: "user",
      id: owner.userId,
      agent: hostedAiAgentAttr(),
    };
    const { t, c } = await ask(id, bot, own ? { to: [{ key: "me" }] } : {});
    const rpc = runtimeStub(E, id);
    const original = (await rpc.commentsGet(t.id)).comments[0];
    if (!original?.ask) throw new Error("Missing Ask");
    const a = {
      threadId: t.id,
      commentId: c,
      by: original.author,
      rate: owner.userId,
    };
    const expected = {
      createdAt: original.createdAt,
      question: original.ask.question,
      reviewedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    const withdraw = async (input: typeof a, review: typeof expected) =>
      await rpc.commentsWithdrawAssistant(input, review);
    return { id, rpc, a, expected, withdraw };
  }
  it("compares the owner, timestamp and complete question in the write then refuses replay", async () => {
    const { withdraw, a, expected } = await fixture();
    await expect(
      withdraw(a, { ...expected, question: "Changed" }),
    ).rejects.toThrow("The Ask changed");
    await expect(
      withdraw(a, { ...expected, createdAt: "changed" }),
    ).rejects.toThrow("The Ask changed");
    await expect(
      withdraw({ ...a, by: { ...a.by, ref: other.userId } }, expected),
    ).rejects.toThrow("The Ask changed");
    await expect(
      withdraw({ ...a, by: { kind: "user", ref: owner.userId } }, expected),
    ).rejects.toThrow("Invalid withdrawal");
    const out = await withdraw(a, expected);
    expect(out.changed).toBe(true);
    expect(out.comment.ask?.withdrawn?.at).toBeTruthy();
    expect(out.comment.ask?.answer).toBeUndefined();
    await expect(withdraw(a, expected)).rejects.toThrow("The Ask changed");
  });
  it("checks the live review window and answer lock without spending quota on refusal", async () => {
    const { rpc, a, expected, withdraw } = await fixture();
    const clock = expected.reviewedAt + 100;
    const inspect = (start = false) =>
      runInDurableObject(
        rpc as unknown as DurableObjectStub<ArtifactRuntime>,
        (instance, state) => {
          const self = instance as unknown as {
            now: () => number;
            commentRate: Map<string, number>;
          };
          if (start) self.now = () => clock;
          return {
            rate: [...self.commentRate],
            retry: state.storage.kv.get("wordsRetry"),
          };
        },
      );
    const before = await inspect(true);
    for (const invalid of [
      { reviewedAt: Date.parse(expected.createdAt) },
      { reviewedAt: clock + 1 },
      { reviewedAt: clock - 0.5 },
      { expiresAt: clock },
      { expiresAt: Infinity },
    ]) {
      await expect(withdraw(a, { ...expected, ...invalid })).rejects.toThrow(
        "The Ask changed",
      );
    }
    await expect(
      withdraw({ ...a, by: { ...a.by, origin: "copy" } }, expected),
    ).rejects.toThrow("Invalid withdrawal");
    await runInDurableObject(
      rpc as unknown as DurableObjectStub<ArtifactRuntime>,
      (_, state) => {
        expect(
          acquireAnswerLock(
            state.storage.sql,
            a.threadId,
            a.commentId,
            "a",
            clock,
          ),
        ).toBeTruthy();
      },
    );
    await expect(withdraw(a, expected)).rejects.toThrow(
      "currently being confirmed",
    );
    expect(await inspect()).toEqual(before);
    expect(
      (await rpc.commentsGet(a.threadId)).comments[0]?.ask?.withdrawn,
    ).toBeUndefined();
  });
  it("keeps a pick made after review and refuses asks addressed to others", async () => {
    const otherAsk = await fixture(false);
    await expect(
      otherAsk.withdraw(otherAsk.a, otherAsk.expected),
    ).rejects.toThrow("The Ask changed");
    const { id, rpc, a, expected, withdraw } = await fixture();
    await answerAsk(
      E,
      id,
      a.threadId,
      a.commentId,
      person(owner),
      { userId: owner.userId, short: null, moderator: true },
      "a",
      undefined,
      { interactive: false },
      { canDecide: true, guest: false },
    );
    await expect(withdraw(a, expected)).rejects.toThrow("The Ask changed");
    const saved = (await rpc.commentsGet(a.threadId)).comments[0]?.ask;
    expect(saved?.answer?.optionId).toBe("a");
    expect(saved?.withdrawn).toBeUndefined();
  });
});
describe("withdraw", () => {
  it("the asking agent withdraws: the card stays, takes no picks, leaves the index", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const { t, c } = await ask(id, bot);
    expect(await rows(id, c)).toBeGreaterThan(0);
    const out = await withdrawAsk(E, id, t.id, c, bot, view(bot, owner));
    expect(out.ask?.withdrawn?.at).toEqual(expect.any(String));
    expect(out.ask?.options).toHaveLength(2);
    expect(out.ask?.answer).toBeUndefined();
    expect(await rows(id, c)).toBe(0);
    await expect(pick(id, t.id, c)).rejects.toMatchObject({
      code: "withdrawn",
    });
    // Repeating is safe, and the card is still in the thread.
    const again = await withdrawAsk(E, id, t.id, c, bot, view(bot, owner));
    expect(again.ask?.withdrawn?.at).toBe(out.ask?.withdrawn?.at);
  });

  it("the person it acts for withdraws too, over REST, once", async () => {
    const id = await page();
    const { t, c } = await ask(id, asAgent(owner, "Bot"));
    const res = await api(app, R.commentWithdraw(id, t.id, c), owner.cookie, {
      method: "POST",
      body: {},
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ask: { withdrawn?: unknown } };
    expect(body.ask.withdrawn).toBeTruthy();
    expect(await rows(id, c)).toBe(0);
  });

  it("allows only the asker to withdraw a resolved, unanswered ask and keeps it out on reopen (#4936)", async () => {
    const id = await page();
    const { t, c } = await ask(id, asAgent(owner, "Bot"));
    const status = (status: Thread["status"]) =>
      api(app, R.commentThread(id, t.id), owner.cookie, {
        method: "PATCH",
        body: { status },
      });
    const withdraw = (u: U) =>
      api(app, R.commentWithdraw(id, t.id, c), u.cookie, {
        method: "POST",
        body: {},
      });
    expect((await status("resolved")).status).toBe(200);
    expect((await withdraw(viewer)).status).toBe(403);
    const res = await withdraw(owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ask: { closed: true, picks: [], withdrawn: { at: expect.any(String) } },
    });
    expect(await rows(id, c)).toBe(0);
    expect((await status("open")).status).toBe(200);
    // A full read reconciles the Inbox index from the stored threads.
    expect((await api(app, R.comments(id), owner.cookie)).status).toBe(200);
    expect(await rows(id, c)).toBe(0);
    await expect(pick(id, t.id, c)).rejects.toMatchObject({
      code: "withdrawn",
    });
  });

  it("refuses another agent of the same person, another person, a guest and an unknown card", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const { t, c } = await ask(id, bot);
    const rival = asAgent(owner, "Rival");
    await expect(
      withdrawAsk(E, id, t.id, c, rival, view(rival, owner)),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      withdrawAsk(E, id, t.id, c, person(other), view(person(other), other)),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      withdrawAsk(E, id, t.id, c, person(guest), view(person(guest), guest)),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      withdrawAsk(E, id, t.id, newId(), bot, view(bot, owner)),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await rows(id, c)).toBeGreaterThan(0);
  });

  it("an answered ask can't be withdrawn or replaced (409)", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const { t, c } = await ask(id, bot);
    // The decider (the asker's own user) answers.
    await answerAsk(
      E,
      id,
      t.id,
      c,
      person(owner),
      { userId: owner.userId, short: null, moderator: true },
      "a",
      undefined,
      { interactive: false },
      { canDecide: true, guest: false },
    );
    await expect(
      withdrawAsk(E, id, t.id, c, bot, view(bot, owner)),
    ).rejects.toMatchObject({ code: "already_answered" });
    await expect(ask(id, bot, { replaces: c })).rejects.toMatchObject({
      code: "already_answered",
    });
    const resolved = await api(app, R.commentThread(id, t.id), owner.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(resolved.status).toBe(200);
    const res = await api(app, R.commentWithdraw(id, t.id, c), owner.cookie, {
      method: "POST",
      body: {},
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { code: "already_answered" },
    });
  });

  it("a withdrawn ask can't be replaced, and the thread keeps working", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const { t, c } = await ask(id, bot);
    await withdrawAsk(E, id, t.id, c, bot, view(bot, owner));
    await expect(ask(id, bot, { replaces: c })).rejects.toMatchObject({
      code: "withdrawn",
    });
    const r = await addReply(
      E,
      id,
      t.id,
      person(owner),
      view(person(owner), owner),
      "ok",
      {},
      { moderator: true },
    );
    expect(r.body).toBe("ok");
  });
});

describe("audit", () => {
  it("a withdraw and a cross-page replace each write one event, ids only", async () => {
    const a = await page();
    const b = await page();
    const bot = asAgent(owner, "Bot");
    const one = await ask(a, bot);
    await withdrawAsk(E, a, one.t.id, one.c, bot, view(bot, owner));
    const two = await ask(a, bot);
    const fresh = await ask(b, bot, {
      replaces: { artifactId: a, threadId: two.t.id, commentId: two.c },
    });
    const ev = async (action: string, id: string) =>
      (
        await E.DB.prepare(
          "select actor_id as actor, detail from audit_events where action = ? and target_id = ?",
        )
          .bind(action, id)
          .all<{ actor: string; detail: string }>()
      ).results;
    const w = await ev("ask.withdraw", one.c);
    expect(w).toHaveLength(1);
    expect(w[0]?.actor).toBe(owner.userId);
    expect(JSON.parse(w[0]?.detail ?? "{}")).toEqual({
      artifactId: a,
      threadId: one.t.id,
      commentId: one.c,
    });
    const r = await ev("ask.replace", two.c);
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0]?.detail ?? "{}").replacedBy).toEqual({
      artifactId: b,
      threadId: fresh.t.id,
      commentId: fresh.c,
    });
    // A repeat writes nothing more.
    await withdrawAsk(E, a, one.t.id, one.c, bot, view(bot, owner));
    expect(await ev("ask.withdraw", one.c)).toHaveLength(1);
  });
});

describe("replace", () => {
  it.each(["same", "other"])(
    "allows replacement on the %s page after Unsend, preserving weigh-ins (#4936)",
    async (where) => {
      const id = await page();
      const bot = asAgent(owner, "Bot");
      const { t, c } = await ask(id, bot);
      await pick(id, t.id, c);
      const path = R.commentAnswer(id, t.id, c);
      const answer = await api(app, path, owner.cookie, {
        method: "POST",
        body: { optionId: "b" },
      });
      expect(answer.status).toBe(200);
      const unsent = await api(
        app,
        path,
        owner.cookie,
        { method: "DELETE" },
        {
          ...E,
          FLAG_OVERRIDES: "asks.undo_send=true",
        },
      );
      expect(unsent.status).toBe(200);
      const same = where === "same";
      const fresh = await ask(same ? id : await page(), bot, {
        replaces: same ? c : { artifactId: id, threadId: t.id, commentId: c },
      });
      expect(fresh.t.comments[0]?.notice).toBeUndefined();
      const old = await runtimeStub(E, id).commentsGet(t.id);
      const prior = old.comments[0]?.ask;
      expect(prior?.replacedBy ?? prior?.withdrawn?.replacedBy?.commentId).toBe(
        fresh.c,
      );
      expect(prior?.history).toMatchObject([
        { optionId: "a" },
        { decision: true, optionId: "b" },
        { retracted: true },
      ]);
    },
  );

  it("on this page the old card leaves the index and refuses picks", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const first = await ask(id, bot);
    const second = await ask(id, bot, { replaces: first.c });
    expect(await rows(id, first.c)).toBe(0);
    expect(await rows(id, second.c)).toBeGreaterThan(0);
    await expect(pick(id, first.t.id, first.c)).rejects.toMatchObject({
      code: "replaced",
    });
  });

  it("same-page replace accepts a token without agent identity for its own ask, while blocking other users and agents", async () => {
    const id = await page();
    const unattributed = (u: U): CommentWho => ({ kind: "user", id: u.userId });
    const ownerTok = unattributed(owner);
    const otherTok = unattributed(other);
    const bot = asAgent(owner, "Bot");

    const first = await ask(id, ownerTok);

    // Different user without agent attribution is blocked.
    await expect(
      ask(id, otherTok, { replaces: first.c }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    // An attributed agent of the same user is blocked from replacing an unattributed ask.
    await expect(ask(id, bot, { replaces: first.c })).rejects.toMatchObject({
      code: "bad_request",
    });
    // An unattributed token is blocked from replacing an attributed agent's ask.
    const botAsk = await ask(id, bot);
    await expect(
      ask(id, ownerTok, { replaces: botAsk.c }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Same user without agent attribution can replace their own open ask on the same page.
    const second = await ask(id, ownerTok, { replaces: first.c });
    expect(await rows(id, first.c)).toBe(0);
    expect(await rows(id, second.c)).toBeGreaterThan(0);
    await expect(pick(id, first.t.id, first.c)).rejects.toMatchObject({
      code: "replaced",
    });
  });

  it("across pages: the new card is posted and the old one is withdrawn with a link", async () => {
    const a = await page("Old page");
    const b = await page("New page");
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    const fresh = await ask(b, bot, {
      replaces: { artifactId: a, threadId: old.t.id, commentId: old.c },
    });
    expect(fresh.t.comments[0]?.notice).toBeUndefined();
    expect(await rows(a, old.c)).toBe(0);
    expect(await rows(b, fresh.c)).toBeGreaterThan(0);
    await expect(pick(a, old.t.id, old.c)).rejects.toMatchObject({
      code: "withdrawn",
    });
    // The old card reads where it went, with the title for someone who can open that page.
    const list = await api(app, R.comments(a), owner.cookie);
    const th = ((await list.json()) as { threads: Thread[] }).threads.find(
      (x) => x.id === old.t.id,
    );
    expect(th?.comments[0]?.ask?.withdrawn?.replacedBy).toMatchObject({
      artifactId: b,
      threadId: fresh.t.id,
      commentId: fresh.c,
      title: "New page",
    });
  });

  it("across pages needs the same asker, an editable page, and no decision", async () => {
    const a = await page();
    const b = await page();
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    const ref = { artifactId: a, threadId: old.t.id, commentId: old.c };
    // Another agent of the same person did not ask it.
    await expect(
      ask(b, asAgent(owner, "Rival"), { replaces: ref }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    // A card that does not exist.
    await expect(
      ask(b, bot, { replaces: { ...ref, commentId: newId() } }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await rows(a, old.c)).toBeGreaterThan(0);
  });

  it("a partial failure is reported, and withdraw_ask with replacedBy finishes it", async () => {
    const a = await page("Old");
    const b = await page("New");
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    // The old page's DO refuses the withdraw: its minute budget is spent.
    // The counter lives in memory and is cleared on a new minute, so the
    // instance's clock is pinned too: the injection cannot age out of its
    // window between this call and the one that reads it (no sleep, and no
    // dependence on where the wall clock is).
    const MINUTE = 60_000;
    const spent = Date.now();
    const setBudget = (full: boolean) =>
      runInDurableObject(
        runtimeStub(E, a) as unknown as DurableObjectStub<ArtifactRuntime>,
        (i) => {
          const self = i as unknown as {
            now: () => number;
            commentRate: Map<string, number>;
            commentMinute: number;
          };
          if (!full) {
            self.now = () => Date.now();
            self.commentRate.clear();
            return;
          }
          self.now = () => spent;
          self.commentMinute = Math.floor(spent / MINUTE);
          self.commentRate.set(`u:${owner.userId}`, 999);
        },
      );
    await setBudget(true);
    const fresh = await ask(b, bot, {
      replaces: { artifactId: a, threadId: old.t.id, commentId: old.c },
    });
    expect(fresh.t.comments[0]?.notice).toMatch(
      /could not be withdrawn.*withdraw_ask/,
    );
    expect(await rows(b, fresh.c)).toBeGreaterThan(0);
    expect(await rows(a, old.c)).toBeGreaterThan(0);
    // The budget returns; the retry completes it.
    await setBudget(false);
    const done = await withdrawAsk(
      E,
      a,
      old.t.id,
      old.c,
      bot,
      view(bot, owner),
      {
        artifactId: b,
        threadId: fresh.t.id,
        commentId: fresh.c,
      },
    );
    expect(done.ask?.withdrawn?.replacedBy?.artifactId).toBe(b);
    expect(await rows(a, old.c)).toBe(0);
    // And a repeat is a no-op; another replacement is refused.
    const second = await ask(b, bot);
    await expect(
      withdrawAsk(E, a, old.t.id, old.c, bot, view(bot, owner), {
        artifactId: b,
        threadId: second.t.id,
        commentId: second.c,
      }),
    ).rejects.toMatchObject({ code: "already_replaced" });
  });
});

describe("edit_comment", () => {
  const post = async (id: string, who: CommentWho) =>
    (await addThread(
      E,
      art(id),
      who,
      view(who, owner),
      { anchor: { kind: "note" }, body: "first" },
      { moderator: true },
    )) as Thread;

  it("an agent edits only its own comment; the person may; an ask's question stays", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const t = await post(id, bot);
    const cid = t.comments[0]?.id as string;
    const out = await editComment(
      E,
      id,
      t.id,
      cid,
      bot,
      view(bot, owner),
      "second",
      true,
    );
    expect(out.body).toBe("second");
    expect(out.editedAt).not.toBeNull();
    const rival = asAgent(owner, "Rival");
    await expect(
      editComment(E, id, t.id, cid, rival, view(rival, owner), "x", true),
    ).rejects.toMatchObject({ code: "forbidden" });
    // A person's own comment is not an agent's to edit.
    const mine = await post(id, person(owner));
    await expect(
      editComment(
        E,
        id,
        mine.id,
        mine.comments[0]?.id as string,
        bot,
        view(bot, owner),
        "x",
        true,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Another person never.
    await expect(
      editComment(
        E,
        id,
        t.id,
        cid,
        person(other),
        view(person(other), other),
        "x",
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    // The question and options of an ask are not touched by an edit.
    const a = await ask(id, bot);
    const edited = await editComment(
      E,
      id,
      a.t.id,
      a.c,
      bot,
      view(bot, owner),
      "new body",
      true,
    );
    expect(edited.ask?.question).toBe("Which one?");
    expect(edited.ask?.options.map((o) => o.id)).toEqual(["a", "b"]);
  });
});

describe("Axe's checks (#2623)", () => {
  const post = async (id: string, who: CommentWho, extra: object = {}) =>
    (await addThread(
      E,
      art(id),
      who,
      view(who, owner),
      { anchor: { kind: "note" }, body: "first", ...extra },
      { moderator: true },
    )) as Thread;

  it("an ask's comment can't be edited once anyone picked, or from the start when it names an action or needs a passkey (REST and MCP)", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const plain = await ask(id, bot);
    // Before any pick: editable, by the agent over MCP's path and by REST.
    const ok = await editComment(
      E,
      id,
      plain.t.id,
      plain.c,
      bot,
      view(bot, owner),
      "reworded",
      true,
    );
    expect(ok.body).toBe("reworded");
    // A weigh-in by the person asked.
    await pick(id, plain.t.id, plain.c);
    await expect(
      editComment(
        E,
        id,
        plain.t.id,
        plain.c,
        bot,
        view(bot, owner),
        "again",
        true,
      ),
    ).rejects.toMatchObject({
      code: "already_answered",
      message:
        "This card already has an answer, so it can't be edited. Post a new card, and withdraw this one first if it has no decision yet.",
    });
    const rest = await api(
      app,
      R.comment(id, plain.t.id, plain.c),
      owner.cookie,
      {
        method: "PATCH",
        body: { body: "again" },
      },
    );
    expect(rest.status).toBe(409);
    // An action option: refused from the start.
    const risky = (await post(id, person(owner), {
      ask: {
        question: "Merge it?",
        options: [
          { id: "y", label: "Merge", action: "merge" },
          { id: "n", label: "No" },
        ],
        to: [{ key: owner.userId }],
      },
    })) as Thread;
    const rc = risky.comments[0]?.id as string;
    await expect(
      editComment(
        E,
        id,
        risky.id,
        rc,
        person(owner),
        view(person(owner), owner),
        "x",
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      message:
        "A card that approves an action can't be edited. Withdraw it and post a new card.",
    });
    const restRisky = await api(
      app,
      R.comment(id, risky.id, rc),
      owner.cookie,
      {
        method: "PATCH",
        body: { body: "x" },
      },
    );
    expect(restRisky.status).toBe(409);
  });

  it("withdraw_ask's replacedBy must be a card by the same asker, on a page the caller can edit", async () => {
    const a = await page();
    const b = await page();
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    const fresh = await ask(b, asAgent(owner, "Rival"));
    // Another agent's card, a card that does not exist: refused, and nothing is withdrawn.
    await expect(
      withdrawAsk(E, a, old.t.id, old.c, bot, view(bot, owner), {
        artifactId: b,
        threadId: fresh.t.id,
        commentId: fresh.c,
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      withdrawAsk(E, a, old.t.id, old.c, bot, view(bot, owner), {
        artifactId: b,
        threadId: fresh.t.id,
        commentId: newId(),
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await rows(a, old.c)).toBeGreaterThan(0);
  });

  it("checks use the request's own caller: a capped token can't edit the other page, and no title leaks", async () => {
    const a = await page("A page");
    const b = await page("B page", false);
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    const capped = {
      kind: "user",
      user: owner.member,
      cap: "restricted",
    } as const;
    await expect(
      addThread(
        E,
        art(b),
        bot,
        { ...view(bot, owner), caller: requestCallerFor(capped) },
        {
          anchor: { kind: "note" },
          body: "new",
          ask: {
            question: "Which?",
            options: OPTS,
            to: [{ key: viewer.userId }],
            replaces: { artifactId: a, threadId: old.t.id, commentId: old.c },
          },
        },
        { moderator: true },
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await rows(a, old.c)).toBeGreaterThan(0);
    // The uncapped request caller may.
    const done = await ask(b, bot, {
      replaces: { artifactId: a, threadId: old.t.id, commentId: old.c },
    });
    expect(done.t.comments[0]?.notice).toBeUndefined();
    // A reader who can't open the new page (`other` is shared on A only) sees no title.
    const list = await api(app, R.comments(a), other.cookie);
    const th = ((await list.json()) as { threads: Thread[] }).threads.find(
      (x) => x.id === old.t.id,
    );
    // ...and none of the new page's ids either (#3891): only that it was withdrawn.
    expect(th?.comments[0]?.ask?.withdrawn?.replacedBy).toBeUndefined();
    expect(th?.comments[0]?.ask?.withdrawn?.at).toBeTruthy();
  });

  it("a token with no agent identity falls back to the DO's author rule for edit_comment", async () => {
    const id = await page();
    const bot = asAgent(owner, "Bot");
    const t = await post(id, bot);
    const cid = t.comments[0]?.id as string;
    const tokenNoAgent: CommentWho = {
      kind: "user",
      id: owner.userId,
      agent: null,
    };
    const v: CommentViewer = {
      userId: owner.userId,
      short: null,
      moderator: true,
      agent: null,
    };
    // The same person's unlabeled token edits (the DO's rule: the author's person).
    const out = await editComment(
      E,
      id,
      t.id,
      cid,
      tokenNoAgent,
      v,
      "by token",
      true,
    );
    expect(out.body).toBe("by token");
    // Another person's never.
    const otherTok: CommentWho = {
      kind: "user",
      id: other.userId,
      agent: null,
    };
    await expect(
      editComment(
        E,
        id,
        t.id,
        cid,
        otherTok,
        { userId: other.userId, short: null, agent: null },
        "x",
        true,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("withdraw_ask with replacedBy still withdraws after someone picked on the new card", async () => {
    const a = await page();
    const b = await page();
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    const fresh = await ask(b, bot);
    // A pick on the replacement card.
    await pick(b, fresh.t.id, fresh.c);
    const done = await withdrawAsk(
      E,
      a,
      old.t.id,
      old.c,
      bot,
      view(bot, owner),
      {
        artifactId: b,
        threadId: fresh.t.id,
        commentId: fresh.c,
      },
    );
    expect(done.ask?.withdrawn?.replacedBy?.commentId).toBe(fresh.c);
    expect(await rows(a, old.c)).toBe(0);
  });

  it("withdraw_ask with replacedBy rejects a plainly withdrawn replacement card", async () => {
    const a = await page();
    const b = await page();
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    const dead = await ask(b, bot);
    // Plainly withdraw the candidate replacement card so it is dead.
    await withdrawAsk(E, b, dead.t.id, dead.c, bot, view(bot, owner));
    await expect(
      withdrawAsk(E, a, old.t.id, old.c, bot, view(bot, owner), {
        artifactId: b,
        threadId: dead.t.id,
        commentId: dead.c,
      }),
    ).rejects.toMatchObject({ code: "withdrawn" });
    // The original open ask must remain open in the index.
    expect(await rows(a, old.c)).toBeGreaterThan(0);

    // By contrast, a replacement card that was itself replaced (not plainly withdrawn)
    // is still accepted in lenient mode.
    const c = await page();
    const mid = await ask(b, bot);
    await ask(c, bot, {
      replaces: { artifactId: b, threadId: mid.t.id, commentId: mid.c },
    });
    const done = await withdrawAsk(
      E,
      a,
      old.t.id,
      old.c,
      bot,
      view(bot, owner),
      {
        artifactId: b,
        threadId: mid.t.id,
        commentId: mid.c,
      },
    );
    expect(done.ask?.withdrawn?.replacedBy?.commentId).toBe(mid.c);
    expect(await rows(a, old.c)).toBe(0);
  });

  it("a capped caller who can open the page but can't edit it can't replace across pages", async () => {
    const a = await page("A");
    const b = await page("B");
    const bot = asAgent(owner, "Bot");
    const old = await ask(a, bot);
    // The cap lowers the owner to a viewer on the new page: it opens, it does not edit.
    const capped = { kind: "user", user: owner.member, cap: "guest" } as const;
    await expect(
      addThread(
        E,
        art(b),
        bot,
        { ...view(bot, owner), caller: requestCallerFor(capped) },
        {
          anchor: { kind: "note" },
          body: "new",
          ask: {
            question: "Which?",
            options: OPTS,
            to: [{ key: viewer.userId }],
            replaces: { artifactId: a, threadId: old.t.id, commentId: old.c },
          },
        },
        { moderator: true },
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await rows(a, old.c)).toBeGreaterThan(0);
  });
});
