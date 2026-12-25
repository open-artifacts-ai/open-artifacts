import type { Env } from "../env.js";
import type { askEffects } from "./schema.js";

export const MOVE_CONFIRM = "confirm_folder_move_";
export const MOVE_CANCEL = "cancel_folder_move";
export const SEND_PREFIX = "send_signing_invites_";
export const KEEP_UNSENT = "keep_unsent";

export function askRef(
  artifactId: string,
  threadId: string,
  commentId: string,
) {
  return `artifact:${artifactId}:${threadId}:${commentId}`;
}

export type EffectRow = Omit<
  typeof askEffects.$inferSelect,
  "requireUnedited" | "claimToken" | "claimUntil"
> & { requireUnedited: number };

export const EFFECT_COLUMNS = `id,ask_ref as askRef,kind,actor_id as actorId,
      ask_artifact_id as askArtifactId,target_artifact_id as targetArtifactId,
      confirm_option_id as confirmOptionId,cancel_option_id as cancelOptionId,
      require_unedited as requireUnedited,payload_json as payloadJson,
      status,result_json as resultJson,expires_at as expiresAt,created_at as createdAt,decided_at as decidedAt`;

export function readEffect(env: Env, ref: string) {
  return env.DB.prepare(
    `select ${EFFECT_COLUMNS} from ask_effects where ask_ref=?`,
  )
    .bind(ref)
    .first<EffectRow>();
}

/** Looks up a server-executed page Ask binding by exact card coordinates. */
export function lookupEffect(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
) {
  return readEffect(env, askRef(artifactId, threadId, commentId));
}

// Expire under the same pending-state guard as the domain mutations. On
// creation sweep older previews via the expiry index. At pick time use the PK.
export function expireEffects(env: Env, now: number, id?: string) {
  return id === undefined
    ? env.DB.prepare(
        `update ask_effects set status='expired', decided_at=?1,claim_token=null,claim_until=null
        where status='pending' and expires_at<=?1 and coalesce(claim_until,0)<=?1`,
      ).bind(now)
    : env.DB.prepare(
        "update ask_effects set status='expired', decided_at=?1,claim_token=null,claim_until=null where id=?2 and status='pending' and expires_at<=?1 and coalesce(claim_until,0)<=?1",
      ).bind(now, id);
}

export async function saveEffectResult(
  env: Env,
  id: string,
  status: "committed" | "cancelled",
  optionId: string,
  result: Record<string, unknown>,
) {
  const written =
    await env.DB.prepare(`update ask_effects set status=?1,result_json=?2,decided_at=coalesce(decided_at,?3)
    where id=?4 and status in ('pending',?1) and result_json is null`)
      .bind(status, JSON.stringify({ optionId, result }), Date.now(), id)
      .run();
  return written.meta.changes > 0;
}
