import {
  ASK_QUESTION_MAX,
  COMMENT_BODY_MAX,
  MEMORY_LIMITS,
  type Member,
  type MemoryAlwaysOnProposalRef,
  type MemorySource,
  newId,
  viewerPath,
} from "@oa/shared";
import { authorize, callerOf } from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  type MemoryCredential,
  type MemoryWriteGuard,
  verifyMemoryWriteCredential,
} from "../mcp/memory-auth.js";
import { isMemoryEnabled } from "../mcp/oauth-api.js";
import {
  confirmMemoryAlwaysOnProposal,
  findMemoryAlwaysOnProposalByCard,
  type MemoryAlwaysOnProposalRow,
  memoryConsentSummary,
  type RequestCaller,
  recordMemoryAlwaysOnProposal,
  rejectMemoryAlwaysOnProposal,
} from "../page-reads/index.js";
import type { AgentAttr } from "./agent-usage.js";
import { addThread, type CommentWho, withdrawAsk } from "./comments.js";

export const MEMORY_ALWAYS_ON_CONFIRM_PREFIX = "confirm_memory_always_on_";
export const MEMORY_ALWAYS_ON_REJECT_PREFIX = "reject_memory_always_on_";

const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;

function formatProposalBody(args: {
  title: string;
  summary: string;
  body: string;
  sources?: readonly MemorySource[];
}): string {
  const lines = [
    `Agent proposed making this global memory rule **always-on** (injected into every session's L0 instructions):`,
    "",
    `**${args.title}**`,
    args.summary,
    "",
    args.body,
  ];
  if (args.sources && args.sources.length > 0) {
    lines.push("", `Sources (${args.sources.length}):`);
    for (const s of args.sources.slice(0, 5)) {
      if (s.kind === "artifact") {
        lines.push(
          `- Artifact ${s.id}${s.version ? ` v${s.version}` : ""}${s.label ? ` (${s.label})` : ""}`,
        );
      } else if (s.kind === "thread" || s.kind === "decision") {
        lines.push(
          `- ${s.kind === "decision" ? "Decision" : "Thread"} ${s.artifactId}#${s.threadId}${s.commentId ? `/${s.commentId}` : ""}${s.label ? ` (${s.label})` : ""}`,
        );
      } else {
        lines.push(`- ${s.label ? `${s.label}: ` : ""}${s.url}`);
      }
    }
  }
  return clip(lines.join("\n"), COMMENT_BODY_MAX);
}

/**
 * Posts a server-authored tap-confirm Ask card on the saved global memory page
 * and binds it in `memory_always_on_proposals` (Leo's decision La72ZFBH7y8rU2RR:
 * confirm-card). The rule remains `always_on = 0` until the owner confirms.
 */
export async function attachAlwaysOnConfirmCard(args: {
  env: Env;
  user: Member;
  agent: AgentAttr | null;
  caller?: RequestCaller;
  artifactId: string;
  version: number;
  title: string;
  summary: string;
  body: string;
  sources?: readonly MemorySource[];
  credential?: MemoryCredential;
  writeGuard?: MemoryWriteGuard;
}): Promise<MemoryAlwaysOnProposalRef> {
  const {
    env,
    user,
    agent,
    artifactId,
    version,
    title,
    summary,
    body,
    sources,
    credential,
    writeGuard,
  } = args;
  // #3895: re-verify credential liveness right before posting the Ask card to the DO.
  if (credential) {
    await verifyMemoryWriteCredential(env, user.id, credential);
  }
  const authCaller = args.caller ?? callerOf(user);
  const { artifact } = await authorize(
    env,
    authCaller,
    artifactId,
    "comments.moderate",
  );
  const proposalId = newId();
  const question = clip(
    `Allow "${title}" as an always-on global memory rule?`,
    ASK_QUESTION_MAX,
  );
  const who: CommentWho = { kind: "user", id: user.id, agent };
  const viewer = {
    userId: user.id,
    short: null,
    agent,
    caller: args.caller,
  };

  const currentSummary = await memoryConsentSummary(env, user.id);
  const ruleText = body.trim() ? `${title}: ${body.trim()}` : title;
  const ruleChars = `- ${title}: ${body}`.length;

  let card: { threadId: string; commentId: string } | undefined;
  try {
    const thread = await addThread(
      env,
      artifact,
      who,
      viewer,
      {
        body: formatProposalBody({ title, summary, body, sources }),
        anchor: { kind: "note" },
        notifyPageAgent: false,
        ask: {
          question,
          options: [
            {
              id: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${proposalId}`,
              label: "Allow always-on",
            },
            {
              id: `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${proposalId}`,
              label: "Keep as normal memory",
            },
          ],
          to: [{ key: user.id }],
        },
      },
      {
        moderator: true,
        after: { version },
        memoryProposal: {
          kind: "always_on_memory",
          ruleText,
          ruleChars,
          currentAlwaysOnChars: currentSummary.alwaysOnChars,
          maxAlwaysOnChars: MEMORY_LIMITS.alwaysOnChars,
        },
      },
    );
    const first = thread.comments[0];
    if (!first?.ask) {
      throw new Error("Missing always-on memory confirmation card");
    }
    card = { threadId: thread.id, commentId: first.id };

    await recordMemoryAlwaysOnProposal(
      env,
      {
        id: proposalId,
        userId: user.id,
        artifactId,
        version,
        title,
        askArtifactId: artifactId,
        threadId: card.threadId,
        commentId: card.commentId,
        createdAt: Date.now(),
      },
      { writeGuard },
    );

    return {
      proposalId,
      status: "pending",
      artifactId,
      threadId: card.threadId,
      commentId: card.commentId,
      url: `${appOrigin(env)}${viewerPath(artifactId)}?thread=${encodeURIComponent(card.threadId)}`,
    };
  } catch (error) {
    if (card) {
      try {
        const bound = await findMemoryAlwaysOnProposalByCard(
          env,
          artifactId,
          card.threadId,
          card.commentId,
        );
        if (!bound) {
          await withdrawAsk(
            env,
            artifactId,
            card.threadId,
            card.commentId,
            who,
            viewer,
          );
        }
      } catch (cleanupError) {
        logWarn("memory_always_on_ask_cleanup_failed", cleanupError, {
          artifactId,
        });
      }
    }
    throw error;
  }
}

export type MemoryAlwaysOnDecisionHandler = {
  proposal: MemoryAlwaysOnProposalRow;
  action: "confirm" | "reject";
  run: () => Promise<{
    alwaysOn: boolean;
    artifactId: string;
    version: number;
    demotedIds?: string[];
  }>;
};

/**
 * Intercepts an Ask card answer on a bound memory always-on confirmation card.
 * Returns null if the card is not a memory always-on proposal. Requires an
 * interactive browser session of the owner (agents/tokens can never self-confirm).
 */
export async function memoryAlwaysOnDecision(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  pick: string | { ownWords: string },
  user: Member | null | undefined,
  isInteractive: boolean,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<MemoryAlwaysOnDecisionHandler | null> {
  const proposal = await findMemoryAlwaysOnProposalByCard(
    env,
    artifactId,
    threadId,
    commentId,
  );
  if (!proposal) return null;
  if (!user || !isInteractive) {
    throw new ApiError(
      "human_session_required",
      "Confirming an always-on memory rule requires an interactive browser session.",
    );
  }
  if (user.id !== proposal.userId) {
    throw new ApiError(
      "not_decider",
      "Only the memory owner can decide this rule.",
    );
  }
  const opt = typeof pick === "string" ? pick : "";
  const confirmId = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${proposal.id}`;
  const rejectId = `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${proposal.id}`;
  if (opt === confirmId) {
    // #3947: fail closed (allowStale: false) when memory.enabled is off so
    // switching the flag off blocks pending always-on confirmations.
    if (!(await isMemoryEnabled(env, ctx, user))) {
      throw new ApiError(
        "not_found",
        "Shared memory is not enabled on this instance.",
      );
    }
    return {
      proposal,
      action: "confirm",
      run: async () => {
        if (!(await isMemoryEnabled(env, ctx, user))) {
          throw new ApiError(
            "not_found",
            "Shared memory is not enabled on this instance.",
          );
        }
        const res = await confirmMemoryAlwaysOnProposal(env, proposal);
        return {
          alwaysOn: true,
          artifactId: res.artifactId,
          version: res.version,
          demotedIds: res.demotedIds,
        };
      },
    };
  }
  if (opt === rejectId) {
    return {
      proposal,
      action: "reject",
      run: async () => {
        await rejectMemoryAlwaysOnProposal(env, proposal.id);
        return {
          alwaysOn: false,
          artifactId: proposal.artifactId,
          version: proposal.version,
        };
      },
    };
  }
  throw new ApiError(
    "bad_request",
    "Pick one of the confirmation options on this always-on memory card.",
  );
}
