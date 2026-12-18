import { callTool, TOOLS } from "@oa/bus-adapter-claude-code";
import { z } from "zod";
import {
  V1Bus,
  type V1BusDeps,
  type V1Event,
  type V1SdkClient,
} from "./v1-bus.ts";
import {
  busHomeDir,
  detectV1Kind,
  procComm,
  readV1Origins,
  realConnect,
  type V1Connect,
  type V1Kind,
  V1LinkError,
} from "./v1-link.ts";

/** Subset of OpenCode v1 / CyberStrike `PluginInput` we consume. */
export type V1PluginInput = {
  client: V1SdkClient;
  directory: string;
  worktree?: string;
};

/** Subset of OpenCode v1 / CyberStrike `ToolContext` passed to `tool.execute`. */
export type V1ToolContext = {
  sessionID: string;
  messageID?: string;
  agent?: string;
  directory?: string;
  worktree?: string;
  abort?: AbortSignal;
};

export type V1ToolDef = {
  description: string;
  args: Record<string, z.ZodType>;
  execute: (
    args: Record<string, unknown>,
    ctx: V1ToolContext,
  ) => Promise<string>;
};

export type V1Hooks = {
  tool: Record<string, V1ToolDef>;
  event: (input: { event: V1Event }) => Promise<void>;
  "experimental.chat.system.transform": (
    input: { sessionID?: string; model?: unknown },
    output: { system: string[] },
  ) => Promise<void>;
  "tool.execute.before": (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: unknown },
  ) => Promise<void>;
  "tool.execute.after": (
    input: { tool: string; sessionID: string; callID: string; args?: unknown },
    output: unknown,
  ) => Promise<void>;
};

export type V1Plugin = (input: V1PluginInput) => Promise<V1Hooks>;

export type V1PluginDeps = {
  kind?: V1Kind;
  clientVersion?: string;
  pluginUrl?: string;
  env?: Record<string, string | undefined>;
  connect?: V1Connect;
  busDeps?: Partial<
    Omit<V1BusDeps, "kind" | "connect" | "sdk" | "defaultDirectory">
  >;
  /** Test hook: exposes the created V1Bus instance. */
  onBus?: (bus: V1Bus) => void;
};

/**
 * Zod v4 argument maps for every bus tool in `@oa/bus-adapter-claude-code` `TOOLS`.
 * OpenCode v1 & CyberStrike wrap `def.args` with `z.object(def.args)` (Zod v4).
 */
export const V1_TOOL_ARGS: Record<string, Record<string, z.ZodType>> = {
  list_agents: {
    all: z.boolean().describe("true lists away agents too").optional(),
  },
  send_message: {
    to: z.string(),
    text: z.string(),
    to_namespace: z
      .string()
      .describe(
        "The recipient's namespace, when the target name exists in several: a global agent's, or a linked project's.",
      )
      .optional(),
    replace_key: z
      .string()
      .max(64)
      .describe(
        "Optional key (1-64 chars: letters, digits, . _ : / -). Supersedes any earlier undelivered message from you to the same recipient with the same key.",
      )
      .optional(),
  },
  fetch: {
    msg_id: z.string(),
  },
  self: {},
  set_status: {
    state: z.enum(["working", "idle", "blocked", "waiting_on_owner"]),
    label: z
      .string()
      .max(64)
      .describe("What you are on, in a few words.")
      .optional(),
  },
  follow: {
    artifact: z.string().optional(),
    target: z.string().optional(),
    events: z.array(z.literal("ask_answered")).length(1).optional(),
  },
  unfollow: {
    artifact: z.string().optional(),
    target: z.string().optional(),
    events: z.array(z.literal("ask_answered")).length(1).optional(),
  },
  following: {},
  propose_reach: {
    namespaces: z.array(z.string()).min(1).max(10),
  },
};

/** The OpenCode v1 / CyberStrike tool names, matching OpenCode v2 (`oa_bus_<tool>`). */
export const V1_TOOL_NAMES = TOOLS.map((t) => `oa_bus_${t.name}`);

/**
 * Creates the shared OpenCode v1 / CyberStrike in-process plugin function.
 * Registers all `oa_bus_*` tools, tracks session lifecycle events, wakes
 * sessions on incoming bus mail via `client.session.promptAsync`, injects
 * bus habits, and optionally links Open Artifacts MCP calls.
 */
export function createOaBusPlugin(deps: V1PluginDeps = {}): V1Plugin {
  return async (input: V1PluginInput): Promise<V1Hooks> => {
    const env = deps.env ?? process.env;
    const kind =
      deps.kind ??
      detectV1Kind({
        env,
        comm: procComm(),
        execPath: process.execPath,
        pluginUrl: deps.pluginUrl,
      });
    const connect =
      deps.connect ??
      realConnect({
        kind,
        env,
        clientVersion: deps.clientVersion,
      });
    const bus = new V1Bus({
      kind,
      connect,
      sdk: input.client,
      defaultDirectory: input.directory,
      busHome: busHomeDir(env),
      mcpOrigin: () => readV1Origins(busHomeDir(env)),
      ...deps.busDeps,
    });
    deps.onBus?.(bus);

    const tool: Record<string, V1ToolDef> = {};
    for (const t of TOOLS) {
      const toolName = `oa_bus_${t.name}`;
      tool[toolName] = {
        description: t.description,
        args: V1_TOOL_ARGS[t.name] ?? {},
        async execute(args, ctx) {
          try {
            const root = await bus.resolveRoot(
              ctx.sessionID,
              ctx.directory || input.directory,
            );
            const client = await bus.ensure(root);
            const out = await callTool(
              t.name,
              args && typeof args === "object" ? args : {},
              client,
              ctx.abort,
            );
            const body = out.content.map((c) => c.text).join("\n\n");
            if (out.isError) throw new Error(body);
            return body;
          } catch (e) {
            if (e instanceof V1LinkError)
              throw new Error(`oa-bus: ${e.message}`);
            throw e;
          }
        },
      };
    }

    return {
      tool,
      event: async ({ event }) => {
        await bus.onEvent(event);
      },
      "experimental.chat.system.transform": async (inp, out) => {
        await bus.systemTransform(inp, out);
      },
      "tool.execute.before": async (inp, out) => {
        await bus.toolExecuteBefore(inp, out);
      },
      "tool.execute.after": async (inp) => {
        bus.toolExecuteAfter(inp);
      },
    };
  };
}
