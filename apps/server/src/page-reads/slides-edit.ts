import {
  bytesHead,
  canonicalPresenterNotesJson,
  checkEntry,
  contentTypeFor,
  detectBinary,
  isSourceEditableMetadata,
  isUtf8Text,
  LIMITS,
  type Member,
  newId,
  normalizePath,
  type PresenterNotes,
  SLIDES_EDIT_LIMITS,
  SLIDES_MANIFEST_PATH,
  type SlidesEditInput,
  type SlidesEditResult,
  type SlidesManifest,
  viewerPath,
} from "@oa/shared";
import {
  accessCtx,
  authorize,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { can } from "../auth/policy.js";
import { requireFreeStorage } from "../billing/caps.js";
import { creatorStmt } from "../billing/creators.js";
import { isViewOnly, planError, refuseViewOnly } from "../billing/plan.js";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logError } from "../log.js";
import { enqueueIndex, versionEvent } from "../services/artifacts.js";
import { storedFormat } from "../services/doc-format.js";
import { EDIT_MAX_BYTES, type ManifestEntry } from "../services/manifest.js";
import { seedSearchStmt } from "../services/search.js";
import {
  checkSlidesManifestSize,
  consumeSlidesManifest,
  isSlidesManualEditEnabled,
  parseSlidesManifest,
} from "../services/slides.js";
import { isWellFormed, utf8Encoder } from "../util/text.js";
import type { RequestCaller } from "./caller.js";
import {
  computeManifestStateHash,
  sweepSupersededInlineEditKeys,
} from "./inline-edit.js";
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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

type CurrentSlidesVersionRow = {
  entry: string;
  manifest: string;
  language: string | null;
  slides: number;
  presenter_notes: string | null;
  created_by: string;
  agent_name: string | null;
  agent_via: string | null;
  agent_identity: string | null;
  edit_session_id: string | null;
  has_signature_request: number;
};

/**
 * Authorizes a manual Slides edit request before reading/validating the JSON body (#4232).
 * - Either `slides.enabled` or `slides.manual_edit` off -> 404
 * - Non-viewable / trashed artifact -> 404 (no existence oracle)
 * - Plan-locked editor/owner -> 403 plan_required / plan_read_only
 * - Signed-in viewer / commenter / capped guest -> 403 forbidden
 * - Sealed memory page -> 403 forbidden
 * - Non-Slides artifact -> 400 unsupported_format
 */
export async function authorizeSlidesEdit(
  env: Env,
  who: RequestCaller,
  user: Member,
  artifactId: string,
  ctx?: Ctx,
): Promise<PageProof<"view">> {
  if (!(await isSlidesManualEditEnabled(env, who, ctx))) throw notFound();
  const proof = await authorizePage(env, who, artifactId, "view");
  if (!can(proof.level, "publish", accessCtx(who, proof))) {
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
    throw new ApiError("forbidden", "Slide editing requires editor access.");
  }
  refuseViewOnly(planOfMember(user));
  if (proof.sealed) {
    throw new ApiError(
      "forbidden",
      "Slide editing is not supported on memory pages.",
    );
  }
  if (proof.artifact.slides !== 1 || proof.artifact.doc === 1) {
    throw new ApiError(
      "unsupported_format",
      "Slide editing is only supported for native Slides artifacts.",
      { format: proof.artifact.format },
    );
  }
  return proof;
}

function parseStoredNotes(raw: string | null): PresenterNotes {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PresenterNotes;
    }
  } catch {
    // Ignore corrupt legacy JSON and start clean.
  }
  return {};
}

/**
 * Persists manual Slides edits (bundle UTF-8 files such as `deck.html` and
 * `slides.json`, and/or editor-only `presenterNotes`) through the existing
 * artifact version pipeline with session-coalesced versioning (#4232).
 *
 * Untouched bundle files (fonts, images, stylesheets, scripts) reuse their
 * existing R2 keys without re-uploading. Private `presenterNotes` stay in
 * `versions.presenter_notes` outside the downloadable bundle.
 */
export async function applySlidesEdit(
  env: Env,
  proof: PageProof<"view">,
  user: Member,
  input: SlidesEditInput,
  ctx?: Ctx,
): Promise<SlidesEditResult> {
  const id = pageOf(proof, "view");
  const a = proof.artifact;

  const seenPaths = new Set<string>();
  let totalEditBytes = 0;
  const normalizedFiles: Array<{
    path: string;
    content: string;
    bytes: Uint8Array;
    expectedDigest?: string;
  }> = [];

  for (const file of input.files ?? []) {
    const norm = normalizePath(file.path);
    if (!norm.ok) {
      throw new ApiError("bad_request", `Invalid file path "${file.path}".`, {
        path: file.path,
        reason: norm.error,
      });
    }
    if (seenPaths.has(norm.path)) {
      throw new ApiError(
        "bad_request",
        `Duplicate file path "${norm.path}" in slide edit request.`,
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
    if (bytes.byteLength > SLIDES_EDIT_LIMITS.maxFileBytes) {
      throw new ApiError(
        "too_large",
        `"${norm.path}" exceeds the ${SLIDES_EDIT_LIMITS.maxFileBytes}-byte slide edit limit.`,
        { path: norm.path, reason: "too_large" },
      );
    }
    totalEditBytes += bytes.byteLength;
    if (totalEditBytes > SLIDES_EDIT_LIMITS.maxTotalBytes) {
      throw new ApiError(
        "too_large",
        `Slide edit payload exceeds the ${SLIDES_EDIT_LIMITS.maxTotalBytes}-byte limit.`,
        { path: "files", reason: "too_large" },
      );
    }

    const sniff = bytesHead(bytes);
    const binKind = detectBinary(sniff.head);
    if (binKind) {
      throw new ApiError(
        "binary_entry",
        `"${norm.path}" is ${binKind}, not text, and cannot be saved as text.`,
        { path: norm.path, reason: "binary" },
      );
    }
    if (!isUtf8Text(bytes, false)) {
      throw new ApiError(
        "binary_entry",
        `"${norm.path}" is not valid UTF-8 text and cannot be saved as text.`,
        { path: norm.path, reason: "not_text" },
      );
    }

    if (norm.path === SLIDES_MANIFEST_PATH) {
      checkSlidesManifestSize(bytes.byteLength);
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
      `select v.entry, v.manifest, v.language, v.slides, v.presenter_notes,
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
    .first<CurrentSlidesVersionRow>();
  if (!cur) throw notFound();
  if (cur.slides !== 1) {
    throw new ApiError(
      "unsupported_format",
      "Slide editing is only supported for native Slides versions.",
    );
  }

  const entries = JSON.parse(cur.manifest) as ManifestEntry[];
  const byPath = new Map(entries.map((m) => [m.path, m]));
  const entryExisting = byPath.get(cur.entry);
  let liveEntryDigest: string | null = entryExisting?.digest ?? null;
  const willEditEntry = seenPaths.has(cur.entry);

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

  if (input.expectedContentHash !== undefined) {
    if (
      liveEntryDigest === null ||
      liveEntryDigest !== input.expectedContentHash
    ) {
      throw versionConflict(a.currentVersion, expected);
    }
  }

  const currentNotes = parseStoredNotes(cur.presenter_notes);
  if (input.expectedNotesHash !== undefined) {
    const liveNotesDigest = await sha256Hex(
      utf8Encoder.encode(canonicalPresenterNotesJson(currentNotes)),
    );
    if (liveNotesDigest !== input.expectedNotesHash) {
      throw versionConflict(a.currentVersion, expected);
    }
  }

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

  let nextSlidesManifest: SlidesManifest | undefined;

  for (const file of normalizedFiles) {
    const existing = byPath.get(file.path);
    if (!existing) {
      throw new ApiError(
        "bad_request",
        `File "${file.path}" does not exist in the current slide bundle.`,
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
        `"${existing.path}" exceeds the ${EDIT_MAX_BYTES}-byte edit limit.`,
        { path: existing.path, reason: "too_large" },
      );
    }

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
        `"${existing.path}" exceeds the ${EDIT_MAX_BYTES}-byte edit limit.`,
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
        "slides",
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

    if (existing.path === SLIDES_MANIFEST_PATH) {
      nextSlidesManifest = parseSlidesManifest(file.bytes);
      for (const assetPath of nextSlidesManifest.assets) {
        if (!byPath.has(assetPath)) {
          throw new ApiError(
            "bad_request",
            `slides.json lists "${assetPath}", which is not in the slide bundle.`,
            { path: assetPath, reason: "missing_slides_asset" },
          );
        }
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

  // Load current slides.json when validating presenterNotes or pruning deleted slide notes.
  if (!nextSlidesManifest) {
    const manifestEntry = byPath.get(SLIDES_MANIFEST_PATH);
    if (!manifestEntry) {
      throw new ApiError(
        "internal",
        "slides.json is missing from the current slide bundle.",
      );
    }
    const manifestObj = await env.FILES.get(manifestEntry.key);
    if (!manifestObj) {
      throw new ApiError("internal", "slides.json is missing from storage.");
    }
    nextSlidesManifest = await consumeSlidesManifest(manifestObj);
  }

  const validSlideIds = new Set(nextSlidesManifest.slides.map((s) => s.id));
  let nextNotes: PresenterNotes;
  if (input.presenterNotes !== undefined) {
    for (const slideId of Object.keys(input.presenterNotes)) {
      if (!validSlideIds.has(slideId)) {
        throw new ApiError(
          "bad_request",
          `Speaker note "${slideId}" has no matching slide ID in slides.json.`,
          { path: "presenterNotes", reason: "unknown_slide" },
        );
      }
    }
    nextNotes = {};
    for (const [slideId, text] of Object.entries(input.presenterNotes)) {
      if (text.length > 0) nextNotes[slideId] = text;
    }
  } else {
    // Omitted presenterNotes preserves all existing speaker notes for surviving slides
    // (never wipes them to {}).
    nextNotes = {};
    for (const [slideId, text] of Object.entries(currentNotes)) {
      if (validSlideIds.has(slideId) && text.length > 0) {
        nextNotes[slideId] = text;
      }
    }
  }
  const nextNotesJson = canonicalPresenterNotesJson(nextNotes);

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
    cur.slides === 1 &&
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
        logError("slides_edit_orphan_delete_failed", err),
      );
    }
    throw e;
  }

  const cleanupNewKeys = async () => {
    if (newKeys.length === 0) return;
    await env.FILES.delete(newKeys).catch((e) =>
      logError("slides_edit_orphan_delete_failed", e),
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
        .catch((e) => logError("slides_edit_uncertain_key_enqueue_failed", e));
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
  const rawBundleStateHash = await computeManifestStateHash(newManifestEntries);
  const bundleStateHash = await sha256Hex(
    utf8Encoder.encode(`${rawBundleStateHash}:${nextNotesJson}`),
  );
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

  // Path A: Atomic session-coalesced update of the active human slide edit session.
  if (canCoalesce) {
    const coalesceStmts: D1PreparedStatement[] = [
      db
        .prepare(
          `update versions
           set manifest = ?1,
               presenter_notes = ?9,
               text_indexed = 0,
               index_failed = 0,
               created_at = ?2,
               message = coalesce(?3, message)
           where artifact_id = ?4
             and version = ?5
             and manifest = ?8
             and presenter_notes is ?10
             and edit_session_id = ?6
             and created_by = ?7
             and agent_name is null
             and agent_via is null
             and agent_identity is null
             and slides = 1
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
                 and a.slides = 1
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
          nextNotesJson,
          cur.presenter_notes,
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
                 and v.presenter_notes is ?7
             )`,
        )
        .bind(
          now,
          id,
          expected,
          input.editSessionId,
          user.id,
          newManifestJson,
          nextNotesJson,
        ),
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
        presenterNotes: nextNotes,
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
      if (!live) throw notFound();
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
        if (confirmedCasMiss) await cleanupNewKeys();
        else await enqueueUncertainNewKeys();
      }
    }
  }

  // Path B: Atomic allocation of a brand-new human-attributed Slides version vN+1.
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
           and slides = 1
           and exists (
             select 1 from versions v
             where v.artifact_id = artifacts.id
               and v.version = ?3
               and v.manifest = ?4
               and v.presenter_notes is ?5
           )
         returning current_version`,
      )
      .bind(now, id, expected, cur.manifest, cur.presenter_notes),
    db
      .prepare(
        `insert into versions (
           artifact_id, version, entry, manifest, slides, presenter_notes,
           language, message, agent_name, agent_version, agent_via,
           agent_identity, created_by, created_at, format, edit_session_id
         )
         select id, current_version, ?1, ?2, 1, ?3,
                ?4, ?5, null, null, null,
                null, ?6, ?7, ?8, ?9
         from artifacts
         where id = ?10
           and deleted_at is null
           and current_version = ?11`,
      )
      .bind(
        cur.entry,
        newManifestJson,
        nextNotesJson,
        cur.language,
        message,
        user.id,
        now,
        storedFormat("slides"),
        input.editSessionId,
        id,
        expected + 1,
      ),
    clearPreviousSlidesBodyStmt(db, id),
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
    presenterNotes: nextNotes,
    url: appOrigin(env) + viewerPath(id),
  };
}
