import {
  InspectInstanceConfigInputSchema,
  ManageConnectorsInputSchema,
  MCP_INSTANCE_CONFIG_FLAG,
  ProposeInstanceChangeInputSchema,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { ApiError } from "../http/errors.js";
import { TOOL_DEFS } from "../mcp/tool-defs.js";
import {
  assertNoSecretFields,
  inspectInstanceConfig,
  isInstanceConfigEnabled,
  manageConnectors,
  proposeInstanceChange,
} from "../services/instance-config.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";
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

/** Recursively strip JSON Schema draft metadata and forbidden provider keywords. */
function cleanSchema(node: unknown): Record<string, unknown> {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$schema") continue;
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" ? cleanSchema(item) : item,
      );
    } else if (v && typeof v === "object") {
      out[k] = cleanSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Single-registry tool definitions for built-in @Assistant (#5431, #5429).
 * Derived directly from canonical `TOOL_DEFS` in `mcp/tool-defs.ts` and
 * emitted ONLY when `mcp.instance_config` is enabled.
 */
export function instanceConfigToolDefinitions(
  flags: RuntimeFlags | null | undefined,
): AiToolDefinition[] {
  if (!flags?.[MCP_INSTANCE_CONFIG_FLAG]) return [];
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
        parameters: cleanSchema(raw),
      },
    };
  });
}

/** Execute one OA Instance Config tool from @Assistant using the exact shared service handlers. */
export async function executeInstanceConfigTool(
  ctx: HostedAiToolContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
  opts: { afterRead: boolean },
): Promise<HostedAiToolOutcome> {
  try {
    // Flag check FIRST so disabled instances leak zero validation or secret-field details.
    if (!(await isInstanceConfigEnabled(ctx.env, ctx.exec, ctx.user))) {
      throw new ApiError(
        "not_found",
        "Instance configuration tools are not enabled on this instance.",
      );
    }
    assertNoSecretFields(rawArgs);
    const callOpts = {
      exec: ctx.exec,
      afterRead: opts.afterRead,
      isBuiltinAssistant: true,
    };
    switch (toolName) {
      case "inspect_instance_config": {
        const parsed = InspectInstanceConfigInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new ApiError("bad_request", "Invalid inspection arguments.");
        }
        return {
          ok: true,
          output: await inspectInstanceConfig(
            ctx.env,
            ctx.user,
            parsed.data,
            callOpts,
          ),
        };
      }
      case "manage_connectors": {
        const parsed = ManageConnectorsInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new ApiError("bad_request", "Invalid connector arguments.");
        }
        const output = await manageConnectors(
          ctx.env,
          ctx.user,
          parsed.data,
          callOpts,
        );
        if (parsed.data.action !== "list") {
          ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
        }
        return { ok: true, output };
      }
      case "propose_instance_change": {
        const parsed = ProposeInstanceChangeInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new ApiError(
            "bad_request",
            "Invalid configuration change arguments.",
          );
        }
        const output = await proposeInstanceChange(
          ctx.env,
          ctx.user,
          parsed.data,
          callOpts,
        );
        ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
        return { ok: true, output };
      }
      default:
        throw new ApiError("not_found", "Unknown configuration tool.");
    }
  } catch (e) {
    if (e instanceof ApiError) {
      return { ok: false, output: { error: e.code, message: e.message } };
    }
    return {
      ok: false,
      output: { error: "internal", message: "Configuration tool failed." },
    };
  }
}
