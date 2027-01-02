import {
  type AssistantCreditDenial,
  COMMENT_BODY_MAX,
  COMMENT_DELETED_BODY,
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiAskInput,
  type HostedAiAskResult,
  type HostedAiDraftInput,
  type HostedAiDraftResult,
  type Member,
} from "@oa/shared";
import {
  callerOf,
  canCtx,
  capOfCaller,
  meetsLevel,
  planOfMember,
  publishTarget,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { capsReads } from "../auth/policy.js";
import { billingOn, requireTeamPlan } from "../billing/plan.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  authorizePage,
  broadcastAiStatus,
  enqueueHostedAiCommentReply,
  folderTarget,
  isUnifyMarkdownEnabled,
  mintHostedAiJobCaller,
  type PageProof,
  type RequestCaller,
  titleIsOwn,
} from "../page-reads/index.js";
import { getSummary, publish } from "../services/artifacts.js";
import {
  addReply,
  addThread,
  type CommentViewer,
  type CommentWho,
  listThread,
} from "../services/comments.js";
import { requireSpaces } from "../services/spaces.js";
import { type BusPeerMessage, busCaller } from "./bus.js";
import { isEligibleForHostedAi } from "./eligibility.js";
import { hostedAiAgentAttr, isHostedAiEnabled } from "./identity.js";
import { privateThreadContext } from "./library-thread.js";
import {
  type HostedAiStatusUpdate,
  runHostedAiTurn,
  SYNC_HTTP_MAX_STEPS,
  SYNC_HTTP_MAX_TOOL_CALLS,
  SYNC_HTTP_TOKEN_BUDGET,
  SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
} from "./loop.js";
import { memberCreditsEnabled } from "./member-credits.js";
import type { HostedAiMeter } from "./meter-types.js";
import { isQuietUpdate } from "./quiet-update.js";
import { type HostedAiToolSideEffects, wrapUntrustedContent } from "./tools.js";

/** Optional test-only callback sink for observing waitUntil tasks without storing Promises in module scope. */
let taskObserver: ((task: Promise<unknown>) => void) | null = null;

/** Sets a test-only observer invoked whenever a hosted AI background task is scheduled. */
export function setHostedAiTaskObserver(
  observer: ((task: Promise<unknown>) => void) | null,
): void {
  taskObserver = observer;
}

/** Registers an async hosted-AI background task with waitUntil (never caches Promises at module scope). */
export function trackHostedAiTask(
  task: Promise<unknown>,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): void {
  const tracked = task.catch((err) => {
    logWarn("hosted_ai_background_task_failed", err);
  });
  ctx?.waitUntil(tracked);
  taskObserver?.(tracked);
}

function clipCommentBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "I couldn't finish this request. Please try again.";
  return trimmed.length <= COMMENT_BODY_MAX
    ? trimmed
    : `${trimmed.slice(0, COMMENT_BODY_MAX - 1)}…`;
}

function deriveDraftTitle(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const cleaned = firstLine.replace(/^#+\s*/, "").trim();
  if (!cleaned) return "Untitled Draft";
  return cleaned.length <= 80 ? cleaned : `${cleaned.slice(0, 77).trim()}...`;
}

// #5948: a page shared while the turn ran gets none of what the private
// conversation informed.
async function replyFor(
  library: { stillPrivate: () => Promise<boolean> } | null,
  reply: string,
) {
  return !library || (await library.stillPrivate())
    ? reply
    : "Who can see this page changed while I was answering. Ask again.";
}

// Read exactly the active thread through the agent view. A later comment can
// already be present when a queued job starts. Never turn it into this request.
async function threadContext(args: {
  env: Env;
  user: Member;
  caller: RequestCaller;
  artifactId: string;
  threadId: string;
  commentId?: string;
  model?: string;
  prompt: string;
  onOwnTrigger?: (id: string, body: string) => void;
}): Promise<{ lines: string[]; untrusted: boolean }> {
  const { env, user, caller, artifactId, threadId, commentId, prompt } = args;
  const proof = await authorizePage(env, caller, artifactId, "comments.read");
  if (proof.artifact.comments !== 1)
    throw new ApiError("comments_off", "Comments are off for this page.");
  const viewer: CommentViewer = {
    userId: user.id,
    short: null,
    agent: hostedAiAgentAttr(args.model),
    caller,
    capped: capsReads(capOfCaller(caller)),
    guest: false,
    moderator: evalCan(
      proof.level,
      "comments.moderate",
      canCtx(caller, proof.artifact),
    ),
  };
  const { threads } = await listThread(
    env,
    artifactId,
    viewer,
    threadId,
    undefined,
    { skipBus: true },
  );
  const thread = threads[0];
  if (!thread) throw new ApiError("not_found", "Thread unavailable.");
  const comments = thread.comments;
  let end = comments.length;
  if (commentId) {
    end = comments.findIndex((c) => c.id === commentId);
    if (
      end < 0 ||
      (comments[end].body === COMMENT_DELETED_BODY && !comments[end].typed)
    )
      throw new ApiError("not_found", "Comment unavailable.");
    const trigger = comments[end];
    if (trigger.typed && trigger.author.kind === "user" && trigger.author.me)
      args.onOwnTrigger?.(trigger.id, trigger.body);
  } else {
    // Older queued jobs did not store their triggering comment ID.
    for (let i = comments.length - 1; i >= 0; i--) {
      const c = comments[i];
      if (c.author.kind === "user" && c.author.me && c.body === prompt) {
        end = i;
        break;
      }
    }
  }
  const recent = comments.slice(Math.max(0, end - 6), end).map((c) => ({
    id: c.id,
    author: c.author.name,
    kind: c.author.kind,
    me: c.author.me,
    typed: c.typed,
    body: c.body.slice(0, 1200),
    truncated: c.body.length > 1200,
  }));
  // Replies cannot replace the anchor validated and stamped at thread creation.
  const { anchor } = thread;
  // Page text in an anchor is a read, even when the member owns the page.
  // Slide and suggestion IDs can also come from page content.
  const metadataOnly =
    (anchor.kind === "note" && Object.keys(anchor).length === 1) ||
    anchor.kind === "pin" ||
    (anchor.kind === "drawing" && anchor.quote === undefined);
  const lines = [
    "Your final text posts once in this thread. Use list_comments with this thread ID if more context is needed.",
    "Invoking user: " +
      wrapUntrustedContent("user_name", user.name || user.handle || "Member"),
    "Thread anchor: " +
      wrapUntrustedContent("thread_anchor", JSON.stringify(anchor)),
    ...(recent.length
      ? [
          "Prior comments, oldest first: " +
            wrapUntrustedContent("thread_history", JSON.stringify(recent)),
        ]
      : []),
  ];
  return {
    lines,
    // Only the user's own typed words, on a page only they could have titled,
    // are theirs.
    untrusted:
      !metadataOnly ||
      recent.some((c) => !(c.me && c.typed)) ||
      !(await titleIsOwn(env, user, proof.artifact.id)),
  };
}

/**
 * Live Docs "Ask Agent" / artifact AI invocation (`POST /api/v1/artifacts/:id/ai/ask`).
 * Creates or replies in a thread with the user's prompt, runs the bounded Workers AI
 * loop under the invoking user's real ACLs, emits live status on `/events`, and ensures
 * an attributed reply comment is posted in the thread.
 */
export async function runHostedAiAsk(args: {
  env: Env;
  user: Member;
  caller: RequestCaller;
  proof: PageProof<"comments.write">;
  input: HostedAiAskInput;
  interactive?: boolean;
  exec?: Pick<ExecutionContext, "waitUntil">;
  meter?: HostedAiMeter | null;
  now?: () => number;
}): Promise<HostedAiAskResult> {
  const { env, user, caller, proof, input, exec, meter, now } = args;
  if (!isEligibleForHostedAi(env, user)) {
    throw new ApiError(
      "forbidden",
      "Only team members can invoke @Assistant here.",
    );
  }
  const artifact = proof.artifact;
  if (artifact.comments !== 1) {
    throw new ApiError("comments_off", "Comments are off for this page.");
  }

  const moderator = evalCan(
    proof.level,
    "comments.moderate",
    canCtx(caller, artifact),
  );
  const userViewer: CommentViewer = {
    userId: user.id,
    short: null,
    guest: false,
    capped: capsReads(capOfCaller(caller)),
    moderator,
    caller,
    owner: meetsLevel(proof.level, "owner"),
  };
  const userWho: CommentWho = {
    kind: "user",
    id: user.id,
    agent: null,
    typed: args.interactive === true,
  };
  const after = {
    version: artifact.currentVersion,
    ...(exec ? { ctx: exec } : {}),
  };

  // Record the user's prompt in the thread.
  let threadId = input.threadId;
  let commentId: string | undefined;
  if (threadId) {
    const trigger = await addReply(
      env,
      artifact.id,
      threadId,
      userWho,
      userViewer,
      input.prompt,
      {},
      { moderator, after },
    );
    commentId = trigger.id;
  } else {
    const created = await addThread(
      env,
      artifact,
      userWho,
      userViewer,
      {
        anchor: input.anchor ?? { kind: "note" },
        body: input.prompt,
        notifyPageAgent: false,
      },
      { moderator, after },
    );
    threadId = created.id;
    commentId = created.comments[0]?.id;
  }

  const context = await threadContext({
    env,
    user,
    caller,
    artifactId: artifact.id,
    threadId,
    commentId,
    model: input.model,
    prompt: input.prompt,
  });
  // #5948: only the member's own typed request, on a page only they read.
  const library =
    args.interactive === true
      ? await privateThreadContext(env, user, artifact.id, input.prompt)
      : null;
  const turn = await runHostedAiTurn({
    env,
    user,
    caller,
    prompt: input.prompt,
    model: input.model,
    untrustedContext: context.untrusted || !!library,
    allowBus: args.interactive === true,
    ...(library ? { privateThread: library } : {}),
    entryPoint: "doc_ask",
    exec,
    artifactId: artifact.id,
    imagePage: artifact.format === "image",
    triggerId: commentId,
    threadId,
    meter,
    now,
    maxToolCalls: SYNC_HTTP_MAX_TOOL_CALLS,
    maxSteps: SYNC_HTTP_MAX_STEPS,
    wallClockBudgetMs: SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
    tokenBudget: SYNC_HTTP_TOKEN_BUDGET,
    contextLines: [
      `- Target page ID: ${artifact.id}`,
      `- Target page title: ${wrapUntrustedContent("page_title", artifact.title)}`,
      `- Target page format: ${artifact.format}`,
      `- Active comment thread ID: ${threadId}`,
      ...context.lines,
      ...(library?.lines ?? []),
      "Read the selection in context. Suggest edits to existing prose with suggest:true. Draft directly in an empty Doc, and omit suggest when deleting or replacing tables by tableIndex.",
    ],
    onStatus: (status) => broadcastAiStatus(env, proof, status),
  });

  // Ensure an attributed reply exists in this thread if the model didn't already post one via `add_comment`.
  const postedInThread = turn.effects.postedComments.find(
    (c) => c.artifactId === artifact.id && c.threadId === threadId,
  );
  let replyCommentId = postedInThread?.commentId;
  // Checked once, right before anything is posted or returned.
  const replyText = await replyFor(library, turn.reply);
  if (!replyCommentId) {
    const agentAttr = hostedAiAgentAttr(turn.model);
    const agentWho: CommentWho = {
      kind: "user",
      id: user.id,
      agent: agentAttr,
    };
    const agentViewer: CommentViewer = {
      ...userViewer,
      agent: agentAttr,
    };
    const reply = await addReply(
      env,
      artifact.id,
      threadId,
      agentWho,
      agentViewer,
      clipCommentBody(replyText),
      {},
      { moderator, after },
    );
    replyCommentId = reply.id;
  }

  return {
    threadId,
    ...(replyCommentId ? { commentId: replyCommentId } : {}),
    reply: replyText,
    model: turn.model,
    attribution: turn.attribution,
    steps: turn.steps,
    stoppedReason: turn.stoppedReason,
    toolCalls: turn.toolCalls,
    usage: turn.usage,
    ...(turn.connectorTrace ? { connectorTrace: turn.connectorTrace } : {}),
    ...(turn.connectorPrompt ? { connectorPrompt: turn.connectorPrompt } : {}),
    ...(turn.payer === "byok" || turn.payer === "oa_fallback"
      ? {
          payer: turn.payer,
          ...(turn.fallbackReason
            ? { fallbackReason: turn.fallbackReason }
            : {}),
        }
      : {}),
  };
}

/**
 * "Draft with AI" endpoint (`POST /api/v1/ai/draft`): runs the bounded Workers AI
 * loop under the invoking user's permissions and guarantees a v1 page attributed
 * to `Hosted · DeepSeek v4.1 Flash`.
 */
export async function runHostedAiDraft(args: {
  env: Env;
  user: Member;
  caller: RequestCaller;
  input: HostedAiDraftInput;
  exec?: Pick<ExecutionContext, "waitUntil">;
  meter?: HostedAiMeter | null;
  now?: () => number;
}): Promise<HostedAiDraftResult> {
  const { env, user, caller, input, exec, meter, now } = args;
  if (!isEligibleForHostedAi(env, user)) {
    throw new ApiError(
      "forbidden",
      "Only team members can draft with @Assistant.",
    );
  }
  // Check explicit destinations before spending credits. Publish still
  // checks the live rights and destination at the actual write.
  let spaceId = input.spaceId;
  if (input.folderId) {
    spaceId = (await folderTarget(env, user, input.folderId, spaceId)).spaceId;
  }
  if (spaceId && spaceId !== user.id) {
    requireSpaces(env);
    requireTeamPlan(planOfMember(user));
    await publishTarget(env, callerOf(user), spaceId, "create");
  }
  const { unify: unifyMarkdown } = await isUnifyMarkdownEnabled(
    env,
    user,
    exec,
  );
  const requestedFormat =
    unifyMarkdown && (input.format === undefined || input.format === "markdown")
      ? "doc"
      : (input.format ?? "markdown");
  const requestedVisibility = input.visibility ?? "private";
  const titleHint = input.title ?? deriveDraftTitle(input.prompt);

  const draftTarget = {
    title: titleHint,
    format: requestedFormat,
    visibility: requestedVisibility,
    ...(spaceId ? { spaceId } : {}),
    ...(input.folderId ? { folderId: input.folderId } : {}),
    message: "Drafted with @Assistant",
  };
  const turn = await runHostedAiTurn({
    env,
    user,
    caller,
    prompt: input.prompt,
    model: input.model,
    entryPoint: "draft",
    draftTarget,
    exec,
    meter,
    now,
    maxToolCalls: SYNC_HTTP_MAX_TOOL_CALLS,
    maxSteps: SYNC_HTTP_MAX_STEPS,
    wallClockBudgetMs: SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
    tokenBudget: SYNC_HTTP_TOKEN_BUDGET,
    contextLines: [
      `- Task: Draft a new v1 page for the invoking user.`,
      `- Requested format: ${requestedFormat}`,
      `- Suggested title: ${wrapUntrustedContent("draft_title", titleHint)}`,
      `- Visibility: ${requestedVisibility} (never public)`,
      ...(input.spaceId ? [`- Target spaceId: ${input.spaceId}`] : []),
      ...(input.folderId ? [`- Target folderId: ${input.folderId}`] : []),
      "- Call publish_artifact with the page content. Without tool calls you may instead return only the raw page content. Omit chat, preambles and code fences.",
    ],
  });

  let created = turn.effects.published[0];
  if (!created) {
    // Once tools participate, the closing reply can be an error, a refusal
    // or a summary. Only a successful explicit create can finish that draft.
    if (turn.stoppedReason !== "completed" || turn.toolCalls.length) {
      throw new ApiError(
        "ai_unavailable",
        "The draft was incomplete. Please try again.",
      );
    }
    const agentAttr = hostedAiAgentAttr(turn.model);
    const pub = await publish(
      env,
      user,
      { ...draftTarget, content: turn.reply },
      agentAttr,
      exec,
      "any",
    );
    created = { id: pub.id, version: pub.version, url: pub.url };
  }

  const proof = await authorizePage(env, caller, created.id, "view");
  const summary = await getSummary(env, proof);

  return {
    artifact: summary,
    version: created.version,
    url: created.url,
    reply: turn.reply,
    model: turn.model,
    attribution: turn.attribution,
    steps: turn.steps,
    stoppedReason: turn.stoppedReason,
    toolCalls: turn.toolCalls,
    usage: turn.usage,
    ...(turn.connectorTrace ? { connectorTrace: turn.connectorTrace } : {}),
    ...(turn.connectorPrompt ? { connectorPrompt: turn.connectorPrompt } : {}),
  };
}

/**
 * Executes a queued `@Assistant` comment-reply turn inside the ArtifactRuntime
 * Durable Object (or direct fallback in tests without DO bindings). Re-loads the
 * invoking user fresh from D1 and re-authorizes both the `agents.hosted_ai` flag
 * and `comments.write` page access before running (fail closed).
 */
export async function executeHostedAiCommentReplyJob(args: {
  env: Env;
  artifactId: string;
  threadId: string;
  commentId?: string;
  userId: string;
  prompt: string;
  exec?: Pick<ExecutionContext, "waitUntil">;
  meter?: HostedAiMeter | null;
  now?: () => number;
  onStatus?: (status: HostedAiStatusUpdate) => Promise<void> | void;
  onCreditDenial?: (event: AssistantCreditDenial) => void;
}): Promise<boolean> {
  const { env, artifactId, threadId, userId, prompt, exec, meter, now } = args;
  const auth = await mintHostedAiJobCaller(env, userId);
  if (!auth) return false;
  const { user, caller } = auth;
  if (!(await isHostedAiEnabled(env, user, exec))) return false;
  let proof: PageProof<"comments.write">;
  try {
    proof = await authorizePage(env, caller, artifactId, "comments.write");
  } catch (err) {
    logWarn("hosted_ai_job_reauth_failed", err, {
      artifactId,
      threadId,
      userId,
    });
    return false;
  }
  if (proof.artifact.comments !== 1) return false;
  let triggerId: string | undefined;
  let triggerBody: string | undefined;
  let privateDenial = false;
  let replyText: string;
  let model: string = HOSTED_AI_DEFAULT_MODEL;
  const postedComments: HostedAiToolSideEffects["postedComments"] = [];

  try {
    const context = await threadContext({
      env,
      user,
      caller,
      artifactId,
      threadId,
      commentId: args.commentId,
      onOwnTrigger: (id, body) => {
        triggerId = id;
        triggerBody = body;
      },
      prompt,
    });
    // #5948: only when the trigger is the member's own typed comment.
    const library =
      triggerId && triggerBody !== undefined
        ? await privateThreadContext(env, user, artifactId, triggerBody)
        : null;
    const turn = await runHostedAiTurn({
      env,
      user,
      caller,
      prompt,
      untrustedContext: context.untrusted || !!library,
      allowBus: Boolean(triggerId),
      ...(library ? { privateThread: library } : {}),
      entryPoint: "comment_mention",
      postedComments,
      imagePage: proof.artifact.format === "image",
      triggerId: args.commentId,
      exec,
      artifactId,
      threadId,
      meter,
      now,
      contextLines: [
        `- Mentioned in comment thread ${threadId} on page ${artifactId} (format: ${proof.artifact.format}).`,
        `- Page title: ${wrapUntrustedContent("page_title", proof.artifact.title)}`,
        ...context.lines,
        ...(library?.lines ?? []),
      ],
      onStatus:
        args.onStatus ?? ((status) => broadcastAiStatus(env, proof, status)),
    });
    replyText = await replyFor(library, turn.reply);
    model = turn.model;
  } catch (err) {
    if (
      err instanceof ApiError &&
      ["forbidden", "not_found", "comments_off", "unauthorized"].includes(
        err.code,
      )
    )
      return false;
    if (
      err instanceof ApiError &&
      (err.code === "insufficient_credits" ||
        err.code === "hosted_ai_credits_exhausted" ||
        err.code === "ai_unavailable")
    ) {
      const details = err.details as
        | { canTopUp?: boolean; payer?: string }
        | undefined;
      privateDenial =
        err.code === "hosted_ai_credits_exhausted" &&
        details?.canTopUp === false;
      replyText =
        err.code === "ai_unavailable"
          ? details?.payer === "byok"
            ? err.message
            : "Assistant is temporarily unavailable. Try again in a moment."
          : privateDenial
            ? "Assistant couldn’t complete this request."
            : "There are not enough AI credits for this request. Check the workspace balance before trying again.";
    } else if (err instanceof ApiError && err.code === "ssrf_blocked") {
      replyText = err.message;
    } else if (err instanceof ApiError && err.code === "plan_read_only") {
      replyText = err.message;
    } else if (err instanceof ApiError && err.code === "rate_limited") {
      const details = err.details as { scope?: string } | undefined;
      replyText =
        details?.scope === "byok"
          ? err.message
          : "Too many requests. Wait a minute and try again.";
    } else {
      logWarn(
        "hosted_ai_comment_reply_failed",
        err instanceof Error ? err.name : "unknown",
        { artifactId, threadId },
      );
      replyText =
        "I couldn't finish this request. Check for changes before trying again.";
    }
  }

  const posted =
    postedComments.some(
      (c) => c.artifactId === artifactId && c.threadId === threadId,
    ) ||
    (await postJobReply(
      { env, userId, artifactId, threadId, exec },
      model,
      replyText,
    ));
  if (
    typeof posted === "string" &&
    privateDenial &&
    triggerId &&
    args.onCreditDenial &&
    billingOn(env)
  ) {
    // The reply is committed. A disconnected viewer or an unavailable flag
    // must never turn this into another attempt.
    try {
      if (await memberCreditsEnabled(env))
        args.onCreditDenial({
          type: "assistant_credit_denial",
          recipientId: userId,
          threadId,
          triggerId,
          replyId: posted,
        });
    } catch {
      /* The generic reply stands alone. */
    }
  }
  return !!posted;
}

async function postJobReply(
  target: {
    env: Env;
    userId: string;
    artifactId: string;
    threadId: string;
    exec?: Pick<ExecutionContext, "waitUntil">;
  },
  model: string,
  replyText: string,
): Promise<string | false> {
  const { env, userId, artifactId, threadId, exec } = target;
  // A turn may outlive access or the feature flag. Never write an error (or
  // a successful answer) using the stale permission snapshot.
  const current = await mintHostedAiJobCaller(env, userId);
  if (!current || !(await isHostedAiEnabled(env, current.user, exec)))
    return false;
  let proof: PageProof<"comments.write">;
  try {
    proof = await authorizePage(
      env,
      current.caller,
      artifactId,
      "comments.write",
    );
  } catch {
    return false;
  }
  if (proof.artifact.comments !== 1) return false;
  const moderator = evalCan(
    proof.level,
    "comments.moderate",
    canCtx(current.caller, proof.artifact),
  );
  const after = {
    version: proof.artifact.currentVersion,
    ...(exec ? { ctx: exec } : {}),
  };
  const agentAttr = hostedAiAgentAttr(model);
  const agentWho: CommentWho = {
    kind: "user",
    id: userId,
    agent: agentAttr,
  };
  const agentViewer: CommentViewer = {
    userId,
    short: null,
    guest: false,
    capped: capsReads(capOfCaller(current.caller)),
    moderator,
    caller: current.caller,
    agent: agentAttr,
  };
  const reply = await addReply(
    env,
    artifactId,
    threadId,
    agentWho,
    agentViewer,
    clipCommentBody(replyText),
    {},
    { moderator, after },
  );
  return reply.id;
}

/**
 * Triggered asynchronously when a user mentions `@Assistant` in a comment thread
 * while `agents.hosted_ai` is ON. Enqueues the turn onto the artifact's existing
 * `ArtifactRuntime` Durable Object so execution detaches cleanly from the HTTP
 * Worker's 30-second `ctx.waitUntil` cap (zero new DO classes).
 */
export function scheduleHostedAiCommentReply(args: {
  env: Env;
  user: Member;
  caller: RequestCaller;
  artifactId: string;
  threadId: string;
  commentId?: string;
  prompt: string;
  exec?: Pick<ExecutionContext, "waitUntil">;
}): void {
  const { env, user, artifactId, threadId, prompt, exec } = args;
  const enqueued = enqueueHostedAiCommentReply(env, {
    artifactId,
    threadId,
    userId: user.id,
    commentId: args.commentId,
    prompt,
  });
  if (enqueued) {
    // An RPC error can mean a lost response. Report uncertainty without
    // retrying a possibly committed turn or charging for another model call.
    trackHostedAiTask(
      enqueued.catch(async (err) => {
        logWarn(
          "hosted_ai_enqueue_failed",
          err instanceof Error ? err.name : "unknown",
          { artifactId, threadId },
        );
        await postJobReply(
          { env, userId: user.id, artifactId, threadId, exec },
          HOSTED_AI_DEFAULT_MODEL,
          "I couldn't confirm this request was queued. Check for a reply before trying again.",
        );
      }),
      exec,
    );
    return;
  }
  const fallback = executeHostedAiCommentReplyJob({
    env,
    artifactId,
    threadId,
    userId: user.id,
    commentId: args.commentId,
    prompt,
    exec,
  });
  trackHostedAiTask(fallback, exec);
}

/** One terminal hop. Only server-held correlation can select a destination.
 * No peer-supplied argument (including an apparent Ask answer) is dispatched. */
export async function runBusPeerTurn(
  env: Env,
  auth: NonNullable<Awaited<ReturnType<typeof mintHostedAiJobCaller>>>,
  message: BusPeerMessage,
  origin: { artifactId: string; threadId: string },
  onAdmitted: () => void,
) {
  const { user, caller } = auth;
  const turn = await runHostedAiTurn({
    env,
    user,
    caller,
    entryPoint: "bus_peer",
    prompt: wrapUntrustedContent(`bus_peer:${message.from}`, message.text),
    artifactId: origin.artifactId,
    threadId: origin.threadId,
    reasoningEffort: "low",
    maxSteps: 1,
    tokenBudget: 4096,
    wallClockBudgetMs: 20000,
    onAdmitted,
  });
  if (turn.stoppedReason !== "completed" || isQuietUpdate(turn.reply)) return;
  const fresh = await busCaller(env, user.id);
  if (!fresh) return;
  const { artifactId, threadId } = origin;
  const proof = await authorizePage(
    env,
    fresh.caller,
    artifactId,
    "comments.write",
  );
  if (proof.artifact.comments !== 1) return;
  const moderator = evalCan(
    proof.level,
    "comments.moderate",
    canCtx(fresh.caller, proof.artifact),
  );
  const agent = hostedAiAgentAttr(turn.model);
  await addReply(
    env,
    artifactId,
    threadId,
    { kind: "user", id: user.id, agent },
    {
      userId: user.id,
      short: null,
      guest: false,
      capped: capsReads(capOfCaller(fresh.caller)),
      moderator,
      caller: fresh.caller,
      agent,
    },
    clipCommentBody(`Update from ${message.from}: ${turn.reply}`),
    {},
    { moderator, after: { version: proof.artifact.currentVersion } },
  );
}
