import type { Format, Visibility } from "@oa/shared";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import {
  artifactAttachments,
  artifacts,
  shares,
  spaces,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { apiFormat } from "../services/doc-format.js";
import { levelSql } from "./authz-sql.js";
import { pageDb } from "./db.js";
import { callerShareOn, readableSql } from "./guard.js";
import { sealedSql } from "./sealed.js";

// #4363 document attachments. A link row (artifact_attachments) ties a parent
// page to an attached page. It never widens a page's own access, with one
// exception decided only here: a page uploaded AS an attachment
// (artifacts.attachment_only = 1) can be read, read-only, by anyone who can
// read one of its live, unarchived parents. One hop: the parent's own level
// (levelSql) decides, never another attachment link, so a chain or a cycle of
// links grants nothing further. The caller (auth/authz.ts loadAccess) applies
// it only while `artifacts.attachments` is on, only when the caller has no
// access of their own, and never to a sealed or trashed page.

/** The most pages one page may hold as attachments. */
export const MAX_ATTACHMENTS_PER_PAGE = 100;
/** The most parents a page's backlinks (`attachedTo`) name. */
const MAX_BACKLINKS = 50;

/**
 * True when `c` can read a live, unarchived parent of `attachedId` and that
 * page is still attachment-only and live. One statement; the parent is the
 * statement's `artifacts`, so levelSql (decide() in SQL: shares, folder
 * grants, space roles, team and public visibility, sealed folders) is the
 * parent's real policy.
 */
export async function inheritsAttachmentRead(
  env: Env,
  c: Caller,
  attachedId: string,
): Promise<boolean> {
  const [row] = await pageDb(env)
    .select({ ok: sql<number>`1`.as("page_reads_attachment_read") })
    .from(artifactAttachments)
    .innerJoin(
      artifacts,
      eq(artifacts.id, artifactAttachments.parentArtifactId),
    )
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactAttachments.attachedArtifactId, attachedId),
        isNull(artifacts.deletedAt),
        eq(artifacts.archived, 0),
        readableSql(c),
        sql`exists (select 1 from artifacts ch where ch.id = ${artifactAttachments.attachedArtifactId}
          and ch.attachment_only = 1 and ch.deleted_at is null)`,
      ),
    )
    .limit(1);
  return !!row;
}

/** One attachment of a page, with whether the caller reads the attached page on their own. */
export type AttachmentRow = {
  artifactId: string;
  label: string | null;
  position: number;
  attachedAt: string;
  title: string;
  format: Format;
  visibility: Visibility;
  attachmentOnly: boolean;
  sealed: boolean;
  /** The caller has their own access to the attached page (any level). */
  readable: boolean;
};

/**
 * The live attachments of `parentId` (position, then attach time), each with
 * the caller's own level on the attached page. The caller already holds read
 * on the parent (the route gate); the service decides what each row shows.
 */
export async function attachmentsOf(
  env: Env,
  c: Caller,
  parentId: string,
): Promise<AttachmentRow[]> {
  const rows = await pageDb(env)
    .select({
      artifactId: artifacts.id,
      label: artifactAttachments.label,
      position: artifactAttachments.position,
      attachedAt: artifactAttachments.createdAt,
      title: artifacts.title,
      format: artifacts.format,
      doc: artifacts.doc,
      nativeDesign: artifacts.nativeDesign,
      slides: artifacts.slides,
      visibility: artifacts.visibility,
      attachmentOnly: artifacts.attachmentOnly,
      sealed: sealedSql(),
      level: levelSql(c),
    })
    .from(artifactAttachments)
    .innerJoin(
      artifacts,
      eq(artifacts.id, artifactAttachments.attachedArtifactId),
    )
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactAttachments.parentArtifactId, parentId),
        isNull(artifacts.deletedAt),
      ),
    )
    .orderBy(
      asc(artifactAttachments.position),
      asc(artifactAttachments.createdAt),
      asc(artifactAttachments.id),
    )
    .limit(MAX_ATTACHMENTS_PER_PAGE);
  return rows.map((r) => ({
    artifactId: r.artifactId,
    label: r.label,
    position: r.position,
    attachedAt: r.attachedAt,
    title: r.title,
    format: apiFormat(r.format, r.doc, r.nativeDesign, r.slides),
    visibility: (r.visibility === "team" || r.visibility === "public"
      ? r.visibility
      : "private") as Visibility,
    attachmentOnly: r.attachmentOnly === 1,
    sealed: !!r.sealed,
    readable: r.level != null,
  }));
}

/** The page's attachment_only flag (false for a missing page). */
export async function attachmentOnlyOf(env: Env, id: string): Promise<boolean> {
  const [row] = await pageDb(env)
    .select({ only: artifacts.attachmentOnly })
    .from(artifacts)
    .where(eq(artifacts.id, id))
    .limit(1);
  return row?.only === 1;
}

/** A parent of a page, as its backlinks show it. */
export type AttachedParentRow = {
  id: string;
  title: string;
  format: Format;
  attachedAt: string;
};

/**
 * The live parents of `attachedId` that `c` can read (levelSql on each
 * parent), oldest link first. A parent the caller cannot read is never named.
 */
export async function readableParentsOf(
  env: Env,
  c: Caller,
  attachedId: string,
): Promise<AttachedParentRow[]> {
  const rows = await pageDb(env)
    .select({
      id: artifacts.id,
      title: artifacts.title,
      format: artifacts.format,
      doc: artifacts.doc,
      nativeDesign: artifacts.nativeDesign,
      slides: artifacts.slides,
      attachedAt: artifactAttachments.createdAt,
    })
    .from(artifactAttachments)
    .innerJoin(
      artifacts,
      eq(artifacts.id, artifactAttachments.parentArtifactId),
    )
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(c))
    .where(
      and(
        eq(artifactAttachments.attachedArtifactId, attachedId),
        isNull(artifacts.deletedAt),
        readableSql(c),
      ),
    )
    .orderBy(asc(artifactAttachments.createdAt), asc(artifactAttachments.id))
    .limit(MAX_BACKLINKS);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    format: apiFormat(r.format, r.doc, r.nativeDesign, r.slides),
    attachedAt: r.attachedAt,
  }));
}

export type LinkResult =
  | { kind: "linked"; created: boolean; row: AttachmentLinkRow }
  | { kind: "gone" }
  | { kind: "limit" };

export type AttachmentLinkRow = {
  label: string | null;
  position: number;
  attachedAt: string;
};

async function linkRow(
  env: Env,
  parentId: string,
  attachedId: string,
): Promise<AttachmentLinkRow | null> {
  const [row] = await pageDb(env)
    .select({
      label: artifactAttachments.label,
      position: artifactAttachments.position,
      attachedAt: artifactAttachments.createdAt,
    })
    .from(artifactAttachments)
    .where(
      and(
        eq(artifactAttachments.parentArtifactId, parentId),
        eq(artifactAttachments.attachedArtifactId, attachedId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Links `attachedId` to `parentId` (the service checked edit on the parent
 * and read on the attached page). Idempotent: an existing link keeps its
 * place and takes the new label when one is given. One statement: both pages
 * still live, and the parent under MAX_ATTACHMENTS_PER_PAGE links.
 */
export async function linkAttachment(
  env: Env,
  i: {
    id: string;
    parentId: string;
    attachedId: string;
    label: string | null;
    attachedBy: string | null;
    now: string;
  },
): Promise<LinkResult> {
  const before = await linkRow(env, i.parentId, i.attachedId);
  await pageDb(env).run(
    sql`insert into ${artifactAttachments} (id, parent_artifact_id, attached_artifact_id, label, position, attached_by, created_at)
      select ${i.id}, ${i.parentId}, ${i.attachedId}, ${i.label},
        coalesce((select max(x.position) + 1 from artifact_attachments x where x.parent_artifact_id = ${i.parentId}), 0),
        ${i.attachedBy}, ${i.now}
      where exists (select 1 from artifacts p where p.id = ${i.parentId} and p.deleted_at is null)
        and exists (select 1 from artifacts ch where ch.id = ${i.attachedId} and ch.deleted_at is null)
        and (${before !== null ? sql`1` : sql`(select count(*) from artifact_attachments x where x.parent_artifact_id = ${i.parentId}) < ${MAX_ATTACHMENTS_PER_PAGE}`})
      on conflict (parent_artifact_id, attached_artifact_id)
      do update set label = coalesce(excluded.label, artifact_attachments.label)`,
  );
  const after = await linkRow(env, i.parentId, i.attachedId);
  if (after) return { kind: "linked", created: before === null, row: after };
  const [count] = await pageDb(env)
    .select({ n: sql<number>`count(*)` })
    .from(artifactAttachments)
    .where(eq(artifactAttachments.parentArtifactId, i.parentId));
  return (count?.n ?? 0) >= MAX_ATTACHMENTS_PER_PAGE
    ? { kind: "limit" }
    : { kind: "gone" };
}

/** Deletes the link only; the attached page is never touched. Idempotent. */
export async function unlinkAttachment(
  env: Env,
  parentId: string,
  attachedId: string,
): Promise<void> {
  await pageDb(env)
    .delete(artifactAttachments)
    .where(
      and(
        eq(artifactAttachments.parentArtifactId, parentId),
        eq(artifactAttachments.attachedArtifactId, attachedId),
      ),
    );
}

/**
 * Promotes an attachment-only page into the Library (attachment_only = 0).
 * The caller already passed edit on the page. From then on only the page's
 * own access counts: readers of its parents lose the inherited read.
 */
export async function promoteAttachment(env: Env, id: string): Promise<void> {
  await pageDb(env)
    .update(artifacts)
    .set({ attachmentOnly: 0 })
    .where(and(eq(artifacts.id, id), eq(artifacts.attachmentOnly, 1)));
}

/**
 * The Library, folder and search filter: attachment-only pages stay out
 * unless `include` (the route passes it only while the flag is on).
 */
export const attachmentFilterSql = (include?: boolean): SQL | undefined =>
  include === true ? undefined : eq(artifacts.attachmentOnly, 0);
