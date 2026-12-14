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
import { createSealedFolder } from "../src/page-reads/index.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const E = env as unknown as Env;
const E_ON = { ...E, FLAG_OVERRIDES: "asks.phase2=true" } as Env;
// Kill-switch: asks.phase2 is GA (default on), so off must be explicit.
const E_OFF = { ...E, FLAG_OVERRIDES: "asks.phase2=false" } as Env;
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

  it("fails closed with 404 when the asks.phase2 kill-switch is off", async () => {
    const res = await api(app, R.meDecisions, alice.cookie, {}, E_OFF);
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

  it("omits revoked shares, trashed artifacts, and sealed folders (neither title nor decision text leaks)", async () => {
    const bob = await mk("bob");
    const owner = await mk("owner");

    // 1. Shared page that Bob answers, then owner revokes Bob's share.
    const revokedId = await page(owner, "Secret Revoked Spec");
    await putShare(E, owner.member, revokedId, {
      email: bob.email,
      role: "editor",
    });
    const tRev = await addThread(
      E,
      { id: revokedId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: owner.userId, typed: true },
      { userId: owner.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Revoked ask?",
        ask: {
          question: "REVOKED_SECRET_QUESTION",
          options: [
            { id: "a", label: "REVOKED_SECRET_ANSWER" },
            { id: "b", label: "No" },
          ],
          to: [{ key: bob.userId }],
        },
      },
      { moderator: true },
    );
    const revCommentId = tRev.comments[tRev.comments.length - 1]?.id ?? "";
    const ansRev = await api(
      app,
      R.commentAnswer(revokedId, tRev.id, revCommentId),
      bob.cookie,
      { method: "POST", body: { optionId: "a" } },
      E_ON,
    );
    expect(ansRev.status).toBe(200);
    await runtimeStub(E, revokedId).backfillWords(0);

    // 2. Bob's own page that Bob answers, then trashes.
    const trashedId = await page(bob, "Secret Trashed Spec");
    const tTrash = await addThread(
      E,
      { id: trashedId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: bob.userId, typed: true },
      { userId: bob.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Trashed ask?",
        ask: {
          question: "TRASHED_SECRET_QUESTION",
          options: [
            { id: "a", label: "TRASHED_SECRET_ANSWER" },
            { id: "b", label: "No" },
          ],
          to: [{ key: bob.userId }],
        },
      },
      { moderator: true },
    );
    const trashCommentId =
      tTrash.comments[tTrash.comments.length - 1]?.id ?? "";
    const ansTrash = await api(
      app,
      R.commentAnswer(trashedId, tTrash.id, trashCommentId),
      bob.cookie,
      { method: "POST", body: { optionId: "a" } },
      E_ON,
    );
    expect(ansTrash.status).toBe(200);
    await runtimeStub(E, trashedId).backfillWords(0);

    // 3. Owner's shared page that Bob answers, then owner seals into a sealed folder
    // (even though Bob's share row still exists, a sealed page is readable only by its owner).
    const sealedId = await page(owner, "Secret Sealed Spec");
    await putShare(E, owner.member, sealedId, {
      email: bob.email,
      role: "editor",
    });
    const tSeal = await addThread(
      E,
      { id: sealedId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: owner.userId, typed: true },
      { userId: owner.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Sealed ask?",
        ask: {
          question: "SEALED_SECRET_QUESTION",
          options: [
            { id: "a", label: "SEALED_SECRET_ANSWER" },
            { id: "b", label: "No" },
          ],
          to: [{ key: bob.userId }],
        },
      },
      { moderator: true },
    );
    const sealCommentId = tSeal.comments[tSeal.comments.length - 1]?.id ?? "";
    const ansSeal = await api(
      app,
      R.commentAnswer(sealedId, tSeal.id, sealCommentId),
      bob.cookie,
      { method: "POST", body: { optionId: "a" } },
      E_ON,
    );
    expect(ansSeal.status).toBe(200);
    await runtimeStub(E, sealedId).backfillWords(0);

    // 4. A readable control page so Bob still has one visible decision.
    const visibleId = await page(bob, "Visible Control Spec");
    const tVis = await addThread(
      E,
      { id: visibleId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: bob.userId, typed: true },
      { userId: bob.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Visible ask?",
        ask: {
          question: "VISIBLE_CONTROL_QUESTION",
          options: [
            { id: "a", label: "VISIBLE_CONTROL_ANSWER" },
            { id: "b", label: "No" },
          ],
          to: [{ key: bob.userId }],
        },
      },
      { moderator: true },
    );
    const visCommentId = tVis.comments[tVis.comments.length - 1]?.id ?? "";
    const ansVis = await api(
      app,
      R.commentAnswer(visibleId, tVis.id, visCommentId),
      bob.cookie,
      { method: "POST", body: { optionId: "a" } },
      E_ON,
    );
    expect(ansVis.status).toBe(200);
    await runtimeStub(E, visibleId).backfillWords(0);

    // Now revoke share, trash artifact, and move sealedId into a sealed folder.
    await deleteShare(E, owner.member, revokedId, bob.email);
    const trashedRes = await api(
      app,
      R.artifact(trashedId),
      bob.cookie,
      { method: "DELETE" },
      E_ON,
    );
    expect(trashedRes.status).toBe(204);
    const sealedFolder = await createSealedFolder(
      E,
      owner.userId,
      null,
      `Sealed-${tag}`,
    );
    await E.DB.prepare("update artifacts set folder_id = ?1 where id = ?2")
      .bind(sealedFolder.id, sealedId)
      .run();

    const res = await api(app, R.meDecisions, bob.cookie, {}, E_ON);
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    const data = JSON.parse(bodyText) as DecisionsList;

    // Control decision is present.
    expect(data.items.some((i) => i.artifact.id === visibleId)).toBe(true);
    // Revoked, trashed, and sealed artifacts are completely absent.
    expect(data.items.some((i) => i.artifact.id === revokedId)).toBe(false);
    expect(data.items.some((i) => i.artifact.id === trashedId)).toBe(false);
    expect(data.items.some((i) => i.artifact.id === sealedId)).toBe(false);
    // Neither titles nor decision text leak anywhere in the response.
    for (const secret of [
      "Secret Revoked Spec",
      "REVOKED_SECRET_QUESTION",
      "REVOKED_SECRET_ANSWER",
      "Secret Trashed Spec",
      "TRASHED_SECRET_QUESTION",
      "TRASHED_SECRET_ANSWER",
      "Secret Sealed Spec",
      "SEALED_SECRET_QUESTION",
      "SEALED_SECRET_ANSWER",
    ]) {
      expect(bodyText).not.toContain(secret);
    }
  });

  it("still returns all decisions when the user has >100 newer typed_comment rows", async () => {
    const carol = await mk("carol");
    const docId = await page(carol, "Heavy commenter doc");

    const tDec = await addThread(
      E,
      { id: docId, format: "html", currentVersion: 1 } as never,
      { kind: "user", id: carol.userId, typed: true },
      { userId: carol.userId, short: "v1", owner: true, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Older decision?",
        ask: {
          question: "Keep older decision?",
          options: [
            { id: "yes", label: "Yes, keep it" },
            { id: "no", label: "Drop it" },
          ],
          to: [{ key: carol.userId }],
        },
      },
      { moderator: true },
    );
    const decCommentId = tDec.comments[tDec.comments.length - 1]?.id ?? "";
    const ans = await api(
      app,
      R.commentAnswer(docId, tDec.id, decCommentId),
      carol.cookie,
      { method: "POST", body: { optionId: "yes" } },
      E_ON,
    );
    expect(ans.status).toBe(200);
    await runtimeStub(E, docId).backfillWords(0);

    // Insert 110 newer typed_comment rows into user_words for Carol.
    const futureBase = Date.now() + 60_000;
    const stmts = Array.from({ length: 110 }, (_, idx) =>
      E.DB.prepare(
        `insert into user_words
          (artifact_id, thread_id, comment_id, kind, user_id, at, text, guest_text, eligible, keywords, guest_keywords)
         values (?1, ?2, ?3, 'typed_comment', ?4, ?5, ?6, ?6, 0, '[]', '[]')`,
      ).bind(
        docId,
        `t-noise-${idx}`,
        `c-noise-${idx}`,
        carol.userId,
        new Date(futureBase + idx * 1000).toISOString(),
        `Regular comment #${idx}`,
      ),
    );
    await E.DB.batch(stmts);

    const res = await api(app, R.meDecisions, carol.cookie, {}, E_ON);
    expect(res.status).toBe(200);
    const data = (await res.json()) as DecisionsList;

    const found = data.items.find((i) => i.commentId === decCommentId);
    expect(found).toMatchObject({
      status: "decided",
      question: "Keep older decision?",
      answer: "Yes, keep it",
      decidedByMe: true,
      artifact: { id: docId, title: "Heavy commenter doc" },
    });
  });
});
