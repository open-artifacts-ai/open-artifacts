import {
  MCP_PATH,
  MEMORY_MCP_PATH,
  type Member,
  type PatScope,
  type TokenScope,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { mintHostedAiJobCaller } from "../page-reads/index.js";
import { isGrantDisabled } from "../services/agent-usage.js";
import { getUserWithEpoch } from "../services/users.js";
import {
  DESKTOP_ACTIVE,
  desktopGrantActive,
  lookupUserGrant,
} from "./oauth-api.js";
import { freshOAuthEnv, oauthStoreMode } from "./oauth-store.js";
import { type McpEndpoint, mcpResource } from "./server.js";

/**
 * The credential backing a `/memory/mcp` request (#3895).
 * Verified live before any memory write side effect (creating root folder,
 * memory_projects row, or memory page), AND re-verified atomically inside the
 * D1 write batch (`memoryCredentialGuardSql`) and post-fetch read rechecks
 * (`memoryReadCredentialGuardSql`).
 *
 * #3847: bus machine tokens (`oa_machine_...`) are scoped strictly to `/mcp`
 * and are unconditionally refused on `/memory/mcp`.
 */
export type MemoryCredential =
  // In-process only. Never parsed from a request, never valid for writes.
  | { kind: "assistant_read"; userId: string; sessionEpoch: number }
  | {
      kind: "assistant_forget";
      userId: string;
      sessionEpoch: number;
      reviewId: string;
      noteId: string;
      version: number;
      folderId: string;
      title: string;
      payload: string;
    }
  // In-process review queue only, bound to the exact validated batch.
  | {
      kind: "assistant_stage";
      userId: string;
      sessionEpoch: number;
      payloadHash: string;
    }
  // Internal save only. Null binds a create. An update pins one existing note.
  | {
      kind: "assistant_save";
      userId: string;
      sessionEpoch: number;
      target: string | null;
    }
  | {
      kind: "oauth_grant";
      grantId: string | null;
      /** SHA-256 hex token id of the individual OAuth access token (`token:<userId>:<grantId>:<tokenId>`). */
      tokenId?: string | null;
      /** Individual access token expiry in Unix seconds (`ctx.auth?.expiresAt`). */
      expiresAt?: number | null;
      issuedAt?: number;
      /** Present only for a grant issued with a Desktop sign-in. */
      desktopTokenId?: string;
    }
  | {
      kind: "pat";
      tokenId: string;
      scope: TokenScope;
      /** #5782: fine-grained scopes when authenticated by a scoped PAT (null/undefined = legacy). */
      scopes?: readonly PatScope[] | null;
    }
  | { kind: "machine"; machineId: string }
  /** The MCP gateway's hosted sign-in (cloud #849 Slice 3): a grant id from the gateway, never a token. */
  | { kind: "gateway_grant"; grantId: string };

/**
 * SQL predicate fragment `{ sql, params }` embedded directly into D1 write
 * batches and post-fetch read rechecks so revocation, expiry, or status changes
 * mid-flight commit zero rows and release no content.
 */
export type MemoryWriteGuard = {
  sql: string;
  params: unknown[];
  /**
   * Optional live pre-commit check executed immediately before `db.batch`
   * commits (used in `kv` and `dual` OAuth modes to re-verify the live KV
   * grant and access token — not revoked, not expired — right before commit).
   */
  beforeCommit?: () => Promise<void>;
};

/**
 * Computes the individual OAuth access-token id (lowercase SHA-256 hex) matching
 * `@cloudflare/workers-oauth-provider`'s `token:<userId>:<grantId>:<id>` KV key.
 */
export async function oauthTokenIdOf(accessToken: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(accessToken),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

type StoredOAuthAccessToken = {
  id?: string;
  grantId?: string;
  userId?: string;
  expiresAt?: number;
  audience?: string | string[];
};

/**
 * Direct read of the provider's individual access-token record
 * (`token:<userId>:<grantId>:<tokenId>`). Returns null when absent, revoked,
 * expired, or bound to another user/grant.
 */
export async function lookupUserAccessToken(
  env: Env,
  userId: string,
  grantId: string,
  tokenId: string,
): Promise<StoredOAuthAccessToken | null> {
  const t = await freshOAuthEnv(env).OAUTH_KV.get<StoredOAuthAccessToken>(
    `token:${userId}:${grantId}:${tokenId}`,
    "json",
  );
  if (!t) return null;
  if (t.userId && t.userId !== userId) return null;
  if (t.grantId && t.grantId !== grantId) return null;
  const nowS = Math.floor(Date.now() / 1000);
  if (typeof t.expiresAt === "number" && t.expiresAt <= nowS) return null;
  return t;
}

/**
 * Live uncached verification of an OAuth grant + individual access token
 * against the active store (`kv`, `dual`, or `d1`): verifies not revoked,
 * not expired, and bound to `endpoint` (`/memory/mcp` by default, or `/mcp`
 * for main workspace MCP reads).
 */
async function verifyLiveOAuthGrantAndToken(
  env: Env,
  userId: string,
  cred: Extract<MemoryCredential, { kind: "oauth_grant" }>,
  endpoint: McpEndpoint = MEMORY_MCP_PATH,
): Promise<void> {
  if (!cred.grantId || !cred.tokenId) {
    throw new ApiError(
      "unauthorized",
      "Your memory connection grant could not be verified.",
    );
  }
  const nowS = Math.floor(Date.now() / 1000);
  if (typeof cred.expiresAt === "number" && cred.expiresAt <= nowS) {
    throw new ApiError(
      "unauthorized",
      "Your memory access token expired. Reconnect to access memory.",
    );
  }
  const expectedRes = mcpResource(env, endpoint);
  const freshEnv = freshOAuthEnv(env);
  const [grant, accessToken, active, disabled] = await Promise.all([
    lookupUserGrant(freshEnv, userId, cred.grantId),
    lookupUserAccessToken(freshEnv, userId, cred.grantId, cred.tokenId),
    cred.desktopTokenId === undefined ||
      desktopGrantActive(env, userId, cred.desktopTokenId),
    isGrantDisabled(env, cred.grantId, userId),
  ]);
  if (disabled) {
    throw new ApiError(
      "unauthorized",
      "This app is currently disabled in Settings.",
    );
  }
  if (!grant || !active) {
    throw new ApiError(
      "unauthorized",
      "Your memory connection grant was revoked. Reconnect to access memory.",
    );
  }
  const grantExp = (grant as { expiresAt?: unknown }).expiresAt;
  if (typeof grantExp === "number" && grantExp <= nowS) {
    throw new ApiError(
      "unauthorized",
      "Your memory connection grant expired. Reconnect to access memory.",
    );
  }
  const resource = (grant as { resource?: string }).resource;
  if (resource && resource !== expectedRes) {
    throw new ApiError(
      "unauthorized",
      endpoint === MEMORY_MCP_PATH
        ? "This OAuth grant is not bound to the memory endpoint."
        : "This OAuth grant is not bound to the MCP endpoint.",
    );
  }
  if (!accessToken) {
    throw new ApiError(
      "unauthorized",
      "Your memory access token was revoked or expired. Reconnect to access memory.",
    );
  }
  const aud = accessToken.audience;
  const audList = Array.isArray(aud) ? aud : aud ? [aud] : [];
  if (audList.length > 0 && !audList.includes(expectedRes)) {
    throw new ApiError(
      "unauthorized",
      endpoint === MEMORY_MCP_PATH
        ? "This OAuth access token is not bound to the memory endpoint."
        : "This OAuth access token is not bound to the MCP endpoint.",
    );
  }
}

export type MemoryReadCredentialOptions = {
  /**
   * True for main `/mcp` L2 memory reads (`memory_search`, `memory_read`),
   * where `/mcp` OAuth grants and `/mcp` machine tokens are live-verified.
   * Defaults to `false` (strict `/memory/mcp` endpoint binding and machine
   * token isolation per #3847).
   */
  allowWorkspace?: boolean;
};

type MemoryIntent =
  | { operation: "stage_memory_proposals"; payloadHash: string }
  | { operation: "save_memory"; target: string | null }
  | { operation: "forget_memory"; target: string; version: number };

function buildCredentialGuardSql(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  readOnlyOperation: boolean,
  opts?: MemoryReadCredentialOptions,
): MemoryWriteGuard {
  const allowWorkspace = opts?.allowWorkspace === true;
  if (
    cred.kind === "assistant_read" ||
    cred.kind === "assistant_stage" ||
    cred.kind === "assistant_save" ||
    cred.kind === "assistant_forget"
  ) {
    if (
      !readOnlyOperation ||
      cred.kind !== "assistant_read" ||
      userId !== cred.userId
    )
      return { sql: "0", params: [] };
    return {
      sql: "exists (select 1 from users ar where ar.id = ? and ar.status = 'active' and ar.session_epoch = ?)",
      params: [userId, cred.sessionEpoch],
    };
  }
  if (cred.kind === "machine") {
    if (!allowWorkspace) return { sql: "0", params: [] };
    return {
      sql: `exists (select 1 from bus_machines bm where bm.id = ? and bm.user_id = ? and bm.revoked_at is null)`,
      params: [cred.machineId, userId],
    };
  }
  if (cred.kind === "gateway_grant") {
    // Like a machine token: main /mcp only, never /memory/mcp.
    if (!allowWorkspace) return { sql: "0", params: [] };
    return {
      sql: `exists (select 1 from gateway_grants gg where gg.grant_id = ? and gg.user_id = ? and gg.revoked_at is null and gg.disabled_at is null)`,
      params: [cred.grantId, userId],
    };
  }
  if (cred.kind === "pat") {
    if (!readOnlyOperation) {
      if (cred.scopes != null) {
        if (!cred.scopes.includes("memory:write")) {
          return { sql: "0", params: [] };
        }
      } else if (cred.scope === "read") {
        return { sql: "0", params: [] };
      }
    }
    const scopeClause = readOnlyOperation
      ? ""
      : cred.scopes != null
        ? " and json_valid(tok.scopes) and exists (select 1 from json_each(tok.scopes) where value = 'memory:write')"
        : " and tok.scopes is null and tok.scope <> 'read'";
    return {
      sql: `exists (select 1 from tokens tok where tok.id = ? and tok.user_id = ? and tok.revoked_at is null and (tok.expires_at is null or tok.expires_at > cast(unixepoch('subsec') * 1000 as integer))${scopeClause})`,
      params: [cred.tokenId, userId],
    };
  }
  // cred.kind === "oauth_grant"
  if (!cred.grantId || !cred.tokenId) return { sql: "0", params: [] };
  const endpoint: McpEndpoint = allowWorkspace ? MCP_PATH : MEMORY_MCP_PATH;
  const grantKey = `grant:${userId}:${cred.grantId}`;
  const tokenKey = `token:${userId}:${cred.grantId}:${cred.tokenId}`;
  const statusCheck = `exists (select 1 from users ug where ug.id = ? and (ug.status_changed_at is null or ? > ug.status_changed_at)) and not exists (select 1 from agent_grants ag where ag.grant_id = ? and ag.user_id = ? and ag.disabled_at is not null)`;
  const hasExp = typeof cred.expiresAt === "number";
  // Compare against live SQLite unixepoch() at statement execution time (never a
  // precomputed JS timestamp) so mid-flight expiry or revocation aborts cleanly.
  const desktop = cred.desktopTokenId !== undefined;
  const expCheck =
    (hasExp ? ` and ? > unixepoch()` : "") +
    (desktop ? ` and ${DESKTOP_ACTIVE}` : "");
  const expParams = [
    ...(hasExp ? [cred.expiresAt] : []),
    ...(desktop ? [cred.desktopTokenId, userId] : []),
  ];
  const mode = oauthStoreMode(env);
  if (mode === "d1") {
    return {
      sql: `(${statusCheck}${expCheck} and exists (select 1 from oauth_kv ok where ok.key = ? and (ok.expires_at is null or ok.expires_at > unixepoch()) and (not json_valid(ok.value) or json_extract(ok.value, '$.expiresAt') is null or json_extract(ok.value, '$.expiresAt') > unixepoch())) and exists (select 1 from oauth_kv ot where ot.key = ? and (ot.expires_at is null or ot.expires_at > unixepoch()) and (not json_valid(ot.value) or json_extract(ot.value, '$.expiresAt') is null or json_extract(ot.value, '$.expiresAt') > unixepoch())))`,
      params: [
        userId,
        cred.issuedAt ?? 0,
        cred.grantId,
        userId,
        ...expParams,
        grantKey,
        tokenKey,
      ],
    };
  }
  // kv / dual: every revokeGrant / token delete writes a tombstone
  // (`expires_at = -now <= unixepoch()`) in oauth_kv, live/dual rows carry
  // expires_at / JSON expiresAt evaluated against SQLite unixepoch(), AND
  // `beforeCommit` re-verifies the live KV grant + access token (uncached,
  // not revoked, not expired) right before the D1 batch commits.
  return {
    sql: `(${statusCheck}${expCheck} and not exists (select 1 from oauth_kv ok where ok.key = ? and ((ok.expires_at is not null and ok.expires_at <= unixepoch()) or (json_valid(ok.value) and json_extract(ok.value, '$.expiresAt') is not null and json_extract(ok.value, '$.expiresAt') <= unixepoch()))) and not exists (select 1 from oauth_kv ot where ot.key = ? and ((ot.expires_at is not null and ot.expires_at <= unixepoch()) or (json_valid(ot.value) and json_extract(ot.value, '$.expiresAt') is not null and json_extract(ot.value, '$.expiresAt') <= unixepoch()))))`,
    params: [
      userId,
      cred.issuedAt ?? 0,
      cred.grantId,
      userId,
      ...expParams,
      grantKey,
      tokenKey,
    ],
    beforeCommit: () =>
      verifyLiveOAuthGrantAndToken(env, userId, cred, endpoint),
  };
}

/**
 * Builds the credential-level SQL predicate for `#3895` atomic write batches:
 * - PAT: token row still exists for this user, `revoked_at is null`, `scope <> 'read'`.
 * - OAuth grant: `users.status_changed_at` has not overtaken `issuedAt`, AND
 *   BOTH the grant row (`grant:<u>:<g>`) AND the individual access-token row
 *   (`token:<u>:<g>:<id>`) are live and unexpired against SQLite `unixepoch()`.
 * - Machine token: always `0` on `/memory/mcp` (fail closed; #3847 machine token isolation);
 *   on unified `/mcp` (`allowWorkspace: true`), verifies `bus_machines.revoked_at is null`.
 */
export function memoryCredentialGuardSql(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  intent?: MemoryIntent,
  opts?: MemoryReadCredentialOptions,
): MemoryWriteGuard {
  if (cred.kind === "assistant_forget") {
    if (
      cred.userId !== userId ||
      intent?.operation !== "forget_memory" ||
      intent.target !== cred.noteId ||
      intent.version !== cred.version
    )
      return { sql: "0", params: [] };
    // A one-use decision must already be consumed for this exact revision.
    // Apply the same guard before dispatch and in the note's mutation.
    const now = "cast(unixepoch('subsec') * 1000 as integer)";
    const plan = billingCreateEntitlementSql(env, true);
    return {
      sql: `exists (select 1 from users mu where mu.id=? and mu.status='active' and mu.session_epoch=?${plan.sql})
          and exists (select 1 from ask_effects ae where ae.id=? and ae.kind='assistant_memory_forget'
            and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=?
            and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
            and ae.payload_json=? and json_extract(ae.payload_json,'$.noteId')=ae.target_artifact_id
            and json_extract(ae.payload_json,'$.epoch')=? and json_extract(ae.payload_json,'$.version')=?
            and json_extract(ae.payload_json,'$.folderId')=? and json_extract(ae.payload_json,'$.title')=?
            and json_extract(ae.result_json,'$.optionId')='approve_once'
            and json_extract(ae.result_json,'$.result.state')='applying')`,
      params: [
        userId,
        cred.sessionEpoch,
        ...plan.params,
        cred.reviewId,
        userId,
        cred.noteId,
        cred.payload,
        cred.sessionEpoch,
        cred.version,
        cred.folderId,
        cred.title,
      ],
    };
  }
  if (cred.kind === "assistant_save" || cred.kind === "assistant_stage") {
    const matches =
      cred.kind === "assistant_save"
        ? intent?.operation === "save_memory" && intent.target === cred.target
        : intent?.operation === "stage_memory_proposals" &&
          intent.payloadHash === cred.payloadHash;
    if (cred.userId !== userId || !matches) return { sql: "0", params: [] };
    const plan = billingCreateEntitlementSql(env, true);
    return {
      sql: `exists (select 1 from users mu where mu.id=? and mu.status='active' and mu.session_epoch=?${plan.sql})`,
      params: [userId, cred.sessionEpoch, ...plan.params],
    };
  }
  return buildCredentialGuardSql(env, userId, cred, false, opts);
}

/**
 * Builds the credential-level SQL predicate for post-fetch memory read
 * rechecks (allows read-only PATs while still verifying live revocation/expiry
 * via SQLite `unixepoch()`; when `allowWorkspace: true` for main `/mcp`, also
 * live-verifies `/mcp` OAuth grants and `/mcp` machine tokens).
 */
export function memoryReadCredentialGuardSql(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  opts?: MemoryReadCredentialOptions,
): MemoryWriteGuard {
  return buildCredentialGuardSql(env, userId, cred, true, opts);
}

async function verifyMemoryCredential(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  readOnlyOperation: boolean,
  opts?: MemoryReadCredentialOptions,
): Promise<Member> {
  const allowWorkspace = opts?.allowWorkspace === true;
  if (cred.kind === "gateway_grant" && !allowWorkspace) {
    throw new ApiError(
      "unauthorized",
      "Gateway grants are not authorized for /memory/mcp.",
    );
  }
  if (cred.kind === "machine" && !allowWorkspace) {
    throw new ApiError(
      "unauthorized",
      "Machine tokens issued for /mcp are not authorized for /memory/mcp.",
    );
  }

  const row = await getUserWithEpoch(env, userId);
  if (!row || !canConnect(row.user)) {
    throw new ApiError(
      "unauthorized",
      "Only active members who can connect agents can access memory.",
    );
  }

  if (
    cred.kind === "assistant_read" ||
    cred.kind === "assistant_stage" ||
    cred.kind === "assistant_save" ||
    cred.kind === "assistant_forget"
  ) {
    if (
      !readOnlyOperation ||
      cred.kind !== "assistant_read" ||
      cred.userId !== userId ||
      row.sessionEpoch !== cred.sessionEpoch
    )
      throw new ApiError(
        "unauthorized",
        "This assistant operation is unavailable.",
      );
    return row.user;
  }
  if (cred.kind === "machine") {
    const live = await env.DB.prepare(
      `select 1 as ok from bus_machines
        where id = ?1 and user_id = ?2 and revoked_at is null`,
    )
      .bind(cred.machineId, userId)
      .first<{ ok: number }>();
    if (!live) {
      throw new ApiError("unauthorized", "Your machine token was revoked.");
    }
    return row.user;
  }

  if (cred.kind === "gateway_grant") {
    const live = await env.DB.prepare(
      `select 1 as ok from gateway_grants
        where grant_id = ?1 and user_id = ?2 and revoked_at is null and disabled_at is null`,
    )
      .bind(cred.grantId, userId)
      .first<{ ok: number }>();
    if (!live) {
      throw new ApiError(
        "unauthorized",
        "Your gateway grant was revoked or disabled.",
      );
    }
    return row.user;
  }

  if (cred.kind === "oauth_grant") {
    if (
      row.statusChangedAt !== null &&
      !((cred.issuedAt ?? 0) > row.statusChangedAt)
    ) {
      throw new ApiError(
        "unauthorized",
        "Your memory connection grant is no longer valid. Reconnect to access memory.",
      );
    }
    const endpoint: McpEndpoint = allowWorkspace ? MCP_PATH : MEMORY_MCP_PATH;
    await verifyLiveOAuthGrantAndToken(env, userId, cred, endpoint);
    return row.user;
  }

  // cred.kind === "pat"
  if (!readOnlyOperation) {
    if (cred.scopes != null) {
      if (!cred.scopes.includes("memory:write")) {
        throw new ApiError(
          "insufficient_scope",
          "This token does not have permission to change memory.",
        );
      }
    } else if (cred.scope === "read") {
      throw new ApiError(
        "insufficient_scope",
        "This API key is read-only and does not allow changing memory.",
      );
    }
  }
  const scopeClause = readOnlyOperation
    ? ""
    : cred.scopes != null
      ? " and json_valid(scopes) and exists (select 1 from json_each(scopes) where value = 'memory:write')"
      : " and scopes is null and scope <> 'read'";
  const live = await env.DB.prepare(
    `select 1 as ok from tokens
      where id = ?1 and user_id = ?2 and revoked_at is null
        and (expires_at is null or expires_at > cast(unixepoch('subsec') * 1000 as integer))${scopeClause}`,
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

/**
 * #3895 pre-write liveness check: verifies right before any side effect in
 * `save_memory` or `forget_memory` that:
 * 1. The member still exists and can still connect agents (`canConnect`).
 * 2. Their `/memory/mcp` OAuth grant + individual access token or PAT is still
 *    live (not revoked, not expired, not outlived by a user status change, and
 *    not a read-only PAT or wrong-resource grant/token).
 * 3. #3847: machine tokens are unconditionally refused on `/memory/mcp`.
 *
 * Returns the freshly loaded `Member` row from D1 so downstream create checks
 * use live role/restriction/billing state.
 */
export async function verifyMemoryWriteCredential(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  intent?: MemoryIntent,
  opts?: MemoryReadCredentialOptions,
): Promise<Member> {
  if (
    cred.kind === "assistant_stage" ||
    cred.kind === "assistant_save" ||
    cred.kind === "assistant_forget"
  ) {
    const live = await mintHostedAiJobCaller(env, userId);
    const guard = memoryCredentialGuardSql(env, userId, cred, intent, opts);
    if (
      !live ||
      !canConnect(live.user) ||
      capOfCaller(live.caller) !== null ||
      live.sessionEpoch !== cred.sessionEpoch ||
      guard.sql === "0" ||
      (cred.kind === "assistant_forget" &&
        !(await env.DB.prepare(`select 1 where ${guard.sql}`)
          .bind(...guard.params)
          .first()))
    )
      throw new ApiError(
        "unauthorized",
        "This assistant operation is unavailable.",
      );
    return live.user;
  }
  return await verifyMemoryCredential(env, userId, cred, false, opts);
}

/**
 * Post-fetch read liveness check for memory reads (`memory_read` /
 * `memory_search`): verifies live member eligibility (`canConnect`), non-revoked
 * OAuth grant + individual access token, PAT (read-only PATs permitted), or
 * (when `allowWorkspace: true` on main `/mcp`) non-revoked machine token.
 */
export async function verifyMemoryReadCredential(
  env: Env,
  userId: string,
  cred: MemoryCredential,
  opts?: MemoryReadCredentialOptions,
): Promise<Member> {
  return await verifyMemoryCredential(env, userId, cred, true, opts);
}
