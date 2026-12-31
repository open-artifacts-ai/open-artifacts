import type {
  ForgetMemoryInput,
  ForgetMemoryOutput,
  Member,
  MemoryAlwaysOnToggleOutput,
  SaveMemoryInput,
  SaveMemoryOutput,
} from "@oa/shared";
import { viewerPath } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import type { MemoryCredential, MemoryWriteGuard } from "../mcp/memory-auth.js";
import {
  demoteMemoryAlwaysOn,
  findPendingMemoryAlwaysOnProposal,
  forgetMemory as forgetMemoryCore,
  memoryItemForAlwaysOnToggle,
  type RequestCaller,
  saveMemoryCore,
} from "../page-reads/index.js";
import type { AgentAttr } from "./agent-usage.js";
import { audit, userActor } from "./audit.js";
import {
  attachAlwaysOnConfirmCard,
  withdrawRejectedMemoryAlwaysOnCards,
} from "./memory-always-on.js";

export {
  CLOSE_MATCHES,
  ensureMemoryRoot,
  ensureProjectFolder,
  formatMemoryReaches,
  type LoadedAlwaysOnItem,
  loadAlwaysOnForInstructions,
  loadMemory,
  MEMORY_FILE,
  MEMORY_ROOT_NAME,
  type MemoryConsentSummary,
  memoryConsentSummary,
  memoryFolderMeta,
  memoryRead,
  memorySearch,
  projectFolder,
  projectFolderNames,
  SAVE_MESSAGE,
} from "../page-reads/index.js";
export {
  isDiscardedV1ProposalOption,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
} from "./memory-always-on.js";

type Ctx = Pick<ExecutionContext, "waitUntil"> | undefined;

/**
 * Saves a memory item and, when an always-on confirmation is required
 * (Leo's decision La72ZFBH7y8rU2RR: confirm-card), posts the server-authored
 * tap-confirm Ask card on the saved memory page.
 */
export async function saveMemory(
  env: Env,
  user: Member,
  rawInput: SaveMemoryInput,
  agent: AgentAttr | null,
  ctx?: Ctx,
  opts?: {
    caller?: RequestCaller;
    credential?: MemoryCredential;
    writeGuard?: MemoryWriteGuard;
    busNamespace?: string;
    allowWorkspace?: boolean;
    onSaved?: () => void;
  },
): Promise<SaveMemoryOutput> {
  const res = await saveMemoryCore(env, user, rawInput, agent, ctx, {
    writeGuard: opts?.writeGuard,
    credential: opts?.credential,
    busNamespace: opts?.busNamespace,
    allowWorkspace: opts?.allowWorkspace,
  });
  opts?.onSaved?.();
  // #4354: an edit rejected every pending always-on proposal on the item in
  // its D1 batch; withdraw those cards too so none stays open that D1 can
  // never confirm. With a new proposal, they name its card as the replacement.
  const supersededAt = res.supersededAt;
  const withdrawSuperseded = async (replacedBy?: {
    artifactId: string;
    threadId: string;
    commentId: string;
  }) => {
    if (supersededAt === undefined) return;
    await withdrawRejectedMemoryAlwaysOnCards(
      env,
      res.output.id,
      supersededAt,
      replacedBy,
    );
  };
  if (!res.alwaysOnConfirmNeeded) {
    await withdrawSuperseded();
    return res.output;
  }
  let proposal: Awaited<ReturnType<typeof attachAlwaysOnConfirmCard>>;
  try {
    proposal = await attachAlwaysOnConfirmCard({
      env,
      user,
      agent,
      caller: opts?.caller,
      credential: opts?.credential,
      writeGuard: opts?.writeGuard,
      allowWorkspace: opts?.allowWorkspace,
      ...res.alwaysOnConfirmNeeded,
    });
  } catch (error) {
    await withdrawSuperseded();
    throw error;
  }
  await withdrawSuperseded({
    artifactId: proposal.artifactId,
    threadId: proposal.threadId,
    commentId: proposal.commentId,
  });
  return {
    ...res.output,
    alwaysOnProposal: proposal,
  };
}

/**
 * Forgets a memory item; #4354: then withdraws the Ask cards of the pending
 * always-on proposals the forget rejected, so none stays open on the trashed
 * page or in the asks list.
 */
export async function forgetMemory(
  env: Env,
  user: Member,
  rawInput: ForgetMemoryInput,
  ctx?: Ctx,
  opts?: {
    writeGuard?: MemoryWriteGuard;
    review?: { title: string; folderId: string };
  },
): Promise<ForgetMemoryOutput> {
  let batchAt: number | undefined;
  const out = await forgetMemoryCore(env, user, rawInput, ctx, {
    ...opts,
    onBatchAt: (at) => {
      batchAt = at;
    },
  });
  if (batchAt !== undefined)
    await withdrawRejectedMemoryAlwaysOnCards(env, out.id, batchAt);
  return out;
}

/**
 * #4478: the owner's row-menu Always-on toggle. `alwaysOn: true` goes through
 * the same save path agents use, so it opens the Ask card and the budget checks
 * run exactly as for an agent proposal (the rule stays off until the owner
 * confirms there); a repeat while one is pending returns that same card. `false`
 * demotes at once, withdraws any pending proposal and its Ask card, and leaves
 * every other memory alone.
 * Only the owner's own memory resolves; anyone else gets the same not-found.
 */
export async function setMemoryAlwaysOn(
  env: Env,
  user: Member,
  id: string,
  alwaysOn: boolean,
  ctx?: Ctx,
): Promise<MemoryAlwaysOnToggleOutput> {
  const item = await memoryItemForAlwaysOnToggle(env, user.id, id);
  if (!item) throw new ApiError("not_found", "Not found");
  if (alwaysOn && item.alwaysOn) return { id, alwaysOn: true };
  // A proposal is already pending: hand back its existing Ask card so a second
  // Make Always-on opens nothing new (no version saved, no second card).
  if (alwaysOn && item.pending) {
    const open = await findPendingMemoryAlwaysOnProposal(env, user.id, id);
    return {
      id,
      alwaysOn: false,
      ...(open
        ? {
            proposal: {
              proposalId: open.id,
              status: "pending" as const,
              artifactId: open.askArtifactId,
              threadId: open.threadId,
              commentId: open.commentId,
              url: `${appOrigin(env)}${viewerPath(open.askArtifactId)}?thread=${encodeURIComponent(open.threadId)}`,
            },
          }
        : {}),
    };
  }
  if (!alwaysOn && !item.alwaysOn && !item.pending)
    return { id, alwaysOn: false };
  if (!alwaysOn) {
    // The safety action: a dedicated demote gated on live membership only.
    const at = await demoteMemoryAlwaysOn(env, user.id, id, (when) =>
      audit(
        env,
        "memory.always_on_change",
        { type: "artifact", id },
        userActor(user.id),
        { spaceId: user.id, detail: { to: "off" }, when },
      ),
    );
    await withdrawRejectedMemoryAlwaysOnCards(env, id, at);
    return { id, alwaysOn: false };
  }
  const res = await saveMemory(
    env,
    user,
    {
      id,
      title: item.title,
      summary: item.summary,
      body: item.body,
      expectedVersion: item.version,
      alwaysOn,
      ...(item.project ? { project: item.project } : {}),
    } as never,
    null,
    ctx,
  );
  // The proposal's own record is the Ask card; the audit row follows the save.
  // A failed audit insert is logged, never a 500 on a change that stands.
  try {
    await audit(
      env,
      "memory.always_on_change",
      { type: "artifact", id },
      userActor(user.id),
      { spaceId: user.id, detail: { to: "proposed" } },
    ).run();
  } catch (error) {
    logWarn("memory_always_on_audit_failed", error, { artifactId: id });
  }
  return {
    id,
    alwaysOn: false,
    ...(res.alwaysOnProposal ? { proposal: res.alwaysOnProposal } : {}),
  };
}
