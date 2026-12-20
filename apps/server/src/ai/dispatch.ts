import {
  COMMENT_BODY_MAX,
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiAskInput,
  type HostedAiAskResult,
  type HostedAiDraftInput,
  type HostedAiDraftResult,
  type Member,
} from "@oa/shared";
import { canCtx, capOfCaller, meetsLevel } from "../auth/authz.js";
import { can, capsReads, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  authorizePage,
  broadcastAiStatus,
  enqueueHostedAiCommentReply,
  mintHostedAiJobCaller,
  type PageProof,
  type RequestCaller,
} from "../page-reads/index.js";
import { getSummary, publish } from "../services/artifacts.js";
import {
  addReply,
  addThread,
  type CommentViewer,
  type CommentWho,
} from "../services/comments.js";
import { isOutsideUser } from "../services/mention-guards.js";
import { BUS_ACK, type BusPeerMessage, busCaller } from "./bus.js";
import { hostedAiAgentAttr, isHostedAiEnabled } from "./identity.js";
import { type HostedAiStatusUpdate, runHostedAiTurn } from "./loop.js";
import type { HostedAiMeter } from "./meter-types.js";
import { wrapUntrustedContent } from "./tools.js";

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
  if (!trimmed) return "Done.";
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
  exec?: Pick<ExecutionContext, "waitUntil">;
  meter?: HostedAiMeter | null;
  now?: () => number;
}): Promise<HostedAiAskResult> {
  const { env, user, caller, proof, input, exec, meter, now } = args;
  if (isGuestRole(user.role) || isOutsideUser(env, user)) {
    throw new ApiError(
      "forbidden",
      "Only team members can invoke @Assistant here.",
    );
  }
  const artifact = proof.artifact;
  if (artifact.comments !== 1) {
    throw new ApiError("comments_off", "Comments are off for this page.");
  }

  const moderator = can(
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
    typed: true,
  };
  const after = {
    version: artifact.currentVersion,
    ...(exec ? { ctx: exec } : {}),
  };

  // Record the user's prompt in the thread.
  let threadId = input.threadId;
  if (threadId) {
    await addReply(
      env,
      artifact.id,
      threadId,
      userWho,
      userViewer,
      input.prompt,
      {},
      { moderator, after },
    );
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
  }

  const turn = await runHostedAiTurn({
    env,
    user,
    caller,
    prompt: input.prompt,
    model: input.model,
    entryPoint: "doc_ask",
    exec,
    artifactId: artifact.id,
    imagePage: artifact.format === "image",
    threadId,
    meter,
    now,
    contextLines: [
      `- Target page ID: ${artifact.id}`,
      `- Target page title: ${wrapUntrustedContent("page_title", artifact.title)}`,
      `- Target page format: ${artifact.format}`,
      `- Active comment thread ID: ${threadId}`,
      "- Use `get_artifact` to inspect the page if needed, `edit_doc` for Live Doc edits, and `add_comment` if you want to post an Ask card.",
    ],
    onStatus: (status) => broadcastAiStatus(env, proof, status),
  });

  // Ensure an attributed reply exists in this thread if the model didn't already post one via `add_comment`.
  const postedInThread = turn.effects.postedComments.find(
    (c) => c.artifactId === artifact.id && c.threadId === threadId,
  );
  let replyCommentId = postedInThread?.commentId;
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
      clipCommentBody(turn.reply),
      {},
      { moderator, after },
    );
    replyCommentId = reply.id;
  }

  return {
    threadId,
    ...(replyCommentId ? { commentId: replyCommentId } : {}),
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
  if (isGuestRole(user.role) || isOutsideUser(env, user)) {
    throw new ApiError(
      "forbidden",
      "Only team members can draft with @Assistant.",
    );
  }
  const requestedFormat = input.format ?? "markdown";
  const requestedVisibility = input.visibility ?? "private";
  const titleHint = input.title ?? deriveDraftTitle(input.prompt);

  const turn = await runHostedAiTurn({
    env,
    user,
    caller,
    prompt: input.prompt,
    model: input.model,
    entryPoint: "draft",
    exec,
    meter,
    now,
    contextLines: [
      `- Task: Draft a new v1 page for the invoking user.`,
      `- Requested format: ${requestedFormat}`,
      `- Suggested title: ${titleHint}`,
      `- Visibility: ${requestedVisibility} (never public)`,
      ...(input.spaceId ? [`- Target spaceId: ${input.spaceId}`] : []),
      ...(input.folderId ? [`- Target folderId: ${input.folderId}`] : []),
      "- You may consult the user's Private Memory or existing workspace pages first, then call `publish_artifact` to create the v1 page or return the drafted content directly.",
    ],
  });

  let created = turn.effects.published[0];
  if (!created) {
    const agentAttr = hostedAiAgentAttr(turn.model);
    const pub = await publish(
      env,
      user,
      {
        title: titleHint,
        format: requestedFormat,
        content: turn.reply,
        visibility: requestedVisibility,
        ...(input.spaceId ? { spaceId: input.spaceId } : {}),
        ...(input.folderId ? { folderId: input.folderId } : {}),
        message: "Drafted with @Assistant",
      },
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
  userId: string;
  prompt: string;
  exec?: Pick<ExecutionContext, "waitUntil">;
  meter?: HostedAiMeter | null;
  now?: () => number;
  onStatus?: (status: HostedAiStatusUpdate) => Promise<void> | void;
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
  const moderator = can(
    proof.level,
    "comments.moderate",
    canCtx(caller, proof.artifact),
  );
  const after = {
    version: proof.artifact.currentVersion,
    ...(exec ? { ctx: exec } : {}),
  };

  let replyText: string;
  let model: string = HOSTED_AI_DEFAULT_MODEL;
  let postedAlready = false;

  try {
    const turn = await runHostedAiTurn({
      env,
      user,
      caller,
      prompt,
      entryPoint: "comment_mention",
      imagePage: proof.artifact.format === "image",
      exec,
      artifactId,
      threadId,
      meter,
      now,
      contextLines: [
        `- Mentioned in comment thread ${threadId} on page ${artifactId} (format: ${proof.artifact.format}).`,
        `- Page title: ${wrapUntrustedContent("page_title", proof.artifact.title)}`,
        "- Use tools as needed to read the page, edit the Live Doc, check memory, or post an Ask card.",
      ],
      onStatus:
        args.onStatus ?? ((status) => broadcastAiStatus(env, proof, status)),
    });
    replyText = turn.reply;
    model = turn.model;
    postedAlready = turn.effects.postedComments.some(
      (c) => c.artifactId === artifactId && c.threadId === threadId,
    );
  } catch (err) {
    if (
      err instanceof ApiError &&
      (err.code === "ai_unavailable" ||
        err.code === "insufficient_credits" ||
        err.code === "hosted_ai_credits_exhausted")
    ) {
      replyText = err.message;
    } else {
      logWarn("hosted_ai_comment_reply_failed", err, {
        artifactId,
        threadId,
      });
      return false;
    }
  }

  if (postedAlready) return true;

  const agentAttr = hostedAiAgentAttr(model);
  const agentWho: CommentWho = {
    kind: "user",
    id: user.id,
    agent: agentAttr,
  };
  const agentViewer: CommentViewer = {
    userId: user.id,
    short: null,
    guest: false,
    capped: capsReads(capOfCaller(caller)),
    moderator,
    caller,
    agent: agentAttr,
  };
  await addReply(
    env,
    artifactId,
    threadId,
    agentWho,
    agentViewer,
    clipCommentBody(replyText),
    {},
    { moderator, after },
  );
  return true;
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
  prompt: string;
  exec?: Pick<ExecutionContext, "waitUntil">;
}): void {
  const { env, user, artifactId, threadId, prompt, exec } = args;
  const enqueued = enqueueHostedAiCommentReply(env, {
    artifactId,
    threadId,
    userId: user.id,
    prompt,
  });
  if (enqueued) {
    trackHostedAiTask(enqueued, exec);
    return;
  }
  const fallback = executeHostedAiCommentReplyJob({
    env,
    artifactId,
    threadId,
    userId: user.id,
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
  if (
    turn.stoppedReason !== "completed" ||
    /^SKIP[.! ]*$/i.test(turn.reply) ||
    BUS_ACK.test(turn.reply)
  )
    return;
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
  const moderator = can(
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
