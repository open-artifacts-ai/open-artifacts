import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ADAPTER_CAPS,
  BUS_CMD,
  CLIENT_VERSION,
  type DaemonClient,
  fitName,
  Hello,
  HelloRefused,
} from "@oa/bus-ipc";
import { detectT3CodeThread, t3codeHello } from "./t3code.ts";
import { callTool, TOOLS, type ToolResult } from "./tools.ts";

const AgentRefSchema = Hello.shape.agent_ref;

export type FreeHandMcpSession = {
  id: string;
  cwd: string;
  title?: string;
  pid?: number;
  procStart?: string;
  inbox: boolean;
  sessionDir: string;
};

export type FreeHandServerDeps = {
  env?: () => Record<string, string | undefined>;
  userHome?: () => string;
  pid?: () => number;
  cwd?: () => string;
  connect: (hello: Hello) => Promise<DaemonClient>;
};

export function resolveFreehandHome(
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string {
  const raw = env.FREEHAND_HOME?.trim();
  if (!raw) return join(userHome, ".freehand");
  if (raw === "~") return userHome;
  if (raw.startsWith("~/")) return resolve(join(userHome, raw.slice(2)));
  return resolve(raw);
}

const isSafeSegment = (s: string): boolean =>
  s.length > 0 &&
  s !== "." &&
  s !== ".." &&
  !/[/\\\0]/.test(s) &&
  AgentRefSchema.safeParse(s).success;

/**
 * Discovers the current FreeHand session from `FREEHAND_SESSION` (pointing to
 * `$FREEHAND_HOME/sessions/<id>`), validating that it is a real, non-symlink
 * child directory strictly inside `$FREEHAND_HOME/sessions` (no path traversal
 * or symlink escape) and reading its `session.json`.
 */
export function discoverFreeHandSession(
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): FreeHandMcpSession | null {
  const rawDir = env.FREEHAND_SESSION?.trim();
  if (!rawDir || !isAbsolute(rawDir)) return null;

  const sessionsDir = join(resolveFreehandHome(env, userHome), "sessions");
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return null;
  }

  let realSessionDir: string;
  let sessionId: string;
  try {
    const dirStat = lstatSync(rawDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    realSessionDir = realpathSync(rawDir);
    const rel = relative(realRoot, realSessionDir);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || /[/\\]/.test(rel)) {
      return null;
    }
    if (!isSafeSegment(rel)) return null;
    sessionId = rel;
  } catch {
    return null;
  }

  const metaPath = join(realSessionDir, "session.json");
  let raw: unknown;
  try {
    const mst = lstatSync(metaPath);
    if (mst.isSymbolicLink() || !mst.isFile()) return null;
    raw = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id !== sessionId) return null;
  if (typeof obj.cwd !== "string" || !isAbsolute(obj.cwd)) return null;

  const pid =
    typeof obj.pid === "number" && Number.isSafeInteger(obj.pid) && obj.pid > 1
      ? obj.pid
      : undefined;
  const procStart =
    typeof obj.proc_start === "string" && obj.proc_start.trim() !== ""
      ? obj.proc_start.trim()
      : undefined;
  const title =
    typeof obj.title === "string" && obj.title.trim() !== ""
      ? obj.title.trim()
      : undefined;

  return {
    id: obj.id,
    cwd: obj.cwd,
    ...(title !== undefined ? { title } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(procStart !== undefined ? { procStart } : {}),
    inbox: obj.inbox === 1,
    sessionDir: realSessionDir,
  };
}

/** Builds the `hello` frame for a discovered FreeHand session, carrying the caller's own PID for ancestor attestation. */
export function freehandHello(
  session: FreeHandMcpSession,
  callerPid: number = process.pid,
  caps: string[] = [
    ADAPTER_CAPS.mailbox,
    ADAPTER_CAPS.pending,
    ADAPTER_CAPS.follow,
    ADAPTER_CAPS.reach,
  ],
): Hello {
  return Hello.parse({
    v: 1,
    id: "hello",
    type: "hello",
    kind: "freehand",
    client_version: CLIENT_VERSION,
    agent_ref: session.id,
    pid: callerPid,
    cwd: session.cwd,
    proposed_name: fitName(session.title ?? "freehand", 64) || "freehand",
    caps,
    attest: {
      session_id: session.id,
      ...(session.procStart !== undefined
        ? { proc_start: session.procStart }
        : {}),
    },
  });
}

const errorResult = (text: string): ToolResult => ({
  isError: true,
  content: [{ type: "text", text }],
});

/**
 * Stdio MCP server for FreeHand (`oa-bus mcp freehand`).
 * Resolves the session from `FREEHAND_SESSION` and connects to the bus daemon
 * per tool call so a restarted daemon is always found.
 */
export function freehandServer(deps: FreeHandServerDeps): Server {
  const server = new Server(
    { name: "oa_bus", version: CLIENT_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const env = (deps.env ?? (() => process.env))();
    const t3 = detectT3CodeThread(env);
    let hello: Hello;
    if (t3) {
      const t3h = t3codeHello({
        threadId: t3.threadId,
        pid: (deps.pid ?? (() => process.pid))(),
        cwd: (deps.cwd ?? (() => process.cwd()))(),
        provider: "freehand",
      });
      if (!t3h) {
        return errorResult(
          "Invalid T3CODE_THREAD_ID for T3 Code bus identity.",
        );
      }
      hello = t3h;
    } else {
      const userHome = (deps.userHome ?? homedir)();
      const session = discoverFreeHandSession(env, userHome);
      if (!session) {
        return errorResult(
          `No active FreeHand session found via FREEHAND_SESSION. Start FreeHand or run \`${BUS_CMD} doctor\`.`,
        );
      }
      hello = freehandHello(session, (deps.pid ?? (() => process.pid))());
    }
    let client: DaemonClient;
    try {
      client = await deps.connect(hello);
    } catch (e) {
      if (e instanceof HelloRefused) {
        return errorResult(`Bus daemon refused FreeHand session: ${e.message}`);
      }
      return errorResult(
        `Could not reach the Open Artifacts bus daemon (${e instanceof Error ? e.message : String(e)}). Run \`${BUS_CMD} doctor\`.`,
      );
    }

    try {
      const args =
        req.params.arguments && typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      return await callTool(req.params.name, args, client, extra.signal);
    } finally {
      client.close();
    }
  });

  return server;
}
