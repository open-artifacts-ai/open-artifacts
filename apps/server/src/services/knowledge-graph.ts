import {
  type ArtifactBacklinksResponse,
  type ArtifactEntitiesResponse,
  type ArtifactEntityItem,
  type EntityKind,
  type EntityTimelineKind,
  type EntityTimelineResponse,
  type KgAutoExtractRule,
  type KgAutoExtractScopeKind,
  KNOWLEDGE_GRAPH_FLAG,
  type LineageLinkItem,
  type LinkArtifactInput,
  type ListEntitiesResponse,
  type TagEntityInput,
} from "@oa/shared";
import {
  authorize,
  type Caller,
  capOfCaller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { capsReads, isGuestRole, orgCan } from "../auth/policy.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import {
  cleanupArtifactGraph as cleanupArtifactGraphRaw,
  getArtifactBacklinks as getArtifactBacklinksRaw,
  getArtifactEntities as getArtifactEntitiesRaw,
  getEntityTimeline as getEntityTimelineRaw,
  getKgAutoExtractRule as getKgAutoExtractRuleRaw,
  indexArtifactGraph as indexArtifactGraphRaw,
  indexCommentGraph as indexCommentGraphRaw,
  linkSupersedesDecision as linkSupersedesDecisionRaw,
  listEntities as listEntitiesRaw,
  removeCommentGraph as removeCommentGraphRaw,
  reviewArtifactEntity as reviewArtifactEntityRaw,
  setKgAutoExtractRule as setKgAutoExtractRuleRaw,
  tagArtifactEntity as tagArtifactEntityRaw,
  unlinkSupersedesDecision as unlinkSupersedesDecisionRaw,
  untagArtifactEntity as untagArtifactEntityRaw,
} from "../page-reads/index.js";
import { openFolder } from "./folder-access.js";

const notFound = () => new ApiError("not_found", "Not found");

/**
 * Evaluates the `knowledge.graph` Quonfig flag for `caller` (or anonymous for
 * background hooks), requesting only that key. Fail closed: returns `false`
 * unless explicitly enabled. Zero DB queries when off.
 */
export async function knowledgeGraphEnabled(
  env: Env,
  caller: Caller = { kind: "anonymous" },
  fresh = false,
): Promise<boolean> {
  const flags = await runtimeFlags(env, flagUserOf(caller), undefined, {
    only: [KNOWLEDGE_GRAPH_FLAG],
    ...(fresh ? { allowStale: false } : {}),
  });
  return flags[KNOWLEDGE_GRAPH_FLAG] === true;
}

async function requireGraphEnabled(env: Env, caller: Caller): Promise<void> {
  if (!(await knowledgeGraphEnabled(env, caller))) {
    throw new ApiError(
      "not_found",
      "Knowledge graph is not enabled on this instance.",
    );
  }
}

export async function getBacklinks(
  env: Env,
  caller: Caller,
  artifactId: string,
  opts?: { limit?: number; cursor?: string },
): Promise<ArtifactBacklinksResponse> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, artifactId, "view");
  return getArtifactBacklinksRaw(env, caller, artifactId, opts);
}

export async function createSupersedesLink(
  env: Env,
  caller: Caller,
  sourceArtifactId: string,
  input: LinkArtifactInput,
): Promise<LineageLinkItem> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, sourceArtifactId, "publish");
  return linkSupersedesDecisionRaw(env, caller, sourceArtifactId, input);
}

export async function removeSupersedesLink(
  env: Env,
  caller: Caller,
  sourceArtifactId: string,
  targetArtifactId: string,
): Promise<void> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, sourceArtifactId, "publish");
  await unlinkSupersedesDecisionRaw(
    env,
    caller,
    sourceArtifactId,
    targetArtifactId,
  );
}

export async function getEntitiesForArtifact(
  env: Env,
  caller: Caller,
  artifactId: string,
  opts?: { includeSuggested?: boolean; includeDismissed?: boolean },
): Promise<ArtifactEntitiesResponse> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, artifactId, "view");
  // Suggested/dismissed entity rows are editor-only; read-only viewers see confirmed only.
  let canEdit = false;
  if (opts?.includeSuggested || opts?.includeDismissed) {
    try {
      await authorize(env, caller, artifactId, "publish");
      canEdit = true;
    } catch (e) {
      if (
        e instanceof ApiError &&
        (e.code === "forbidden" || e.code === "not_found")
      ) {
        canEdit = false;
      } else {
        throw e;
      }
    }
  }
  return getArtifactEntitiesRaw(env, caller, artifactId, {
    includeSuggested: canEdit && !!opts?.includeSuggested,
    includeDismissed: canEdit && !!opts?.includeDismissed,
  });
}

export async function tagEntityOnArtifact(
  env: Env,
  caller: Caller,
  artifactId: string,
  input: TagEntityInput,
): Promise<ArtifactEntityItem> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, artifactId, "publish");
  return tagArtifactEntityRaw(env, caller, artifactId, input);
}

export async function reviewEntityOnArtifact(
  env: Env,
  caller: Caller,
  artifactId: string,
  entityId: string,
  status: "confirmed" | "dismissed",
): Promise<ArtifactEntityItem> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, artifactId, "publish");
  return reviewArtifactEntityRaw(env, caller, artifactId, entityId, status);
}

export async function untagEntityOnArtifact(
  env: Env,
  caller: Caller,
  artifactId: string,
  entityId: string,
): Promise<void> {
  await requireGraphEnabled(env, caller);
  await authorize(env, caller, artifactId, "publish");
  await untagArtifactEntityRaw(env, caller, artifactId, entityId);
}

export async function listGraphEntities(
  env: Env,
  caller: Caller,
  opts?: { kind?: EntityKind; q?: string; limit?: number; cursor?: string },
): Promise<ListEntitiesResponse> {
  await requireGraphEnabled(env, caller);
  return listEntitiesRaw(env, caller, opts);
}

export async function readEntityTimeline(
  env: Env,
  caller: Caller,
  entityRef: string,
  opts?: {
    kinds?: EntityTimelineKind[];
    since?: string;
    before?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<EntityTimelineResponse> {
  await requireGraphEnabled(env, caller);
  return getEntityTimelineRaw(env, caller, entityRef, opts);
}

export async function authorizeRuleScope(
  env: Env,
  caller: Caller,
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
  write: boolean,
): Promise<void> {
  if (caller.kind !== "user") throw notFound();
  const suspended = suspendedMember(caller.user);
  const cap = capOfCaller(caller);
  if (scopeKind === "folder") {
    const access = await openFolder(env, caller, scopeId, {
      excludeMemory: true,
    });
    if (
      write &&
      !evalCan(access.level, "publish", {
        cap,
        personal: access.personal,
        anonymous: false,
        dataWriters: "viewers",
        plan: planOfMember(caller.user)?.lock?.mode ?? null,
        suspended,
      })
    ) {
      throw new ApiError("forbidden", "You need edit access to this folder.");
    }
    return;
  }
  // Channel scope rules are non-guest, non-read-capped member readable; admin/owner writable.
  if (isGuestRole(caller.user.role) || capsReads(cap)) throw notFound();
  if (
    write &&
    !orgCan(caller.user, "settings.manage", {
      cap,
      suspended,
    })
  ) {
    throw notFound();
  }
}

export async function readAutoExtractRule(
  env: Env,
  caller: Caller,
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
): Promise<KgAutoExtractRule> {
  await requireGraphEnabled(env, caller);
  await authorizeRuleScope(env, caller, scopeKind, scopeId, false);
  return getKgAutoExtractRuleRaw(env, scopeKind, scopeId);
}

export async function updateAutoExtractRule(
  env: Env,
  caller: Caller,
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
  enabled: boolean,
): Promise<KgAutoExtractRule> {
  await requireGraphEnabled(env, caller);
  await authorizeRuleScope(env, caller, scopeKind, scopeId, true);
  return setKgAutoExtractRuleRaw(env, caller, scopeKind, scopeId, enabled);
}

// ------------------------------------------------------------ best-effort hooks

/**
 * Safely runs artifact graph indexing when `knowledge.graph` is ON.
 * Zero DB queries when OFF. Never throws so publishing/indexing never fails.
 */
export async function maybeIndexArtifactGraph(
  env: Env,
  artifactId: string,
  opts?: { bodyText?: string; linkText?: string; version?: number },
): Promise<void> {
  try {
    if (!(await knowledgeGraphEnabled(env))) return;
    await indexArtifactGraphRaw(env, artifactId, opts);
  } catch (e) {
    logError("kg_index_artifact_failed", e, { artifactId });
  }
}

/**
 * Safely runs comment graph indexing when `knowledge.graph` is ON.
 * Zero DB queries when OFF. Never throws.
 */
export async function maybeIndexCommentGraph(
  env: Env,
  input: {
    artifactId: string;
    threadId: string;
    commentId: string;
    body: string;
    authorUserId?: string | null;
    authorEmail?: string | null;
    authorName?: string | null;
  },
): Promise<void> {
  try {
    if (!(await knowledgeGraphEnabled(env))) return;
    let authorEmail = input.authorEmail;
    let authorName = input.authorName;
    if (!authorEmail && input.authorUserId) {
      const row = await env.DB.prepare(
        "select email, coalesce(display_name, name) as name from users where id = ?1 limit 1",
      )
        .bind(input.authorUserId)
        .first<{ email: string; name: string | null }>();
      if (row) {
        authorEmail = row.email;
        authorName = authorName ?? row.name;
      }
    }
    await indexCommentGraphRaw(env, {
      artifactId: input.artifactId,
      threadId: input.threadId,
      commentId: input.commentId,
      body: input.body,
      authorEmail,
      authorName,
    });
  } catch (e) {
    logError("kg_index_comment_failed", e, {
      artifactId: input.artifactId,
      commentId: input.commentId,
    });
  }
}

/** Safely deletes a comment's graph links when `knowledge.graph` is ON. */
export async function maybeRemoveCommentGraph(
  env: Env,
  artifactId: string,
  commentId: string,
): Promise<void> {
  try {
    if (!(await knowledgeGraphEnabled(env))) return;
    await removeCommentGraphRaw(env, artifactId, commentId);
  } catch (e) {
    logError("kg_remove_comment_failed", e, { artifactId, commentId });
  }
}

/**
 * Safely cleans up an artifact's graph rows on trash/archive when `knowledge.graph` is ON.
 * Pass `preserveManual: true` on soft-delete/archive to keep human lineage, explicit,
 * and dismissed rows intact for restore/unarchive.
 */
export async function maybeCleanupArtifactGraph(
  env: Env,
  artifactId: string,
  opts?: { preserveManual?: boolean },
): Promise<void> {
  try {
    if (!(await knowledgeGraphEnabled(env))) return;
    await cleanupArtifactGraphRaw(env, artifactId, opts);
  } catch (e) {
    logError("kg_cleanup_artifact_failed", e, { artifactId });
  }
}

/**
 * Safely schedules a full re-index on unarchive when `knowledge.graph` is ON
 * so body-extracted `artifact_ref` backlinks rebuild from R2 cleanly.
 */
export async function maybeReindexArtifactGraph(
  env: Env,
  artifactId: string,
  version: number,
): Promise<void> {
  try {
    if (!(await knowledgeGraphEnabled(env))) return;
    const { enqueueIndex } = await import("./artifacts.js");
    await enqueueIndex(env, artifactId, version);
  } catch (e) {
    logError("kg_reindex_artifact_failed", e, { artifactId, version });
  }
}
