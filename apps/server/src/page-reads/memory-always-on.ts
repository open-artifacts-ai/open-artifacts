import { MEMORY_LIMITS } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { sealedRaw } from "./sealed.js";

// #1218: D1 persistence for always-on rule confirmation Ask card proposals
// (Leo's decision La72ZFBH7y8rU2RR: confirm-card).

export type MemoryAlwaysOnProposalRow = {
  id: string;
  userId: string;
  artifactId: string;
  version: number;
  askArtifactId: string;
  threadId: string;
  commentId: string;
  status: "pending" | "confirmed" | "rejected";
  createdAt: number;
  decidedAt: number | null;
};

const PROPOSAL_COLS = `id, user_id as userId, artifact_id as artifactId, version,
  ask_artifact_id as askArtifactId, thread_id as threadId, comment_id as commentId,
  status, created_at as createdAt, decided_at as decidedAt`;

/** Records a new server-authored Ask card binding for an always-on memory rule. */
export async function recordMemoryAlwaysOnProposal(
  env: Env,
  row: {
    id: string;
    userId: string;
    artifactId: string;
    version: number;
    askArtifactId: string;
    threadId: string;
    commentId: string;
    createdAt: number;
  },
): Promise<void> {
  await env.DB.batch([
    // Supersede any older pending proposal on the same memory item.
    env.DB.prepare(
      `update memory_always_on_proposals
          set status = 'rejected', decided_at = ?1
        where artifact_id = ?2 and user_id = ?3 and status = 'pending'`,
    ).bind(row.createdAt, row.artifactId, row.userId),
    env.DB.prepare(
      `insert into memory_always_on_proposals
         (id, user_id, artifact_id, version, ask_artifact_id, thread_id, comment_id, status, created_at, decided_at)
       values (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, null)`,
    ).bind(
      row.id,
      row.userId,
      row.artifactId,
      row.version,
      row.askArtifactId,
      row.threadId,
      row.commentId,
      row.createdAt,
    ),
  ]);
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
       from memory_always_on_proposals
      where ask_artifact_id = ?1 and thread_id = ?2 and comment_id = ?3`,
  )
    .bind(askArtifactId, threadId, commentId)
    .first<MemoryAlwaysOnProposalRow>();
}

/**
 * Atomically confirms a pending always-on proposal, turning `memory_meta.always_on = 1`
 * only if the memory item is still live, sealed, owned by the user, and still at
 * `proposal.version`. Enforces the 1,500-character L0 block budget by demoting
 * the coldest existing always-on entries if needed (never truncating a rule).
 */
export async function confirmMemoryAlwaysOnProposal(
  env: Env,
  proposal: MemoryAlwaysOnProposalRow,
  now = Date.now(),
): Promise<{ artifactId: string; version: number; demotedIds: string[] }> {
  // page-read-ok: own-rows the owner's own sealed memory item and its current version
  const item = await env.DB.prepare(
    `select a.id as id, a.title as title, a.current_version as version, v.manifest as manifest
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
      where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
  )
    .bind(proposal.artifactId, proposal.userId)
    .first<{ id: string; title: string; version: number; manifest: string }>();

  if (!item) {
    throw new ApiError(
      "not_found",
      "This memory item no longer exists, so it cannot be made always-on.",
    );
  }
  if (item.version !== proposal.version) {
    throw new ApiError(
      "version_conflict",
      `This memory item changed (now version ${item.version}, proposed at version ${proposal.version}). Save again with alwaysOn: true to confirm the latest text.`,
      { currentVersion: item.version, proposedVersion: proposal.version },
    );
  }

  const candidateLen = await renderedLineLength(env, item.title, item.manifest);
  if (candidateLen > MEMORY_LIMITS.alwaysOnChars) {
    throw new ApiError(
      "too_large",
      `This always-on rule is ${candidateLen} characters; the limit is ${MEMORY_LIMITS.alwaysOnChars}.`,
      { chars: candidateLen, limit: MEMORY_LIMITS.alwaysOnChars },
    );
  }

  // Check existing active always-on items so L0 never exceeds 1,500 chars.
  // Coldest items (oldest last_used_at, fewest hits, oldest created_at) demote to L1 if needed.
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
        and mm.always_on = 1 and a.id <> ?2
        and (mm.expires_at is null or mm.expires_at > ?3)`,
  )
    .bind(proposal.userId, proposal.artifactId, now)
    .all<{
      id: string;
      title: string;
      createdAt: number;
      lastUsedAt: number;
      hitCount: number;
      manifest: string;
    }>();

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

  let usedChars = candidateLen;
  const demotedIds: string[] = [];
  for (const row of activeLens) {
    if (usedChars + 1 + row.len <= MEMORY_LIMITS.alwaysOnChars) {
      usedChars += 1 + row.len;
    } else {
      demotedIds.push(row.id);
    }
  }

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `update memory_always_on_proposals
          set status = 'confirmed', decided_at = ?1
        where id = ?2 and status = 'pending'`,
    ).bind(now, proposal.id),
    env.DB.prepare(
      `insert into memory_meta (artifact_id, user_id, always_on, last_used_at, hit_count)
       select ?1, ?2, 1, ?3, 0
        where exists (select 1 from memory_always_on_proposals where id = ?4 and status = 'confirmed')
       on conflict (artifact_id) do update
          set always_on = 1, last_used_at = excluded.last_used_at`,
    ).bind(proposal.artifactId, proposal.userId, now, proposal.id),
  ];

  for (const demoteId of demotedIds) {
    stmts.push(
      env.DB.prepare(
        `update memory_meta
            set always_on = 0
          where artifact_id = ?1 and user_id = ?2
            and exists (select 1 from memory_always_on_proposals where id = ?3 and status = 'confirmed')`,
      ).bind(demoteId, proposal.userId, proposal.id),
    );
  }

  const results = await env.DB.batch(stmts);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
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

/** Atomically rejects a pending always-on proposal (leaving the item as normal L1 memory). */
export async function rejectMemoryAlwaysOnProposal(
  env: Env,
  proposalId: string,
  now = Date.now(),
): Promise<boolean> {
  const res = await env.DB.prepare(
    `update memory_always_on_proposals
        set status = 'rejected', decided_at = ?1
      where id = ?2 and status = 'pending'`,
  )
    .bind(now, proposalId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

async function renderedLineLength(
  env: Env,
  title: string,
  manifest: string,
): Promise<number> {
  const entry = (JSON.parse(manifest) as { path: string; key: string }[]).find(
    (e) => e.path === "memory.md",
  );
  if (!entry) return title.length + 4;
  // page-read-ok: own-rows the owner's own memory item body for L0 cap measurement
  const obj = await env.FILES.get(entry.key);
  const body = obj ? await obj.text() : "";
  return `- ${title}: ${body}`.length;
}
