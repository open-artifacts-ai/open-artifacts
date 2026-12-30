import { type DataDoc, HOSTED_AI_IDENTITY_ID, type Member } from "@oa/shared";
import { and, eq, isNull } from "drizzle-orm";
import { isEligibleForHostedAi } from "../ai/eligibility.js";
import {
  hostedAiParticipantKey,
  isHostedAiAgentKey,
  isHostedAiIdentity,
  isHostedAiParticipantKey,
} from "../ai/identity.js";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  privateRevisionTarget,
  withCap,
  withPlan,
} from "../auth/authz.js";
import { configuredOwnerEmail, contactIdSql } from "../billing/contact.js";
import { seedPlan } from "../billing/features.js";
import {
  billingActive,
  billingOn,
  CHECK_KEY,
  PLAN_KEY,
  planOfRaw,
} from "../billing/plan.js";
import { artifacts } from "../db/schema.js";
import type { Env } from "../env.js";
import type { AnswerTask } from "../runtime/assistant-answer.js";
import { runtimeStub } from "../runtime/do.js";
import { docsAvailable } from "../services/docs-available.js";
import { mutedSet } from "../services/inbox-mutes.js";
import { getUserWithEpoch } from "../services/users.js";
import {
  mintRequestCaller,
  type RequestCaller,
  requestCallerOf,
} from "./caller.js";
import { pageDb } from "./db.js";
import { distinctGranteeCountSql } from "./grants.js";
import { type PageProof, pageOf } from "./proof.js";
import { notSealedPageSql } from "./sealed.js";

// Read ownership, visibility, version and both direct and inherited shares
// in one statement. The action proof supplies the caller and page.
export async function assistantPrivateRecordPage(
  env: Env,
  proof: PageProof<"view" | "data.write" | "comments.write" | "publish">,
  expected?: DataDoc & { collection: string },
) {
  const id = pageOf(proof, proof.action);
  if (proof.sealed || proof.caller.kind !== "user") return false;
  const owner = proof.caller.user.id;
  const [row] = await pageDb(env)
    .select({ grants: distinctGranteeCountSql() })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.id, id),
        eq(artifacts.ownerId, owner),
        eq(artifacts.spaceId, owner),
        eq(artifacts.visibility, "private"),
        // A private attachment can inherit readers from its parent.
        eq(artifacts.attachmentOnly, 0),
        eq(artifacts.currentVersion, proof.artifact.currentVersion),
        eq(artifacts.capabilities, proof.artifact.capabilities),
        isNull(artifacts.deletedAt),
        notSealedPageSql(),
      ),
    )
    .limit(1);
  if (row?.grants !== 0) return false;
  if (!expected) return true;
  return (
    proof.action === "data.write" &&
    runtimeStub(env, id).matchesReviewedRecord(
      expected.collection,
      expected.id,
      "u:" + owner,
      expected,
    )
  );
}

/** Whole-page restores and native label undos use distinct proof actions. */
export function assistantRestoreTarget(
  proof: PageProof<"restore" | "publish">,
) {
  pageOf(proof, proof.action);
  return (
    proof.caller.kind === "user" &&
    privateRevisionTarget(proof.caller.user, proof, proof.action === "publish")
  );
}

/** A config turn started under another role must restart, including on promotion. */
export function sameConfigActor(original: RequestCaller, current: Member) {
  const start = requestCallerOf(original);
  return (
    start.kind === "user" &&
    !capOfCaller(start) &&
    !capOfCaller(callerOf(current)) &&
    start.user.id === current.id &&
    start.user.role === current.role
  );
}

export type HostedAiStatusFrame = {
  agentKey: string;
  threadId?: string;
  phase: string;
  label: string;
  model?: string;
  active: boolean;
};

/**
 * Loads the invoking user fresh from D1 inside an asynchronous Durable Object
 * turn and mints a RequestCaller scoped to their current permissions.
 *
 * Inside a DO, `ctx.props.BILLING` is absent so `billingActive(env)` is false;
 * on `HOSTED=1`, also reads the cached D1 plan (`PLAN_KEY` / `CHECK_KEY`),
 * attaches `PLAN` / `CAP = "plan"`, and fails closed if the plan is suspended
 * or read-only.
 *
 * Returns null if the user was deleted, deactivated, downgraded to guest,
 * became an outside user, or the install's plan is suspended/read-only.
 */
export async function mintHostedAiJobCaller(
  env: Env,
  userId: string,
  now = Date.now(),
): Promise<{
  user: Member;
  caller: RequestCaller;
  sessionEpoch: number;
} | null> {
  const row = await getUserWithEpoch(env, userId);
  if (!row) return null;
  const loaded = row.user;
  if (!isEligibleForHostedAi(env, loaded)) {
    return null;
  }
  let user = loaded;
  if (billingOn(env) && !billingActive(env)) {
    const row = await env.DB.prepare(
      `SELECT
        (SELECT value FROM settings WHERE key = '${PLAN_KEY}') AS plan,
        (SELECT value FROM settings WHERE key = '${CHECK_KEY}') AS "check",
        ${contactIdSql("?1")} AS contactId`,
    )
      .bind(configuredOwnerEmail(env))
      .first<{
        plan: string | null;
        check: string | null;
        contactId: string | null;
      }>();
    const plan = planOfRaw(env, row?.plan, row?.check, now, { gate: true });
    if (plan) {
      seedPlan(plan);
      user = withPlan(user, plan);
      if (plan.lock) {
        if (plan.lock.reason === "suspended" || plan.readOnly) {
          return null;
        }
        const existingCap = capOfCaller(callerOf(user));
        const isBillingContact =
          user.role === "owner" &&
          row?.contactId != null &&
          row.contactId === user.id;
        if (!existingCap && !isBillingContact) {
          user = withCap(user, "plan");
        }
      }
    }
  } else if (billingOn(env)) {
    const existingPlan = planOfMember(user);
    if (
      existingPlan &&
      (existingPlan.lock?.reason === "suspended" || existingPlan.readOnly)
    ) {
      return null;
    }
  }
  return {
    user,
    caller: mintRequestCaller(callerOf(user)),
    sessionEpoch: row.sessionEpoch,
  };
}

/** Check per-user membership independently of bus quotas, holds and delivery (#5360, #5586). */
export async function assistantFollowsThread(
  env: Env,
  proof: PageProof<"comments.write">,
  threadId: string,
  userId: string,
): Promise<boolean> {
  if (
    proof.caller.kind !== "user" ||
    proof.caller.user.id !== userId ||
    !isEligibleForHostedAi(env, proof.caller.user)
  ) {
    return false;
  }
  const artifactId = pageOf(proof, "comments.write");
  const rows = await runtimeStub(env, artifactId).commentsParticipants({
    threadIds: [threadId],
    openOnly: true,
  });
  const participants = new Map(rows).get(threadId) ?? [];
  const userHosted = participants.filter(
    (p) =>
      p.owner === userId &&
      (isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity)),
  );
  if (!userHosted.length) return false;
  const scopedKey = hostedAiParticipantKey(userId);
  const authoritative =
    userHosted.find((p) => p.key === scopedKey) ??
    userHosted.find((p) => isHostedAiAgentKey(p.key));
  if (authoritative?.removed) return false;
  const active = authoritative
    ? [authoritative]
    : userHosted.filter((p) => !p.removed);
  if (!active.length) return false;
  const { agents } = await mutedSet(env, userId);
  return (
    !agents.has(HOSTED_AI_IDENTITY_ID) &&
    !active.some((p) => p.identity && agents.has(p.identity.identityId))
  );
}

/**
 * Enqueues an asynchronous `@Assistant` comment-reply turn on the artifact's
 * existing `ArtifactRuntime` Durable Object so execution detaches cleanly from
 * the HTTP Worker's 30s `ctx.waitUntil` cap (#5246). Returns null when the DO
 * binding is unavailable (e.g. standalone unit tests).
 */
export function enqueueHostedAiCommentReply(
  env: Env,
  input: {
    artifactId: string;
    threadId: string;
    commentId?: string;
    userId: string;
    prompt: string;
  },
): Promise<{ queued: true; jobId: string }> | null {
  if (!env.ARTIFACT_RUNTIME) return null;
  return runtimeStub(env, input.artifactId).enqueueHostedAiCommentReply(input);
}

/**
 * Emits a hosted built-in agent live status frame over the artifact's `/events`
 * WebSocket channel, gated by an already-verified page proof (#5211).
 */
export async function broadcastAiStatus(
  env: Env,
  proof: PageProof<"comments.write">,
  status: HostedAiStatusFrame,
): Promise<void> {
  const artifactId = pageOf(proof, "comments.write");
  try {
    await runtimeStub(env, artifactId).broadcastAiStatus(status);
  } catch {
    // Best-effort live indicator; never fail an AI turn if no sockets are open.
  }
}

/**
 * Reads live collaborative Doc markdown from the DocRoom when bound and Docs
 * are available, gated by a verified `view` proof (#5211).
 */
export async function readLiveDocText(
  env: Env,
  proof: PageProof<"view">,
): Promise<string | null> {
  const rooms = env.DOC_ROOM;
  if (!rooms || !docsAvailable(env)) return null;
  const artifactId = pageOf(proof, "view");
  try {
    return await rooms.get(rooms.idFromName(artifactId)).markdown();
  } catch {
    return null;
  }
}

export async function pauseHostedAi(
  env: Env,
  proof: PageProof<"comments.write">,
  task: AnswerTask,
  prompt: string,
): Promise<boolean> {
  const id = pageOf(proof, "comments.write");
  if (
    proof.sealed ||
    proof.artifact.comments !== 1 ||
    proof.caller.kind !== "user" ||
    proof.caller.user.id !== task.userId
  )
    return false;
  return runtimeStub(env, id).pauseHostedAi(task, prompt);
}
