import {
  AGENT_ACTIONS_FLAG,
  commentsSettingOf,
  type DataWriters,
  DESIGN_ELEMENT_HISTORY_LIMIT,
  DESIGN_SOURCE,
  DesignComponentError,
  DesignHtmlBlobPathSchema,
  DOC_ENTRY,
  dataWritersWarning,
  designHtmlBlobs,
  designHtmlInlineBytes,
  type Format,
  type InlineFile,
  LIMITS,
  type Member,
  newId,
  normalizePresenterNotes,
  type PublishInput,
  type PublishResult,
  projectDesignComponents,
  resolveDataWriters,
  validateDesignHtmlArtboards,
  viewerPath,
} from "@oa/shared";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
  authorize,
  callerOf,
  canCtx,
  capOfCaller,
  planOfMember,
  publishTarget,
  refuseSealedVisibility,
  roleRankQuery,
  suspendedMember,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import {
  canConfigureStreams,
  dataWritersOf,
  isGuestRole,
} from "../auth/policy.js";
import { sealedKindRaw } from "../auth/sealed.js";
import { requireFreeStorage } from "../billing/caps.js";
import { creatorStmt } from "../billing/creators.js";
import { planError, refuseViewOnly, requireTeamPlan } from "../billing/plan.js";
import {
  decodeVersionFormat,
  encodeFormat,
  VERSION_FORMAT_STORAGE,
  type VersionFormatStorage,
} from "../db/artifact-format.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logError, logWarn } from "../log.js";
import { closeRuntimeSockets } from "../runtime/revoke.js";
import type { ViewerAgent } from "../runtime/viewer-presence-agent.js";
import { checkAgentOptIn } from "../services/agent-actions-flag.js";
import {
  type AgentAttr,
  countVersionStmt,
  lateVersion,
  viaKey,
} from "../services/agent-usage.js";
import { noteMemberFirst } from "../services/analytics.js";
import {
  enqueueIndex,
  logPublishTiming,
  versionEvent,
} from "../services/artifacts.js";
import { audit, userActor } from "../services/audit.js";
import { restoreDocVersion } from "../services/doc-edit.js";
import {
  apiFormat,
  docsUnavailable,
  notConvertible,
  useEditDoc,
} from "../services/doc-format.js";
import { docsCreationEnabled } from "../services/docs-available.js";
import { notifyChanged } from "../services/follows.js";
import {
  type ManifestEntry,
  materialize,
  type Plan,
  type PublishPlanInput,
  planDesignFiles,
  planEdits,
  planFiles,
} from "../services/manifest.js";
import { getSettings } from "../services/members.js";
import {
  memoryShapeRefusal,
  refuseMemoryCaps,
  refuseMemoryShape,
} from "../services/memory-shape.js";
import { badFile } from "../services/publish-file.js";
import { noteReferralStep } from "../services/referral-qualify.js";
import {
  assignArtifactSlug,
  ensureSlugOnRename,
  isSlugUrlsEnabled,
} from "../services/slugs.js";
import { requireSpaces } from "../services/spaces.js";
import { MAX_ATTACHMENTS_PER_PAGE } from "./attachments.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import {
  type DocImportPlan,
  materializeDocImport,
  planDocImport,
} from "./doc-import.js";
import {
  applyPublishRevisionToDoc,
  isUnifyMarkdownEnabled,
  markdownReadOnlyRefusal,
  migrateMarkdownArtifactToDoc,
  planTransparentMarkdownAlias,
} from "./doc-migrate.js";
import { callerNow, sameUserSql } from "./guard.js";
import { artifactByImportKey } from "./import-keys.js";
import { clearMemoryAlwaysOnStmts, versionWrittenGuard } from "./memory.js";
import {
  isScopeCap,
  scopeCapStatements,
  scopeFullRefusal,
} from "./memory-cap.js";
import { withMemoryShapeGuard } from "./memory-guard-check.js";
import { materializeNative } from "./native-capture.js";
import {
  type NativeAuthority,
  nativeAuthorityOf,
  nativePredicate,
  nativeSnapshot,
  ordinaryPublishPredicate,
} from "./native-state.js";
import { authorizePage, type PageProof } from "./proof.js";
import { clearPreviousSlidesBodyStmt } from "./slide-writes.js";
import { seedSearchStmt, syncTitleStmt } from "./version-statement-api.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;
const CAPS = { db: false, viewer: false, storage: false };

/** #1292: never rejects, so it can share a hand-off with the index job. */
const changedNotices = (
  env: Env,
  id: string,
  version: number,
  publisherId: string,
) =>
  notifyChanged(env, id, version, publisherId).catch((e) =>
    logError("bus_notice_failed", e, { artifactId: id, version }),
  );

const later = async (ctx: Ctx | undefined, p: Promise<unknown>) => {
  const safe = p.catch((e) => logError("background_task_failed", e));
  if (ctx) ctx.waitUntil(safe);
  else await safe;
};

const notFound = () => new ApiError("not_found", "Not found");
/**
 * Appended to an artifacts UPDATE that makes the row public: the space's
 * public-links toggle re-checked in the write, so a racing toggle-off never
 * lets a new public link through (it loses as a 409).
 */
const LINKS_STILL_ON =
  " and not exists (select 1 from spaces where id = artifacts.space_id and kind = 'shared' and public_links = 0)";
/** A compare-and-set lost to a concurrent change (#484). */
/** 409 version_conflict (#1216): `current` is the artifact's current version. */
const versionConflict = (current: number) =>
  new ApiError(
    "version_conflict",
    `Version ${current} is current. Read it with get_artifact and apply your change to it.`,
    { currentVersion: current },
  );

/** The conflict for a lost race on `expected`: reads the version that won. */
async function staleVersion(
  env: Env,
  id: string,
  expected: number,
): Promise<ApiError> {
  const row = await env.DB.prepare(
    "select current_version as v from artifacts where id = ? and deleted_at is null",
  )
    .bind(id)
    .first<{ v: number }>();
  return row ? versionConflict(Math.max(row.v, expected)) : notFound();
}

const changed = () =>
  new ApiError(
    "conflict",
    "The artifact changed while saving. Read it again with get_artifact and publish again.",
  );
type Guard = [string, unknown[]];

async function refusePublicLinksOff(
  env: Env,
  a: { spaceId: string | null; visibility: string },
  visibility: string | undefined,
): Promise<void> {
  const spaceId = a.spaceId;
  if (visibility !== "public" || a.visibility === "public" || spaceId === null)
    return;
  const off = await env.DB.prepare(
    "select 1 from spaces where id = ? and kind = 'shared' and public_links = 0",
  )
    .bind(spaceId)
    .first();
  if (off)
    throw new ApiError(
      "public_links_off",
      "Public links are off in this space",
    );
}

/**
 * artifact.visibility for the change's batch, right after the statement that
 * sets it (or, in publish, the version insert that follows it): written only
 * when that statement changed a row and the row now has the new visibility
 * (a lost compare-and-set or a deleted artifact writes nothing).
 */
function visibilityAudit(
  env: Env,
  user: Member,
  id: string,
  a: { spaceId: string | null; visibility: string },
  to: string,
): D1PreparedStatement {
  return audit(
    env,
    "artifact.visibility",
    { type: "artifact", id },
    userActor(user.id),
    {
      spaceId: a.spaceId,
      detail: { from: a.visibility, to },
      when: {
        sql: "changes() > 0 and exists (select 1 from artifacts where id = ? and visibility = ? and deleted_at is null)",
        args: [id, to],
      },
    },
  );
}

/**
 * A suspension is an operator's stop: nothing existing becomes public under
 * it, the uncapped owner included (team, private and removals still pass).
 */
function refuseSuspendedPublic(user: Member, visibility: string | undefined) {
  const plan = planOfMember(user);
  if (visibility === "public" && plan?.lock && suspendedMember(user))
    throw planError(plan.lock);
}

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
  const storage = encodeFormat(a.format);
  const guard = ` and native_design = ?${a.guard ?? ""}`;
  const guardArgs = [storage.nativeDesign, ...(a.guardArgs ?? [])];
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
      storage.format,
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
  const storage = encodeFormat(a.format);
  const guard = ` and native_design = ?${a.guard ?? ""}`;
  const guardArgs = [storage.nativeDesign, ...(a.guardArgs ?? [])];
  const [before, beforeArgs] = a.cas?.before ?? ["", []];
  const [after, afterArgs] = a.cas?.after ?? ["", []];
  const sets = [
    "current_version = current_version + 1",
    "updated_at = ?",
    "last_agent_name = ?",
    "last_agent_version = ?",
    "linked_agent_identity = null",
    "linked_agent_user_id = null",
    "linked_agent_updated_at = null",
  ];
  const vals: unknown[] = [
    a.now,
    a.agent?.name ?? null,
    a.agent?.version ?? null,
  ];
  const extra: [string, unknown][] = [
    ["format", storage.format],
    ["slides", a.format === "slides" ? 1 : 0],
    ...(a.extra ?? []),
  ];
  for (const [col, v] of extra) {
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
           agent_name, agent_version, agent_via, agent_identity, created_by, created_at, format, native_design)
         select id, current_version, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? from artifacts
         where id = ? and deleted_at is null and native_design = ? and changes() = 1${after}`,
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
              machine: a.agent.identity.machine,
            })
          : a.agent?.[lateVersion]
            ? JSON.stringify({
                reason: "timeout",
                ticket: a.agent[lateVersion].ticket,
              })
            : null,
        a.userId,
        a.now,
        storage.format,
        storage.nativeDesign,
        a.id,
        storage.nativeDesign,
        ...afterArgs,
      ),
    ...(a.versionAudit ? [a.versionAudit] : []),
    ...(storage.nativeDesign === 1
      ? []
      : [clearPreviousSlidesBodyStmt(db, a.id)]),
    ...countVersionStmt(
      db,
      via,
      a.userId,
      a.id,
      a.now,
      storage.nativeDesign === 1,
    ),
  ];
  return a.pinLegacy ? [pinLegacySlidesFormatsStmt(db, a), ...core] : core;
}

export type PublishMode = "create" | "version" | "any";

/** Internal Design publish metadata. The receipt commits with its version. */
export type DesignReceipt = {
  actor: string;
  requestId: string;
  fingerprint: string;
  inverse: string;
};

type DesignWrite = {
  plan: Plan;
  authority?: NativeAuthority;
  assistantUndoId?: string;
  restoreProof?: PageProof<"restore">;
} & (
  | { creationId?: string; receipt: DesignReceipt; restoredFrom?: never }
  | { creationId?: never; receipt?: never; restoredFrom: number }
);

/**
 * Creates an artifact or adds a version (editor+; sharing fields owner-only).
 * Everything happens in one D1 batch (a transaction). The version number comes
 * from `UPDATE … current_version + 1 … RETURNING` and the versions
 * `INSERT … SELECT` reads it, so concurrent publishes never collide. Every
 * statement carries the same guard (artifact live, and all n listed uploads
 * still unconsumed, evaluated before the consume statement), so a lost race
 * writes nothing: 404 if the artifact is gone, 409 if an upload was used.
 */
/** Same files by path, size, type and content digest (digest-less entries never match). */
function sameContent(a: ManifestEntry[], b: ManifestEntry[]): boolean {
  if (a.length !== b.length) return false;
  const old = new Map(a.map((e) => [e.path, e]));
  return b.every((e) => {
    const o = old.get(e.path);
    return (
      o !== undefined &&
      e.digest !== undefined &&
      o.digest === e.digest &&
      o.size === e.size &&
      o.contentType === e.contentType
    );
  });
}

export async function publishNative(
  env: Env,
  user: Member,
  input: PublishPlanInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
  mode: PublishMode = "any",
  /** `noCreator`: the page is not the person's own work (the seeded Welcome), so no creator row is written. */
  opts: {
    noCreator?: boolean;
    now?: number;
    viewerAgent?: ViewerAgent;
    assistantCaller?: RequestCaller;
    sealedFolderId?: string;
    design?: DesignWrite;
    /**
     * #3895: atomic SQL predicate (`{ sql, params, beforeCommit? }`) embedded
     * into the D1 write batch so mid-flight revocation/suspension commits zero rows.
     */
    writeGuard?: {
      sql: string;
      params: unknown[];
      beforeCommit?: () => Promise<void>;
    };
    /** #3895: statements prepended to the create batch (e.g. atomic sealed folder creation). */
    beforeStatements?: D1PreparedStatement[];
    /** #3895: true when `beforeStatements` creates `sealedFolderId` in this same batch. */
    pendingFolder?: boolean;
    /** #1218/#3895: statements appended to the batch (e.g. atomic memory_meta updates). */
    afterStatements?: (args: {
      id: string;
      now: number;
      manifest: string;
      expectedNewVersion?: number;
    }) => D1PreparedStatement[];
    /** #1218: receives the D1 batch results of `beforeStatements` once the version write commits atomically. */
    onBeforeResults?: (results: D1Result<unknown>[]) => void;
  } = {},
): Promise<PublishResult> {
  const { design, assistantCaller } = opts;
  if (assistantCaller) {
    requestCallerOf(assistantCaller);
    if (
      !agent?.hosted ||
      assistantCaller.kind !== "user" ||
      assistantCaller.user.id !== user.id ||
      (input.id && !input.expectedVersion) ||
      (input.spaceId && input.spaceId !== user.id) ||
      (input.id === undefined && input.visibility !== "private")
    )
      throw new ApiError("not_found", "Not found");
  }
  if (design) {
    const request = design.authority
      ? nativeAuthorityOf(design.authority).who
      : design.restoreProof?.caller;
    if (!request) throw new Error("native request authority required");
    requestCallerOf(request);
    const current = await callerNow(env, request);
    if (!current || current.kind !== "user")
      throw new ApiError("not_found", "Not found");
    user = current.user;
    const { requireDesignEnabled } = await import(
      "../services/design-enabled.js"
    );
    await requireDesignEnabled(env, request, ctx);
  }
  if (input.folderId !== undefined && input.folderPath !== undefined)
    throw new ApiError(
      "bad_request",
      "Pass either folderId or folderPath, not both",
      { path: "folderPath", reason: "conflict" },
    );
  if (input.format === "design" && !design)
    throw new ApiError(
      "bad_request",
      "Use design_create to create a Design artifact.",
    );
  // Under a suspension nothing becomes public: create and new version alike.
  refuseSuspendedPublic(user, input.visibility);
  const restoredFrom = design?.restoredFrom;
  // An unpaid Solo is view-only. Restore has its own authorization policy.
  if (restoredFrom === undefined) refuseViewOnly(planOfMember(user));
  // An edits publish plans from the current version, once it is known; a
  // doc (#1100) once it is known to be a create; a top-level uploadId without
  // entry (#6131) once the artifact id is authorized and the upload's path is read.
  if (
    input.presenterNotes !== undefined &&
    input.presenterNotesEntries !== undefined
  )
    throw badFile(
      "presenterNotesEntries",
      "conflict",
      "Provide either presenterNotes or presenterNotesEntries, not both.",
    );
  if (input.presenterNotesEntries !== undefined) {
    const seenSlideIds = new Set<string>();
    for (const item of input.presenterNotesEntries) {
      if (seenSlideIds.has(item.slideId))
        throw badFile(
          "presenterNotesEntries",
          "duplicate",
          `Duplicate speaker note for slideId "${item.slideId}".`,
        );
      seenSlideIds.add(item.slideId);
    }
    input = {
      ...input,
      presenterNotes: normalizePresenterNotes(input),
      presenterNotesEntries: undefined,
    };
  }
  const db = env.DB;
  const now = opts.now ?? Date.now();
  const uploadCutoff = now - LIMITS.uploadTtlHours * 3600 * 1000;
  let asDoc = input.format === "doc";
  const unifyState =
    !design && !opts.sealedFolderId
      ? await isUnifyMarkdownEnabled(env, user, ctx)
      : { unify: false, imagesOn: false };
  const unifyOn = unifyState.unify;
  if (!design && input.uploadId !== undefined) {
    if (
      input.content !== undefined ||
      input.files !== undefined ||
      input.fileEntries !== undefined ||
      input.edits !== undefined
    )
      throw badFile(
        "uploadId",
        "conflict",
        "Pass only one of content, files, fileEntries, uploadId, or edits.",
      );
    if (input.id === undefined) {
      const row = await db
        .prepare(
          `select u.artifact_id, u.path, u.consumed, u.created_at,
             exists(select 1 from reserved_artifacts r where r.id = u.artifact_id and r.user_id = u.user_id) as reserved,
             exists(select 1 from artifacts a where a.id = u.artifact_id) as has_artifact
           from uploads u where u.id = ? and u.user_id = ?`,
        )
        .bind(input.uploadId, user.id)
        .first<{
          artifact_id: string;
          path: string;
          consumed: number;
          created_at: number;
          reserved: number;
          has_artifact: number;
        }>();
      if (
        row?.consumed !== 0 ||
        row.created_at < uploadCutoff ||
        row.reserved !== 1 ||
        row.has_artifact === 1
      )
        throw badFile(input.entry ?? "uploadId", "invalid_upload");
      if (asDoc) {
        input = { ...input, id: row.artifact_id };
      } else {
        const path = input.entry ?? row.path;
        const files = Object.create(null) as Record<string, InlineFile>;
        files[path] = { uploadId: input.uploadId };
        input = {
          ...input,
          id: row.artifact_id,
          uploadId: undefined,
          entry: path,
          files,
        };
      }
    } else if (!asDoc && input.entry !== undefined) {
      const files = Object.create(null) as Record<string, InlineFile>;
      files[input.entry] = { uploadId: input.uploadId };
      input = { ...input, uploadId: undefined, files };
    }
  }
  const action = restoredFrom === undefined ? "publish" : "restore";
  let plan: Plan | null =
    design?.plan ??
    (input.edits || asDoc || input.uploadId !== undefined
      ? null
      : planFiles(input));
  // Wall ms per step (D1 checks, R2, the batch, the DO calls): hosted
  // publishes stall at low CPU and the step must be visible. Ids and ms only.
  const at: number[] = [Date.now()];
  const mark = () => at.push(Date.now());
  const notFound = () => new ApiError("not_found", "Not found");
  let id: string;
  const resolveTopLevelUploadPlan = async () => {
    if (plan || input.uploadId === undefined || asDoc) return;
    const row = await db
      .prepare(
        "select artifact_id, user_id, path, consumed, created_at from uploads where id = ?",
      )
      .bind(input.uploadId)
      .first<{
        artifact_id: string;
        user_id: string;
        path: string;
        consumed: number;
        created_at: number;
      }>();
    if (
      !row ||
      row.artifact_id !== id ||
      row.user_id !== user.id ||
      row.consumed !== 0 ||
      row.created_at < uploadCutoff
    )
      throw badFile("uploadId", "invalid_upload");
    const files = Object.create(null) as Record<string, InlineFile>;
    files[row.path] = { uploadId: input.uploadId };
    input = { ...input, uploadId: undefined, entry: row.path, files };
    plan = planFiles(input);
  };
  let create = true;
  let reserved = false;
  /** #4363: the reservation's attachTo (create_upload), re-checked below. */
  let attachIntent: { parentId: string; label: string | null } | null = null;
  let capabilities = CAPS;
  /** An existing artifact's sharing before this publish (#681). */
  let prior: { visibility: string; dataWriters: DataWriters } = {
    visibility: "",
    dataWriters: "viewers",
  };
  /** The dataWriters this publish writes (#681); undefined: unchanged. */
  let dataWriters: DataWriters | undefined;
  /** The artifact's title once this publish lands: the input's, else the stored one (#2015). */
  let title: string | undefined = input.title;
  /** Sharing fields changed on an existing artifact: live sockets must reconnect. */
  let accessChanged = false;
  /** A visibility change on an existing artifact: audited in the batch. */
  let visAudit: D1PreparedStatement | null = null;
  /**
   * Compare-and-set (#484) when the input sets visibility: the bump only
   * applies while the row still has the visibility and space it was checked
   * against (`before`), and every later statement only while it has the new
   * visibility (`after`), so a stale resend never undoes a concurrent change.
   */
  let cas: { before: Guard; after: Guard } | null = null;
  /** The artifact's current version when read (an existing artifact). */
  let seen = 0;
  /** `cas` guards the visibility; it may also carry the version (#1216). */
  let visCas = false;
  /** An existing sealed page keeps main's one-file Memory shape. */
  let sealedPage = false;
  /** The new artifact's space (create): the caller's personal space by default. */
  let spaceId = user.id;
  /** Existing owner/title/slug: a title change keeps an assigned slug (#4296). */
  let prevOwnerId = user.id;
  let prevTitle: string | null = null;
  let prevSlug: string | null = null;
  // #4263 importKey: refused while its flags are off; a key this
  // owner already bound publishes a new version of that artifact.
  const importKey = input.importKey;
  let importHit: string | null = null;
  let localImport = false;
  if (importKey !== undefined) {
    if (design)
      throw new ApiError("bad_request", "importKey is not for Design.", {
        path: "importKey",
        reason: "not_for_design",
      });
    const { isLocalImportKey, requireImportKeys } = await import(
      "../services/import-keys.js"
    );
    await requireImportKeys(env, callerOf(user), ctx);
    const hit = await artifactByImportKey(env, user.id, importKey);
    if (hit?.trashed)
      throw new ApiError(
        "conflict",
        `importKey belongs to ${hit.id}, which is in the trash. Restore it with undelete_artifact, then publish again.`,
        { path: "importKey", reason: "import_key_trashed", id: hit.id },
      );
    if (hit) {
      if (input.id !== undefined && input.id !== hit.id) {
        // A fresh create_upload reservation of this owner (no page yet) with
        // a held key lands as a new version of the key's artifact: its
        // uploads move there, so the chunks are not sent again.
        const res = await db
          .prepare(
            `select 1 from reserved_artifacts r where r.id = ? and r.user_id = ?
               and not exists (select 1 from artifacts a where a.id = r.id)`,
          )
          .bind(input.id, user.id)
          .first();
        if (res)
          await db
            .prepare(
              "update uploads set artifact_id = ? where artifact_id = ? and user_id = ? and consumed = 0",
            )
            .bind(hit.id, input.id, user.id)
            .run();
        else
          throw new ApiError(
            "conflict",
            `importKey already belongs to ${hit.id}. Publish with id ${hit.id} (create_upload with artifactId ${hit.id} for uploads) to add a version, or use another importKey.`,
            { path: "importKey", reason: "import_key_taken", id: hit.id },
          );
      }
      importHit = hit.id;
      input = { ...input, id: hit.id };
      mode = "any";
      // #5643: an import says "private" and names a folder every time. Run
      // again, it must not undo sharing or a move the owner made since.
      localImport = isLocalImportKey(importKey);
      if (localImport)
        input = {
          ...input,
          visibility: undefined,
          capabilities: undefined,
          dataWriters: undefined,
          allowAnonymousWrites: undefined,
          comments: undefined,
          spaceId: undefined,
          folderId: undefined,
          folderPath: undefined,
          autoFile: undefined,
        };
    }
  }
  const newComments = commentsSettingOf(input.comments);
  if (input.id === undefined) {
    if (mode === "version") throw notFound();
    id = design?.creationId ?? newId();
  } else {
    id = input.id;
    // spaceId with an existing artifact's id is 400 use_move, in any mode.
    const exists =
      mode === "create" &&
      input.spaceId === undefined &&
      input.folderId === undefined &&
      input.folderPath === undefined &&
      input.autoFile === undefined
        ? null
        : await db
            .prepare("select 1 from artifacts where id = ?")
            .bind(id)
            .first();
    if (exists) {
      const who = callerOf(user);
      const access = await authorize(env, who, id, action).catch((error) => {
        if (
          mode === "create" &&
          error instanceof ApiError &&
          error.code === "not_found"
        )
          throw new ApiError(
            "bad_request",
            "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
            { path: "id", reason: "not_reserved" },
          );
        throw error;
      });
      const { level, artifact: a } = access;
      // A sealed folder's page stays private (memory, #1218).
      refuseSealedVisibility(access, input.visibility);
      sealedPage = access.sealed;
      if (input.spaceId !== undefined)
        throw new ApiError(
          "use_move",
          "spaceId is only for new artifacts. Leave spaceId out to publish a new version, or move the artifact from the dashboard.",
          { path: "spaceId", reason: "use_move" },
        );
      if (
        input.folderId !== undefined ||
        input.folderPath !== undefined ||
        input.autoFile !== undefined
      )
        throw new ApiError(
          "use_move",
          "folderId is only for a new page. Leave folderId out to publish a new version.",
          { path: "folderId", reason: "use_move" },
        );
      create = false;
      if (importKey !== undefined && importHit === null)
        throw new ApiError(
          "bad_request",
          "importKey binds when an artifact is created. Leave id out (or use a reserved id) to create it, or drop importKey to publish a version.",
          { path: "importKey", reason: "import_key_on_existing" },
        );
      prevOwnerId = a.ownerId;
      prevTitle = a.title;
      prevSlug = a.slug;
      // #6162: when docs.unify_markdown is on, route publish_artifact revisions
      // on existing Docs through DocRoom, auto-migrate eligible legacy Markdown
      // before revising, and explicitly refuse edits on read-only Markdown
      // backups (>1.5 MB or non-image companion files). Sealed Memory stays
      // completely excluded.
      let existingIsDoc = a.doc === 1;
      if (unifyOn && !sealedPage && !design) {
        if (
          !existingIsDoc &&
          a.format === "markdown" &&
          a.nativeDesign === 0 &&
          a.slides === 0
        ) {
          const mig = await migrateMarkdownArtifactToDoc(env, id, {
            imagesOn: unifyState.imagesOn,
          });
          if (mig.status === "read_only") {
            throw markdownReadOnlyRefusal(mig.reason);
          }
          if (mig.status === "migrated" || mig.status === "already_doc") {
            existingIsDoc = true;
          }
        }
        if (existingIsDoc) {
          const sharing =
            input.visibility !== undefined ||
            input.capabilities !== undefined ||
            input.dataWriters !== undefined ||
            input.allowAnonymousWrites !== undefined ||
            input.comments !== undefined;
          if (sharing && !evalCan(level, "visibility", canCtx(who, a)))
            throw new ApiError(
              "bad_request",
              "only the owner can change sharing",
            );
          await refusePublicLinksOff(env, a, input.visibility);
          return await applyPublishRevisionToDoc(
            env,
            user,
            agent,
            id,
            input as PublishInput,
            {
              now,
              uploadCutoff,
              imagesOn: unifyState.imagesOn,
              prevTitle: a.title,
              ctx,
            },
          );
        }
      }
      // #1100: a doc changes through edit_doc; other artifacts never become docs.
      if (a.doc === 1) throw useEditDoc();
      if (asDoc) throw notConvertible();
      title ??= a.title;
      seen = a.currentVersion;
      if (a.nativeDesign === 1 && !design)
        throw new ApiError(
          "bad_request",
          "Use design_apply to edit a Design artifact.",
        );
      if (design && a.nativeDesign !== 1)
        throw new ApiError(
          "bad_request",
          "This artifact has no Design properties.",
        );
      await resolveTopLevelUploadPlan();
      // Ambiguous entries already default to code. Only ordinary HTML and
      // Markdown share its text checks. Slides also store HTML on disk.
      if (plan?.byBytes) {
        const current = apiFormat(a.format, a.doc, a.nativeDesign, a.slides);
        if (current === "html" || current === "markdown") {
          plan.format = current;
          plan.language = null;
        }
      }
      const sharing =
        input.visibility !== undefined ||
        input.capabilities !== undefined ||
        input.dataWriters !== undefined ||
        input.allowAnonymousWrites !== undefined ||
        input.comments !== undefined;
      if (sharing && !evalCan(level, "visibility", canCtx(who, a)))
        throw new ApiError("bad_request", "only the owner can change sharing");
      // #3998: stream hubs are scoped to artifact.ownerId, so only the artifact's
      // owner (never a shared-space manager) may set or modify capabilities.streams.
      if (
        input.capabilities?.streams !== undefined &&
        !canConfigureStreams(user, a)
      )
        throw new ApiError(
          "forbidden",
          "only the artifact owner can change stream capabilities",
        );
      const ownerOnly =
        input.capabilities?.streams !== undefined ||
        input.capabilities?.agent !== undefined;
      await refusePublicLinksOff(env, a, input.visibility);
      if (input.visibility !== undefined || ownerOnly)
        cas = {
          before: [
            `${
              input.visibility !== undefined
                ? ` and visibility = ? and space_id is ?${
                    input.visibility === "public" && a.visibility !== "public"
                      ? LINKS_STILL_ON
                      : ""
                  }`
                : ""
            }${ownerOnly ? " and owner_id = ?" : ""}`,
            [
              ...(input.visibility !== undefined
                ? [a.visibility, a.spaceId]
                : []),
              ...(ownerOnly ? [user.id] : []),
            ],
          ],
          after: [
            `${input.visibility !== undefined ? " and visibility = ? and space_id is ?" : ""}${
              ownerOnly ? " and owner_id = ?" : ""
            }`,
            [
              ...(input.visibility !== undefined
                ? [input.visibility, a.spaceId]
                : []),
              ...(ownerOnly ? [user.id] : []),
            ],
          ],
        };
      visCas = cas !== null;
      capabilities = { ...CAPS, ...(JSON.parse(a.capabilities) as object) };
      prior = { visibility: a.visibility, dataWriters: dataWritersOf(a) };
      dataWriters = resolveDataWriters(input, input.visibility ?? a.visibility);
      if (input.visibility !== undefined && input.visibility !== a.visibility)
        visAudit = visibilityAudit(env, user, id, a, input.visibility);
      accessChanged =
        (input.visibility !== undefined && input.visibility !== a.visibility) ||
        (input.capabilities !== undefined &&
          JSON.stringify({ ...capabilities, ...input.capabilities }) !==
            JSON.stringify(capabilities)) ||
        (dataWriters !== undefined && dataWriters !== prior.dataWriters) ||
        (newComments.comments === false && a.comments === 1);
    } else {
      if (mode === "version") throw notFound();
      const r = await db
        .prepare(
          "select attach_to, attach_label from reserved_artifacts where id = ? and user_id = ?",
        )
        .bind(id, user.id)
        .first<{ attach_to: string | null; attach_label: string | null }>();
      if (r?.attach_to)
        attachIntent = { parentId: r.attach_to, label: r.attach_label };
      if (!r) {
        if (mode === "create")
          throw new ApiError(
            "bad_request",
            "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
            { path: "id", reason: "not_reserved" },
          );
        throw notFound();
      }
      reserved = true;
      await resolveTopLevelUploadPlan();
    }
  }
  // #1216: the version the caller saw; an edits publish takes the one it reads.
  if (create && (input.expectedVersion !== undefined || input.edits))
    throw new ApiError(
      "bad_request",
      input.edits
        ? "edits need an existing artifact with a version. Publish the content or files first, then send edits with its id."
        : "expectedVersion needs an existing artifact. Leave it out when creating, or pass the id of an artifact you have already published.",
      {
        path: input.edits ? "edits" : "expectedVersion",
        reason: "needs_version",
      },
    );
  const expected = input.expectedVersion ?? (input.edits ? seen : undefined);
  if (expected !== undefined && expected !== seen) throw versionConflict(seen);
  let patchManifest: string | undefined;
  if (!plan && input.edits) {
    // page-read-ok: writer writes a version after authorize(publish); the read is its own version number
    const cur = await db
      .prepare(
        `select v.entry, v.manifest, v.language, ${VERSION_FORMAT_STORAGE}
         from versions v join artifacts a on a.id = v.artifact_id
         where v.artifact_id = ? and v.version = ?`,
      )
      .bind(id, seen)
      .first<
        {
          entry: string;
          manifest: string;
          language: string | null;
        } & VersionFormatStorage
      >();
    if (!cur) throw notFound();
    if (assistantCaller) patchManifest = cur.manifest;
    plan = await planEdits(env, input.edits, {
      ...cur,
      format: decodeVersionFormat(cur),
    });
  }
  // #6162: transparent alias of new `format: "markdown"` and `.md` uploads to
  // Collaborative Docs when `docs.unify_markdown` is ON, with safe read-only
  // backup fallback for oversized (>1.5 MB) or non-image multi-file bundles.
  // Never touches sealed Private Memory notes.
  let docImportPlan: DocImportPlan | null = null;
  if (create && !asDoc && unifyOn && !design && !opts.sealedFolderId) {
    const aliased = await planTransparentMarkdownAlias(
      env,
      user,
      id,
      input as PublishInput,
      {
        now,
        uploadCutoff,
        ctx,
      },
    );
    if (aliased.alias) {
      asDoc = true;
      docImportPlan = aliased.plan;
      const fallbackTitle = input.title ?? docImportPlan.frontmatterMeta.title;
      const fallbackDescription =
        input.description ?? docImportPlan.frontmatterMeta.description;
      if (fallbackTitle !== undefined && input.title === undefined) {
        title = fallbackTitle;
        input = { ...input, title: fallbackTitle };
      }
      if (
        fallbackDescription !== undefined &&
        input.description === undefined
      ) {
        input = { ...input, description: fallbackDescription };
      }
      plan = {
        files: [],
        entry: DOC_ENTRY,
        format: "markdown",
        language: null,
      };
    }
  }
  // Gate actual new creation, including owned reserved IDs, before materialization.
  if (create && asDoc && !(await docsCreationEnabled(env, user, ctx)))
    throw docsUnavailable();
  // A new doc (#6161): extract YAML frontmatter metadata (fallback title and
  // description when omitted) and plan R2 image ingestion (relative bundle
  // images + raster data: URIs) before any R2 writes occur.
  if (!plan && asDoc) {
    docImportPlan = await planDocImport(
      env,
      user,
      id,
      { ...input, format: "doc" },
      {
        now,
        uploadCutoff,
        ctx,
      },
    );
    const fallbackTitle = input.title ?? docImportPlan.frontmatterMeta.title;
    const fallbackDescription =
      input.description ?? docImportPlan.frontmatterMeta.description;
    if (fallbackTitle !== undefined && input.title === undefined) {
      title = fallbackTitle;
      input = { ...input, title: fallbackTitle };
    }
    if (fallbackDescription !== undefined && input.description === undefined) {
      input = { ...input, description: fallbackDescription };
    }
    plan = {
      files: [],
      entry: DOC_ENTRY,
      format: "markdown",
      language: null,
    };
  }
  if (!plan) throw notFound();
  if (sealedPage) {
    refuseMemoryShape({
      format: plan.format,
      entry: plan.entry,
      paths: plan.files.map((f) => f.path),
    });
    refuseMemoryCaps({ ...capabilities, ...input.capabilities });
  }
  if (design?.authority) {
    const state = nativeAuthorityOf(design.authority);
    const command = state.command;
    if (state.agent?.hosted && command && "version" in command) {
      if (
        !design.assistantUndoId ||
        !state.proof ||
        !agent?.hosted ||
        state.agent.via ||
        !expected
      )
        throw notFound();
      const { approvedRestore } = await import("./restore-review.js");
      const approved = await approvedRestore(
        env,
        state.proof,
        command.version,
        design.assistantUndoId,
        command.requestId,
      );
      if (
        !approved ||
        approved.version !== expected ||
        state.id !== id ||
        state.requestId !== command.requestId
      )
        throw notFound();
      cas = {
        before: [
          (cas?.before[0] ?? "") + approved.guard[0],
          [...(cas?.before[1] ?? []), ...approved.guard[1]],
        ],
        after: cas?.after ?? ["", []],
      };
    } else if (design.assistantUndoId) throw notFound();
  }
  if (design?.creationId)
    cas = {
      before: [" and native_design = 1 and current_version = 0", []],
      after: [" and native_design = 1 and current_version = 1", []],
    };
  if (expected !== undefined)
    cas = {
      before: [
        `${cas?.before[0] ?? ""} and current_version = ?`,
        [...(cas?.before[1] ?? []), expected],
      ],
      // The bump is already applied when the version insert reads it. This
      // clause can match for a loser (another writer made expected + 1); the
      // versions primary key (artifact_id, version) is the real backstop: the
      // duplicate insert fails the whole batch (see staleVersion).
      after: [
        `${cas?.after[0] ?? ""} and current_version = ?`,
        [...(cas?.after[1] ?? []), expected + 1],
      ],
    };
  if (create && input.title === undefined)
    throw new ApiError(
      "bad_request",
      "title is required when creating an artifact. Add a title and publish again.",
      {
        path: "title",
        reason: "missing",
      },
    );
  let inFolder: string | null = null;
  if (create && input.folderId !== undefined && !opts.sealedFolderId) {
    const { folderTarget } = await import("../services/folders.js");
    const folder = await folderTarget(env, user, input.folderId, input.spaceId);
    inFolder = folder.id;
    spaceId = folder.spaceId;
  } else if (create && input.folderPath !== undefined && !opts.sealedFolderId) {
    const { resolveFolderPath } = await import("../services/folders.js");
    const folder = await resolveFolderPath(
      env,
      user,
      input.folderPath,
      input.spaceId,
    );
    inFolder = folder.id;
    spaceId = folder.spaceId;
  } else if (
    create &&
    input.spaceId !== undefined &&
    input.spaceId !== user.id
  ) {
    spaceId = input.spaceId;
  }
  if (create && spaceId !== user.id) {
    requireSpaces(env);
    requireTeamPlan(planOfMember(user));
    spaceId = (await publishTarget(env, callerOf(user), spaceId, "create")).id;
    await refusePublicLinksOff(
      env,
      { spaceId, visibility: "" },
      input.visibility,
    );
  }
  // #4591: a new page from a linked project files into that project's folder
  // when no explicit folder was given (folderId and folderPath win above) and
  // before autoFile. The namespace is the bus link's PROVEN identity on this
  // call (agent.identity, set only from a verified link proof), never a field
  // the request supplied. A trashed, sealed or unwritable folder is "no link":
  // the page falls through to autoFile or Unfiled. A new version (id given) is
  // not `create`, so it never moves a page.
  if (
    create &&
    inFolder === null &&
    !opts.sealedFolderId &&
    spaceId === user.id &&
    !attachIntent &&
    !assistantCaller &&
    agent?.identity?.namespace
  ) {
    const { isProjectLinksEnabled, linkedFolderFor } = await import(
      "../services/folders.js"
    );
    if (await isProjectLinksEnabled(env, callerOf(user), ctx)) {
      const linked = await linkedFolderFor(env, user, agent.identity.namespace);
      if (linked) inFolder = linked.id;
    }
  }
  // #1499 Slice 2A: opt-in smart auto-filing into the best matching non-sealed
  // folder in `spaceId` when no explicit folder was provided. Never files into
  // sealed folders; gracefully stays at root if no confident match exists.
  if (
    create &&
    inFolder === null &&
    !opts.sealedFolderId &&
    input.autoFile === true
  ) {
    const { AUTO_FILE_MIN_SCORE, folderTarget, suggestFolders } = await import(
      "../services/folders.js"
    );
    const res = await suggestFolders(env, callerOf(user), {
      title,
      description: input.description,
      format: input.format,
      spaceId,
      limit: 1,
    });
    const top = res.suggestions[0];
    if (top && top.score >= AUTO_FILE_MIN_SCORE) {
      try {
        const f = await folderTarget(env, user, top.folder.id, spaceId);
        inFolder = f.id;
      } catch {
        // Leave unfiled at root if folder changed or write authority was refused.
      }
    }
  }
  await checkAgentOptIn(env, user, input.capabilities?.agent, prevOwnerId, ctx);
  const caps = JSON.stringify({ ...capabilities, ...input.capabilities });
  const visibility =
    input.visibility ??
    (create ? (await getSettings(env)).defaultVisibility : undefined);
  if (create) dataWriters = resolveDataWriters(input, visibility) ?? "viewers";

  // Native restores retain the existing restore exemption. They only write
  // the merged Design source and reuse the rest of the version's files.
  if (
    design &&
    create &&
    (isGuestRole(user.role) || capOfCaller(callerOf(user)) !== null)
  )
    throw notFound();
  // #4363: validate attachTo BEFORE writing to R2 (materialize) so a revoked
  // parent, full parent, sealed folder, or disabled flag fails closed without
  // leaving orphaned R2 objects or silently dropping attachment_only = 1.
  let attach: { parentId: string; label: string | null } | null = null;
  if (attachIntent && create && !design) {
    if (opts.sealedFolderId)
      throw new ApiError(
        "sealed_folder",
        "Memory pages can't hold attachments or be attached",
      );
    const { editableParent } = await import("../services/attachments.js");
    const who = callerOf(user);
    await editableParent(env, who, attachIntent.parentId);
    const held = await db
      .prepare(
        "select count(*) as n from artifact_attachments where parent_artifact_id = ?",
      )
      .bind(attachIntent.parentId)
      .first<{ n: number }>();
    if ((held?.n ?? 0) >= MAX_ATTACHMENTS_PER_PAGE)
      throw new ApiError(
        "conflict",
        `A page can hold up to ${MAX_ATTACHMENTS_PER_PAGE} attachments.`,
        { reason: "attachment_limit", limit: MAX_ATTACHMENTS_PER_PAGE },
      );
    attach = attachIntent;
  }
  if (restoredFrom === undefined) await requireFreeStorage(env, 1);
  mark();
  const { manifest, written, uploadIds } = await (design
    ? materializeNative(env, id, user.id, plan, { digest: true })
    : docImportPlan
      ? materializeDocImport(env, id, user.id, docImportPlan, {
          digest: true,
          now,
        })
      : materialize(env, id, user.id, plan, {
          digest: true,
          presenterNotes: input.presenterNotes,
          now,
        }));
  mark();
  // #4263: an importKey re-publish of byte-identical content (same entry,
  // format and per-file digests, no title or visibility change) writes no
  // version: the existing one is the answer, so a rerun adds none. A local
  // import (#5643) also skips an unchanged upload (left unconsumed, so the
  // sweep removes it) and a page the owner renamed.
  if (
    importHit !== null &&
    !create &&
    !design &&
    (localImport || uploadIds.length === 0)
  ) {
    const cur = await db
      .prepare(
        `select v.entry, v.manifest, ${VERSION_FORMAT_STORAGE}
         from versions v join artifacts a on a.id = v.artifact_id
         where v.artifact_id = ? and v.version = ?`,
      )
      .bind(id, seen)
      .first<{ entry: string; manifest: string } & VersionFormatStorage>();
    const same =
      cur !== null &&
      (localImport || input.title === undefined || input.title === prevTitle) &&
      (input.visibility === undefined ||
        input.visibility === prior.visibility) &&
      cur.entry === plan.entry &&
      decodeVersionFormat(cur) === plan.format &&
      sameContent(JSON.parse(cur.manifest) as ManifestEntry[], manifest);
    if (same) {
      if (written.length) await later(ctx, env.FILES.delete(written));
      return { id, version: seen, url: appOrigin(env) + viewerPath(id) };
    }
  }
  // The inline content is in R2 now: drop the plan's copies so they don't
  // stay reachable through the D1 batch and enqueue awaits below.
  plan.files.length = 0;

  // Uploads guard: all listed uploads still unconsumed (uncorrelated subquery),
  // plus any optional #3895 atomic writeGuard (live member + live credential).
  // Evaluate `memWg` ONCE at the earliest write statement in the batch so a
  // mid-batch 1-second tick of `unixepoch()` can NEVER split a create or
  // version allocation into a half-written row (`current_version` bumped
  // without a matching `versions` row).
  const n = uploadIds.length;
  const ids = JSON.stringify(uploadIds);
  const memWg = opts.writeGuard;
  const skipCreateWg = Boolean(
    opts.beforeStatements?.length && opts.pendingFolder && !n && !design,
  );
  let writeGuard: { sql: string; params: unknown[] } | null = null;
  try {
    writeGuard =
      assistantCaller && !create
        ? await ordinaryPublishPredicate(
            env,
            await authorizePage(env, assistantCaller, id, "publish"),
          )
        : design && !create
          ? design.restoreProof
            ? await nativePredicate(env, design.restoreProof, "restore")
            : await nativePredicate(
                env,
                nativeAuthorityOf(design.authority!).proof!,
                "publish",
              )
          : null;
  } catch (error) {
    // No batch has been submitted: these are only this attempt's fresh keys.
    if (written.length)
      await env.FILES.delete(written).catch((cleanupError) =>
        logWarn("design_precommit_cleanup_failed", cleanupError),
      );
    throw error;
  }
  const createUserGuard =
    (design || assistantCaller) && create
      ? new SQLiteSyncDialect().sqlToQuery(sameUserSql(callerOf(user)))
      : null;
  const uploadsGuard = n
    ? " and (select count(*) from uploads where id in (select value from json_each(?)) and consumed = 0) = ?"
    : "";
  // A human editing session can change a bundle without advancing the
  // version. Pin the exact source of a surgical patch. A full replacement
  // has no trusted source manifest, so refuse it on a coalescing head.
  // A private create must not silently inherit an audience from a folder.
  const assistantGuard = !assistantCaller
    ? ""
    : !create
      ? ` and exists (select 1 from versions v where v.artifact_id = artifacts.id and v.version = artifacts.current_version and ${patchManifest === undefined ? "v.edit_session_id is null" : "v.manifest = ?"})`
      : inFolder
        ? " and not exists (select 1 from folder_paths fp join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = fp.ancestor_id where fp.folder_id = ?)"
        : "";
  const guard =
    assistantGuard +
    uploadsGuard +
    (writeGuard ? ` and ${writeGuard.sql}` : "") +
    (createUserGuard ? ` and ${createUserGuard.sql}` : "") +
    (memWg ? ` and (${memWg.sql})` : "");
  const guardArgs = [
    ...(patchManifest === undefined ? [] : [patchManifest]),
    ...(assistantCaller && create && inFolder ? [inFolder] : []),
    ...(n ? [ids, n] : []),
    ...(writeGuard?.params ?? []),
    ...(createUserGuard?.params ?? []),
    ...(memWg ? memWg.params : []),
  ];

  const storage = encodeFormat(plan.format);
  const stmts: D1PreparedStatement[] = [...(opts.beforeStatements ?? [])];
  if (create) {
    const folderIn = opts.sealedFolderId ?? inFolder;
    // A public create into a shared space re-checks the space's public-links
    // toggle in the insert itself, so a racing toggle-off writes nothing.
    const reservationGuard =
      design && reserved
        ? " and exists (select 1 from reserved_artifacts where id = ? and user_id = ?)"
        : "";
    const links =
      spaceId !== user.id && visibility === "public"
        ? " and not exists (select 1 from spaces where id = ? and kind = 'shared' and public_links = 0)"
        : "";
    // Into a shared space: the caller's role there (editor or manager) is
    // re-checked in the insert, so a role revoked mid-request writes nothing.
    const role =
      spaceId !== user.id
        ? roleRankQuery(env, callerOf(user), spaceId)
        : { sql: "", params: [] as unknown[] };
    stmts.push(
      db
        .prepare(
          `insert into artifacts (id, owner_id, space_id, title, description, format, visibility,
             current_version, capabilities, data_writers, allow_anonymous_writes, comments, comment_access, doc, native_design, slides, created_at, updated_at, folder_id, attachment_only, import_key)
           select ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where 1${links}${
             role.sql ? ` and ${role.sql} >= 2` : ""
           }${folderIn ? ` and exists (select 1 from folders f where f.id = ? and f.space_id = ? and f.deleted_at is null and ${opts.sealedFolderId ? sealedKindRaw("f") : "f.kind = 'normal'"})` : ""}${skipCreateWg ? "" : guard}${reservationGuard}`,
        )
        .bind(
          id,
          user.id,
          // Every artifact lives in a space (P3 T1): the caller's personal
          // space, or the shared one publishTarget allowed (T10).
          spaceId,
          input.title,
          input.description ?? null,
          storage.format,
          visibility,
          caps,
          dataWriters,
          // Kept in step for one release (#681): a rollback reads it.
          dataWriters === "viewers" ? 1 : 0,
          newComments.comments === false ? 0 : 1,
          // #2080: new artifacts default to signed-in people.
          newComments.commenters ?? "signed-in",
          asDoc ? 1 : 0,
          storage.nativeDesign,
          plan.format === "slides" ? 1 : 0,
          now,
          now,
          folderIn,
          attach ? 1 : 0,
          importKey ?? null,
          ...(links ? [spaceId] : []),
          ...role.params,
          ...(folderIn ? [folderIn, spaceId] : []),
          ...(skipCreateWg ? [] : guardArgs),
          ...(reservationGuard ? [id, user.id] : []),
        ),
    );
    // #4363: the link to the parent, only once the page row exists and while
    // the parent is live (the edit check ran above).
    if (attach)
      stmts.push(
        db
          .prepare(
            `insert into artifact_attachments (id, parent_artifact_id, attached_artifact_id, label, position, attached_by, created_at)
               select ?, ?, ?, ?, coalesce((select max(x.position) + 1 from artifact_attachments x where x.parent_artifact_id = ?), 0), ?, ?
               where exists (select 1 from artifacts where id = ?)
                 and exists (select 1 from artifacts p where p.id = ? and p.deleted_at is null)
               on conflict (parent_artifact_id, attached_artifact_id) do nothing`,
          )
          .bind(
            newId(),
            attach.parentId,
            id,
            attach.label,
            attach.parentId,
            user.id,
            new Date(now).toISOString(),
            id,
            attach.parentId,
          ),
      );
    if (reserved)
      stmts.push(
        db
          .prepare(
            `delete from reserved_artifacts where id = ? and user_id = ?
               and exists (select 1 from artifacts where id = ?)`,
          )
          .bind(id, user.id, id),
      );
  }
  const extra: [string, unknown][] = [];
  if (!create) {
    const opt: [string, unknown][] = [
      ["title", input.title],
      ["description", input.description],
      ["visibility", input.visibility],
      ["capabilities", input.capabilities && caps],
      ["data_writers", dataWriters],
      [
        "comments",
        newComments.comments === undefined
          ? undefined
          : newComments.comments
            ? 1
            : 0,
      ],
      ["comment_access", newComments.commenters],
      // Kept in step for one release (#681): a rollback reads it.
      [
        "allow_anonymous_writes",
        dataWriters === undefined
          ? undefined
          : dataWriters === "viewers"
            ? 1
            : 0,
      ],
    ];
    for (const [col, v] of opt) if (v !== undefined) extra.push([col, v]);
    if (input.description !== undefined) extra.push(["copied_from_id", null]);
  }
  const pinLegacy = !create && !design;
  const bump = stmts.length + (pinLegacy ? 1 : 0);
  const manifestJson = JSON.stringify(manifest);
  const expectedNewVersion = create
    ? 1
    : expected !== undefined
      ? expected + 1
      : undefined;
  // Each Design attempt gets a fresh source object key. Its manifest proves
  // this batch wrote the version, even when another write has advanced head.
  const designVersionWritten = `exists (select 1 from versions v
       where v.artifact_id = artifacts.id and v.version = artifacts.current_version
         and v.native_design = 1 and v.manifest = ?)`;
  // For non-design creates, `INSERT INTO artifacts` already evaluated `guard`
  // (uploads + memWg) in this same D1 transaction, so gate the v0 -> v1 bump on
  // `current_version = 0 and updated_at = now` rather than re-evaluating
  // `unixepoch()`. Inside `allocateVersion`, the `versions` insert uses
  // `changes() = 1`, so bump + version insert share ONE single atomic guard.
  const allocGuard = create && !design ? "" : guard;
  const allocGuardArgs = create && !design ? [] : guardArgs;
  const allocCas: { before: Guard; after: Guard } | null =
    create && !design
      ? {
          before: [" and current_version = 0 and updated_at = ?", [now]],
          after: [" and current_version = 1", []],
        }
      : cas;
  stmts.push(
    ...allocateVersion(db, {
      id,
      now,
      agent,
      userId: user.id,
      format: plan.format,
      entry: plan.entry,
      manifest: manifestJson,
      presenterNotes:
        plan.format === "slides"
          ? JSON.stringify(input.presenterNotes ?? {})
          : null,
      language: plan.language,
      message: input.message ?? null,
      extra,
      ...withMemoryShapeGuard(
        sealedPage,
        plan.format,
        plan.entry,
        allocGuard,
        allocGuardArgs,
      ),
      cas: allocCas,
      pinLegacy,
      versionAudit: visAudit ?? undefined,
    }),
  );
  if (design?.receipt) {
    const { actor, requestId, fingerprint, inverse } = design.receipt;
    stmts.push(
      db
        .prepare(
          `insert into design_requests (artifact_id, actor, request_id, version, fingerprint, inverse)
       select id, ?, ?, current_version, ?, ? from artifacts
       where id = ? and deleted_at is null and current_version = ?
         and native_design = 1 and ${designVersionWritten}${guard}`,
        )
        .bind(
          actor,
          requestId,
          fingerprint,
          inverse,
          id,
          (expected ?? 0) + 1,
          manifestJson,
          ...guardArgs,
        ),
    );
  }
  // Title/description searchable now (a new row, or the existing row synced
  // on rename); the body is indexed asynchronously.
  // #1218/#3895: guard every post-version write on the exact version row
  // inserted by this batch (matching `current_version = expectedNewVersion`
  // and this publish's unique `manifest`) so a refused or losing edit in the
  // same millisecond NEVER mutates search indexes or memory_meta.
  const writtenGuard = versionWrittenGuard(id, user.id, now, {
    newVersion: expectedNewVersion,
    manifest: manifestJson,
  });
  stmts.push(
    seedSearchStmt(
      db,
      id,
      design ? manifestJson : undefined,
      false,
      design ? undefined : writtenGuard,
    ),
    ...scopeCapStatements(db, id),
    ...(opts.afterStatements
      ? opts.afterStatements({
          id,
          now,
          manifest: manifestJson,
          expectedNewVersion,
        })
      : sealedPage && !create
        ? clearMemoryAlwaysOnStmts(db, id, now, writtenGuard)
        : []),
  );
  // Hosted billing: the publisher is this month's creator once the version
  // row exists (an agent's publish counts for its owner). restoreVersion
  // never writes one.
  const creator =
    opts.noCreator || restoredFrom !== undefined
      ? null
      : creatorStmt(
          env,
          user.id,
          id,
          now,
          storage.nativeDesign,
          design ? manifestJson : undefined,
        );
  if (creator) stmts.push(creator);
  if (!create && (input.title !== undefined || input.description !== undefined))
    stmts.push(
      syncTitleStmt(
        env,
        id,
        design ? manifestJson : undefined,
        design ? undefined : writtenGuard,
      ),
    );
  // Last: mark uploads consumed only if this batch actually wrote the version.
  if (n)
    stmts.push(
      design
        ? db
            .prepare(
              `update uploads set consumed = 1
               where id in (select value from json_each(?)) and consumed = 0
                 and exists (select 1 from artifacts where id = ? and deleted_at is null
                   and native_design = ?${cas ? cas.after[0] : ""}
                   and ${designVersionWritten})${guard}`,
            )
            .bind(
              ids,
              id,
              storage.nativeDesign,
              ...(cas ? cas.after[1] : []),
              manifestJson,
              ...guardArgs,
            )
        : db
            .prepare(
              `update uploads set consumed = 1
               where id in (select value from json_each(?)) and consumed = 0
                 and (${writtenGuard.sql})`,
            )
            .bind(ids, ...writtenGuard.params),
    );

  const cleanup = async () => {
    if (!written.length) return;
    return later(ctx, env.FILES.delete(written));
  };
  let res: D1Result<{ current_version: number }>[] | undefined;
  let version: number | undefined;
  try {
    // #3895: in KV / dual OAuth modes, re-verify the live KV grant & access
    // token immediately before committing the D1 batch (after R2 materialize).
    if (memWg?.beforeCommit) await memWg.beforeCommit();
    res = await db.batch<{ current_version: number }>(stmts);
    version = res[bump]?.results[0]?.current_version;
  } catch (e) {
    const msg = String((e as Error)?.message);
    if (
      !design ||
      /\b(?:UNIQUE|CHECK|NOT NULL|FOREIGN KEY) constraint failed\b/.test(msg)
    ) {
      // Ordinary publishing keeps main cleanup semantics; native operations
      // clean only a definite rejection and retain keys on unknown outcomes.
      await cleanup();
    } else {
      // A transport failure may have lost the response to a committed batch.
      // Outside D1 Sessions this read goes to the primary. A negative or failed
      // read cannot prove rollback: the original batch could still be running.
      // A fresh R2 key makes this manifest unique to this attempt.
      if (!written.length) throw e;
      try {
        version =
          (await db
            .prepare(
              "select version from versions where artifact_id = ? and native_design = 1 and manifest = ? order by version limit 1",
            )
            .bind(id, manifestJson)
            .first<number>("version")) ?? undefined;
      } catch {
        throw e;
      }
      if (version === undefined) throw e;
    }
    if (isScopeCap(e)) throw scopeFullRefusal("this version");
    if (
      importKey !== undefined &&
      (msg.includes("artifacts.import_key") ||
        msg.includes("idx_artifacts_owner_import_key"))
    )
      throw new ApiError(
        "conflict",
        "importKey was claimed by another publish at the same time. Publish again: it will add a version to that artifact.",
        { path: "importKey", reason: "import_key_taken" },
      );
    if (msg.includes("UNIQUE constraint failed: artifacts.id"))
      throw new ApiError(
        "conflict",
        "Artifact already exists. Publish a new version with its id, or leave id out to create a new artifact.",
      );
    // A lost compare-and-set whose row already had the new visibility: the
    // version insert met the other writer's version row.
    if (cas && msg.includes("UNIQUE constraint failed: versions"))
      throw expected !== undefined
        ? await staleVersion(env, id, expected)
        : changed();
    if (version === undefined) throw e;
  }
  mark();
  // #3895: for the guarded memory write path, verify AFTER commit (so R2
  // cleanup never deletes committed files) that the exact version-bump
  // (`bump`, via RETURNING row count) and version-insert (`bump + 1`, via
  // `meta.changes`) statements both succeeded atomically.
  if (
    memWg &&
    version !== undefined &&
    res &&
    (res[bump]?.results.length !== 1 ||
      (res[bump + 1]?.meta?.changes ?? 0) !== 1)
  ) {
    throw new ApiError(
      "internal",
      "Version write did not complete atomically.",
    );
  }
  if (version === undefined) {
    await cleanup();
    // #3895: if an atomic writeGuard failed mid-flight (revoked grant/PAT,
    // suspended/restricted/demoted member), surface unauthorized cleanly.
    if (memWg) {
      const okGuard = await db
        .prepare(`select 1 as ok where (${memWg.sql})`)
        .bind(...memWg.params)
        .first<{ ok: number }>();
      if (!okGuard) {
        throw new ApiError(
          "unauthorized",
          "Your memory write credential or membership is no longer valid.",
        );
      }
    }
    // A create writes nothing only when its space changed (the public-links
    // re-check) or an upload was used.
    if (create)
      throw n
        ? new ApiError(
            "conflict",
            "An upload was already used. Create a new one with create_upload.",
          )
        : changed();
    if (writeGuard) await authorize(env, callerOf(user), id, action);
    if (expected !== undefined) {
      const row = await db
        .prepare(
          "select current_version as v from artifacts where id = ? and deleted_at is null",
        )
        .bind(id)
        .first<{ v: number }>();
      if (!row) throw notFound();
      if (row.v !== expected) throw versionConflict(row.v);
    }
    const live = await db
      .prepare("select 1 from artifacts where id = ? and deleted_at is null")
      .bind(id)
      .first();
    // A non-version predicate (ownership, expiry, metadata) can also
    // refuse this exact undo. No version was committed.
    if (live && design?.assistantUndoId) throw notFound();
    if (live && assistantCaller) throw changed();
    if (live && sealedPage) throw memoryShapeRefusal();
    if (live)
      throw visCas
        ? changed()
        : new ApiError(
            "conflict",
            "An upload was already used. Create a new one with create_upload.",
          );
    throw notFound();
  }
  if (opts.beforeStatements?.length && opts.onBeforeResults && res) {
    opts.onBeforeResults(res.slice(0, opts.beforeStatements.length));
  }
  // #4354: an edit of a memory item outside save_memory rejected its pending
  // always-on proposals in the batch (`clearMemoryAlwaysOnStmts` at `now`);
  // withdraw their Ask cards too. save_memory (`afterStatements`) does its own.
  if (sealedPage && !create && !opts.afterStatements)
    await withdrawStaleMemoryCards(env, id, now);
  if (create) {
    if (await isSlugUrlsEnabled(env, user, ctx)) {
      await assignArtifactSlug(env, user.id, id, input.title ?? "Untitled");
    }
  } else if (input.title !== undefined && input.title !== prevTitle) {
    // #4296: the same rule as PATCH: a title change keeps an assigned slug.
    await ensureSlugOnRename(
      env,
      user,
      prevOwnerId,
      id,
      prevSlug,
      input.title,
      ctx,
    );
  }
  agent?.[lateVersion]?.settle({ artifactId: id, version });
  const event = versionEvent(user, agent, now, restoredFrom);
  if (
    !create &&
    !restoredFrom &&
    agent?.identity &&
    user.id === prevOwnerId &&
    JSON.parse(caps).agent === true &&
    (await runtimeFlags(env, user, ctx, { allowStale: false }))[
      AGENT_ACTIONS_FLAG
    ]
  ) {
    event.agentPublisher = {
      userId: user.id,
      identityId: agent.identity.identityId,
    };
  }
  // Access changed: close first (gone "changed"), awaited, so a socket that
  // may have lost access never sees this version; reconnects get hello.
  if (accessChanged) await closeRuntimeSockets(env, [id], "access changed");
  mark();
  // After the response (waitUntil): the index job, thumbnail job and version
  // frame. A lost one is recovered by sweepLostIndexJobs. enqueue_ms below is
  // now only the hand-off; index_enqueue logs the DO call's own wall time.
  // #1292: in the same hand-off, followers' `changed` notices (a new
  // artifact has none).
  await later(
    ctx,
    Promise.all([
      enqueueIndex(
        env,
        id,
        version,
        true,
        event,
        opts.viewerAgent,
        input.message,
      ),
      create ? null : changedNotices(env, id, version, user.id),
    ]),
  );
  mark();
  // #2479: the first page each member publishes (not the seeded Welcome or the
  // provisioner's self-test, which share its title); a no-op unless analytics is on.
  if (create) await noteMemberFirst(env, user.id, "first_page_published", ctx);
  if (create) noteReferralStep(env, user.id, "published_artifact", ctx);
  logPublishTiming(env, id, create, at);
  const warning = dataWritersWarning({
    visibility: visibility ?? prior.visibility,
    capabilities: JSON.parse(caps) as { db: boolean },
    dataWriters: dataWriters ?? prior.dataWriters,
  });
  return {
    id,
    version,
    url: appOrigin(env) + viewerPath(id),
    ...(design
      ? { format: "design" as const }
      : title === undefined
        ? {}
        : { title }),
    ...(warning ? { warning } : {}),
  };
}

export type RestoreVersionOpts = {
  viewerAgent?: ViewerAgent;
  assistantRestoreId?: string;
  expectedVersion?: number;
  expectedTitle?: string;
  expectedDescription?: string | null;
  description?: string | null;
  /** #1218: extra atomic SQL guard embedded in the restore UPDATE and version INSERT WHERE clauses. */
  whereGuard?: {
    sql: string;
    params: unknown[];
  };
  extraStatements?: (writtenGuard: {
    sql: string;
    params: unknown[];
  }) => D1PreparedStatement[];
};

export async function restoreVersion(
  env: Env,
  who: RequestCaller,
  id: string,
  v: number,
  agent: AgentAttr | null,
  ctx?: Ctx,
  viewerAgent?: ViewerAgent,
  assistantRestoreId?: string,
): Promise<PublishResult> {
  return await restoreVersionWithOpts(env, who, id, v, agent, ctx, {
    viewerAgent,
    assistantRestoreId,
  });
}

/** Internal page-reads restore with CAS/guard/extra-statement support (#1218). */
export async function restoreVersionWithOpts(
  env: Env,
  who: RequestCaller,
  id: string,
  v: number,
  agent: AgentAttr | null,
  ctx?: Ctx,
  opts?: RestoreVersionOpts,
): Promise<PublishResult> {
  requestCallerOf(who);
  if (who.kind !== "user") throw notFound();
  const user = who.user;
  const restoreProof = await authorizePage(env, who, id, "restore");
  const { artifact, sealed } = restoreProof;
  let approval: Guard | undefined;
  if (agent?.hosted || opts?.assistantRestoreId) {
    if (!agent?.hosted || !opts?.assistantRestoreId) throw notFound();
    const { approvedRestore } = await import("./restore-review.js");
    const approved = await approvedRestore(
      env,
      restoreProof,
      v,
      opts.assistantRestoreId,
    );
    if (!approved) throw notFound();
    approval = approved.guard;
    opts = {
      ...opts,
      expectedVersion: approved.version,
      expectedTitle: approved.title,
      expectedDescription: approved.description,
    };
  }
  if (
    opts?.expectedVersion !== undefined &&
    artifact.currentVersion !== opts.expectedVersion
  ) {
    throw versionConflict(artifact.currentVersion);
  }
  if (
    opts?.expectedTitle !== undefined &&
    artifact.title !== opts.expectedTitle
  ) {
    throw versionConflict(artifact.currentVersion);
  }
  if (
    opts?.expectedDescription !== undefined &&
    artifact.description !== opts.expectedDescription
  ) {
    throw versionConflict(artifact.currentVersion);
  }
  if (artifact.nativeDesign === 1) {
    const { requireDesignEnabled } = await import(
      "../services/design-enabled.js"
    );
    await requireDesignEnabled(env, who, ctx);
  }
  // #2140: a doc restores through its room (unsaved edits saved, one live
  // edit, "Restored v{v}"), never as a whole-content rewrite.
  if (artifact.doc === 1) {
    if (sealed) throw memoryShapeRefusal();
    const r = await restoreDocVersion(env, user, agent, id, v);
    return { id, version: r.version, url: appOrigin(env) + viewerPath(id) };
  }
  // page-read-ok: writer copies a version after authorize(restore)
  const native = artifact.nativeDesign === 1;
  const writeGuard = native
    ? await nativePredicate(env, restoreProof, "restore")
    : null;
  const stored = await env.DB.prepare(
    `select v.entry, v.manifest, v.presenter_notes as presenterNotes, v.language, ${VERSION_FORMAT_STORAGE}
     from versions v join artifacts a on a.id = v.artifact_id
     where v.artifact_id = ? and v.version = ?${writeGuard ? ` and ${writeGuard.sql}` : ""}`,
  )
    .bind(id, v, ...(writeGuard?.params ?? []))
    .first<
      {
        entry: string;
        manifest: string;
        presenterNotes: string | null;
        language: string | null;
      } & VersionFormatStorage
    >();
  if (!stored) throw notFound();
  const src = { ...stored, format: decodeVersionFormat(stored) };
  if (approval && src.format !== artifact.format) throw notFound();
  if (sealed) {
    refuseMemoryShape({
      format: src.format,
      entry: src.entry,
      paths: (JSON.parse(src.manifest) as ManifestEntry[]).map((f) => f.path),
    });
    refuseMemoryCaps(
      JSON.parse(artifact.capabilities || "{}") as Record<string, unknown>,
    );
  }
  if (native !== (src.format === "design")) throw notFound();
  if (src.format === "design") {
    const caller = who;
    const sourceAt = async (version: number) => {
      const { version: _version, ...source } = await nativeSnapshot(
        env,
        await authorizePage(env, who, id, "version.file"),
        version,
      );
      return source;
    };
    const target = await sourceAt(v);
    if (target.native) {
      const files = JSON.parse(src.manifest) as ManifestEntry[];
      let head = artifact.currentVersion;
      for (let attempt = 0; ; attempt++) {
        const current = head === v ? target : await sourceAt(head);
        const elements = { ...target.native.elements };
        for (const elementId of Object.keys(current.native?.elements ?? {})) {
          if (!elements[elementId])
            elements[elementId] = {
              value: null,
              revision: crypto.randomUUID(),
            };
        }
        if (Object.keys(elements).length > DESIGN_ELEMENT_HISTORY_LIMIT)
          throw new ApiError(
            "bad_request",
            "Design element ID history is full.",
            {
              reason: "design_element_history_full",
              limit: DESIGN_ELEMENT_HISTORY_LIMIT,
            },
          );
        const native = { ...target.native, elements };
        const { htmlBoardSignature, htmlDisabled } = await import(
          "../services/design.js"
        );
        const { isDesignHtmlArtboardsEnabled } = await import(
          "../services/design-enabled.js"
        );
        // Restore must not add or remove HTML Artboards while the flag is off.
        if (
          htmlBoardSignature(current.native) !== htmlBoardSignature(native) &&
          !(await isDesignHtmlArtboardsEnabled(env, who, ctx))
        )
          throw htmlDisabled();
        const htmlIssue = validateDesignHtmlArtboards(native, {
          allowOrphans: true,
        });
        if (htmlIssue)
          throw new ApiError(
            "bad_request",
            "This version's HTML Artboards are incomplete.",
            htmlIssue,
          );
        const held = new Map(files.map((file) => [file.path, file]));
        for (const path of designHtmlBlobs(native.html?.value).keys()) {
          const file = held.get(path);
          const sha = path.slice("design/artboards/".length, -".html".length);
          if (!file || (file.digest !== undefined && file.digest !== sha))
            throw new ApiError(
              "bad_request",
              "This version's HTML Artboards are incomplete.",
              { reason: "design_html_file_missing", path },
            );
        }
        try {
          projectDesignComponents(native);
        } catch (error) {
          if (!(error instanceof DesignComponentError)) throw error;
          throw new ApiError("bad_request", error.message, {
            reason: error.reason,
            target: error.target,
            ...error.counts,
          });
        }
        const retainedRenderBytes = files.reduce(
          (bytes, file) =>
            file.path === DESIGN_SOURCE ||
            file.path.startsWith("design/assets/") ||
            DesignHtmlBlobPathSchema.safeParse(file.path).success
              ? bytes
              : bytes + file.size,
          0,
        );
        const plan = planDesignFiles(
          DESIGN_SOURCE,
          {
            [DESIGN_SOURCE]: JSON.stringify({ ...target, native }, null, 2),
          },
          retainedRenderBytes,
          designHtmlInlineBytes(native.html?.value),
        );
        for (const file of files) {
          if (file.path !== DESIGN_SOURCE)
            plan.files.push({ path: file.path, source: { keep: file } });
        }
        try {
          return await publishNative(
            env,
            user,
            {
              id,
              expectedVersion: head,
              message: `Restored v${v}`,
            },
            agent,
            ctx,
            "version",
            {
              design: {
                plan,
                restoredFrom: v,
                restoreProof: await authorizePage(env, who, id, "restore"),
              },
            },
          );
        } catch (e) {
          if (
            !(e instanceof ApiError) ||
            e.code !== "version_conflict" ||
            attempt === 4
          )
            throw e;
          head = (await authorize(env, caller, id, "restore")).artifact
            .currentVersion;
        }
      }
    }
  }
  const now = Date.now();
  const pinLegacy = src.format !== "design";
  const writtenGuard = versionWrittenGuard(id, user.id, now, {
    ...(opts?.expectedVersion !== undefined
      ? { newVersion: opts.expectedVersion + 1 }
      : {}),
    manifest: src.manifest,
    ...(opts?.whereGuard ? { writeGuard: opts.whereGuard } : {}),
  });
  const beforeParts: string[] = [];
  const beforeArgs: unknown[] = [];
  const afterParts: string[] = [];
  const afterArgs: unknown[] = [];
  // Check the time-bound credential on the CAS update. The version insert
  // follows only a winning update in this batch, even at the expiry boundary.
  if (approval) {
    beforeParts.push(approval[0]);
    beforeArgs.push(...approval[1]);
  }
  if (opts?.expectedVersion !== undefined) {
    beforeParts.push(" and current_version = ?");
    beforeArgs.push(opts.expectedVersion);
    afterParts.push(" and current_version = ?");
    afterArgs.push(opts.expectedVersion + 1);
  }
  if (opts?.expectedTitle !== undefined) {
    beforeParts.push(" and title = ?");
    beforeArgs.push(opts.expectedTitle);
    afterParts.push(" and title = ?");
    afterArgs.push(opts.expectedTitle);
  }
  if (opts?.expectedDescription !== undefined) {
    beforeParts.push(" and description is ?");
    beforeArgs.push(opts.expectedDescription);
    afterParts.push(" and description is ?");
    afterArgs.push(
      opts.description !== undefined
        ? opts.description
        : opts.expectedDescription,
    );
  }
  if (opts?.whereGuard) {
    beforeParts.push(` and (${opts.whereGuard.sql})`);
    beforeArgs.push(...opts.whereGuard.params);
    afterParts.push(` and (${opts.whereGuard.sql})`);
    afterArgs.push(...opts.whereGuard.params);
  }
  const cas =
    beforeParts.length > 0
      ? {
          before: [beforeParts.join(""), beforeArgs] as Guard,
          after: [afterParts.join(""), afterArgs] as Guard,
        }
      : null;
  let res: D1Result<{ current_version: number }>[];
  try {
    res = await env.DB.batch<{ current_version: number }>([
      ...allocateVersion(env.DB, {
        id,
        now,
        agent,
        userId: user.id,
        format: src.format,
        entry: src.entry,
        manifest: src.manifest,
        presenterNotes: src.format === "slides" ? src.presenterNotes : null,
        language: src.language,
        message: `Restored v${v}`,
        pinLegacy,
        ...(opts?.description !== undefined
          ? { extra: [["description", opts.description] as [string, unknown]] }
          : {}),
        ...(cas ? { cas } : {}),
        ...withMemoryShapeGuard(
          sealed,
          src.format,
          src.entry,
          writeGuard ? ` and ${writeGuard.sql}` : undefined,
          writeGuard?.params,
        ),
      }),
      seedSearchStmt(
        env.DB,
        id,
        src.format === "design" ? src.manifest : undefined,
        src.format === "design",
        src.format === "design" ? undefined : writtenGuard,
      ),
      ...(opts?.description !== undefined
        ? [syncTitleStmt(env, id, undefined, writtenGuard)]
        : []),
      ...scopeCapStatements(env.DB, id),
      ...(sealed
        ? clearMemoryAlwaysOnStmts(env.DB, id, now, writtenGuard)
        : []),
      ...(opts?.extraStatements ? opts.extraStatements(writtenGuard) : []),
    ]);
  } catch (e) {
    if (isScopeCap(e)) throw scopeFullRefusal(`restoring v${v}`);
    throw e;
  }
  const version = res[pinLegacy ? 1 : 0]?.results[0]?.current_version;
  if (version === undefined) {
    if (cas) {
      throw versionConflict(opts?.expectedVersion ?? artifact.currentVersion);
    }
    throw sealed ? memoryShapeRefusal() : notFound();
  }
  // #4354: the restore rejected the item's pending always-on proposals.
  if (sealed) await withdrawStaleMemoryCards(env, id, now);
  // #1292: a restore is a new version, so followers hear `changed`.
  await later(
    ctx,
    Promise.all([
      enqueueIndex(
        env,
        id,
        version,
        true,
        versionEvent(user, agent, now, v),
        opts?.viewerAgent,
      ),
      changedNotices(env, id, version, user.id),
    ]),
  );
  return {
    id,
    version,
    ...(src.format === "design" ? { format: src.format } : {}),
    url: appOrigin(env) + viewerPath(id),
  };
}

/** Ordinary legacy requests cannot opt into the native writer. */
export async function publishOrdinary(
  env: Env,
  user: Member,
  input: PublishPlanInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
  mode: PublishMode = "any",
  opts: {
    noCreator?: boolean;
    now?: number;
    sealedFolderId?: string;
    viewerAgent?: ViewerAgent;
    assistantCaller?: RequestCaller;
    /** #5425: a predicate the write holds to, or writes nothing. */
    writeGuard?: { sql: string; params: unknown[] };
  } = {},
): Promise<PublishResult> {
  return await publishNative(env, user, input, agent, ctx, mode, opts);
}

/**
 * #4354: withdraws the Ask cards of the memory always-on proposals a write on
 * `artifactId` rejected at `decidedAt`. Never throws.
 */
async function withdrawStaleMemoryCards(
  env: Env,
  artifactId: string,
  decidedAt: number,
): Promise<void> {
  const { withdrawRejectedMemoryAlwaysOnCards } = await import(
    "../services/memory-always-on.js"
  );
  await withdrawRejectedMemoryAlwaysOnCards(env, artifactId, decidedAt);
}
