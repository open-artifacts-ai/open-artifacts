// #3461: Make a copy of a page, like Google Docs, for anyone who can see it.
import { normalizeEmail } from "@oa/auth-core";
import {
  type ArtifactSummary,
  type CopyArtifactInput,
  DOC_ENTRY,
  DOCS_IMAGES_FLAG,
  defaultCopyTitle,
  newId,
  type ShareRole,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import {
  accessCtx,
  accessLevel,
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
import {
  decodeVersionFormat,
  encodeFormat,
  VERSION_FORMAT_STORAGE,
  type VersionFormatStorage,
} from "../db/artifact-format.js";
import { getDb } from "../db/client.js";
import { putIdempotent, retryingR2, retryRead } from "../db/retry.js";
import { shares } from "../db/schema.js";
import { shareRoleSql, storedShare } from "../db/share-role.js";
import { stmt } from "../db/stmt.js";
import { isStorageFailure } from "../db/storage-failure.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logError, logInfo } from "../log.js";
import type { ImportThread } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { noteMemberFirst } from "../services/analytics.js";
import {
  enqueueIndex,
  getSummary,
  versionEvent,
} from "../services/artifacts.js";
import { audit, userActor } from "../services/audit.js";
import { docsNeedPaid, docsUnavailable } from "../services/doc-format.js";
import { docCreationOpen } from "../services/doc-switch.js";
import { docsAvailable } from "../services/docs-available.js";
import type { ManifestEntry } from "../services/manifest.js";
import { outsideAddress, outsideSharingOn } from "../services/outside.js";
import { noteReferralStep } from "../services/referral-qualify.js";
import { MAX_SHARES } from "../services/shares.js";
import { isSlidesEnabled } from "../services/slides.js";
import { assignArtifactSlug, isSlugUrlsEnabled } from "../services/slugs.js";
import { requireSpaces } from "../services/spaces.js";
import { thumbnailType } from "../services/thumbs.js";
import { utf8Encoder } from "../util/text.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { copyDocImages, rewriteDocImageContent } from "./doc-images.js";
import { nativePredicate } from "./native-state.js";
import { authorizePage, type PageProof, pageOf } from "./proof.js";
import { seedSearchStmt } from "./version-statement-api.js";
import { allocateVersion } from "./version-writes.js";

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

type SrcVersionRow = VersionFormatStorage & {
  entry: string;
  manifest: string;
  language: string | null;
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
 * #3998: Streams are scoped to the artifact owner's StreamHub namespace.
 * Copying an artifact (including shared/public templates) must never bind the
 * new copy to the copier's own streams or opt them into agent actions.
 */
function stripOwnerCapabilities(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      ("streams" in parsed || "agent" in parsed)
    ) {
      const { streams: _dropped, agent: _agent, ...rest } = parsed;
      return JSON.stringify(rest);
    }
  } catch {
    // Keep original JSON if malformed.
  }
  return raw;
}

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
export async function copyPage(
  env: Env,
  who: RequestCaller,
  id: string,
  input: CopyArtifactInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
): Promise<ArtifactSummary> {
  requestCallerOf(who);
  if (who.kind !== "user") throw notFound();
  const user = who.user;
  if (input.folderId !== undefined) {
    const { isFoldersEnabled } = await import("../services/folders.js");
    if (!(await isFoldersEnabled(env, who, ctx))) throw notFound();
  }
  refuseViewOnly(planOfMember(user));
  const access = await accessLevel(env, who, id);
  if (!access) throw notFound();
  const orig = access.artifact;
  const origCtx = accessCtx(who, access);
  if (!can(access.level, "copy", origCtx)) {
    throw planRefusal(who, access.level, "copy", origCtx) ?? notFound();
  }
  if (orig.nativeDesign === 1) {
    const { requireDesignEnabled } = await import(
      "../services/design-enabled.js"
    );
    await requireDesignEnabled(env, who, ctx);
  }
  const copyProof = await authorizePage(env, who, id, "copy");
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
  // page-read-ok: after-authorize copies a page after authorize(copy): the copier may read the source
  const sourceGuard = await nativePredicate(env, copyProof, "copy");
  const srcVersion = await env.DB.prepare(
    `select v.entry, v.manifest, v.language, ${VERSION_FORMAT_STORAGE}
     from versions v join artifacts a on a.id = v.artifact_id
     where v.artifact_id = ? and v.version = ? and ${sourceGuard.sql}`,
  )
    .bind(orig.id, srcVersionNum, ...sourceGuard.params)
    .first<SrcVersionRow>();
  if (!srcVersion) throw notFound();
  const format = asDoc ? "markdown" : decodeVersionFormat(srcVersion);
  if (format === "slides" && !(await isSlidesEnabled(env, who, ctx)))
    throw new ApiError("bad_request", "Slides are disabled on this install.");
  const storage = encodeFormat(format);

  // Resolve target space (default: caller's personal space).
  let spaceId = user.id;
  let targetPublicLinks = true;
  let folderIn: string | null = null;
  if (input.folderId !== undefined) {
    const { folderTarget } = await import("../services/folders.js");
    const folder = await folderTarget(env, user, input.folderId, input.spaceId);
    folderIn = folder.id;
    spaceId = folder.spaceId;
    if (spaceId !== user.id) {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      targetPublicLinks = (await publishTarget(env, who, spaceId, "create"))
        .publicLinks;
    }
  } else if (input.spaceId !== undefined && input.spaceId !== user.id) {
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
  let mayBeCommitted = false;

  const cleanup = () =>
    written.length ? later(ctx, env.FILES.delete(written)) : undefined;

  try {
    if (asDoc) {
      entry = DOC_ENTRY;
      const flags = await runtimeFlags(env, flagUserOf(who), ctx);
      const imagesOn = flags[DOCS_IMAGES_FLAG];
      if (srcVersionNum === orig.currentVersion && env.DOC_ROOM) {
        const mdEntry = srcManifest.find((f) => f.path === DOC_ENTRY);
        let fallbackMd = "";
        if (mdEntry) {
          // page-read-ok: after-authorize copies a page after authorize(copy): the copier may read the source
          const obj = await env.FILES.get(mdEntry.key);
          if (obj) fallbackMd = await obj.text();
        }
        // page-read-ok: after-authorize copies a page after authorize(copy): the copier may read the source
        let liveMd = await env.DOC_ROOM.get(env.DOC_ROOM.idFromName(orig.id))
          .markdown()
          .catch(() => fallbackMd);

        // #4470: copy referenced doc images to the new artifact.
        let copiedImageBytes = 0;
        if (imagesOn) {
          const { map, copiedKeys, copiedBytes } = await copyDocImages(
            env,
            orig.id,
            newArtifactId,
            [liveMd],
          );
          written.push(...copiedKeys);
          copiedImageBytes = copiedBytes;
          if (map.size > 0) {
            liveMd = rewriteDocImageContent(
              liveMd,
              orig.id,
              newArtifactId,
              map,
            );
          }
        }

        const bytes = utf8Encoder.encode(liveMd);
        totalBytes = bytes.byteLength + copiedImageBytes;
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

        // Read all files first so we can scan for image references.
        const fileContents: { f: (typeof list)[0]; data: Uint8Array }[] = [];
        for (const f of list) {
          // page-read-ok: after-authorize copies a page after authorize(copy): the copier may read the source
          const obj = await env.FILES.get(f.key);
          if (!obj) throw notFound();
          fileContents.push({
            f,
            data: new Uint8Array(await obj.arrayBuffer()),
          });
        }

        // #4470: copy referenced doc images for older doc versions.
        const textDecoder = new TextDecoder();
        let imageMap: ReadonlyMap<string, string> | null = null;
        let copiedImageBytes = 0;
        if (imagesOn) {
          const textContents = fileContents
            .filter((fc) => fc.f.path === DOC_ENTRY || fc.f.path === "doc.json")
            .map((fc) => textDecoder.decode(fc.data));
          if (textContents.length > 0) {
            const { map, copiedKeys, copiedBytes } = await copyDocImages(
              env,
              orig.id,
              newArtifactId,
              textContents,
            );
            written.push(...copiedKeys);
            copiedImageBytes = copiedBytes;
            if (map.size > 0) imageMap = map;
          }
        }

        const prepared = fileContents.map(({ f, data }) => {
          if (imageMap && (f.path === DOC_ENTRY || f.path === "doc.json")) {
            const rewritten = rewriteDocImageContent(
              textDecoder.decode(data),
              orig.id,
              newArtifactId,
              imageMap,
            );
            return { f, bytes: utf8Encoder.encode(rewritten) };
          }
          return { f, bytes: data };
        });
        totalBytes =
          prepared.reduce((s, p) => s + p.bytes.byteLength, 0) +
          copiedImageBytes;
        await requireFreeStorage(env, Math.max(1, totalBytes));
        for (const { f, bytes } of prepared) {
          const key = `files/${newArtifactId}/${newId()}`;
          written.push(key);
          await putIdempotent(env.FILES, key, bytes, {
            httpMetadata: { contentType: f.contentType },
          });
          newManifest.push({
            path: f.path,
            key,
            size: bytes.byteLength,
            contentType: f.contentType,
            ...(f.digest && !imageMap ? { digest: f.digest } : {}),
          });
        }
      }
    } else {
      totalBytes = srcManifest.reduce((s, f) => s + f.size, 0);
      await requireFreeStorage(env, Math.max(1, totalBytes));
      for (const f of srcManifest) {
        const key = `files/${newArtifactId}/${newId()}`;
        written.push(key);
        let tries = 0;
        let lastSize = f.size;
        const { size } = await retryRead(
          "r2",
          async () => {
            tries++;
            // page-read-ok: after-authorize copies a page after authorize(copy): the copier may read the source
            const obj = await env.FILES.get(f.key);
            if (!obj) throw notFound();
            lastSize = obj.size;
            try {
              await env.FILES.put(key, obj.body, {
                httpMetadata: { contentType: f.contentType },
              });
              return { size: obj.size };
            } catch (e) {
              await obj.body?.cancel?.().catch(() => undefined);
              if (
                tries > 1 &&
                /\(10058\)$/.test(e instanceof Error ? e.message : "")
              ) {
                const head = await env.FILES.head(key).catch(() => null);
                if (head && head.size === lastSize) return { size: head.size };
              }
              if (isStorageFailure(e))
                logInfo("r2_retry", { op: "put", bucket: "FILES" });
              throw e;
            }
          },
          env.FILES,
        );
        newManifest.push({
          path: f.path,
          key,
          size,
          contentType: f.contentType,
          ...(f.digest ? { digest: f.digest } : {}),
        });
      }
    }

    // Best-effort thumbnail copy when copying the current version.
    let copiedThumb = false;
    if (srcVersionNum === orig.currentVersion && orig.hasThumbnail === 1) {
      // page-read-ok: after-authorize copies a page after authorize(copy): the copier may read the source
      const thumbObj = await env.FILES.get(`thumbs/${orig.id}.webp`).catch(
        () => null,
      );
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
      // page-read-ok: after-authorize copyArtifact lists the source page's own share rows after authorize(copy), to carry them over when asked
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

    // Copy comments if requested, comments are on, AND the caller has live comments.read on the source (#4201).
    const copiedComments =
      input.copyComments === true &&
      orig.comments === 1 &&
      can(access.level, "comments.read", origCtx)
        ? await prepareCopiedComments(
            env,
            copyProof,
            newArtifactId,
            now,
            written,
          )
        : null;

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
           current_version, capabilities, data_writers, allow_anonymous_writes, comments, comment_access, doc, native_design, slides,
           has_thumbnail, thumbnail_version, created_at, updated_at, folder_id)
         select ?, ?, ?, ?, null, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where 1${links}${
           role.sql ? ` and ${role.sql} >= 2` : ""
         }${folderIn ? " and exists (select 1 from folders f where f.id = ? and f.space_id = ? and f.deleted_at is null and f.kind = 'normal')" : ""}`,
      ).bind(
        newArtifactId,
        user.id,
        spaceId,
        title,
        orig.id,
        storage.format,
        visibility,
        asDoc
          ? '{"db":false,"viewer":false,"storage":false}'
          : stripOwnerCapabilities(orig.capabilities),
        orig.dataWriters,
        orig.allowAnonymousWrites,
        orig.comments,
        orig.commentAccess,
        orig.doc,
        storage.nativeDesign,
        format === "slides" ? 1 : 0,
        copiedThumb ? 1 : 0,
        copiedThumb ? 1 : null,
        now,
        now,
        folderIn,
        ...(links ? [spaceId] : []),
        ...role.params,
        ...(folderIn ? [folderIn, spaceId] : []),
      ),
    ];

    const bump = stmts.length;
    const manifest = JSON.stringify(newManifest);
    stmts.push(
      ...allocateVersion(env.DB, {
        id: newArtifactId,
        now,
        agent,
        userId: user.id,
        format,
        entry,
        manifest,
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
      // page-read-ok: after-authorize the audit detail of a copied share row, written for the copy the caller just made after authorize(copy)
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

    stmts.push(
      seedSearchStmt(
        env.DB,
        newArtifactId,
        format === "design" ? manifest : undefined,
      ),
    );
    const creator = creatorStmt(
      env,
      user.id,
      newArtifactId,
      now,
      storage.nativeDesign,
      manifest,
    );
    if (creator) stmts.push(creator);

    // A lost D1 reply can follow a committed copy. Keep files that may
    // already be referenced by its immutable manifest.
    mayBeCommitted = format === "design";
    const res = await env.DB.batch<{ current_version: number }>(stmts).catch(
      (error) => {
        // Only this allocation's definitive rejection proves rollback.
        // A later ancillary failure must not delete a committed native copy.
        if (
          format === "design" &&
          /\b(?:UNIQUE|CHECK|NOT NULL|FOREIGN KEY) constraint failed\b/.test(
            String((error as Error)?.message),
          )
        )
          mayBeCommitted = false;
        throw error;
      },
    );
    const createdVersion = res[bump]?.results[0]?.current_version;
    if (createdVersion === undefined) {
      if (format !== "design") await cleanup();
      mayBeCommitted = false;
      throw new ApiError(
        "conflict",
        "The space changed while copying. Please try again.",
      );
    }
    mayBeCommitted = true;

    if (await isSlugUrlsEnabled(env, who, ctx)) {
      await assignArtifactSlug(env, user.id, newArtifactId, title);
    }

    // Import the verified comment snapshot prepared before commit.
    if (copiedComments) {
      await importCopiedComments(env, newArtifactId, copiedComments);
    }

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
    noteReferralStep(env, user.id, "published_artifact", ctx);

    return getSummary(env, who, newArtifactId);
  } catch (e) {
    if (!mayBeCommitted) await cleanup();
    throw e;
  }
}

type PreparedCopiedComments = {
  toImport: ImportThread[];
  picStmts: D1PreparedStatement[];
  importedThrough: number;
};

/**
 * Re-verifies live source copy access and comments state before/after reading
 * from the source DO. Throws 404 when access was revoked; returns false when
 * comments were disabled while copy access still holds.
 */
async function verifySourceComments(
  env: Env,
  proof: PageProof<"copy">,
): Promise<boolean> {
  const fromId = pageOf(proof, "copy");
  let guard: Awaited<ReturnType<typeof nativePredicate<"copy">>>;
  try {
    guard = await nativePredicate(env, proof, "copy");
  } catch {
    throw notFound();
  }
  // page-read-ok: after-authorize re-verifies live copy access and comments setting before/after reading source DO threads
  const row = await env.DB.prepare(
    `select a.comments from artifacts a where a.id = ? and ${guard.sql}`,
  )
    .bind(fromId, ...guard.params)
    .first<{ comments: number }>();
  if (!row) throw notFound();
  if (row.comments !== 1) return false;
  // #4201: re-verify live comments.read so a mid-copy downgrade to Viewer cannot leak threads.
  const live = await accessLevel(env, guard.caller, fromId);
  return Boolean(
    live?.artifact &&
      live.artifact.comments === 1 &&
      can(live.level, "comments.read", accessCtx(guard.caller, live)),
  );
}

/**
 * Reads open and resolved comment threads (and copies attached pictures into
 * `written`) from the source artifact after re-verifying live access before
 * and after touching the source DO and picture bytes.
 */
async function prepareCopiedComments(
  env: Env,
  proof: PageProof<"copy">,
  toId: string,
  now: number,
  written: string[],
): Promise<PreparedCopiedComments | null> {
  const fromId = pageOf(proof, "copy");
  if (!(await verifySourceComments(env, proof))) return null;
  // page-read-ok: after-authorize copies threads after re-verifying live copy access
  const listed = await runtimeStub(env, fromId).commentsList("all");
  if (!(await verifySourceComments(env, proof))) return null;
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

  // Copy attached comment pictures into independent R2 keys under the new artifact.
  const oldCommentIds = [...commentMap.keys()];
  const picRows: PictureRow[] = [];
  for (let i = 0; i < oldCommentIds.length; i += 50) {
    const chunk = oldCommentIds.slice(i, i + 50);
    // page-read-ok: after-authorize copies threads after re-verifying live copy access
    const { results } = await stmt(
      env.DB,
      `select id, user_id, type, r2_key, bytes, w, h, alt, comment_id
         from comment_pictures
        where artifact_id = ?1 and received_at > 0
          and comment_id in (select value from json_each(?2))
        order by rowid`,
    )
      .bind(fromId, JSON.stringify(chunk))
      .all<PictureRow>();
    picRows.push(...results);
  }

  const picStmts: D1PreparedStatement[] = [];
  const copiedPicKeys: string[] = [];
  const writtenBeforePics = written.length;
  for (const p of picRows) {
    const mapped = commentMap.get(p.comment_id);
    if (!mapped) continue;
    // page-read-ok: after-authorize copies threads after re-verifying live copy access
    const obj = await env.FILES.get(p.r2_key).catch(() => null);
    if (!obj) continue;
    const data = new Uint8Array(await obj.arrayBuffer());
    const newKey = `files/${toId}/${newId()}`;
    written.push(newKey);
    copiedPicKeys.push(newKey);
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

  if (picRows.length > 0 && !(await verifySourceComments(env, proof))) {
    if (copiedPicKeys.length > 0) {
      const files = retryingR2(env.FILES);
      for (let i = 0; i < copiedPicKeys.length; i += 1000) {
        try {
          await files.delete(copiedPicKeys.slice(i, i + 1000));
        } catch (e) {
          logError("copy_discarded_comment_pictures_cleanup_failed", e);
          throw e;
        }
      }
      written.length = writtenBeforePics;
    }
    return null;
  }

  return { toImport, picStmts, importedThrough: tick - 1 };
}

async function importCopiedComments(
  env: Env,
  toId: string,
  prepared: PreparedCopiedComments,
): Promise<void> {
  await runtimeStub(env, toId).commentsImport(prepared.toImport);
  const stmts = [
    ...prepared.picStmts,
    stmt(
      env.DB,
      "insert into user_words_copy_origins(artifact_id, imported_through) values (?, ?)",
    ).bind(toId, prepared.importedThrough),
  ];
  await env.DB.batch(stmts);
}
