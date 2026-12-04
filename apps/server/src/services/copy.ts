// #3461: Make a copy of a page, like Google Docs, for anyone who can see it.
import { normalizeEmail } from "@oa/auth-core";
import {
  type ArtifactSummary,
  type CopyArtifactInput,
  DOC_ENTRY,
  defaultCopyTitle,
  type Format,
  type Member,
  newId,
  type ShareRole,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import {
  type Authorized,
  authorize,
  type Caller,
  callerOf,
  canCtx,
  inheritedCommentAccess,
  pageCanQuery,
  planOfMember,
  planRefusal,
  publishTarget,
  roleRankQuery,
  suspendedMember,
} from "../auth/authz.js";
import { can } from "../auth/policy.js";
import { requireFreeStorage } from "../billing/caps.js";
import { creatorStmt } from "../billing/creators.js";
import { refuseViewOnly, requireTeamPlan } from "../billing/plan.js";
import { getDb } from "../db/client.js";
import { putIdempotent } from "../db/retry.js";
import { shares } from "../db/schema.js";
import { shareRoleSql, storedShare } from "../db/share-role.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import type { ImportThread } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import { utf8Encoder } from "../util/text.js";
import type { AgentAttr } from "./agent-usage.js";
import { noteMemberFirst } from "./analytics.js";
import {
  allocateVersion,
  enqueueIndex,
  getSummary,
  versionEvent,
} from "./artifacts.js";
import { audit, userActor } from "./audit.js";
import { docsNeedPaid, docsUnavailable } from "./doc-format.js";
import { docCreationOpen } from "./doc-switch.js";
import { docsAvailable } from "./docs-available.js";
import type { ManifestEntry } from "./manifest.js";
import { outsideAddress, outsideSharingOn } from "./outside.js";
import {
  docMarkdownFor,
  recheckAccess,
  threadsFor,
  thumbnailFor,
} from "./page-reads.js";
import { seedSearchStmt } from "./search.js";
import { MAX_SHARES } from "./shares.js";
import { requireSpaces } from "./spaces.js";
import { thumbnailType } from "./thumbs.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;

const notFound = () => new ApiError("not_found", "Not found");

const later = async (ctx: Ctx | undefined, p: Promise<unknown>) => {
  const safe = p.catch((e) => logError("background_task_failed", e));
  if (ctx) ctx.waitUntil(safe);
  else await safe;
};

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

type SrcVersionRow = {
  entry: string;
  manifest: string;
  language: string | null;
  format: Format;
};

type PictureRow = {
  id: string;
  user_id: string;
  type: string;
  r2_key: string;
  bytes: number;
  w: number;
  h: number;
  alt: string | null;
  comment_id: string;
};

/**
 * Copies `id` into a brand-new artifact owned by `user` as v1.
 * - Any uncapped signed-in person who can view `id` may copy it; unreadable or
 *   deleted originals answer 404 (same as missing).
 * - Copy is private by default; `copyShares` requires share access on the
 *   original (403 otherwise) and copies its shares and visibility (downgrading
 *   `public` to `team` if the target space disables public links).
 * - `copied_from_id` records the source; `description` stays NULL in D1 and is
 *   derived dynamically on read only for viewers who can still read the
 *   original, so nothing about the original leaks to unauthorized readers or
 *   through search.
 */
export async function copyArtifact(
  env: Env,
  user: Member,
  id: string,
  input: CopyArtifactInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
): Promise<ArtifactSummary> {
  refuseViewOnly(planOfMember(user));
  const who = callerOf(user);
  // The proof of the whole copy: whoever may view the source may copy it, and
  // every read of the source below is rechecked against it before the copy is
  // committed (a revoke in the middle copies nothing).
  const access = await authorize(env, who, id, "view");
  const orig = access.artifact;
  const origCtx = {
    ...canCtx(who, orig),
    personal: access.personal,
    shareRole: access.shareRole,
    inheritedCommentAccess: inheritedCommentAccess(
      who,
      orig.visibility,
      access.spaceRank,
    ),
  };
  if (!can(access.level, "copy", origCtx)) {
    throw planRefusal(who, access.level, "copy", origCtx) ?? notFound();
  }
  const wantShares = input.copyShares === true;
  if (wantShares) {
    if (!can(access.level, "share", origCtx))
      throw new ApiError(
        "forbidden",
        "Only people who can share this page can copy its shares",
      );
    if (suspendedMember(user)) requireTeamPlan(planOfMember(user));
  }
  const asDoc = orig.doc === 1;
  if (asDoc && !docsAvailable(env))
    throw docCreationOpen(env) ? docsNeedPaid() : docsUnavailable();

  // Resolve requested version (default: currentVersion); missing -> 404.
  const srcVersionNum = input.version ?? orig.currentVersion;
  const versionGuard = pageCanQuery(env, who, "v.artifact_id", "view");
  const srcVersion = await env.DB.prepare(
    `select v.entry, v.manifest, v.language, coalesce(v.format, a.format) as format
     from versions v join artifacts a on a.id = v.artifact_id
     where v.artifact_id = ? and v.version = ? and ${versionGuard.sql}`,
  )
    .bind(orig.id, srcVersionNum, ...versionGuard.params)
    .first<SrcVersionRow>();
  if (!srcVersion) throw notFound();

  // Resolve target space (default: caller's personal space).
  let spaceId = user.id;
  let targetPublicLinks = true;
  if (input.spaceId !== undefined && input.spaceId !== user.id) {
    requireSpaces(env);
    requireTeamPlan(planOfMember(user));
    const target = await publishTarget(env, who, input.spaceId, "create");
    spaceId = target.id;
    targetPublicLinks = target.publicLinks;
  }

  // Visibility: private by default; when copying shares, match original
  // visibility, downgrading public -> team if target space disallows public links.
  let visibility = wantShares ? orig.visibility : "private";
  if (
    visibility === "public" &&
    (!targetPublicLinks || suspendedMember(user))
  ) {
    visibility = "team";
  }

  const newArtifactId = newId();
  const title = input.title ?? defaultCopyTitle(orig.title);
  const now = Date.now();
  const srcManifest = JSON.parse(srcVersion.manifest) as ManifestEntry[];

  // Materialize files into new R2 keys under files/{newArtifactId}/ so purging
  // the original never breaks the copy.
  const written: string[] = [];
  const newManifest: ManifestEntry[] = [];
  let entry = srcVersion.entry;
  let totalBytes = 0;

  const cleanup = () =>
    written.length ? later(ctx, env.FILES.delete(written)) : undefined;

  try {
    if (asDoc) {
      entry = DOC_ENTRY;
      if (srcVersionNum === orig.currentVersion && env.DOC_ROOM) {
        const mdEntry = srcManifest.find((f) => f.path === DOC_ENTRY);
        let fallbackMd = "";
        if (mdEntry) {
          // page-read-ok: after-guard the key is from the manifest selected under the guard above; a version's files are immutable
          const obj = await env.FILES.get(mdEntry.key);
          if (obj) fallbackMd = await obj.text();
        }
        // The unsaved edits in the room, released only after a recheck made after the read.
        const liveMd = await docMarkdownFor(env, access, fallbackMd);
        const bytes = utf8Encoder.encode(liveMd);
        totalBytes = bytes.byteLength;
        await requireFreeStorage(env, Math.max(1, totalBytes));
        const key = `files/${newArtifactId}/${newId()}`;
        const contentType = "text/markdown; charset=utf-8";
        written.push(key);
        await putIdempotent(env.FILES, key, liveMd, {
          httpMetadata: { contentType },
        });
        newManifest.push({
          path: DOC_ENTRY,
          key,
          size: totalBytes,
          contentType,
          digest: await sha256Hex(bytes),
        });
      } else {
        // Older saved doc version: copy doc.md (and doc.json if present) only,
        // never doc.yjs (old Yjs history). DocRoom seeds a fresh doc from them.
        const keep = srcManifest.filter(
          (f) => f.path === DOC_ENTRY || f.path === "doc.json",
        );
        const list = keep.length ? keep : srcManifest;
        totalBytes = list.reduce((s, f) => s + f.size, 0);
        await requireFreeStorage(env, Math.max(1, totalBytes));
        for (const f of list) {
          // page-read-ok: after-guard the key is from the manifest selected under the guard above; a version's files are immutable
          const obj = await env.FILES.get(f.key);
          if (!obj) throw notFound();
          const data = new Uint8Array(await obj.arrayBuffer());
          const key = `files/${newArtifactId}/${newId()}`;
          written.push(key);
          await putIdempotent(env.FILES, key, data, {
            httpMetadata: { contentType: f.contentType },
          });
          newManifest.push({
            path: f.path,
            key,
            size: data.byteLength,
            contentType: f.contentType,
            ...(f.digest ? { digest: f.digest } : {}),
          });
        }
      }
    } else {
      totalBytes = srcManifest.reduce((s, f) => s + f.size, 0);
      await requireFreeStorage(env, Math.max(1, totalBytes));
      for (const f of srcManifest) {
        // page-read-ok: after-guard the key is from the manifest selected under the guard above; a version's files are immutable
        const obj = await env.FILES.get(f.key);
        if (!obj) throw notFound();
        const data = new Uint8Array(await obj.arrayBuffer());
        const key = `files/${newArtifactId}/${newId()}`;
        written.push(key);
        await putIdempotent(env.FILES, key, data, {
          httpMetadata: { contentType: f.contentType },
        });
        newManifest.push({
          path: f.path,
          key,
          size: data.byteLength,
          contentType: f.contentType,
          ...(f.digest ? { digest: f.digest } : {}),
        });
      }
    }

    // Best-effort thumbnail copy when copying the current version.
    let copiedThumb = false;
    if (srcVersionNum === orig.currentVersion && orig.hasThumbnail === 1) {
      // The key is replaced when the page gets a new thumbnail: read through
      // the wrapper that rechecks after the fetch (a refusal copies none, and
      // the recheck before the commit below stops the copy).
      const thumbObj = await thumbnailFor(
        env,
        await authorize(env, who, orig.id, "thumbnail.read"),
      ).catch(() => null);
      if (thumbObj) {
        const thumbBytes = new Uint8Array(await thumbObj.arrayBuffer());
        const thumbKey = `thumbs/${newArtifactId}.webp`;
        written.push(thumbKey);
        await putIdempotent(env.FILES, thumbKey, thumbBytes, {
          httpMetadata: {
            contentType: thumbnailType(thumbObj.httpMetadata?.contentType),
          },
          customMetadata: { v: "1", by: "server" },
        });
        copiedThumb = true;
      }
    }

    // Collect shares to copy if requested.
    const sharesToCopy: { email: string; role: ShareRole }[] = [];
    if (wantShares) {
      const rows = await getDb(env)
        .select({
          email: shares.email,
          role: shareRoleSql<ShareRole>(),
        })
        .from(shares)
        .where(eq(shares.artifactId, orig.id))
        .limit(MAX_SHARES);
      const selfEmail = normalizeEmail(user.email);
      const allowOutside = await outsideSharingOn(env);
      const existingUsers = new Set<string>();
      if (!allowOutside && rows.length > 0) {
        const emails = rows.map((r) => r.email);
        const { results } = await env.DB.prepare(
          "select email from users where email in (select value from json_each(?1))",
        )
          .bind(JSON.stringify(emails))
          .all<{ email: string }>();
        for (const u of results) existingUsers.add(u.email);
      }
      for (const r of rows) {
        const norm = normalizeEmail(r.email);
        if (!norm || norm === selfEmail) continue;
        if (
          !allowOutside &&
          outsideAddress(env, norm) &&
          !existingUsers.has(norm)
        )
          continue;
        sharesToCopy.push({ email: norm, role: r.role });
      }
    }

    const links =
      spaceId !== user.id && visibility === "public"
        ? " and not exists (select 1 from spaces where id = ? and kind = 'shared' and public_links = 0)"
        : "";
    const role =
      spaceId !== user.id
        ? roleRankQuery(env, who, spaceId)
        : { sql: "", params: [] as unknown[] };

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `insert into artifacts (id, owner_id, space_id, title, description, copied_from_id, format, visibility,
           current_version, capabilities, data_writers, allow_anonymous_writes, comments, comment_access, doc,
           has_thumbnail, thumbnail_version, created_at, updated_at)
         select ?, ?, ?, ?, null, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where 1${links}${
           role.sql ? ` and ${role.sql} >= 2` : ""
         }`,
      ).bind(
        newArtifactId,
        user.id,
        spaceId,
        title,
        orig.id,
        asDoc ? "markdown" : srcVersion.format,
        visibility,
        asDoc
          ? '{"db":false,"viewer":false,"storage":false}'
          : orig.capabilities,
        orig.dataWriters,
        orig.allowAnonymousWrites,
        orig.comments,
        orig.commentAccess,
        orig.doc,
        copiedThumb ? 1 : 0,
        copiedThumb ? 1 : null,
        now,
        now,
        ...(links ? [spaceId] : []),
        ...role.params,
      ),
    ];

    const bump = stmts.length;
    stmts.push(
      ...allocateVersion(env.DB, {
        id: newArtifactId,
        now,
        agent,
        userId: user.id,
        format: asDoc ? "markdown" : srcVersion.format,
        entry,
        manifest: JSON.stringify(newManifest),
        language: asDoc ? null : srcVersion.language,
        message: null,
      }),
    );

    for (const s of sharesToCopy) {
      const stored = storedShare(s.role);
      const shareId = newId();
      stmts.push(
        env.DB.prepare(
          `insert into shares (artifact_id, email, role, can_comment, created_by, created_at, share_id)
           select ?1, ?2, ?3, ?4, ?5, ?6, ?7
           where exists (select 1 from artifacts where id = ?1 and deleted_at is null)`,
        ).bind(
          newArtifactId,
          s.email,
          stored.role,
          stored.canComment,
          user.id,
          now,
          shareId,
        ),
      );
      stmts.push(
        audit(
          env,
          "artifact.share",
          { type: "artifact", id: newArtifactId },
          userActor(user.id),
          {
            spaceId,
            detail: { role: s.role },
            detailSql: {
              sql: `case
                when exists (select 1 from users where email = ?)
                  then json_object('granteeUserId', (select id from users where email = ?))
                else json_object(
                  'shareRowId', (select rowid from shares where artifact_id = ? and email = ?),
                  'shareId', (select share_id from shares where artifact_id = ? and email = ?)
                )
              end`,
              args: [
                s.email,
                s.email,
                newArtifactId,
                s.email,
                newArtifactId,
                s.email,
              ],
            },
            when: { sql: "changes() > 0", args: [] },
          },
        ),
      );
    }

    if (sharesToCopy.length > 0) {
      // Clear trigger-written legacy_viewer_comments rows (0054) so explicit
      // viewer shares stay viewers on the copy rather than becoming commenters.
      stmts.push(
        env.DB.prepare(
          "delete from legacy_viewer_comments where artifact_id = ?",
        ).bind(newArtifactId),
      );
    }

    stmts.push(seedSearchStmt(env.DB, newArtifactId));
    const creator = creatorStmt(env, user.id, newArtifactId, now);
    if (creator) stmts.push(creator);

    // Everything of the source is read by now (its comments too): the last
    // recheck, made after the last read and before anything of the copy is
    // committed. A reader whose access ended in the middle copies nothing.
    const fromComments =
      input.copyComments === true && orig.comments === 1
        ? await readSourceComments(env, who, orig.id, now)
        : null;
    await recheckAccess(env, access, "view");

    const res = await env.DB.batch<{ current_version: number }>(stmts);
    const createdVersion = res[bump]?.results[0]?.current_version;
    if (createdVersion === undefined) {
      await cleanup();
      throw new ApiError(
        "conflict",
        "The space changed while copying. Please try again.",
      );
    }

    // Copy comments if requested AND comments are on for the original artifact.
    if (fromComments)
      await writeCopiedComments(env, fromComments, newArtifactId, now);

    await later(
      ctx,
      Promise.all([
        enqueueIndex(
          env,
          newArtifactId,
          1,
          !copiedThumb,
          versionEvent(user, agent, now),
        ),
        noteMemberFirst(env, user.id, "first_page_published", ctx),
      ]),
    );

    return getSummary(env, who, newArtifactId);
  } catch (e) {
    await cleanup();
    throw e;
  }
}

type SourceComments = {
  toImport: ImportThread[];
  /** old comment id -> its copy */
  commentMap: Map<string, { threadId: string; commentId: string }>;
  picRows: PictureRow[];
  /** The clock after the last timestamp handed out. */
  tick: number;
};

/**
 * Reads the open and resolved comment threads (and the rows of attached
 * pictures) of `fromId`, with fresh ids and fresh timestamps, keeping authors
 * and open/resolved status. Only reads: the threads through the wrapper that
 * rechecks after the fetch, the picture rows under the guard.
 */
async function readSourceComments(
  env: Env,
  who: Caller,
  fromId: string,
  now: number,
): Promise<SourceComments | null> {
  const commentsProof: Authorized<"comments.read"> = await authorize(
    env,
    who,
    fromId,
    "comments.read",
  );
  const listed = await threadsFor(env, commentsProof, "all");
  const srcThreads = listed.threads.filter((t) => t.comments.length > 0);
  if (srcThreads.length === 0) return null;

  // Preserve chronological order with fresh monotonically increasing timestamps.
  const ordered = [...srcThreads].reverse();
  let tick = now;
  const nextIso = () => new Date(tick++).toISOString();
  const commentMap = new Map<string, { threadId: string; commentId: string }>();
  const toImport: ImportThread[] = [];

  for (const t of ordered) {
    const newThreadId = newId();
    const anchor =
      t.anchor.kind === "note"
        ? { kind: "note" as const }
        : { ...t.anchor, version: 1 };
    const importedComments = t.comments.map((c) => {
      const newCommentId = newId();
      commentMap.set(c.id, { threadId: newThreadId, commentId: newCommentId });
      return {
        id: newCommentId,
        body: c.body || c.ask?.question || "",
        author: c.author,
        deleted: c.deleted,
        createdAt: nextIso(),
      };
    });
    const createdAt = importedComments[0]?.createdAt ?? nextIso();
    const activityAt =
      importedComments[importedComments.length - 1]?.createdAt ?? createdAt;
    toImport.push({
      id: newThreadId,
      anchor,
      version: 1,
      status: t.status,
      resolvedBy: t.status === "resolved" ? t.resolvedBy : null,
      resolvedAt: t.status === "resolved" ? activityAt : null,
      createdAt,
      activityAt,
      comments: importedComments,
    });
  }

  // The rows of the attached comment pictures, selected under the guard.
  const oldCommentIds = [...commentMap.keys()];
  const picRows: PictureRow[] = [];
  for (let i = 0; i < oldCommentIds.length; i += 50) {
    const chunk = oldCommentIds.slice(i, i + 50);
    const guard = pageCanQuery(env, who, "cp.artifact_id", "comments.read");
    const { results } = await stmt(
      env.DB,
      `select cp.id, cp.user_id, cp.type, cp.r2_key, cp.bytes, cp.w, cp.h, cp.alt, cp.comment_id
         from comment_pictures cp
        where cp.artifact_id = ? and cp.received_at > 0
          and cp.comment_id in (select value from json_each(?))
          and ${guard.sql}
        order by cp.rowid`,
    )
      .bind(fromId, JSON.stringify(chunk), ...guard.params)
      .all<PictureRow>();
    picRows.push(...results);
  }
  return { toImport, commentMap, picRows, tick };
}

/** Writes what readSourceComments read into the new page: the pictures into independent R2 keys under it, the threads into its store. */
async function writeCopiedComments(
  env: Env,
  from: SourceComments,
  toId: string,
  now: number,
): Promise<void> {
  const { toImport, commentMap, picRows, tick } = from;
  const picStmts: D1PreparedStatement[] = [];
  for (const p of picRows) {
    const mapped = commentMap.get(p.comment_id);
    if (!mapped) continue;
    // page-read-ok: after-guard the picture row was selected under the guard just before the commit; the bytes behind a row's key are immutable
    const obj = await env.FILES.get(p.r2_key).catch(() => null);
    if (!obj) continue;
    const data = new Uint8Array(await obj.arrayBuffer());
    const newKey = `files/${toId}/${newId()}`;
    await putIdempotent(env.FILES, newKey, data, {
      httpMetadata: { contentType: p.type },
    });
    picStmts.push(
      stmt(
        env.DB,
        `insert into comment_pictures
           (id, artifact_id, user_id, type, r2_key, bytes, w, h, alt, comment_id, thread_id, created_at, received_at)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)`,
      ).bind(
        newId(),
        toId,
        p.user_id,
        p.type,
        newKey,
        data.byteLength,
        p.w,
        p.h,
        p.alt,
        mapped.commentId,
        mapped.threadId,
        now,
      ),
    );
  }

  // page-read-ok: writer imports the copied threads into the new page; releases nothing
  await runtimeStub(env, toId).commentsImport(toImport);
  picStmts.push(
    stmt(
      env.DB,
      "insert into user_words_copy_origins(artifact_id, imported_through) values (?, ?)",
    ).bind(toId, tick - 1),
  );
  await env.DB.batch(picStmts);
}
