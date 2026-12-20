import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

export function assistant(env: Env, userId: string) {
  const ns = env.ASSISTANT_AGENT;
  if (!ns)
    throw new ApiError("ai_unavailable", "The assistant is unavailable.");
  return ns.get(ns.idFromName(`assistant:${userId}`));
}
