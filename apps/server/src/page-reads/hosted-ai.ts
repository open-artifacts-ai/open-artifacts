import type { Env } from "../env.js";
import { runtimeStub } from "../runtime/do.js";
import { docsAvailable } from "../services/docs-available.js";
import { type PageProof, pageOf } from "./proof.js";

export type HostedAiStatusFrame = {
  agentKey: string;
  threadId?: string;
  phase: string;
  label: string;
  model?: string;
  active: boolean;
};

/**
 * Emits a hosted built-in agent live status frame over the artifact's `/events`
 * WebSocket channel, gated by an already-verified page proof (#5211).
 */
export async function broadcastAiStatus(
  env: Env,
  proof: PageProof<"comments.write">,
  status: HostedAiStatusFrame,
): Promise<void> {
  const artifactId = pageOf(proof, "comments.write");
  try {
    await runtimeStub(env, artifactId).broadcastAiStatus(status);
  } catch {
    // Best-effort live indicator; never fail an AI turn if no sockets are open.
  }
}

/**
 * Reads live collaborative Doc markdown from the DocRoom when bound and Docs
 * are available, gated by a verified `view` proof (#5211).
 */
export async function readLiveDocText(
  env: Env,
  proof: PageProof<"view">,
): Promise<string | null> {
  const rooms = env.DOC_ROOM;
  if (!rooms || !docsAvailable(env)) return null;
  const artifactId = pageOf(proof, "view");
  try {
    return await rooms.get(rooms.idFromName(artifactId)).markdown();
  } catch {
    return null;
  }
}
