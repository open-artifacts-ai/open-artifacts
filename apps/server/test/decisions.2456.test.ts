// #2456 Phase 2 Slice A: GET /api/v1/me/decisions (flag-off 404, flag-on 200
// with open asks, decided asks, and #2381 `was` pick history) and canonical
// answer-in-place refreshing placed ask slots across pages.
import { env } from "cloudflare:workers";
import {
  type AskSlot,
  type DecisionsList,
  type Member,
  R,
  viewerPath,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const E = env as unknown as Env;
const E_ON = { ...E, FLAG_OVERRIDES: "asks.phase2=true" } as Env;
const app = createApp();
const tag = Math.random().toString(36).slice(2, 8);

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

async function page(u: U, title: string) {
  const a = await publish(
    E,
    u.member,
    {
      title,
      format: "html",
      content: `<div data-oa-ask="slot-one"></div>`,
      comments: true,
      visibility: "private",
    } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

describe("GET /api/v1/me/decisions & placed-card canonical answer (#2456 Phase 2)", () => {
  let alice: U;
  let homeId: string;
  let otherPageId: string;
  let openThreadId: string;
  let openCommentId: string;
  let changedThreadId: string;
  let changedCommentId: string;

  beforeAll(async () => {
    alice = await mk("alice");
    homeId = await page(alice, "Home spec");
    otherPageId = await page(alice, "Summary dashboard");

    // 1. An open ask on homeId, also placed onto otherPageId.
    const tOpen = await addThread(
      E,
      { id: homeId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Release timing?",
        ask: {
          question: "Ship on Friday?",
          options: [
            { id: "yes", label: "Yes, Friday" },
            { id: "no", label: "Wait until Monday" },
          ],
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    openThreadId = tOpen.id;
    openCommentId = tOpen.comments[tOpen.comments.length - 1]?.id ?? "";

    const placed = await api(
      app,
      R.askSlot(otherPageId, "slot-one"),
      alice.cookie,
      {
        method: "PUT",
        body: {
          homeArtifactId: homeId,
          threadId: openThreadId,
          commentId: openCommentId,
        },
      },
      E_ON,
    );
    expect(placed.status).toBe(200);

    // 2. A second ask on homeId that Alice answers and then changes (creating `was` history).
    const tChanged = await addThread(
      E,
      { id: homeId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: alice.userId, typed: true },
      { userId: alice.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Queue choice?",
        ask: {
          question: "Which queue backend?",
          options: [
            { id: "do", label: "Durable Object alarm" },
            { id: "cfq", label: "Cloudflare Queues" },
          ],
          to: [{ key: alice.userId }],
        },
      },
      { moderator: true },
    );
    changedThreadId = tChanged.id;
    changedCommentId =
      tChanged.comments[tChanged.comments.length - 1]?.id ?? "";

    const r1 = await api(
      app,
      R.commentAnswer(homeId, changedThreadId, changedCommentId),
      alice.cookie,
      { method: "POST", body: { optionId: "do" } },
      E_ON,
    );
    expect(r1.status).toBe(200);

    const r2 = await api(
      app,
      R.commentAnswer(homeId, changedThreadId, changedCommentId),
      alice.cookie,
      { method: "POST", body: { optionId: "cfq" } },
      E_ON,
    );
    expect(r2.status).toBe(200);
    // Flush the DO's user_words projection synchronously for the test.
    await runtimeStub(E, homeId).backfillWords(0);
  });

  it("fails closed with 404 when asks.phase2 flag is off", async () => {
    const res = await api(app, R.meDecisions, alice.cookie, {}, E);
    expect(res.status).toBe(404);
  });

  it("returns open asks and decided asks with 'was' pick history when asks.phase2 is on", async () => {
    const res = await api(app, R.meDecisions, alice.cookie, {}, E_ON);
    expect(res.status).toBe(200);
    const data = (await res.json()) as DecisionsList;

    const openItem = data.items.find((i) => i.commentId === openCommentId);
    expect(openItem).toMatchObject({
      status: "open",
      question: "Ship on Friday?",
      answer: null,
      decidedByMe: false,
      artifact: { id: homeId, title: "Home spec" },
      href: `${viewerPath(homeId)}?thread=${encodeURIComponent(openThreadId)}`,
    });

    const changedItem = data.items.find(
      (i) => i.commentId === changedCommentId,
    );
    expect(changedItem).toMatchObject({
      status: "decided",
      question: "Which queue backend?",
      answer: "Cloudflare Queues",
      decidedByMe: true,
      artifact: { id: homeId, title: "Home spec" },
      was: {
        optionId: "do",
        label: "Durable Object alarm",
      },
    });
  });

  it("answering a placed ask on its canonical home route immediately updates GET ask-slots on the placed page", async () => {
    // Before answering: placed slot on otherPageId is unanswered.
    const before = await api(
      app,
      R.askSlots(otherPageId),
      alice.cookie,
      {},
      E_ON,
    );
    expect(before.status).toBe(200);
    const beforeSlots = (await before.json()) as AskSlot[];
    expect(beforeSlots).toHaveLength(1);
    expect(beforeSlots[0]?.ask.answer).toBeUndefined();

    // Answer the canonical ask on homeId.
    const ans = await api(
      app,
      R.commentAnswer(homeId, openThreadId, openCommentId),
      alice.cookie,
      { method: "POST", body: { optionId: "yes" } },
      E_ON,
    );
    expect(ans.status).toBe(200);

    // Placed slot on otherPageId immediately reflects the single recorded answer.
    const after = await api(
      app,
      R.askSlots(otherPageId),
      alice.cookie,
      {},
      E_ON,
    );
    expect(after.status).toBe(200);
    const afterSlots = (await after.json()) as AskSlot[];
    expect(afterSlots[0]?.ask.answer?.optionId).toBe("yes");
  });
});
