import type { Member } from "@oa/shared";
import { callerOf } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { runtimeStub } from "../runtime/do.js";
import { docsAvailable } from "../services/docs-available.js";
import { isOutsideUser } from "../services/mention-guards.js";
import { getUser } from "../services/users.js";
import { mintRequestCaller, type RequestCaller } from "./caller.js";
import { type PageProof, pageOf } from "./proof.js";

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
 * Returns null if the user was deleted, deactivated, downgraded to guest, or
 * became an outside user (fail closed).
 */
export async function mintHostedAiJobCaller(
  env: Env,
  userId: string,
): Promise<{ user: Member; caller: RequestCaller } | null> {
  const user = await getUser(env, userId);
  if (!user || isGuestRole(user.role) || isOutsideUser(env, user)) {
    return null;
  }
  return { user, caller: mintRequestCaller(callerOf(user)) };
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
