import type { Env } from "../env.js";
import { logError } from "../log.js";
import { runtimeStub } from "../runtime/do.js";
import {
  agentTouch,
  type ViewerAgent,
} from "../runtime/viewer-presence-agent.js";
import { callerOfProof, type PageProof, pageOf } from "./proof.js";

/** Only an artifact read needs an extra runtime call. Data and publish carry
 * their touch on the original RPC, after their access checks. */
export function touchViewerAgentLater(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  proof: PageProof<"view">,
  agent: ViewerAgent | undefined,
  activity?: string,
) {
  if (!agent) return;
  const artifactId = pageOf(proof, "view");
  const caller = callerOfProof(proof, "view");
  if (caller.kind !== "user" || agent.ownerActor !== `u:${caller.user.id}`)
    return;
  const task = agentTouch(env, artifactId, agent, false, activity)
    .then(
      (touch) => touch && runtimeStub(env, artifactId).touchViewerAgent(touch),
    )
    .catch((e) => logError("viewer_presence_touch_failed", e));
  ctx?.waitUntil(task);
}
