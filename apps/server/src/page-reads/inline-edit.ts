import {
  bytesHead,
  checkEntry,
  contentTypeFor,
  type Format,
  INLINE_EDIT_FLAG,
  INLINE_EDIT_LIMITS,
  INLINE_TOO_LARGE_MESSAGE,
  type InlineEditInput,
  type InlineEditResult,
  LIMITS,
  type Member,
  newId,
  textHead,
  viewerPath,
} from "@oa/shared";
import {
  accessCtx,
  authorize,
  type Caller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { can } from "../auth/policy.js";
import { requireFreeStorage } from "../billing/caps.js";
import { creatorStmt } from "../billing/creators.js";
import { isViewOnly, planError, refuseViewOnly } from "../billing/plan.js";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logError } from "../log.js";
import { enqueueIndex, versionEvent } from "../services/artifacts.js";
import { apiFormat, storedFormat } from "../services/doc-format.js";
import { applyInlineEditPatches } from "../services/inline-edit-patch.js";
import { EDIT_MAX_BYTES, type ManifestEntry } from "../services/manifest.js";
import { seedSearchStmt } from "../services/search.js";
import { isWellFormed, utf8Encoder, utf8Length } from "../util/text.js";
import type { RequestCaller } from "./caller.js";
import { authorizePage, type PageProof, pageOf } from "./proof.js";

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

/** Whether `artifacts.inline_edit` is enabled for `who` (#4143). */
export async function isInlineEditEnabled(
  env: Env,
  who: Caller,
  ctx?: Ctx,
): Promise<boolean> {
  const flags = await runtimeFlags(env, flagUserOf(who), ctx);
  return flags[INLINE_EDIT_FLAG] === true;
}

/**
 * Authorizes an inline edit request before reading/validating the JSON body.
 * - Flag off -> 404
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
): Promise<PageProof<"view">> {
  if (!(await isInlineEditEnabled(env, who, ctx))) throw notFound();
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

type CurrentVersionRow = {
  entry: string;
  manifest: string;
  language: string | null;
  slides: number;
  format: Format | null;
  created_by: string;
  agent_name: string | null;
  agent_via: string | null;
  agent_identity: string | null;
  edit_session_id: string | null;
  has_signature_request: number;
};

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
): Promise<InlineEditResult> {
  const id = pageOf(proof, "view");
  const a = proof.artifact;

  // Reject sealed/memory pages cleanly.
  if (proof.sealed) {
    throw new ApiError(
      "forbidden",
      "Inline editing is not supported on memory pages.",
    );
  }

  // Supported formats: html and markdown only.
  const artifactFormat = apiFormat(a.format, a.doc, a.slides);
  if (
    a.doc === 1 ||
    a.slides === 1 ||
    (artifactFormat !== "html" && artifactFormat !== "markdown")
  ) {
    throw new ApiError(
      "unsupported_format",
      `Inline editing is only supported for html and markdown artifacts (got ${artifactFormat}).`,
      { format: artifactFormat },
    );
  }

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
  if (versionFormat !== "html" && versionFormat !== "markdown") {
    throw new ApiError(
      "unsupported_format",
      `Inline editing is only supported for html and markdown artifacts (got ${versionFormat}).`,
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
    versionFormat,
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

  let totalBundleBytes = newSize;
  for (const m of entries) {
    if (m.path !== cur.entry) totalBundleBytes += m.size;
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
    cur.slides === 0 &&
    cur.has_signature_request === 0;

  if (!canCoalesce) {
    await requireFreeStorage(env, 1);
  }

  const contentHash = await sha256Hex(patchedBytes);
  const newKey = `files/${id}/${newId()}`;
  const contentType = entryFile.contentType || contentTypeFor(cur.entry);
  await putIdempotent(
    env.FILES,
    newKey,
    wellFormed ? patchedText : patchedBytes,
    { httpMetadata: { contentType } },
  );

  const cleanupNewKey = () =>
    later(
      ctx,
      env.FILES.delete([newKey]).catch(() => {}),
    );

  const newManifestEntries: ManifestEntry[] = entries.map((m) =>
    m.path === cur.entry
      ? {
          path: m.path,
          key: newKey,
          size: newSize,
          contentType,
          digest: contentHash,
        }
      : m,
  );
  const newManifestJson = JSON.stringify(newManifestEntries);
  const now = Date.now();
  const message = input.message ?? null;

  // Path A: Atomic session-coalesced update of the active human session version.
  if (canCoalesce) {
    try {
      const batch = await db.batch<{ version: number }>([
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
          .bind(
            now,
            id,
            expected,
            input.editSessionId,
            user.id,
            newManifestJson,
          ),
      ]);
      const coalescedVersion = batch[0]?.results[0]?.version;
      if (coalescedVersion === expected) {
        // Safely garbage-collect the superseded session R2 key only if no other
        // version row references it (and this version is still unsigned).
        const oldKey = entryFile.key;
        if (oldKey !== newKey) {
          await later(
            ctx,
            (async () => {
              const referenced = await db
                .prepare(
                  `select 1 as used from versions
                   where artifact_id = ?1 and version <> ?2 and instr(manifest, ?3) > 0
                   limit 1`,
                )
                .bind(id, expected, oldKey)
                .first();
              if (!referenced) {
                await env.FILES.delete([oldKey]);
              }
            })(),
          );
        }
        // Quiet by default: re-index search + viewer version frame, ZERO bus pings.
        await later(
          ctx,
          enqueueIndex(
            env,
            id,
            coalescedVersion,
            true,
            versionEvent(user, null, now),
          ),
        );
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
    } catch (e) {
      await cleanupNewKey();
      throw e;
    }

    // Coalesce lost a race: check whether a concurrent publish happened (409)
    // or a signature request just attached to `expected` (allocate vN+1 instead).
    const live = await db
      .prepare(
        `select a.current_version as v,
                exists (
                  select 1 from signature_requests sr
                  where sr.artifact_id = a.id and sr.version = ?2
                ) as signed
         from artifacts a
         where a.id = ?1 and a.deleted_at is null`,
      )
      .bind(id, expected)
      .first<{ v: number; signed: number }>();
    if (!live) {
      await cleanupNewKey();
      throw notFound();
    }
    if (live.v !== expected) {
      await cleanupNewKey();
      throw versionConflict(live.v, expected);
    }
    if (live.signed === 0) {
      await cleanupNewKey();
      throw new ApiError(
        "conflict",
        "The artifact changed while saving. Reload and retry.",
      );
    }
    // A signature request attached concurrently: fall through to Path B to
    // allocate a brand-new version vN+1 without mutating the signed version.
    try {
      await requireFreeStorage(env, 1);
    } catch (e) {
      await cleanupNewKey();
      throw e;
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
         returning current_version`,
      )
      .bind(now, id, expected),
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
        cur.language,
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
  const creator = creatorStmt(env, user.id, id, now);
  if (creator) stmts.push(creator);

  let newVersion: number | undefined;
  try {
    const res = await db.batch<{ current_version: number }>(stmts);
    newVersion = res[0]?.results[0]?.current_version;
  } catch (e) {
    await cleanupNewKey();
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
    await cleanupNewKey();
    const row = await db
      .prepare(
        "select current_version as v from artifacts where id = ?1 and deleted_at is null",
      )
      .bind(id)
      .first<{ v: number }>();
    if (!row) throw notFound();
    if (row.v !== expected) throw versionConflict(row.v, expected);
    throw new ApiError(
      "conflict",
      "The artifact changed while saving. Reload and retry.",
    );
  }

  // Quiet by default: re-index search + viewer version frame, ZERO bus pings.
  await later(
    ctx,
    enqueueIndex(env, id, newVersion, true, versionEvent(user, null, now)),
  );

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
