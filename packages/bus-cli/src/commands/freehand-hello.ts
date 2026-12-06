import { isAbsolute, join } from "node:path";
import {
  daemonSocketPath,
  freehandHello as freehandHelloFrame,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
import {
  createEventLog,
  freehandHome,
  freehandSessionsDir,
  readFreeHandSession,
  validateFreehandSessionDir,
} from "@oa/bus-daemon";
import { connectDaemon, type Hello, HelloRefused } from "@oa/bus-ipc";
import { AgentRefSchema } from "@oa/bus-protocol";
import type { Ctx } from "../context.ts";
import { readStdin } from "./agy-hello.ts";

/** The most the hook waits for the daemon's answer. */
const DAEMON_WAIT_MS = 3000;
/** The most the hook waits for its log line. */
const LOG_WAIT_MS = 300;

export const FREEHAND_HELLO_EVENT = "freehand_hello";

export type FreeHandHookPayload = {
  event: "on_session_start";
  session: string;
  cwd: string;
};

/**
 * Parses FreeHand's `on_session_start` hook payload from stdin:
 * `{"event":"on_session_start","session":"<sid>","cwd":"<cwd>"}`
 */
export function parseFreehandSessionStart(
  text: string,
): FreeHandHookPayload | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const d = doc as Record<string, unknown>;
  if (d.event !== "on_session_start") return undefined;
  const ref = AgentRefSchema.safeParse(d.session);
  if (!ref.success) return undefined;
  if (typeof d.cwd !== "string" || !isAbsolute(d.cwd)) return undefined;
  return {
    event: "on_session_start",
    session: ref.data,
    cwd: d.cwd,
  };
}

export type FreeHandHelloDeps = {
  stdin: () => Promise<string>;
  hello: (hello: Hello) => Promise<{ name: string }>;
  ppid: number;
};

const defaults = (ctx: Ctx): FreeHandHelloDeps => ({
  stdin: readStdin,
  hello: async (hello) => {
    const problem = socketDirProblem(ctx.home);
    if (problem) throw new Error(problem);
    const client = await connectDaemon({
      path: daemonSocketPath(ctx.home),
      hello,
      timeoutMs: DAEMON_WAIT_MS,
      requestTimeoutMs: DAEMON_WAIT_MS,
      unref: true,
    });
    const name = client.welcome.bus_name;
    client.close();
    return { name };
  },
  ppid: process.ppid,
});

/**
 * FreeHand `on_session_start` hook handler (`oa-bus freehand-hello`).
 * Reads `{"event":"on_session_start","session":"<sid>","cwd":"<cwd>"}` from
 * stdin, validates the session under `$FREEHAND_HOME/sessions`, and registers
 * it with the bus daemon. Always exits 0 so a failed join never blocks FreeHand.
 */
export async function freehandHello(
  ctx: Ctx,
  over: Partial<FreeHandHelloDeps> = {},
): Promise<number> {
  const deps = { ...defaults(ctx), ...over };
  const fields: Record<string, string | number> = {};
  try {
    const text = await deps.stdin();
    const payload = parseFreehandSessionStart(text);
    if (!payload) {
      fields.reason = "bad_payload";
    } else {
      fields.ref = payload.session;
      const fhHome = freehandHome(ctx.env, ctx.userHome);
      const sessionsDir = freehandSessionsDir(fhHome);

      // Prefer FREEHAND_SESSION if set, valid, and matches the payload's session id.
      const envDir = ctx.env.FREEHAND_SESSION?.trim();
      const validatedEnv = envDir
        ? validateFreehandSessionDir(sessionsDir, envDir)
        : null;
      const sessionId =
        validatedEnv && validatedEnv.sessionId === payload.session
          ? validatedEnv.sessionId
          : payload.session;

      const read = readFreeHandSession(sessionsDir, sessionId);
      const session =
        read.state === "ok"
          ? {
              id: read.rec.id,
              cwd: read.rec.cwd,
              ...(read.rec.title !== undefined
                ? { title: read.rec.title }
                : {}),
              ...(read.rec.pid !== undefined ? { pid: read.rec.pid } : {}),
              ...(read.rec.procStart !== null
                ? { procStart: read.rec.procStart }
                : {}),
              inbox: read.rec.inbox,
              sessionDir: read.rec.sessionDir,
            }
          : {
              id: payload.session,
              cwd: payload.cwd,
              inbox: false,
              sessionDir: join(sessionsDir, payload.session),
            };

      const frame = freehandHelloFrame(session, deps.ppid);
      fields.pid = frame.pid;
      try {
        const joined = await deps.hello(frame);
        fields.name = joined.name;
        fields.state = "joined";
      } catch (e) {
        fields.reason =
          e instanceof HelloRefused
            ? "refused"
            : (e as { code?: unknown })?.code === "ENOENT" ||
                (e as { code?: unknown })?.code === "ECONNREFUSED"
              ? "daemon_unreachable"
              : "daemon_error";
      }
    }
  } catch {
    fields.reason ??= "error";
  }

  try {
    const events = createEventLog(join(ctx.home, "logs", "events.log"));
    events(FREEHAND_HELLO_EVENT, fields);
    await Promise.race([
      events.flush(),
      new Promise((r) => setTimeout(r, LOG_WAIT_MS).unref()),
    ]);
  } catch {}
  return 0;
}
