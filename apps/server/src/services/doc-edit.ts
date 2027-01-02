// edit_doc (#1100, #4142): agent edits and tracked suggestions to a doc,
// through its room. The MCP tool and POST /api/v1/artifacts/:id/doc/ops both
// come here.
import {
  DOC_UNREADABLE_MESSAGE,
  isDocUnreadableError,
  type SuggestionItem,
} from "@oa/doc-schema";
import {
  DOCS_IMAGES_FLAG,
  type DocSaveVersionBody,
  type DocVersionResult,
  type EditDocBody,
  type EditDocResult,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  type Member,
} from "@oa/shared";
import {
  type Access,
  accessCtx,
  authorize,
  type Caller,
  callerOf,
  capOfCaller,
  planOfMember,
  planRefusal,
  suspendedMember,
} from "../auth/authz.js";
import {
  evalCan,
  evalCanSuggestAsCommenter,
} from "../auth/dafny-policy/runtime.js";
import { capsReads, isGuestRole } from "../auth/policy.js";
import { isViewOnly, planError } from "../billing/plan.js";
import type { Contributor } from "../docs/versions.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import { docImageExists } from "../page-reads/index.js";
import { agentFor } from "./agent-display.js";
import { type AgentAttr, viaKey } from "./agent-usage.js";
import {
  addThread,
  type CommentViewer,
  type CommentWho,
  deleteComment,
} from "./comments.js";
import { docsUnavailable } from "./doc-format.js";
import { docsCreationEnabled } from "./docs-available.js";

/** Who an edit counts as: the agent behind the credential, else the person. */
export function contributorFor(
  user: Member,
  agent: AgentAttr | null,
): Contributor {
  if (!agent) return { kind: "person", key: user.id, userId: user.id };
  const via = agent.via ? viaKey(agent.via) : agent.name;
  return {
    kind: "agent",
    key: `agent:${via}`,
    userId: user.id,
    agentName: agent.name,
    agentPublicName: agentFor(
      agent,
      agent.via ? viaKey(agent.via) : null,
      user,
      null,
    ).name,
    agentVersion: agent.version,
    ...(agent.hosted === true &&
    !agent.via &&
    agent.identity?.identityId === HOSTED_AI_IDENTITY_ID &&
    agent.identity.kind === HOSTED_AI_IDENTITY_KIND &&
    agent.version &&
    agent.version === agent.model
      ? { agentHosted: true as const }
      : {}),
    agentVia: agent.via ? viaKey(agent.via) : null,
  };
}

function clipSnippet(text: string, max = 160): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function suggestionSummaryBody(
  s: Pick<SuggestionItem, "kind" | "deletedText" | "insertedText" | "image">,
): string {
  if (s.image) {
    if (s.image.op === "insert")
      return `Suggested inserting image "${clipSnippet(s.image.label)}"`;
    if (s.image.op === "delete")
      return `Suggested deleting image "${clipSnippet(s.image.label)}"`;
    return `Suggested changing the caption of image "${clipSnippet(s.image.label)}" from "${clipSnippet(s.image.oldCaption)}" to "${clipSnippet(s.image.newCaption)}"`;
  }
  if (s.kind === "replace") {
    return `Suggested replacing "${clipSnippet(s.deletedText)}" with "${clipSnippet(s.insertedText)}"`;
  }
  if (s.kind === "insert") {
    return `Suggested inserting "${clipSnippet(s.insertedText)}"`;
  }
  return `Suggested deleting "${clipSnippet(s.deletedText)}"`;
}

/**
 * Throws 403 plan_required / plan_read_only when a billing plan lock is the
 * sole reason the caller cannot publish on this artifact.
 */
async function refusePlanLocked(
  env: Env,
  who: Caller,
  user: Member,
  id: string,
  access: Access,
): Promise<void> {
  const ctx = accessCtx(who, access);
  const direct = planRefusal(who, access.level, "publish", ctx);
  if (direct) throw direct;
  const memberLock = planOfMember(user)?.lock ?? null;
  const lock =
    who.kind === "user" &&
    (who.cap === "plan" || (!who.cap && isViewOnly(memberLock)))
      ? memberLock
      : null;
  if (lock && who.kind === "user" && !suspendedMember(user)) {
    const uncapped = await authorize(env, { ...who, cap: null }, id, "publish")
      .then(() => true)
      .catch(
        (e) =>
          e instanceof ApiError &&
          (e.code === "plan_read_only" || e.code === "plan_required"),
      );
    if (uncapped) throw planError(lock);
  }
}

const IMAGE_REF_RE = /oa-doc-image:\/\/([\w-]*)/g;

/** Every `oa-doc-image://<id>` an op's Markdown names (an empty id included). */
function imageRefs(ops: unknown): string[] {
  const out = new Set<string>();
  if (!Array.isArray(ops)) return [];
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    for (const key of ["markdown", "with"] as const) {
      const v = (op as Record<string, unknown>)[key];
      if (typeof v !== "string") continue;
      for (const m of v.matchAll(IMAGE_REF_RE)) out.add(m[1] ?? "");
    }
  }
  return [...out];
}

/**
 * Image blocks in edit_doc (#4400 S3): Markdown `![alt](oa-doc-image://<id>)`
 * (then an optional `*caption*` line). Refused, nothing applied, when
 * `docs.images` is off or an id was not uploaded to this artifact.
 */
async function checkImageOps(
  env: Env,
  who: Caller,
  id: string,
  ops: unknown,
  exec?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const refs = imageRefs(ops);
  if (refs.length === 0) return;
  const flags = await runtimeFlags(env, flagUserOf(who), exec, {
    allowStale: false,
  });
  if (!flags[DOCS_IMAGES_FLAG]) {
    throw new ApiError(
      "bad_request",
      "Images in docs are not enabled on this instance, so image blocks (oa-doc-image://) cannot be edited in.",
      { path: "ops", reason: "images_disabled" },
    );
  }
  for (const imageId of refs) {
    if (!imageId || !(await docImageExists(env, id, imageId))) {
      throw new ApiError(
        "bad_request",
        `Image ${imageId || "(no id)"} was not uploaded to this doc. Upload it to this doc first, then reference it as ![alt](oa-doc-image://<imageId>).`,
        { path: "ops", reason: "image_not_found", imageId },
      );
    }
  }
}

/**
 * Authorizes `editDoc`:
 * - `suggest: true`: allows Owner, Editor, and explicit non-guest Commenter
 *   (`role: "commenter"`, never inherited public/team/space viewer comment
 *   access) when comments are enabled. Viewers, capped guests, and commenters
 *   with comments disabled get 403.
 * - `suggest: false` / omitted: requires `publish` (Owner / Editor). Explicit
 *   Commenters with comments enabled get 403 telling them to pass
 *   `suggest: true`; Viewers keep 404 unchanged.
 */
export async function authorizeDocEdit(
  env: Env,
  who: Caller,
  user: Member,
  id: string,
  suggestMode: boolean,
  _exec?: Pick<ExecutionContext, "waitUntil">,
): Promise<Access> {
  const access = await authorize(env, who, id, "view");
  const ctx = accessCtx(who, access);
  const canEdit = evalCan(access.level, "publish", ctx);
  const isExplicitCommenter = evalCanSuggestAsCommenter(
    user,
    ctx,
    evalCan(access.level, "comments.write", ctx),
  );

  if (suggestMode) {
    if (canEdit) return access;
    if (isExplicitCommenter && access.artifact.comments === 1) return access;
    await refusePlanLocked(env, who, user, id, access);
    if (isExplicitCommenter && access.artifact.comments !== 1) {
      throw new ApiError(
        "forbidden",
        "Comments are off for this doc. Suggesting requires edit access or comments enabled.",
      );
    }
    throw new ApiError(
      "forbidden",
      "Suggesting edits requires editor or commenter access.",
    );
  }

  if (canEdit) return access;
  await refusePlanLocked(env, who, user, id, access);
  if (isExplicitCommenter && access.artifact.comments === 1) {
    throw new ApiError(
      "forbidden",
      "Commenters can only make tracked suggestions. Pass suggest: true to propose changes.",
    );
  }
  throw new ApiError("not_found", "Not found");
}

/**
 * Applies `body.ops` to doc `id`. Direct edits need publish access (Owner /
 * Editor); `suggest: true` also allows explicit Commenters and writes tracked
 * suggestion marks plus paired Comments sidebar threads. Refused, nothing
 * applied: not a doc, stale expectedVersion, or any doc-ops error.
 */
export async function editDoc(
  env: Env,
  user: Member,
  agent: AgentAttr | null,
  id: string,
  body: EditDocBody,
  exec?: Pick<ExecutionContext, "waitUntil">,
  preauthorized?: Access,
): Promise<EditDocResult> {
  const who = callerOf(user);
  const suggestMode = body.suggest === true;
  const access =
    preauthorized ??
    (await authorizeDocEdit(env, who, user, id, suggestMode, exec));
  const { artifact } = access;
  if (artifact.doc !== 1)
    throw new ApiError(
      "bad_request",
      "This artifact is not a doc. edit_doc changes docs only; publish a new version of other artifacts with publish_artifact.",
      { path: "id", reason: "not_a_doc" },
    );
  if (!(await docsCreationEnabled(env, user))) throw docsUnavailable();
  if (
    body.expectedVersion !== undefined &&
    body.expectedVersion !== artifact.currentVersion
  )
    throw new ApiError(
      "version_conflict",
      `Version ${artifact.currentVersion} is current. Read it with get_artifact and apply your change to it.`,
      { currentVersion: artifact.currentVersion },
    );
  await checkImageOps(env, who, id, body.ops, exec);
  const room = await docRoom(env, user, id, access);
  const by = contributorFor(user, agent);
  const authorName = agent?.name || user.name || user.email || undefined;
  const r = await room.applyOps({
    ops: body.ops,
    by,
    flagUser: flagUserOf(who),
    ...(suggestMode
      ? {
          suggest: true,
          ...(authorName ? { authorName } : {}),
        }
      : {}),
  });
  if (!r.ok) {
    const { code, message, ...rest } = r.error;
    if (code === "rate_limited") throw new ApiError("rate_limited", message);
    if (code === "feature_disabled") {
      throw new ApiError("forbidden", message, {
        path: "suggest",
        reason: "feature_disabled",
      });
    }
    if (code === "doc_unreadable") {
      throw new ApiError("conflict", message, {
        path: "doc",
        reason: "doc_unreadable",
        ...rest,
      });
    }
    throw new ApiError(
      code === "doc_too_large" ? "too_large" : "bad_request",
      message,
      { path: "ops", reason: code, ...rest },
    );
  }
  if (!suggestMode) {
    return {
      id,
      version: r.version,
      bytes: r.bytes,
      applied: r.applied,
      ...(r.savedVersion === undefined ? {} : { savedVersion: r.savedVersion }),
      changes: r.changes,
    };
  }
  const threadIds: string[] = [];
  if (artifact.comments === 1 && r.suggestions && r.suggestions.length > 0) {
    const ctx = accessCtx(who, access);
    const commentWho: CommentWho = {
      kind: "user",
      id: user.id,
      agent,
    };
    const viewer: CommentViewer = {
      agent: agent ?? null,
      userId: user.id,
      short: null,
      guest: isGuestRole(user.role),
      capped: capsReads(capOfCaller(who)),
      moderator: evalCan(access.level, "comments.moderate", ctx),
    };
    const createdThreads: { threadId: string; commentId: string }[] = [];
    try {
      for (const s of r.suggestions) {
        const thread = await addThread(
          env,
          artifact,
          commentWho,
          viewer,
          {
            anchor: { kind: "note", suggestionId: s.suggestionId },
            body: suggestionSummaryBody(s),
            notifyPageAgent: false,
          },
          {
            moderator: viewer.moderator === true,
            after: {
              version: artifact.currentVersion,
              ...(exec ? { ctx: exec } : {}),
            },
            onThreadWritten: (threadId, commentId) => {
              createdThreads.push({ threadId, commentId });
            },
          },
        );
        threadIds.push(thread.id);
      }
    } catch (e) {
      const createdSuggestionIds = r.suggestionIds ?? [];
      logError("doc_suggest_comment_failed", e, {
        artifactId: id,
        suggestionIds: createdSuggestionIds.join(","),
      });
      if (createdSuggestionIds.length > 0) {
        try {
          await room.rollbackSuggestions(createdSuggestionIds);
        } catch (rollbackErr) {
          logError("doc_suggest_rollback_failed", rollbackErr, {
            artifactId: id,
            suggestionIds: createdSuggestionIds.join(","),
          });
        }
      }
      for (const created of createdThreads) {
        await deleteComment(
          env,
          id,
          created.threadId,
          created.commentId,
          commentWho,
          true,
        ).catch((cleanupErr) =>
          logError("doc_suggest_thread_rollback_failed", cleanupErr, {
            artifactId: id,
            threadId: created.threadId,
          }),
        );
      }
      throw new ApiError(
        "internal",
        "Failed to create paired suggestion thread; suggested changes were rolled back.",
      );
    }
  }
  return {
    ok: true,
    id,
    version: r.version,
    bytes: r.bytes,
    applied: r.applied,
    changes: r.changes,
    suggested: true,
    suggestionIds: r.suggestionIds ?? [],
    threadIds,
  };
}

/** The doc `id` the caller may edit, with its room; refuses the rest like editDoc. */
async function docRoom(
  env: Env,
  user: Member,
  id: string,
  preauthorized?: Access,
) {
  const { artifact } =
    preauthorized ?? (await authorize(env, callerOf(user), id, "publish"));
  if (artifact.doc !== 1)
    throw new ApiError("bad_request", "This artifact is not a doc.", {
      path: "id",
      reason: "not_a_doc",
    });
  if (!(await docsCreationEnabled(env, user))) throw docsUnavailable();
  const rooms = env.DOC_ROOM;
  if (!rooms)
    throw new ApiError("storage_unavailable", "Doc rooms are unavailable");
  return rooms.get(rooms.idFromName(id));
}

/** A room answer over the shared edit limit (edit_doc, save, restore) is 429. */
function limited(
  r: DocVersionResult | { rateLimited: true },
): DocVersionResult {
  if ("rateLimited" in r)
    throw new ApiError(
      "rate_limited",
      "Too many edits; try again in a minute.",
    );
  return { version: r.version };
}

function roomError(e: unknown): never {
  const m = e instanceof Error ? e.message : String(e);
  if (m.includes("version_not_found") || m.includes("bad_version"))
    throw new ApiError("not_found", "No such version");
  if (m.includes("bad_version_name"))
    throw new ApiError(
      "bad_request",
      "The version name must be 1 to 100 characters.",
      {
        path: "name",
        reason: "bad_version_name",
      },
    );
  if (m.includes("doc_too_large"))
    throw new ApiError("too_large", "That version is too large to restore.", {
      reason: "doc_too_large",
    });
  if (isDocUnreadableError(e) || m.includes(DOC_UNREADABLE_MESSAGE))
    throw new ApiError("conflict", DOC_UNREADABLE_MESSAGE, {
      path: "doc",
      reason: "doc_unreadable",
      ...(isDocUnreadableError(e) ? { diagnostic: e.diagnostic } : {}),
    });
  throw e;
}

/** Save the room's current state as a named version ("Version {n}" without a name). */
export async function saveDocVersion(
  env: Env,
  user: Member,
  agent: AgentAttr | null,
  id: string,
  body: DocSaveVersionBody,
): Promise<DocVersionResult> {
  const room = await docRoom(env, user, id);
  const by = contributorFor(user, agent);
  try {
    const r = await room.saveVersion({
      ...(body.name === undefined ? {} : { name: body.name }),
      by,
    });
    return limited(r);
  } catch (e) {
    return roomError(e);
  }
}

/** Restore version `v` through the room: unsaved edits saved, one live edit, "Restored v{v}". */
export async function restoreDocVersion(
  env: Env,
  user: Member,
  agent: AgentAttr | null,
  id: string,
  v: number,
): Promise<DocVersionResult> {
  const room = await docRoom(env, user, id);
  try {
    return limited(
      await room.restore({ version: v, by: contributorFor(user, agent) }),
    );
  } catch (e) {
    return roomError(e);
  }
}
