import type { Member } from "@oa/shared";
import { isId, type RelinkAgentBody } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { writeLinkedAgentOverride } from "../page-reads/index.js";
import { agentIdentityOf } from "./bus.js";
import { agentRoster } from "./comment-agents.js";

export async function relinkAgent(
  env: Env,
  user: Member,
  artifactId: string,
  body: RelinkAgentBody,
): Promise<void> {
  if (!isId(artifactId)) throw new ApiError("not_found", "Not found");

  const now = Date.now();

  if (body.agentKey === null) {
    await writeLinkedAgentOverride(
      env,
      artifactId,
      null,
      null,
      now,
      user.id,
      null,
    );
    return;
  }

  const roster = await agentRoster(env, artifactId, user.id, true, true);
  const target = roster.find(
    (a) => a.key === body.agentKey && a.userId === user.id,
  );
  if (!target)
    throw new ApiError(
      "bad_request",
      "Unknown agent key or the agent does not belong to your hub.",
    );

  const identity = await agentIdentityOf(env, user.id, target.address);
  const identityJson = JSON.stringify({
    namespace: target.address.namespace,
    name: target.address.name,
    ...(identity
      ? { identityId: identity.identityId, kind: identity.kind }
      : {}),
  });

  await writeLinkedAgentOverride(
    env,
    artifactId,
    identityJson,
    user.id,
    now,
    user.id,
    target.address.name,
  );
}
