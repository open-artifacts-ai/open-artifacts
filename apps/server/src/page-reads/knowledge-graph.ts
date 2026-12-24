import { normalizeEmail } from "@oa/auth-core";
import {
  type ArtifactBacklinksResponse,
  type ArtifactEntitiesResponse,
  type ArtifactEntityItem,
  type BacklinkItem,
  type EntityItem,
  type EntityKind,
  type EntitySource,
  type EntityStatus,
  type EntityTimelineItem,
  type EntityTimelineKind,
  type EntityTimelineResponse,
  type KgAutoExtractRule,
  type KgAutoExtractScopeKind,
  type LineageLinkItem,
  type LinkArtifactInput,
  type ListEntitiesResponse,
  newId,
  type TagEntityInput,
} from "@oa/shared";
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import {
  artifactEntities,
  artifactLinks,
  artifacts,
  entities,
  folders,
  kgAutoExtractRules,
  shares,
  spaces,
  users,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { apiFormat } from "../services/doc-format.js";
import {
  canonicalEntityKey,
  displayNameFromEmail,
  extractEmailDomain,
  extractEmails,
  extractInternalLinks,
  isSyntheticEmail,
} from "../services/knowledge-graph-extract.js";
import { pageDb } from "./db.js";
import { callerShareOn, commentsReadableSql, readableSql } from "./guard.js";
import { notSealedPageSql, sealedSql } from "./sealed.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_AUTO_LINKS_PER_SOURCE = 200;
const MAX_AUTO_ENTITIES_PER_ARTIFACT = 100;

/** Prefixes allowed on client-supplied canonicalKey values (`folder:` is strictly server-owned). */
const ALLOWED_CLIENT_KEY_PREFIXES = new Set([
  "domain:",
  "project:",
  "email:",
  "name:",
]);

const iso = (ms: number): string => new Date(ms).toISOString();

const clampLimit = (limit?: number): number => {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
};

/** Escapes SQLite LIKE metacharacters (`\`, `%`, `_`) for use with `ESCAPE '\'`. */
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, "\\$&");

const notFound = () => new ApiError("not_found", "Not found");

/** Encodes a simple (timestamp, key) cursor as base64url. */
function encodeCursor(at: number, id: string): string {
  return btoa(`${at}:${id}`)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeCursor(cursor?: string): { at: number; id: string } | null {
  if (!cursor) return null;
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(padded);
    const sep = raw.indexOf(":");
    if (sep <= 0) return null;
    const at = Number(raw.slice(0, sep));
    const id = raw.slice(sep + 1);
    if (!Number.isFinite(at) || !id) return null;
    return { at, id };
  } catch {
    return null;
  }
}

/**
 * Gate for comment-derived entities (`source = 'auto_commenter'`):
 * hidden whenever artifact comments are disabled or caller cannot read comments.
 */
const commentEntityGateSql = (c: Caller): SQL =>
  sql`(${artifactEntities.source} <> 'auto_commenter' or (${artifacts.comments} = 1 and ${commentsReadableSql(c)}))`;

/**
 * Verifies the target artifact is live, unarchived, non-sealed, and readable by `c`.
 * Returns null if missing, trashed, archived, sealed, or unreadable (fail closed).
 */
async function readableLiveGraphArtifact(
  env: Env,
  c: Caller,
  artifactId: string,
): Promise<{
  id: string;
  folderId: string | null;
  spaceId: string | null;
  ownerId: string;
  commentsEnabled: boolean;
  commentsReadable: boolean;
} | null> {
  const [row] = await pageDb(env)
    .select({
      id: artifacts.id,
      folderId: artifacts.folderId,
      spaceId: artifacts.spaceId,
      ownerId: artifacts.ownerId,
      comments: artifacts.comments,
      commentsOk:
        sql<number>`case when ${commentsReadableSql(c)} then 1 else 0 end`.as(
          "comments_ok",
        ),
    })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifacts.id, artifactId),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    folderId: row.folderId,
    spaceId: row.spaceId,
    ownerId: row.ownerId,
    commentsEnabled: row.comments === 1,
    commentsReadable: row.comments === 1 && row.commentsOk === 1,
  };
}

type StoredEntity = {
  id: string;
  kind: EntityKind;
  canonicalKey: string;
  displayName: string;
};

/**
 * Upserts a canonical entity by `canonical_key` and returns the STORED row.
 * Rejects kind mismatches on conflict and never overwrites existing display_name.
 */
async function ensureEntity(
  env: Env,
  input: {
    kind: EntityKind;
    canonicalKey: string;
    displayName: string;
    now: number;
  },
): Promise<StoredEntity> {
  const existing = await env.DB.prepare(
    "select id, kind, canonical_key as canonicalKey, display_name as displayName from entities where canonical_key = ?1",
  )
    .bind(input.canonicalKey)
    .first<StoredEntity>();
  if (existing) {
    if (existing.kind !== input.kind) {
      throw new ApiError(
        "conflict",
        `Entity key ${input.canonicalKey} already exists with kind '${existing.kind}'.`,
      );
    }
    return existing;
  }
  const id = newId();
  await env.DB.prepare(
    `insert into entities (id, kind, canonical_key, display_name, aliases_json, created_at, updated_at)
     values (?1, ?2, ?3, ?4, '[]', ?5, ?5)
     on conflict(canonical_key) do nothing`,
  )
    .bind(id, input.kind, input.canonicalKey, input.displayName, input.now)
    .run();
  const row = await env.DB.prepare(
    "select id, kind, canonical_key as canonicalKey, display_name as displayName from entities where canonical_key = ?1",
  )
    .bind(input.canonicalKey)
    .first<StoredEntity>();
  if (!row) throw new Error("Failed to upsert entity");
  if (row.kind !== input.kind) {
    throw new ApiError(
      "conflict",
      `Entity key ${input.canonicalKey} already exists with kind '${row.kind}'.`,
    );
  }
  return row;
}

/**
 * Resolves `/@handle/slug` references to live, non-archived, non-sealed artifact IDs.
 */
async function resolveSlugRefs(
  env: Env,
  slugRefs: Array<{ handle: string; slug: string }>,
): Promise<string[]> {
  if (!slugRefs.length) return [];
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const ref of slugRefs.slice(0, MAX_AUTO_LINKS_PER_SOURCE)) {
    const [row] = await pageDb(env)
      .select({ id: artifacts.id })
      .from(artifacts)
      .innerJoin(users, eq(users.id, artifacts.ownerId))
      .where(
        and(
          sql`lower(${users.handle}) = ${ref.handle}`,
          sql`lower(${artifacts.slug}) = ${ref.slug}`,
          isNull(artifacts.deletedAt),
          eq(artifacts.archived, 0),
          notSealedPageSql(),
        ),
      )
      .limit(1);
    if (row && !seen.has(row.id)) {
      seen.add(row.id);
      resolved.push(row.id);
    }
  }
  return resolved;
}

/**
 * Filters candidate artifact IDs down to existing, live, non-archived,
 * non-sealed artifacts, excluding `excludeId`.
 */
async function filterValidGraphTargets(
  env: Env,
  candidateIds: string[],
  excludeId: string,
): Promise<string[]> {
  const unique = [
    ...new Set(candidateIds.filter((id) => id !== excludeId)),
  ].slice(0, MAX_AUTO_LINKS_PER_SOURCE);
  if (!unique.length) return [];
  const rows = await pageDb(env)
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        inArray(artifacts.id, unique),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
      ),
    );
  return rows.map((r) => r.id);
}

/**
 * Removes graph rows for an artifact.
 * When `opts.preserveManual` is true (trash/archive), keeps manual
 * `supersedes_decision`, `explicit`, and `dismissed` rows so restore/unarchive
 * never loses human decisions (all read queries still filter `deleted_at is null`
 * and `archived = 0`). Hard deletes and sealed-folder moves wipe everything.
 */
export async function cleanupArtifactGraph(
  env: Pick<Env, "DB">,
  artifactId: string,
  opts?: { preserveManual?: boolean },
): Promise<void> {
  if (opts?.preserveManual) {
    await env.DB.batch([
      env.DB.prepare(
        `delete from artifact_links
         where source_artifact_id = ?1 and link_kind <> 'supersedes_decision'`,
      ).bind(artifactId),
      env.DB.prepare(
        `delete from artifact_entities
         where artifact_id = ?1 and status <> 'dismissed' and source <> 'explicit'`,
      ).bind(artifactId),
    ]);
    return;
  }
  await env.DB.batch([
    env.DB.prepare(
      "delete from artifact_links where source_artifact_id = ?1 or target_artifact_id = ?1",
    ).bind(artifactId),
    env.DB.prepare("delete from artifact_entities where artifact_id = ?1").bind(
      artifactId,
    ),
  ]);
}

/**
 * Removes all `comment_ref` rows emitted by a specific comment.
 */
export async function removeCommentGraph(
  env: Pick<Env, "DB">,
  artifactId: string,
  commentId: string,
): Promise<void> {
  await env.DB.prepare(
    "delete from artifact_links where source_artifact_id = ?1 and source_comment_id = ?2 and link_kind = 'comment_ref'",
  )
    .bind(artifactId, commentId)
    .run();
}

/**
 * Atomically extracts and indexes internal artifact links (`artifact_ref`) and
 * deterministic entities (owner, non-consumer email domains, folder, v1 bus
 * project namespace, and mentioned exact email addresses/domains) for a live,
 * non-archived, non-sealed artifact. Zero LLM calls.
 *
 * Pass `opts.linkText` (e.g., raw HTML before tag stripping) so `<a href="/a/...">`
 * links are preserved during extraction.
 */
export async function indexArtifactGraph(
  env: Env,
  artifactId: string,
  opts?: {
    bodyText?: string;
    linkText?: string;
    version?: number;
    now?: number;
  },
): Promise<void> {
  const now = opts?.now ?? Date.now();
  const [art] = await pageDb(env)
    .select({
      id: artifacts.id,
      title: artifacts.title,
      description: artifacts.description,
      ownerId: artifacts.ownerId,
      folderId: artifacts.folderId,
      deletedAt: artifacts.deletedAt,
      archived: artifacts.archived,
      sealed: sealedSql(),
      ownerEmail: users.email,
      ownerName: users.name,
      ownerDisplayName: users.displayName,
    })
    .from(artifacts)
    .innerJoin(users, eq(users.id, artifacts.ownerId))
    .where(eq(artifacts.id, artifactId))
    .limit(1);

  if (!art || art.sealed) {
    // Missing or moved into a sealed Memory folder: wipe all graph rows.
    await cleanupArtifactGraph(env, artifactId);
    return;
  }
  if (art.deletedAt !== null || art.archived !== 0) {
    // Soft-deleted or archived: prune auto rows, preserve manual lineage/explicit/dismissed.
    await cleanupArtifactGraph(env, artifactId, { preserveManual: true });
    return;
  }

  // 1. Extract and sync `artifact_ref` links ONLY when bodyText or linkText is
  // provided. Metadata-only refreshes (e.g., folder move) update `auto_folder`
  // without wiping existing body-extracted backlinks.
  const combined = [
    art.title,
    art.description ?? "",
    opts?.bodyText ?? "",
  ].join("\n");
  if (opts?.bodyText !== undefined || opts?.linkText !== undefined) {
    const linkSource = opts?.linkText
      ? `${art.title}\n${art.description ?? ""}\n${opts.linkText}`
      : combined;
    const extractedLinks = extractInternalLinks(linkSource);
    const slugTargets = await resolveSlugRefs(env, extractedLinks.slugRefs);
    const validTargets = await filterValidGraphTargets(
      env,
      [...extractedLinks.ids, ...slugTargets],
      artifactId,
    );
    const targetSet = new Set(validTargets);

    const existingRefs = await env.DB.prepare(
      `select id, target_artifact_id from artifact_links
       where source_artifact_id = ?1 and source_comment_id is null and link_kind = 'artifact_ref'`,
    )
      .bind(artifactId)
      .all<{ id: string; target_artifact_id: string }>();

    const existingByTarget = new Map<string, string>();
    const deleteIds: string[] = [];
    for (const row of existingRefs.results) {
      if (targetSet.has(row.target_artifact_id)) {
        existingByTarget.set(row.target_artifact_id, row.id);
      } else {
        deleteIds.push(row.id);
      }
    }

    const linkStmts: D1PreparedStatement[] = [];
    for (const delId of deleteIds) {
      linkStmts.push(
        env.DB.prepare("delete from artifact_links where id = ?1").bind(delId),
      );
    }
    for (const targetId of validTargets) {
      if (existingByTarget.has(targetId)) {
        linkStmts.push(
          env.DB.prepare(
            "update artifact_links set updated_at = ?1 where id = ?2",
          ).bind(now, existingByTarget.get(targetId)),
        );
      } else {
        linkStmts.push(
          env.DB.prepare(
            `insert into artifact_links (id, source_artifact_id, source_comment_id, source_thread_id, target_artifact_id, target_thread_id, target_comment_id, link_kind, created_by, created_at, updated_at)
             values (?1, ?2, null, null, ?3, null, null, 'artifact_ref', null, ?4, ?4)
             on conflict do nothing`,
          ).bind(newId(), artifactId, targetId, now),
        );
      }
    }
    if (linkStmts.length > 0) {
      await env.DB.batch(linkStmts);
    }
  }

  // 2. Deterministic exact entity signals (zero LLM cost).
  const autoEntities: Array<{
    kind: EntityKind;
    canonicalKey: string;
    displayName: string;
    source: EntitySource;
    evidence: string;
  }> = [];
  const seenKeys = new Set<string>();
  const pushEntity = (item: (typeof autoEntities)[number]) => {
    if (seenKeys.has(item.canonicalKey)) return;
    if (autoEntities.length >= MAX_AUTO_ENTITIES_PER_ARTIFACT) return;
    seenKeys.add(item.canonicalKey);
    autoEntities.push(item);
  };

  // Owner person + non-consumer domain company.
  const ownerEmail = art.ownerEmail ? normalizeEmail(art.ownerEmail) : null;
  if (ownerEmail && !isSyntheticEmail(ownerEmail)) {
    const ownerDisplay =
      art.ownerDisplayName?.trim() ||
      art.ownerName?.trim() ||
      displayNameFromEmail(ownerEmail);
    pushEntity({
      kind: "person",
      canonicalKey: `email:${ownerEmail}`,
      displayName: ownerDisplay,
      source: "auto_member",
      evidence: ownerEmail,
    });
    const ownerDomain = extractEmailDomain(ownerEmail);
    if (ownerDomain) {
      pushEntity({
        kind: "company",
        canonicalKey: `domain:${ownerDomain}`,
        displayName: ownerDomain,
        source: "auto_domain",
        evidence: ownerEmail,
      });
    }
  }

  // Folder -> project entity (non-sealed live folder only). Prune stale `auto_folder` rows on move.
  let activeFolderKey: string | null = null;
  if (art.folderId) {
    const [folderRow] = await pageDb(env)
      .select({ id: folders.id, name: folders.name, kind: folders.kind })
      .from(folders)
      .where(and(eq(folders.id, art.folderId), isNull(folders.deletedAt)))
      .limit(1);
    if (folderRow && folderRow.kind === "normal") {
      activeFolderKey = `folder:${folderRow.id}`;
      pushEntity({
        kind: "project",
        canonicalKey: activeFolderKey,
        displayName: folderRow.name,
        source: "auto_folder",
        evidence: folderRow.name,
      });
    }
  }
  await env.DB.prepare(
    `delete from artifact_entities
     where artifact_id = ?1 and source = 'auto_folder' and status = 'confirmed'
       and entity_id not in (select id from entities where canonical_key = ?2)`,
  )
    .bind(artifactId, activeFolderKey ?? "")
    .run();

  // Proven v1 bus namespace -> project entity.
  const v1Row = await env.DB.prepare(
    `select json_extract(agent_identity, '$.namespace') as ns
     from versions
     where artifact_id = ?1 and version = 1 and json_valid(agent_identity)
     limit 1`,
  )
    .bind(artifactId)
    .first<{ ns: string | null }>();
  if (v1Row?.ns?.trim()) {
    const ns = v1Row.ns.trim().toLowerCase();
    pushEntity({
      kind: "project",
      canonicalKey: `project:${ns}`,
      displayName: v1Row.ns.trim(),
      source: "auto_project",
      evidence: `namespace:${ns}`,
    });
  }

  // Exact email addresses mentioned in artifact text -> person + non-consumer domain company.
  for (const email of extractEmails(combined)) {
    pushEntity({
      kind: "person",
      canonicalKey: `email:${email}`,
      displayName: displayNameFromEmail(email),
      source: "auto_domain",
      evidence: email,
    });
    const domain = extractEmailDomain(email);
    if (domain) {
      pushEntity({
        kind: "company",
        canonicalKey: `domain:${domain}`,
        displayName: domain,
        source: "auto_domain",
        evidence: email,
      });
    }
  }

  // Insert deterministic entities without ever clobbering user-dismissed or explicit rows.
  for (const ent of autoEntities) {
    const stored = await ensureEntity(env, {
      kind: ent.kind,
      canonicalKey: ent.canonicalKey,
      displayName: ent.displayName,
      now,
    });
    await env.DB.prepare(
      `insert into artifact_entities (artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at)
       values (?1, ?2, ?3, 'confirmed', 1.0, ?4, null, null, null, ?5, ?5)
       on conflict(artifact_id, entity_id) do nothing`,
    )
      .bind(artifactId, stored.id, ent.source, ent.evidence, now)
      .run();
  }
}

/**
 * Extracts internal artifact links (`comment_ref`) and commenter person/domain
 * entities from a saved or edited comment. Both commenter person AND comment-extracted
 * domains use `source = 'auto_commenter'` so read queries gate them identically
 * on `artifacts.comments = 1 and commentsReadableSql(c)`.
 */
export async function indexCommentGraph(
  env: Env,
  input: {
    artifactId: string;
    threadId: string;
    commentId: string;
    body: string;
    authorEmail?: string | null;
    authorName?: string | null;
    now?: number;
  },
): Promise<void> {
  const now = input.now ?? Date.now();
  const [art] = await pageDb(env)
    .select({
      id: artifacts.id,
      deletedAt: artifacts.deletedAt,
      archived: artifacts.archived,
      sealed: sealedSql(),
    })
    .from(artifacts)
    .where(eq(artifacts.id, input.artifactId))
    .limit(1);
  if (!art || art.deletedAt !== null || art.archived !== 0 || art.sealed) {
    return;
  }

  // Replace `comment_ref` links for this comment.
  const extracted = extractInternalLinks(input.body);
  const slugTargets = await resolveSlugRefs(env, extracted.slugRefs);
  const validTargets = await filterValidGraphTargets(
    env,
    [...extracted.ids, ...slugTargets],
    input.artifactId,
  );

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "delete from artifact_links where source_artifact_id = ?1 and source_comment_id = ?2 and link_kind = 'comment_ref'",
    ).bind(input.artifactId, input.commentId),
  ];
  for (const targetId of validTargets) {
    stmts.push(
      env.DB.prepare(
        `insert into artifact_links (id, source_artifact_id, source_comment_id, source_thread_id, target_artifact_id, target_thread_id, target_comment_id, link_kind, created_by, created_at, updated_at)
         values (?1, ?2, ?3, ?4, ?5, null, null, 'comment_ref', null, ?6, ?6)
         on conflict do nothing`,
      ).bind(
        newId(),
        input.artifactId,
        input.commentId,
        input.threadId,
        targetId,
        now,
      ),
    );
  }
  await env.DB.batch(stmts);

  // Commenter person + non-consumer domain company (all tagged `auto_commenter`).
  const emails = extractEmails(input.body);
  const commenterEmail = input.authorEmail
    ? normalizeEmail(input.authorEmail)
    : null;
  if (commenterEmail && !isSyntheticEmail(commenterEmail)) {
    const commenterDisplay =
      input.authorName?.trim() || displayNameFromEmail(commenterEmail);
    const person = await ensureEntity(env, {
      kind: "person",
      canonicalKey: `email:${commenterEmail}`,
      displayName: commenterDisplay,
      now,
    });
    await env.DB.prepare(
      `insert into artifact_entities (artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at)
       values (?1, ?2, 'auto_commenter', 'confirmed', 1.0, ?3, null, null, null, ?4, ?4)
       on conflict(artifact_id, entity_id) do nothing`,
    )
      .bind(input.artifactId, person.id, commenterEmail, now)
      .run();
    const commenterDomain = extractEmailDomain(commenterEmail);
    if (commenterDomain) {
      const dom = await ensureEntity(env, {
        kind: "company",
        canonicalKey: `domain:${commenterDomain}`,
        displayName: commenterDomain,
        now,
      });
      await env.DB.prepare(
        `insert into artifact_entities (artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at)
         values (?1, ?2, 'auto_commenter', 'confirmed', 1.0, ?3, null, null, null, ?4, ?4)
         on conflict(artifact_id, entity_id) do nothing`,
      )
        .bind(input.artifactId, dom.id, commenterEmail, now)
        .run();
    }
  }

  for (const email of emails) {
    const domain = extractEmailDomain(email);
    if (!domain) continue;
    const dom = await ensureEntity(env, {
      kind: "company",
      canonicalKey: `domain:${domain}`,
      displayName: domain,
      now,
    });
    await env.DB.prepare(
      `insert into artifact_entities (artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at)
       values (?1, ?2, 'auto_commenter', 'confirmed', 1.0, ?3, null, null, null, ?4, ?4)
       on conflict(artifact_id, entity_id) do nothing`,
    )
      .bind(input.artifactId, dom.id, email, now)
      .run();
  }
}

/**
 * Returns strictly ACL-filtered backlinks and bidirectional decision lineage
 * (`supersedes` / `supersededBy`) for `artifactId`.
 * Enforces `artifacts.comments = 1 and commentsReadableSql(c)` for comment refs
 * and scrubs thread/comment IDs on lineage links when comments are not readable.
 */
export async function getArtifactBacklinks(
  env: Env,
  c: Caller,
  artifactId: string,
  opts?: { limit?: number; cursor?: string },
): Promise<ArtifactBacklinksResponse> {
  const host = await readableLiveGraphArtifact(env, c, artifactId);
  if (!host) throw notFound();

  const limit = clampLimit(opts?.limit);
  const after = decodeCursor(opts?.cursor);

  const commentGate = sql`(${artifactLinks.linkKind} <> 'comment_ref' or (${artifacts.comments} = 1 and ${commentsReadableSql(c)}))`;

  // Total count computed strictly over caller-readable, non-sealed, live rows.
  const [countRow] = await pageDb(env)
    .select({ total: sql<number>`count(*)`.as("total") })
    .from(artifactLinks)
    .innerJoin(artifacts, eq(artifacts.id, artifactLinks.sourceArtifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactLinks.targetArtifactId, artifactId),
        inArray(artifactLinks.linkKind, ["artifact_ref", "comment_ref"]),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
        commentGate,
      ),
    );

  const cursorCond: SQL | undefined = after
    ? sql`(${artifactLinks.updatedAt} < ${after.at} or (${artifactLinks.updatedAt} = ${after.at} and ${artifactLinks.id} < ${after.id}))`
    : undefined;

  const backlinkRows = await pageDb(env)
    .select({
      id: artifactLinks.id,
      sourceArtifactId: artifactLinks.sourceArtifactId,
      sourceTitle: artifacts.title,
      sourceFormat: artifacts.format,
      sourceDoc: artifacts.doc,
      sourceNativeDesign: artifacts.nativeDesign,
      sourceSlides: artifacts.slides,
      linkKind: artifactLinks.linkKind,
      sourceThreadId: artifactLinks.sourceThreadId,
      sourceCommentId: artifactLinks.sourceCommentId,
      targetThreadId: artifactLinks.targetThreadId,
      targetCommentId: artifactLinks.targetCommentId,
      updatedAt: artifactLinks.updatedAt,
    })
    .from(artifactLinks)
    .innerJoin(artifacts, eq(artifacts.id, artifactLinks.sourceArtifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactLinks.targetArtifactId, artifactId),
        inArray(artifactLinks.linkKind, ["artifact_ref", "comment_ref"]),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
        commentGate,
        cursorCond,
      ),
    )
    .orderBy(desc(artifactLinks.updatedAt), desc(artifactLinks.id))
    .limit(limit + 1);

  const hasMore = backlinkRows.length > limit;
  const pageRows = hasMore ? backlinkRows.slice(0, limit) : backlinkRows;
  const backlinks: BacklinkItem[] = pageRows.map((r) => ({
    id: r.id,
    sourceArtifactId: r.sourceArtifactId,
    sourceTitle: r.sourceTitle,
    sourceFormat: apiFormat(
      r.sourceFormat,
      r.sourceDoc,
      r.sourceNativeDesign,
      r.sourceSlides,
    ),
    linkKind: r.linkKind as BacklinkItem["linkKind"],
    sourceThreadId: r.sourceThreadId,
    sourceCommentId: r.sourceCommentId,
    targetThreadId: r.targetThreadId,
    targetCommentId: r.targetCommentId,
    updatedAt: iso(r.updatedAt),
  }));
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last ? encodeCursor(last.updatedAt, last.id) : null;

  const commentsOkExpr = sql<number>`case when ${artifacts.comments} = 1 and ${commentsReadableSql(c)} then 1 else 0 end`;

  // Outgoing supersedes links (caller-readable live non-sealed targets only).
  const supersedesRows = await pageDb(env)
    .select({
      id: artifactLinks.id,
      artifactId: artifactLinks.targetArtifactId,
      title: artifacts.title,
      format: artifacts.format,
      doc: artifacts.doc,
      nativeDesign: artifacts.nativeDesign,
      slides: artifacts.slides,
      sourceThreadId: artifactLinks.sourceThreadId,
      sourceCommentId: artifactLinks.sourceCommentId,
      targetThreadId: artifactLinks.targetThreadId,
      targetCommentId: artifactLinks.targetCommentId,
      peerCommentsOk: commentsOkExpr.as("peer_comments_ok"),
      createdAt: artifactLinks.createdAt,
    })
    .from(artifactLinks)
    .innerJoin(artifacts, eq(artifacts.id, artifactLinks.targetArtifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactLinks.sourceArtifactId, artifactId),
        eq(artifactLinks.linkKind, "supersedes_decision"),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
      ),
    )
    .orderBy(desc(artifactLinks.createdAt), desc(artifactLinks.id))
    .limit(MAX_LIMIT);

  // Incoming supersededBy links (caller-readable live non-sealed sources only).
  const supersededByRows = await pageDb(env)
    .select({
      id: artifactLinks.id,
      artifactId: artifactLinks.sourceArtifactId,
      title: artifacts.title,
      format: artifacts.format,
      doc: artifacts.doc,
      nativeDesign: artifacts.nativeDesign,
      slides: artifacts.slides,
      sourceThreadId: artifactLinks.sourceThreadId,
      sourceCommentId: artifactLinks.sourceCommentId,
      targetThreadId: artifactLinks.targetThreadId,
      targetCommentId: artifactLinks.targetCommentId,
      peerCommentsOk: commentsOkExpr.as("peer_comments_ok"),
      createdAt: artifactLinks.createdAt,
    })
    .from(artifactLinks)
    .innerJoin(artifacts, eq(artifacts.id, artifactLinks.sourceArtifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactLinks.targetArtifactId, artifactId),
        eq(artifactLinks.linkKind, "supersedes_decision"),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
      ),
    )
    .orderBy(desc(artifactLinks.createdAt), desc(artifactLinks.id))
    .limit(MAX_LIMIT);

  const toLineage = (
    r: (typeof supersedesRows)[number],
    direction: LineageLinkItem["direction"],
  ): LineageLinkItem => {
    const srcOk =
      direction === "supersedes"
        ? host.commentsReadable
        : r.peerCommentsOk === 1;
    const dstOk =
      direction === "supersedes"
        ? r.peerCommentsOk === 1
        : host.commentsReadable;
    return {
      id: r.id,
      artifactId: r.artifactId,
      title: r.title,
      format: apiFormat(r.format, r.doc, r.nativeDesign, r.slides),
      direction,
      sourceThreadId: srcOk ? r.sourceThreadId : null,
      sourceCommentId: srcOk ? r.sourceCommentId : null,
      targetThreadId: dstOk ? r.targetThreadId : null,
      targetCommentId: dstOk ? r.targetCommentId : null,
      createdAt: iso(r.createdAt),
    };
  };

  return {
    artifactId,
    backlinks,
    total: Number(countRow?.total ?? 0),
    nextCursor,
    supersedes: supersedesRows.map((r) => toLineage(r, "supersedes")),
    supersededBy: supersededByRows.map((r) => toLineage(r, "superseded_by")),
  };
}

/**
 * Creates an explicit `supersedes_decision` link from `sourceArtifactId` to
 * `targetArtifactId`. Both must be live, non-archived, non-sealed, and readable
 * by `c` (service also enforces edit on `sourceArtifactId`).
 */
export async function linkSupersedesDecision(
  env: Env,
  c: Caller,
  sourceArtifactId: string,
  input: LinkArtifactInput,
): Promise<LineageLinkItem> {
  const source = await readableLiveGraphArtifact(env, c, sourceArtifactId);
  if (!source) throw notFound();
  const target = await readableLiveGraphArtifact(
    env,
    c,
    input.targetArtifactId,
  );
  if (!target) throw notFound();

  const sameArtifact = sourceArtifactId === input.targetArtifactId;
  if (
    sameArtifact &&
    (!input.sourceCommentId ||
      !input.targetCommentId ||
      input.sourceCommentId === input.targetCommentId)
  ) {
    throw new ApiError(
      "bad_request",
      "A supersedes link on the same artifact requires distinct sourceCommentId and targetCommentId.",
    );
  }

  const now = Date.now();
  const id = newId();
  const actorId = c.kind === "user" ? c.user.id : null;
  await env.DB.prepare(
    `insert into artifact_links (id, source_artifact_id, source_comment_id, source_thread_id, target_artifact_id, target_thread_id, target_comment_id, link_kind, created_by, created_at, updated_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'supersedes_decision', ?8, ?9, ?9)
     on conflict do nothing`,
  )
    .bind(
      id,
      sourceArtifactId,
      input.sourceCommentId ?? null,
      input.sourceThreadId ?? null,
      input.targetArtifactId,
      input.targetThreadId ?? null,
      input.targetCommentId ?? null,
      actorId,
      now,
    )
    .run();

  const [row] = await pageDb(env)
    .select({
      id: artifactLinks.id,
      artifactId: artifactLinks.targetArtifactId,
      title: artifacts.title,
      format: artifacts.format,
      doc: artifacts.doc,
      nativeDesign: artifacts.nativeDesign,
      slides: artifacts.slides,
      sourceThreadId: artifactLinks.sourceThreadId,
      sourceCommentId: artifactLinks.sourceCommentId,
      targetThreadId: artifactLinks.targetThreadId,
      targetCommentId: artifactLinks.targetCommentId,
      createdAt: artifactLinks.createdAt,
    })
    .from(artifactLinks)
    .innerJoin(artifacts, eq(artifacts.id, artifactLinks.targetArtifactId))
    .where(
      and(
        eq(artifactLinks.sourceArtifactId, sourceArtifactId),
        eq(artifactLinks.targetArtifactId, input.targetArtifactId),
        eq(artifactLinks.linkKind, "supersedes_decision"),
        input.sourceCommentId
          ? eq(artifactLinks.sourceCommentId, input.sourceCommentId)
          : isNull(artifactLinks.sourceCommentId),
        input.targetCommentId
          ? eq(artifactLinks.targetCommentId, input.targetCommentId)
          : isNull(artifactLinks.targetCommentId),
      ),
    )
    .limit(1);
  if (!row) throw notFound();

  return {
    id: row.id,
    artifactId: row.artifactId,
    title: row.title,
    format: apiFormat(row.format, row.doc, row.nativeDesign, row.slides),
    direction: "supersedes",
    sourceThreadId: source.commentsReadable ? row.sourceThreadId : null,
    sourceCommentId: source.commentsReadable ? row.sourceCommentId : null,
    targetThreadId: target.commentsReadable ? row.targetThreadId : null,
    targetCommentId: target.commentsReadable ? row.targetCommentId : null,
    createdAt: iso(row.createdAt),
  };
}

/** Removes explicit `supersedes_decision` link(s) between source and target. */
export async function unlinkSupersedesDecision(
  env: Env,
  c: Caller,
  sourceArtifactId: string,
  targetArtifactId: string,
): Promise<boolean> {
  const source = await readableLiveGraphArtifact(env, c, sourceArtifactId);
  if (!source) throw notFound();
  const res = await env.DB.prepare(
    `delete from artifact_links
     where source_artifact_id = ?1 and target_artifact_id = ?2 and link_kind = 'supersedes_decision'`,
  )
    .bind(sourceArtifactId, targetArtifactId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Lists confirmed (and, ONLY for callers with edit access, suggested/dismissed)
 * entities on one artifact. Comment-derived entities are gated on
 * `artifacts.comments = 1 and commentsReadableSql(c)`.
 */
export async function getArtifactEntities(
  env: Env,
  c: Caller,
  artifactId: string,
  opts?: { includeSuggested?: boolean; includeDismissed?: boolean },
): Promise<ArtifactEntitiesResponse> {
  const host = await readableLiveGraphArtifact(env, c, artifactId);
  if (!host) throw notFound();

  const statuses: EntityStatus[] = ["confirmed"];
  if (opts?.includeSuggested) statuses.push("suggested");
  if (opts?.includeDismissed) statuses.push("dismissed");

  const rows = await pageDb(env)
    .select({
      entityId: entities.id,
      kind: entities.kind,
      canonicalKey: entities.canonicalKey,
      displayName: entities.displayName,
      source: artifactEntities.source,
      status: artifactEntities.status,
      confidence: artifactEntities.confidence,
      evidence: artifactEntities.evidence,
      reviewedAt: artifactEntities.reviewedAt,
      updatedAt: artifactEntities.updatedAt,
    })
    .from(artifactEntities)
    .innerJoin(entities, eq(entities.id, artifactEntities.entityId))
    .where(
      and(
        eq(artifactEntities.artifactId, artifactId),
        inArray(artifactEntities.status, statuses),
        host.commentsReadable
          ? undefined
          : sql`${artifactEntities.source} <> 'auto_commenter'`,
      ),
    )
    .orderBy(desc(artifactEntities.updatedAt), entities.displayName);

  const items: ArtifactEntityItem[] = rows.map((r) => ({
    entityId: r.entityId,
    kind: r.kind as EntityKind,
    canonicalKey: r.canonicalKey,
    displayName: r.displayName,
    source: r.source as EntitySource,
    status: r.status as EntityStatus,
    confidence: Number(r.confidence),
    evidence: r.evidence,
    reviewedAt: r.reviewedAt == null ? null : iso(r.reviewedAt),
    updatedAt: iso(r.updatedAt),
  }));

  return { artifactId, entities: items };
}

/**
 * Tags an artifact with a canonical entity.
 * Rejects reserved server-owned canonical key prefixes (`folder:`, etc.) to
 * prevent cross-user folder existence/name oracles. Returns the stored entity's
 * canonical `kind`/`displayName` (never echoes overridden input).
 */
export async function tagArtifactEntity(
  env: Env,
  c: Caller,
  artifactId: string,
  input: TagEntityInput,
): Promise<ArtifactEntityItem> {
  const host = await readableLiveGraphArtifact(env, c, artifactId);
  if (!host) throw notFound();

  const rawExplicitKey = input.canonicalKey?.trim().toLowerCase();
  if (rawExplicitKey?.includes(":")) {
    const colon = rawExplicitKey.indexOf(":");
    const prefix = rawExplicitKey.slice(0, colon + 1);
    if (!ALLOWED_CLIENT_KEY_PREFIXES.has(prefix)) {
      throw new ApiError(
        "bad_request",
        `Reserved or unsupported canonical key prefix: ${prefix}`,
      );
    }
  }

  const now = Date.now();
  const key = canonicalEntityKey(input.kind, {
    explicitKey: input.canonicalKey,
    displayName: input.displayName,
  });
  if (key.startsWith("folder:")) {
    throw new ApiError(
      "bad_request",
      "Folder entities are managed automatically and cannot be tagged manually.",
    );
  }
  const stored = await ensureEntity(env, {
    kind: input.kind,
    canonicalKey: key,
    displayName: input.displayName,
    now,
  });
  const status: EntityStatus =
    input.status ?? (input.source === "capture_ai" ? "suggested" : "confirmed");
  const confidence =
    input.confidence ?? (input.source === "capture_ai" ? 0.8 : 1.0);
  const actorId = c.kind === "user" ? c.user.id : null;
  const reviewedAt = status === "confirmed" ? now : null;
  const reviewedBy = status === "confirmed" ? actorId : null;

  await env.DB.prepare(
    `insert into artifact_entities (artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
     on conflict(artifact_id, entity_id) do update set
       source = excluded.source,
       status = excluded.status,
       confidence = excluded.confidence,
       evidence = coalesce(excluded.evidence, artifact_entities.evidence),
       reviewed_by = excluded.reviewed_by,
       reviewed_at = excluded.reviewed_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      artifactId,
      stored.id,
      input.source,
      status,
      confidence,
      input.evidence ?? null,
      actorId,
      reviewedBy,
      reviewedAt,
      now,
    )
    .run();

  return {
    entityId: stored.id,
    kind: stored.kind,
    canonicalKey: stored.canonicalKey,
    displayName: stored.displayName,
    source: input.source,
    status,
    confidence,
    evidence: input.evidence ?? null,
    reviewedAt: reviewedAt == null ? null : iso(reviewedAt),
    updatedAt: iso(now),
  };
}

/** Confirms or dismisses an entity link on an artifact (reviewed opt-in flow). */
export async function reviewArtifactEntity(
  env: Env,
  c: Caller,
  artifactId: string,
  entityId: string,
  status: "confirmed" | "dismissed",
): Promise<ArtifactEntityItem> {
  const host = await readableLiveGraphArtifact(env, c, artifactId);
  if (!host) throw notFound();

  const now = Date.now();
  const actorId = c.kind === "user" ? c.user.id : null;
  const res = await env.DB.prepare(
    `update artifact_entities
     set status = ?1, reviewed_by = ?2, reviewed_at = ?3, updated_at = ?3
     where artifact_id = ?4 and entity_id = ?5`,
  )
    .bind(status, actorId, now, artifactId, entityId)
    .run();
  if (!res.meta.changes) throw notFound();

  const [row] = await pageDb(env)
    .select({
      entityId: entities.id,
      kind: entities.kind,
      canonicalKey: entities.canonicalKey,
      displayName: entities.displayName,
      source: artifactEntities.source,
      status: artifactEntities.status,
      confidence: artifactEntities.confidence,
      evidence: artifactEntities.evidence,
      reviewedAt: artifactEntities.reviewedAt,
      updatedAt: artifactEntities.updatedAt,
    })
    .from(artifactEntities)
    .innerJoin(entities, eq(entities.id, artifactEntities.entityId))
    .where(
      and(
        eq(artifactEntities.artifactId, artifactId),
        eq(artifactEntities.entityId, entityId),
      ),
    )
    .limit(1);
  if (!row) throw notFound();

  return {
    entityId: row.entityId,
    kind: row.kind as EntityKind,
    canonicalKey: row.canonicalKey,
    displayName: row.displayName,
    source: row.source as EntitySource,
    status: row.status as EntityStatus,
    confidence: Number(row.confidence),
    evidence: row.evidence,
    reviewedAt: row.reviewedAt == null ? null : iso(row.reviewedAt),
    updatedAt: iso(row.updatedAt),
  };
}

/** Removes an entity link from an artifact. */
export async function untagArtifactEntity(
  env: Env,
  c: Caller,
  artifactId: string,
  entityId: string,
): Promise<boolean> {
  const host = await readableLiveGraphArtifact(env, c, artifactId);
  if (!host) throw notFound();
  const res = await env.DB.prepare(
    "delete from artifact_entities where artifact_id = ?1 and entity_id = ?2",
  )
    .bind(artifactId, entityId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Lists canonical entities that have at least one caller-readable, live,
 * non-archived, non-sealed, confirmed artifact link (with comment-entity gate).
 * Escapes LIKE metacharacters and applies cursor pagination in SQL.
 */
export async function listEntities(
  env: Env,
  c: Caller,
  opts?: { kind?: EntityKind; q?: string; limit?: number; cursor?: string },
): Promise<ListEntitiesResponse> {
  const limit = clampLimit(opts?.limit);
  const q = opts?.q?.trim().toLowerCase();
  const like = q ? `%${escapeLike(q)}%` : null;
  const after = decodeCursor(opts?.cursor);

  const maxUpdated = sql<number>`max(${artifactEntities.updatedAt})`;

  const rows = await pageDb(env)
    .select({
      id: entities.id,
      kind: entities.kind,
      canonicalKey: entities.canonicalKey,
      displayName: entities.displayName,
      aliasesJson: entities.aliasesJson,
      artifactCount:
        sql<number>`count(distinct ${artifactEntities.artifactId})`.as(
          "artifact_count",
        ),
      updatedAt: maxUpdated.as("max_updated_at"),
    })
    .from(entities)
    .innerJoin(artifactEntities, eq(artifactEntities.entityId, entities.id))
    .innerJoin(artifacts, eq(artifacts.id, artifactEntities.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactEntities.status, "confirmed"),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
        commentEntityGateSql(c),
        opts?.kind ? eq(entities.kind, opts.kind) : undefined,
        like
          ? sql`(lower(${entities.displayName}) like ${like} escape '\\' or lower(${entities.canonicalKey}) like ${like} escape '\\')`
          : undefined,
      ),
    )
    .groupBy(entities.id)
    .having(
      after
        ? sql`(${maxUpdated} < ${after.at} or (${maxUpdated} = ${after.at} and ${entities.id} < ${after.id}))`
        : undefined,
    )
    .orderBy(desc(maxUpdated), desc(entities.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items: EntityItem[] = page.map((r) => ({
    id: r.id,
    kind: r.kind as EntityKind,
    canonicalKey: r.canonicalKey,
    displayName: r.displayName,
    aliases: JSON.parse(r.aliasesJson || "[]") as string[],
    artifactCount: Number(r.artifactCount),
    updatedAt: iso(Number(r.updatedAt)),
  }));
  const last = page.at(-1);
  return {
    entities: items,
    nextCursor:
      hasMore && last ? encodeCursor(Number(last.updatedAt), last.id) : null,
  };
}

/**
 * Resolves an entity reference strictly WITHIN the caller's readable ACL scope
 * so a private entity sharing a display_name can NEVER shadow a readable entity.
 * Also computes `artifactCount` and `updatedAt` from caller-readable rows only.
 */
async function resolveReadableEntity(
  env: Env,
  c: Caller,
  ref: string,
): Promise<{
  id: string;
  kind: EntityKind;
  canonicalKey: string;
  displayName: string;
  aliasesJson: string;
  artifactCount: number;
  updatedAt: number;
} | null> {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const candidates = [lower];
  if (lower.includes("@") && !lower.startsWith("email:")) {
    const norm = normalizeEmail(lower);
    if (norm) candidates.push(`email:${norm}`);
  }
  if (
    lower.includes(".") &&
    !lower.includes("@") &&
    !lower.startsWith("domain:")
  ) {
    candidates.push(`domain:${lower}`);
  }
  const candJson = JSON.stringify(candidates);

  const [row] = await pageDb(env)
    .select({
      id: entities.id,
      kind: entities.kind,
      canonicalKey: entities.canonicalKey,
      displayName: entities.displayName,
      aliasesJson: entities.aliasesJson,
      artifactCount:
        sql<number>`count(distinct ${artifactEntities.artifactId})`.as(
          "artifact_count",
        ),
      updatedAt: sql<number>`max(${artifactEntities.updatedAt})`.as(
        "max_updated_at",
      ),
    })
    .from(entities)
    .innerJoin(artifactEntities, eq(artifactEntities.entityId, entities.id))
    .innerJoin(artifacts, eq(artifacts.id, artifactEntities.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactEntities.status, "confirmed"),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
        commentEntityGateSql(c),
        sql`(${entities.id} = ${trimmed}
          or lower(${entities.canonicalKey}) in (select value from json_each(${candJson}))
          or lower(${entities.displayName}) = ${lower})`,
      ),
    )
    .groupBy(entities.id)
    .orderBy(
      sql`case
        when ${entities.id} = ${trimmed} then 0
        when lower(${entities.canonicalKey}) in (select value from json_each(${candJson})) then 1
        else 2
      end`,
      desc(sql`max(${artifactEntities.updatedAt})`),
    )
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind as EntityKind,
    canonicalKey: row.canonicalKey,
    displayName: row.displayName,
    aliasesJson: row.aliasesJson,
    artifactCount: Number(row.artifactCount),
    updatedAt: Number(row.updatedAt),
  };
}

/**
 * Permission-filtered chronological timeline for a person, company, or project.
 * Re-checks live caller authorization (`readableSql` + `notSealedPageSql` +
 * `comments = 1` + `commentsReadableSql` for comment entities and decisions)
 * on every single row. Applies `since`/`before` filters in SQL before limiting
 * and uses deterministic `(sortMs, itemKey)` cursor tie-breaking.
 */
export async function getEntityTimeline(
  env: Env,
  c: Caller,
  entityRef: string,
  opts?: {
    kinds?: EntityTimelineKind[];
    since?: string;
    before?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<EntityTimelineResponse> {
  const entity = await resolveReadableEntity(env, c, entityRef);
  if (!entity) throw notFound();

  const limit = clampLimit(opts?.limit);
  const kinds =
    opts?.kinds && opts.kinds.length > 0
      ? new Set(opts.kinds)
      : new Set<EntityTimelineKind>(["artifacts", "decisions"]);
  const sinceMs = opts?.since ? Date.parse(opts.since) : Number.NaN;
  const beforeMs = opts?.before ? Date.parse(opts.before) : Number.NaN;
  const hasSince = Number.isFinite(sinceMs);
  const hasBefore = Number.isFinite(beforeMs);

  // Resolve ALL caller-readable confirmed artifact IDs for this entity (bounded safely).
  const readableArtRows = await pageDb(env)
    .select({
      artifactId: artifacts.id,
      title: artifacts.title,
      description: artifacts.description,
      format: artifacts.format,
      doc: artifacts.doc,
      nativeDesign: artifacts.nativeDesign,
      slides: artifacts.slides,
      version: artifacts.currentVersion,
      updatedAt: artifacts.updatedAt,
      source: artifactEntities.source,
    })
    .from(artifactEntities)
    .innerJoin(artifacts, eq(artifacts.id, artifactEntities.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactEntities.entityId, entity.id),
        eq(artifactEntities.status, "confirmed"),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        notSealedPageSql(),
        readableSql(c),
        commentEntityGateSql(c),
      ),
    )
    .orderBy(desc(artifacts.updatedAt), desc(artifacts.id));

  if (readableArtRows.length === 0) throw notFound();

  const readableIds = readableArtRows.map((r) => r.artifactId);
  const readableIdSet = new Set(readableIds);

  // Batch-load caller-readable lineage pointers for those artifacts (1 bind param via json_each).
  const readableIdsJson = JSON.stringify(readableIds);
  const lineageRows = await pageDb(env)
    .select({
      sourceArtifactId: artifactLinks.sourceArtifactId,
      targetArtifactId: artifactLinks.targetArtifactId,
    })
    .from(artifactLinks)
    .where(
      and(
        eq(artifactLinks.linkKind, "supersedes_decision"),
        sql`(${artifactLinks.sourceArtifactId} in (select value from json_each(${readableIdsJson})) or ${artifactLinks.targetArtifactId} in (select value from json_each(${readableIdsJson})))`,
      ),
    );

  // Double-check every lineage peer is readable by this caller too!
  const peerIds = [
    ...new Set(
      lineageRows.flatMap((l) => [l.sourceArtifactId, l.targetArtifactId]),
    ),
  ].filter((id) => !readableIdSet.has(id));
  const allowedPeers = new Set(readableIds);
  if (peerIds.length > 0) {
    const peerIdsJson = JSON.stringify(peerIds);
    const peerRows = await pageDb(env)
      .select({ id: artifacts.id })
      .from(artifacts)
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(c))
      .where(
        and(
          sql`${artifacts.id} in (select value from json_each(${peerIdsJson}))`,
          isNull(artifacts.deletedAt),
          eq(artifacts.archived, 0),
          notSealedPageSql(),
          readableSql(c),
        ),
      );
    for (const p of peerRows) allowedPeers.add(p.id);
  }

  const supersedesMap = new Map<string, string[]>();
  const supersededByMap = new Map<string, string[]>();
  for (const l of lineageRows) {
    if (
      !allowedPeers.has(l.sourceArtifactId) ||
      !allowedPeers.has(l.targetArtifactId)
    )
      continue;
    const out = supersedesMap.get(l.sourceArtifactId) ?? [];
    if (!out.includes(l.targetArtifactId)) out.push(l.targetArtifactId);
    supersedesMap.set(l.sourceArtifactId, out);
    const inc = supersededByMap.get(l.targetArtifactId) ?? [];
    if (!inc.includes(l.sourceArtifactId)) inc.push(l.sourceArtifactId);
    supersededByMap.set(l.targetArtifactId, inc);
  }

  const timeline: Array<
    EntityTimelineItem & { sortMs: number; itemKey: string }
  > = [];

  if (kinds.has("artifacts")) {
    for (const r of readableArtRows) {
      const sortMs = r.updatedAt;
      if (hasSince && sortMs < sinceMs) continue;
      if (hasBefore && sortMs >= beforeMs) continue;
      timeline.push({
        kind: "artifact",
        artifactId: r.artifactId,
        title: r.title,
        description: r.description,
        format: apiFormat(r.format, r.doc, r.nativeDesign, r.slides),
        version: r.version,
        at: iso(sortMs),
        source: r.source as EntitySource,
        supersedes: supersedesMap.get(r.artifactId) ?? [],
        supersededBy: supersededByMap.get(r.artifactId) ?? [],
        sortMs,
        itemKey: `a:${r.artifactId}`,
      });
    }
  }

  if (kinds.has("decisions")) {
    const isGuest =
      c.kind === "anonymous" || (c.kind === "user" && isGuestRole(c.user.role));
    const qCol = isGuest
      ? sql<string | null>`uw.guest_question`
      : sql<string | null>`uw.question`;
    const optCol = isGuest
      ? sql<string | null>`uw.guest_option_label`
      : sql<string | null>`uw.option_label`;

    const decisionRows = await pageDb(env)
      .select({
        artifactId: artifacts.id,
        title: artifacts.title,
        description: artifacts.description,
        format: artifacts.format,
        doc: artifacts.doc,
        nativeDesign: artifacts.nativeDesign,
        slides: artifacts.slides,
        version: artifacts.currentVersion,
        threadId: sql<string>`uw.thread_id`,
        commentId: sql<string>`uw.comment_id`,
        question: qCol,
        optionLabel: optCol,
        at: sql<string>`uw.at`,
      })
      .from(sql`user_words uw`)
      .innerJoin(artifacts, sql`${artifacts.id} = uw.artifact_id`)
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(c))
      .where(
        and(
          sql`${artifacts.id} in (select value from json_each(${readableIdsJson}))`,
          sql`uw.kind = 'answer'`,
          isNull(artifacts.deletedAt),
          eq(artifacts.archived, 0),
          eq(artifacts.comments, 1),
          notSealedPageSql(),
          commentsReadableSql(c),
          hasSince
            ? sql`uw.at >= ${new Date(sinceMs).toISOString()}`
            : undefined,
          hasBefore
            ? sql`uw.at < ${new Date(beforeMs).toISOString()}`
            : undefined,
        ),
      )
      .orderBy(
        sql`uw.at desc`,
        sql`uw.artifact_id desc`,
        sql`uw.comment_id desc`,
      );

    for (const d of decisionRows) {
      const sortMs = Date.parse(d.at);
      if (!Number.isFinite(sortMs)) continue;
      if (hasSince && sortMs < sinceMs) continue;
      if (hasBefore && sortMs >= beforeMs) continue;
      timeline.push({
        kind: "decision",
        artifactId: d.artifactId,
        title: d.title,
        description: d.description,
        format: apiFormat(d.format, d.doc, d.nativeDesign, d.slides),
        version: d.version,
        at: d.at,
        source: null,
        threadId: d.threadId,
        commentId: d.commentId,
        question: d.question,
        optionLabel: d.optionLabel,
        supersedes: supersedesMap.get(d.artifactId) ?? [],
        supersededBy: supersededByMap.get(d.artifactId) ?? [],
        sortMs,
        itemKey: `d:${d.artifactId}:${d.threadId}:${d.commentId}`,
      });
    }
  }

  timeline.sort((a, b) =>
    b.sortMs !== a.sortMs
      ? b.sortMs - a.sortMs
      : b.itemKey < a.itemKey
        ? -1
        : b.itemKey > a.itemKey
          ? 1
          : 0,
  );

  const after = decodeCursor(opts?.cursor);
  const filtered = after
    ? timeline.filter(
        (item) =>
          item.sortMs < after.at ||
          (item.sortMs === after.at && item.itemKey < after.id),
      )
    : timeline;

  const hasMore = filtered.length > limit;
  const page = hasMore ? filtered.slice(0, limit) : filtered;
  const last = page.at(-1);

  return {
    entity: {
      id: entity.id,
      kind: entity.kind,
      canonicalKey: entity.canonicalKey,
      displayName: entity.displayName,
      aliases: JSON.parse(entity.aliasesJson || "[]") as string[],
      artifactCount: entity.artifactCount,
      updatedAt: iso(entity.updatedAt),
    },
    items: page.map(({ sortMs: _sortMs, itemKey: _itemKey, ...rest }) => rest),
    nextCursor:
      hasMore && last ? encodeCursor(last.sortMs, last.itemKey) : null,
  };
}

/** Reads the off-by-default auto-extract rule for a folder or channel. */
export async function getKgAutoExtractRule(
  env: Pick<Env, "DB">,
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
): Promise<KgAutoExtractRule> {
  const row = await env.DB.prepare(
    `select enabled, updated_at as updatedAt
     from kg_auto_extract_rules
     where scope_kind = ?1 and scope_id = ?2
     limit 1`,
  )
    .bind(scopeKind, scopeId)
    .first<{ enabled: number; updatedAt: number }>();
  return {
    scopeKind,
    scopeId,
    enabled: row?.enabled === 1,
    updatedAt: row ? iso(row.updatedAt) : null,
  };
}

/** Upserts the opt-in auto-extract rule for a folder or channel. */
export async function setKgAutoExtractRule(
  env: Pick<Env, "DB">,
  c: Caller,
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
  enabled: boolean,
): Promise<KgAutoExtractRule> {
  const now = Date.now();
  const actorId = c.kind === "user" ? c.user.id : null;
  await env.DB.prepare(
    `insert into kg_auto_extract_rules (id, scope_kind, scope_id, enabled, updated_by, created_at, updated_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     on conflict(scope_kind, scope_id) do update set
       enabled = excluded.enabled,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  )
    .bind(newId(), scopeKind, scopeId, enabled ? 1 : 0, actorId, now)
    .run();
  return {
    scopeKind,
    scopeId,
    enabled,
    updatedAt: iso(now),
  };
}

/** Exported Drizzle table refs for cleanup checks in tests/services. */
export { kgAutoExtractRules };
