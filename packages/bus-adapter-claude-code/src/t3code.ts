import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ADAPTER_CAPS,
  BRIEF_RULES,
  BUS_CMD,
  CLIENT_VERSION,
  type DaemonClient,
  fitName,
  Hello,
  HelloRefused,
  habitsOff,
} from "@oa/bus-ipc";
import { busHome } from "./session.ts";
import { callTool, TOOLS, type ToolResult } from "./tools.ts";

const AgentRefSchema = Hello.shape.agent_ref;

/** Environment variable exported by T3 Code into every provider runtime. */
export const T3CODE_THREAD_ENV = "T3CODE_THREAD_ID";

/** Prefix for T3 Code `agent_ref` values (`t3code:<threadId>`). */
export const T3CODE_REF_PREFIX = "t3code:";

// T3 0.1.13 also returns colon-delimited IDs for project and MCP threads.
// Keep in sync with the standalone Pi extension in bus-adapter-pi.
const T3_UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const SAFE_THREAD_ID_RE = new RegExp(
  `^(?:[A-Za-z0-9_.-]{1,121}|mcp:${T3_UUID}(?::fork)?|mcp:launch:[0-9a-f]{64}|thread:project:${T3_UUID}:${T3_UUID})$`,
);

export type T3CodeDetectedThread = {
  threadId: string;
  agentRef: string;
};

export type T3CodeServerDeps = {
  env?: () => Record<string, string | undefined>;
  pid?: () => number;
  cwd?: () => string;
  busHome?: string;
  connect: (hello: Hello) => Promise<DaemonClient>;
};

/** Resolves `$T3CODE_HOME` (expanding leading `~`), defaulting to `~/.t3`. */
export function resolveT3CodeHome(
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string {
  const raw = env.T3CODE_HOME?.trim();
  if (!raw) return join(userHome, ".t3");
  if (raw === "~") return userHome;
  if (raw.startsWith("~/")) return resolve(join(userHome, raw.slice(2)));
  return resolve(raw);
}

/**
 * Accepts simple IDs and T3's generated forms only. The prefixed ID must
 * also fit the bus agent reference.
 */
export function parseT3CodeThreadId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    !SAFE_THREAD_ID_RE.test(trimmed)
  ) {
    return null;
  }
  const ref = `${T3CODE_REF_PREFIX}${trimmed}`;
  return AgentRefSchema.safeParse(ref).success ? trimmed : null;
}

/** Builds the canonical bus `agent_ref` for a T3 Code thread (`t3code:<threadId>`). */
export function t3codeAgentRef(threadId: string): string {
  const parsed = parseT3CodeThreadId(threadId);
  if (!parsed) throw new Error(`invalid T3 Code thread id: ${threadId}`);
  return `${T3CODE_REF_PREFIX}${parsed}`;
}

/** Extracts and validates the T3 Code thread ID from a `t3code:<threadId>` ref. */
export function parseT3CodeAgentRef(ref: unknown): string | null {
  if (typeof ref !== "string" || !ref.startsWith(T3CODE_REF_PREFIX)) {
    return null;
  }
  return parseT3CodeThreadId(ref.slice(T3CODE_REF_PREFIX.length));
}

/** Detects an active T3 Code thread from `T3CODE_THREAD_ID` in the environment. */
export function detectT3CodeThread(
  env: Record<string, string | undefined> = process.env,
): T3CodeDetectedThread | null {
  const threadId = parseT3CodeThreadId(env[T3CODE_THREAD_ENV]);
  if (!threadId) return null;
  return {
    threadId,
    agentRef: `${T3CODE_REF_PREFIX}${threadId}`,
  };
}

/**
 * Builds the `hello` frame for a T3 Code thread.
 * `agent_ref` is always `t3code:<threadId>`, `kind` is `"t3code"`, and any
 * underlying provider runtime (Claude Code, Codex, Pi, Antigravity, etc.) is
 * carried in `t3code.provider`.
 */
export function t3codeHello(input: {
  threadId: string;
  pid?: number;
  cwd?: string;
  provider?: string;
  title?: string;
  caps?: string[];
  codex?: Hello["codex"];
}): Hello | undefined {
  const threadId = parseT3CodeThreadId(input.threadId);
  if (!threadId) return undefined;
  const agentRef = `${T3CODE_REF_PREFIX}${threadId}`;
  const provider =
    typeof input.provider === "string" && input.provider.trim()
      ? input.provider.trim().slice(0, 64)
      : undefined;
  const proposed =
    typeof input.title === "string" && input.title.trim()
      ? fitName(input.title.trim(), 64) || "t3code"
      : "t3code";
  const parsed = Hello.safeParse({
    v: 1,
    id: "hello",
    type: "hello",
    kind: "t3code",
    client_version: CLIENT_VERSION,
    agent_ref: agentRef,
    pid: input.pid ?? process.pid,
    cwd: input.cwd ?? process.cwd(),
    proposed_name: proposed,
    caps: input.caps ?? [
      ADAPTER_CAPS.mailbox,
      ADAPTER_CAPS.pending,
      ADAPTER_CAPS.follow,
      ADAPTER_CAPS.reach,
    ],
    attest: {
      session_id: threadId,
    },
    ...(input.codex ? { codex: input.codex } : {}),
    t3code: {
      thread_id: threadId,
      ...(provider ? { provider } : {}),
    },
  });
  return parsed.success ? parsed.data : undefined;
}

/** The `_meta` key agy puts the calling conversation's id under (#3393). */
export const AGY_META_CONVERSATION = "antigravity.google/conversation_id";

/** The `_meta` key agy puts the root conversation's id under for subagent detection. */
export const AGY_META_ROOT_CONVERSATION =
  "antigravity.google/root_conversation_id";

/** #3593: several conversations of one agy are live and agy named none for this call. */
export const AGY_UNATTRIBUTED =
  "oa-bus: this call couldn't be attributed to one conversation: several Antigravity conversations are live and agy sent no conversation id with it. Nothing was done; try again once the others have ended.";

/** Refusal when an Antigravity subagent attempts to speak on the bus. */
export const AGY_SUBAGENT_REFUSAL =
  "oa-bus: a subagent is not on the bus; only the main Antigravity conversation can use Open Artifacts bus";

/** True when Antigravity runtime environment markers are present. */
export function hasAntigravityEnv(
  env: Record<string, string | undefined>,
): boolean {
  const agent = env.ANTIGRAVITY_AGENT?.trim();
  const conv = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  return Boolean((agent && agent !== "0") || conv);
}

/**
 * Checks Antigravity `_meta` keys on a T3 Code tool call and returns a refusal
 * reason if `conversation_id` is malformed or `root_conversation_id` marks a
 * subagent (or omits `conversation_id`). Returns `undefined` when allowed.
 */
export function refuseT3AgySubagent(
  metaRec: Record<string, unknown> | undefined,
): string | undefined {
  if (!metaRec) return undefined;
  const named = metaRec[AGY_META_CONVERSATION];
  if (
    named !== undefined &&
    (typeof named !== "string" || !AgentRefSchema.safeParse(named).success)
  ) {
    return AGY_UNATTRIBUTED;
  }
  if (Object.hasOwn(metaRec, AGY_META_ROOT_CONVERSATION)) {
    if (typeof named !== "string") return AGY_UNATTRIBUTED;
    const root = metaRec[AGY_META_ROOT_CONVERSATION];
    if (root !== undefined && root !== named) return AGY_SUBAGENT_REFUSAL;
  }
  return undefined;
}

const errorResult = (text: string): ToolResult => ({
  isError: true,
  content: [{ type: "text", text }],
});

/**
 * Stdio MCP server for T3 Code (`oa-bus mcp t3code`).
 * Resolves the thread from `T3CODE_THREAD_ID` per tool call so a restarted
 * daemon is always found.
 */
export function t3codeServer(deps: T3CodeServerDeps): Server {
  const rules = habitsOff(deps.busHome ?? busHome()) ? null : BRIEF_RULES;
  const server = new Server(
    { name: "oa_bus", version: CLIENT_VERSION },
    {
      capabilities: { tools: {} },
      ...(rules === null ? {} : { instructions: rules }),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOLS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const env = (deps.env ?? (() => process.env))();
    const detected = detectT3CodeThread(env);
    if (!detected) {
      return errorResult(
        `No active T3 Code thread found via ${T3CODE_THREAD_ENV}. Start a thread in T3 Code or run \`${BUS_CMD} doctor\`.`,
      );
    }

    const metaRec =
      req.params._meta &&
      typeof req.params._meta === "object" &&
      !Array.isArray(req.params._meta)
        ? (req.params._meta as Record<string, unknown>)
        : undefined;
    const agyRefusal = refuseT3AgySubagent(metaRec);
    if (agyRefusal !== undefined) {
      return errorResult(agyRefusal);
    }

    const hasAgyMeta =
      metaRec !== undefined &&
      (Object.hasOwn(metaRec, AGY_META_CONVERSATION) ||
        Object.hasOwn(metaRec, AGY_META_ROOT_CONVERSATION));
    const provider =
      hasAntigravityEnv(env) || hasAgyMeta ? "antigravity" : undefined;

    const hello = t3codeHello({
      threadId: detected.threadId,
      pid: (deps.pid ?? (() => process.pid))(),
      cwd: (deps.cwd ?? (() => process.cwd()))(),
      ...(provider ? { provider } : {}),
    });
    if (!hello) {
      return errorResult(
        `Invalid ${T3CODE_THREAD_ENV} value for T3 Code bus identity.`,
      );
    }

    let client: DaemonClient;
    try {
      client = await deps.connect(hello);
    } catch (e) {
      if (e instanceof HelloRefused) {
        return errorResult(`Bus daemon refused T3 Code thread: ${e.message}`);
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
