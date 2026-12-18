import type { Env } from "../env.js";

/** A stored preview effect lives this long (the confirm token's own life). */
export const CONFIRM_EFFECT_TTL_MS = 10 * 60_000;

/** D1 queries the sweep starts: its slot of the nightly cron's 50 (cron.ts). */
export const CONFIRM_SWEEP_QUERIES = 2;

/**
 * Drops the effects (and their members) older than the token life. Later
 * previews call it too; the daily cron is the backstop (#1499, "Previews and
 * confirmation"). Returns the number of effect rows removed.
 */
export async function sweepConfirmEffects(
  env: Env,
  now: number,
): Promise<number> {
  const cutoff = now - CONFIRM_EFFECT_TTL_MS;
  const [a] = await env.DB.batch([
    env.DB.prepare("delete from confirm_effects where created_at < ?").bind(
      cutoff,
    ),
    env.DB.prepare(
      "delete from confirm_effect_members where created_at < ?",
    ).bind(cutoff),
  ]);
  return a?.meta.changes ?? 0;
}
