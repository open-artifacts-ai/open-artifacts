import { isMachineToken } from "@oa/bus-protocol";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { sha256Hex } from "../util/crypto.js";

const LAST_USED_MS = 60_000;

const MACHINE_BY_HASH = `select id, user_id as userId, label, revoked_at as revokedAt,
    last_used_at as lastUsedAt from bus_machines where token_hash = ?1`;

const TOUCH_MACHINE = `update bus_machines set last_used_at = ?2
  where id = ?1 and revoked_at is null and (last_used_at is null or last_used_at <= ?3)`;

export type VerifiedMachine = {
  id: string;
  userId: string;
  label: string;
};

/**
 * Verifies a bus machine token (`oa_machine_...`) against D1 `bus_machines`.
 * Returns null if the token format is invalid, unknown, or revoked.
 * Updates `last_used_at` at most once per minute via `waitUntil`.
 */
export async function verifyMachineToken(
  env: Env,
  token: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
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
  const now = Date.now();
  if (m.lastUsedAt === null || m.lastUsedAt <= now - LAST_USED_MS) {
    const touch = stmt(env.DB, TOUCH_MACHINE)
      .bind(m.id, now, now - LAST_USED_MS)
      .run()
      .then(() => undefined);
    if (ctx) ctx.waitUntil(touch);
    else await touch;
  }
  return { id: m.id, userId: m.userId, label: m.label };
}
