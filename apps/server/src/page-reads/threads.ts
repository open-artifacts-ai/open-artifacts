import { type CommentReactionEmoji, stripNameControls } from "@oa/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { callerOf } from "../auth/authz.js";
import { artifactAsks, artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import type {
  LatestActivity,
  StoredActor,
  StoredComment,
  StoredList,
  StoredThread,
} from "../runtime/comments-store.js";
import { notificationOption } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import { latestPicks, rowPeople } from "../services/asks.js";
import type { CommentStatus } from "../services/comment-rules.js";
import { getUser } from "../services/users.js";
import { listFilterSql } from "./authz-sql.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import {
  callerShareOn,
  commentsReadableSql,
  recheck,
  sameUserSql,
} from "./guard.js";
import { type PageProof, pageOf } from "./proof.js";
import { notSealedPageSql, sealedArtifactIds } from "./sealed.js";
import { storeCall } from "./store-call.js";

/** Internal routing only. The runtime compares the answer timestamp
 * atomically. Never let a delayed fanout overwrite a replacement or unsend. */
export async function recordDecisionRecipients(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  at: string,
  recipients: string[],
) {
  return runtimeStub(env, artifactId).commentsAnswerNotice({
    threadId,
    commentId,
    key: `answer@${at}`,
    recipients,
  });
}

/** The hub already checked live comments.read. Release only this member's
 * routing snapshot, never the pick or the comment text. Missing or invalid
 * cards cannot authenticate a queued notice. */
export async function currentDecisionAudience(
  env: Env,
  artifactId: string,
  userId: string,
  threadId: string,
  commentId: string,
) {
  const c = await runtimeStub(env, artifactId).commentsAskRead(
    threadId,
    commentId,
  );
  if (
    !c ||
    !("ask" in c) ||
    !c.ask ||
    c.deleted ||
    c.author.kind !== "user" ||
    c.author.ref !== userId ||
    c.ask.withdrawn ||
    c.ask.replacedBy
  )
    return null;
  return new Set(c.ask.answer?.recipients);
}

export async function retractAskPick(
  env: Env,
  proof: PageProof<"comments.write">,
  input: Parameters<ReturnType<typeof runtimeStub>["commentsRetract"]>[0],
  viewer: import("../services/comments.js").CommentViewer,
) {
  const page = pageOf(proof, "comments.write");
  const result = await storeCall(() =>
    runtimeStub(env, page).commentsRetract(input),
  );
  // Mirror the DO in Needs you. Other voters and held requests stay closed.
  // Like answer writes, a failed index update is repaired by reconcileAsks.
  const { ask, author } = result.comment;
  if (ask) {
    const voters = new Set(latestPicks(ask.history ?? []).map((p) => p.by.ref));
    const decider = ask.decider ?? author.ref;
    const waiting = rowPeople(ask.to, decider, 0).filter(
      (id) => id === decider || !voters.has(id),
    );
    await pageDb(env)
      .update(artifactAsks)
      .set({ answered: 0, open: 1 })
      .where(
        and(
          eq(artifactAsks.artifactId, page),
          eq(artifactAsks.commentId, input.commentId),
          eq(artifactAsks.held, 0),
          inArray(artifactAsks.addressee, waiting),
        ),
      )
      .run()
      .catch((e) =>
        logWarn("asks_index_failed", e, { op: "retract", artifactId: page }),
      );
  }
  // Use the ordinary masked thread read for the response, including any
  // newer pick that raced this write. Never release raw comment data.
  return release(
    env,
    page,
    proof,
    result,
    async ({ comment, decision, recipients }) => {
      const { askingAddress, listThread } = await import(
        "../services/comments.js"
      );
      const { threads } = await listThread(
        env,
        page,
        viewer,
        input.threadId,
        undefined,
        { commentIds: new Set([input.commentId]) },
      );
      const current = threads[0]?.comments[0];
      if (!current) throw new ApiError("not_found", "Not found");
      const stillRetracted =
        author.kind === "user" &&
        !current.ask?.answer &&
        !current.ask?.picks?.some((p) => p.by.me);
      const asker = stillRetracted
        ? await askingAddress(
            env,
            page,
            input.threadId,
            author,
            comment.createdAt,
          )
        : null;
      return {
        comment: current,
        decision,
        asker,
        askerId: author.ref,
        recipients: stillRetracted ? recipients : undefined,
      };
    },
  );
}

// Comment threads live in the page's runtime Durable Object, outside D1, so
// no statement can hold both the check and the words. The rule instead: the
// read takes the proof (the page comes from it, never from a separate id),
// fetches, rechecks the caller as they are NOW, and only then hands the
// stored content to anyone.
//
// `present` is the caller's shaping of the stored threads (threadViews: names,
// pictures, held facts), outside the module until the comments family moves
// in. It gets the stored content only AFTER the first recheck, so code outside
// the module never holds content the caller could not read at that moment
// (attack round 3, S1: a `present` that kept its argument and returned nothing
// used to see it before any recheck). Its result is released only after a
// second recheck, so whatever it reads (names, pictures, held facts) passes
// the same check.

/** Recheck, shape, recheck: the order every store release here keeps. */
async function release<S, T>(
  env: Env,
  page: string,
  proof: PageProof<"comments.read"> | PageProof<"comments.write">,
  stored: S,
  present: (stored: S) => Promise<T>,
): Promise<T> {
  await recheck(env, page, proof.caller, "comments.enabled");
  const out = await present(stored);
  await recheck(env, page, proof.caller, "comments.enabled");
  return out;
}

/** Only the caller's receipt bit. Never release a key, comment or thread id. */
export async function readMobileReceipt(
  env: Env,
  proof: PageProof<"comments.read">,
  key: string,
): Promise<boolean> {
  const page = pageOf(proof, "comments.read");
  if (
    proof.caller.kind !== "user" ||
    !key.startsWith(`mobile:${proof.caller.user.id}:`)
  )
    throw new ApiError("not_found", "Not found");
  const received = await storeCall(() =>
    runtimeStub(env, page).commentsReceived(key),
  );
  await recheck(env, page, proof.caller, "comments.enabled");
  return received;
}

/** The page's threads (comments.read), released after the recheck. */
export async function readCommentThreads<T>(
  env: Env,
  proof: PageProof<"comments.read">,
  q: { status: CommentStatus | "all"; since?: LatestActivity },
  present: (page: StoredList) => Promise<T>,
): Promise<T> {
  const page = pageOf(proof, "comments.read");
  const r = await storeCall(() =>
    runtimeStub(env, page).commentsList(q.status, q.since),
  );
  return release(env, page, proof, r, present);
}

/**
 * Resolve or reopen a thread (comments.write), and return the stored thread
 * the way the read returns it: the write runs under the write proof, and the
 * thread it hands back (every other person's comments in it) is released only
 * after the same rechecks as readCommentThreads. If the caller lost access
 * meanwhile, the write stands and the answer is not_found, with no words.
 */
export async function setThreadStatus<T>(
  env: Env,
  proof: PageProof<"comments.write">,
  a: {
    threadId: string;
    status: CommentStatus;
    actor: StoredActor;
    rate?: string;
  },
  present: (thread: StoredThread, changed: boolean) => Promise<T>,
): Promise<T> {
  const page = pageOf(proof, "comments.write");
  const out = await storeCall(() => runtimeStub(env, page).commentsStatus(a));
  return release(env, page, proof, out.thread, (t) => present(t, out.changed));
}

/** An Assistant can only correct its own words as read this turn. The
 * caller comes from the live proof and the runtime checks the revision. */
export async function editAssistantCommentInStore(
  env: Env,
  proof: PageProof<"comments.write">,
  input: { threadId: string; commentId: string; body: string },
  expected: Pick<StoredComment, "body" | "createdAt" | "editedAt">,
  committed: (() => void) | undefined,
): Promise<StoredComment> {
  const page = pageOf(proof, "comments.write");
  if (proof.caller.kind !== "user" || proof.sealed || !proof.artifact.comments)
    throw new ApiError("not_found", "Not found");
  const ref = proof.caller.user.id;
  const comment = await storeCall(() =>
    runtimeStub(env, page).commentsEditAssistant(
      {
        threadId: input.threadId,
        commentId: input.commentId,
        body: input.body,
        by: { kind: "user", ref },
        rate: `u:${ref}`,
      },
      expected,
    ),
  );
  committed?.();
  await recheck(env, page, proof.caller, "comments.enabled");
  return comment;
}

/** #3999: toggle a comment reaction (comments.write) and release the updated comment after rechecks. */
export async function toggleCommentReactionInStore<T>(
  env: Env,
  proof: PageProof<"comments.write">,
  a: {
    threadId: string;
    commentId: string;
    actorKey: string;
    actorName: string;
    emoji: CommentReactionEmoji;
    rate?: string;
  },
  present: (comment: StoredComment) => Promise<T>,
): Promise<{ comment: T; added: boolean }> {
  const page = pageOf(proof, "comments.write");
  const out = await storeCall(() => runtimeStub(env, page).toggleReaction(a));
  const comment = await release(env, page, proof, out.comment, present);
  return { comment, added: out.added };
}

/** #3999: idempotently set a comment reaction (comments.write) and release the updated comment after rechecks. */
export async function setCommentReactionInStore<T>(
  env: Env,
  proof: PageProof<"comments.write">,
  a: {
    threadId: string;
    commentId: string;
    actorKey: string;
    actorName: string;
    emoji: CommentReactionEmoji;
    active: boolean;
    rate?: string;
  },
  present: (comment: StoredComment) => Promise<T>,
): Promise<{ comment: T; added: boolean; changed: boolean }> {
  const page = pageOf(proof, "comments.write");
  const out = await storeCall(() => runtimeStub(env, page).setReaction(a));
  const comment = await release(env, page, proof, out.comment, present);
  return { comment, added: out.added, changed: out.changed };
}

/**
 * Atomically validates and locks an ask comment in the artifact's DO (consuming
 * its minute rate-limit slot and checking open/unedited state), runs
 * `beforeCommit`, and releases the lock if `beforeCommit` throws. Returns the
 * acquired `lockId` so the subsequent `commentsAnswer` commits under it.
 */
export async function reserveAskAnswerLock(
  env: Env,
  artifactId: string,
  a: {
    threadId: string;
    commentId: string;
    by: StoredActor;
    optionId: string;
    ownWords?: string;
    reason?: string;
    addToAnswer?: string;
    rate: string;
    canDecide: boolean;
    requireUnedited: boolean;
    requireUnanswered?: boolean;
    deferredOption?: string;
    allowIdempotentSameOption?: boolean;
    returnOnLockConflict?: boolean;
  },
  beforeCommit: () => Promise<void>,
  onLockConflict?: () => Promise<boolean>,
): Promise<
  | { lockId: string; alreadyAnswered?: false; alreadyCommitted?: false }
  | { lockId: null; alreadyAnswered: true; comment: StoredComment }
  | { lockId: null; alreadyAnswered?: false; alreadyCommitted: true }
> {
  const reserved = await storeCall(() =>
    runtimeStub(env, artifactId).commentsAnswerReserve(a),
  );
  if (reserved.alreadyAnswered && reserved.comment) {
    return {
      lockId: null,
      alreadyAnswered: true,
      comment: reserved.comment,
    };
  }
  if (reserved.lockConflict) {
    if (onLockConflict && (await onLockConflict())) {
      return {
        lockId: null,
        alreadyCommitted: true,
      };
    }
    throw new ApiError("conflict", "This confirmation is already in progress.");
  }
  const { lockId, expiresAt } = reserved;
  let committed = false;
  try {
    if (Date.now() >= expiresAt) {
      throw new ApiError(
        "conflict",
        "This confirmation lock expired before commit.",
      );
    }
    await beforeCommit();
    committed = true;
    return { lockId };
  } finally {
    if (!committed) {
      await runtimeStub(env, artifactId)
        .commentsAnswerRelease({ commentId: a.commentId, lockId })
        .catch(() => {});
    }
  }
}

/** Releases a previously acquired ask confirmation lock (best-effort, matching `lockId` only). */
export async function releaseAskAnswerLock(
  env: Env,
  artifactId: string,
  commentId: string,
  lockId: string,
): Promise<void> {
  await runtimeStub(env, artifactId)
    .commentsAnswerRelease({ commentId, lockId })
    .catch(() => {});
}

/** After push eligibility checks, release only the explicit option id.
 * An edited or abbreviated question cannot authorize a one-tap answer. */
export async function apnsApprovalOption(
  env: Env,
  userId: string,
  artifactId: string,
  threadId: string,
  commentId: string,
  question: string,
): Promise<string | undefined> {
  const thread = await storeCall(() =>
    runtimeStub(env, artifactId).commentsGet(threadId),
  );
  const c = thread.comments.find((c) => c.id === commentId);
  if (
    thread.status !== "open" ||
    !c?.ask ||
    c.deleted ||
    c.editedAt ||
    (c.ask.decider ?? c.author.ref) !== userId ||
    c.ask.question !== question
  )
    return;
  const user = await getUser(env, userId);
  if (!user) return;
  await recheck(env, artifactId, callerOf(user), "comments.enabled");
  return notificationOption(c.ask);
}

/**
 * Returns true iff the ask comment exists on `artifactId`/`threadId` in the DO,
 * false ONLY when the DO definitively reports `not_found` or the thread lacks
 * that ask comment, and rethrows transport/5xx errors so callers never mistake
 * an unreachable DO for an absent card.
 */
export async function askExistsInStore(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
): Promise<boolean> {
  try {
    const t = await storeCall(() =>
      runtimeStub(env, artifactId).commentsGet(threadId),
    );
    return t.comments.some((x) => x.id === commentId && Boolean(x.ask));
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") return false;
    throw err;
  }
}

/**
 * Returns true iff the ask comment exists on `artifactId`/`threadId` and has
 * not yet recorded an answer (used to let a retry finish recording the matching
 * answer when a D1 folder-move confirm/cancel already committed).
 */
export async function isAskUnanswered(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
): Promise<boolean> {
  try {
    const t = await storeCall(() =>
      runtimeStub(env, artifactId).commentsGet(threadId),
    );
    const c = t.comments.find((x) => x.id === commentId);
    return Boolean(c?.ask && !c.ask.answer);
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") return false;
    throw err;
  }
}

/**
 * Loads ask option labels for audit events, skipping sealed pages (Memory, #1218)
 * so a sealed page's thread is never fetched and no option label is ever emitted.
 */
export async function loadAuditAskThreads(
  env: Env,
  askThreads: Map<string, { artifactId: string; threadId: string }>,
  cache: Map<string, Map<string, string> | null>,
): Promise<void> {
  if (askThreads.size === 0) return;
  const ids = [...new Set([...askThreads.values()].map((t) => t.artifactId))];
  const sealed = await sealedArtifactIds(env, ids);
  for (const [key, { artifactId }] of [...askThreads])
    if (sealed.has(artifactId)) {
      askThreads.delete(key);
      cache.set(key, null);
    }
  if (askThreads.size === 0 || !env.ARTIFACT_RUNTIME) return;
  await Promise.all(
    [...askThreads.entries()].map(async ([key, { artifactId, threadId }]) => {
      try {
        const t = await runtimeStub(env, artifactId).commentsGet(threadId);
        const map = new Map<string, string>();
        for (const c of t?.comments ?? []) {
          for (const o of c.ask?.options ?? []) {
            const lbl = stripNameControls(o.label ?? "").trim();
            if (lbl) map.set(`${c.id}:${o.id}`, lbl);
          }
        }
        cache.set(key, map);
      } catch {
        cache.set(key, null);
      }
    }),
  );
}

export type InboxSnoozeAskNoticeTarget = {
  artifactId: string;
  threadId: string;
  commentId: string;
  version: number;
  author: StoredActor;
  createdAt: string;
};

/**
 * Loads the agent-authored comment details for a snoozed ask owned by `who`
 * so the asking agent can be notified when the person will look at it.
 * Returns null if the ask is not found, not agent-authored, or unreadable.
 */
export async function readInboxAskForSnoozeNotice(
  env: Env,
  who: Extract<RequestCaller, { kind: "user" }>,
  ask: { artifactId: string; threadId: string; commentId: string },
  opts?: { excludeMemory?: boolean },
): Promise<InboxSnoozeAskNoticeTarget | null> {
  requestCallerOf(who);
  const rows = await pageDb(env)
    .select({
      artifactId: artifactAsks.artifactId,
      threadId: artifactAsks.threadId,
      version: artifacts.currentVersion,
    })
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(artifactAsks.artifactId, ask.artifactId),
        eq(artifactAsks.threadId, ask.threadId),
        eq(artifactAsks.commentId, ask.commentId),
        eq(artifactAsks.addressee, who.user.id),
        eq(artifactAsks.open, 1),
        isNull(artifacts.deletedAt),
        eq(artifacts.comments, 1),
        commentsReadableSql(who),
        listFilterSql(who, "all"),
        sameUserSql(who),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  try {
    await recheck(env, row.artifactId, who, "comments.enabled");
    const t = await storeCall(() =>
      runtimeStub(env, row.artifactId).commentsGet(row.threadId),
    );
    await recheck(env, row.artifactId, who, "comments.enabled");
    const c = t.comments.find((x) => x.id === ask.commentId);
    if (c?.author.kind !== "user" || !c.author.agent) return null;
    return {
      artifactId: row.artifactId,
      threadId: row.threadId,
      commentId: ask.commentId,
      version: Math.max(1, row.version),
      author: c.author,
      createdAt: c.createdAt,
    };
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") return null;
    throw err;
  }
}
