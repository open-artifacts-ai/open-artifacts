import type { Member } from "@oa/shared";
import { isId, type RelinkAgentBody } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { audit, userActor } from "./audit.js";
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
    const stmts = [
      stmt(
        env.DB,
        `update artifacts set linked_agent_identity = null,
         linked_agent_user_id = null,
         linked_agent_updated_at = ?
         where id = ? and deleted_at is null`,
      ).bind(now, artifactId),
      audit(
        env,
        "artifact.agent_relinked",
        { type: "artifact", id: artifactId },
        userActor(user.id),
        { detail: { agent: null } },
      ),
    ];
    await env.DB.batch(stmts);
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

  const stmts = [
    stmt(
      env.DB,
      `update artifacts set linked_agent_identity = ?,
       linked_agent_user_id = ?,
       linked_agent_updated_at = ?
       where id = ? and deleted_at is null`,
    ).bind(identityJson, user.id, now, artifactId),
    audit(
      env,
      "artifact.agent_relinked",
      { type: "artifact", id: artifactId },
      userActor(user.id),
      { detail: { agent: target.address.name } },
    ),
  ];
  await env.DB.batch(stmts);
}
