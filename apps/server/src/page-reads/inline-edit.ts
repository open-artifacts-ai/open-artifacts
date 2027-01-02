import {
  bytesHead,
  canonicalPresenterNotesJson,
  checkEntry,
  contentTypeFor,
  detectBinary,
  type Format,
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_SOURCE_LIMITS,
  INLINE_TOO_LARGE_MESSAGE,
  type InlineEditInput,
  type InlineEditResult,
  type InlineEditSourceInput,
  type InlineEditSourceResult,
  inferLanguage,
  isSourceEditableMetadata,
  isUtf8Text,
  LIMITS,
  type Member,
  newId,
  normalizePath,
  type PresenterNotes,
  SLIDES_MANIFEST_PATH,
  textHead,
  viewerPath,
} from "@oa/shared";
import {
  accessCtx,
  authorize,
  type Caller,
  callerOf,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { requireFreeStorage } from "../billing/caps.js";
import { creatorStmt } from "../billing/creators.js";
import { isViewOnly, planError, refuseViewOnly } from "../billing/plan.js";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  INLINE_EDIT_CONTENT_HASH_HEADER,
  INLINE_EDIT_USER_HEADER,
  INLINE_EDIT_VERSION_HEADER,
} from "../inline-edit/room.js";
import { logError } from "../log.js";
import { enqueueIndex, versionEvent } from "../services/artifacts.js";
import { apiFormat, storedFormat } from "../services/doc-format.js";
import { applyInlineEditPatches } from "../services/inline-edit-patch.js";
import { EDIT_MAX_BYTES, type ManifestEntry } from "../services/manifest.js";
import { seedSearchStmt } from "../services/search.js";
import {
  checkSlidesManifestSize,
  consumeSlidesManifest,
  isSlidesManualEditEnabled,
  parseSlidesManifest,
} from "../services/slides.js";
import {
  serializeSlidesManifestWithinLimit,
  syncSlidesManifestFromHtml,
} from "../services/slides-manifest-sync.js";
import { getUser } from "../services/users.js";
import { sha256Sink } from "../util/digest.js";
import { isWellFormed, utf8Encoder, utf8Length } from "../util/text.js";
import { mintRequestCaller, type RequestCaller } from "./caller.js";
import {
  isUnifyMarkdownEnabled,
  markdownReadOnlyReason,
  markdownReadOnlyRefusal,
} from "./doc-migrate.js";
import { authorizePage, type PageProof, pageOf } from "./proof.js";
import { clearPreviousSlidesBodyStmt } from "./slide-writes.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;

const notFound = () => new ApiError("not_found", "Not found");

const later = async (ctx: Ctx | undefined, p: Promise<unknown>) => {
  const safe = p.catch((e) => logError("background_task_failed", e));
  if (ctx) ctx.waitUntil(safe);
  else await safe;
};

const versionConflict = (currentVersion: number, expectedVersion: number) =>
  new ApiError(
    "version_conflict",
    `Version ${currentVersion} is current. Reload the latest version before editing.`,
    { currentVersion, expectedVersion },
  );

/** Grace window before a superseded coalesced R2 key may be garbage-collected (1 hour). */
export const INLINE_EDIT_GC_GRACE_MS = 60 * 60 * 1000;
const INLINE_EDIT_GC_BATCH = 100;

/**
 * Deferred GC for superseded R2 objects from coalesced inline-edit saves (#4143).
 * Never deletes a key before `INLINE_EDIT_GC_GRACE_MS` has elapsed (well past
 * any in-flight content request or concurrent `restoreVersion()`), and NEVER
 * deletes a key still referenced by any `versions` row.
 */
export async function sweepSupersededInlineEditKeys(
  env: Env,
  now = Date.now(),
): Promise<{ deleted: number; kept: number }> {
  const cutoff = now - INLINE_EDIT_GC_GRACE_MS;
  const db = env.DB;
  const { results } = await db
    .prepare(
      `select k.r2_key,
              exists (
                select 1 from versions v
                where v.artifact_id = k.artifact_id
                  and instr(v.manifest, k.r2_key) > 0
              ) as still_used
       from inline_edit_superseded_keys k
       where k.superseded_at < ?1
       order by k.superseded_at
       limit ?2`,
    )
    .bind(cutoff, INLINE_EDIT_GC_BATCH)
    .all<{ r2_key: string; still_used: number }>();

  if (results.length === 0) return { deleted: 0, kept: 0 };

  const toDelete: string[] = [];
  let kept = 0;
  for (const row of results) {
    if (row.still_used === 0) toDelete.push(row.r2_key);
    else kept++;
  }

  if (toDelete.length > 0) {
    await env.FILES.delete(toDelete);
  }

  const processedKeys = results.map((r) => r.r2_key);
  await db
    .prepare(
      "delete from inline_edit_superseded_keys where r2_key in (select value from json_each(?1))",
    )
    .bind(JSON.stringify(processedKeys))
    .run();

  return { deleted: toDelete.length, kept };
}

export interface SigningManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface SigningVersionSnapshot {
  version: number;
  manifestJson: string;
  files: SigningManifestFile[];
}

/** Max size allowed for non-streaming `arrayBuffer()` fallback if an R2 stub lacks `.body`. */
const MAX_NON_STREAM_SIGNING_HASH_BYTES = 1_048_576; // 1 MiB

async function hashR2Object(
  obj: R2ObjectBody,
  remaining = Number.POSITIVE_INFINITY,
): Promise<{ sha256: string; bytes: number }> {
  const tooLarge = () =>
    new ApiError("bad_request", "This version is too large to review.");
  if (obj.size > remaining) {
    await obj.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (obj.body) {
    const sink = sha256Sink();
    const writer = sink.writable.getWriter();
    const reader = obj.body.getReader();
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          bytes += value.byteLength;
          if (bytes > remaining) {
            await reader.cancel().catch(() => {});
            throw tooLarge();
          }
          await writer.write(value);
        }
      }
      await writer.close();
    } catch (e) {
      await writer.abort(e).catch(() => {});
      throw e;
    } finally {
      reader.releaseLock();
    }
    return { sha256: await sink.hex(), bytes };
  }
  const hasBoundedObjSize =
    typeof obj.size === "number" &&
    Number.isFinite(obj.size) &&
    obj.size >= 0 &&
    obj.size <= MAX_NON_STREAM_SIGNING_HASH_BYTES;
  if (!hasBoundedObjSize) {
    const sizeLabel =
      typeof obj.size === "number" && Number.isFinite(obj.size)
        ? String(obj.size)
        : "unknown";
    throw new ApiError(
      "too_large",
      `Artifact version file (${sizeLabel} bytes) cannot be hashed without a readable stream`,
    );
  }
  const buf = new Uint8Array(await obj.arrayBuffer());
  if (buf.byteLength > remaining) throw tooLarge();
  return { sha256: await sha256Hex(buf), bytes: buf.byteLength };
}

/**
 * Reads a single consistent `(version, manifest)` snapshot and streams each R2
 * file sequentially through SHA-256 for e-signing (#4005, #4143) without
 * retaining file bodies in Worker memory. Returning the exact `manifestJson`
 * lets `buildSignatureRequestCreateStmts` atomically bind the signature request
 * to that manifest and clear `edit_session_id = NULL`, eliminating any TOCTOU
 * window with coalesced inline edits.
 */
export async function readVersionSnapshotForSigning(
  env: Env,
  who: Caller,
  artifactId: string,
  requestedVersion?: number,
  budget?: { files: number; bytes: number },
): Promise<SigningVersionSnapshot> {
  await authorize(env, who, artifactId, "publish");
  const row =
    requestedVersion !== undefined
      ? await env.DB.prepare(
          `select version, manifest
           from versions
           where artifact_id = ?1 and version = ?2`,
        )
          .bind(artifactId, requestedVersion)
          .first<{ version: number; manifest: string }>()
      : await env.DB.prepare(
          `select version, manifest
           from versions
           where artifact_id = ?1
           order by version desc
           limit 1`,
        )
          .bind(artifactId)
          .first<{ version: number; manifest: string }>();

  if (!row) {
    throw new ApiError("not_found", "Artifact version not found");
  }

  let entries: ManifestEntry[];
  try {
    entries = JSON.parse(row.manifest);
    if (
      !Array.isArray(entries) ||
      entries.some(
        (e) => typeof e?.path !== "string" || typeof e.key !== "string",
      )
    )
      throw Error();
  } catch {
    throw new ApiError("bad_request", "Invalid signing manifest.");
  }
  if (budget && entries.length > budget.files)
    throw new ApiError("bad_request", "This version is too large to review.");
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  if (sorted.length === 0) {
    throw new ApiError("bad_request", "Artifact version has no files to sign");
  }

  if (
    budget &&
    (sorted.some((f) => !Number.isSafeInteger(f.size) || f.size < 0) ||
      sorted.reduce((total, f) => total + f.size, 0) > budget.bytes)
  ) {
    throw new ApiError("bad_request", "This version is too large to review.");
  }
  let remaining = budget?.bytes ?? Number.POSITIVE_INFINITY;
  const files: SigningManifestFile[] = [];
  for (const entry of sorted) {
    const obj = await env.FILES.get(entry.key);
    if (!obj) {
      throw new ApiError("not_found", "Artifact version file missing");
    }
    const { sha256, bytes } = await hashR2Object(obj, remaining);
    remaining -= bytes;
    files.push({ path: entry.path, sha256, bytes });
  }

  return { version: row.version, manifestJson: row.manifest, files };
}

export interface SignatureRequestCreateParams {
  requestId: string;
  artifactId: string;
  ownerId: string;
  version: number;
  contentHash: string;
  manifestJson: string;
  supersedesId: string | null;
  title: string;
  message: string | null;
  consentTextVersion: string;
  now: number;
  review?: { sql: string; params: unknown[] };
}

/**
 * Builds the atomic D1 batch statements that create a `signature_requests` row
 * ONLY while `versions.manifest` still equals the exact manifest hashed into
 * `contentHash`, and atomically clears `versions.edit_session_id = NULL` so no
 * coalesced inline edit can ever race with or mutate a signed version (#4143).
 */
export function buildSignatureRequestCreateStmts(
  db: D1Database,
  params: SignatureRequestCreateParams,
): {
  stmts: D1PreparedStatement[];
  insertIndex: number;
  supersedeUpdateIndex: number | null;
} {
  const {
    requestId,
    artifactId,
    ownerId,
    version,
    contentHash,
    manifestJson,
    supersedesId,
    title,
    message,
    consentTextVersion,
    now,
  } = params;

  const freezeVersionStmt = db
    .prepare(
      `UPDATE versions
       SET edit_session_id = NULL
       WHERE artifact_id = ?1
         AND version = ?2
         AND manifest = ?3
         AND EXISTS (
           SELECT 1 FROM signature_requests WHERE id = ?4
         )`,
    )
    .bind(artifactId, version, manifestJson, requestId);

  if (supersedesId) {
    return {
      stmts: [
        db
          .prepare(
            `UPDATE signature_requests
             SET status = 'superseded', updated_at = ?1
             WHERE id = ?2
               AND artifact_id = ?3
               AND status IN ('pending', 'declined', 'withdrawn')
               AND EXISTS (
                 SELECT 1 FROM versions
                 WHERE artifact_id = ?3
                   AND version = ?4
                   AND manifest = ?5
               )`,
          )
          .bind(now, supersedesId, artifactId, version, manifestJson),
        db
          .prepare(
            `INSERT INTO signature_requests (
              id, artifact_id, owner_id, version, content_hash, status, supersedes_id,
              title, message, consent_text_version, certificate_json, certificate_sig,
              certificate_kid, created_at, completed_at, updated_at
            )
            SELECT ?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7, ?8, ?9, NULL, NULL, NULL, ?10, NULL, ?10
            WHERE EXISTS (
              SELECT 1 FROM signature_requests
              WHERE id = ?6 AND artifact_id = ?2 AND status = 'superseded'
            )
            AND NOT EXISTS (
              SELECT 1 FROM signature_requests WHERE supersedes_id = ?6
            )
            AND EXISTS (
              SELECT 1 FROM versions
              WHERE artifact_id = ?2
                AND version = ?4
                AND manifest = ?11
            )`,
          )
          .bind(
            requestId,
            artifactId,
            ownerId,
            version,
            contentHash,
            supersedesId,
            title,
            message,
            consentTextVersion,
            now,
            manifestJson,
          ),
        db
          .prepare(
            `INSERT INTO signature_events (
              id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
            )
            SELECT ?1, ?2, NULL, 'request.superseded', ?3, 'user', ?4, ?5
            WHERE EXISTS (
              SELECT 1 FROM signature_requests WHERE id = ?6
            )`,
          )
          .bind(
            newId(),
            supersedesId,
            ownerId,
            JSON.stringify({ supersededBy: requestId, newVersion: version }),
            now,
            requestId,
          ),
        freezeVersionStmt,
      ],
      insertIndex: 1,
      supersedeUpdateIndex: 0,
    };
  }

  return {
    stmts: [
      db
        .prepare(
          `INSERT INTO signature_requests (
            id, artifact_id, owner_id, version, content_hash, status, supersedes_id,
            title, message, consent_text_version, certificate_json, certificate_sig,
            certificate_kid, created_at, completed_at, updated_at
          )
          SELECT ?1, ?2, ?3, ?4, ?5, 'pending', NULL, ?6, ?7, ?8, NULL, NULL, NULL, ?9, NULL, ?9
          WHERE EXISTS (
            SELECT 1 FROM versions
            WHERE artifact_id = ?2
              AND version = ?4
              AND manifest = ?10
          ) ${params.review ? "AND (" + params.review.sql + ")" : ""}`,
        )
        .bind(
          requestId,
          artifactId,
          ownerId,
          version,
          contentHash,
          title,
          message,
          consentTextVersion,
          now,
          manifestJson,
          ...(params.review?.params ?? []),
        ),
      freezeVersionStmt,
    ],
    insertIndex: 0,
    supersedeUpdateIndex: null,
  };
}

/**
 * Authorizes an inline edit request before reading/validating the JSON body.
 * - For Slides when `requireSlidesManualEdit` is set, requires
 *   `slides.manual_edit`, else 404
 * - Non-viewable / trashed artifact -> 404 (no existence oracle)
 * - Plan-locked editor/owner -> 403 plan_required / plan_read_only
 * - Signed-in viewer / commenter / capped guest -> 403 forbidden
 * - Uncapped owner / editor -> returns verified PageProof<"view">
 */
export async function authorizeInlineEdit(
  env: Env,
  who: RequestCaller,
  user: Member,
  artifactId: string,
  ctx?: Ctx,
  opts?: { requireSlidesManualEdit?: boolean },
): Promise<PageProof<"view">> {
  const proof = await authorizePage(env, who, artifactId, "view");
  if (
    opts?.requireSlidesManualEdit &&
    proof.artifact.slides === 1 &&
    !(await isSlidesManualEditEnabled(env, who, ctx))
  ) {
    throw notFound();
  }
  // #6162: refuse inline/source editing on read-only legacy Markdown backups
  // when `docs.unify_markdown` is enabled (never silently overwrite >1.5 MB or
  // companion-file backups).
  if (
    !proof.sealed &&
    proof.artifact.doc === 0 &&
    proof.artifact.format === "markdown" &&
    proof.artifact.nativeDesign === 0 &&
    proof.artifact.slides === 0
  ) {
    const { unify, imagesOn } = await isUnifyMarkdownEnabled(env, user, ctx);
    if (unify) {
      const reason = await markdownReadOnlyReason(
        env,
        proof.artifact.id,
        proof.artifact.currentVersion,
        { imagesOn },
      );
      if (reason) throw markdownReadOnlyRefusal(reason);
    }
  }
  if (!evalCan(proof.level, "publish", accessCtx(who, proof))) {
    const memberLock = planOfMember(user)?.lock ?? null;
    const lock =
      who.kind === "user" &&
      (who.cap === "plan" || (!who.cap && isViewOnly(memberLock)))
        ? memberLock
        : null;
    if (lock && who.kind === "user" && !suspendedMember(user)) {
      const uncapped = await authorize(
        env,
        { ...who, cap: null },
        artifactId,
        "publish",
      )
        .then(() => true)
        .catch(
          (e) =>
            e instanceof ApiError &&
            (e.code === "plan_read_only" || e.code === "plan_required"),
        );
      if (uncapped) throw planError(lock);
    }
    throw new ApiError("forbidden", "Inline editing requires editor access.");
  }
  refuseViewOnly(planOfMember(user));
  return proof;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Deterministic SHA-256 hash of a version's full bundle manifest state.
 * Used as the single consistent hash domain for InlineEditRoom conflict
 * detection and reload-reset checks across both HTML/Markdown visual edits
 * and multi-file (e.g. CSS-only) coalesced source edits.
 */
export async function computeManifestStateHash(
  entries: readonly ManifestEntry[],
): Promise<string> {
  const canonical = [...entries]
    .map((e) => ({
      path: e.path,
      key: e.key,
      size: e.size,
      digest: e.digest ?? null,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256Hex(utf8Encoder.encode(JSON.stringify(canonical)));
}

function parseStoredSlidesNotes(raw: string | null): PresenterNotes {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PresenterNotes;
    }
  } catch {
    // Ignore corrupt legacy JSON and hash empty notes deterministically.
  }
  return {};
}

async function computeSlidesRoomStateHash(
  entries: readonly ManifestEntry[],
  presenterNotesRaw: string | null,
): Promise<string> {
  const rawBundleStateHash = await computeManifestStateHash(entries);
  const notesJson = canonicalPresenterNotesJson(
    parseStoredSlidesNotes(presenterNotesRaw),
  );
  return sha256Hex(utf8Encoder.encode(`${rawBundleStateHash}:${notesJson}`));
}

type CurrentVersionRow = {
  entry: string;
  manifest: string;
  language: string | null;
  slides: number;
  presenter_notes: string | null;
  format: Format | null;
  created_by: string;
  agent_name: string | null;
  agent_via: string | null;
  agent_identity: string | null;
  edit_session_id: string | null;
  has_signature_request: number;
};

export type OnInlineEditCommitted = (
  version: number,
  event: ReturnType<typeof versionEvent>,
) => Promise<void> | void;

function editorDisplayName(user: Member): string {
  const raw = (user.name ?? "").trim();
  if (raw) return raw.slice(0, 80);
  const local = user.email.split("@")[0]?.trim();
  return (local || "Editor").slice(0, 80);
}

function editorInitials(displayName: string): string {
  const parts = displayName
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  const single = parts[0] ?? "E";
  return single.slice(0, 2).toUpperCase();
}

/** Validates that a verified artifact proof is eligible for inline editing (HTML/Markdown/Slides, non-doc, non-design, non-sealed). */
export function assertInlineEditEligible(
  proof: PageProof<"view">,
): "html" | "markdown" | "slides" {
  const a = proof.artifact;
  if (proof.sealed) {
    throw new ApiError(
      "forbidden",
      "Inline editing is not supported on memory pages.",
    );
  }
  const artifactFormat = apiFormat(a.format, a.doc, a.nativeDesign, a.slides);
  if (
    a.doc === 1 ||
    a.nativeDesign === 1 ||
    (artifactFormat !== "html" &&
      artifactFormat !== "markdown" &&
      artifactFormat !== "slides")
  ) {
    throw new ApiError(
      "unsupported_format",
      `Inline editing is only supported for html, markdown, and slides artifacts (got ${artifactFormat}).`,
      { format: artifactFormat },
    );
  }
  return artifactFormat;
}

/** Validates that a verified artifact proof is eligible for raw Edit Source (HTML/Markdown/code, non-doc, non-slides, non-sealed). */
export function assertInlineEditSourceEligible(
  proof: PageProof<"view">,
): "html" | "markdown" | "code" {
  const a = proof.artifact;
  if (proof.sealed) {
    throw new ApiError(
      "forbidden",
      "Inline editing is not supported on memory pages.",
    );
  }
  const artifactFormat = apiFormat(a.format, a.doc, a.nativeDesign, a.slides);
  if (
    a.doc === 1 ||
    a.slides === 1 ||
    a.nativeDesign === 1 ||
    (artifactFormat !== "html" &&
      artifactFormat !== "markdown" &&
      artifactFormat !== "code")
  ) {
    throw new ApiError(
      "unsupported_format",
      `Source editing is only supported for html, markdown, and code artifacts (got ${artifactFormat}).`,
      { format: artifactFormat },
    );
  }
  return artifactFormat;
}

/**
 * Connects a verified interactive owner/editor to the artifact's live
 * InlineEditRoom WebSocket inside ArtifactRuntime (#4143 Slice 3).
 */
export async function connectInlineEditRoom(
  env: Env,
  proof: PageProof<"view">,
  user: Member,
  authzAt: number,
): Promise<Response> {
  assertInlineEditEligible(proof);
  const id = pageOf(proof, "view");
  const displayName = editorDisplayName(user);
  const initials = editorInitials(displayName);
  let currentContentHash: string | null = null;
  try {
    const row = await env.DB.prepare(
      "select manifest, slides, presenter_notes from versions where artifact_id = ?1 and version = ?2",
    )
      .bind(id, proof.artifact.currentVersion)
      .first<{
        manifest: string;
        slides: number;
        presenter_notes: string | null;
      }>();
    if (row) {
      const entries = JSON.parse(row.manifest) as ManifestEntry[];
      currentContentHash =
        row.slides === 1
          ? await computeSlidesRoomStateHash(entries, row.presenter_notes)
          : await computeManifestStateHash(entries);
    }
  } catch {
    // Non-fatal: room still works with version-based checks if digest lookup fails.
  }
  const { ACTOR_HEADER, AUTHZ_AT_HEADER, runtimeStub } = await import(
    "../runtime/do.js"
  );
  return runtimeStub(env, id).fetch("https://runtime.invalid/inline-edit", {
    headers: {
      Upgrade: "websocket",
      [ACTOR_HEADER]: `u:${user.id}`,
      [AUTHZ_AT_HEADER]: String(authzAt),
      [INLINE_EDIT_VERSION_HEADER]: String(proof.artifact.currentVersion),
      [INLINE_EDIT_USER_HEADER]: JSON.stringify({
        userId: user.id,
        displayName,
        initials,
      }),
      ...(currentContentHash
        ? { [INLINE_EDIT_CONTENT_HASH_HEADER]: currentContentHash }
        : {}),
    },
  });
}

/**
 * Persists coalesced edits from InlineEditRoom through Slice 1's surgical patch
 * engine after re-verifying live flag + Owner/Editor ACL (#4143 Slice 3).
 */
export async function persistInlineEditFromRoom(
  env: Env,
  artifactId: string,
  userId: string,
  input: InlineEditInput,
  onCommitted?: OnInlineEditCommitted,
): Promise<InlineEditResult> {
  const user = await getUser(env, userId);
  if (!user) {
    throw new ApiError("forbidden", "Inline editing access was revoked.");
  }
  const who = mintRequestCaller(callerOf(user));
  const proof = await authorizeInlineEdit(
    env,
    who,
    user,
    artifactId,
    undefined,
    {
      requireSlidesManualEdit: true,
    },
  );
  return applyInlineEdit(env, proof, user, input, undefined, onCommitted);
}

/**
 * Applies surgical leaf-text patches to an HTML or Markdown artifact with
 * session-coalesced versioning (#4143):
 * - First save in an `editSessionId` allocates a new human-attributed version vN+1.
 * - Subsequent auto-saves within the same `editSessionId` by the same editor
 *   coalesce into that session's version as long as it is still the latest
 *   version, no other actor published, and no signature request (#4005) exists
 *   for that version.
 * - Previously signed versions are NEVER mutated: if a signature request exists
 *   on the current version, a brand-new version vN+1 is allocated instead.
 * - Quiet by default: re-indexes search and emits viewer version event, with
 *   zero unsolicited agent bus notifications.
 */
export async function applyInlineEdit(
  env: Env,
  proof: PageProof<"view">,
  user: Member,
  input: InlineEditInput,
  ctx?: Ctx,
  onCommitted?: OnInlineEditCommitted,
): Promise<InlineEditResult> {
  const id = pageOf(proof, "view");
  const a = proof.artifact;

  assertInlineEditEligible(proof);

  // Bound total patch text payload before touching D1/R2.
  let patchBytes = 0;
  for (const p of input.patches) {
    patchBytes += utf8Length(p.beforeText) + utf8Length(p.afterText);
    if (patchBytes > INLINE_EDIT_LIMITS.maxRequestTextBytes) {
      throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
        path: "patches",
        reason: "too_large",
      });
    }
  }

  const expected = input.expectedVersion;
  if (expected !== a.currentVersion) {
    throw versionConflict(a.currentVersion, expected);
  }

  const db = env.DB;
  const cur = await db
    .prepare(
      `select v.entry, v.manifest, v.language, v.slides, v.presenter_notes, v.format,
              v.created_by, v.agent_name, v.agent_via, v.agent_identity,
              v.edit_session_id,
              exists (
                select 1 from signature_requests sr
                where sr.artifact_id = v.artifact_id and sr.version = v.version
              ) as has_signature_request
       from versions v
       where v.artifact_id = ?1 and v.version = ?2`,
    )
    .bind(id, expected)
    .first<CurrentVersionRow>();
  if (!cur) throw notFound();

  const isSlides = cur.slides === 1;
  const versionFormat: Format = isSlides
    ? "slides"
    : (cur.format ?? (a.format as Format));
  if (
    versionFormat !== "html" &&
    versionFormat !== "markdown" &&
    versionFormat !== "slides"
  ) {
    throw new ApiError(
      "unsupported_format",
      `Inline editing is only supported for html, markdown, and slides artifacts (got ${versionFormat}).`,
      { format: versionFormat },
    );
  }

  const entries = JSON.parse(cur.manifest) as ManifestEntry[];
  const entryFile = entries.find((m) => m.path === cur.entry);
  if (!entryFile) {
    throw new ApiError(
      "internal",
      "The artifact entry file is missing from the current version manifest.",
    );
  }
  if (entryFile.size > EDIT_MAX_BYTES) {
    throw new ApiError(
      "too_large",
      `The entry file exceeds the ${EDIT_MAX_BYTES}-byte inline edit limit.`,
      { path: cur.entry, reason: "too_large" },
    );
  }

  const obj = await env.FILES.get(entryFile.key);
  if (!obj) {
    throw new ApiError(
      "internal",
      "The artifact entry file is missing from storage.",
    );
  }

  let sourceText: string;
  try {
    sourceText = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(await obj.arrayBuffer());
  } catch {
    throw new ApiError(
      "bad_request",
      "The entry file is not valid UTF-8 text and cannot be edited inline.",
      { path: cur.entry, reason: "not_text" },
    );
  }

  const outcome = applyInlineEditPatches(
    sourceText,
    versionFormat === "slides" ? "html" : versionFormat,
    input.patches,
  );
  if (!outcome.ok) {
    if (outcome.code === "conflict") {
      throw new ApiError("conflict", outcome.message, {
        reason: outcome.reason,
        patchIndex: outcome.patchIndex,
        ...(outcome.actualText !== undefined
          ? { actualText: outcome.actualText }
          : {}),
        ...(outcome.matchCount !== undefined
          ? { matchCount: outcome.matchCount }
          : {}),
      });
    }
    throw new ApiError("bad_request", outcome.message, {
      reason: outcome.reason,
      patchIndex: outcome.patchIndex,
    });
  }

  const patchedText = outcome.content;
  const wellFormed = isWellFormed(patchedText);
  const patchedBytes = utf8Encoder.encode(patchedText);
  const newSize = patchedBytes.byteLength;
  if (newSize > LIMITS.fileBytes) {
    throw new ApiError(
      "too_large",
      `"${cur.entry}" exceeds the ${LIMITS.fileBytes}-byte limit.`,
      { path: cur.entry, reason: "too_large" },
    );
  }

  // Sync slides.json title/text for touched slides in the same saved version (#5250 Phase 1).
  let nextSlidesManifestUpdate: {
    entry: ManifestEntry;
    json: string;
    bytes: Uint8Array;
    digest: string;
    newKey: string;
  } | null = null;
  if (isSlides) {
    const manifestEntry = entries.find((m) => m.path === SLIDES_MANIFEST_PATH);
    if (manifestEntry) {
      const manifestObj = await env.FILES.get(manifestEntry.key);
      if (manifestObj) {
        const currentManifest = await consumeSlidesManifest(manifestObj);
        const synced = syncSlidesManifestFromHtml(
          currentManifest,
          patchedText,
          input.patches,
        );
        if (synced && synced !== currentManifest) {
          const serialized = serializeSlidesManifestWithinLimit(
            synced,
            currentManifest,
          );
          if (serialized) {
            checkSlidesManifestSize(serialized.bytes.byteLength);
            parseSlidesManifest(serialized.bytes);
            const digest = await sha256Hex(serialized.bytes);
            nextSlidesManifestUpdate = {
              entry: manifestEntry,
              json: serialized.json,
              bytes: serialized.bytes,
              digest,
              newKey: `files/${id}/${newId()}`,
            };
          }
        }
      }
    }
  }

  let totalBundleBytes = newSize;
  for (const m of entries) {
    if (m.path === cur.entry) continue;
    if (nextSlidesManifestUpdate && m.path === SLIDES_MANIFEST_PATH) {
      totalBundleBytes += nextSlidesManifestUpdate.bytes.byteLength;
    } else {
      totalBundleBytes += m.size;
    }
  }
  if (totalBundleBytes > LIMITS.publishBytes) {
    throw new ApiError(
      "too_large",
      `Bundle exceeds the ${LIMITS.publishBytes}-byte publish limit.`,
      { path: "files", reason: "too_large" },
    );
  }

  const sniff = wellFormed ? textHead(patchedText) : bytesHead(patchedBytes);
  const entryRefusal = checkEntry(
    cur.entry,
    versionFormat,
    sniff.head,
    sniff.truncated,
  );
  if (entryRefusal) {
    throw new ApiError("binary_entry", entryRefusal.message, {
      path: cur.entry,
      reason: entryRefusal.reason,
    });
  }

  const canCoalesce =
    cur.edit_session_id === input.editSessionId &&
    cur.created_by === user.id &&
    cur.agent_name === null &&
    cur.agent_via === null &&
    cur.agent_identity === null &&
    cur.slides === (isSlides ? 1 : 0) &&
    cur.has_signature_request === 0;

  if (!canCoalesce) {
    await requireFreeStorage(env, 1);
  }

  const contentHash = await sha256Hex(patchedBytes);
  const newKey = `files/${id}/${newId()}`;
  const contentType = entryFile.contentType || contentTypeFor(cur.entry);
  const uploadedKeys: string[] = [];
  try {
    await putIdempotent(
      env.FILES,
      newKey,
      wellFormed ? patchedText : patchedBytes,
      { httpMetadata: { contentType } },
    );
    uploadedKeys.push(newKey);
    if (nextSlidesManifestUpdate) {
      const manifestContentType =
        nextSlidesManifestUpdate.entry.contentType ||
        contentTypeFor(SLIDES_MANIFEST_PATH);
      await putIdempotent(
        env.FILES,
        nextSlidesManifestUpdate.newKey,
        nextSlidesManifestUpdate.json,
        { httpMetadata: { contentType: manifestContentType } },
      );
      uploadedKeys.push(nextSlidesManifestUpdate.newKey);
    }
  } catch (e) {
    if (uploadedKeys.length > 0) {
      await env.FILES.delete(uploadedKeys).catch((err) =>
        logError("inline_edit_orphan_delete_failed", err),
      );
    }
    throw e;
  }

  const cleanupNewKey = async () => {
    await env.FILES.delete(uploadedKeys).catch((e) =>
      logError("inline_edit_orphan_delete_failed", e),
    );
  };

  const now = Date.now();

  const enqueueUncertainNewKey = async () => {
    // When a D1 batch throws, the commit outcome is uncertain (e.g. a lost
    // response after commit). Never delete uploaded keys synchronously; enqueue
    // them for deferred GC which only deletes keys unreferenced by `versions`.
    for (const k of uploadedKeys) {
      await db
        .prepare(
          `insert or ignore into inline_edit_superseded_keys (
             r2_key, artifact_id, superseded_at
           ) values (?1, ?2, ?3)`,
        )
        .bind(k, id, now)
        .run()
        .catch((e) => logError("inline_edit_uncertain_key_enqueue_failed", e));
    }
  };

  const newManifestEntries: ManifestEntry[] = entries.map((m) => {
    if (m.path === cur.entry) {
      return {
        path: m.path,
        key: newKey,
        size: newSize,
        contentType,
        digest: contentHash,
      };
    }
    if (nextSlidesManifestUpdate && m.path === SLIDES_MANIFEST_PATH) {
      return {
        path: m.path,
        key: nextSlidesManifestUpdate.newKey,
        size: nextSlidesManifestUpdate.bytes.byteLength,
        contentType:
          nextSlidesManifestUpdate.entry.contentType ||
          contentTypeFor(SLIDES_MANIFEST_PATH),
        digest: nextSlidesManifestUpdate.digest,
      };
    }
    return m;
  });
  const newManifestJson = JSON.stringify(newManifestEntries);
  const bundleStateHash = isSlides
    ? await computeSlidesRoomStateHash(newManifestEntries, cur.presenter_notes)
    : await computeManifestStateHash(newManifestEntries);
  const message = input.message ?? null;
  const slidesFlag = isSlides ? 1 : 0;

  // Path A: Atomic session-coalesced update of the active human session version.
  if (canCoalesce) {
    const oldKeys: string[] = [];
    if (entryFile.key !== newKey) oldKeys.push(entryFile.key);
    if (
      nextSlidesManifestUpdate &&
      nextSlidesManifestUpdate.entry.key !== nextSlidesManifestUpdate.newKey
    ) {
      oldKeys.push(nextSlidesManifestUpdate.entry.key);
    }
    const coalesceStmts: D1PreparedStatement[] = [
      db
        .prepare(
          `update versions
           set manifest = ?1,
               text_indexed = 0,
               index_failed = 0,
               created_at = ?2,
               message = coalesce(?3, message)
           where artifact_id = ?4
             and version = ?5
             and manifest = ?8
             and presenter_notes is ?9
             and edit_session_id = ?6
             and created_by = ?7
             and agent_name is null
             and agent_via is null
             and agent_identity is null
             and slides = ?10
             and not exists (
               select 1 from signature_requests sr
               where sr.artifact_id = versions.artifact_id
                 and sr.version = versions.version
             )
             and exists (
               select 1 from artifacts a
               where a.id = versions.artifact_id
                 and a.deleted_at is null
                 and a.current_version = ?5
                 and a.doc = 0
                 and a.slides = ?10
             )
           returning version`,
        )
        .bind(
          newManifestJson,
          now,
          message,
          id,
          expected,
          input.editSessionId,
          user.id,
          cur.manifest,
          cur.presenter_notes,
          slidesFlag,
        ),
      db
        .prepare(
          `update artifacts
           set updated_at = ?1
           where id = ?2
             and deleted_at is null
             and current_version = ?3
             and exists (
               select 1 from versions v
               where v.artifact_id = artifacts.id
                 and v.version = ?3
                 and v.edit_session_id = ?4
                 and v.created_by = ?5
                 and v.manifest = ?6
             )`,
        )
        .bind(now, id, expected, input.editSessionId, user.id, newManifestJson),
    ];
    for (const oldKey of oldKeys) {
      // Never delete superseded R2 objects synchronously: warm content
      // requests and concurrent restoreVersion() calls may still reference them.
      // Record them atomically for deferred GC after INLINE_EDIT_GC_GRACE_MS.
      coalesceStmts.push(
        db
          .prepare(
            `insert or ignore into inline_edit_superseded_keys (
               r2_key, artifact_id, superseded_at
             )
             select ?1, ?2, ?3
             where exists (
               select 1 from versions v
               where v.artifact_id = ?2
                 and v.version = ?4
                 and v.manifest = ?5
             )`,
          )
          .bind(oldKey, id, now, expected, newManifestJson),
      );
    }

    let coalescedVersion: number | undefined;
    let confirmedCasMiss = false;
    try {
      const batch = await db.batch<{ version: number }>(coalesceStmts);
      const first = batch[0];
      coalescedVersion = first?.results?.[0]?.version;
      confirmedCasMiss =
        Array.isArray(first?.results) &&
        first.results.length === 0 &&
        first.meta?.changes === 0;
    } catch (e) {
      await enqueueUncertainNewKey();
      throw e;
    }

    if (coalescedVersion === expected) {
      // Opportunistically sweep expired unreferenced keys past the grace window.
      await later(ctx, sweepSupersededInlineEditKeys(env, now));
      // Quiet by default: re-index search + viewer version frame, ZERO bus pings.
      const ev = {
        ...versionEvent(user, null, now),
        contentHash: bundleStateHash,
        coalesced: true,
      };
      if (onCommitted) {
        await onCommitted(coalescedVersion, ev);
      } else {
        await later(ctx, enqueueIndex(env, id, coalescedVersion, true, ev));
      }
      return {
        id,
        version: coalescedVersion,
        previousVersion: expected,
        coalesced: true,
        editSessionId: input.editSessionId,
        contentHash,
        appliedPatches: outcome.appliedPatches,
        url: appOrigin(env) + viewerPath(id),
      };
    }

    let fallthroughToPathB = false;
    try {
      const live = await db
        .prepare(
          `select a.current_version as v,
                  v.manifest as manifest,
                  v.presenter_notes as presenter_notes,
                  exists (
                    select 1 from signature_requests sr
                    where sr.artifact_id = a.id and sr.version = ?2
                  ) as signed
           from artifacts a
           left join versions v on v.artifact_id = a.id and v.version = ?2
           where a.id = ?1 and a.deleted_at is null`,
        )
        .bind(id, expected)
        .first<{
          v: number;
          manifest: string | null;
          presenter_notes: string | null;
          signed: number;
        }>();
      if (!live) {
        throw notFound();
      }
      if (
        live.v !== expected ||
        live.manifest !== cur.manifest ||
        live.presenter_notes !== cur.presenter_notes
      ) {
        throw versionConflict(live.v, expected);
      }
      if (live.signed === 0) {
        throw versionConflict(live.v, expected);
      }
      await requireFreeStorage(env, 1);
      fallthroughToPathB = true;
    } finally {
      if (!fallthroughToPathB) {
        if (confirmedCasMiss) {
          await cleanupNewKey();
        } else {
          await enqueueUncertainNewKey();
        }
      }
    }
  }

  // Path B: Atomic allocation of a brand-new human-attributed version vN+1.
  // Guards BOTH `current_version = expected` AND the exact `manifest` (and
  // `presenter_notes` for slides) read on `expected`, so a concurrent
  // coalescing edit on `expected` cannot be lost.
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `update artifacts
         set current_version = current_version + 1,
             updated_at = ?1,
             last_agent_name = null,
             last_agent_version = null
         where id = ?2
           and deleted_at is null
           and current_version = ?3
           and doc = 0
           and slides = ?5
           and exists (
             select 1 from versions v
             where v.artifact_id = artifacts.id
               and v.version = ?3
               and v.manifest = ?4
               and v.presenter_notes is ?6
           )
         returning current_version`,
      )
      .bind(now, id, expected, cur.manifest, slidesFlag, cur.presenter_notes),
    db
      .prepare(
        `insert into versions (
           artifact_id, version, entry, manifest, slides, presenter_notes,
           language, message, agent_name, agent_version, agent_via,
           agent_identity, created_by, created_at, format, edit_session_id
         )
         select id, current_version, ?1, ?2, ?11, ?12,
                ?3, ?4, null, null, null,
                null, ?5, ?6, ?7, ?8
         from artifacts
         where id = ?9
           and deleted_at is null
           and current_version = ?10`,
      )
      .bind(
        cur.entry,
        newManifestJson,
        cur.language,
        message,
        user.id,
        now,
        storedFormat(versionFormat),
        input.editSessionId,
        id,
        expected + 1,
        slidesFlag,
        isSlides ? cur.presenter_notes : null,
      ),
    ...(isSlides ? [clearPreviousSlidesBodyStmt(db, id)] : []),
    seedSearchStmt(db, id),
  ];
  const creator = creatorStmt(env, user.id, id, now, 0);
  if (creator) stmts.push(creator);

  let newVersion: number | undefined;
  let confirmedCasMiss = false;
  try {
    const res = await db.batch<{ current_version: number }>(stmts);
    const first = res[0];
    newVersion = first?.results?.[0]?.current_version;
    confirmedCasMiss =
      Array.isArray(first?.results) &&
      first.results.length === 0 &&
      first.meta?.changes === 0;
  } catch (e) {
    // Commit outcome is uncertain on any D1 batch error; never delete `newKey`
    // synchronously. Enqueue it for deferred GC (which checks `versions`).
    await enqueueUncertainNewKey();
    const msg = String((e as Error)?.message ?? "");
    if (msg.includes("UNIQUE constraint failed: versions")) {
      const row = await db
        .prepare(
          "select current_version as v from artifacts where id = ?1 and deleted_at is null",
        )
        .bind(id)
        .first<{ v: number }>();
      throw row
        ? versionConflict(Math.max(row.v, expected), expected)
        : notFound();
    }
    throw e;
  }

  if (newVersion === undefined) {
    if (confirmedCasMiss) {
      // Proven CAS miss (0 rows updated and no RETURNING row): `newKey` was
      // definitely never committed. Delete it BEFORE the conflict reread so a
      // failed reread cannot strand it.
      await cleanupNewKey();
    } else {
      // Ambiguous or non-zero `meta.changes` without a RETURNING row: never
      // synchronously delete `newKey`; defer to reference-checked GC instead.
      await enqueueUncertainNewKey();
    }
    const row = await db
      .prepare(
        "select current_version as v from artifacts where id = ?1 and deleted_at is null",
      )
      .bind(id)
      .first<{ v: number }>();
    if (!row) throw notFound();
    throw versionConflict(row.v, expected);
  }

  // Quiet by default: re-index search + viewer version frame, ZERO bus pings.
  const ev = {
    ...versionEvent(user, null, now),
    contentHash: bundleStateHash,
    coalesced: false,
  };
  if (onCommitted) {
    await onCommitted(newVersion, ev);
  } else {
    await later(ctx, enqueueIndex(env, id, newVersion, true, ev));
  }

  return {
    id,
    version: newVersion,
    previousVersion: expected,
    coalesced: false,
    editSessionId: input.editSessionId,
    contentHash,
    appliedPatches: outcome.appliedPatches,
    url: appOrigin(env) + viewerPath(id),
  };
}

/**
 * Applies raw UTF-8 source edits to one or more existing text files in an
 * HTML (single or multi-file bundle), Markdown, or `code` artifact (#4143 Slice 4).
 *
 * Security & correctness guarantees:
 * - Only updates paths already present in the current version manifest.
 * - Rejects binary/non-UTF-8 existing assets and binary/non-UTF-8 new content
 *   via `sniff.ts` (`isUtf8Text`, `detectBinary`, `checkEntry`).
 * - Reuses session-coalesced versioning (`edit_session_id`), signed-version
 *   immutability (#4005), deferred R2 GC, and `expectedVersion` 409 conflict checks.
 * - Quiet by default: re-indexes search and broadcasts viewer version frame,
 *   with zero unsolicited `oa-bus` pings.
 */
export async function applyInlineEditSource(
  env: Env,
  proof: PageProof<"view">,
  user: Member,
  input: InlineEditSourceInput,
  ctx?: Ctx,
): Promise<InlineEditSourceResult> {
  const id = pageOf(proof, "view");
  const a = proof.artifact;

  assertInlineEditSourceEligible(proof);

  // Normalize paths, reject duplicates, and bound total UTF-8 size before touching D1/R2.
  const seenPaths = new Set<string>();
  const normalizedFiles: Array<{
    path: string;
    content: string;
    bytes: Uint8Array;
    expectedDigest?: string;
  }> = [];
  let totalEditBytes = 0;

  for (const file of input.files) {
    const norm = normalizePath(file.path);
    if (!norm.ok) {
      throw new ApiError(
        "bad_request",
        `Invalid file path "${file.path}": ${norm.error}`,
        { path: file.path, reason: norm.error },
      );
    }
    if (seenPaths.has(norm.path)) {
      throw new ApiError(
        "bad_request",
        `Duplicate file path "${norm.path}" in source edit request.`,
        { path: norm.path, reason: "duplicate_path" },
      );
    }
    seenPaths.add(norm.path);

    if (!isWellFormed(file.content)) {
      throw new ApiError(
        "binary_entry",
        `"${norm.path}" contains invalid UTF-8 sequences and cannot be saved as text.`,
        { path: norm.path, reason: "not_text" },
      );
    }
    const bytes = utf8Encoder.encode(file.content);
    if (bytes.byteLength > INLINE_EDIT_SOURCE_LIMITS.maxFileBytes) {
      throw new ApiError(
        "too_large",
        `"${norm.path}" exceeds the ${INLINE_EDIT_SOURCE_LIMITS.maxFileBytes}-byte source edit limit.`,
        { path: norm.path, reason: "too_large" },
      );
    }
    totalEditBytes += bytes.byteLength;
    if (totalEditBytes > INLINE_EDIT_SOURCE_LIMITS.maxTotalBytes) {
      throw new ApiError(
        "too_large",
        `Source edit payload exceeds the ${INLINE_EDIT_SOURCE_LIMITS.maxTotalBytes}-byte limit.`,
        { path: "files", reason: "too_large" },
      );
    }

    const sniff = bytesHead(bytes);
    const binKind = detectBinary(sniff.head);
    if (binKind) {
      throw new ApiError(
        "binary_entry",
        `"${norm.path}" is ${binKind}, not text, and cannot be saved in Edit Source.`,
        { path: norm.path, reason: "binary" },
      );
    }
    if (!isUtf8Text(bytes, false)) {
      throw new ApiError(
        "binary_entry",
        `"${norm.path}" is not valid UTF-8 text and cannot be saved in Edit Source.`,
        { path: norm.path, reason: "not_text" },
      );
    }
    normalizedFiles.push({
      path: norm.path,
      content: file.content,
      bytes,
      ...(file.expectedDigest !== undefined
        ? { expectedDigest: file.expectedDigest }
        : {}),
    });
  }

  const expected = input.expectedVersion;
  if (expected !== a.currentVersion) {
    throw versionConflict(a.currentVersion, expected);
  }

  const db = env.DB;
  const cur = await db
    .prepare(
      `select v.entry, v.manifest, v.language, v.slides, v.format,
              v.created_by, v.agent_name, v.agent_via, v.agent_identity,
              v.edit_session_id,
              exists (
                select 1 from signature_requests sr
                where sr.artifact_id = v.artifact_id and sr.version = v.version
              ) as has_signature_request
       from versions v
       where v.artifact_id = ?1 and v.version = ?2`,
    )
    .bind(id, expected)
    .first<CurrentVersionRow>();
  if (!cur) throw notFound();

  const versionFormat: Format =
    cur.slides === 1 ? "slides" : (cur.format ?? (a.format as Format));
  if (
    versionFormat !== "html" &&
    versionFormat !== "markdown" &&
    versionFormat !== "code"
  ) {
    throw new ApiError(
      "unsupported_format",
      `Source editing is only supported for html, markdown, and code artifacts (got ${versionFormat}).`,
      { format: versionFormat },
    );
  }

  const entries = JSON.parse(cur.manifest) as ManifestEntry[];
  const byPath = new Map(entries.map((m) => [m.path, m]));
  const entryExisting = byPath.get(cur.entry);
  let liveEntryDigest: string | null = entryExisting?.digest ?? null;
  const willEditEntry = seenPaths.has(cur.entry);

  // Always resolve the canonical entry-file SHA-256 digest when missing from manifest
  // whenever we either need to verify expectedContentHash or return contentHash for a
  // non-entry save (never mix a manifest hash on return with an entry-byte hash on compare).
  if (
    !liveEntryDigest &&
    entryExisting &&
    (input.expectedContentHash !== undefined || !willEditEntry)
  ) {
    const entryObj = await env.FILES.get(entryExisting.key);
    if (entryObj) {
      const entryBuf = new Uint8Array(await entryObj.arrayBuffer());
      liveEntryDigest = await sha256Hex(entryBuf);
    }
  }

  // Verify expectedContentHash against the live entry digest BEFORE writing R2 so a
  // concurrent same-version coalesced visual or source save is never silently overwritten.
  if (input.expectedContentHash !== undefined) {
    if (
      liveEntryDigest === null ||
      liveEntryDigest !== input.expectedContentHash
    ) {
      throw versionConflict(a.currentVersion, expected);
    }
  }

  // Verify every targeted file exists in the current bundle and is UTF-8 text (never binary).
  const staged = new Map<
    string,
    {
      existing: ManifestEntry;
      content: string;
      bytes: Uint8Array;
      contentType: string;
      digest: string;
      newKey: string;
    }
  >();

  for (const file of normalizedFiles) {
    const existing = byPath.get(file.path);
    if (!existing) {
      throw new ApiError(
        "bad_request",
        `File "${file.path}" does not exist in the current artifact bundle.`,
        { path: file.path, reason: "file_not_found" },
      );
    }
    if (!isSourceEditableMetadata(existing.path, existing.contentType)) {
      throw new ApiError(
        "binary_entry",
        `"${existing.path}" is a binary asset and cannot be edited as text.`,
        { path: existing.path, reason: "binary" },
      );
    }
    if (existing.size > EDIT_MAX_BYTES) {
      throw new ApiError(
        "too_large",
        `"${existing.path}" exceeds the ${EDIT_MAX_BYTES}-byte source edit limit.`,
        { path: existing.path, reason: "too_large" },
      );
    }

    // Authoritative full-file UTF-8 / binary validation on the existing R2 bytes
    // (not just the first 8 KiB) so text-labelled files with late NUL/non-UTF-8 bytes stay locked.
    const existingObj = await env.FILES.get(existing.key);
    if (!existingObj) {
      throw new ApiError(
        "internal",
        `File "${existing.path}" is missing from storage.`,
      );
    }
    const existingBytes = new Uint8Array(await existingObj.arrayBuffer());
    if (existingBytes.byteLength > EDIT_MAX_BYTES) {
      throw new ApiError(
        "too_large",
        `"${existing.path}" exceeds the ${EDIT_MAX_BYTES}-byte source edit limit.`,
        { path: existing.path, reason: "too_large" },
      );
    }
    const existingHead = bytesHead(existingBytes).head;
    if (
      detectBinary(existingHead) !== null ||
      !isUtf8Text(existingBytes, false)
    ) {
      throw new ApiError(
        "binary_entry",
        `"${existing.path}" contains binary or non-UTF-8 bytes and cannot be edited as text.`,
        { path: existing.path, reason: "not_text" },
      );
    }

    // Compare per-file expectedDigest (when supplied) against the live file bytes so
    // concurrent same-version coalesced edits on non-entry bundle files also trigger 409.
    if (file.expectedDigest !== undefined) {
      const liveFileDigest =
        existing.digest ?? (await sha256Hex(existingBytes));
      if (liveFileDigest !== file.expectedDigest) {
        throw versionConflict(a.currentVersion, expected);
      }
    }

    if (existing.path === cur.entry) {
      const sniff = bytesHead(file.bytes);
      const refusal = checkEntry(
        cur.entry,
        versionFormat,
        sniff.head,
        sniff.truncated,
      );
      if (refusal) {
        throw new ApiError("binary_entry", refusal.message, {
          path: cur.entry,
          reason: refusal.reason,
        });
      }
    }

    const digest = await sha256Hex(file.bytes);
    const contentType = existing.contentType || contentTypeFor(existing.path);
    staged.set(existing.path, {
      existing,
      content: file.content,
      bytes: file.bytes,
      contentType,
      digest,
      newKey: `files/${id}/${newId()}`,
    });
  }

  let totalBundleBytes = 0;
  for (const m of entries) {
    const upd = staged.get(m.path);
    totalBundleBytes += upd ? upd.bytes.byteLength : m.size;
  }
  if (totalBundleBytes > LIMITS.publishBytes) {
    throw new ApiError(
      "too_large",
      `Bundle exceeds the ${LIMITS.publishBytes}-byte publish limit.`,
      { path: "files", reason: "too_large" },
    );
  }

  const canCoalesce =
    cur.edit_session_id === input.editSessionId &&
    cur.created_by === user.id &&
    cur.agent_name === null &&
    cur.agent_via === null &&
    cur.agent_identity === null &&
    cur.slides === 0 &&
    cur.has_signature_request === 0;

  if (!canCoalesce) {
    await requireFreeStorage(env, 1);
  }

  const newKeys: string[] = [];
  try {
    for (const item of staged.values()) {
      await putIdempotent(env.FILES, item.newKey, item.content, {
        httpMetadata: { contentType: item.contentType },
      });
      newKeys.push(item.newKey);
    }
  } catch (e) {
    if (newKeys.length > 0) {
      await env.FILES.delete(newKeys).catch((err) =>
        logError("inline_edit_source_orphan_delete_failed", err),
      );
    }
    throw e;
  }

  const cleanupNewKeys = async () => {
    if (newKeys.length === 0) return;
    await env.FILES.delete(newKeys).catch((e) =>
      logError("inline_edit_source_orphan_delete_failed", e),
    );
  };

  const now = Date.now();
  const enqueueUncertainNewKeys = async () => {
    for (const key of newKeys) {
      await db
        .prepare(
          `insert or ignore into inline_edit_superseded_keys (
             r2_key, artifact_id, superseded_at
           ) values (?1, ?2, ?3)`,
        )
        .bind(key, id, now)
        .run()
        .catch((e) =>
          logError("inline_edit_source_uncertain_key_enqueue_failed", e),
        );
    }
  };

  const newManifestEntries: ManifestEntry[] = entries.map((m) => {
    const upd = staged.get(m.path);
    if (upd) {
      return {
        path: m.path,
        key: upd.newKey,
        size: upd.bytes.byteLength,
        contentType: upd.contentType,
        digest: upd.digest,
      };
    }
    if (m.path === cur.entry && !m.digest && liveEntryDigest) {
      return { ...m, digest: liveEntryDigest };
    }
    return m;
  });
  const newManifestJson = JSON.stringify(newManifestEntries);
  const bundleStateHash = await computeManifestStateHash(newManifestEntries);
  const entryStaged = staged.get(cur.entry);
  const contentHash = entryStaged?.digest ?? liveEntryDigest;
  if (!contentHash) {
    throw new ApiError(
      "internal",
      `Entry file "${cur.entry}" is missing from storage.`,
    );
  }
  const fileDigests: Record<string, string> = {};
  for (const [p, item] of staged) {
    fileDigests[p] = item.digest;
  }
  const updatedFiles = normalizedFiles.map((f) => f.path);
  const message = input.message ?? null;
  const language =
    cur.language ??
    (versionFormat === "code" ? inferLanguage(cur.entry) : null);

  // Path A: Atomic session-coalesced update of the active human session version.
  if (canCoalesce) {
    const coalesceStmts: D1PreparedStatement[] = [
      db
        .prepare(
          `update versions
           set manifest = ?1,
               text_indexed = 0,
               index_failed = 0,
               created_at = ?2,
               message = coalesce(?3, message)
           where artifact_id = ?4
             and version = ?5
             and manifest = ?8
             and edit_session_id = ?6
             and created_by = ?7
             and agent_name is null
             and agent_via is null
             and agent_identity is null
             and slides = 0
             and not exists (
               select 1 from signature_requests sr
               where sr.artifact_id = versions.artifact_id
                 and sr.version = versions.version
             )
             and exists (
               select 1 from artifacts a
               where a.id = versions.artifact_id
                 and a.deleted_at is null
                 and a.current_version = ?5
                 and a.doc = 0
                 and a.slides = 0
             )
           returning version`,
        )
        .bind(
          newManifestJson,
          now,
          message,
          id,
          expected,
          input.editSessionId,
          user.id,
          cur.manifest,
        ),
      db
        .prepare(
          `update artifacts
           set updated_at = ?1
           where id = ?2
             and deleted_at is null
             and current_version = ?3
             and exists (
               select 1 from versions v
               where v.artifact_id = artifacts.id
                 and v.version = ?3
                 and v.edit_session_id = ?4
                 and v.created_by = ?5
                 and v.manifest = ?6
             )`,
        )
        .bind(now, id, expected, input.editSessionId, user.id, newManifestJson),
    ];

    for (const item of staged.values()) {
      if (item.existing.key !== item.newKey) {
        coalesceStmts.push(
          db
            .prepare(
              `insert or ignore into inline_edit_superseded_keys (
                 r2_key, artifact_id, superseded_at
               )
               select ?1, ?2, ?3
               where exists (
                 select 1 from versions v
                 where v.artifact_id = ?2
                   and v.version = ?4
                   and v.manifest = ?5
               )`,
            )
            .bind(item.existing.key, id, now, expected, newManifestJson),
        );
      }
    }

    let coalescedVersion: number | undefined;
    let confirmedCasMiss = false;
    try {
      const batch = await db.batch<{ version: number }>(coalesceStmts);
      const first = batch[0];
      coalescedVersion = first?.results?.[0]?.version;
      confirmedCasMiss =
        Array.isArray(first?.results) &&
        first.results.length === 0 &&
        first.meta?.changes === 0;
    } catch (e) {
      await enqueueUncertainNewKeys();
      throw e;
    }

    if (coalescedVersion === expected) {
      await later(ctx, sweepSupersededInlineEditKeys(env, now));
      const ev = {
        ...versionEvent(user, null, now),
        contentHash: bundleStateHash,
        coalesced: true,
      };
      await later(ctx, enqueueIndex(env, id, coalescedVersion, true, ev));
      return {
        id,
        version: coalescedVersion,
        previousVersion: expected,
        coalesced: true,
        editSessionId: input.editSessionId,
        contentHash,
        updatedFiles,
        fileDigests,
        url: appOrigin(env) + viewerPath(id),
      };
    }

    let fallthroughToPathB = false;
    try {
      const live = await db
        .prepare(
          `select a.current_version as v,
                  v.manifest as manifest,
                  exists (
                    select 1 from signature_requests sr
                    where sr.artifact_id = a.id and sr.version = ?2
                  ) as signed
           from artifacts a
           left join versions v on v.artifact_id = a.id and v.version = ?2
           where a.id = ?1 and a.deleted_at is null`,
        )
        .bind(id, expected)
        .first<{ v: number; manifest: string | null; signed: number }>();
      if (!live) throw notFound();
      if (live.v !== expected || live.manifest !== cur.manifest) {
        throw versionConflict(live.v, expected);
      }
      if (live.signed === 0) {
        throw versionConflict(live.v, expected);
      }
      await requireFreeStorage(env, 1);
      fallthroughToPathB = true;
    } finally {
      if (!fallthroughToPathB) {
        if (confirmedCasMiss) await cleanupNewKeys();
        else await enqueueUncertainNewKeys();
      }
    }
  }

  // Path B: Atomic allocation of a brand-new human-attributed version vN+1.
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `update artifacts
         set current_version = current_version + 1,
             updated_at = ?1,
             last_agent_name = null,
             last_agent_version = null
         where id = ?2
           and deleted_at is null
           and current_version = ?3
           and doc = 0
           and slides = 0
           and exists (
             select 1 from versions v
             where v.artifact_id = artifacts.id
               and v.version = ?3
               and v.manifest = ?4
           )
         returning current_version`,
      )
      .bind(now, id, expected, cur.manifest),
    db
      .prepare(
        `insert into versions (
           artifact_id, version, entry, manifest, slides, presenter_notes,
           language, message, agent_name, agent_version, agent_via,
           agent_identity, created_by, created_at, format, edit_session_id
         )
         select id, current_version, ?1, ?2, 0, null,
                ?3, ?4, null, null, null,
                null, ?5, ?6, ?7, ?8
         from artifacts
         where id = ?9
           and deleted_at is null
           and current_version = ?10`,
      )
      .bind(
        cur.entry,
        newManifestJson,
        language,
        message,
        user.id,
        now,
        storedFormat(versionFormat),
        input.editSessionId,
        id,
        expected + 1,
      ),
    seedSearchStmt(db, id),
  ];
  const creator = creatorStmt(env, user.id, id, now, 0);
  if (creator) stmts.push(creator);

  let newVersion: number | undefined;
  let confirmedCasMiss = false;
  try {
    const res = await db.batch<{ current_version: number }>(stmts);
    const first = res[0];
    newVersion = first?.results?.[0]?.current_version;
    confirmedCasMiss =
      Array.isArray(first?.results) &&
      first.results.length === 0 &&
      first.meta?.changes === 0;
  } catch (e) {
    await enqueueUncertainNewKeys();
    const msg = String((e as Error)?.message ?? "");
    if (msg.includes("UNIQUE constraint failed: versions")) {
      const row = await db
        .prepare(
          "select current_version as v from artifacts where id = ?1 and deleted_at is null",
        )
        .bind(id)
        .first<{ v: number }>();
      throw row
        ? versionConflict(Math.max(row.v, expected), expected)
        : notFound();
    }
    throw e;
  }

  if (newVersion === undefined) {
    if (confirmedCasMiss) await cleanupNewKeys();
    else await enqueueUncertainNewKeys();
    const row = await db
      .prepare(
        "select current_version as v from artifacts where id = ?1 and deleted_at is null",
      )
      .bind(id)
      .first<{ v: number }>();
    if (!row) throw notFound();
    throw versionConflict(row.v, expected);
  }

  const ev = {
    ...versionEvent(user, null, now),
    contentHash: bundleStateHash,
    coalesced: false,
  };
  await later(ctx, enqueueIndex(env, id, newVersion, true, ev));

  return {
    id,
    version: newVersion,
    previousVersion: expected,
    coalesced: false,
    editSessionId: input.editSessionId,
    contentHash,
    updatedFiles,
    fileDigests,
    url: appOrigin(env) + viewerPath(id),
  };
}
