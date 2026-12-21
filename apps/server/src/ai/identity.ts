import {
  type ArtifactAgent,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_ATTRIBUTION_PRODUCT,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  HOSTED_AI_IDENTITY_NAMESPACE,
  HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT,
  type Member,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { isGuestUser, isOutsideUser } from "../services/mention-guards.js";

/** Maps known Workers AI model IDs to their server-verified display attribution. */
export function hostedAiAttributionLabel(
  model: string = HOSTED_AI_DEFAULT_MODEL,
  hosted = true,
): string {
  if (model === HOSTED_AI_DEFAULT_MODEL) {
    return hosted
      ? HOSTED_AI_ATTRIBUTION_PRODUCT
      : HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT;
  }
  const short = model.split("/").pop() || model;
  return `${hosted ? "Hosted" : "Self-hosted"} · ${short}`;
}

/** Server-verified attribution for every comment, Ask, doc edit, and revision authored by the hosted agent. */
export function hostedAiAgentAttr(
  model: string = HOSTED_AI_DEFAULT_MODEL,
): AgentAttr {
  return {
    name: HOSTED_AI_AGENT_NAME,
    version: model,
    hosted: true,
    model,
    identity: {
      identityId: HOSTED_AI_IDENTITY_ID,
      namespace: HOSTED_AI_IDENTITY_NAMESPACE,
      name: HOSTED_AI_AGENT_NAME,
      kind: HOSTED_AI_IDENTITY_KIND,
    },
  };
}

/** Prefix for per-user hosted @Assistant participant storage keys (#5586). */
export const HOSTED_AI_PARTICIPANT_KEY_PREFIX =
  `${HOSTED_AI_AGENT_KEY}:` as const;

/** Per-user storage key for hosted @Assistant thread participation (#5586). */
export function hostedAiParticipantKey(userId: string): string {
  return `${HOSTED_AI_PARTICIPANT_KEY_PREFIX}${userId}`;
}

/** True when `key` identifies the canonical built-in hosted agent (`hosted:assistant`). */
export function isHostedAiAgentKey(key: string): boolean {
  return key === HOSTED_AI_AGENT_KEY;
}

/**
 * True when `key` identifies a hosted @Assistant participant storage row
 * (either the legacy canonical `"hosted:assistant"` or per-user
 * `"hosted:assistant:<userId>"`).
 */
export function isHostedAiParticipantKey(key: string): boolean {
  return (
    key === HOSTED_AI_AGENT_KEY ||
    key.startsWith(HOSTED_AI_PARTICIPANT_KEY_PREFIX)
  );
}

/**
 * Whether `user` is an eligible billed/team member for built-in `@Assistant`:
 * active team role, not a guest, not an outside member, and `canConnect(user)`
 * (blocks restricted manual/synced members and suspended accounts) (#5586).
 */
export function isEligibleForHostedAi(
  env: Env,
  user: Member | null | undefined,
): user is Member {
  return (
    !!user &&
    !isGuestUser(user) &&
    !isOutsideUser(env, user) &&
    canConnect(user)
  );
}

/** True when an agent identity record belongs to the server-verified hosted agent. */
export function isHostedAiIdentity(
  identity: { kind?: string; identityId?: string } | null | undefined,
): boolean {
  return (
    identity?.kind === HOSTED_AI_IDENTITY_KIND ||
    identity?.identityId === HOSTED_AI_IDENTITY_ID
  );
}

/** Roster entry exposed by `GET /api/v1/artifacts/:id/agents` when `agents.hosted_ai` is ON. */
export function hostedAiRosterEntry(
  model: string = HOSTED_AI_DEFAULT_MODEL,
  hosted = true,
): ArtifactAgent {
  return {
    key: HOSTED_AI_AGENT_KEY,
    name: HOSTED_AI_AGENT_NAME,
    online: true,
    state: "online",
    hosted: true,
    product: hostedAiAttributionLabel(model, hosted),
    model,
    lastActiveAt: null,
    machine: null,
    folder: null,
    startedAt: null,
    owner: null,
    askState: "listening",
  };
}

/** Fail-closed evaluation of Quonfig `agents.hosted_ai` (allowStale: false). */
export async function isHostedAiEnabled(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
  return flags[HOSTED_AI_FLAG] === true;
}

const AT_ASSISTANT_RE = /(?:^|[\s([{"'])@assistant(?=$|[\s.,!?;:)\]}"'])/i;

/** True when a comment body explicitly mentions `@Assistant`. */
export function bodyMentionsHostedAi(body: string): boolean {
  return AT_ASSISTANT_RE.test(body);
}
