import type { Env } from "../env.js";

/** RL_ANON under each key. Refuse when unbound outside dev. */
export async function overLimit(env: Env, keys: string[]): Promise<boolean> {
  const rl = env.RL_ANON as RateLimit | undefined;
  if (!rl) return env.ENVIRONMENT !== "dev";
  for (const key of keys) if (!(await rl.limit({ key })).success) return true;
  return false;
}
