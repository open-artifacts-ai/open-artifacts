import {
  AI_CONNECTORS_FLAG,
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  HOSTED_AI_FLAG,
  MCP_INSTANCE_CONFIG_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { createServer } from "../mcp/server.js";
import { TOOL_DEFS } from "../mcp/tool-defs.js";
import { sameConfigActor } from "../page-reads/index.js";
import { assertNoSecretFields } from "../services/instance-config.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { inlineParameters } from "./tool-catalog.js";
import {
  framedToolResult,
  type HostedAiToolContext,
  type HostedAiToolOutcome,
} from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

export const INSTANCE_CONFIG_TOOL_NAMES = [
  "inspect_instance_config",
  "manage_connectors",
  "propose_instance_change",
] as const;

export type InstanceConfigToolName =
  (typeof INSTANCE_CONFIG_TOOL_NAMES)[number];

const NAME_SET: ReadonlySet<string> = new Set(INSTANCE_CONFIG_TOOL_NAMES);

export function isInstanceConfigTool(
  name: string,
): name is InstanceConfigToolName {
  return NAME_SET.has(name);
}

/**
 * Single-registry tool definitions for built-in @Assistant (#5431, #5429).
 * Derived directly from canonical `TOOL_DEFS` in `mcp/tool-defs.ts` and
 * emitted ONLY when `mcp.instance_config` is enabled.
 */
export function instanceConfigToolDefinitions(
  flags: RuntimeFlags | null | undefined,
): AiToolDefinition[] {
  if (!flags?.[MCP_INSTANCE_CONFIG_FLAG] || !flags[HOSTED_AI_FLAG]) return [];
  return INSTANCE_CONFIG_TOOL_NAMES.map((name) => {
    const def = TOOL_DEFS.find((d) => d.name === name);
    if (!def) throw new Error(`Missing canonical TOOL_DEFS entry for ${name}`);
    const raw = z.toJSONSchema(def.inputSchema, {
      target: "draft-7",
      unrepresentable: "any",
    });
    return {
      type: "function" as const,
      function: {
        name: def.name,
        description: def.description,
        parameters: inlineParameters(raw),
      },
    };
  });
}

/** Sections that hold only the caller's own values and fixed settings. */
const OWN_SECTIONS: ReadonlySet<unknown> = new Set([
  "profile",
  "assistant",
  "connectors",
  "sharing",
  "billing",
]);

/** The other sections return names and text that other people wrote. */
export const readsOthersConfig = (
  name: string,
  args: Record<string, unknown>,
): boolean =>
  name === "inspect_instance_config" && !OWN_SECTIONS.has(args.section);

/** Execute one OA Instance Config tool from @Assistant using the exact shared service handlers. */
export async function executeInstanceConfigTool(
  ctx: HostedAiToolContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
  opts: { afterRead: boolean; search: boolean },
): Promise<HostedAiToolOutcome> {
  const denied: HostedAiToolOutcome = {
    ok: false,
    output: {
      error: "not_found",
      message:
        "Configuration unavailable. Check your access and the tool arguments.",
    },
  };
  let committed = false;
  const withheld = (): HostedAiToolOutcome =>
    committed
      ? {
          ok: false,
          output: {
            error: "receipt_unavailable",
            message:
              "The request was processed. Check its status before taking any further action. Do not retry.",
          },
        }
      : denied;
  if (!isInstanceConfigTool(toolName) || !ctx.agent.hosted) return denied;
  try {
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !flags[HOSTED_AI_FLAG] ||
      !flags[MCP_INSTANCE_CONFIG_FLAG] ||
      flags[AI_TOOL_SEARCH_FLAG] !== opts.search ||
      !sameConfigActor(ctx.caller, fresh.user)
    )
      return denied;
    // Check raw keys before the SDK has an opportunity to strip unknown fields.
    assertNoSecretFields(rawArgs);
    const connectors =
      toolName === "manage_connectors" ||
      (toolName === "inspect_instance_config" &&
        rawArgs.section === "connectors");
    const verify = async () => {
      const live = await currentAuthor(ctx);
      if (
        !live.flags[HOSTED_AI_FLAG] ||
        !live.flags[MCP_INSTANCE_CONFIG_FLAG] ||
        live.flags[AI_TOOL_SEARCH_FLAG] !== flags[AI_TOOL_SEARCH_FLAG] ||
        (connectors &&
          live.flags[AI_CONNECTORS_FLAG] !== flags[AI_CONNECTORS_FLAG]) ||
        live.fresh.sessionEpoch !== fresh.sessionEpoch ||
        !sameConfigActor(ctx.caller, live.fresh.user)
      )
        throw unavailable();
    };
    let claimed = false;
    const server = createServer({
      env,
      agent,
      exec,
      user: fresh.user,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      assistantConfig: {
        async claim(name) {
          if (claimed || name !== toolName) throw unavailable();
          claimed = true;
          await verify();
          return { afterRead: opts.afterRead };
        },
        committed() {
          if (committed) return;
          committed = true;
          ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
        },
      },
    });
    const result = await callRegisteredTool(server, toolName, rawArgs);
    if (!claimed || !result?.structuredContent) return withheld();
    await verify();
    const data = { ...result.structuredContent } as Record<string, unknown>;
    delete data.notices;
    return framedToolResult(
      toolName,
      data,
      data.status === "confirmation_required" && data.confirm === "passkey"
        ? { status: data.status, confirm: data.confirm }
        : {},
    );
  } catch {
    return withheld();
  }
}
