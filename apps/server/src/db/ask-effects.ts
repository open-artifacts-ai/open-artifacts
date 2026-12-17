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

const ADOPT_LEGACY = `insert into ask_effects
    (id,ask_ref,kind,actor_id,ask_artifact_id,target_artifact_id,confirm_option_id,cancel_option_id,
     payload_json,status,expires_at,created_at,decided_at)
    select id,'artifact:' || ask_artifact_id || ':' || thread_id || ':' || comment_id,
           kind,actor_id,ask_artifact_id,target_artifact_id,confirm_option_id,cancel_option_id,
           payload_json,status,expires_at,created_at,decided_at
      from legacy_ask_effects`;

// Picks go through lookupEffect. Supersession and withdrawal can happen
// before the first pick, so adopt pending rows in the same D1 batch.
export function adoptPendingMemoryEffects(db: D1Database, artifactId: string) {
  return db
    .prepare(`${ADOPT_LEGACY}
    where kind='memory_always_on' and target_artifact_id=? and status='pending'
    on conflict(ask_ref) do nothing`)
    .bind(artifactId);
}

/** A rolling upgrade can leave old-worker cards even after the migration.
 * Adopt once by exact coordinates. A concurrent adopter cannot reset a decision. */
export async function lookupEffect(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
) {
  const ref = askRef(artifactId, threadId, commentId);
  const existing = await readEffect(env, ref);
  if (existing) return existing;
  const legacy = await env.DB.prepare(`select id from legacy_ask_effects
    where ask_artifact_id=? and thread_id=? and comment_id=?`)
    .bind(artifactId, threadId, commentId)
    .first();
  if (!legacy) return null;
  await env.DB.prepare(`${ADOPT_LEGACY}
    where ask_artifact_id=? and thread_id=? and comment_id=?
    on conflict(ask_ref) do nothing`)
    .bind(artifactId, threadId, commentId)
    .run();
  return readEffect(env, ref);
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
