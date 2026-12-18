import type { Env } from "../env.js";

// Original browser controls and standalone answers spend the same budget.
export const BUS_WRITE_KEY = "bus-write:u:";
export const STREAM_APPROVE_KEY = "bus-skapprove:u:";

/** RL_ANON under each key. Refuse when unbound outside dev. */
export async function overLimit(env: Env, keys: string[]): Promise<boolean> {
  const rl = env.RL_ANON as RateLimit | undefined;
  if (!rl) return env.ENVIRONMENT !== "dev";
  for (const key of keys) if (!(await rl.limit({ key })).success) return true;
  return false;
}
