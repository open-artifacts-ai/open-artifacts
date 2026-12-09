import type { Format } from "@oa/shared";
import { eq, type SQL, sql } from "drizzle-orm";
import { artifacts } from "../db/schema.js";
import {
  type AgentAttr,
  countVersionStmt,
  lateVersion,
  viaKey,
} from "../services/agent-usage.js";
import { storedFormat } from "../services/doc-format.js";

type Guard = [string, unknown[]];
/** #3828: marks the chat column to be pinned in SQL (coalesce(chat, comments)). */
export const PIN_CHAT = Symbol("pin-chat");
/**
 * The pin itself, run in the same UPDATE as the comments change: only a chat
 * still unset on a page whose STORED comments are on (an on-to-off change)
 * takes its effective value (on). An off-to-off update leaves chat unset, so
 * it keeps following comments. SET reads the row's old values.
 */
export const PIN_CHAT_SQL =
  "chat = case when chat is null and comments = 1 then 1 else chat end";
type Alloc = {
  id: string;
  now: number;
  /** Its `via` (grant or token) is stored on the version and counted. */
  agent: AgentAttr | null;
  userId: string;
  /** The new version's format; also becomes the artifact's format. */
  format: Format;
  entry: string;
  /** JSON of ManifestEntry[] */
  manifest: string;
  /** Editor-only, versioned notes JSON; absent on non-Slides versions. */
  presenterNotes?: string | null;
  /** Writes exactly when the version INSERT wrote, preserving changes() for search clearing. */
  versionAudit?: D1PreparedStatement;
  language: string | null;
  message: string | null;
  /** Further `col = ?` assignments on the artifact row. */
  extra?: [string, unknown][];
  /** Extra guard appended to both WHEREs (e.g. the publish uploads guard). */
  guard?: string;
  guardArgs?: unknown[];
  /** Compare-and-set: `before` on the bump, `after` on the version insert. */
  cas?: { before: Guard; after: Guard } | null;
  /** Pin legacy NULL version formats before a Slides format switch; shifts the RETURNING statement to index 1. */
  pinLegacy?: boolean;
};

/**
 * Pins legacy NULL version formats before a Slides format switch so
 * overwriting `artifacts.format` does not retroactively change older
 * versions' resolved format. Shares the allocation's CAS/guard predicates.
 */
function pinLegacySlidesFormatsStmt(
  db: D1Database,
  a: Pick<Alloc, "id" | "format" | "guard" | "guardArgs" | "cas">,
): D1PreparedStatement {
  const guard = a.guard ?? "";
  const guardArgs = a.guardArgs ?? [];
  const [before, beforeArgs] = a.cas?.before ?? ["", []];
  return db
    .prepare(
      `update versions set format = (select format from artifacts where id = ?)
       where artifact_id = ? and format is null and exists (
         select 1 from artifacts where id = ? and format <> ?
           and (slides = 1 or ? = 1)
           and deleted_at is null${before}${guard}
       )`,
    )
    .bind(
      a.id,
      a.id,
      a.id,
      storedFormat(a.format),
      a.format === "slides" ? 1 : 0,
      ...beforeArgs,
      ...guardArgs,
    );
}

/**
 * The race-safe version allocation shared by publish and restore.
 * By default the first statement bumps `current_version` (RETURNING it; no row
 * → artifact gone), and the second inserts the version row reading that same
 * number via INSERT … SELECT, so concurrent writers never collide. When
 * `pinLegacy` is set (updates/restores that may enter or leave Slides), a
 * leading statement pins legacy NULL version formats before the bump, shifting
 * the RETURNING statement to index 1. With a grant or token behind the agent,
 * an additional statement counts the version for it (countVersionStmt: only if
 * the version row was written).
 */
export function allocateVersion(
  db: D1Database,
  a: Alloc,
): [D1PreparedStatement, D1PreparedStatement, ...D1PreparedStatement[]] {
  const guard = a.guard ?? "";
  const guardArgs = a.guardArgs ?? [];
  const [before, beforeArgs] = a.cas?.before ?? ["", []];
  const [after, afterArgs] = a.cas?.after ?? ["", []];
  const sets = [
    "current_version = current_version + 1",
    "updated_at = ?",
    "last_agent_name = ?",
    "last_agent_version = ?",
  ];
  const vals: unknown[] = [
    a.now,
    a.agent?.name ?? null,
    a.agent?.version ?? null,
  ];
  const extra: [string, unknown][] = [
    ["format", storedFormat(a.format)],
    ["slides", a.format === "slides" ? 1 : 0],
    ...(a.extra ?? []),
  ];
  for (const [col, v] of extra) {
    if (v === PIN_CHAT) {
      // #3828: atomic, so an explicit chat setting made meanwhile is kept.
      sets.push(PIN_CHAT_SQL);
      continue;
    }
    sets.push(`${col} = ?`);
    vals.push(v);
  }
  const via = a.agent?.via;
  const core: [
    D1PreparedStatement,
    D1PreparedStatement,
    ...D1PreparedStatement[],
  ] = [
    db
      .prepare(
        `update artifacts set ${sets.join(", ")}
         where id = ? and deleted_at is null${before}${guard} returning current_version`,
      )
      .bind(...vals, a.id, ...beforeArgs, ...guardArgs),
    db
      .prepare(
        `insert into versions (artifact_id, version, entry, manifest, slides, presenter_notes, language, message,
           agent_name, agent_version, agent_via, agent_identity, created_by, created_at, format)
         select id, current_version, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? from artifacts
         where id = ? and deleted_at is null${after}${guard}`,
      )
      .bind(
        a.entry,
        a.manifest,
        a.format === "slides" ? 1 : 0,
        a.format === "slides" ? (a.presenterNotes ?? null) : null,
        a.language,
        a.message,
        a.agent?.name ?? null,
        a.agent?.version ?? null,
        via ? viaKey(via) : null,
        a.agent?.identity
          ? JSON.stringify({
              identityId: a.agent.identity.identityId,
              namespace: a.agent.identity.namespace,
              name: a.agent.identity.name,
              kind: a.agent.identity.kind,
            })
          : a.agent?.[lateVersion]
            ? JSON.stringify({
                reason: "timeout",
                ticket: a.agent[lateVersion].ticket,
              })
            : null,
        a.userId,
        a.now,
        storedFormat(a.format),
        a.id,
        ...afterArgs,
        ...guardArgs,
      ),
    ...(a.versionAudit ? [a.versionAudit] : []),
    clearPreviousSlidesBodyStmt(db, a.id),
    ...countVersionStmt(db, via, a.userId, a.id, a.now),
  ];
  return a.pinLegacy ? [pinLegacySlidesFormatsStmt(db, a), ...core] : core;
}

export const slidesFilterConditions = (
  format?: Format,
  slidesEnabled = true,
): SQL[] =>
  format === "doc"
    ? [eq(artifacts.doc, 1)]
    : format === "slides"
      ? slidesEnabled
        ? [eq(artifacts.slides, 1)]
        : [sql`0`]
      : format
        ? [
            eq(artifacts.format, format),
            eq(artifacts.doc, 0),
            eq(artifacts.slides, 0),
          ]
        : slidesEnabled
          ? []
          : [eq(artifacts.slides, 0)];
/** Runs immediately after inserting a version, before its index job. */
export const clearPreviousSlidesBodyStmt = (db: D1Database, id: string) =>
  db
    .prepare(
      `update artifact_search set body = ''
       where changes() = 1 and body <> '' and rowid = (
         select a.rowid from artifacts a
         where a.id = ? and (
           a.slides = 1 or exists (
             select 1 from versions v where v.artifact_id = a.id
               and v.version = a.current_version - 1 and v.slides = 1
           )
         )
       )`,
    )
    .bind(id);
