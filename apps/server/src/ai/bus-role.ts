import { ANALYTICS_MCP_TRACKING_FLAG, type RuntimeFlags } from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { createServer } from "../mcp/server.js";
import { busOn } from "../services/bus.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { roleRequestsOn } from "./bus-role-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

export function roleAvailable(ctx: HostedAiToolContext, flags: RuntimeFlags) {
  return !!(
    ctx.agent.hosted &&
    ctx.bus &&
    !ctx.mention &&
    ctx.artifactId &&
    ctx.env.ASSISTANT_AGENT &&
    busOn(ctx.env) &&
    roleRequestsOn(flags) &&
    capOfCaller(ctx.caller) === null
  );
}

const claimed = new WeakSet<HostedAiToolContext>();
export async function requestBusRole(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  let committed = false;
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    const page = ctx.artifactId;
    if (
      !page ||
      !roleAvailable(ctx, flags) ||
      capOfCaller(fresh.caller) !== null
    )
      throw unavailable();
    const server = createServer({
      env: ctx.env,
      user: fresh.user,
      sessionEpoch: fresh.sessionEpoch,
      agent: ctx.agent,
      exec: ctx.exec,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      assistantRole: {
        claim() {
          if (claimed.has(ctx)) throw unavailable();
          claimed.add(ctx);
          return page;
        },
        committed() {
          committed = true;
          ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
        },
      },
    });
    const result = await callRegisteredTool(server, "bus_role_propose", args);
    if (committed && result)
      return { ok: true, output: { requested: true, changed: false } };
  } catch {
    /* Never return peer, workspace or credential details. */
  }
  return {
    ok: false,
    output: committed
      ? {
          error: "receipt_unavailable",
          message: "Check the request in your Inbox. Do not retry.",
        }
      : { error: "unavailable" },
  };
}
