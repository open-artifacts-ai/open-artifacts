import type { Member } from "@oa/shared";
import { callerOf } from "../auth/authz.js";
import { askRef } from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { MemoryWriteGuard } from "../mcp/memory-auth.js";
import { MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS } from "../mcp/memory-instructions.js";
import { softDelete } from "../services/artifacts.js";
import { mintRequestCaller } from "./caller.js";
import {
  alwaysOnOtherScope,
  alwaysOnReserveChars,
  alwaysOnScopeTotals,
  EFFECTIVE_ALWAYS_ON_SQL,
  liveMemoryMemberGuard,
} from "./memory.js";
import { sealedRaw } from "./sealed.js";

// #1218: D1 persistence for always-on rule confirmation Ask card proposals
// (Leo's decision La72ZFBH7y8rU2RR: confirm-card).

export const MEMORY_ALWAYS_ON_CONFIRM_PREFIX = "confirm_memory_always_on_";
export const MEMORY_ALWAYS_ON_REJECT_PREFIX = "reject_memory_always_on_";
export const MEMORY_ALWAYS_ON_DISCARD_PREFIX = "discard_memory_always_on_";

/**
 * True iff `proposal` is an already-discarded v1 draft owned by `userId` and
 * `optionId` matches its exact discard option id. Used to allow idempotent
 * HTTP 200 completion when retrying an owner v1 discard after the first discard
 * already trashed the draft.
 */
export function isDiscardedV1ProposalOption(
  proposal: MemoryAlwaysOnProposalRow | null,
  userId: string,
  optionId: string,
): boolean {
  return (
    proposal !== null &&
    proposal.userId === userId &&
    proposal.status === "discarded" &&
    proposal.version === 1 &&
    proposal.discardedArtifact === 1 &&
    optionId === `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${proposal.id}`
  );
}

export type MemoryAlwaysOnProposalRow = {
  id: string;
  userId: string;
  artifactId: string;
  version: number;
  title: string;
  proposedSummary: string | null;
  priorSummary: string | null;
  askArtifactId: string;
  threadId: string;
  commentId: string;
  status: "pending" | "confirmed" | "rejected" | "discarded";
  discardedArtifact: number | null;
  revertedVersion: number | null;
  createdAt: number;
  decidedAt: number | null;
};

const MEMORY_STATUS_SQL = `case when status = 'pending' then 'pending'
  when status = 'committed' then 'confirmed'
  when json_extract(payload_json,'$.discard') = 1 then 'discarded'
  else 'rejected' end`;

const PROPOSAL_COLS = `id, actor_id as userId, target_artifact_id as artifactId,
  json_extract(payload_json,'$.version') as version,
  json_extract(payload_json,'$.title') as title,
  json_extract(payload_json,'$.proposedSummary') as proposedSummary,
  json_extract(payload_json,'$.priorSummary') as priorSummary,
  ask_artifact_id as askArtifactId,
  json_extract(payload_json,'$.threadId') as threadId,
  json_extract(payload_json,'$.commentId') as commentId,
  ${MEMORY_STATUS_SQL} as status,
  json_extract(payload_json,'$.discardedArtifact') as discardedArtifact,
  json_extract(payload_json,'$.revertedVersion') as revertedVersion,
  created_at as createdAt, decided_at as decidedAt`;

/**
 * Records a new server-authored Ask card binding for an always-on memory rule,
 * atomically verifying in SQL that the member + write credential are still live
 * and that the memory item is still live, sealed, at `row.version`, and (when
 * provided) still titled `row.title` with description `row.proposedSummary`.
 */
export async function recordMemoryAlwaysOnProposal(
  env: Env,
  row: {
    id: string;
    userId: string;
    artifactId: string;
    version: number;
    title?: string;
    proposedSummary?: string | null;
    priorSummary?: string | null;
    askArtifactId: string;
    threadId: string;
    commentId: string;
    createdAt: number;
  },
  opts?: { writeGuard?: MemoryWriteGuard },
): Promise<void> {
  const guard = liveMemoryMemberGuard(env, row.userId, opts?.writeGuard, {
    requireCreate: true,
  });
  if (guard.beforeCommit) await guard.beforeCommit();
  const titleMatch = row.title !== undefined ? ` and a.title = ?` : "";
  const titleArgs = row.title !== undefined ? [row.title] : [];
  const descMatch =
    row.proposedSummary !== undefined ? ` and a.description is ?` : "";
  const descArgs =
    row.proposedSummary !== undefined ? [row.proposedSummary] : [];
  const liveItem = `exists (select 1 from artifacts a where a.id = ? and a.space_id = ? and ${sealedRaw("a")} and a.deleted_at is null and a.current_version = ?${titleMatch}${descMatch})`;
  const results = await env.DB.batch([
    // Supersede any older pending proposal on the same memory item only if this write is still valid.
    env.DB.prepare(
      `update ask_effects
          set status = 'cancelled', decided_at = ?
        where kind = 'memory_always_on' and target_artifact_id = ? and actor_id = ? and status = 'pending'
          and ${liveItem} and (${guard.sql})`,
    ).bind(
      row.createdAt,
      row.artifactId,
      row.userId,
      row.artifactId,
      row.userId,
      row.version,
      ...titleArgs,
      ...descArgs,
      ...guard.params,
    ),
    env.DB.prepare(
      `insert into ask_effects
         (id, actor_id, kind, ask_ref, ask_artifact_id, target_artifact_id, confirm_option_id, cancel_option_id, payload_json, created_at)
       select ?, ?, 'memory_always_on', ?, ?, a.id, ?, ?,
              json_object('artifactId',a.id,'version',a.current_version,'title',a.title,
                'proposedSummary',?,'priorSummary',?,'askArtifactId',?,'threadId',?,'commentId',?),
              ?
         from artifacts a
        where a.id = ? and a.space_id = ? and ${sealedRaw("a")} and a.deleted_at is null
          and a.current_version = ?${titleMatch}${descMatch}
          and (${guard.sql})`,
    ).bind(
      row.id,
      row.userId,
      askRef(row.askArtifactId, row.threadId, row.commentId),
      row.askArtifactId,
      MEMORY_ALWAYS_ON_CONFIRM_PREFIX + row.id,
      MEMORY_ALWAYS_ON_REJECT_PREFIX + row.id,
      row.proposedSummary ?? null,
      row.priorSummary ?? null,
      row.askArtifactId,
      row.threadId,
      row.commentId,
      row.createdAt,
      row.artifactId,
      row.userId,
      row.version,
      ...titleArgs,
      ...descArgs,
      ...guard.params,
    ),
  ]);
  if ((results[1]?.meta?.changes ?? 0) === 0) {
    const guardOk = await env.DB.prepare(`select 1 as ok where (${guard.sql})`)
      .bind(...guard.params)
      .first<{ ok: number }>();
    if (!guardOk) {
      throw new ApiError(
        "unauthorized",
        "Your memory write credential or membership is no longer valid.",
      );
    }
    throw new ApiError(
      "conflict",
      "This memory item changed before the always-on confirmation card could be recorded.",
    );
  }
}

/**
 * Rolls back a pre-recorded pending always-on proposal row if posting the Ask
 * card to the Durable Object failed. Only deletes rows still in `'pending'`
 * state so an already-decided proposal is never touched.
 */
export async function deletePendingMemoryAlwaysOnProposal(
  env: Env,
  proposalId: string,
  userId: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `delete from ask_effects
      where kind='memory_always_on' and id = ?1 and actor_id = ?2 and status = 'pending'`,
  )
    .bind(proposalId, userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** Finds a bound always-on proposal by its Ask card coordinates. */
export async function findMemoryAlwaysOnProposalByCard(
  env: Env,
  askArtifactId: string,
  threadId: string,
  commentId: string,
): Promise<MemoryAlwaysOnProposalRow | null> {
  return await env.DB.prepare(
    `select ${PROPOSAL_COLS}
       from ask_effects
      where kind = 'memory_always_on' and ask_ref = ?1`,
  )
    .bind(askRef(askArtifactId, threadId, commentId))
    .first<MemoryAlwaysOnProposalRow>();
}

/** #4478: the newest still-pending proposal on one of the owner's memories, if any. */
export async function findPendingMemoryAlwaysOnProposal(
  env: Env,
  userId: string,
  artifactId: string,
): Promise<MemoryAlwaysOnProposalRow | null> {
  return await env.DB.prepare(
    `select ${PROPOSAL_COLS}
       from ask_effects
      where kind = 'memory_always_on' and target_artifact_id = ?1 and actor_id = ?2 and status = 'pending'
      order by created_at desc, id desc limit 1`,
  )
    .bind(artifactId, userId)
    .first<MemoryAlwaysOnProposalRow>();
}

/** The Ask card a superseded always-on proposal was bound to (#4354). */
export type MemoryAlwaysOnCardRef = {
  proposalId: string;
  userId: string;
  askArtifactId: string;
  threadId: string;
  commentId: string;
};

/**
 * #4354: the proposals on `artifactId` that one write rejected: every writer
 * that supersedes pending proposals (an edit through save_memory, a new
 * proposal, a dashboard rename or restore, forget) stamps `decided_at` with its
 * own batch time, so this finds exactly the cards that write left stale.
 */
export async function listRejectedMemoryAlwaysOnCards(
  env: Env,
  artifactId: string,
  decidedAt: number,
): Promise<MemoryAlwaysOnCardRef[]> {
  const res = await env.DB.prepare(
    `select id as proposalId, actor_id as userId, ask_artifact_id as askArtifactId,
            json_extract(payload_json,'$.threadId') as threadId,
            json_extract(payload_json,'$.commentId') as commentId
       from ask_effects
      where kind = 'memory_always_on'
        and target_artifact_id = ?1
        and status = 'cancelled'
        and coalesce(json_extract(payload_json,'$.discard'), 0) <> 1
        and decided_at = ?2`,
  )
    .bind(artifactId, decidedAt)
    .all<MemoryAlwaysOnCardRef>();
  return res.results ?? [];
}

/**
 * Atomically confirms a pending always-on proposal, turning `memory_meta.always_on = 1`
 * and binding `always_on_version = proposal.version` and `always_on_title = proposal.title`
 * only if the memory item is still live, sealed, owned by the user, still at
 * `proposal.version`, AND still titled `proposal.title` — enforced ATOMICALLY
 * inside the UPDATE/INSERT SQL so a race or dashboard rename/restore can NEVER
 * activate wording the owner never approved. Enforces the workspace's
 * effective Always-on limit (`opts.maxBlockChars`, #4336; default
 * `MEMORY_LIMITS.alwaysOnChars`) by demoting the coldest existing always-on
 * entries if needed (never truncating a rule). When the existing rules alone
 * are already over the limit (it was lowered below usage), the confirmation
 * is refused instead: existing rules stay intact until trimmed or the limit
 * is raised.
 */
export async function confirmMemoryAlwaysOnProposal(
  env: Env,
  proposal: MemoryAlwaysOnProposalRow,
  now = Date.now(),
  opts: { maxBlockChars?: number } = {},
): Promise<{ artifactId: string; version: number; demotedIds: string[] }> {
  const maxBlockChars = opts.maxBlockChars ?? MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS;
  // page-read-ok: own-rows the owner's own sealed memory item, its current version, TTL, and live effective always-on status
  const item = await env.DB.prepare(
    `select a.id as id, a.title as title, a.current_version as version, v.manifest as manifest,
            a.folder_id as folderId,
            mm.expires_at as expiresAt,
            case when ${EFFECTIVE_ALWAYS_ON_SQL} then 1 else 0 end as effectiveAlwaysOn
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
       left join memory_meta mm on mm.artifact_id = a.id
      where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
  )
    .bind(proposal.artifactId, proposal.userId)
    .first<{
      id: string;
      title: string;
      version: number;
      manifest: string;
      folderId: string | null;
      expiresAt: number | null;
      effectiveAlwaysOn: number;
    }>();

  if (!item) {
    throw new ApiError(
      "not_found",
      "This memory item no longer exists, so it cannot be made always-on.",
    );
  }
  if (item.version !== proposal.version || item.title !== proposal.title) {
    throw new ApiError(
      "version_conflict",
      `This memory item changed (now version ${item.version}, proposed at version ${proposal.version}). Save again with alwaysOn: true to confirm the latest text.`,
      { currentVersion: item.version, proposedVersion: proposal.version },
    );
  }
  if (item.expiresAt !== null && item.expiresAt <= now) {
    throw new ApiError(
      "conflict",
      "This memory item has expired, so it cannot be made always-on.",
    );
  }

  // Idempotent reconciliation: if D1 already recorded activation for this exact
  // proposal/commentId (e.g. a retry after a transient DO commentsAnswer failure),
  // return success without re-running demotions or throwing conflict.
  if (proposal.status === "confirmed") {
    if (item.effectiveAlwaysOn === 1) {
      return {
        artifactId: proposal.artifactId,
        version: proposal.version,
        demotedIds: [],
      };
    }
    throw new ApiError(
      "conflict",
      "This always-on memory proposal has already been decided.",
    );
  }
  if (proposal.status === "rejected" || proposal.status === "discarded") {
    throw new ApiError(
      "conflict",
      "This always-on memory proposal has already been decided.",
    );
  }

  const candidateLen = await renderedLineLength(env, item.title, item.manifest);
  if (candidateLen > maxBlockChars) {
    throw new ApiError(
      "too_large",
      `This always-on rule is ${candidateLen} characters; the limit is ${maxBlockChars}.`,
      { chars: candidateLen, limit: maxBlockChars },
    );
  }

  // #4446 one budget per session: a session loads Global Always-on first, then
  // the one matching project's, and never more than `maxBlockChars` in total.
  // So a rule in a scope fits only beside the rules that load with it: a Global
  // rule beside the largest project, a project rule beside Global. Only the
  // rules in the candidate's own folder can be demoted (and only for Global,
  // as before); a project rule that does not fit is refused, never made room
  // for by demoting. `reserve` is what the other scope keeps free.
  // page-read-ok: own-rows the owner's own active always-on memory items
  const { results: active } = await env.DB.prepare(
    `select a.id as id, a.title as title, a.created_at as createdAt,
            coalesce(mm.last_used_at, 0) as lastUsedAt,
            coalesce(mm.hit_count, 0) as hitCount,
            v.manifest as manifest
       from artifacts a
       join memory_meta mm on mm.artifact_id = a.id
       join versions v on v.artifact_id = a.id and v.version = a.current_version
      where a.space_id = ?1 and ${sealedRaw("a")} and a.deleted_at is null
        and ${EFFECTIVE_ALWAYS_ON_SQL} and a.id <> ?2
        and a.folder_id is ?4
        and (mm.expires_at is null or mm.expires_at > ?3)`,
  )
    .bind(proposal.userId, proposal.artifactId, now, item.folderId)
    .all<{
      id: string;
      title: string;
      createdAt: number;
      lastUsedAt: number;
      hitCount: number;
      manifest: string;
    }>();

  const totals = await alwaysOnScopeTotals(env, proposal.userId, {
    excludeArtifactId: proposal.artifactId,
    now,
  });
  const isGlobalScope = item.folderId === totals.rootId;
  const reserve = alwaysOnReserveChars(
    alwaysOnOtherScope(totals, item.folderId ?? ""),
  );
  const otherScopeName = isGlobalScope ? "your largest project's" : "Global";

  const activeLens = await Promise.all(
    active.map(async (row) => ({
      id: row.id,
      lastUsedAt: row.lastUsedAt,
      hitCount: row.hitCount,
      createdAt: row.createdAt,
      len: await renderedLineLength(env, row.title, row.manifest),
    })),
  );
  // Sort hottest first; keep as many hot items as fit alongside the newly confirmed item.
  activeLens.sort(
    (a, b) =>
      b.lastUsedAt - a.lastUsedAt ||
      b.hitCount - a.hitCount ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  );

  // #4336: over the limit already (lowered below usage): never demote existing
  // rules to make room; refuse until trimmed or the limit is raised.
  const existingChars = activeLens.reduce(
    (sum, row, idx) => sum + row.len + (idx > 0 ? 1 : 0),
    0,
  );
  const existingSessionChars =
    existingChars + (existingChars > 0 && !isGlobalScope ? reserve : 0);
  if (existingSessionChars > maxBlockChars) {
    throw new ApiError(
      "memory_full",
      `Always-on memory is already ${existingSessionChars} of ${maxBlockChars} characters. Trim an existing always-on rule or raise the limit in Settings > Experimental first.`,
      { totalChars: existingSessionChars, limit: maxBlockChars, overCap: true },
    );
  }

  let usedChars = candidateLen;
  const demotedIds: string[] = [];
  for (const row of activeLens) {
    if (
      usedChars + 1 + row.len <=
      maxBlockChars - (isGlobalScope ? 0 : reserve)
    ) {
      usedChars += 1 + row.len;
    } else {
      demotedIds.push(row.id);
    }
  }
  // Global keeps its demote rule (coldest rules drop to L1) but never to make
  // room for a project; a project rule is refused instead of demoting anything.
  if (
    (!isGlobalScope && demotedIds.length > 0) ||
    usedChars + reserve > maxBlockChars
  ) {
    const total = usedChars + reserve;
    throw new ApiError(
      "memory_full",
      `Always-on memory would be ${total} of ${maxBlockChars} characters, because a session loads Global rules and one project's rules together. Trim ${otherScopeName} or this scope's Always-on rules first.`,
      { totalChars: total, limit: maxBlockChars },
    );
  }

  // Enforce BOTH exact wording (`a.current_version = p.version AND a.title = p.title`),
  // live SQLite expiry (`mm_cand.expires_at > cast(round(unixepoch('subsec') * 1000) as integer)` —
  // never a stale JS timestamp captured before R2 reads), AND the MEMORY_LIMITS.alwaysOnChars L0
  // instructions budget (`candidateLen + sum(active + 1) <= maxBlockChars`,
  // excluding items atomically demoted in this same batch) INSIDE the confirmation
  // UPDATE SQL WHERE clause so concurrent approvals or mid-flight expiry can
  // NEVER activate an expired rule or exceed the L0 budget.
  const liveNowMsSql = "cast(round(unixepoch('subsec') * 1000) as integer)";
  const activeOtherCharsSql = `coalesce((
    select sum(
      coalesce(
        mm2.always_on_chars,
        4 + length(cast(a2.title as blob)) + coalesce(
          (select sum(json_extract(e2.value, '$.size'))
             from json_each(v2.manifest) e2
            where json_extract(e2.value, '$.path') = 'memory.md'),
          0
        )
      ) + 1
    )
      from artifacts a2
      join memory_meta mm2 on mm2.artifact_id = a2.id
      join versions v2 on v2.artifact_id = a2.id and v2.version = a2.current_version
     where a2.space_id = ?3
       and ${sealedRaw("a2")}
       and a2.deleted_at is null
       and (coalesce(mm2.always_on, 0) = 1 and mm2.always_on_version = a2.current_version and mm2.always_on_title = a2.title)
       and a2.id <> ?4
       and a2.folder_id is (select ac2.folder_id from artifacts ac2 where ac2.id = ?4)
       and (mm2.expires_at is null or mm2.expires_at > ${liveNowMsSql})
       and a2.id not in (select value from json_each(?8))
  ), 0)`;

  const confirmedNowGuard = `exists (
    select 1 from ask_effects p
      join artifacts a on a.id = p.target_artifact_id
     where p.kind = 'memory_always_on'
       and p.id = ?4
       and p.actor_id = ?2
       and p.status = 'committed'
       and p.decided_at = ?3
       and a.space_id = ?2
       and ${sealedRaw("a")}
       and a.deleted_at is null
       and a.current_version = json_extract(p.payload_json,'$.version')
       and a.title = json_extract(p.payload_json,'$.title')
  )`;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `update ask_effects
          set status = 'committed', decided_at = ?1
        where kind = 'memory_always_on' and id = ?2
          and actor_id = ?3
          and target_artifact_id = ?4
          and json_extract(payload_json,'$.version') = ?5
          and json_extract(payload_json,'$.title') = ?6
          and status = 'pending'
          and exists (
            select 1 from artifacts a
              left join memory_meta mm_cand on mm_cand.artifact_id = a.id
             where a.id = ?4
               and a.space_id = ?3
               and ${sealedRaw("a")}
               and a.deleted_at is null
               and a.current_version = ?5
               and a.title = ?6
               and (mm_cand.expires_at is null or mm_cand.expires_at > ${liveNowMsSql})
          )
          and (?7 + ${activeOtherCharsSql} <= ?9) returning id`,
    ).bind(
      now,
      proposal.id,
      proposal.userId,
      proposal.artifactId,
      proposal.version,
      proposal.title,
      candidateLen,
      JSON.stringify(demotedIds),
      maxBlockChars - reserve,
    ),
    env.DB.prepare(
      `insert into memory_meta (artifact_id, user_id, always_on, always_on_version, always_on_title, always_on_chars, last_used_at, hit_count)
       select ?1, ?2, 1, ?5, ?6, ?7, ?3, 0
        where ${confirmedNowGuard}
       on conflict (artifact_id) do update
          set always_on = 1,
              always_on_version = excluded.always_on_version,
              always_on_title = excluded.always_on_title,
              always_on_chars = excluded.always_on_chars,
              last_used_at = excluded.last_used_at`,
    ).bind(
      proposal.artifactId,
      proposal.userId,
      now,
      proposal.id,
      proposal.version,
      proposal.title,
      candidateLen,
    ),
  ];

  for (const demoteId of demotedIds) {
    stmts.push(
      env.DB.prepare(
        `update memory_meta
            set always_on = 0, always_on_version = null, always_on_title = null, always_on_chars = null
          where artifact_id = ?1 and user_id = ?2
            and ${confirmedNowGuard}`,
      ).bind(demoteId, proposal.userId, now, proposal.id),
    );
  }

  const results = await env.DB.batch(stmts);
  if (!results[0]?.results.length) {
    // Re-read the artifact and proposal to report whether it was deleted,
    // edited/renamed mid-flight, expired, already confirmed idempotently,
    // lost the atomic L0 always-on char budget race, or was already decided.
    // page-read-ok: own-rows checks live version, title, TTL, and always-on state after atomic confirmation no-op
    const latest = await env.DB.prepare(
      `select a.current_version as version, a.title as title, mm.expires_at as expiresAt,
              ${liveNowMsSql} as nowMs,
              case when ${EFFECTIVE_ALWAYS_ON_SQL} then 1 else 0 end as effectiveAlwaysOn
         from artifacts a
         left join memory_meta mm on mm.artifact_id = a.id
        where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
    )
      .bind(proposal.artifactId, proposal.userId)
      .first<{
        version: number;
        title: string;
        expiresAt: number | null;
        nowMs: number;
        effectiveAlwaysOn: number;
      }>();
    if (!latest) {
      throw new ApiError(
        "not_found",
        "This memory item no longer exists, so it cannot be made always-on.",
      );
    }
    if (
      latest.version !== proposal.version ||
      latest.title !== proposal.title
    ) {
      throw new ApiError(
        "version_conflict",
        `This memory item changed (now version ${latest.version}, proposed at version ${proposal.version}). Save again with alwaysOn: true to confirm the latest text.`,
        { currentVersion: latest.version, proposedVersion: proposal.version },
      );
    }
    if (
      latest.expiresAt !== null &&
      latest.expiresAt <= Math.max(now, latest.nowMs)
    ) {
      throw new ApiError(
        "conflict",
        "This memory item has expired, so it cannot be made always-on.",
      );
    }
    const latestProposal = await env.DB.prepare(
      `select ${MEMORY_STATUS_SQL} as status from ask_effects
        where kind = 'memory_always_on' and id = ?1 and actor_id = ?2 and ask_ref = ?3`,
    )
      .bind(
        proposal.id,
        proposal.userId,
        askRef(proposal.askArtifactId, proposal.threadId, proposal.commentId),
      )
      .first<{ status: string }>();
    if (
      latestProposal?.status === "confirmed" &&
      latest.effectiveAlwaysOn === 1
    ) {
      return {
        artifactId: proposal.artifactId,
        version: proposal.version,
        demotedIds: [],
      };
    }
    if (latestProposal?.status === "pending") {
      throw new ApiError(
        "memory_full",
        `Always-on memory would exceed the ${maxBlockChars}-character budget after a concurrent confirmation. Confirm again to demote the coldest rule.`,
        { limit: maxBlockChars },
      );
    }
    throw new ApiError(
      "conflict",
      "This always-on memory proposal has already been decided.",
    );
  }

  return {
    artifactId: proposal.artifactId,
    version: proposal.version,
    demotedIds,
  };
}

/**
 * Atomically rejects a pending always-on proposal ("Save as regular memory",
 * leaving the item as normal L1 memory). Idempotent ONLY if already `rejected`
 * (reconciles after a transient DO write failure); refuses with `conflict` if
 * already `confirmed` or `discarded`.
 */
export async function rejectMemoryAlwaysOnProposal(
  env: Env,
  proposalId: string,
  now = Date.now(),
): Promise<boolean> {
  const res = await env.DB.prepare(
    `update ask_effects
        set status = 'cancelled', decided_at = ?1
      where kind = 'memory_always_on' and id = ?2 and status = 'pending' returning id`,
  )
    .bind(now, proposalId)
    .all();
  if (res.results.length) return true;
  const existing = await env.DB.prepare(
    `select ${MEMORY_STATUS_SQL} as status from ask_effects where kind = 'memory_always_on' and id = ?1`,
  )
    .bind(proposalId)
    .first<{ status: string }>();
  if (existing?.status === "confirmed") {
    throw new ApiError(
      "conflict",
      "This always-on memory proposal has already been confirmed.",
    );
  }
  if (existing?.status === "discarded") {
    throw new ApiError(
      "conflict",
      "This always-on memory proposal has already been discarded.",
    );
  }
  return false;
}

/**
 * Reads the fresh D1 outcome of a discarded always-on proposal alongside the
 * artifact's live `current_version` and `deleted_at` so replays and concurrent
 * overlapping discards never rely on a stale pre-lock proposal snapshot.
 */
export async function readMemoryAlwaysOnDiscardState(
  env: Env,
  proposalId: string,
  userId: string,
): Promise<{
  proposal: MemoryAlwaysOnProposalRow | null;
  currentVersion: number | null;
  currentTitle: string | null;
  currentDescription: string | null;
  deletedAt: number | null;
}> {
  // page-read-ok: own-rows checks live version, title, description, and deleted_at of the owner's memory artifact for idempotent discard replay
  const row = await env.DB.prepare(
    `select p.id, p.actor_id as userId, p.target_artifact_id as artifactId,
            json_extract(p.payload_json,'$.version') as version,
            json_extract(p.payload_json,'$.title') as title,
            json_extract(p.payload_json,'$.proposedSummary') as proposedSummary,
            json_extract(p.payload_json,'$.priorSummary') as priorSummary,
            p.ask_artifact_id as askArtifactId,
            json_extract(p.payload_json,'$.threadId') as threadId,
            json_extract(p.payload_json,'$.commentId') as commentId,
            case when p.status = 'pending' then 'pending'
                 when p.status = 'committed' then 'confirmed'
                 when json_extract(p.payload_json,'$.discard') = 1 then 'discarded'
                 else 'rejected' end as status,
            json_extract(p.payload_json,'$.discardedArtifact') as discardedArtifact,
            json_extract(p.payload_json,'$.revertedVersion') as revertedVersion,
            p.created_at as createdAt, p.decided_at as decidedAt,
            a.current_version as currentVersion, a.title as currentTitle,
            a.description as currentDescription, a.deleted_at as deletedAt
       from ask_effects p
       left join artifacts a on a.id = p.target_artifact_id and a.space_id = p.actor_id
      where p.kind = 'memory_always_on' and p.id = ?1 and p.actor_id = ?2`,
  )
    .bind(proposalId, userId)
    .first<
      MemoryAlwaysOnProposalRow & {
        currentVersion: number | null;
        currentTitle: string | null;
        currentDescription: string | null;
        deletedAt: number | null;
      }
    >();
  if (!row)
    return {
      proposal: null,
      currentVersion: null,
      currentTitle: null,
      currentDescription: null,
      deletedAt: null,
    };
  const {
    currentVersion,
    currentTitle,
    currentDescription,
    deletedAt,
    ...proposalRow
  } = row;
  return {
    proposal: proposalRow,
    currentVersion,
    currentTitle,
    currentDescription,
    deletedAt,
  };
}

/**
 * Handles the "Don't save" (`discard`) option on a memory always-on proposal Ask card:
 * transitions the proposal in D1 to the distinct terminal state `'discarded'`
 * (idempotent ONLY if already `'discarded'`; refuses with `conflict` if already
 * `'confirmed'` or `'rejected'`/"Save as regular memory", so a lost DO answer
 * write can NEVER let a later discard reverse an owner's Save as regular memory
 * decision!), and atomically pins `current_version = proposal.version`,
 * `title = proposal.title`, AND `description IS proposal.proposedSummary` inside
 * SQL so a concurrent edit, rename, or summary edit can never trash or overwrite
 * a modified item:
 * - For a brand-new v1 draft (`proposal.version === 1`), cleanly soft-deletes it
 *   and atomically persists `discarded_artifact = 1` so replays report the exact
 *   discard outcome (`discarded: true` iff trashed, `discarded: false` if an
 *   owner rename/edit won).
 * - For an existing memory update (`proposal.version > 1`), restores the prior
 *   version (`proposal.version - 1`) AND its prior summary (`proposal.priorSummary`),
 *   and atomically persists `reverted_version` so replays and racing callers
 *   always return the exact revert version number.
 */
export async function discardMemoryAlwaysOnProposal(
  env: Env,
  user: Member,
  proposal: MemoryAlwaysOnProposalRow,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
): Promise<{ discarded: boolean; reverted?: boolean; version?: number }> {
  const readFreshOutcome = async () =>
    await env.DB.prepare(
      `select ${MEMORY_STATUS_SQL} as status,
              json_extract(payload_json,'$.discardedArtifact') as discardedArtifact,
              json_extract(payload_json,'$.revertedVersion') as revertedVersion
         from ask_effects
        where kind = 'memory_always_on' and id = ?1`,
    )
      .bind(proposal.id)
      .first<{
        status: string;
        discardedArtifact: number | null;
        revertedVersion: number | null;
      }>();

  const unfinalized = `kind = 'memory_always_on' and status = 'cancelled'
    and json_extract(payload_json,'$.discard') = 1
    and json_extract(payload_json,'$.discardedArtifact') is null
    and json_extract(payload_json,'$.revertedVersion') is null`;

  // Finalize an owner-edit/rename no-op (discarded_artifact = 0) ONLY when
  // softDelete/restoreVersion or live-row inspection cleanly confirms an owner
  // edit/rename/delete won (never on transient errors), and without overwriting
  // an already-finalized trash (discarded_artifact = 1) or revert (reverted_version IS NOT NULL).
  const finalizeNoOp = async (): Promise<{
    discarded: boolean;
    reverted?: boolean;
    version?: number;
  }> => {
    await env.DB.prepare(
      `update ask_effects
          set payload_json = json_set(payload_json,'$.discardedArtifact',0)
        where id = ?1 and actor_id = ?2 and ${unfinalized}`,
    )
      .bind(proposal.id, user.id)
      .run();
    const fresh = await readFreshOutcome();
    if (proposal.version === 1) {
      return { discarded: fresh?.discardedArtifact === 1 };
    }
    if (fresh?.revertedVersion != null) {
      return {
        discarded: true,
        reverted: true,
        version: fresh.revertedVersion,
      };
    }
    return { discarded: false };
  };

  // The registry has already adopted the binding. Claim it before the
  // separate trash or restore batch so a failed write can be resumed.
  const claim = await env.DB.prepare(
    `update ask_effects
        set status = 'cancelled', decided_at = ?1,
            payload_json = json_set(payload_json,'$.discard',1)
      where kind = 'memory_always_on' and id = ?2 and status = 'pending' returning id`,
  )
    .bind(now, proposal.id)
    .all();
  if (!claim.results.length) {
    const existing = await readFreshOutcome();
    if (!existing || existing.status !== "discarded") {
      throw new ApiError(
        "conflict",
        "This always-on memory proposal has already been decided.",
      );
    }
    // 3 exact states once status = 'discarded':
    // 1. discarded_artifact = 1 (v1) or reverted_version IS NOT NULL (v2+):
    //    finalized trash/revert -> return immediately without mutating artifact.
    // 2. discarded_artifact = 0: finalized owner-edit/rename no-op -> return
    //    immediately without ever re-running softDelete/restoreVersion.
    // 3. discarded_artifact IS NULL AND reverted_version IS NULL: in-flight or
    //    interrupted by a transient error -> fall through to retry softDelete/restoreVersion.
    if (proposal.version === 1 && existing.discardedArtifact === 1) {
      return { discarded: true };
    }
    if (existing.revertedVersion !== null) {
      return {
        discarded: true,
        reverted: true,
        version: existing.revertedVersion,
      };
    }
    if (existing.discardedArtifact === 0) {
      return { discarded: false };
    }
  }
  // page-read-ok: own-rows checks whether the proposed memory revision is still current, unrenamed, and with unchanged summary before discarding or reverting
  const readLiveArtifact = async () =>
    await env.DB.prepare(
      `select a.current_version as version, a.title as title,
              a.description as description, a.deleted_at as deletedAt
         from artifacts a
        where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")}`,
    )
      .bind(proposal.artifactId, user.id)
      .first<{
        version: number;
        title: string;
        description: string | null;
        deletedAt: number | null;
      }>();

  const hasDiverged = (
    live: {
      version: number;
      title: string;
      description: string | null;
      deletedAt: number | null;
    } | null,
  ): boolean =>
    !live ||
    live.deletedAt !== null ||
    live.version !== proposal.version ||
    live.title !== proposal.title ||
    (proposal.proposedSummary !== null &&
      live.description !== proposal.proposedSummary);

  const discardUnfinalizedGuard = {
    sql: `exists (select 1 from ask_effects where id = ? and ${unfinalized})`,
    params: [proposal.id],
  };

  // On not_found / version_conflict from softDelete/restoreVersion, check if
  // another caller already finalized this discard first; otherwise re-read the
  // live artifact row and ONLY persist discarded_artifact = 0 when the live
  // artifact actually diverged from the proposal. If the live artifact still
  // matches (e.g. caller membership/role check failed), leave discarded_artifact
  // NULL and surface the failure instead of permanently recording a no-op.
  const handleNotFoundOrConflict = async (
    e: unknown,
  ): Promise<{
    discarded: boolean;
    reverted?: boolean;
    version?: number;
  }> => {
    if (
      !(
        e instanceof ApiError &&
        (e.code === "not_found" || e.code === "version_conflict")
      )
    ) {
      throw e;
    }
    const fresh = await readFreshOutcome();
    if (fresh?.status === "discarded") {
      if (proposal.version === 1 && fresh.discardedArtifact === 1) {
        return { discarded: true };
      }
      if (fresh.revertedVersion !== null) {
        return {
          discarded: true,
          reverted: true,
          version: fresh.revertedVersion,
        };
      }
      if (fresh.discardedArtifact === 0) {
        return { discarded: false };
      }
    }
    const live = await readLiveArtifact();
    if (hasDiverged(live)) {
      return await finalizeNoOp();
    }
    throw e;
  };

  const row = await readLiveArtifact();
  if (hasDiverged(row)) return await finalizeNoOp();
  if (proposal.version === 1) {
    try {
      await softDelete(env, user, proposal.artifactId, ctx, {
        expectedVersion: 1,
        expectedTitle: proposal.title,
        ...(proposal.proposedSummary !== null
          ? { expectedDescription: proposal.proposedSummary }
          : {}),
        whereGuard: discardUnfinalizedGuard,
        extraStatements: (stamp) => [
          env.DB.prepare(
            `update ask_effects
                set payload_json = json_set(payload_json,'$.discardedArtifact',1)
              where id = ?1 and actor_id = ?2 and ${unfinalized}
                and exists (select 1 from artifacts where id = ?3 and deleted_at = ?4 and owner_id is ?2)`,
          ).bind(proposal.id, user.id, proposal.artifactId, stamp),
        ],
      });
      return { discarded: true };
    } catch (e) {
      return await handleNotFoundOrConflict(e);
    }
  }
  try {
    const { restoreVersionWithOpts } = await import("./version-writes.js");
    const restored = await restoreVersionWithOpts(
      env,
      mintRequestCaller(callerOf(user)),
      proposal.artifactId,
      proposal.version - 1,
      null,
      ctx,
      {
        expectedVersion: proposal.version,
        expectedTitle: proposal.title,
        ...(proposal.proposedSummary !== null
          ? { expectedDescription: proposal.proposedSummary }
          : {}),
        description: proposal.priorSummary,
        whereGuard: discardUnfinalizedGuard,
        extraStatements: (writtenGuard) => [
          env.DB.prepare(
            `update ask_effects
                set payload_json = json_set(payload_json,'$.revertedVersion',
                  (select a.current_version from artifacts a where a.id = ?1))
              where id = ?2 and actor_id = ?3 and ${unfinalized}
                and (${writtenGuard.sql})`,
          ).bind(
            proposal.artifactId,
            proposal.id,
            user.id,
            ...writtenGuard.params,
          ),
        ],
      },
    );
    return { discarded: true, reverted: true, version: restored.version };
  } catch (e) {
    return await handleNotFoundOrConflict(e);
  }
}

async function renderedLineLength(
  env: Env,
  title: string,
  manifest: string,
): Promise<number> {
  let entries: { path: string; key: string }[];
  try {
    const parsed = JSON.parse(manifest);
    if (!Array.isArray(parsed)) throw new Error("manifest must be an array");
    entries = parsed as { path: string; key: string }[];
  } catch {
    throw new ApiError(
      "internal",
      "Memory storage is damaged: invalid memory manifest. Nothing was changed.",
    );
  }
  const entry = entries.find((e) => e.path === "memory.md");
  if (!entry || typeof entry.key !== "string" || !entry.key) {
    throw new ApiError(
      "internal",
      "Memory storage is damaged: a memory item has no memory.md body. Nothing was changed.",
    );
  }
  // page-read-ok: own-rows the owner's own memory item body for L0 cap measurement
  const obj = await env.FILES.get(entry.key);
  if (!obj) {
    throw new ApiError(
      "internal",
      "Memory storage is damaged: the stored text of a memory item is missing or unreadable. Nothing was changed.",
    );
  }
  const body = await obj.text();
  return `- ${title}: ${body}`.length;
}
