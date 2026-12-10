import { MEMORY_MCP_PATH, type Member, type TokenScope } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { getUserWithEpoch } from "../services/users.js";
import { lookupUserGrant } from "./oauth-api.js";
import { mcpResource } from "./server.js";

/**
 * The credential backing a `/memory/mcp` request (#3895).
 * Verified live before any memory write side effect (creating root folder,
 * memory_projects row, or memory page).
 */
export type MemoryCredential =
  | { kind: "oauth_grant"; grantId: string | null; issuedAt?: number }
  | { kind: "pat"; tokenId: string; scope: TokenScope }
  | { kind: "machine"; machineId: string };

/**
 * #3895 pre-write liveness check: verifies right before any side effect in
 * `save_memory` or `forget_memory` that:
 * 1. The member still exists and can still connect agents (`canConnect`).
 * 2. Their `/memory/mcp` OAuth grant, PAT, or bus machine token is still live
 *    (not revoked, not expired, not outlived by a user status change, and not
 *    a read-only PAT or wrong-resource grant).
 *
 * Returns the freshly loaded `Member` row from D1 so downstream create checks
 * use live role/restriction state.
 */
export async function verifyMemoryWriteCredential(
  env: Env,
  userId: string,
  cred: MemoryCredential,
): Promise<Member> {
  const row = await getUserWithEpoch(env, userId);
  if (!row || !canConnect(row.user)) {
    throw new ApiError(
      "unauthorized",
      "Only active members who can connect agents can change memory.",
    );
  }

  if (cred.kind === "oauth_grant") {
    if (
      row.statusChangedAt !== null &&
      !((cred.issuedAt ?? 0) > row.statusChangedAt)
    ) {
      throw new ApiError(
        "unauthorized",
        "Your memory connection grant is no longer valid. Reconnect to change memory.",
      );
    }
    if (!cred.grantId) {
      throw new ApiError(
        "unauthorized",
        "Your memory connection grant could not be verified.",
      );
    }
    const grant = await lookupUserGrant(env, userId, cred.grantId);
    if (!grant) {
      throw new ApiError(
        "unauthorized",
        "Your memory connection grant was revoked. Reconnect to change memory.",
      );
    }
    const resource = (grant as { resource?: string }).resource;
    if (resource && resource !== mcpResource(env, MEMORY_MCP_PATH)) {
      throw new ApiError(
        "unauthorized",
        "This OAuth grant is not bound to the memory endpoint.",
      );
    }
    return row.user;
  }

  if (cred.kind === "pat") {
    if (cred.scope === "read") {
      throw new ApiError(
        "insufficient_scope",
        "This API key is read-only and does not allow changing memory.",
      );
    }
    const live = await env.DB.prepare(
      `select 1 as ok from tokens
        where id = ?1 and user_id = ?2 and revoked_at is null and scope <> 'read'`,
    )
      .bind(cred.tokenId, userId)
      .first<{ ok: number }>();
    if (!live) {
      throw new ApiError(
        "unauthorized",
        "Your API token was revoked or expired.",
      );
    }
    return row.user;
  }

  // cred.kind === "machine"
  const liveMachine = await env.DB.prepare(
    `select 1 as ok from bus_machines
      where id = ?1 and user_id = ?2 and revoked_at is null`,
  )
    .bind(cred.machineId, userId)
    .first<{ ok: number }>();
  if (!liveMachine) {
    throw new ApiError("unauthorized", "This bus machine was revoked.");
  }
  return row.user;
}
