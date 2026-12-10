import type { Member, SaveMemoryInput, SaveMemoryOutput } from "@oa/shared";
import type { Env } from "../env.js";
import type { MemoryCredential, MemoryWriteGuard } from "../mcp/memory-auth.js";
import { type RequestCaller, saveMemoryCore } from "../page-reads/index.js";
import type { AgentAttr } from "./agent-usage.js";
import { attachAlwaysOnConfirmCard } from "./memory-always-on.js";

export {
  CLOSE_MATCHES,
  ensureMemoryRoot,
  ensureProjectFolder,
  forgetMemory,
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
  memoryAlwaysOnDecision,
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
  },
): Promise<SaveMemoryOutput> {
  const res = await saveMemoryCore(env, user, rawInput, agent, ctx, {
    writeGuard: opts?.writeGuard,
    credential: opts?.credential,
  });
  if (!res.alwaysOnConfirmNeeded) return res.output;
  const proposal = await attachAlwaysOnConfirmCard({
    env,
    user,
    agent,
    caller: opts?.caller,
    credential: opts?.credential,
    writeGuard: opts?.writeGuard,
    ...res.alwaysOnConfirmNeeded,
  });
  return {
    ...res.output,
    alwaysOnProposal: proposal,
  };
}
