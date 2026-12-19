import {
  daemonSocketPath,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
import { daemonHabits } from "@oa/bus-ipc";
import { CodexThreadIdSchema } from "@oa/bus-protocol";
import type { Ctx } from "../context.ts";
import { sessionRules } from "../steps/memory.ts";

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
  return parseHook(text)?.thread;
}

function parseHook(text: string) {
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
  return {
    thread: parsed.success ? parsed.data : undefined,
    cwd: typeof d.cwd === "string" && d.cwd ? d.cwd : undefined,
  };
}

/** Reads non-TTY stdin briefly so manual or empty invocations never hang. */
export function readCodexHookStdin(
  stream: NodeJS.ReadableStream & {
    isTTY?: boolean;
    readableEnded?: boolean;
    unref?: () => void;
  } = process.stdin,
  timeoutMs = CODEX_HOOK_STDIN_TIMEOUT_MS,
): Promise<string> {
  if (stream.isTTY || stream.readableEnded) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", finish);
      stream.off("error", finish);
      stream.pause();
      stream.unref?.();
      resolve(overflow ? "" : Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (c: Buffer | string) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > CODEX_HOOK_STDIN_MAX) {
        overflow = true;
        return finish();
      }
      chunks.push(buf);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    stream.on("data", onData);
    stream.once("end", finish);
    stream.once("error", finish);
    stream.resume();
  });
}

type HookContext = Pick<Ctx, "home" | "stdout"> &
  Partial<Pick<Ctx, "env" | "cwd" | "userHome">>;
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
  ctx: HookContext,
  deps: RulesDeps = {},
): Promise<number> {
  if (socketDirProblem(ctx.home)) return 0;
  // Share one deadline across stdin and IPC. The CLI exits on resolution,
  // even if an input stream or a daemon request never settles.
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(""), CODEX_HOOK_TIMEOUT_MS);
  });
  const line = await Promise.race([deadline, hookLine(ctx, deps)]).finally(() =>
    clearTimeout(timer),
  );
  if (line) ctx.stdout.write(`${line}\n`);
  return 0;
}

async function hookLine(ctx: HookContext, deps: RulesDeps): Promise<string> {
  let payload: ReturnType<typeof parseHook>;
  try {
    payload = parseHook(await (deps.stdin ?? readCodexHookStdin)());
  } catch {
    payload = undefined;
  }
  const codexThread = payload?.thread;
  const ask = deps.habits ?? daemonHabits;
  return codexHookOutput(async () => {
    const text = await ask({
      path: daemonSocketPath(ctx.home),
      timeoutMs: CODEX_HOOK_TIMEOUT_MS,
      ...(codexThread ? { codexThread } : {}),
    });
    const { userHome, env, home } = ctx;
    const cwd = payload?.cwd ?? ctx.cwd;
    return text && userHome && env && cwd
      ? sessionRules({ home, userHome, env, cwd }, "codex", text)
      : text;
  });
}
