import {
  LOCAL_STDIO_LIMITS,
  LocalStdioConnectorIdSchema,
  type LocalStdioErrorCode,
  type LocalStdioWireTool,
  utf8Exceeds,
} from "@oa/bus-protocol";
import {
  AI_CONNECTORS_FLAG,
  AI_LOCAL_STDIO_CONNECTORS_FLAG,
  type LocalStdioConnectorsListResponse,
  type LocalStdioConnectorTool,
  type LocalStdioConnectorToolsResponse,
  type LocalStdioToolCallInput,
  type LocalStdioToolCallResponse,
} from "@oa/shared";
import type { Env } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { busHub, busOn } from "../services/bus.js";

/**
 * #5309: Server-side local stdio MCP connector relay service behind the
 * default-off Quonfig feature flag `ai.local_stdio_connectors` (+ `ai.connectors`).
 *
 * Security invariants:
 * - Always fails closed (404) when either `ai.connectors` or `ai.local_stdio_connectors` is off.
 * - Never sends executable paths, args, cwd, or env over the bus — only opaque `connectorId`s.
 * - Enforces connector `writePolicy` server-side before dispatching `call_tool`:
 *   - `read_only`: refuses all write tools (403).
 *   - `ask_to_write`: refuses direct unapproved write calls (403) until Ask-card approval lands.
 *   - `allow_writes`: allows write tools only after re-verifying tool catalog & ready status.
 */

async function requireLocalStdioEnabled(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const flags = await runtimeFlags(env, user, ctx, {
    allowStale: false,
    only: [AI_CONNECTORS_FLAG, AI_LOCAL_STDIO_CONNECTORS_FLAG],
  });
  if (
    flags[AI_CONNECTORS_FLAG] !== true ||
    flags[AI_LOCAL_STDIO_CONNECTORS_FLAG] !== true
  ) {
    throw new ApiError("not_found", "Not found");
  }
}

function mapRelayError(
  errorCode: LocalStdioErrorCode | undefined,
  message: string | undefined,
): ApiError {
  const text = message || "Local stdio connector request failed.";
  switch (errorCode) {
    case "not_found":
      return new ApiError("not_found", text);
    case "forbidden":
    case "disabled":
      return new ApiError("forbidden", text);
    case "invalid_request":
    case "invalid_command":
      return new ApiError("validation_error", text);
    case "busy":
      return new ApiError("rate_limited", text);
    default:
      return new ApiError("connector_unreachable", text);
  }
}

function parseWireTools(
  tools: readonly LocalStdioWireTool[] | undefined,
): LocalStdioConnectorTool[] {
  if (!tools) return [];
  const out: LocalStdioConnectorTool[] = [];
  for (const t of tools) {
    let inputSchema: Record<string, unknown> = {
      type: "object",
      properties: {},
    };
    try {
      const parsed: unknown = JSON.parse(t.input_schema_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        inputSchema = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to empty object schema if wire JSON was malformed.
    }
    out.push({
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      access: t.access,
      inputSchema,
    });
  }
  return out;
}

export async function listLocalStdioConnectors(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<LocalStdioConnectorsListResponse> {
  await requireLocalStdioEnabled(env, user, ctx);
  if (!busOn(env)) return { connectors: [], machinesOnline: 0 };
  const hub = busHub(env, user.id);
  if (!hub) return { connectors: [], machinesOnline: 0 };
  const res = await hub.listLocalStdioConnectors();
  if (res.rateLimited) {
    throw new ApiError(
      "rate_limited",
      "Too many local stdio connector requests. Try again shortly.",
    );
  }
  return {
    machinesOnline: res.machinesOnline,
    connectors: res.connectors.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      writePolicy: c.write_policy,
      status: c.status,
      machineId: c.machineId,
      machineLabel: c.machineLabel,
    })),
  };
}

export async function listLocalStdioConnectorTools(
  env: Env,
  user: FlagUser,
  connectorId: string,
  machineId: string | undefined,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<LocalStdioConnectorToolsResponse> {
  await requireLocalStdioEnabled(env, user, ctx);
  if (!LocalStdioConnectorIdSchema.safeParse(connectorId).success) {
    throw new ApiError("validation_error", "Invalid local connector id.");
  }
  if (machineId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(machineId)) {
    throw new ApiError("validation_error", "Invalid machineId.");
  }
  if (!busOn(env)) {
    throw new ApiError(
      "connector_unreachable",
      "Desktop helper relay is unavailable.",
    );
  }
  const hub = busHub(env, user.id);
  if (!hub) {
    throw new ApiError(
      "connector_unreachable",
      "Desktop helper relay is unavailable.",
    );
  }
  const res = await hub.localStdioRequest({
    op: "list_tools",
    connectorId,
    ...(machineId ? { machineId } : {}),
  });
  if (!res.ok || !res.machineId) {
    throw mapRelayError(res.errorCode, res.error);
  }
  return {
    connectorId,
    machineId: res.machineId,
    tools: parseWireTools(res.tools),
  };
}

export async function callLocalStdioConnectorTool(
  env: Env,
  user: FlagUser,
  connectorId: string,
  input: LocalStdioToolCallInput,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<LocalStdioToolCallResponse> {
  await requireLocalStdioEnabled(env, user, ctx);
  if (!LocalStdioConnectorIdSchema.safeParse(connectorId).success) {
    throw new ApiError("validation_error", "Invalid local connector id.");
  }
  const argsJson = JSON.stringify(input.args ?? {});
  if (utf8Exceeds(argsJson, LOCAL_STDIO_LIMITS.maxRequestArgsBytes)) {
    throw new ApiError("validation_error", "Tool arguments exceed size limit.");
  }
  if (!busOn(env)) {
    throw new ApiError(
      "connector_unreachable",
      "Desktop helper relay is unavailable.",
    );
  }
  const hub = busHub(env, user.id);
  if (!hub) {
    throw new ApiError(
      "connector_unreachable",
      "Desktop helper relay is unavailable.",
    );
  }

  // Verify the connector is advertised & ready on the target machine and check its writePolicy.
  const listed = await hub.listLocalStdioConnectors();
  if (listed.rateLimited) {
    throw new ApiError(
      "rate_limited",
      "Too many local stdio connector requests. Try again shortly.",
    );
  }
  const candidates = listed.connectors.filter(
    (c) =>
      c.id === connectorId &&
      (input.machineId === undefined || c.machineId === input.machineId),
  );
  if (candidates.length === 0) {
    throw new ApiError("not_found", "Local stdio connector not found.");
  }
  if (candidates.length > 1) {
    throw new ApiError(
      "validation_error",
      "Connector exists on multiple machines; specify machineId.",
    );
  }
  const target = candidates[0];
  if (target.status === "disabled") {
    throw new ApiError("forbidden", "Local stdio connector is disabled.");
  }
  if (target.status !== "ready") {
    throw new ApiError(
      "connector_unreachable",
      "Local stdio connector is not ready.",
    );
  }

  // Discover the authoritative tool access classification before executing.
  const catalog = await hub.localStdioRequest({
    op: "list_tools",
    connectorId,
    machineId: target.machineId,
    timeoutMs: input.timeoutMs,
  });
  if (!catalog.ok) {
    throw mapRelayError(catalog.errorCode, catalog.error);
  }
  const toolDef = catalog.tools?.find((t) => t.name === input.tool);
  if (!toolDef) {
    throw new ApiError("not_found", "Tool not found on local stdio connector.");
  }

  if (toolDef.access === "write") {
    if (target.write_policy === "read_only") {
      throw new ApiError(
        "forbidden",
        "Writes are disabled for this local stdio connector.",
      );
    }
    if (target.write_policy === "ask_to_write") {
      throw new ApiError(
        "forbidden",
        "Write tools on ask_to_write local stdio connectors require explicit Ask-card approval.",
      );
    }
  }

  const exec = await hub.localStdioRequest({
    op: "call_tool",
    connectorId,
    machineId: target.machineId,
    tool: input.tool,
    argumentsJson: argsJson,
    timeoutMs: input.timeoutMs,
  });
  if (!exec.ok) {
    throw mapRelayError(exec.errorCode, exec.error);
  }

  let output: unknown = null;
  if (exec.resultJson !== undefined) {
    try {
      output = JSON.parse(exec.resultJson);
    } catch {
      throw new ApiError(
        "connector_unreachable",
        "Local stdio connector returned malformed JSON.",
      );
    }
  }

  return {
    ok: true,
    connectorId,
    machineId: target.machineId,
    tool: input.tool,
    access: toolDef.access,
    output,
  };
}
