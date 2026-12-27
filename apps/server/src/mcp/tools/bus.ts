import type { McpServer } from "@modelcontextprotocol/server";
import { busConfigCap } from "../../bus/cap.js";
import { ApiError } from "../../http/errors.js";
import { logError } from "../../log.js";
import {
  busOn,
  type ProposalVia,
  proposeBusRole,
  ROLE_PROPOSAL_TTL_MIN,
} from "../../services/bus.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { ROLE_GUIDANCE, toolConfig } from "../tool-defs.js";

// #1372, #3393: the bus's one /mcp tool, offered only while the bus is on
// (BUS_HUB bound, not hosted). It ALWAYS proposes a role change; the member
// confirms it on the returned link in a browser (bus/role-confirm.ts). Under
// #3393, role handover over /mcp has no instant shortcut even for the role's
// current linked holder — every caller proposes and waits for browser confirmation.
export function registerBusTools(server: McpServer, t: ToolEnv): void {
  if (!busOn(t.env)) return;
  server.registerTool(
    "bus_role_propose",
    toolConfig("bus_role_propose"),
    (input) =>
      guard(async () => {
        // #1299: proposing new configuration is refused under a plan cap.
        busConfigCap(t.user);
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          const review = t.assistantRole;
          if (!review) throw new ApiError("not_found", "Not found");
          await proposeBusRole(t.env, t.user.id, input, undefined, {
            page: review.claim(),
            epoch: t.sessionEpoch,
            committed: review.committed,
          });
          // Never serialize the confirmation URL, even into an SDK result.
          return ok("Review the role request in your Inbox. No role changed.", {
            requested: true,
            changed: false,
          });
        }
        const via: ProposalVia | undefined =
          t.agentNow()?.via ??
          (t.credential?.kind === "gateway_grant"
            ? { kind: "gateway", id: t.credential.grantId }
            : undefined);
        // No PAT, OAuth grant, or gateway grant id to attach: a revoke can't end this proposal.
        if (!via) logError("bus_role_propose_no_credential");
        const { proposal: p, confirmUrl } = await proposeBusRole(
          t.env,
          t.user.id,
          input,
          via,
        );
        const role = `role "${p.name}" in ${p.namespace}`;
        const was = p.priorHolderName ? ` (now ${p.priorHolderName})` : "";
        const displaced =
          p.action === "set" && p.priorHolderName
            ? ` (displacing offline session ${p.priorHolderName}${p.priorMachine ? ` on ${p.priorMachine}` : ""})`
            : "";
        const what =
          p.action === "clear"
            ? `remove ${role}${was}`
            : p.action === "repoint"
              ? `point ${role} at ${p.agentName}${was}`
              : `create ${role} pointing at ${p.agentName}${displaced}`;
        return ok(
          `Proposed: ${what}. Nothing has changed. ${ROLE_GUIDANCE} This link expires in ${ROLE_PROPOSAL_TTL_MIN} minutes: ${confirmUrl}`,
          { proposal: p, confirmUrl },
        );
      }),
  );
}
