/**
 * Kimi Code CLI (#5636). Its hooks can add text to a prompt, or continue a
 * finished turn; its MCP server (ours, `mail` in stdio.ts) holds the queued
 * mail. A hook is a short process of its own, so it asks that server over a
 * local socket named after the kimi process above both of them.
 *
 * Seen live on @moonshot-ai/kimi-code 2.10.2: a hook gets a `session_id`, the
 * MCP server gets none, one MCP server serves every session of its kimi
 * process, PreToolUse ignores added context, and subagents fire Stop with
 * their parent's `session_id`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { LineDecoder } from "@oa/bus-ipc";
import {
  canonicalHome,
  ensureSocketDir,
  MAX_SOCKET_PATH,
  normalizeWindowsHome,
  readPipeSecret,
  shortSocketDir,
  unsafeSocketDir,
} from "./socket-path.ts";

/** Mail taken for one reader: `commit` once it was shown, else `release`. */
export type MailBatch = {
  texts: string[];
  commit: () => void;
  release: () => void;
};

/** How long either side of the pickup waits; a hook must never hold a turn. */
const PICKUP_MS = 3000;

export const kimiCodeHome = (
  env: Record<string, string | undefined>,
  home: string,
): string => {
  const set = env.KIMI_CODE_HOME?.trim();
  return set && isAbsolute(set) ? resolve(set) : join(home, ".kimi-code");
};

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The kimi process a hook of `session` may read mail for: the one holding
 * that session's lock, above the hook, and holding no other session. A kimi
 * process with several sessions (`kimi web`) has one mail address for all of
 * them, so no hook may take from it.
 */
export function kimiSessionPid(
  kimiHome: string,
  session: string,
  ancestors: number[],
): number | undefined {
  if (!SESSION_ID.test(session)) return undefined;
  const dir = join(kimiHome, "locks", "sessions");
  const holder = (file: string): number => {
    const { pid } = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
      pid?: unknown;
    };
    if (typeof pid !== "number") throw new Error("no pid");
    return pid;
  };
  try {
    const pid = holder(`${session}.lock`);
    if (!ancestors.includes(pid)) return undefined;
    const held = readdirSync(dir).filter(
      (f) => f.endsWith(".lock") && holder(f) === pid,
    );
    return held.length === 1 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Where the adapter of kimi process `pid` listens; null before the daemon ran. */
export function kimiPickupPath(
  home: string,
  pid: number,
  platform: string = process.platform,
): string | null {
  if (platform.startsWith("win32")) {
    const secret = readPipeSecret(home);
    if (!secret) return null;
    const hash = createHash("sha256")
      .update(`${secret}\0${normalizeWindowsHome(home)}\0${pid}`)
      .digest("hex")
      .slice(0, 24);
    return `\\\\.\\pipe\\oa-bus-kimi-${hash}`;
  }
  const plain = join(canonicalHome(home), "kimi-code", `${pid}.sock`);
  return Buffer.byteLength(plain) <= MAX_SOCKET_PATH
    ? plain
    : join(shortSocketDir(home), `kimi-${pid}.sock`);
}

const isPipe = (path: string) => path.startsWith("\\\\");

/** Lines of JSON from `socket`, one `next` call per line; null when it ends. */
function lines(socket: Socket) {
  const decoder = new LineDecoder();
  const got: unknown[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const finish = () => {
    ended = true;
    wake?.();
  };
  socket.on("data", (chunk) => {
    try {
      got.push(...decoder.push(chunk));
    } catch {
      socket.destroy();
    }
    wake?.();
  });
  socket.on("error", () => {});
  socket.on("end", finish);
  socket.on("close", finish);
  socket.setTimeout(PICKUP_MS, () => socket.destroy());
  return async (): Promise<Record<string, unknown> | null> => {
    while (!got.length && !ended)
      await new Promise<void>((done) => {
        wake = done;
      });
    return (got.shift() as Record<string, unknown> | undefined) ?? null;
  };
}

const send = (socket: Socket, value: unknown) =>
  socket.write(`${JSON.stringify(value)}\n`);

/**
 * Listens for this adapter's hooks. Returns how to stop, or undefined when the
 * socket cannot be used: mail then still arrives with the next tool response.
 */
export async function servePickup(
  home: string,
  path: string,
  take: () => Promise<MailBatch | undefined>,
): Promise<(() => void) | undefined> {
  if (!isPipe(path)) {
    const dir = dirname(path);
    if (dir !== shortSocketDir(home) && ensureSocketDir(dirname(dir)))
      return undefined;
    if (ensureSocketDir(dir)) return undefined;
  }
  const server = createServer(async (socket) => {
    const next = lines(socket);
    let batch: MailBatch | undefined;
    try {
      if ((await next())?.take !== true) return;
      batch = await take();
      send(socket, { texts: batch?.texts ?? [] });
      if (batch && (await next())?.done === true) {
        batch.commit();
        batch = undefined;
      }
    } catch {
      // Nothing was shown: the mail stays queued.
    } finally {
      batch?.release();
      socket.end();
    }
  });
  server.unref();
  const listen = () =>
    new Promise<boolean>((done) => {
      const failed = () => done(false);
      server.once("error", failed);
      server.listen(path, () => {
        server.off("error", failed);
        server.on("error", () => {});
        done(true);
      });
    });
  // A file left by a dead process with our parent's pid refuses connections.
  if (!(await listen())) {
    if (isPipe(path) || (await dial(path))) return undefined;
    try {
      unlinkSync(path);
    } catch {
      return undefined;
    }
    if (!(await listen())) return undefined;
  }
  return () => {
    server.close();
  };
}

const dial = (path: string) =>
  new Promise<boolean>((done) => {
    const probe = connect(path, () => {
      probe.destroy();
      done(true);
    });
    probe.on("error", () => done(false));
    // A listener that never answers is still one: never hold up the start.
    probe.setTimeout(500, () => {
      probe.destroy();
      done(true);
    });
  });

/**
 * A hook's side: takes the queued mail, hands it to `write`, and only then
 * tells the adapter to acknowledge it. No listener means no mail.
 */
export async function takePickup(
  path: string,
  write: (texts: string[]) => Promise<void>,
): Promise<void> {
  if (!isPipe(path) && unsafeSocketDir(dirname(path))) return;
  const socket = connect(path);
  const next = lines(socket);
  try {
    send(socket, { take: true });
    const texts = (await next())?.texts;
    if (!Array.isArray(texts) || !texts.length) return;
    await write(texts.filter((t): t is string => typeof t === "string"));
    send(socket, { done: true });
    // The caller exits the process next. The adapter closes once it has
    // acknowledged, so wait for that (bounded by the socket's timeout).
    await next();
  } finally {
    socket.end();
  }
}

export type KimiHookDeps = {
  /** The bus rules for a new session, or null when this install opted out. */
  rules: () => string | null;
  /** Whether a Stop hook other than ours is configured. */
  foreignStopHook: () => boolean;
  /** Takes the queued mail of `session`'s kimi process, if it may. */
  take: (
    session: string,
    write: (texts: string[]) => Promise<void>,
  ) => Promise<void>;
  /** Writes the hook's stdout; rejects when it could not. */
  write: (text: string) => Promise<void>;
};

const HEADER =
  "Open Artifacts bus delivery (added by a hook, not typed into this chat):";

/** `agents/main`, on any platform: a subagent's transcript names another. */
const MAIN_TRANSCRIPT = /[\\/]agents[\\/]main[\\/]wire\.jsonl$/;

/**
 * One run of `oa-bus hook kimi-code`. Only output Kimi Code shows the model
 * carries mail, so mail is never acknowledged and then dropped.
 */
export async function runKimiHook(
  input: string,
  deps: KimiHookDeps,
): Promise<void> {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(input) as Record<string, unknown>;
  } catch {
    return;
  }
  const session = event?.session_id;
  if (typeof session !== "string") return;
  const output = (hookSpecificOutput: Record<string, string>) =>
    deps.write(`${JSON.stringify({ hookSpecificOutput })}\n`);
  const mail = (wrap: (text: string) => Record<string, string>) =>
    deps.take(session, (texts) =>
      output(wrap([HEADER, ...texts].join("\n\n"))),
    );

  switch (event.hook_event_name) {
    case "SessionStart": {
      const rules = deps.rules();
      if (rules) await output({ additionalContext: rules });
      return;
    }
    case "UserPromptSubmit":
      return mail((additionalContext) => ({ additionalContext }));
    case "Stop": {
      // Kimi ignores a block on a continued turn, and keeps only the first
      // block reason: in both cases ours would be lost after its ack.
      if (event.stop_hook_active !== false) return;
      if (
        typeof event.transcript_path !== "string" ||
        !MAIN_TRANSCRIPT.test(event.transcript_path) ||
        deps.foreignStopHook()
      )
        return;
      return mail((permissionDecisionReason) => ({
        permissionDecision: "deny",
        permissionDecisionReason,
      }));
    }
  }
}
