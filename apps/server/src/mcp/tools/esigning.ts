import type { McpServer } from "@modelcontextprotocol/server";
import { authorize } from "../../auth/authz.js";
import { createAgentSignatureRequest } from "../../esigning/confirm.js";
import { partiesFromVersion } from "../../esigning/parties.js";
import {
  listSignatureRequests,
  withdrawSignatureRequest,
} from "../../esigning/service.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import { spacesOn } from "../../services/spaces.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

export function registerEsigningTools(server: McpServer, t: ToolEnv): void {
  const sp = spacesOn(t.env);
  server.registerTool(
    "request_signatures",
    toolConfig("request_signatures", sp),
    ({ id, ...input }) =>
      guard(async () => {
        if (t.agentNow()?.hosted || t.agent?.hosted) {
          if (!t.assistantSignature)
            throw new ApiError("not_found", "Not found");
          await t.assistantSignature.apply("request_signatures", id);
          return ok("Review applied.", { applied: true });
        }
        const pinned = input.parties
          ? { version: input.version, parties: input.parties }
          : await partiesFromVersion(t, id, input.version);
        const result = await createAgentSignatureRequest(
          t.env,
          t.user,
          id,
          { ...input, ...pinned },
          t.agentNow(),
          t.caller,
        );
        return ok(
          "Signature request created. Confirm the recipients on the ask card to send invitations.",
          result,
        );
      }),
  );
  server.registerTool(
    "signing_status",
    toolConfig("signing_status", sp),
    ({ id, version }) =>
      guard(async () => {
        const target =
          version ??
          (await authorize(t.env, t.caller, id, "view")).artifact
            .currentVersion;
        const result = await listSignatureRequests(t.env, t.caller, id, target);
        const requests = result.requests.map((request) => ({
          ...request,
          verificationUrl:
            request.hasCertificate && request.status === "completed"
              ? `${appOrigin(t.env)}/api/v1/artifacts/${id}/signatures/${request.id}/certificate`
              : null,
        }));
        return ok(
          `${result.requests.length} signature request(s) for version ${target}.`,
          { version: target, requests },
        );
      }),
  );
  server.registerTool(
    "withdraw_signature_request",
    toolConfig("withdraw_signature_request", sp),
    ({ id, requestId }) =>
      guard(async () => {
        if (t.agentNow()?.hosted || t.agent?.hosted) {
          if (!t.assistantSignature)
            throw new ApiError("not_found", "Not found");
          await t.assistantSignature.apply(
            "withdraw_signature_request",
            id,
            requestId,
          );
          return ok("Review applied.", { applied: true });
        }
        const result = await withdrawSignatureRequest(
          t.env,
          t.user,
          id,
          requestId,
        );
        return ok("Signature request withdrawn.", result);
      }),
  );
}
