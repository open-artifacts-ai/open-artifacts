import { MEMORY_MCP_PATH, type Member, type TokenScope } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { getUserWithEpoch } from "../services/users.js";
import { lookupUserGrant } from "./oauth-api.js";
import { oauthStoreMode } from "./oauth-store.js";
import { mcpResource } from "./server.js";

/**
 * The credential backing a `/memory/mcp` request (#3895).
 * Verified live before any memory write side effect (creating root folder,
 * memory_projects row, or memory page), AND re-verified atomically inside the
 * D1 write batch (`memoryCredentialGuardSql`).
 *
 * #3847: bus machine tokens (`oa_machine_...`) are scoped strictly to `/mcp`
 * and are unconditionally refused on `/memory/mcp`.
 */
export type MemoryCredential =
  | { kind: "oauth_grant"; grantId: string | null; issuedAt?: number }
  | { kind: "pat"; tokenId: string; scope: TokenScope }
  | { kind: "machine"; machineId: string };

/**
 * SQL predicate fragment `{ sql, params }` embedded directly into D1 write
 * batches so revocation, expiry, or status changes mid-flight commit zero rows.
 */
export type MemoryWriteGuard = {
  sql: string;
  params: unknown[];
};

/**
 * Builds the credential-level SQL predicate for `#3895` atomic write batches:
 * - PAT: token row still exists for this user, `revoked_at is null`, `scope <> 'read'`.
 * - OAuth grant: `users.status_changed_at` has not overtaken `issuedAt`, AND
 *   in `d1` mode the grant row is still live in `oauth_kv`, or in `kv`/`dual`
 *   mode no revocation tombstone or expiry exists in `oauth_kv`.
 * - Machine token: always `0` (fail closed; #3847 machine token isolation).
 */
export function memoryCredentialGuardSql(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  nowMs = Date.now(),
): MemoryWriteGuard {
  if (cred.kind === "machine") {
    return { sql: "0", params: [] };
  }
  if (cred.kind === "pat") {
    if (cred.scope === "read") return { sql: "0", params: [] };
    return {
      sql: `exists (select 1 from tokens tok where tok.id = ? and tok.user_id = ? and tok.revoked_at is null and tok.scope <> 'read')`,
      params: [cred.tokenId, userId],
    };
  }
  // cred.kind === "oauth_grant"
  if (!cred.grantId) return { sql: "0", params: [] };
  const grantKey = `grant:${userId}:${cred.grantId}`;
  const nowS = Math.floor(nowMs / 1000);
  const statusCheck = `exists (select 1 from users ug where ug.id = ? and (ug.status_changed_at is null or ? > ug.status_changed_at))`;
  const mode = oauthStoreMode(env);
  if (mode === "d1") {
    return {
      sql: `(${statusCheck} and exists (select 1 from oauth_kv ok where ok.key = ? and (ok.expires_at is null or ok.expires_at > ?)))`,
      params: [userId, cred.issuedAt ?? 0, grantKey, nowS],
    };
  }
  // kv / dual: every revokeGrant writes a tombstone (`expires_at = -now <= nowS`) in oauth_kv.
  return {
    sql: `(${statusCheck} and not exists (select 1 from oauth_kv ok where ok.key = ? and ok.expires_at is not null and ok.expires_at <= ?))`,
    params: [userId, cred.issuedAt ?? 0, grantKey, nowS],
  };
}

/**
 * #3895 pre-write liveness check: verifies right before any side effect in
 * `save_memory` or `forget_memory` that:
 * 1. The member still exists and can still connect agents (`canConnect`).
 * 2. Their `/memory/mcp` OAuth grant or PAT is still live (not revoked, not
 *    expired, not outlived by a user status change, and not a read-only PAT
 *    or wrong-resource grant).
 * 3. #3847: machine tokens are unconditionally refused on `/memory/mcp`.
 *
 * Returns the freshly loaded `Member` row from D1 so downstream create checks
 * use live role/restriction state.
 */
export async function verifyMemoryWriteCredential(
  env: Env,
  userId: string,
  cred: MemoryCredential,
): Promise<Member> {
  if (cred.kind === "machine") {
    throw new ApiError(
      "unauthorized",
      "Machine tokens issued for /mcp are not authorized for /memory/mcp.",
    );
  }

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

  // cred.kind === "pat"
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
