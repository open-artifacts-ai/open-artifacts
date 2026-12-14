import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { audit, userActor } from "../services/audit.js";

export type LinkedAgentOverrideRow = {
  identity: string | null;
  userId: string | null;
  updatedAt: number | null;
};

/**
 * #4286: reads an artifact's explicit linked_agent override columns.
 * Returns null if the artifact does not exist or is deleted.
 */
export async function readLinkedAgentOverrideRow(
  env: Env,
  artifactId: string,
): Promise<LinkedAgentOverrideRow | null> {
  return (
    (await stmt(
      env.DB,
      `select linked_agent_identity as identity, linked_agent_user_id as userId,
       linked_agent_updated_at as updatedAt
       from artifacts where id = ? and deleted_at is null`,
    )
      .bind(artifactId)
      .first<LinkedAgentOverrideRow>()) ?? null
  );
}

/**
 * #4286: atomically updates an artifact's explicit linked_agent override
 * columns (or records an explicit unlink when `identityJson` is null) and
 * logs the `artifact.agent_relinked` audit event.
 */
export async function writeLinkedAgentOverride(
  env: Env,
  artifactId: string,
  identityJson: string | null,
  ownerUserId: string | null,
  now: number,
  actorUserId: string,
  agentName: string | null,
): Promise<void> {
  await env.DB.batch([
    stmt(
      env.DB,
      `update artifacts set linked_agent_identity = ?,
       linked_agent_user_id = ?,
       linked_agent_updated_at = ?
       where id = ? and deleted_at is null`,
    ).bind(identityJson, ownerUserId, now, artifactId),
    audit(
      env,
      "artifact.agent_relinked",
      { type: "artifact", id: artifactId },
      userActor(actorUserId),
      { detail: { agent: agentName } },
    ),
  ]);
}
