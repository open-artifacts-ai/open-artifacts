import {
  ASK_QUESTION_MAX,
  COMMENT_BODY_MAX,
  type Member,
  type MemoryAlwaysOnProposalRef,
  type MemorySource,
  newId,
  STATUS_FOR,
  viewerPath,
} from "@oa/shared";
import { authorize, callerOf } from "../auth/authz.js";
import type { Env } from "../env.js";
import { resolveMemoryAlwaysOnLimit } from "../flags/memory-limit.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  type MemoryCredential,
  type MemoryWriteGuard,
  verifyMemoryWriteCredential,
} from "../mcp/memory-auth.js";
import {
  alwaysOnSessionCharsFor,
  askExistsInStore,
  confirmMemoryAlwaysOnProposal,
  deletePendingMemoryAlwaysOnProposal,
  discardMemoryAlwaysOnProposal,
  isDiscardedV1ProposalOption,
  listRejectedMemoryAlwaysOnCards,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
  type MemoryAlwaysOnProposalRow,
  type RequestCaller,
  readMemoryAlwaysOnDiscardState,
  recordMemoryAlwaysOnProposal,
  rejectMemoryAlwaysOnProposal,
} from "../page-reads/index.js";
import { toRuntimeApiError } from "../runtime/do.js";
import type { AgentAttr } from "./agent-usage.js";
import {
  addThread,
  type CommentWho,
  MEMORY_PROPOSAL_ROLLBACK,
  withdrawAsk,
} from "./comments.js";

export {
  isDiscardedV1ProposalOption,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
};

const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;

function formatProposalBody(args: {
  title: string;
  summary: string;
  body: string;
  sources?: readonly MemorySource[];
}): string {
  const lines = [
    // #4446: scope-neutral on purpose. The card outlives a move between Global
    // and projects, so it names no scope; the Ask card UI shows where the rule
    // loads from the page's CURRENT folder.
    `Agent proposed making this memory rule **always-on** (injected into the L0 instructions of the sessions its scope covers: every session for Global memory, only that project's sessions for a project memory):`,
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
 * #4354: withdraws the Ask cards of the always-on proposals one write rejected
 * at `decidedAt` (see `listRejectedMemoryAlwaysOnCards`), naming `replacedBy`
 * when a new confirmation card took their place. Runs after the D1 commit and
 * never throws: the write already landed, and D1 refuses a pick on a stale
 * card anyway. A card already answered or gone is left as is; any other DO
 * failure is logged.
 */
export async function withdrawRejectedMemoryAlwaysOnCards(
  env: Env,
  artifactId: string,
  decidedAt: number,
  replacedBy?: { artifactId: string; threadId: string; commentId: string },
): Promise<void> {
  let cards: Awaited<ReturnType<typeof listRejectedMemoryAlwaysOnCards>>;
  try {
    cards = await listRejectedMemoryAlwaysOnCards(env, artifactId, decidedAt);
  } catch (error) {
    logWarn("memory_always_on_stale_cards_read_failed", error, { artifactId });
    return;
  }
  for (const card of cards) {
    if (replacedBy && card.commentId === replacedBy.commentId) continue;
    try {
      // The card is the server's own, posted for its owner, and the D1
      // binding is the authority: withdraw it as the owner, with the
      // server's rollback token the store requires for a memory card.
      const owner: CommentWho = {
        kind: "user",
        id: card.userId,
        agent: null,
        typed: true,
      };
      await withdrawAsk(
        env,
        card.askArtifactId,
        card.threadId,
        card.commentId,
        owner,
        { userId: card.userId, short: null, agent: null },
        replacedBy,
        undefined,
        MEMORY_PROPOSAL_ROLLBACK,
      );
    } catch (error) {
      const apiErr =
        error instanceof ApiError ? error : toRuntimeApiError(error);
      if (apiErr?.code === "already_answered" || apiErr?.code === "not_found")
        continue;
      logWarn("memory_always_on_stale_card_withdraw_failed", error, {
        artifactId,
        proposalId: card.proposalId,
      });
    }
  }
}

/**
 * Posts a server-authored tap-confirm Ask card on the saved global memory page
 * and binds it in `ask_effects` (Leo's decision La72ZFBH7y8rU2RR:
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
  priorSummary?: string | null;
  body: string;
  sources?: readonly MemorySource[];
  credential?: MemoryCredential;
  writeGuard?: MemoryWriteGuard;
  allowWorkspace?: boolean;
}): Promise<MemoryAlwaysOnProposalRef> {
  const {
    env,
    user,
    agent,
    artifactId,
    version,
    title,
    summary,
    priorSummary,
    body,
    sources,
    credential,
    writeGuard,
    allowWorkspace,
  } = args;
  // #3895: re-verify credential liveness right before posting the Ask card to the DO.
  if (credential) {
    await verifyMemoryWriteCredential(
      env,
      user.id,
      credential,
      {
        operation: "save_memory",
        target: version === 1 ? null : artifactId,
      },
      allowWorkspace ? { allowWorkspace: true } : undefined,
    );
  }
  const authCaller = args.caller ?? callerOf(user);
  const { artifact } = await authorize(
    env,
    authCaller,
    artifactId,
    "comments.moderate",
  );
  const proposalId = newId();
  const threadId = newId();
  const commentId = newId();
  const confirmOptionId = `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${proposalId}`;
  const rejectOptionId = `${MEMORY_ALWAYS_ON_REJECT_PREFIX}${proposalId}`;
  const discardOptionId = `${MEMORY_ALWAYS_ON_DISCARD_PREFIX}${proposalId}`;
  const question = clip(
    `Allow "${title}" as an always-on memory rule?`,
    ASK_QUESTION_MAX,
  );
  const who: CommentWho = { kind: "user", id: user.id, agent };
  const viewer = {
    userId: user.id,
    short: null,
    agent,
    caller: args.caller,
  };

  // #4446: the snapshot is the session budget the candidate loads under: its
  // own scope's other rules plus the scope that loads beside it (Global beside
  // a project, the largest project beside Global). One limit for both.
  const [currentChars, alwaysOnLimit] = await Promise.all([
    alwaysOnSessionCharsFor(env, user.id, artifactId),
    resolveMemoryAlwaysOnLimit(env, user),
  ]);
  const currentAlwaysOn = { chars: currentChars };
  const ruleText = body.trim() ? `${title}: ${body.trim()}` : title;
  const ruleChars = `- ${title}: ${body}`.length;

  const createdAt = Date.now();
  // Persist the D1 proposal binding FIRST using pre-allocated thread/comment IDs
  // before posting the answerable Ask card to the DO, so an early confirmation
  // can NEVER race ahead of and miss the D1 binding. Roll back D1 on DO failure.
  await recordMemoryAlwaysOnProposal(
    env,
    {
      id: proposalId,
      userId: user.id,
      artifactId,
      version,
      title,
      proposedSummary: summary,
      priorSummary: priorSummary ?? null,
      askArtifactId: artifactId,
      threadId,
      commentId,
      createdAt,
    },
    { writeGuard },
  );

  let threadWritten = false;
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
              id: confirmOptionId,
              label: "Add to Always-on",
            },
            {
              id: rejectOptionId,
              label: "Save as regular memory",
            },
            {
              id: discardOptionId,
              label: "Don't save",
            },
          ],
          to: [{ key: user.id }],
        },
      },
      {
        irreversible: true,
        moderator: true,
        after: { version },
        preallocatedIds: { threadId, commentId },
        onThreadWritten: () => {
          threadWritten = true;
        },
        memoryProposal: {
          kind: "always_on_memory",
          ruleText,
          ruleChars,
          currentAlwaysOnChars: currentAlwaysOn.chars,
          maxAlwaysOnChars: alwaysOnLimit.limit,
          options: {
            always: confirmOptionId,
            regular: rejectOptionId,
            discard: discardOptionId,
          },
        },
      },
    );
    const first = thread.comments[0];
    if (!first?.ask) {
      throw new Error("Missing always-on memory confirmation card");
    }
    // #4354: the older pending proposals this one superseded in D1 (same
    // `createdAt`) give way to this card in the Comments DO too.
    await withdrawRejectedMemoryAlwaysOnCards(env, artifactId, createdAt, {
      artifactId,
      threadId: thread.id,
      commentId: first.id,
    });

    return {
      proposalId,
      status: "pending",
      artifactId,
      threadId: thread.id,
      commentId: first.id,
      url: `${appOrigin(env)}${viewerPath(artifactId)}?thread=${encodeURIComponent(thread.id)}`,
    };
  } catch (error) {
    if (!threadWritten) {
      // Only delete the pre-recorded D1 binding on a definitive 4xx rejection
      // OR when the DO definitively confirms the Ask card does not exist.
      // Never blindly delete on ambiguous/transport/5xx errors, which could
      // follow a committed DO write whose reply was lost and strand a live card.
      const apiErr =
        error instanceof ApiError ? error : toRuntimeApiError(error);
      const httpStatus = apiErr ? (STATUS_FOR[apiErr.code] ?? 500) : 500;
      let canDeleteBinding = httpStatus >= 400 && httpStatus < 500;
      if (!canDeleteBinding) {
        try {
          canDeleteBinding = !(await askExistsInStore(
            env,
            artifactId,
            threadId,
            commentId,
          ));
        } catch (verifyError) {
          logWarn("memory_always_on_ask_verify_failed", verifyError, {
            artifactId,
            proposalId,
          });
        }
      }
      if (canDeleteBinding) {
        try {
          await deletePendingMemoryAlwaysOnProposal(env, proposalId, user.id);
        } catch (cleanupError) {
          logWarn("memory_always_on_d1_rollback_failed", cleanupError, {
            artifactId,
            proposalId,
          });
        }
      } else {
        logWarn("memory_always_on_d1_binding_preserved", error, {
          artifactId,
          proposalId,
        });
      }
    } else {
      try {
        await withdrawAsk(
          env,
          artifactId,
          threadId,
          commentId,
          who,
          viewer,
          undefined,
          undefined,
          MEMORY_PROPOSAL_ROLLBACK,
        );
        await deletePendingMemoryAlwaysOnProposal(env, proposalId, user.id);
      } catch (cleanupError) {
        logWarn("memory_always_on_ask_cleanup_failed", cleanupError, {
          artifactId,
          proposalId,
        });
      }
    }
    throw error;
  }
}

export type MemoryAlwaysOnDecisionResult = {
  alwaysOn: boolean;
  artifactId: string;
  version: number;
  demotedIds?: string[];
  discarded?: boolean;
  reverted?: boolean;
};

/** Memory mutations keep their SQL guards and budget checks inside the
 * domain. The registry authenticates the pick and serializes execution. */
export async function executeMemoryDecision(
  env: Env,
  user: Member,
  proposal: MemoryAlwaysOnProposalRow,
  pick: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<MemoryAlwaysOnDecisionResult> {
  const { artifactId, version, id } = proposal;
  if (pick === MEMORY_ALWAYS_ON_CONFIRM_PREFIX + id) {
    const { limit } = await resolveMemoryAlwaysOnLimit(env, user, ctx, {
      allowStale: false,
    });
    const result = await confirmMemoryAlwaysOnProposal(
      env,
      proposal,
      Date.now(),
      { maxBlockChars: limit },
    );
    return {
      alwaysOn: true,
      artifactId,
      version,
      demotedIds: result.demotedIds,
    };
  }
  if (pick === MEMORY_ALWAYS_ON_REJECT_PREFIX + id) {
    await rejectMemoryAlwaysOnProposal(env, id);
    return { alwaysOn: false, artifactId, version };
  }
  if (pick !== MEMORY_ALWAYS_ON_DISCARD_PREFIX + id)
    throw new ApiError("bad_request", "Unknown memory confirmation option.");
  const res = await discardMemoryAlwaysOnProposal(env, user, proposal, ctx);
  if (!res.discarded) return readDiscardResult(env, user, proposal);
  return {
    alwaysOn: false,
    discarded: true,
    ...(res.reverted ? { reverted: true } : {}),
    artifactId,
    version: res.version ?? version,
  };
}

// A concurrent discard may have finalized just after the caller read its binding.
export async function readDiscardResult(
  env: Env,
  user: Member,
  proposal: MemoryAlwaysOnProposalRow,
): Promise<MemoryAlwaysOnDecisionResult> {
  const state = await readMemoryAlwaysOnDiscardState(env, proposal.id, user.id);
  const fresh = state.proposal ?? proposal;
  if (fresh.version > 1) {
    if (fresh.revertedVersion !== null) {
      return {
        alwaysOn: false,
        discarded: true,
        reverted: true,
        artifactId: fresh.artifactId,
        version: fresh.revertedVersion,
      };
    }
    return {
      alwaysOn: false,
      discarded: false,
      artifactId: fresh.artifactId,
      version: state.currentVersion ?? fresh.version,
    };
  }
  const trashed = fresh.discardedArtifact === 1;
  return {
    alwaysOn: false,
    discarded: trashed,
    artifactId: fresh.artifactId,
    version: trashed ? fresh.version : (state.currentVersion ?? fresh.version),
  };
}
