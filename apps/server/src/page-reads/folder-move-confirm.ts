import type { ShareRole } from "@oa/shared";
import type { z } from "zod";
import {
  askRef,
  expireEffects,
  MOVE_CANCEL,
  MOVE_CONFIRM,
} from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { shownEffectiveName } from "../services/users.js";
import {
  deleteConfirmEffect,
  type EffectRow,
  type EffectVec,
  effectiveRoleOf,
  parseConfirmTokenId,
  ROLE_RANK,
} from "./confirm-effect.js";
import { type bulkMoveSchema, verifyMovePreviewFresh } from "./folder-move.js";

export type AccessChangePersonGain = {
  email: string;
  name: string | null;
  role: ShareRole;
  pages: number;
  folders: number;
};

export type AccessChangePersonRoleShift = {
  email: string;
  name: string | null;
  from: ShareRole;
  to: ShareRole;
  pages: number;
  folders: number;
};

export type AccessChangePersonLoss = {
  email: string;
  name: string | null;
  pages: number;
  folders: number;
};

export type ResolvedAccessChanges = {
  gained: AccessChangePersonGain[];
  roleChanges: AccessChangePersonRoleShift[];
  lost: AccessChangePersonLoss[];
};

export type FolderMoveAction = "artifact.move_folder" | "folder.move";

export type FolderMoveConfirmRow = {
  id: string;
  commentId: string;
  askArtifactId: string;
  threadId: string;
  actorId: string;
  action: FolderMoveAction;
  itemId: string;
  destinationId: string | null;
  confirmToken: string;
  previewBody: string;
  previewQuestion: string;
  status: "pending" | "confirmed" | "cancelled" | "expired";
  createdAt: number;
  expiresAt: number;
};

/**
 * Resolves the human-readable people (email, display name, role) who newly
 * gain, shift, or lose live access under a stored `confirm_effects` preview
 * token. Must only be called right after Step 1 for the authorized mover.
 */
export async function resolveConfirmTokenPeople(
  env: Env,
  confirmToken: string,
): Promise<ResolvedAccessChanges> {
  const parsed = await parseConfirmTokenId(env, confirmToken);
  if (!parsed) return { gained: [], roleChanges: [], lost: [] };

  // Group before expanding classes. The token primary key guarantees a single
  // row per principal, kind and resource, so these counts are disjoint per
  // person. No list of pages (or repeated capability vector) leaves D1.
  // page-read-ok: already authorized by Step 1 preview computation for this mover
  const { results } = await env.DB.prepare(
    `with counts as materialized (
       select principal, resource_kind, before, after, count(*) as n
       from confirm_effects where token_id = ?1 and resource_kind in ('artifact', 'folder')
       group by principal, resource_kind, before, after
     )
     select coalesce(m.user_id, c.principal) as principal, c.resource_kind, c.before, c.after, c.n
     from counts c left join confirm_effect_members m on m.token_id = ?1 and m.class_key = c.principal`,
  )
    .bind(parsed.tokenId)
    .all<Omit<EffectRow, "resource_id"> & { n: number }>();

  const gainByPrincipal = new Map<
    string,
    { role: ShareRole; pages: number; folders: number }
  >();
  const shiftByKey = new Map<
    string,
    {
      principal: string;
      from: ShareRole;
      to: ShareRole;
      pages: number;
      folders: number;
    }
  >();
  const lossByPrincipal = new Map<string, { pages: number; folders: number }>();

  const principals = new Set<string>();

  for (const row of results) {
    if (row.principal.startsWith("__")) continue;
    if (row.resource_kind !== "artifact" && row.resource_kind !== "folder")
      continue;
    const b = JSON.parse(row.before) as EffectVec;
    const a = JSON.parse(row.after) as EffectVec;
    if (b.d === 1) continue;

    const bWord = effectiveRoleOf(b, row.resource_kind);
    const aWord = effectiveRoleOf(a, row.resource_kind);

    if (bWord === null && aWord !== null) {
      principals.add(row.principal);
      let entry = gainByPrincipal.get(row.principal);
      if (!entry) {
        entry = { role: aWord, pages: 0, folders: 0 };
        gainByPrincipal.set(row.principal, entry);
      } else if (ROLE_RANK[aWord] > ROLE_RANK[entry.role]) {
        entry.role = aWord;
      }
      if (row.resource_kind === "artifact") entry.pages += row.n;
      else entry.folders += row.n;
    } else if (bWord !== null && aWord === null) {
      principals.add(row.principal);
      let entry = lossByPrincipal.get(row.principal);
      if (!entry) {
        entry = { pages: 0, folders: 0 };
        lossByPrincipal.set(row.principal, entry);
      }
      if (row.resource_kind === "artifact") entry.pages += row.n;
      else entry.folders += row.n;
    } else if (bWord !== null && aWord !== null && bWord !== aWord) {
      principals.add(row.principal);
      const key = `${row.principal}\n${bWord}\n${aWord}`;
      let entry = shiftByKey.get(key);
      if (!entry) {
        entry = {
          principal: row.principal,
          from: bWord,
          to: aWord,
          pages: 0,
          folders: 0,
        };
        shiftByKey.set(key, entry);
      }
      if (row.resource_kind === "artifact") entry.pages += row.n;
      else entry.folders += row.n;
    }
  }

  const userIds: string[] = [];
  for (const p of principals) {
    if (p.startsWith("u:")) userIds.push(p.slice(2));
  }

  const usersById = new Map<string, { email: string; name: string | null }>();
  if (userIds.length) {
    const { results: rows } = await env.DB.prepare(
      `select id, email, name, display_name as displayName
       from users where id in (select value from json_each(?))`,
    )
      .bind(JSON.stringify(userIds))
      .all<{
        id: string;
        email: string;
        name: string;
        displayName: string | null;
      }>();
    for (const r of rows) {
      const effective = shownEffectiveName(r);
      usersById.set(r.id, {
        email: r.email,
        name:
          effective && effective.toLowerCase() !== r.email.toLowerCase()
            ? effective
            : null,
      });
    }
  }

  const identityOf = (
    principal: string,
  ): { email: string; name: string | null } => {
    if (principal.startsWith("u:")) {
      const uid = principal.slice(2);
      const u = usersById.get(uid);
      if (u) return u;
      return { email: uid, name: null };
    }
    if (principal.startsWith("e:")) {
      return { email: principal.slice(2), name: null };
    }
    return { email: principal, name: null };
  };

  const gained: AccessChangePersonGain[] = [...gainByPrincipal.entries()]
    .map(([principal, info]) => ({
      ...identityOf(principal),
      role: info.role,
      pages: info.pages,
      folders: info.folders,
    }))
    .sort(
      (a, b) =>
        ROLE_RANK[b.role] - ROLE_RANK[a.role] || a.email.localeCompare(b.email),
    );

  const roleChanges: AccessChangePersonRoleShift[] = [...shiftByKey.values()]
    .map((info) => ({
      ...identityOf(info.principal),
      from: info.from,
      to: info.to,
      pages: info.pages,
      folders: info.folders,
    }))
    .sort((a, b) => {
      const aWiden = ROLE_RANK[a.to] > ROLE_RANK[a.from] ? 0 : 1;
      const bWiden = ROLE_RANK[b.to] > ROLE_RANK[b.from] ? 0 : 1;
      return aWiden - bWiden || a.email.localeCompare(b.email);
    });

  const lost: AccessChangePersonLoss[] = [...lossByPrincipal.entries()]
    .map(([principal, info]) => ({
      ...identityOf(principal),
      pages: info.pages,
      folders: info.folders,
    }))
    .sort((a, b) => a.email.localeCompare(b.email));

  return { gained, roleChanges, lost };
}

const pathDecoder = new TextDecoder();

/**
 * Decodes a bound `folderPathFingerprint` (`id:parent_id:hex(name)/...`) into
 * a human-readable `"Parent / Child"` breadcrumb directly from the exact
 * snapshot hashed into `confirmToken`, eliminating post-token rename TOCTOU.
 */
export function decodeFolderPathLabel(
  fingerprint: string,
  fallbackId: string,
): string {
  if (!fingerprint) return fallbackId;
  const names: string[] = [];
  for (const seg of fingerprint.split("/")) {
    const lastColon = seg.lastIndexOf(":");
    if (lastColon < 0) return fallbackId;
    const hex = seg.slice(lastColon + 1);
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return fallbackId;
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    names.push(pathDecoder.decode(bytes));
  }
  return names.length ? names.join(" / ") : fallbackId;
}

/** Discards stored `confirm_effects` rows for `confirmToken` (no-op if invalid). */
export async function discardConfirmTokenEffect(
  env: Env,
  confirmToken: string,
): Promise<void> {
  const parsed = await parseConfirmTokenId(env, confirmToken);
  if (!parsed) return;
  await deleteConfirmEffect(env, parsed.tokenId);
}

export type MoveCardAction =
  | { action: FolderMoveAction; itemId: string; destinationId: string | null }
  | {
      action: "artifact.bulk_move_folder";
      snapshot: z.infer<typeof bulkMoveSchema>;
    };

/** Records a server-authored Ask card binding for an MCP folder/page move. */
export async function recordFolderMoveConfirm(
  env: Env,
  row: {
    id: string;
    commentId: string;
    askArtifactId: string;
    threadId: string;
    actorId: string;
    confirmToken: string;
    previewBody: string;
    previewQuestion: string;
    createdAt: number;
    expiresAt: number;
    assistantEpoch?: number;
  } & MoveCardAction,
): Promise<void> {
  const { id, actorId, createdAt, expiresAt, ...payload } = row;
  await env.DB.batch([
    expireEffects(env, createdAt),
    env.DB.prepare(
      `insert into ask_effects
         (id,ask_ref,kind,actor_id,ask_artifact_id,target_artifact_id,confirm_option_id,cancel_option_id,payload_json,created_at,expires_at)
       values (?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      id,
      askRef(row.askArtifactId, row.threadId, row.commentId),
      row.action === "artifact.bulk_move_folder"
        ? "bulk_folder_move"
        : "folder_move",
      actorId,
      row.askArtifactId,
      row.action === "artifact.move_folder" ? row.itemId : null,
      MOVE_CONFIRM + id,
      MOVE_CANCEL,
      JSON.stringify(payload),
      createdAt,
      expiresAt,
    ),
  ]);
}

const CONFIRM_COLS = `id,
  json_extract(payload_json,'$.commentId') as commentId,
  ask_artifact_id as askArtifactId,
  json_extract(payload_json,'$.threadId') as threadId,
  actor_id as actorId,
  json_extract(payload_json,'$.action') as action,
  json_extract(payload_json,'$.itemId') as itemId,
  json_extract(payload_json,'$.destinationId') as destinationId,
  json_extract(payload_json,'$.confirmToken') as confirmToken,
  json_extract(payload_json,'$.previewBody') as previewBody,
  json_extract(payload_json,'$.previewQuestion') as previewQuestion,
  case status when 'committed' then 'confirmed' else status end as status,
  created_at as createdAt, expires_at as expiresAt`;

export async function findFolderMoveConfirmByCard(
  env: Env,
  askArtifactId: string,
  threadId: string,
  commentId: string,
  id?: string,
): Promise<FolderMoveConfirmRow | null> {
  const ref = askRef(askArtifactId, threadId, commentId);
  if (id !== undefined) {
    return env.DB.prepare(
      `select ${CONFIRM_COLS} from ask_effects
       where kind = 'folder_move' and id = ? and ask_ref = ?`,
    )
      .bind(id, ref)
      .first<FolderMoveConfirmRow>();
  }
  return env.DB.prepare(
    `select ${CONFIRM_COLS} from ask_effects
     where kind = 'folder_move' and ask_ref = ?`,
  )
    .bind(ref)
    .first<FolderMoveConfirmRow>();
}

export async function markFolderMoveConfirmStatus(
  env: Env,
  id: string,
  status: "confirmed" | "cancelled",
): Promise<boolean> {
  const res = await env.DB.prepare(
    "update ask_effects set status = ?, decided_at=? where kind='folder_move' and id = ? and status = 'pending'",
  )
    .bind(status === "confirmed" ? "committed" : status, Date.now(), id)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Atomically transitions a `pending` folder move confirmation binding to
 * `cancelled` and discards its `confirm_effects` rows in the same D1 batch so
 * a concurrent Confirm can neither execute nor race with a late Cancel.
 * Returns `true` iff this call performed the `pending -> cancelled` transition.
 */
export async function cancelFolderMoveConfirm(
  env: Env,
  id: string,
  confirmToken: string,
  kind: "folder_move" | "bulk_folder_move" = "folder_move",
): Promise<boolean> {
  const parsed = await parseConfirmTokenId(env, confirmToken);
  const cancel = env.DB.prepare(
    "update ask_effects set status = 'cancelled', decided_at=? where kind=? and id = ? and status = 'pending'",
  ).bind(Date.now(), kind, id);
  // After key rotation the card can still be cancelled, but its token ID
  // cannot be trusted for deleting preview rows. Let those expire.
  if (!parsed) return (await cancel.run()).meta.changes > 0;
  const results = await env.DB.batch([
    cancel,
    env.DB.prepare(
      `delete from confirm_effects
       where token_id = ?
         and exists (select 1 from ask_effects where id = ? and status = 'cancelled')`,
    ).bind(parsed.tokenId, id),
    env.DB.prepare(
      `delete from confirm_effect_members
       where token_id = ?
         and exists (select 1 from ask_effects where id = ? and status = 'cancelled')`,
    ).bind(parsed.tokenId, id),
  ]);
  return (results[0]?.meta?.changes ?? 0) > 0;
}

/**
 * Returns actor-only move preview text for the requesting user's bound Ask
 * confirmation cards. Never returns rows belonging to another actor.
 */
export async function readActorMovePreviews(
  env: Env,
  actorId: string,
  commentIds: readonly string[],
): Promise<Map<string, { previewBody: string; previewQuestion: string }>> {
  const out = new Map<
    string,
    { previewBody: string; previewQuestion: string }
  >();
  if (commentIds.length === 0) return out;
  for (let i = 0; i < commentIds.length; i += 50) {
    const chunk = commentIds.slice(i, i + 50);
    const { results } = await env.DB.prepare(
      `select json_extract(payload_json,'$.commentId') as commentId,
              json_extract(payload_json,'$.previewBody') as previewBody,
              json_extract(payload_json,'$.previewQuestion') as previewQuestion
       from ask_effects
       where kind in ('folder_move', 'bulk_folder_move')
         and actor_id = ?1
         and json_extract(payload_json,'$.commentId') in (select value from json_each(?2))`,
    )
      .bind(actorId, JSON.stringify(chunk))
      .all<{
        commentId: string;
        previewBody: string;
        previewQuestion: string;
      }>();
    for (const r of results) {
      out.set(r.commentId, {
        previewBody: r.previewBody,
        previewQuestion: r.previewQuestion,
      });
    }
  }
  return out;
}

export { verifyMovePreviewFresh };
