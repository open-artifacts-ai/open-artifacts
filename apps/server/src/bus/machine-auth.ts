import { isMachineToken } from "@oa/bus-protocol";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { sha256Hex } from "../util/crypto.js";

const LAST_USED_MS = 60_000;

const MACHINE_BY_HASH = `select id, user_id as userId, label, revoked_at as revokedAt,
    last_used_at as lastUsedAt from bus_machines where token_hash = ?1`;

/**
 * Only refreshes `last_used_at` on a machine that has already connected a bus
 * daemon (`/bus/connect`). Never transitions `last_used_at` from NULL to
 * non-null on `/mcp` use alone, because `machineLinkState()` and
 * `hasConnectedMachine()` use `last_used_at is not null` to mean a daemon has
 * connected.
 */
const TOUCH_MACHINE = `update bus_machines set last_used_at = ?2
  where id = ?1 and revoked_at is null and last_used_at is not null and last_used_at <= ?3`;

export type VerifiedMachine = {
  id: string;
  userId: string;
  label: string;
  lastUsedAt: number | null;
};

/**
 * Verifies a bus machine token (`oa_machine_...`) against D1 `bus_machines`.
 * Returns null if the token format is invalid, unknown, or revoked.
 * Does NOT update `last_used_at` — callers must call `touchMachine` only after
 * confirming the user is active and passes `canConnect(user)`.
 */
export async function verifyMachineToken(
  env: Env,
  token: string,
): Promise<VerifiedMachine | null> {
  if (!isMachineToken(token)) return null;
  const m = await stmt(env.DB, MACHINE_BY_HASH)
    .bind(await sha256Hex(token))
    .first<{
      id: string;
      userId: string;
      label: string;
      revokedAt: number | null;
      lastUsedAt: number | null;
    }>();
  if (!m || m.revokedAt !== null) return null;
  return {
    id: m.id,
    userId: m.userId,
    label: m.label,
    lastUsedAt: m.lastUsedAt,
  };
}

/**
 * Records throttled `/mcp` activity on a machine that has already connected a
 * bus daemon (`lastUsedAt !== null`), without conflating daemon-less `/mcp`
 * calls with a live daemon connection.
 */
export async function touchMachine(
  env: Env,
  machine: VerifiedMachine,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  if (machine.lastUsedAt === null) return true;
  const now = Date.now();
  if (machine.lastUsedAt <= now - LAST_USED_MS) {
    const touch = stmt(env.DB, TOUCH_MACHINE)
      .bind(machine.id, now, now - LAST_USED_MS)
      .run()
      .then(() => undefined);
    if (ctx) ctx.waitUntil(touch);
    else await touch;
  }
  return true;
}
