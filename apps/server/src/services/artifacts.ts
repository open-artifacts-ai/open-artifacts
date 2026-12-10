import {
  allocateVersion,
  listSortSpec,
  listWhereConditions,
  PIN_CHAT,
  PIN_CHAT_SQL,
  runListBatches,
  slidesFilterConditions,
} from "../page-reads/index.js";

export { allocateVersion } from "../page-reads/index.js";

import { normalizeEmail } from "@oa/auth-core";
import {
  type AccessLevel,
  type AgentRef,
  type ArtifactPatch,
  type ArtifactPatchResult,
  type ArtifactSummary,
  artifactCan,
  commentsSettingOf,
  type DataWriters,
  type DocSave,
  dataWritersWarning,
  type Format,
  isId,
  LIMITS,
  type ListQuery,
  type Member,
  newId,
  type Page,
  type PublishInput,
  type PublishResult,
  R,
  resolveDataWriters,
  type ShareRole,
  type UserRef,
  VERSIONS_PAGE_SIZE,
  type VersionInfo,
  VisibilitySchema,
  viewerPath,
} from "@oa/shared";
import { and, eq, gte, inArray, type SQL, sql } from "drizzle-orm";
import {
  type ArtifactRow,
  accessCtx,
  accessLevel,
  authorize,
  type Caller,
  callerOf,
  canCtx,
  capOfCaller,
  checkListSpace,
  firstThumbnailEligible,
  inheritedCommentAccess,
  levelSql,
  planOfMember,
  publishTarget,
  refuseSealedVisibility,
  roleRankQuery,
  roleRankSql,
  sealedSql,
  sharingCaller,
  suspendedMember,
} from "../auth/authz.js";
import type { FolderAccess } from "../auth/folders.js";
import {
  commenterPathSql,
  distinctGranteeCountSql,
  mergedShareRoleSql,
} from "../auth/grants.js";
import {
  can,
  canConfigureStreams,
  canSelectChatAgent,
  capsReads,
  dataWritersOf,
  isGuestRole,
} from "../auth/policy.js";
import { sealedKindRaw, sealedRaw } from "../auth/sealed.js";
import { requireFreeStorage } from "../billing/caps.js";
import { creatorStmt } from "../billing/creators.js";
import { featuresOf } from "../billing/features.js";
import {
  isViewOnly,
  planError,
  refuseViewOnly,
  requireTeamPlan,
} from "../billing/plan.js";
import { getDb } from "../db/client.js";
import { artifacts, shares, spaces, users } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logError, logInfo, logWarn } from "../log.js";
import {
  fitItemsToBudget,
  summarizeOversizedArtifact,
} from "../mcp/size-budget.js";
import {
  clearMemoryAlwaysOnOnRename,
  clearMemoryAlwaysOnStmts,
  inTrashedFolder,
  isScopeCap,
  scopeCapStatements,
  scopeFullRefusal,
  sharedByName,
  versionWrittenGuard,
  withMemoryShapeGuard,
} from "../page-reads/index.js";
import { runtimeStub, type VersionEvent } from "../runtime/do.js";
import { closeRuntimeSockets } from "../runtime/revoke.js";
import {
  agentFor,
  isPrivateAgent,
  knownProduct,
  linkedAgentName,
  ownersAgent,
  parseVersionIdentity,
  SCRUBBED_VIA,
  shownName,
  type VersionLiveFace,
  versionAgentRef,
} from "./agent-display.js";
import {
  currentAgentFaces,
  NAMES_OWNERS_MAX,
  ownerScopedKey,
} from "./agent-faces.js";
import { type AgentAttr, lateVersion, viaKey } from "./agent-usage.js";
import { noteMemberFirst } from "./analytics.js";
import { invalidateAskSlotsCache } from "./ask-slots-cache.js";
import { libraryWaiting } from "./ask-waiting.js";
import { audit, dropAuditOfPage, userActor } from "./audit.js";
import {
  chatAgentName,
  deliverUnanswered,
  isPageChatEnabled,
  pageChatOn,
  resolveChatBinding,
} from "./chat.js";
import { restoreDocVersion } from "./doc-edit.js";
import {
  apiFormat,
  docPlanInput,
  docsNeedPaid,
  docsUnavailable,
  notConvertible,
  refuseDocSettings,
  storedFormat,
  useEditDoc,
} from "./doc-format.js";
import { docCreationOpen } from "./doc-switch.js";
import { docsAvailable } from "./docs-available.js";
import { checkFolderSpace, openFolder } from "./folder-access.js";
import { notifyChanged } from "./follows.js";
import {
  type ManifestEntry,
  materialize,
  type Plan,
  planEdits,
  planFiles,
} from "./manifest.js";
import { getSettings } from "./members.js";
import { ftsFilter, seedSearchStmt, syncTitleStmt } from "./search.js";
import { isSlidesEnabled } from "./slides.js";
import {
  assignArtifactSlug,
  clearSlugRedirectIfLiveStmt,
  isSlugUniqueConflict,
  isSlugUrlsEnabled,
  MAX_SLUG_ATTEMPTS,
  pickRestoreSlug,
  withSlugMetadata,
} from "./slugs.js";
import { requireSpaces } from "./spaces.js";
import { serverThumbnails, writeThumbnail } from "./thumbs.js";
import { effectiveName, shownEffectiveName, toUserRef } from "./users.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;
const CAPS = { db: false, viewer: false, storage: false };

/** The one file of a memory page (#1218): its only file, its entry. */
export const MEMORY_FILE = "memory.md";

const memoryShapeRefusal = () =>
  new ApiError(
    "memory_folder",
    "A memory page is one memory.md file, markdown only, with no live data, viewer or storage. Write one markdown memory.md file and leave capabilities off.",
  );

/** A write to a sealed page: exactly one memory.md, markdown, entry memory.md. */
function refuseMemoryShape(v: {
  format: string;
  entry: string;
  paths: readonly string[];
}): void {
  if (
    v.format !== "markdown" ||
    v.entry !== MEMORY_FILE ||
    v.paths.length !== 1 ||
    v.paths[0] !== MEMORY_FILE
  )
    throw memoryShapeRefusal();
}

/** A sealed page's capabilities stay off: any of db, viewer, storage turned on is refused. */
function refuseMemoryCaps(caps: Record<string, unknown> | undefined): void {
  if (
    caps &&
    (caps.db === true || caps.viewer === true || caps.storage === true)
  )
    throw memoryShapeRefusal();
}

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

/**
 * Queues search indexing of `version` on the artifact's DO (C3): one cheap
 * RPC, so extraction never runs on the request's CPU. Never throws: a lost
 * enqueue leaves the artifact searchable by title/description until
 * sweepLostIndexJobs re-enqueues it. With `event` (publish, restore) the same
 * RPC pushes the `version` frame to the artifact's R.events sockets (best
 * effort: a lost one is caught up by the client's next hello). Request paths
 * run it in waitUntil (`later`): the RPC takes 0.5-1.2 s on hosted installs.
 */
export async function enqueueIndex(
  env: Env,
  id: string,
  version: number,
  thumb = false,
  event?: VersionEvent,
): Promise<void> {
  // Wall time of the stub call (placement, cold start, round trip): slow
  // hosted installs need it measured.
  const t0 = Date.now();
  let doMs: number | undefined;
  try {
    doMs = (await runtimeStub(env, id).scheduleIndex(id, version, thumb, event))
      .ms;
  } catch (e) {
    logError("index_enqueue_failed", e, { artifactId: id, version });
  } finally {
    console.log(
      JSON.stringify({
        evt: "index_enqueue",
        install: env.INSTALL_ID?.trim() || undefined,
        artifactId: id,
        ms: Date.now() - t0,
        // The object's own share; the rest is placement and the round trip.
        doMs,
      }),
    );
  }
}

/**
 * The R.events `version` attribution, from what the version row stores.
 * Named sockets get `by.name`: the person's public name ("Member" without a
 * real one, never the email), or the agent's name. A private token label
 * (isPrivateAgent) goes only to the publisher's own sockets (`owner`);
 * everyone else gets "<publisher>'s agent".
 */
export function versionEvent(
  user: Member,
  agent: AgentAttr | null,
  at: number,
  restoredFrom?: number,
): VersionEvent {
  // #3527: a bus-linked publish announces its bus identity name (not the raw
  // OAuth client string or PAT label) with no private owner split.
  if (agent?.identity) {
    return {
      at: new Date(at).toISOString(),
      by: { kind: "agent", name: linkedAgentName(agent.identity) },
      ...(restoredFrom === undefined ? {} : { restoredFrom }),
    };
  }
  const hidden =
    agent !== null && isPrivateAgent(agent.via ? viaKey(agent.via) : null);
  return {
    at: new Date(at).toISOString(),
    by: agent
      ? { kind: "agent", name: hidden ? ownersAgent(user) : agent.name }
      : { kind: "user", name: shownName(user) },
    ...(agent && hidden
      ? { owner: { userId: user.id, name: agent.name } }
      : {}),
    ...(restoredFrom === undefined ? {} : { restoredFrom }),
  };
}

/**
 * - `create` (POST R.artifacts): no id, or a reserved id of this user's; any other id → 400.
 * - `version` (POST R.versions): the artifact must exist (editor+), else 404.
 * - `any` (MCP): either, by whether the id names an existing artifact.
 */
export type PublishMode = "create" | "version" | "any";

/** 400 for a create-mode id that is neither reserved for the caller nor theirs to publish to. */
const notReserved = () =>
  new ApiError(
    "bad_request",
    "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
    { path: "id", reason: "not_reserved" },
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
export async function publish(
  env: Env,
  user: Member,
  input: PublishInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
  mode: PublishMode = "any",
  /** `noCreator`: the page is not the person's own work (the seeded Welcome), so no creator row is written. */
  opts: {
    noCreator?: boolean;
    /**
     * #1499: a create into this sealed folder (createSealedPage only; no API
     * input reaches it). The insert re-checks that the folder is live, sealed
     * and in the page's space.
     */
    sealedFolderId?: string;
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
  if (
    (input.format === "slides" || input.presenterNotes !== undefined) &&
    !(await isSlidesEnabled(env, callerOf(user), ctx))
  )
    throw new ApiError("bad_request", "Slides are disabled on this install.");
  // #1499: `folderId`, `folderPath` or `autoFile` on a create (or a stale
  // use_move on an existing id) is the folders surface. Off (the runtime flag)
  // it is the same 404 as a folder that does not exist; non-folder publishes
  // pay no flag lookup.
  if (
    input.folderId !== undefined ||
    input.folderPath !== undefined ||
    input.autoFile !== undefined
  ) {
    const { isFoldersEnabled } = await import("./folders.js");
    if (!(await isFoldersEnabled(env, callerOf(user), ctx)))
      throw new ApiError("not_found", "Not found");
  }
  if (input.folderId !== undefined && input.folderPath !== undefined) {
    throw new ApiError(
      "bad_request",
      "Pass either folderId or folderPath, not both",
      { path: "folderPath", reason: "conflict" },
    );
  }
  // Under a suspension nothing becomes public: create and new version alike.
  refuseSuspendedPublic(user, input.visibility);
  // An unpaid Solo is view-only: no new artifact and no new version.
  refuseViewOnly(planOfMember(user));
  // An edits publish plans from the current version, once it is known; a
  // doc (#1100) once it is known to be a create.
  const asDoc = input.format === "doc";
  if (asDoc && !docsAvailable(env))
    throw docCreationOpen(env) ? docsNeedPaid() : docsUnavailable();
  let plan: Plan | null = input.edits || asDoc ? null : planFiles(input);
  const db = env.DB;
  const now = Date.now();
  // Wall ms per step (D1 checks, R2, the batch, the DO calls): hosted
  // publishes stall at low CPU and the step must be visible. Ids and ms only.
  const at: number[] = [now];
  const mark = () => at.push(Date.now());
  const notFound = () => new ApiError("not_found", "Not found");
  let id: string;
  let create = true;
  let reserved = false;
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
  /** An existing page in a sealed folder: its versions stay one markdown memory.md (#1218). */
  let sealedPage = false;
  /** The new artifact's space (create): the caller's personal space by default. */
  let spaceId = user.id;
  /** #3997: existing artifact's owner, title and slug before this publish (for rename redirects). */
  let prevOwnerId = user.id;
  let prevTitle: string | null = null;
  let prevSlug: string | null = null;
  /** #3828: the existing page's chat follows its comments setting (null chat). */
  let followsComments = false;
  const newComments = commentsSettingOf(input.comments);
  if (input.id === undefined) {
    if (mode === "version") throw notFound();
    id = newId();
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
      // Create mode (with spaceId or folderId) answers an artifact the caller
      // cannot publish to like a missing, unreserved id: no oracle for ids.
      const access = await authorize(env, who, id, "publish").catch((e) => {
        if (
          mode === "create" &&
          e instanceof ApiError &&
          e.code === "not_found"
        )
          throw notReserved();
        throw e;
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
      if (a.slides === 1 && !(await isSlidesEnabled(env, who, ctx)))
        throw new ApiError(
          "bad_request",
          "Slides are disabled on this install.",
        );
      create = false;
      prevOwnerId = a.ownerId;
      prevTitle = a.title;
      prevSlug = a.slug;
      // #1100: a doc changes through edit_doc; other artifacts never become docs.
      if (a.doc === 1) throw useEditDoc();
      if (asDoc) throw notConvertible();
      title ??= a.title;
      seen = a.currentVersion;
      // #3828: a page that follows its comments setting keeps its chat when the
      // owner turns comments off: pin the effective value in the same update.
      if (a.chat === null) followsComments = true;
      const sharing =
        input.visibility !== undefined ||
        input.capabilities !== undefined ||
        input.dataWriters !== undefined ||
        input.allowAnonymousWrites !== undefined ||
        input.comments !== undefined ||
        input.chat !== undefined;
      if (sharing && !can(level, "visibility", canCtx(who, a)))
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
      await refusePublicLinksOff(env, a, input.visibility);
      if (
        input.visibility !== undefined ||
        input.capabilities?.streams !== undefined
      )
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
            }${input.capabilities?.streams !== undefined ? " and owner_id = ?" : ""}`,
            [
              ...(input.visibility !== undefined
                ? [a.visibility, a.spaceId]
                : []),
              ...(input.capabilities?.streams !== undefined ? [user.id] : []),
            ],
          ],
          after: [
            `${input.visibility !== undefined ? " and visibility = ? and space_id is ?" : ""}${
              input.capabilities?.streams !== undefined
                ? " and owner_id = ?"
                : ""
            }`,
            [
              ...(input.visibility !== undefined
                ? [input.visibility, a.spaceId]
                : []),
              ...(input.capabilities?.streams !== undefined ? [user.id] : []),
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
          "select 1 from reserved_artifacts where id = ? and user_id = ?",
        )
        .bind(id, user.id)
        .first();
      if (!r) {
        if (mode === "create") throw notReserved();
        throw notFound();
      }
      reserved = true;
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
  if (!plan && input.edits) {
    // page-read-ok: writer writes a version after authorize(publish); the read is its own version number
    const cur = await db
      .prepare(
        `select v.entry, v.manifest, v.language, case when v.slides = 1 then 'slides' else coalesce(v.format, a.format) end as format
         from versions v join artifacts a on a.id = v.artifact_id
         where v.artifact_id = ? and v.version = ?`,
      )
      .bind(id, seen)
      .first<{
        entry: string;
        manifest: string;
        language: string | null;
        format: Format;
      }>();
    if (!cur) throw notFound();
    plan = await planEdits(env, input.edits, cur);
  }
  // A new doc: its Markdown as one file (an existing id never gets here).
  if (!plan && asDoc) plan = planFiles(docPlanInput(input));
  if (!plan) throw notFound();
  if (sealedPage) {
    refuseMemoryShape({
      format: plan.format,
      entry: plan.entry,
      paths: plan.files.map((f) => f.path),
    });
    refuseMemoryCaps({ ...capabilities, ...input.capabilities });
  }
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
  /** #1499: the folder a create goes in; it fixes the space. */
  let inFolder: string | null = null;
  if (create && input.folderId !== undefined && !opts.sealedFolderId) {
    // 404 without a level on it, 400 folder_space_mismatch, then the add
    // right, sealed and trash (the insert re-checks all of it).
    const { folderTarget } = await import("./folders.js");
    const f = await folderTarget(env, user, input.folderId, input.spaceId);
    inFolder = f.id;
    spaceId = f.spaceId;
  } else if (create && input.folderPath !== undefined && !opts.sealedFolderId) {
    const { resolveFolderPath } = await import("./folders.js");
    const f = await resolveFolderPath(
      env,
      user,
      input.folderPath,
      input.spaceId,
    );
    inFolder = f.id;
    spaceId = f.spaceId;
  } else if (
    // A shared space (or the caller's own personal one, by id): 404 when not
    // theirs to see, 403 space_forbidden when seen but not allowed.
    create &&
    input.spaceId !== undefined &&
    input.spaceId !== user.id
  ) {
    spaceId = input.spaceId;
  }
  // A shared space (by folder or by id): the spaces feature, the team plan,
  // the publish right and the public-links toggle, re-checked.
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
      "./folders.js"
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
  const caps = JSON.stringify({ ...capabilities, ...input.capabilities });
  const visibility =
    input.visibility ??
    (create ? (await getSettings(env)).defaultVisibility : undefined);
  if (create) dataWriters = resolveDataWriters(input, visibility) ?? "viewers";

  // Hosted billing: a free instance at its storage cap (off until set)
  // publishes nothing new; restores and renames never land here.
  await requireFreeStorage(env, 1);
  mark();
  const { manifest, written, uploadIds } = await materialize(
    env,
    id,
    user.id,
    plan,
    { digest: true, presenterNotes: input.presenterNotes },
  );
  mark();
  // The inline content is in R2 now: drop the plan's copies so they don't
  // stay reachable through the D1 batch and enqueue awaits below.
  plan.files.length = 0;

  // Uploads guard: all listed uploads still unconsumed (uncorrelated subquery),
  // plus any optional #3895 atomic writeGuard (live member + live credential).
  // Evaluate `wg` ONCE at the earliest write statement in the batch so a
  // mid-batch 1-second tick of `unixepoch()` can NEVER split a create or
  // version allocation into a half-written row (`current_version` bumped
  // without a matching `versions` row).
  const n = uploadIds.length;
  const ids = JSON.stringify(uploadIds);
  const wg = opts.writeGuard;
  const skipCreateWg = Boolean(
    opts.beforeStatements?.length && opts.pendingFolder && !n,
  );
  const guard = `${
    n
      ? " and (select count(*) from uploads where id in (select value from json_each(?)) and consumed = 0) = ?"
      : ""
  }${wg ? ` and (${wg.sql})` : ""}`;
  const guardArgs = [...(n ? [ids, n] : []), ...(wg ? wg.params : [])];

  const stmts: D1PreparedStatement[] = [...(opts.beforeStatements ?? [])];
  if (create) {
    const folderIn = opts.sealedFolderId ?? inFolder;
    // A public create into a shared space re-checks the space's public-links
    // toggle in the insert itself, so a racing toggle-off writes nothing.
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
             current_version, capabilities, data_writers, allow_anonymous_writes, comments, comment_access, chat, doc, created_at, updated_at, folder_id)
           select ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where 1${links}${
             role.sql ? ` and ${role.sql} >= 2` : ""
           }${
             folderIn
               ? ` and exists (select 1 from folders f where f.id = ? and f.space_id = ? and f.deleted_at is null and ${opts.sealedFolderId ? sealedKindRaw("f") : "f.kind = 'normal'"})`
               : ""
           }${skipCreateWg ? "" : guard}`,
        )
        .bind(
          id,
          user.id,
          // Every artifact lives in a space (P3 T1): the caller's personal
          // space, or the shared one publishTarget allowed (T10).
          spaceId,
          input.title,
          input.description ?? null,
          storedFormat(plan.format),
          visibility,
          caps,
          dataWriters,
          // Kept in step for one release (#681): a rollback reads it.
          dataWriters === "viewers" ? 1 : 0,
          newComments.comments === false ? 0 : 1,
          // #2080: new artifacts default to signed-in people.
          newComments.commenters ?? "signed-in",
          // #3828: null follows the comments setting; true/false is the page's own.
          input.chat === undefined ? null : input.chat ? 1 : 0,
          asDoc ? 1 : 0,
          now,
          now,
          folderIn,
          ...(links ? [spaceId] : []),
          ...role.params,
          ...(folderIn ? [folderIn, spaceId] : []),
          ...(skipCreateWg ? [] : guardArgs),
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
      [
        "chat",
        input.chat !== undefined
          ? input.chat
            ? 1
            : 0
          : newComments.comments === false
            ? followsComments
              ? PIN_CHAT
              : undefined
            : undefined,
      ],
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
  const pinLegacy = !create;
  const bump = stmts.length + (pinLegacy ? 1 : 0);
  const manifestJson = JSON.stringify(manifest);
  const expectedNewVersion = create
    ? 1
    : expected !== undefined
      ? expected + 1
      : undefined;
  // For creates, `INSERT INTO artifacts` already evaluated `guard` (uploads +
  // writeGuard) in this same D1 transaction, so gate the v0 -> v1 bump on
  // `current_version = 0 and updated_at = now` rather than re-evaluating
  // `unixepoch()`. Inside `allocateVersion`, the `versions` insert uses
  // `changes() = 1`, so bump + version insert share ONE single atomic guard.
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
        create ? "" : guard,
        create ? [] : guardArgs,
      ),
      cas: create
        ? {
            before: [" and current_version = 0 and updated_at = ?", [now]],
            after: [" and current_version = 1", []],
          }
        : cas,
      pinLegacy,
      versionAudit: visAudit ?? undefined,
    }),
  );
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
    seedSearchStmt(db, id, writtenGuard),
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
  const creator = opts.noCreator ? null : creatorStmt(env, user.id, id, now);
  if (creator) stmts.push(creator);
  if (!create && (input.title !== undefined || input.description !== undefined))
    stmts.push(syncTitleStmt(env, id, writtenGuard));
  // Last: mark uploads consumed only if this batch actually wrote the version.
  if (n)
    stmts.push(
      db
        .prepare(
          `update uploads set consumed = 1
           where id in (select value from json_each(?)) and consumed = 0
             and (${writtenGuard.sql})`,
        )
        .bind(ids, ...writtenGuard.params),
    );

  const cleanup = () =>
    written.length ? later(ctx, env.FILES.delete(written)) : undefined;
  let res: D1Result<{ current_version: number }>[];
  let version: number | undefined;
  try {
    // #3895: in KV / dual OAuth modes, re-verify the live KV grant & access
    // token immediately before committing the D1 batch (after R2 materialize).
    if (wg?.beforeCommit) await wg.beforeCommit();
    res = await db.batch<{ current_version: number }>(stmts);
    version = res[bump]?.results[0]?.current_version;
  } catch (e) {
    await cleanup();
    const msg = String((e as Error)?.message);
    // #1218: a version that would push a sealed memory scope past its cap.
    if (isScopeCap(e)) throw scopeFullRefusal("this version");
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
    throw e;
  }
  mark();
  // #3895: for the guarded memory write path, verify AFTER commit (so R2
  // cleanup never deletes committed files) that the exact version-bump
  // (`bump`, via RETURNING row count) and version-insert (`bump + 1`, via
  // `meta.changes`) statements both succeeded atomically.
  if (
    wg &&
    version !== undefined &&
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
    if (wg) {
      const okGuard = await db
        .prepare(`select 1 as ok where (${wg.sql})`)
        .bind(...wg.params)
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
    // The row's own memory guard stopped it: a capability turned on meanwhile.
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
  if (opts.beforeStatements?.length && opts.onBeforeResults) {
    opts.onBeforeResults(res.slice(0, opts.beforeStatements.length));
  }
  if (create) {
    if (await isSlugUrlsEnabled(env, user, ctx)) {
      await assignArtifactSlug(env, user.id, id, input.title ?? "Untitled");
    }
  } else if (
    input.title !== undefined &&
    input.title !== prevTitle &&
    (prevSlug || (await isSlugUrlsEnabled(env, user, ctx)))
  ) {
    await assignArtifactSlug(env, prevOwnerId, id, input.title, {
      recordRedirectFrom: prevSlug,
    });
  }
  agent?.[lateVersion]?.settle({ artifactId: id, version });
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
      enqueueIndex(env, id, version, true, versionEvent(user, agent, now)),
      create ? null : changedNotices(env, id, version, user.id),
    ]),
  );
  mark();
  // #2479: the first page each member publishes (not the seeded Welcome or the
  // provisioner's self-test, which share its title); a no-op unless analytics is on.
  if (create) await noteMemberFirst(env, user.id, "first_page_published", ctx);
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
    ...(title === undefined ? {} : { title }),
    ...(warning ? { warning } : {}),
  };
}

/**
 * One line per successful publish: wall ms of the D1 checks, the R2 writes,
 * the D1 batch, the socket close and the index enqueue (marks taken in
 * publish). Install and artifact ids and numbers only.
 */
export function logPublishTiming(
  env: Pick<Env, "INSTALL_ID">,
  artifactId: string,
  create: boolean,
  at: readonly number[],
): void {
  const [
    start = 0,
    checks = start,
    r2 = checks,
    batch = r2,
    close = batch,
    enq = close,
  ] = at;
  console.log(
    JSON.stringify({
      evt: "publish_timing",
      install: env.INSTALL_ID?.trim() || undefined,
      artifactId,
      create,
      checks_ms: checks - start,
      r2_ms: r2 - checks,
      batch_ms: batch - r2,
      close_ms: close - batch,
      enqueue_ms: enq - close,
      total_ms: enq - start,
    }),
  );
}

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
/** An SQL fragment appended to a WHERE, and its arguments. */
type Guard = [string, unknown[]];
const bad = (message: string, path?: string) =>
  new ApiError(
    "bad_request",
    message,
    path ? { path, reason: "invalid" } : undefined,
  );
const DAY = 86400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const asUser = (user: Member): Caller => callerOf(user);

// ---------------------------------------------------------------- summaries

export function toSummary(
  env: Env,
  a: ArtifactRow,
  owner: UserRef,
  access: AccessLevel,
  pageChat = pageChatOn(env),
): ArtifactSummary {
  return {
    id: a.id,
    title: a.title,
    description: a.description,
    format: apiFormat(a.format, a.doc, a.slides),
    visibility: a.visibility as ArtifactSummary["visibility"],
    owner,
    currentVersion: a.currentVersion,
    createdAt: iso(a.createdAt),
    updatedAt: iso(a.updatedAt),
    ...(a.archived && { archived: true }),
    deletedAt: a.deletedAt == null ? null : iso(a.deletedAt),
    lastAgent:
      a.lastAgentName == null
        ? null
        : { name: a.lastAgentName, version: a.lastAgentVersion },
    thumbnailUrl: a.hasThumbnail
      ? appOrigin(env) +
        R.thumbnail(a.id) +
        (a.thumbnailVersion ? `?v=${a.thumbnailVersion}` : "")
      : null,
    thumbnailVersion: a.hasThumbnail ? (a.thumbnailVersion ?? null) : null,
    access,
    capabilities: { ...CAPS, ...(JSON.parse(a.capabilities) as object) },
    dataWriters: dataWritersOf(a),
    // Deprecated (#681): derived for one release.
    allowAnonymousWrites: dataWritersOf(a) === "viewers",
    comments: a.comments === 1,
    commenters: a.commentAccess === "signed-in" ? "signed-in" : "everyone",
    // #3624: the page's own chat setting, else its comments setting.
    // #3910: always false while the install has page chat off; the stored
    // column is untouched. `pageChat` is the install-level flag, resolved by
    // the async caller through the Quonfig evaluator (with the FEATURES
    // fallback as its default here).
    chat: pageChat && (a.chat === null ? a.comments === 1 : a.chat === 1),
  };
}

export { dataWritersOf };

type NameCols = {
  email: string;
  name: string | null;
  displayName: string | null;
};

/** A version's publisher (createdBy) for agentFor: id, email, rendered name. */
const publisherOf = (id: string, u: NameCols) => ({
  id,
  email: u.email,
  name: effectiveName({
    email: u.email,
    name: u.name ?? "",
    displayName: u.displayName,
  }),
});

/**
 * The current version's publisher for `lastAgent`, as one JSON array
 * [agent_via, created_by, email, name, display_name, agent_name,
 * agent_version, agent_identity, created_at], or null with no row. The artifacts
 * row keeps no via or identity, so this reads the version row the same batch
 * wrote (allocateVersion): a correlated PK lookup per output row, inside the
 * list, search and trash SELECTs (no extra D1 call). The name comes from this
 * row too: a via applied to another row's name would leak that row's label to a
 * concurrent reader.
 * Qualified by hand: drizzle drops the table name in a one-table select,
 * and a bare "id" would bind to lu.id.
 */
// page-read-ok: fragment a correlated subquery embedded in list, trash and search statements that carry the guard
export const lastPublisherSql = sql<string | null>`(select json_array(
    lv.agent_via, lv.created_by, lu.email, lu.name, lu.display_name,
    lv.agent_name, lv.agent_version, lv.agent_identity, lv.created_at)
  from versions lv join users lu on lu.id = lv.created_by
  where lv.artifact_id = "artifacts"."id"
    and lv.version = "artifacts"."current_version")`;

/**
 * #2610: a signed-out visitor, a guest-role member or a guest or restricted
 * cap sees the person who published, never the agent: no name, no face. The
 * server decides it here, whatever the client does.
 */
export const hidesAgents = (caller: Caller): boolean =>
  caller.kind !== "user" ||
  isGuestRole(caller.user.role) ||
  capsReads(capOfCaller(caller));

type LastPublisherTuple = [
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  (string | null)?,
  (number | null)?,
];

/**
 * #3527: batch-loads live bus agent names and role intervals for linked
 * `lastPublisherSql` values in a page, one bounded cached hub read per distinct
 * publisher. Zero RPCs for outsiders or when no row is bus-linked. When `skip`
 * is passed, `(owner, identityId)` keys already looked up in earlier batches of
 * the same request are omitted and newly queried keys are added to it.
 */
export async function lastAgentFaces(
  env: Env,
  caller: Caller,
  pubs: readonly (string | null | undefined)[],
  skip?: Set<string>,
): Promise<Map<string, VersionLiveFace>> {
  if (hidesAgents(caller)) return new Map();
  const byOwner = new Map<string, Set<string>>();
  for (const pub of pubs) {
    const linked = linkedKeyOf(pub);
    if (!linked) continue;
    if (skip?.has(linked.key)) continue;
    const set = byOwner.get(linked.owner) ?? new Set<string>();
    set.add(linked.identityId);
    byOwner.set(linked.owner, set);
  }
  if (skip) {
    for (const [owner, ids] of byOwner) {
      for (const id of ids) skip.add(ownerScopedKey(owner, id));
    }
  }
  return currentAgentFaces(env, byOwner);
}

/** The owner-scoped live-face key of a bus-linked `lastPublisherSql` value, else null. */
function linkedKeyOf(
  pub: string | null | undefined,
): { owner: string; identityId: string; key: string } | null {
  if (!pub) return null;
  const [via, by, , , , agentName, , agentIdentity] = JSON.parse(
    pub,
  ) as LastPublisherTuple;
  if (agentName == null || via === SCRUBBED_VIA || !by) return null;
  const identity = parseVersionIdentity(agentIdentity);
  if (!identity) return null;
  return {
    owner: by,
    identityId: identity.identityId,
    key: ownerScopedKey(by, identity.identityId),
  };
}

/**
 * `lastAgent` as `caller` sees it (`versionAgentRef`), from `lastPublisherSql`'s
 * value plus optional live `faces` from `lastAgentFaces`. A missing version row
 * hides the name; an outsider gets none (#2610); a bus-linked version shows its
 * session/role name (#3527).
 */
export function shownLastAgent(
  pub: string | null | undefined,
  caller: Caller,
  faces?: ReadonlyMap<string, VersionLiveFace>,
): AgentRef | null {
  if (!pub || hidesAgents(caller)) return null;
  const [
    via,
    by,
    email,
    name,
    displayName,
    agentName,
    agentVersion,
    agentIdentity,
    createdAt,
  ] = JSON.parse(pub) as LastPublisherTuple;
  if (agentName == null) return null;
  const identity =
    via === SCRUBBED_VIA ? null : parseVersionIdentity(agentIdentity);
  const face =
    identity && by && faces
      ? faces.get(ownerScopedKey(by, identity.identityId))
      : undefined;
  return versionAgentRef(
    {
      agentName,
      agentVersion: agentVersion ?? null,
      agentVia: via ?? null,
      agentIdentity: agentIdentity ?? null,
      createdAt: typeof createdAt === "number" ? createdAt : null,
    },
    publisherOf(by ?? "", {
      email: email ?? "",
      name: name ?? null,
      displayName: displayName ?? null,
    }),
    caller.kind === "user" ? caller.user.id : null,
    false,
    { face, markUnlinked: false },
  );
}

/**
 * SQL candidate pre-filter for `?agent=<name>` (#3527): narrows the scan to
 * non-scrubbed current versions that can match `agent` once `list()` resolves
 * live bus session names, role holding intervals, and #1894 normalization
 * through `shownLastAgent`.
 * - Bus-linked rows pass through as candidates because their displayed name can
 *   differ from the stored `$.name` (session rename, role attribution, #1894).
 * - Unlinked rows preserve the existing contract: the caller's own publishes or
 *   OAuth grants (`g:`), plus case-insensitive grant matches for canonical known
 *   products. Private token labels of other users and scrubbed rows (`r:`) never
 *   pass.
 */
const agentCandidateSql = (caller: Caller, agent: string) => {
  const uid = caller.kind === "user" ? caller.user.id : null;
  const isProduct = knownProduct(agent) === agent;
  const unlinkedMatch = isProduct
    ? sql`((v.created_by = ${uid} and v.agent_name = ${agent})
        or (v.agent_via like 'g:%' and trim(v.agent_name) = ${agent} collate nocase))`
    : sql`(v.agent_name = ${agent} and (v.agent_via like 'g:%' or v.created_by = ${uid}))`;
  // page-read-ok: fragment an agent-filter subquery embedded in the guarded list statement
  return sql`exists (select 1 from versions v where v.artifact_id = "artifacts"."id"
    and v.version = "artifacts"."current_version"
    and v.agent_name is not null
    and (v.agent_via is null or v.agent_via <> ${SCRUBBED_VIA})
    and (
      (v.agent_identity is not null
        and json_valid(v.agent_identity)
        and json_extract(v.agent_identity, '$.identityId') is not null
        and json_extract(v.agent_identity, '$.kind') is not null)
      or ${unlinkedMatch}
    ))`;
};

/**
 * #3527: exact match check for `?agent=<agent>` after `shownLastAgent` runs.
 * Bus-linked rows match strictly on their resolved unmasked `lastAgent.name`
 * (live renamed session, role held at publish time, or #1894-normalized name).
 * Unlinked rows match on their resolved unmasked `lastAgent.name`, plus
 * non-scrubbed OAuth grants (`g:`) whose stored client name equals `agent`.
 * Private PAT labels of other users and scrubbed rows (`r:`) never match.
 */
export function matchesAgentFilter(
  pub: string | null | undefined,
  lastAgent: AgentRef | null,
  agent: string,
): boolean {
  if (!pub || !lastAgent) return false;
  if (!lastAgent.masked && lastAgent.name === agent) return true;
  if (lastAgent.linked) return false;
  const [via, , , , , agentName, , agentIdentity] = JSON.parse(
    pub,
  ) as LastPublisherTuple;
  if (via === SCRUBBED_VIA || parseVersionIdentity(agentIdentity)) return false;
  return Boolean(via?.startsWith("g:") && agentName === agent);
}

/**
 * The `agentVia` filter (#589): artifacts with any version from this
 * connection (`g:<grantId>` or `t:<tokenId>`), only while that grant or token
 * is the caller's (agent_grants or tokens, by primary key). Anyone else's via
 * matches nothing: an empty page, never 403 or 404, so ids can't be probed.
 * The versions EXISTS is keyed by artifact_id (the versions primary key).
 */
export const agentViaSql = (caller: Caller, via: string) => {
  const uid = caller.kind === "user" ? caller.user.id : null;
  const id = via.slice(2);
  const owns = via.startsWith("g:")
    ? sql`exists (select 1 from agent_grants ag where ag.grant_id = ${id} and ag.user_id = ${uid})`
    : sql`exists (select 1 from tokens tk where tk.id = ${id} and tk.user_id = ${uid})`;
  // page-read-ok: fragment an agent-filter subquery embedded in the guarded list statement
  return sql`(${owns} and exists (select 1 from versions vv
    where vv.artifact_id = "artifacts"."id" and vv.agent_via = ${via}))`;
};

/** Anonymous callers never see member emails (not even as a name fallback). */
export function redact(
  u: { id: string; email: string; name: string; displayName: string | null },
  caller: Caller,
): UserRef {
  return toUserRef(u, caller.kind === "user");
}

async function ownerRef(env: Env, ownerId: string, caller: Caller) {
  const u = await env.DB.prepare(
    "select id, email, name, display_name as displayName from users where id = ?",
  )
    .bind(ownerId)
    .first<{
      id: string;
      email: string;
      name: string;
      displayName: string | null;
    }>();
  if (!u) throw notFound();
  return redact(u, caller);
}

/** #3461: dynamic provenance description, only shown to readers of the original. */
export const copiedFromDescription = (
  env: Env,
  title: string,
  origId: string,
): string => `Copied from "${title}" (${appOrigin(env)}${viewerPath(origId)})`;

/**
 * #3461: derive `description` dynamically from `copied_from_id` only when
 * `caller` can still read the original (live and permitted). Nothing is ever
 * stored in `description` or indexed into FTS, so the original's title and
 * link cannot leak to people who cannot see it.
 */
export async function resolveCopiedDescriptions(
  env: Env,
  caller: Caller,
  pairs: readonly {
    row: Pick<ArtifactRow, "copiedFromId" | "description">;
    out: Pick<ArtifactSummary, "description">;
  }[],
): Promise<void> {
  const need = pairs.filter(
    (p) => p.row.description == null && p.row.copiedFromId != null,
  );
  if (need.length === 0) return;
  const ids = [...new Set(need.map((p) => p.row.copiedFromId as string))];
  const resolved = await Promise.all(
    ids.map(async (srcId) => {
      const a = await accessLevel(env, caller, srcId);
      return [srcId, a ? a.artifact.title : null] as const;
    }),
  );
  const titles = new Map<string, string>();
  for (const [srcId, title] of resolved)
    if (title !== null) titles.set(srcId, title);
  for (const p of need) {
    const srcId = p.row.copiedFromId as string;
    const title = titles.get(srcId);
    if (title !== undefined)
      p.out.description = copiedFromDescription(env, title, srcId);
  }
}

/**
 * #3292 S4: the distinct grantees of the page's share rows and of every live
 * folder above it (auth/grants.ts): covering PK lookups, no scan.
 */
export const shareCountSql = distinctGranteeCountSql();

/** Viewer+; otherwise 404. Deleted artifacts are 404 (see list includeDeleted). */
export async function getSummary(
  env: Env,
  caller: Caller,
  id: string,
): Promise<ArtifactSummary> {
  const r = await accessLevel(env, caller, id);
  if (!r) throw notFound();
  const [owner, pub] = await Promise.all([
    ownerRef(env, r.artifact.ownerId, caller),
    // Only with a last agent: one PK read beside the owner's.
    r.artifact.lastAgentName == null
      ? null
      : getDb(env)
          .select({ p: lastPublisherSql })
          .from(artifacts)
          .where(eq(artifacts.id, id))
          .then((rows) => rows[0]?.p ?? null),
  ]);
  // #3947: page chat is a runtime flag; resolve it once for the summary's
  // `chat` and `can.chat` so they agree with the chat endpoints and /me.
  const pageChat = await isPageChatEnabled(env, caller);
  const out = toSummary(env, r.artifact, owner, r.level, pageChat);
  const faces = await lastAgentFaces(env, caller, [pub]);
  out.lastAgent = shownLastAgent(pub, caller, faces);
  await resolveCopiedDescriptions(env, caller, [{ row: r.artifact, out }]);
  let decorated: ArtifactSummary;
  if (!decorates(env, caller)) {
    decorated = decorate(
      env,
      caller,
      out,
      r.level,
      null,
      null,
      r.shareRole,
      r.spaceRank,
      r.commenterPath,
      r.sealed,
      pageChat,
    );
  } else {
    // One PK read for the space (lists and search read it from their join).
    const [sp] = await getDb(env)
      .select(spaceCols(caller, sql`${spaces.id}`))
      .from(spaces)
      .where(eq(spaces.id, r.artifact.spaceId ?? ""))
      .limit(1);
    decorated = withSpace(
      env,
      caller,
      out,
      r.level,
      r.artifact.spaceId,
      sp,
      r.shareRole,
      r.commenterPath,
      r.sealed,
      pageChat,
    );
  }
  if (decorated.can?.share) {
    const [row] = await getDb(env)
      .select({ n: shareCountSql })
      .from(artifacts)
      .where(eq(artifacts.id, id))
      .limit(1);
    decorated.shareCount = row?.n ?? 0;
  }
  const by = await sharedByName(env, caller, id, r.shareRole);
  if (by) decorated.sharedBy = by;
  const { attachArtifactFolderRefs } = await import("./folder-read.js");
  const withFolder = await attachArtifactFolderRefs(
    env,
    caller,
    r.artifact,
    r.sealed,
    decorated,
  );
  return withSlugMetadata(env, caller, withFolder, r.artifact.slug);
}

/** The artifact's space row as withSpace reads it (null: no row). */
export type SpaceCols = {
  kind: string | null;
  name: string | null;
  publicLinks: number | null;
  /** The caller's role rank in a shared space (roleRankSql); 0 = none. */
  rank: number | null;
};

/**
 * The joined space's columns for a list, search or get SELECT (no extra
 * statement). Its rank also supplies comment access independently of a share.
 */
export const spaceCols = (
  c: Caller,
  spaceId: SQL = sql`${artifacts.spaceId}`,
) => ({
  kind: spaces.kind,
  name: spaces.name,
  publicLinks: spaces.publicLinks,
  rank: sql<number>`case when ${spaces.kind} = 'shared' then ${roleRankSql(c, spaceId)} else 0 end`,
});

/**
 * Whether the caller may post: comments on, not capped (a guest holding a
 * commenter share is the exception, #2590), and signed in where only
 * signed-in people may (#2080).
 */
function canComment(
  caller: Caller,
  level: AccessLevel,
  out: Pick<ArtifactSummary, "visibility" | "comments" | "commenters">,
  shareRole: ShareRole | null,
  spaceRank: number,
  commenterPath = shareRole === "commenter",
): boolean {
  if (
    !mayWriteComments(
      caller,
      level,
      out.visibility,
      shareRole,
      spaceRank,
      commenterPath,
    ) ||
    out.comments === false
  )
    return false;
  return !(out.commenters === "signed-in" && caller.kind === "anonymous");
}

/** #4201: the route policy's own check for comments.read (comments, asks, and chat share it). */
function mayReadComments(
  caller: Caller,
  level: AccessLevel,
  visibility: ArtifactSummary["visibility"],
  shareRole: ShareRole | null,
  spaceRank: number,
  commenterPath = shareRole === "commenter",
): boolean {
  return can(level, "comments.read", {
    personal: false,
    cap: capOfCaller(caller),
    shareRole,
    commenterPath,
    inheritedCommentAccess: inheritedCommentAccess(
      caller,
      visibility,
      spaceRank,
    ),
  });
}

/** The route policy's own check for comments.write (chat and comments share it). */
function mayWriteComments(
  caller: Caller,
  level: AccessLevel,
  visibility: ArtifactSummary["visibility"],
  shareRole: ShareRole | null,
  spaceRank: number,
  commenterPath = shareRole === "commenter",
): boolean {
  return can(level, "comments.write", {
    personal: false,
    cap: capOfCaller(caller),
    shareRole,
    commenterPath,
    inheritedCommentAccess: inheritedCommentAccess(
      caller,
      visibility,
      spaceRank,
    ),
  });
}

/**
 * #3825: whether the caller may write in the page's chat. The same
 * comments.write check the chat route enforces (a 404 otherwise), without the
 * page's comments switch (chat has its own, #3828), and never for a signed-out
 * visitor or a guest: guests read the chat but never write in it.
 */
function canChat(
  env: Env,
  caller: Caller,
  level: AccessLevel,
  out: Pick<ArtifactSummary, "visibility">,
  shareRole: ShareRole | null,
  spaceRank: number,
  commenterPath = shareRole === "commenter",
  pageChat = pageChatOn(env),
): boolean {
  if (!pageChat) return false;
  if (caller.kind !== "user" || isGuestRole(caller.user.role)) return false;
  return mayWriteComments(
    caller,
    level,
    out.visibility,
    shareRole,
    spaceRank,
    commenterPath,
  );
}

/**
 * `comments`, `commenters` and `chat` after `can`, the schema's key order
 * (responses are byte-equal to their schema's parse). #3624: chat rides here so
 * every response puts it in the same place, whatever decorates the summary.
 */
function commentsLast<T extends ArtifactSummary>(out: T): T {
  const c = out.comments;
  const chat = out.chat;
  if (c === undefined && chat === undefined) return out;
  const k = out.commenters;
  delete out.comments;
  delete out.commenters;
  delete out.chat;
  if (c !== undefined) out.comments = c;
  if (k !== undefined) out.commenters = k;
  if (chat !== undefined) out.chat = chat;
  return out;
}

/**
 * Hosted M1: `space` (and `can` with it) go on artifact responses for
 * signed-in callers while spaces are on (getSummary, list, search; never
 * anonymous). Without spaces, `decorate` still sets `can` (withCan).
 */
export const decorates = (env: Env, caller: Caller): boolean =>
  caller.kind === "user" && featuresOf(env).includes("spaces");

/**
 * Sets `out.space` (SpaceRef) and `out.can` (artifactCan of the caller's
 * level, personal or not, with their cap) from the space row already read.
 * A personal space is named for its owner as the caller may see them (the
 * summary's owner ref), never by the stored name, and only to its owner:
 * anyone else (a share or folder-row reader, a team or public reader) gets no
 * `space`. A missing row reads as personal, as decide() does. A shared space is shown only to callers with
 * a role there (space_members, Every-space, allMembersRole when uncapped:
 * checkListSpace's rule); anyone else (a share recipient, say) gets no
 * `space`, so its name and id never leak. Call only when `decorates`.
 */
export function withSpace<T extends ArtifactSummary>(
  env: Env,
  caller: Caller,
  out: T,
  level: AccessLevel,
  spaceId: string | null,
  sp: SpaceCols | null | undefined,
  shareRole: ShareRole | null = null,
  commenterPath = shareRole === "commenter",
  sealed = false,
  pageChat = pageChatOn(env),
): T {
  const shared = sp?.kind === "shared";
  // A reference goes only to someone entitled to the space: a personal space
  // to its owner, a shared one to someone with a role there (#1499, rule 11).
  // A folder-only or visibility-only reader gets no id, kind or name.
  const entitled = shared
    ? (sp?.rank ?? 0) > 0
    : caller.kind === "user" && !!spaceId && spaceId === caller.user.id;
  if (sp?.kind && entitled)
    out.space = {
      id: spaceId ?? "",
      kind: shared ? "shared" : "personal",
      name: shared ? (sp.name ?? "") : (out.owner.name ?? "Personal"),
      publicLinks: shared ? sp.publicLinks === 1 : true,
    };
  out.can = artifactCan(level, {
    personal: !shared,
    cap: capOfCaller(caller),
    dataWriters: out.dataWriters,
    commenterPath,
    sealed,
  });
  out.can.readComments = mayReadComments(
    caller,
    level,
    out.visibility,
    shareRole,
    sp?.rank ?? 0,
    commenterPath,
  );
  if (!out.can.readComments) delete out.asksForYou;
  out.can.comment = canComment(
    caller,
    level,
    out,
    shareRole,
    sp?.rank ?? 0,
    commenterPath,
  );
  out.can.chat = canChat(
    env,
    caller,
    level,
    out,
    shareRole,
    sp?.rank ?? 0,
    commenterPath,
    pageChat,
  );
  if (shareRole) out.shareRole = shareRole;
  return commentsLast(sharingFree(caller, out, !shared, sp?.rank ?? 0, sealed));
}

/**
 * Sharing is free on every plan: a member capped only by the billing plan
 * keeps `share` and `setVisibility` on their own personal artifacts and on
 * those in a shared space they manage (the cap lowers their level to
 * viewer, which would turn both off). Every other action stays off.
 */
function sharingFree<T extends ArtifactSummary>(
  caller: Caller,
  out: T,
  personal: boolean,
  /** The caller's role rank in the artifact's shared space (3 = manager). */
  spaceRank = 0,
  /** A sealed page is never shared: the plan cap's free sharing does not reach it. */
  sealed = false,
): T {
  if (
    out.can &&
    !sealed &&
    caller.kind === "user" &&
    capOfCaller(caller) === "plan" &&
    !suspendedMember(caller.user) &&
    // The personal owner, or a manager of the shared space: the same two
    // that the server lets share (can(level, "share")).
    (personal ? out.owner?.id === caller.user.id : spaceRank === 3)
  )
    out.can = { ...out.can, share: true, setVisibility: true };
  return out;
}

/**
 * `can` for a signed-in caller on an install without spaces (parity 1:
 * artifacts always carry the server's `can`): every artifact is personal
 * there, and move and transfer (spaces routes, 404 without them) are false.
 * No `space`.
 */
export function withCan<T extends ArtifactSummary>(
  env: Env,
  caller: Caller,
  out: T,
  level: AccessLevel,
  shareRole: ShareRole | null = null,
  spaceRank = 0,
  commenterPath = shareRole === "commenter",
  sealed = false,
  pageChat = pageChatOn(env),
): T {
  out.can = {
    ...artifactCan(level, {
      personal: true,
      cap: capOfCaller(caller),
      dataWriters: out.dataWriters,
      commenterPath,
      sealed,
    }),
    move: false,
    transfer: false,
    readComments: mayReadComments(
      caller,
      level,
      out.visibility,
      shareRole,
      spaceRank,
      commenterPath,
    ),
    comment: canComment(
      caller,
      level,
      out,
      shareRole,
      spaceRank,
      commenterPath,
    ),
    chat: canChat(
      env,
      caller,
      level,
      out,
      shareRole,
      spaceRank,
      commenterPath,
      pageChat,
    ),
  };
  if (!out.can.readComments) delete out.asksForYou;
  if (shareRole) out.shareRole = shareRole;
  return commentsLast(sharingFree(caller, out, true, 0, sealed));
}

/**
 * A signed-in caller's decoration: `space` and `can` with spaces on
 * (withSpace), `can` alone without (withCan). Anonymous callers get neither.
 */
export function decorate<T extends ArtifactSummary>(
  env: Env,
  caller: Caller,
  out: T,
  level: AccessLevel,
  spaceId: string | null,
  sp: SpaceCols | null | undefined,
  shareRole: ShareRole | null = null,
  spaceRank = sp?.rank ?? 0,
  commenterPath = shareRole === "commenter",
  sealed = false,
  pageChat = pageChatOn(env),
): T {
  if (caller.kind !== "user") {
    // #2080: a signed-out viewer of a signed-in-only artifact learns it
    // cannot comment (the viewer gates on can.comment); otherwise no `can`.
    if (out.comments !== false && out.commenters === "signed-in")
      return withCan(
        env,
        caller,
        out,
        level,
        undefined,
        0,
        undefined,
        false,
        pageChat,
      );
    return out;
  }
  return decorates(env, caller)
    ? withSpace(
        env,
        caller,
        out,
        level,
        spaceId,
        sp,
        shareRole,
        commenterPath,
        sealed,
        pageChat,
      )
    : withCan(
        env,
        caller,
        out,
        level,
        shareRole,
        spaceRank,
        commenterPath,
        sealed,
        pageChat,
      );
}

// --------------------------------------------------------------------- list

type Cursor = { u: number; i: string };
const B64URL = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Strict: anything but b64url JSON `{u: int, i: id}` → 400. */
export function decodeCursor(s: string): Cursor {
  const invalid = () => bad("Invalid cursor", "cursor");
  if (!B64URL.test(s) || s.length > 200) throw invalid();
  let v: unknown;
  try {
    v = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    throw invalid();
  }
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).length !== 2 ||
    !Number.isSafeInteger((v as Cursor).u) ||
    typeof (v as Cursor).i !== "string" ||
    !isId((v as Cursor).i)
  )
    throw invalid();
  return { u: (v as Cursor).u, i: (v as Cursor).i };
}

const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

type ArtifactFilters = Pick<
  ListQuery,
  | "format"
  | "owner"
  | "owners"
  | "agent"
  | "agentVia"
  | "updatedSince"
  | "updatedBefore"
  | "madeByAgent"
>;

export function artifactFilterConditions(
  caller: Caller,
  q: ArtifactFilters,
  slidesEnabled = true,
) {
  const conds: SQL[] = [];
  conds.push(...slidesFilterConditions(q.format, slidesEnabled));
  // #2610: an outsider sees no agent names, so the filter is no yes/no oracle on one: nothing matches, real name or not.
  if (q.agent !== undefined)
    conds.push(
      ...(hidesAgents(caller)
        ? [sql`0`]
        : [agentCandidateSql(caller, q.agent)]),
    );
  if (q.agentVia !== undefined) conds.push(agentViaSql(caller, q.agentVia));
  if (q.owners) conds.push(inArray(artifacts.ownerId, q.owners.split(",")));
  // owner "me" (any case) is the caller; anything else is an email.
  if (q.owner !== undefined && q.owner.trim().toLowerCase() === "me") {
    if (caller.kind !== "user") throw bad("Invalid owner email", "owner");
    conds.push(eq(artifacts.ownerId, caller.user.id));
  } else if (q.owner !== undefined) {
    const e = normalizeEmail(q.owner);
    if (!e) throw bad("Invalid owner email", "owner");
    conds.push(
      sql`${artifacts.ownerId} = (select u.id from users u where u.email = ${e})`,
    );
  }
  for (const key of ["updatedSince", "updatedBefore"] as const) {
    const date = q[key];
    if (date === undefined) continue;
    const time = ISO_DATE.test(date) ? Date.parse(date) : NaN;
    if (Number.isNaN(time)) throw bad(`Invalid ${key}`, key);
    conds.push(
      key === "updatedSince"
        ? gte(artifacts.updatedAt, time)
        : sql`${artifacts.updatedAt} < ${time}`,
    );
  }
  if (q.madeByAgent) {
    // page-read-ok: fragment filter conditions embedded in the guarded list statement
    conds.push(
      hidesAgents(caller)
        ? sql`0`
        : sql`exists (select 1 from versions v
      where v.artifact_id = ${artifacts.id} and v.version = ${artifacts.currentVersion}
      and v.agent_name is not null and (v.agent_via is null or v.agent_via <> ${SCRUBBED_VIA}))`,
    );
  }
  return conds;
}

/**
 * The list SELECT (exported for the EXPLAIN test). The visibility filter is
 * listFilterSql, whose per-branch `deleted_at is null` lets SQLite use the
 * partial live indexes; order is the keyset (updated_at desc, id desc).
 */
export function listQuery(
  env: Env,
  caller: Caller,
  q: ListQuery,
  opts?: {
    excludeMemory?: boolean;
    slidesEnabled?: boolean;
    ids?: readonly string[];
  },
) {
  const db = getDb(env);
  const email =
    caller.kind === "user" ? normalizeEmail(caller.user.email) : null;
  const me = caller.kind === "user" ? caller.user.id : "";
  const conds: (SQL | undefined)[] = [
    ...listWhereConditions(caller, q, opts),
    ...artifactFilterConditions(caller, q, opts?.slidesEnabled ?? true),
    // Full-text over title/description/body (same sanitizer as search).
    q.q?.trim() ? ftsFilter(q.q) : undefined,
  ];
  const { cursorCond, orderBy } = listSortSpec(q.sort, q.cursor, opts?.ids);
  if (cursorCond) conds.push(cursorCond);
  // page-read-ok: fragment the asks-for-you subqueries are built as consts and sit inside the one list statement that carries levelSql and listFilterSql
  return db
    .select({
      a: artifacts,
      ownerEmail: users.email,
      ownerName: users.name,
      ownerDisplayName: users.displayName,
      level: levelSql(caller, { allowDeleted: q.includeDeleted }),
      shareRole: mergedShareRoleSql(email),
      commenterPath: commenterPathSql(email),
      sealed: sealedSql(),
      lastPub: lastPublisherSql,
      asksForYou: sql<number>`(select count(*) from artifact_asks k where k.artifact_id = ${artifacts.id} and k.addressee = ${me} and k.open = 1 and ${artifacts.deletedAt} is null and ${artifacts.comments} = 1)`,
      shareCount: shareCountSql,
      // The joined space, for `space` and `can` (withSpace).
      space: spaceCols(caller),
    })
    .from(artifacts)
    .innerJoin(users, eq(users.id, artifacts.ownerId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(
      shares,
      and(
        eq(shares.artifactId, artifacts.id),
        email ? eq(shares.email, email) : sql`0`,
      ),
    )
    .where(and(...conds))
    .orderBy(...orderBy)
    .limit(opts?.ids ? opts.ids.length : q.limit + 1);
}

/** Max keyset candidate batches scanned per `?agent=` list request (#3527). */
const AGENT_SCAN_ROUNDS = 10;
const AGENT_SCAN_BATCH_MIN = 100;
const AGENT_SCAN_BATCH_MAX = 200;

/** Signed-in callers only (anonymous → 401). */
export async function list(
  env: Env,
  caller: Caller,
  qIn: ListQuery,
  /** `folder`: the folder as already opened for this request (listFolderChildren). */
  opts?: { maxBytes?: number; folder?: FolderAccess; excludeMemory?: boolean },
): Promise<Page<ArtifactSummary>> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
  const slidesOn = await isSlidesEnabled(env, caller);
  if (qIn.format === "slides" && !slidesOn)
    throw new ApiError("not_found", "Not found");
  let q = qIn;
  if (q.folderId !== undefined) {
    // #1499: off (the runtime flag) it is the same 404 as a folder that does
    // not exist. The HTTP route and MCP tool gate earlier; this is the last line.
    const { isFoldersEnabled } = await import("./folders.js");
    if (!(await isFoldersEnabled(env, caller)))
      throw new ApiError("not_found", "Not found");
    // #1499: the folder level decides (rule 9), not the space list check; a
    // folder the caller cannot open is a 404. The folder fixes the space.
    const access =
      opts?.folder ??
      (await openFolder(env, caller, q.folderId, {
        excludeMemory: opts?.excludeMemory,
      }));
    await checkFolderSpace(env, caller, access, q.spaceId);
    q = { ...q, scope: "all", spaceId: access.folder.spaceId };
  } else if (q.spaceId !== undefined) {
    await checkListSpace(env, caller, q.spaceId);
    // mine is the caller's personal space: inside a shared one it can only
    // be empty, so say so (the dashboard's "Mine" tab sends owner=me).
    if (q.scope === "mine" && q.spaceId !== caller.user.id)
      throw bad('scope "mine" is the personal space; use owner=me', "spaceId");
  }
  type ListRow = Awaited<ReturnType<typeof listQuery>>[number];
  type ListEntry = {
    row: ListRow;
    level: AccessLevel;
    lastAgent: AgentRef | null;
  };
  const entries: ListEntry[] = [];
  let nextCursor: string | null = null;
  const isAgentScan = q.agent !== undefined;
  const batchLimit = isAgentScan
    ? Math.min(
        Math.max(q.limit * 4, AGENT_SCAN_BATCH_MIN),
        AGENT_SCAN_BATCH_MAX,
      )
    : q.limit;
  const faces = new Map<string, VersionLiveFace>();
  const lookedUp = new Set<string>();
  const hides = hidesAgents(caller);
  let ownerLookups = 0;
  let scanCursor = q.cursor;
  const cursorFor = await runListBatches(
    env,
    caller,
    q,
    [
      ...artifactFilterConditions(caller, q, slidesOn),
      q.q?.trim() ? ftsFilter(q.q) : undefined,
    ],
    (batchQ, ids) =>
      listQuery(env, caller, batchQ, {
        excludeMemory: opts?.excludeMemory,
        slidesEnabled: slidesOn,
        ids,
      }),
    async (rawBatch, moreInSql, round, encodeCursor) => {
      if (!isAgentScan) {
        const page = rawBatch.slice(0, q.limit);
        const last = page[page.length - 1];
        // The level comes from SQL (levelSql, decide's twin). Belt and braces with
        // listFilterSql: a row it denies is dropped, never shown with a guessed
        // level. The cursor still follows the SQL page.
        const lastFaces = await lastAgentFaces(
          env,
          caller,
          page.map((r) => r.lastPub),
        );
        for (const r of page) {
          if (!r.level) continue;
          entries.push({
            row: r,
            level: r.level,
            lastAgent: shownLastAgent(r.lastPub, caller, lastFaces),
          });
        }
        nextCursor = moreInSql && last ? encodeCursor(last.a) : null;
        return { stop: true };
      }

      // #3527: match `?agent=` against the resolved unmasked `shownLastAgent`
      // (live bus session renames, role intervals, and #1894 normalization) so
      // every agent name the Library offers returns that agent's pages.
      let batch = rawBatch;
      if (batch.length === 0) return { stop: true };
      let budgetCut = false;
      // #2700: each owner lookup is a D1 read plus a hub call, so one request
      // reads at most NAMES_OWNERS_MAX owners. A row whose owner would pass that
      // is never matched on a stale name: the page stops before it and the
      // cursor resumes there.
      if (!hides) {
        const owners = new Set<string>();
        const keys = new Set<string>();
        let cut = batch.length;
        for (let i = 0; i < batch.length; i++) {
          const linked = linkedKeyOf(batch[i]?.lastPub);
          if (!linked || lookedUp.has(linked.key) || keys.has(linked.key))
            continue;
          if (!owners.has(linked.owner)) {
            if (ownerLookups + owners.size >= NAMES_OWNERS_MAX) {
              cut = i;
              break;
            }
            owners.add(linked.owner);
          }
          keys.add(linked.key);
        }
        ownerLookups += owners.size;
        if (cut < batch.length) {
          budgetCut = true;
          batch = batch.slice(0, cut);
        }
      }
      const batchFaces = await lastAgentFaces(
        env,
        caller,
        batch.map((r) => r.lastPub),
        lookedUp,
      );
      for (const [k, v] of batchFaces) faces.set(k, v);
      for (const r of batch) {
        if (!r.level) continue;
        const la = shownLastAgent(r.lastPub, caller, faces);
        if (!matchesAgentFilter(r.lastPub, la, q.agent ?? "")) continue;
        if (entries.length < q.limit) {
          entries.push({ row: r, level: r.level, lastAgent: la });
        } else {
          const lastMatch = entries[entries.length - 1];
          if (lastMatch) nextCursor = encodeCursor(lastMatch.row.a);
          return { stop: true };
        }
      }
      const batchLast = batch[batch.length - 1];
      if (budgetCut) {
        nextCursor = batchLast
          ? encodeCursor(batchLast.a)
          : (scanCursor ?? null);
        return { stop: true };
      }
      if (!moreInSql || !batchLast) return { stop: true };
      scanCursor = encodeCursor(batchLast.a);
      if (round === AGENT_SCAN_ROUNDS - 1) nextCursor = scanCursor;
      return { stop: false, nextCursor: scanCursor };
    },
    {
      excludeMemory: opts?.excludeMemory,
      maxRounds: isAgentScan ? AGENT_SCAN_ROUNDS : 1,
      batchLimit,
    },
  );
  const items: ArtifactSummary[] = [];
  const copiedPairs: { row: ArtifactRow; out: ArtifactSummary }[] = [];
  // #3947: resolve the page-chat flag once for every summary in the page.
  const pageChat = await isPageChatEnabled(env, caller);
  for (const { row: r, level, lastAgent } of entries) {
    const out = toSummary(
      env,
      r.a,
      redact(
        {
          id: r.a.ownerId,
          email: r.ownerEmail,
          name: r.ownerName,
          displayName: r.ownerDisplayName,
        },
        caller,
      ),
      level,
      pageChat,
    );
    out.lastAgent = lastAgent;
    if (r.asksForYou > 0) out.asksForYou = r.asksForYou;
    const decorated = decorate(
      env,
      caller,
      out,
      level,
      r.a.spaceId,
      r.space,
      r.shareRole,
      r.space?.rank ?? 0,
      r.commenterPath === 1,
      r.sealed === 1,
      pageChat,
    );
    if (decorated.can?.share) decorated.shareCount = r.shareCount;
    copiedPairs.push({ row: r.a, out: decorated });
    items.push(decorated);
  }
  await resolveCopiedDescriptions(env, caller, copiedPairs);
  // #2512: the "waiting" mark: one read of my open asks on this page and one
  // hub call, only when a card has an ask for me. Fails soft to no mark.
  const withAsks = items.filter((i) => (i.asksForYou ?? 0) > 0);
  if (withAsks.length > 0) {
    const w = await libraryWaiting(
      env,
      caller.user.id,
      withAsks.map((i) => i.id),
    );
    for (const i of withAsks) {
      const m = w.get(i.id);
      if (m)
        i.waiting = {
          count: m.count,
          oldestSince: new Date(m.oldestSince).toISOString(),
        };
    }
  }
  if (opts?.maxBytes !== undefined && items.length > 0) {
    const {
      items: kept,
      trimmed,
      oversized,
    } = fitItemsToBudget(items, 160, opts.maxBytes, summarizeOversizedArtifact);
    if (trimmed || oversized) {
      const lastKept = copiedPairs[kept.length - 1]?.row;
      return {
        items: kept,
        nextCursor: trimmed
          ? lastKept
            ? cursorFor(lastKept)
            : null
          : nextCursor,
      };
    }
  }
  return { items, nextCursor };
}

// ----------------------------------------------------------------- versions

type VersionRow = {
  version: number;
  entry: string;
  manifest: string;
  language: string | null;
  message: string | null;
  agent_name: string | null;
  agent_version: string | null;
  agent_via: string | null;
  agent_identity: string | null;
  doc_save: string | null;
  created_by: string;
  created_at: number;
  text_indexed: number;
  format: Format;
  email: string;
  name: string | null;
  displayName: string | null;
};

/** A versions page stops once its manifests' cumulative length passes this. */
export const VERSIONS_PAGE_BYTES = 1024 * 1024;

type DocSaveRaw = {
  kind: "auto" | "named" | "before_agent" | "restore";
  by?: {
    kind: "agent" | "person";
    name?: string;
    version?: string | null;
    via?: string | null;
    userId?: string | null;
  };
};

/** versions.doc_save, or undefined when absent or malformed. */
function parseDocSave(raw: string | null): DocSaveRaw | undefined {
  if (!raw) return undefined;
  try {
    const o = JSON.parse(raw) as DocSaveRaw;
    return ["auto", "named", "before_agent", "restore"].includes(o?.kind)
      ? o
      : undefined;
  } catch {
    return undefined;
  }
}

type PersonRow = NameCols & { id: string };

/** The users a page's doc saves name, by id. */
async function docSavePeople(
  env: Env,
  saves: DocSaveRaw[],
): Promise<Map<string, PersonRow>> {
  const ids = [
    ...new Set(saves.flatMap((s) => (s.by?.userId ? [s.by.userId] : []))),
  ];
  const out = new Map<string, PersonRow>();
  if (ids.length === 0) return out;
  const { results } = await env.DB.prepare(
    `select id, email, name, display_name as displayName from users
     where id in (${ids.map(() => "?").join(",")})`,
  )
    .bind(...ids)
    .all<PersonRow>();
  for (const r of results) out.set(r.id, r);
  return out;
}

function docSaveField(
  d: DocSaveRaw | undefined,
  people: Map<string, PersonRow>,
  caller: Caller,
  viewerId: string | null,
): { docSave?: DocSave } {
  if (!d) return {};
  const by = d.by;
  const u = by?.userId ? people.get(by.userId) : undefined;
  if (!by || !u) return { docSave: { kind: d.kind } };
  // #2610: an outsider sees no agent's name, not even as a save's author.
  if (by.kind === "agent" && hidesAgents(caller))
    return { docSave: { kind: d.kind } };
  if (by.kind === "agent")
    return {
      docSave: {
        kind: d.kind,
        by: agentFor(
          { name: by.name ?? "Agent", version: by.version ?? null },
          by.via ?? null,
          publisherOf(u.id, u),
          viewerId,
        ),
      },
    };
  return {
    docSave: {
      kind: d.kind,
      by: redact(
        {
          id: u.id,
          email: u.email,
          name: u.name ?? "",
          displayName: u.displayName,
        },
        caller,
      ),
    },
  };
}

/**
 * Viewer+; newest first, keyset `version < before`: at most VERSIONS_PAGE_SIZE,
 * and only while the cumulative manifest length stays within
 * VERSIONS_PAGE_BYTES (always at least one), so pages may be short. Sizes are
 * summed in SQL so oversized manifests are never read. A version's format
 * falls back to the artifact's for rows written before migration 0002.
 */
/**
 * listVersions with GET versions' `wait`: the plain read first (so access is
 * the plain read's, refused before any hold), then, on the first page while
 * the newest version is not text-indexed, a hold on that version's index job
 * in the artifact's DO (answers when it settles, or at `waitMs`, capped), and
 * the list read again, access included, whether the hold ended or failed.
 * Nothing is written.
 */
export async function listVersionsWaiting(
  env: Env,
  caller: Caller,
  id: string,
  before: number | undefined,
  waitMs: number,
): Promise<VersionInfo[]> {
  const first = await listVersions(env, caller, id, before);
  const newest = first[0];
  if (waitMs <= 0 || before !== undefined || !newest || newest.textIndexed)
    return first;
  const ns = env.ARTIFACT_RUNTIME;
  try {
    await ns
      .get(ns.idFromName(id))
      .whenIndexed(newest.version, Math.min(waitMs, LIMITS.indexWaitMaxMs));
  } catch {
    // The hold failed, not the read: whatever it did, answer from a fresh read.
  }
  // Released, timed out or failed: the answer is current and the access
  // check is run again (it may have changed while the request waited).
  return listVersions(env, caller, id, before);
}

export async function listVersions(
  env: Env,
  caller: Caller,
  id: string,
  before?: number,
): Promise<VersionInfo[]> {
  await authorize(env, caller, id, "versions");
  const { results } = await env.DB.prepare(
    `with page as (
       select version, length(manifest) as len from versions
       where artifact_id = ?1 and version < ?2 order by version desc limit ?3
     ), cut as (
       select version, row_number() over w as rn, sum(len) over w as total
       from page window w as (order by version desc)
     )
     select v.version, v.entry, v.manifest, v.language, v.message, v.agent_name,
       v.agent_version, v.agent_via, v.agent_identity, v.doc_save, v.created_by,
       v.created_at, v.text_indexed,
       case when a.doc = 1 then 'doc' else case when v.slides = 1 then 'slides' else coalesce(v.format, a.format) end end as format,
       u.email, u.name, u.display_name as displayName
     from cut
     join versions v on v.artifact_id = ?1 and v.version = cut.version
     join artifacts a on a.id = v.artifact_id
     join users u on u.id = v.created_by
     where cut.rn = 1 or cut.total <= ?4
     order by v.version desc`,
  )
    .bind(
      id,
      before ?? Number.MAX_SAFE_INTEGER,
      VERSIONS_PAGE_SIZE,
      VERSIONS_PAGE_BYTES,
    )
    .all<VersionRow>();
  const viewerId = caller.kind === "user" ? caller.user.id : null;
  // #2004 / #2610: signed out, a guest role, or a guest or restricted cap gets no agent or face.
  const outsider = hidesAgents(caller);
  const saves = new Map<number, DocSaveRaw>();
  const faceOwners = new Map<string, Set<string>>();
  for (const v of results) {
    const d = parseDocSave(v.doc_save);
    if (d) saves.set(v.version, d);
    if (outsider || v.agent_name == null || v.agent_via === SCRUBBED_VIA)
      continue;
    const identity = parseVersionIdentity(v.agent_identity);
    if (!identity) continue;
    const set = faceOwners.get(v.created_by) ?? new Set<string>();
    set.add(identity.identityId);
    faceOwners.set(v.created_by, set);
  }
  const [people, faces] = await Promise.all([
    docSavePeople(env, [...saves.values()]),
    currentAgentFaces(env, faceOwners),
  ]);
  return results.map((v) => {
    const identity =
      outsider || v.agent_name == null || v.agent_via === SCRUBBED_VIA
        ? null
        : parseVersionIdentity(v.agent_identity);
    const face = identity
      ? faces.get(ownerScopedKey(v.created_by, identity.identityId))
      : undefined;
    return {
      version: v.version,
      message: v.message,
      ...docSaveField(saves.get(v.version), people, caller, viewerId),
      // #2610 / #3527: outsiders get null; linked versions resolve their bus/role name + face; unlinked fall back to agentFor.
      agent: versionAgentRef(
        {
          agentName: v.agent_name,
          agentVersion: v.agent_version,
          agentVia: v.agent_via,
          agentIdentity: v.agent_identity,
          createdAt: v.created_at,
        },
        publisherOf(v.created_by, v),
        viewerId,
        outsider,
        { face, markUnlinked: true },
      ),
      createdBy: redact(
        {
          id: v.created_by,
          email: v.email,
          name: v.name ?? "",
          displayName: v.displayName,
        },
        caller,
      ),
      createdAt: iso(v.created_at),
      entry: v.entry,
      files: (JSON.parse(v.manifest) as ManifestEntry[]).map(
        ({ path, size, contentType }) => ({ path, size, contentType }),
      ),
      language: v.language,
      textIndexed: v.text_indexed === 1,
      format: v.format,
      contentHash:
        (JSON.parse(v.manifest) as ManifestEntry[]).find(
          (e) => e.path === v.entry,
        )?.digest ?? null,
    };
  });
}

/** Viewer+. The R2 body of one file of one version, with the manifest's content type. */
export async function readVersionFile(
  env: Env,
  caller: Caller,
  id: string,
  v: number,
  path: string,
): Promise<{ body: R2ObjectBody; contentType: string }> {
  await authorize(env, caller, id, "version.file");
  const row = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = ?",
  )
    .bind(id, v)
    .first<{ manifest: string }>();
  if (!row) throw notFound();
  const entry = (JSON.parse(row.manifest) as ManifestEntry[]).find(
    (e) => e.path === path,
  );
  if (!entry) throw notFound();
  const body = await env.FILES.get(entry.key);
  if (!body) throw notFound();
  return { body, contentType: entry.contentType };
}

/** Viewer+. The thumbnail object, or 404. */
export async function readThumbnail(
  env: Env,
  caller: Caller,
  id: string,
): Promise<R2ObjectBody> {
  const { artifact: a } = await authorize(env, caller, id, "thumbnail.read");
  const body = a.hasThumbnail ? await env.FILES.get(`thumbs/${id}.webp`) : null;
  if (!body) throw notFound();
  return body;
}

const isWebp = (b: Uint8Array) =>
  b.length >= 12 &&
  String.fromCharCode(...b.subarray(0, 4)) === "RIFF" &&
  String.fromCharCode(...b.subarray(8, 12)) === "WEBP";

/**
 * Editor+ always. A viewer may set only the FIRST thumbnail, and only via a
 * share or a team role on a team artifact (never public visibility alone).
 * The first-thumbnail slot is claimed atomically before the R2 put.
 * `version` is the version the image depicts (default: the current one); a
 * thumbnail of a newer version already stored → 409 conflict (writeThumbnail).
 */
export async function putThumbnail(
  env: Env,
  user: Member,
  id: string,
  bytes: Uint8Array,
  version?: number,
): Promise<void> {
  const who = asUser(user);
  const r = await accessLevel(env, who, id);
  if (!r) throw notFound();
  // The artifact's real space (canCtx alone says personal): a shared-space
  // artifact under a plan lock is read-only, its thumbnail included.
  const ctx = accessCtx(who, r);
  const editor = can(r.level, "publish", ctx);
  let firstThumbnail = editor;
  // A viewer's first thumbnail needs a grant: the merged word is non-null
  // when the page's own share row or a row on a live folder above it names
  // them (auth/grants.ts), so no second read of `shares` here.
  if (!editor)
    firstThumbnail = firstThumbnailEligible(
      who,
      r.artifact,
      r.shareRole !== null,
    );
  if (
    !can(r.level, "thumbnail.write", {
      ...ctx,
      firstThumbnail,
    })
  )
    throw notFound();
  const v = version ?? r.artifact.currentVersion;
  if (v > r.artifact.currentVersion)
    throw new ApiError("bad_request", "No such version");
  if (!isWebp(bytes)) throw new ApiError("bad_request", "Body must be WebP");
  const stale = () =>
    new ApiError("conflict", "A thumbnail of a newer version exists");
  if (editor) {
    if ((await writeThumbnail(env, id, v, bytes, "client")) === "stale")
      throw stale();
    return;
  }
  const claimed = await env.DB.prepare(
    "update artifacts set has_thumbnail = 1 where id = ? and has_thumbnail = 0 and deleted_at is null returning id",
  )
    .bind(id)
    .first();
  if (!claimed) throw notFound();
  let result: "stored" | "stale";
  try {
    result = await writeThumbnail(env, id, v, bytes, "client");
  } catch (e) {
    await env.DB.prepare(
      "update artifacts set has_thumbnail = 0 where id = ? and thumbnail_version is null",
    )
      .bind(id)
      .run();
    throw e;
  }
  if (result === "stale") throw stale();
}

/**
 * Editor+. Copies version `v`'s manifest/entry/language/format as a new
 * version ("Restored v{v}") via allocateVersion, which also sets the
 * artifact's format to it; restored versions share R2 keys.
 */
export async function restoreVersion(
  env: Env,
  user: Member,
  id: string,
  v: number,
  agent: AgentAttr | null,
  ctx?: Ctx,
  opts?: {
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
  },
): Promise<PublishResult> {
  const { artifact, sealed } = await authorize(
    env,
    asUser(user),
    id,
    "restore",
  );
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
  // #2140: a doc restores through its room (unsaved edits saved, one live
  // edit, "Restored v{v}"), never as a whole-content rewrite.
  if (artifact.doc === 1) {
    // A memory page is never a doc (#1218).
    if (sealed) throw memoryShapeRefusal();
    const r = await restoreDocVersion(env, user, agent, id, v);
    return { id, version: r.version, url: appOrigin(env) + viewerPath(id) };
  }
  // page-read-ok: writer copies a version after authorize(restore)
  const src = await env.DB.prepare(
    `select v.entry, v.manifest, v.presenter_notes as presenterNotes, v.language,
       case when v.slides = 1 then 'slides' else coalesce(v.format, a.format) end as format
     from versions v join artifacts a on a.id = v.artifact_id
     where v.artifact_id = ? and v.version = ?`,
  )
    .bind(id, v)
    .first<{
      entry: string;
      manifest: string;
      presenterNotes: string | null;
      language: string | null;
      format: Format;
    }>();
  if (!src) throw notFound();
  if (
    (src.format === "slides" || artifact.slides === 1) &&
    !(await isSlidesEnabled(env, asUser(user), ctx))
  )
    throw new ApiError("bad_request", "Slides are disabled on this install.");
  if (sealed) {
    refuseMemoryShape({
      format: src.format,
      entry: src.entry,
      paths: (JSON.parse(src.manifest) as { path: string }[]).map(
        (e) => e.path,
      ),
    });
    refuseMemoryCaps(
      JSON.parse(artifact.capabilities) as Record<string, unknown>,
    );
  }
  const now = Date.now();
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
        pinLegacy: true,
        ...(opts?.description !== undefined
          ? { extra: [["description", opts.description] as [string, unknown]] }
          : {}),
        ...(cas ? { cas } : {}),
        ...withMemoryShapeGuard(sealed, src.format, src.entry),
      }),
      seedSearchStmt(env.DB, id, writtenGuard),
      ...(opts?.description !== undefined
        ? [syncTitleStmt(env, id, writtenGuard)]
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
  const version = res[1]?.results[0]?.current_version;
  if (version === undefined) {
    if (cas) {
      throw versionConflict(opts?.expectedVersion ?? artifact.currentVersion);
    }
    throw sealed ? memoryShapeRefusal() : notFound();
  }
  // #1292: a restore is a new version, so followers hear `changed`.
  await later(
    ctx,
    Promise.all([
      enqueueIndex(env, id, version, true, versionEvent(user, agent, now, v)),
      changedNotices(env, id, version, user.id),
    ]),
  );
  return { id, version, url: appOrigin(env) + viewerPath(id) };
}

// ------------------------------------------------------- patch and delete

/**
 * Changing visibility to "public" in a shared space with public links off:
 * 403 public_links_off. The toggle only refuses new links; an artifact that
 * is already public stays viewable (decide, /p/), and echoing "public" on it
 * is a no-op that passes (agents resend it). One PK read, only on a change to
 * "public".
 */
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

/**
 * title/description: editor+; visibility/capabilities/dataWriters (and the
 * deprecated allowAnonymousWrites, mapped by resolveDataWriters): owner or
 * manager. A result that is public, declares db and lets viewers write data
 * carries `warning` (#681).
 */
export async function patch(
  env: Env,
  user: Member,
  id: string,
  p: ArtifactPatch,
  ctx?: Ctx,
): Promise<ArtifactPatchResult> {
  const who = asUser(user);
  // Sharing is free on every plan: a plan-capped member may change who can
  // open their artifact (visibility alone), nothing else in the PATCH.
  // The unpaid-Solo view-only lock sets no cap but takes the same path: sharing
  // (visibility alone) passes, every other change is refused.
  const planLock = planOfMember(user)?.lock;
  const lock =
    capOfCaller(who) === "plan" || isViewOnly(planLock) ? planLock : null;
  // An allow-list: visibility and nothing else. A suspension is not a payment
  // state: it keeps the old lock, with no sharing change.
  const visibilityOnly =
    p.visibility !== undefined &&
    Object.entries(p).every(
      ([k, v]) => v === undefined || k === "visibility",
    ) &&
    lock?.reason !== "suspended";
  if (lock && !visibilityOnly) {
    await authorize(env, who, id, "view");
    throw planError(lock);
  }
  const access = await authorize(
    env,
    who,
    id,
    lock ? "visibility" : p.archived !== undefined ? "delete" : "publish",
  );
  const { level, artifact: a } = access;
  // A sealed folder's page stays private (memory, #1218).
  refuseSealedVisibility(access, p.visibility);
  // ... and keeps its runtime capabilities off, whatever route sends them.
  if (access.sealed) refuseMemoryCaps(p.capabilities);
  // #1100: a doc has no capabilities or live data.
  if (a.doc === 1) refuseDocSettings(p);
  refuseSuspendedPublic(user, p.visibility);
  const sharing =
    p.visibility !== undefined ||
    p.capabilities !== undefined ||
    p.dataWriters !== undefined ||
    p.allowAnonymousWrites !== undefined ||
    p.comments !== undefined ||
    // #3624: the chat switch is a page setting, guarded like comments.
    p.chat !== undefined;
  if (
    sharing &&
    !can(level, "visibility", canCtx(sharingCaller(who, "visibility"), a))
  )
    throw new ApiError("bad_request", "only the owner can change sharing");
  // #3998: stream hubs are scoped to artifact.ownerId, so only the artifact's
  // owner (never a shared-space manager) may set or modify capabilities.streams.
  if (p.capabilities?.streams !== undefined && !canConfigureStreams(user, a))
    throw new ApiError(
      "forbidden",
      "only the artifact owner can change stream capabilities",
    );
  await refusePublicLinksOff(env, a, p.visibility);
  const dataWriters = resolveDataWriters(p, p.visibility ?? a.visibility);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => {
    sets.push(col);
    vals.push(v);
  };
  if (p.archived !== undefined) set("archived = ?", p.archived ? 1 : 0);
  if (p.title !== undefined) set("title = ?", p.title);
  if (p.description !== undefined) {
    set("description = ?", p.description);
    set("copied_from_id = ?", null);
  }
  if (p.visibility !== undefined) set("visibility = ?", p.visibility);
  if (p.capabilities !== undefined)
    set(
      "capabilities = json_patch(capabilities, ?)",
      JSON.stringify(p.capabilities),
    );
  const cs = commentsSettingOf(p.comments);
  if (cs.comments !== undefined) set("comments = ?", cs.comments ? 1 : 0);
  if (cs.commenters !== undefined) set("comment_access = ?", cs.commenters);
  // #3624: the page's own chat switch. It is set explicitly from here on; a
  // page that never sets it keeps following its comments setting.
  if (p.chat !== undefined) set("chat = ?", p.chat ? 1 : 0);
  // #3828: turning comments off keeps a following chat (and its history) on
  // (pinned only on an on-to-off change; see PIN_CHAT_SQL).
  else if (cs.comments === false && a.chat === null) sets.push(PIN_CHAT_SQL);
  if (p.chatAgent !== undefined) {
    if (!canSelectChatAgent(user, a)) throw notFound();
    const binding =
      p.chatAgent === null
        ? null
        : await resolveChatBinding(env, user.id, p.chatAgent);
    set("chat_agent = ?", binding);
    // #3823: keep the agent's name so a stopped agent can still be named.
    set(
      "chat_agent_name = ?",
      binding ? await chatAgentName(env, user.id, binding) : null,
    );
  }
  if (dataWriters !== undefined) {
    set("data_writers = ?", dataWriters);
    // Kept in step for one release (#681): a rollback reads it.
    set("allow_anonymous_writes = ?", dataWriters === "viewers" ? 1 : 0);
  }
  if (sets.length) {
    const patchNow = Date.now();
    set("updated_at = ?", patchNow);
    // Compare-and-set on the visibility and space checked above (#484).
    const cas = p.visibility !== undefined;
    const ownerOnly =
      p.chatAgent !== undefined || p.capabilities?.streams !== undefined;
    const toPublic = p.visibility === "public" && a.visibility !== "public";
    const upd = env.DB.prepare(
      `update artifacts set ${sets.join(", ")} where id = ? and deleted_at is null${
        cas ? " and visibility = ? and space_id is ?" : ""
      }${ownerOnly ? " and owner_id = ?" : ""}${toPublic ? LINKS_STILL_ON : ""}`,
    ).bind(
      ...vals,
      id,
      ...(cas ? [a.visibility, a.spaceId] : []),
      ...(ownerOnly ? [user.id] : []),
    );
    const batch = [upd];
    if (p.visibility !== undefined && p.visibility !== a.visibility)
      batch.push(visibilityAudit(env, user, id, a, p.visibility));
    if (p.title !== undefined || p.description !== undefined)
      batch.push(
        syncTitleStmt(env, id),
        ...scopeCapStatements(env.DB, id),
        ...(access.sealed && p.title !== undefined && p.title !== a.title
          ? clearMemoryAlwaysOnOnRename(env.DB, id, p.title, patchNow)
          : []),
      );
    let res: D1Result | undefined;
    try {
      res = batch.length > 1 ? (await env.DB.batch(batch))[0] : await upd.run();
    } catch (e) {
      if (isScopeCap(e)) throw scopeFullRefusal("this change");
      throw e;
    }
    if (ownerOnly && !res?.meta.changes) throw changed();
    if (cas && !res?.meta.changes) {
      const live = await env.DB.prepare(
        "select 1 from artifacts where id = ? and deleted_at is null",
      )
        .bind(id)
        .first();
      if (live) throw changed();
    }
    if (
      p.title !== undefined &&
      p.title !== a.title &&
      (a.slug || (await isSlugUrlsEnabled(env, user, ctx)))
    ) {
      await assignArtifactSlug(env, a.ownerId, id, p.title, {
        recordRedirectFrom: a.slug,
      });
    }
    invalidateAskSlotsCache(id);
  }
  // #3824: messages sent while no agent was picked go to the agent just picked.
  if (typeof p.chatAgent === "string")
    await later(ctx, deliverUnanswered(env, id, user.id, who));
  if (
    (p.visibility !== undefined && p.visibility !== a.visibility) ||
    (cs.comments === false && a.comments === 1)
  ) {
    await closeRuntimeSockets(env, [id], "access changed");
  } else if (
    p.capabilities !== undefined ||
    (dataWriters !== undefined && dataWriters !== dataWritersOf(a))
  ) {
    await closeRuntimeSockets(env, [id], "access changed", ctx);
  }
  const out = await getSummary(env, asUser(user), id);
  const warning = dataWritersWarning(out);
  return warning ? { ...out, warning } : out;
}

/** True when publish input names an artifact and carries no content or files (#681 D). */
export const isSettingsOnly = (input: PublishInput): boolean =>
  input.id !== undefined &&
  input.content === undefined &&
  input.files === undefined &&
  input.edits === undefined;

/**
 * MCP publish_artifact with `id` and no content or files (#681 D): updates
 * the settings in place through `patch` (the REST PATCH path: same access
 * checks, warning, audit and socket closing) and creates no version.
 * `message` is ignored. format, language and entry belong to a version (400);
 * so does nothing to change (400); spaceId is 400 use_move, as on publish.
 */
export async function publishSettings(
  env: Env,
  user: Member,
  input: PublishInput,
  ctx?: Ctx,
): Promise<PublishResult> {
  const id = input.id as string;
  for (const k of ["format", "language", "entry"] as const)
    if (input[k] !== undefined)
      throw bad(
        `${k} belongs to a version: pass content or files to publish one`,
        k,
      );
  const {
    title,
    description,
    visibility,
    capabilities,
    dataWriters,
    allowAnonymousWrites,
    comments,
    chat,
  } = input;
  const p: ArtifactPatch = Object.fromEntries(
    Object.entries({
      title,
      description,
      visibility,
      // As in PATCH, any capabilities (even {}) is a sharing field.
      capabilities,
      dataWriters,
      allowAnonymousWrites,
      comments,
      chat,
    }).filter(([, v]) => v !== undefined),
  );
  if (input.expectedVersion !== undefined)
    throw new ApiError(
      "bad_request",
      "expectedVersion guards a new version, and a settings-only publish makes none. Remove it, or pass content, files or edits to publish a version.",
      { path: "expectedVersion", reason: "no_version" },
    );
  if (input.spaceId !== undefined) {
    // After the access check, as publish does: 404 before use_move.
    await authorize(env, asUser(user), id, "publish");
    throw new ApiError(
      "use_move",
      "spaceId is only for new artifacts. Leave spaceId out to publish a new version, or move the artifact from the dashboard.",
      { path: "spaceId", reason: "use_move" },
    );
  }
  if (Object.keys(p).length === 0)
    throw new ApiError(
      "bad_request",
      "Nothing to change: pass content or files to publish a version, or title, description, visibility, capabilities, dataWriters, comments or chat to update the artifact in place",
      { path: "id", reason: "missing" },
    );
  // An id the caller reserved (create_upload) with no artifact yet: only the
  // reserving user learns it exists; anyone else gets patch's 404.
  const reserved = await env.DB.prepare(
    "select 1 from reserved_artifacts r where r.id = ? and r.user_id = ? and not exists (select 1 from artifacts a where a.id = r.id)",
  )
    .bind(id, user.id)
    .first();
  if (reserved)
    throw new ApiError(
      "bad_request",
      "This artifact has no version yet: publish content or files first, then change its settings",
      { path: "id", reason: "no_version" },
    );
  const a = await patch(env, user, id, p, ctx);
  return {
    id: a.id,
    version: a.currentVersion,
    url: appOrigin(env) + viewerPath(a.id),
    title: a.title,
    ...(a.warning ? { warning: a.warning } : {}),
  };
}

/** Longest `reason` a soft delete keeps in its audit row. */
export const SOFT_DELETE_REASON_MAX = 200;

/**
 * Owner only (others 404). Sets deleted_at and drops the search row.
 * `expectedVersion` makes the delete a compare-and-set on current_version in
 * the same UPDATE (like #1216 on publish): a stale value is version_conflict
 * naming the current version, a row that is gone is not_found. `reason` is
 * kept in the audit row's detail (`note`; `reason` itself is reserved there).
 */
export async function softDelete(
  env: Env,
  user: Member,
  id: string,
  ctx?: Ctx,
  opts: {
    expectedVersion?: number;
    expectedTitle?: string;
    expectedDescription?: string | null;
    reason?: string;
    /** #3895: atomic SQL predicate (+ optional pre-commit KV check) embedded into the delete UPDATE. */
    writeGuard?: {
      sql: string;
      params: unknown[];
      beforeCommit?: () => Promise<void>;
    };
    /** #1218: extra atomic SQL guard embedded in the delete UPDATE WHERE clause. */
    whereGuard?: {
      sql: string;
      params: unknown[];
    };
    /**
     * #1218: statements added to the delete's batch, built from this call's
     * stamp. Each must test that the row holds `deleted_at = stamp`, so a
     * lost race writes nothing.
     */
    extraStatements?: (stamp: number) => D1PreparedStatement[];
  } = {},
): Promise<void> {
  const {
    expectedVersion: ev,
    expectedTitle,
    expectedDescription,
    reason,
  } = opts;
  if (ev !== undefined && !(Number.isInteger(ev) && ev > 0))
    throw bad("expectedVersion is a positive whole number.", "expectedVersion");
  if (reason !== undefined && [...reason].length > SOFT_DELETE_REASON_MAX)
    throw bad(
      `reason is at most ${SOFT_DELETE_REASON_MAX} characters.`,
      "reason",
    );
  const { artifact: a } = await authorize(env, asUser(user), id, "delete");
  const cas = ev !== undefined;
  const hasExpectedTitle = expectedTitle !== undefined;
  const hasExpectedDescription = expectedDescription !== undefined;
  const now = Date.now();
  // The authority the check above relied on: who owns it and which space it
  // is in. A transfer or move changes these without bumping current_version,
  // so every write below pins them (a lost race is a no-op, then not_found).
  const held = "owner_id is ? and space_id is ?";
  const heldArgs = [a.ownerId, a.spaceId];
  // The delete right itself, re-read in SQL (the check above is a snapshot).
  // It mirrors can("delete") (policy.ts: level owner or manager, uncapped).
  // decide() gives owner only to the personal-space owner (space_id = their
  // id, pinned above) and manager only through a shared-space manager role
  // (own or Every-space or all-members, rank 3 via roleRankQuery, the helper
  // publish's create path uses). Ownership of the row grants nothing: an
  // Editor-role creator cannot delete. No org-admin or instance-admin path
  // exists. The cap and status come from the users row: active, same role as
  // at the check (guest and team roles differ), not restricted. The billing
  // plan lock is not a stored right and stays as read at the check.
  const role =
    a.spaceId && a.spaceId !== user.id
      ? roleRankQuery(env, callerOf(user), a.spaceId)
      : null;
  const wg = opts.writeGuard;
  const extraWhere = opts.whereGuard;
  const can = `${
    role ? ` and ${role.sql} >= 3` : ""
  } and exists (select 1 from users where id = ? and status = 'active' and role = ? and restricted_manual = 0 and restricted_sync = 0)${
    wg ? ` and (${wg.sql})` : ""
  }`;
  const canArgs = [
    ...(role ? role.params : []),
    user.id,
    user.role,
    ...(wg ? wg.params : []),
  ];
  // After the UPDATE, only for the row this call just trashed: deleted_at is
  // this call's stamp and the authority still matches.
  const mine = `id = ? and deleted_at = ? and ${held}`;
  const mineArgs = [id, now, ...heldArgs];
  if (wg?.beforeCommit) await wg.beforeCommit();
  const res = await env.DB.batch([
    env.DB.prepare(
      `update artifacts set deleted_at = ?, deleted_via = null, purge_attempts = 0, purge_after = null where id = ? and deleted_at is null and ${held}${can}${
        cas ? " and current_version = ?" : ""
      }${hasExpectedTitle ? " and title = ?" : ""}${
        hasExpectedDescription ? " and description is ?" : ""
      }${extraWhere ? ` and (${extraWhere.sql})` : ""}`,
    ).bind(
      now,
      id,
      ...heldArgs,
      ...canArgs,
      ...(cas ? [ev] : []),
      ...(hasExpectedTitle ? [expectedTitle] : []),
      ...(hasExpectedDescription ? [expectedDescription] : []),
      ...(extraWhere ? extraWhere.params : []),
    ),
    // Only when this call moved it to the trash (#824). Right after the
    // UPDATE: it reads changes().
    audit(
      env,
      "artifact.delete",
      { type: "artifact", id },
      userActor(user.id),
      {
        spaceId: a.spaceId,
        ...(reason !== undefined && { detail: { note: reason } }),
        when: { sql: "changes() > 0", args: [] },
      },
    ),
    env.DB.prepare(
      `delete from artifact_search where rowid = (select rowid from artifacts where ${mine})`,
    ).bind(...mineArgs),
    // #1292: deleting an artifact deletes its follows; an undelete doesn't
    // bring them back.
    env.DB.prepare(
      `delete from follows where artifact_id = ? and exists (select 1 from artifacts where ${mine})`,
    ).bind(id, ...mineArgs),
    ...(opts.extraStatements?.(now) ?? []),
  ]);
  if (!res[0]?.meta.changes) {
    if (wg) {
      const okGuard = await env.DB.prepare(`select 1 as ok where (${wg.sql})`)
        .bind(...wg.params)
        .first<{ ok: number }>();
      if (!okGuard) {
        throw new ApiError(
          "unauthorized",
          "Your memory write credential or membership is no longer valid.",
        );
      }
    }
    // Nothing changed. Read it back with the same authority pin so a caller
    // who lost authority learns nothing (no currentVersion).
    const row = await env.DB.prepare(
      `select current_version as v from artifacts where id = ? and deleted_at is null and ${held}${can}`,
    )
      .bind(id, ...heldArgs, ...canArgs)
      .first<{ v: number }>();
    if (cas || hasExpectedTitle || hasExpectedDescription || extraWhere)
      throw row ? versionConflict(row.v) : notFound();
    // Plain delete: already trashed is a quiet no-op as before; a live row
    // we no longer hold is not_found.
    const live = await env.DB.prepare(
      "select 1 from artifacts where id = ? and deleted_at is null",
    )
      .bind(id)
      .first();
    if (live) throw notFound();
  }
  await closeRuntimeSockets(env, [id], "artifact deleted", ctx, "deleted");
  invalidateAskSlotsCache(id);
}

const parentInTrash = () =>
  new ApiError(
    "parent_in_trash",
    "Its folder is in the trash. Restore the folder first.",
  );

/** Owner only, within LIMITS.softDeleteDays; re-indexes the current version. */
export async function undelete(
  env: Env,
  user: Member,
  id: string,
  ctx?: Ctx,
): Promise<ArtifactSummary> {
  const { artifact: a } = await authorize(env, asUser(user), id, "undelete", {
    allowDeleted: true,
  });
  if (a.deletedAt != null) {
    // A shared space's trash restores only into a live space, with spaces
    // on (#792 D); 404 otherwise, as for no access. Personal trash always.
    const sp = await env.DB.prepare(
      "select kind, deleted_at from spaces where id = ?",
    )
      .bind(a.spaceId ?? "")
      .first<{ kind: string; deleted_at: number | null }>();
    if (
      sp?.kind === "shared" &&
      (sp.deleted_at !== null || !featuresOf(env).includes("spaces"))
    )
      throw notFound();
    // A page in a trashed folder comes back with the folder, never alone
    // (#1499, invariant 5). The update below re-checks it.
    if (await inTrashedFolder(env, id)) throw parentInTrash();
    const cutoff = Date.now() - LIMITS.softDeleteDays * DAY;
    // The search row went with the delete: the current version is unindexed
    // again (a pdf takes a viewer's text again) and updated_at moves, so a
    // lost enqueue below is the sweeps' (tick and daily) to recover.
    // #3997: set the restored slug and clear any matching stale redirect inside
    // the SAME atomic restore batch, retrying on UNIQUE conflict so a failed or
    // expired restore mutates nothing and concurrent publishes never 500.
    // Skip slug assignment when the artifact had no slug and the flag is off.
    const shouldRestoreSlug =
      a.slug !== null || (await isSlugUrlsEnabled(env, user, ctx));
    const maxAttempts = shouldRestoreSlug ? MAX_SLUG_ATTEMPTS : 1;
    let r: D1Result | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidate = shouldRestoreSlug
        ? await pickRestoreSlug(env, a.ownerId, id, a.title, a.slug, attempt)
        : null;
      try {
        // page-read-ok: writer restores after authorize(undelete); reads the page's own folder state
        [r] = await env.DB.batch([
          env.DB.prepare(
            `update artifacts set deleted_at = null, deleted_via = null, updated_at = ?, slug = ?
            where id = ? and deleted_at >= ?
              and (folder_id is null or exists (select 1 from folders f
                where f.id = artifacts.folder_id and f.deleted_at is null))`,
          ).bind(Date.now(), candidate, id, cutoff),
          // Only when this call restored it (#824).
          audit(
            env,
            "artifact.undelete",
            { type: "artifact", id },
            userActor(user.id),
            { spaceId: a.spaceId, when: { sql: "changes() > 0", args: [] } },
          ),
          env.DB.prepare(
            `update versions set text_indexed = 0, index_failed = 0
           where artifact_id = ?1 and version = (select current_version from artifacts where id = ?1 and deleted_at is null)`,
          ).bind(id),
          seedSearchStmt(env.DB, id),
          ...(candidate
            ? [clearSlugRedirectIfLiveStmt(env, a.ownerId, candidate, id)]
            : []),
          ...scopeCapStatements(env.DB, id),
        ]);
        break;
      } catch (e) {
        if (isScopeCap(e)) throw scopeFullRefusal("restoring it");
        if (isSlugUniqueConflict(e) && attempt < maxAttempts - 1) continue;
        throw e;
      }
    }
    if (!r?.meta.changes) {
      if (await inTrashedFolder(env, id)) throw parentInTrash();
      throw notFound();
    }
    // thumb: every enqueue carries the thumbnail job, so text_indexed = 1
    // proves a non-pdf version's thumbnail job landed (sweepLostIndexJobs).
    await later(ctx, enqueueIndex(env, id, a.currentVersion, true));
  }
  return getSummary(env, asUser(user), id);
}

// ------------------------------------------------------------ re-indexing

/** Current versions re-enqueued per sweep, per kind (text, thumbnail). */
export const REINDEX_BATCH = 20;
/** Leaves fresh publishes to their own pending job. */
export const REINDEX_MIN_AGE_MS = 10 * 60_000;
/**
 * The frequent sweep's look-back past REINDEX_MIN_AGE_MS: five 2-min ticks,
 * so a missed tick or two still sees each publish; anything older is the
 * daily sweep's.
 */
export const SWEEP_TICK_SPAN_MS = 10 * 60_000;
/**
 * The daily sweep's pdf thumbnail look-back: hosted installs can miss several
 * nightly runs, and a tick tail can miss a whole day.
 */
export const THUMB_SWEEP_SPAN_MS = 7 * DAY;

const LIVE_VIS = VisibilitySchema.options.map((v) => `'${v}'`).join(", ");
// The visibility list lets the (visibility, updated_at) partial live index
// serve the updated_at range, so a tick reads only its window's rows.
// page-read-ok: system the purge cron's statement; no caller
const sweepSql = (kind: "text" | "thumb") =>
  `select a.id, a.current_version as v from artifacts a
   join versions v on v.artifact_id = a.id and v.version = a.current_version
   where a.deleted_at is null and a.visibility in (${LIVE_VIS})
     and a.updated_at >= ?1 and a.updated_at < ?2 and ${
       kind === "text"
         ? "v.text_indexed = 0 and v.index_failed = 0 and case when v.slides = 1 then 'slides' else coalesce(v.format, a.format) end <> 'pdf'"
         : "v.thumb_failed = 0 and case when v.slides = 1 then 'slides' else coalesce(v.format, a.format) end = 'pdf' and coalesce(a.thumbnail_version, 0) < a.current_version"
     }
   order by a.updated_at limit ?3`;

/**
 * Safety net for lost enqueues (C3; publish and restore enqueue after the
 * response): re-enqueues, with the thumbnail job, live artifacts (oldest
 * first, up to REINDEX_BATCH per kind, past REINDEX_MIN_AGE_MS) whose
 * - current non-pdf version is still text_indexed = 0. Every enqueue carries
 *   the thumbnail job, so this also recovers a non-pdf thumbnail; a non-pdf
 *   version that is text_indexed got its thumbnail job, and a missing
 *   thumbnail there is the capture's own (logged) outcome.
 * - current pdf version has no thumbnail of it, with server thumbnails on (a
 *   pdf's text comes from its viewer, so text_indexed proves nothing).
 * `tick` (the hosted 2-min system job) looks back SWEEP_TICK_SPAN_MS; the
 * daily cron looks back without bound for text and THUMB_SWEEP_SPAN_MS for
 * pdf thumbnails. Versions the DO marked permanently failed (index_failed,
 * thumb_failed) are skipped, so they never hold the batch. Re-enqueueing a
 * job that did land is a no-op in the DO (same version; the thumbnail job
 * only moves forward). Logs one index_sweep line with counts when either is
 * non-zero.
 */
export async function sweepLostIndexJobs(
  env: Env,
  now: number,
  mode: "tick" | "daily",
): Promise<{ text: number; thumb: number }> {
  const hi = now - REINDEX_MIN_AGE_MS;
  const tickLo = hi - SWEEP_TICK_SPAN_MS;
  const pick = (kind: "text" | "thumb", lo: number) =>
    env.DB.prepare(sweepSql(kind))
      .bind(lo, hi, REINDEX_BATCH)
      .all<{ id: string; v: number }>()
      .then((r) => r.results);
  const [text, thumb] = await Promise.all([
    pick("text", mode === "tick" ? tickLo : 0),
    serverThumbnails(env)
      ? pick("thumb", mode === "tick" ? tickLo : now - THUMB_SWEEP_SPAN_MS)
      : [],
  ]);
  await Promise.all(
    [...text, ...thumb].map((r) => enqueueIndex(env, r.id, r.v, true)),
  );
  const counts = { text: text.length, thumb: thumb.length };
  if (counts.text || counts.thumb) logInfo("index_sweep", { mode, ...counts });
  return counts;
}

/** The daily cron's sweepLostIndexJobs; returns how many it re-enqueued. */
export async function reindexStale(env: Env, now: number): Promise<number> {
  const r = await sweepLostIndexJobs(env, now, "daily");
  return r.text + r.thumb;
}

// -------------------------------------------------------------------- purge

const PURGE_BATCH = 50;
/**
 * R2 delete calls per run. Each list is followed by one delete, and with
 * PURGE_BATCH artifacts and PURGE_KEYS_LISTED keys a run makes at most ~60 of
 * each, well under 1000 subrequests; this cap is a backstop.
 */
const PURGE_R2_DELETES = 600;
/** R2 keys listed per run: bounds cron CPU. */
const PURGE_KEYS_LISTED = 5000;
/** Delay before retrying a failed purge: 1, 2, 4 … days, at most 32 (the cron is daily). */
export const purgeBackoff = (attempts: number) =>
  // A minute of slack so the next daily run, a little early, still picks it up.
  2 ** Math.min(Math.max(attempts, 1) - 1, 5) * DAY - 60_000;
type PurgeBudget = { deletes: number; listed: number };
const canPurge = (b: PurgeBudget) => b.deletes > 0 && b.listed > 0;

/**
 * Hard-deletes artifacts soft-deleted more than softDeleteDays ago, at most
 * PURGE_BATCH per run, PURGE_R2_DELETES deletes and PURGE_KEYS_LISTED listed
 * keys; the rest wait for the next
 * run. Per artifact: R2 `files/{id}/` (restored versions share these keys) and
 * `thumbs/{id}.webp`, then DO storage, then the rows (versions/shares cascade).
 * Returns the number purged.
 */
export async function purgeDeleted(env: Env, now: number): Promise<number> {
  const cutoff = now - LIMITS.softDeleteDays * DAY;
  // Artifacts whose purge failed wait out their backoff and then queue behind
  // never-failed ones, so permanently failing ones can't fill every run's window.
  const { results } = await env.DB.prepare(
    `select id, rowid as rid, purge_attempts as attempts,
       ${sealedRaw()} as sealed from artifacts
     where deleted_at is not null and deleted_at < ?
       and (purge_after is null or purge_after <= ?)
     order by purge_attempts, deleted_at limit ?`,
  )
    .bind(cutoff, now, PURGE_BATCH)
    .all<{ id: string; rid: number; attempts: number; sealed: number }>();
  const budget: PurgeBudget = {
    deletes: PURGE_R2_DELETES,
    listed: PURGE_KEYS_LISTED,
  };
  let purged = 0;
  for (const { id, rid, attempts, sealed } of results) {
    if (!canPurge(budget)) break;
    try {
      if (await purgeOne(env, id, rid, !!sealed, cutoff, budget)) purged++;
    } catch (e) {
      // One bad artifact must not block the rest; it is retried after a backoff.
      logError("purge_failed", e, { artifactId: id });
      // Structured, for Workers Logs alerting: this one keeps failing.
      if (attempts + 1 >= 3)
        logWarn("purge_failing", undefined, { id, attempts: attempts + 1 });
      await env.DB.prepare(
        "update artifacts set purge_attempts = purge_attempts + 1, purge_after = ? where id = ?",
      )
        .bind(now + purgeBackoff(attempts + 1), id)
        .run()
        .catch(() => {});
    }
  }
  return purged;
}

/** True when fully purged; false when the R2 budget ran out first. */
async function purgeOne(
  env: Env,
  id: string,
  rid: number,
  sealed: boolean,
  cutoff: number,
  budget: PurgeBudget,
): Promise<boolean> {
  // Deleted keys vanish from the listing, so each page re-lists from the start.
  // 999 per page leaves room for the thumbnail in R2's 1000-key delete.
  for (;;) {
    if (!canPurge(budget)) return false;
    const page = await env.FILES.list({
      prefix: `files/${id}/`,
      limit: Math.min(999, budget.listed),
    });
    budget.listed -= page.objects.length;
    budget.deletes -= 1;
    const keys = page.objects.map((o) => o.key);
    if (!page.truncated) keys.push(`thumbs/${id}.webp`);
    await env.FILES.delete(keys);
    if (!page.truncated) break;
  }
  await destroyRuntime(env, id);
  // Memory leaves no trace in the audit log (#1499): a sealed page's purge
  // writes no row and drops the rows it had. `sealed` came with the page's
  // row (the purge listing, or purgeNow's read), so it costs no call here.
  await env.DB.batch([
    ...(sealed ? [dropAuditOfPage(env, id)] : []),
    env.DB.prepare("delete from artifact_search where rowid = ?").bind(rid),
    env.DB.prepare("delete from uploads where artifact_id = ?").bind(id),
    // #2508: the comment pictures' rows; their bytes sit under files/<id>/ and
    // went with the listing above, so the purge costs no extra call per artifact.
    env.DB.prepare("delete from comment_pictures where artifact_id = ?").bind(
      id,
    ),
    // #2536: drop slots on this page or pointing at asks homed on this page.
    env.DB.prepare(
      "delete from artifact_ask_slots where artifact_id = ? or home_artifact_id = ?",
    ).bind(id, id),
    env.DB.prepare(
      "delete from artifacts where id = ? and deleted_at is not null and deleted_at < ?",
    ).bind(id, cutoff),
    // The trash sweep's own row, only when this run removed it (#824), and
    // never for a sealed page.
    ...(sealed
      ? []
      : [
          audit(
            env,
            "artifact.purge",
            { type: "artifact", id },
            { kind: "system", id: null },
            { when: { sql: "changes() > 0", args: [] } },
          ),
        ]),
  ]);
  return true;
}

/**
 * Hard-deletes one artifact now, with its files and runtime (erasing a person
 * takes their seeded Welcome with them). True when it is gone.
 */
export async function purgeNow(env: Env, id: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `select rowid as rid, ${sealedRaw()} as sealed from artifacts where id = ?`,
  )
    .bind(id)
    .first<{ rid: number; sealed: number }>();
  if (!row) return true;
  const now = Date.now();
  await env.DB.prepare(
    "update artifacts set deleted_at = coalesce(deleted_at, ?1) where id = ?2",
  )
    .bind(now, id)
    .run();
  return purgeOne(env, id, row.rid, !!row.sealed, now + 1, {
    deletes: PURGE_R2_DELETES,
    listed: PURGE_KEYS_LISTED,
  });
}

async function destroyRuntime(env: Env, id: string): Promise<void> {
  await runtimeStub(env, id).destroy();
}
