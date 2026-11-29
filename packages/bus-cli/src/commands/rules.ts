import {
  daemonSocketPath,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
import { daemonHabits } from "@oa/bus-ipc";
import { CodexThreadIdSchema } from "@oa/bus-protocol";
import type { Ctx } from "../context.ts";

/** Overall timeout for the Codex SessionStart hook CLI (#3043). */
export const CODEX_HOOK_TIMEOUT_MS = 3_000;

/** Bound for reading Codex's SessionStart stdin payload (#3393). */
const CODEX_HOOK_STDIN_TIMEOUT_MS = 200;
const CODEX_HOOK_STDIN_MAX = 64 * 1024;

/**
 * #3393: extracts Codex's `session_id` (or `thread_id`) from the SessionStart
 * hook's stdin JSON, validated against `CodexThreadIdSchema`. Never throws.
 */
export function parseCodexHookThread(text: string): string | undefined {
  if (!text) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  const parsed = CodexThreadIdSchema.safeParse(d.session_id ?? d.thread_id);
  return parsed.success ? parsed.data : undefined;
}

/** Reads non-TTY stdin briefly so manual or empty invocations never hang. */
function readCodexHookStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > CODEX_HOOK_STDIN_MAX) return finish();
      chunks.push(c);
    };
    const timer = setTimeout(finish, CODEX_HOOK_STDIN_TIMEOUT_MS);
    timer.unref();
    process.stdin.on("data", onData);
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
    process.stdin.resume();
  });
}

export type RulesDeps = {
  stdin?: () => Promise<string>;
  habits?: typeof daemonHabits;
};

/**
 * #3043: formats the daemon's bus rules as the one-line JSON Codex expects
 * from a SessionStart hook, or "" when opted out, empty, or unavailable.
 * Never throws: a hook must never break a Codex session.
 */
export async function codexHookOutput(
  ask: () => Promise<string | null>,
): Promise<string> {
  let text: string | null;
  try {
    text = await ask();
  } catch {
    return "";
  }
  if (typeof text !== "string" || text.length === 0) return "";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: text,
    },
  });
}

/**
 * `oa-bus rules codex-hook` (#3043, #3393). Reads Codex's SessionStart stdin
 * payload when present so the daemon registers the fresh thread before its
 * first OA write, queries the daemon for the current bus rules, and prints one
 * JSON line when active; prints nothing and exits 0 otherwise. Never writes
 * any file.
 */
export async function rules(
  _cmd: { sub: "codex-hook" },
  ctx: Pick<Ctx, "home" | "stdout">,
  deps: RulesDeps = {},
): Promise<number> {
  if (socketDirProblem(ctx.home)) return 0;
  let codexThread: string | undefined;
  try {
    codexThread = parseCodexHookThread(
      await (deps.stdin ?? readCodexHookStdin)(),
    );
  } catch {
    codexThread = undefined;
  }
  const ask = deps.habits ?? daemonHabits;
  const line = await codexHookOutput(() =>
    ask({
      path: daemonSocketPath(ctx.home),
      timeoutMs: CODEX_HOOK_TIMEOUT_MS,
      ...(codexThread ? { codexThread } : {}),
    }),
  );
  if (line) ctx.stdout.write(`${line}\n`);
  return 0;
}
