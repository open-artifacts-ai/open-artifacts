import { type Ctx, say } from "../context.ts";

/**
 * #3393: compatibility no-op for installs whose `~/.gemini/config/plugins/oa-bus/hooks.json`
 * still has the removed `PreToolUse` (`agy-call`) hook until `oa-bus install` rewrites it.
 * Antigravity sessions now link directly on the server via `_meta["antigravity.google/conversation_id"]`,
 * so this shim never reads configs, spawns `ps`, or dials the daemon.
 */
export async function agyCall(ctx: Ctx): Promise<number> {
  // PreToolUse requires a decision. Delegate to agy's normal permission checks.
  say(ctx, JSON.stringify({ decision: "allow" }));
  return 0;
}
