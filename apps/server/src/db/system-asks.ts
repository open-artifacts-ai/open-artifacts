import { newId } from "@oa/shared";
import type { Env } from "../env.js";
import { EFFECT_COLUMNS, type EffectRow } from "./ask-effects.js";

// A system card *is* an effect with no host. No shadow thread, dummy artifact,
// second copy of the answer or polymorphic FK on artifact_asks.
export const systemRef = (id: string) => `system:${id}`;

export type SystemRow = EffectRow & {
  askArtifactId: null;
  expiresAt: number;
  cancelOptionId: string;
};

// Limit the number of page access checks needed to open one Inbox.
export const MAX_PENDING_REVISIONS = 3;

export function insertSystemAsks(
  env: Env,
  rows: SystemRow[],
  afterInsert = false,
) {
  // One bounded statement, including when a member first opens their inbox
  // with pre-upgrade proposals. A losing writer never resets an answer.
  // One open request per action and target. The insert and the duplicate check must be
  // atomic when separate turns propose the same action concurrently.
  const dedupe =
    rows.length === 1 &&
    (rows[0]?.kind === "assistant_memory_forget" ||
      rows[0]?.kind === "assistant_version_restore" ||
      rows[0]?.kind === "assistant_design_undo" ||
      rows[0]?.kind === "assistant_watch" ||
      rows[0]?.kind === "assistant_access" ||
      rows[0]?.kind === "assistant_trash" ||
      rows[0]?.kind === "assistant_signature" ||
      rows[0]?.kind === "assistant_attachment" ||
      rows[0]?.kind === "assistant_ask_change" ||
      rows[0]?.kind === "assistant_record_delete")
      ? `and not exists (select 1 from ask_effects prev where prev.kind=json_extract(?1,'$[0].kind')
    and prev.actor_id=json_extract(?1,'$[0].actorId')
    and (prev.target_artifact_id=json_extract(?1,'$[0].targetArtifactId')
      or (prev.kind='assistant_access' and json_extract(prev.payload_json,'$.target.page.id')=
        json_extract(json_extract(?1,'$[0].payloadJson'),'$.target.page.id'))
      or (prev.kind='assistant_trash' and json_extract(prev.payload_json,'$.target.id')=
        json_extract(json_extract(?1,'$[0].payloadJson'),'$.target.id')))
    and prev.status='pending' and prev.expires_at>cast(unixepoch('subsec')*1000 as integer))`
      : "";
  const bound =
    rows.length === 1 &&
    (rows[0]?.kind === "assistant_version_restore" ||
      rows[0]?.kind === "assistant_design_undo" ||
      rows[0]?.kind === "assistant_watch" ||
      rows[0]?.kind === "assistant_access" ||
      rows[0]?.kind === "assistant_trash" ||
      rows[0]?.kind === "assistant_signature" ||
      rows[0]?.kind === "assistant_attachment" ||
      rows[0]?.kind === "assistant_ask_change" ||
      rows[0]?.kind === "assistant_record_delete")
      ? `and not exists (select 1 from ask_effects active where active.kind in ('assistant_version_restore','assistant_design_undo','assistant_record_delete','assistant_ask_change','assistant_attachment','assistant_signature','assistant_access','assistant_watch','assistant_trash')
      and active.actor_id=json_extract(?1,'$[0].actorId') and active.status='pending'
      and active.expires_at>cast(unixepoch('subsec')*1000 as integer)
      limit 1 offset ${MAX_PENDING_REVISIONS - 1})`
      : "";
  return env.DB.prepare(`insert into ask_effects
    (id,ask_ref,kind,actor_id,target_artifact_id,confirm_option_id,cancel_option_id,
     payload_json,expires_at,created_at)
    select value->>'$.id',value->>'$.askRef',value->>'$.kind',value->>'$.actorId',
      value->>'$.targetArtifactId',value->>'$.confirmOptionId',value->>'$.cancelOptionId',
      value->>'$.payloadJson',value->>'$.expiresAt',value->>'$.createdAt'
    from json_each(?1) where ${afterInsert ? "changes()>0" : "true"} ${dedupe} ${bound} on conflict(ask_ref) do nothing`).bind(
    JSON.stringify(rows),
  );
}

export async function systemRows(env: Env, actorId: string, ids: string[]) {
  if (!ids.length) return new Map<string, SystemRow>();
  const { results } =
    await env.DB.prepare(`select ${EFFECT_COLUMNS} from ask_effects
    where actor_id=?1 and ask_artifact_id is null and expires_at is not null
      and cancel_option_id is not null and ask_ref='system:' || id
      and id in (select value from json_each(?2))`)
      .bind(actorId, JSON.stringify(ids))
      .all<SystemRow>();
  return new Map(results.map((row) => [row.id, row]));
}

/** Pending, unexpired system cards of one kind for a single actor (#5431). */
export async function pendingSystemRowsByKind(
  env: Env,
  actorId: string,
  kind: SystemRow["kind"],
  now: number,
  limit = 100,
): Promise<SystemRow[]> {
  const { results } = await env.DB.prepare(
    `select ${EFFECT_COLUMNS} from ask_effects
     where actor_id=?1 and ask_artifact_id is null and kind=?2
       and status='pending' and result_json is null
       and expires_at is not null and expires_at>?3
       and cancel_option_id is not null and ask_ref='system:' || id
     order by created_at desc limit ?4`,
  )
    .bind(actorId, kind, now, limit)
    .all<SystemRow>();
  return results;
}

/** Only an unchanged, unexpired, unanswered system card may be reserved. A
 * crashed worker cannot orphan it forever. Domain CAS guards remain in force. */
export async function reserveSystemAnswer(
  env: Env,
  row: SystemRow,
  now: number,
) {
  const token = newId();
  const claim =
    await env.DB.prepare(`update ask_effects set claim_token=?1, claim_until=?2
    where id=?3 and ask_ref=?4 and actor_id=?5 and ask_artifact_id is null and kind=?6
      and payload_json=?7 and confirm_option_id=?8 and cancel_option_id=?9
      and require_unedited=1 and expires_at=?10 and expires_at>?11
      and created_at=?12 and target_artifact_id is ?13
      and status='pending' and result_json is null and coalesce(claim_until,0)<=?11`)
      .bind(
        token,
        now + 120_000,
        row.id,
        row.askRef,
        row.actorId,
        row.kind,
        row.payloadJson,
        row.confirmOptionId,
        row.cancelOptionId,
        row.expiresAt,
        now,
        row.createdAt,
        row.targetArtifactId,
      )
      .run();
  return claim.meta.changes ? token : null;
}

export async function finishSystemAnswer(
  env: Env,
  row: SystemRow,
  token: string,
  receipt?: {
    optionId: string;
    intent: string;
    result: Record<string, unknown>;
  },
) {
  // On failure or deferral release only our own lock. The option and its
  // receipt become visible together, even across a lost HTTP response.
  return env.DB.prepare(`update ask_effects set claim_token=null,claim_until=null,
    status=?1,result_json=?2,decided_at=?3
    where id=?4 and claim_token=?5 and status='pending' and result_json is null
      and ask_ref=?6 and actor_id=?7 and kind=?8 and payload_json=?9
      and ask_artifact_id is null and target_artifact_id is ?10 and require_unedited=1
      and expires_at=?11 and created_at=?12 and confirm_option_id=?13 and cancel_option_id=?14`)
    .bind(
      receipt
        ? receipt.optionId === row.confirmOptionId
          ? "committed"
          : "cancelled"
        : "pending",
      receipt ? JSON.stringify(receipt) : null,
      receipt ? Date.now() : null,
      row.id,
      token,
      row.askRef,
      row.actorId,
      row.kind,
      row.payloadJson,
      row.targetArtifactId,
      row.expiresAt,
      row.createdAt,
      row.confirmOptionId,
      row.cancelOptionId,
    )
    .run();
}

/** Reads and picks already enforce expiry. One nightly statement removes
 * expired cards after their domain's retry window, including abandoned ones.
 * Never touch page effects or a worker's active reservation. */
export function sweepSystemAsks(env: Env, now: number) {
  const hour = 3_600_000;
  return env.DB.prepare(`delete from ask_effects where id in (
     select id from ask_effects where ask_artifact_id is null
     and ask_ref='system:'||id and coalesce(claim_until,0)<=?5 and expires_at<=?1
     and expires_at<=case kind when 'stream_key_mint' then ?1
       when 'bus_reach_link' then ?2 when 'bus_role_handover' then ?3
       when 'assistant_memory_forget' then ?2 when 'assistant_version_restore' then ?2 when 'assistant_design_undo' then ?2 when 'assistant_record_delete' then ?2 when 'assistant_ask_change' then ?2 when 'assistant_attachment' then ?2 when 'assistant_signature' then ?2 when 'assistant_watch' then ?2 when 'assistant_access' then ?2 when 'assistant_trash' then ?2
       when 'instance_config_change' then ?3
       when 'held_agent_request' then ?4 end
     order by expires_at limit 1000)`)
    .bind(
      now - hour,
      now - 24 * hour,
      now - 7 * 24 * hour,
      now - 30 * 24 * hour,
      now,
    )
    .run();
}

// Consume approval before invoking the handler. A lost response cannot
// reopen the Ask. Only this invocation can replace its initial receipt.
export async function beginPrivateEffect(
  env: Env,
  row: SystemRow,
  token: string,
  intent: string,
) {
  const receipt = {
    optionId: row.confirmOptionId,
    intent,
    result: { state: "applying" },
  };
  const saved = await finishSystemAnswer(env, row, token, receipt);
  if (!saved.meta.changes) return null;
  return async (
    state: "completed" | "changed" | "unknown" | "failed",
    version?: number,
    purgeAt?: string,
  ) => {
    const done = await env.DB.prepare(`update ask_effects set result_json=?1
      where id=?2 and actor_id=?3 and ask_ref=?4 and kind=?5 and payload_json=?6
      and status='committed' and result_json=?7`)
      .bind(
        JSON.stringify({ ...receipt, result: { state, version, purgeAt } }),
        row.id,
        row.actorId,
        row.askRef,
        row.kind,
        row.payloadJson,
        JSON.stringify(receipt),
      )
      .run();
    return !!done.meta.changes;
  };
}
