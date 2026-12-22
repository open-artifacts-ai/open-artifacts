import type { McpServer } from "@modelcontextprotocol/server";
import { MCP_INSTANCE_CONFIG_FLAG } from "@oa/shared";
import { offlineFlags } from "../../flags/index.js";
import { ApiError } from "../../http/errors.js";
import {
  assertNoSecretFields,
  inspectInstanceConfig,
  manageConnectors,
  proposeInstanceChange,
} from "../../services/instance-config.js";
import { spacesOn } from "../../services/spaces.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

async function callOptions(t: ToolEnv, name: string) {
  if (!t.agent?.hosted)
    return {
      exec: t.exec,
      isBuiltinAssistant: false,
      oauthScopes: t.oauthScopes,
    };
  if (!t.assistantConfig)
    throw new ApiError("not_found", "Configuration unavailable.");
  const { afterRead } = await t.assistantConfig.claim(name);
  return {
    exec: t.exec,
    isBuiltinAssistant: true,
    afterRead,
    onStaged: t.assistantConfig.committed,
  };
}

/**
 * OA Instance Config MCP (#5431).
 * Omitted from tools/list when `mcp.instance_config` is off, and re-checked
 * fail-closed (`allowStale: false`) on every call inside the shared service.
 */
export function registerInstanceConfigTools(
  server: McpServer,
  t: ToolEnv,
): void {
  const flags = t.flags ?? offlineFlags(t.env);
  if (!flags[MCP_INSTANCE_CONFIG_FLAG]) return;
  const sp = spacesOn(t.env);

  server.registerTool(
    "inspect_instance_config",
    toolConfig("inspect_instance_config", sp),
    (input) =>
      guard(async () => {
        const res = await inspectInstanceConfig(
          t.env,
          t.user,
          input,
          await callOptions(t, "inspect_instance_config"),
        );
        return ok(`Inspected ${input.section} configuration.`, res);
      }),
  );

  server.registerTool(
    "manage_connectors",
    toolConfig("manage_connectors", sp),
    (input) =>
      guard(async () => {
        assertNoSecretFields(input);
        const res = await manageConnectors(
          t.env,
          t.user,
          input,
          await callOptions(t, "manage_connectors"),
        );
        if (input.action !== "list" && res.status !== "confirmation_required")
          t.assistantConfig?.committed();
        const status =
          typeof res.status === "string" ? res.status : input.action;
        return ok(`Connector action ${input.action}: ${status}.`, res);
      }),
  );

  server.registerTool(
    "propose_instance_change",
    toolConfig("propose_instance_change", sp),
    (input) =>
      guard(async () => {
        assertNoSecretFields(input);
        const res = await proposeInstanceChange(
          t.env,
          t.user,
          input,
          await callOptions(t, "propose_instance_change"),
        );
        if (res.status !== "confirmation_required")
          t.assistantConfig?.committed();
        const status = typeof res.status === "string" ? res.status : "done";
        return ok(`Configuration change ${input.operation}: ${status}.`, res);
      }),
  );
}
