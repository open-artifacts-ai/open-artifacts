import type { McpServer } from "@modelcontextprotocol/server";
import {
  type CreateSignatureRequestInput,
  SignaturePartyInputSchema,
} from "@oa/shared";
import { decodeHTMLAttribute } from "entities";
import { authorize } from "../../auth/authz.js";
import { createAgentSignatureRequest } from "../../esigning/confirm.js";
import {
  listSignatureRequests,
  withdrawSignatureRequest,
} from "../../esigning/service.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import { listVersions, readVersionFile } from "../../services/artifacts.js";
import { spacesOn } from "../../services/spaces.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

const supplyParties = () =>
  new ApiError(
    "bad_request",
    "Provide parties or add valid data-oa-sign blocks to the HTML entry.",
  );

async function partiesFromVersion(t: ToolEnv, id: string, version?: number) {
  const [entry] = await listVersions(
    t.env,
    t.caller,
    id,
    version === undefined ? undefined : version + 1,
  );
  if (!entry || (version !== undefined && entry.version !== version)) {
    throw new ApiError("not_found", "Artifact version not found");
  }
  if (entry.format !== "html") throw supplyParties();

  const { body } = await readVersionFile(
    t.env,
    t.caller,
    id,
    entry.version,
    entry.entry,
  );
  const parties: CreateSignatureRequestInput["parties"] = [];
  const seen = new Set<string>();
  const rewriter = new HTMLRewriter().on("[data-oa-sign]", {
    element(el) {
      const field = (name: string) =>
        decodeHTMLAttribute(el.getAttribute(`data-sign-${name}`) ?? "").trim();
      const email = field("email").toLowerCase();
      const party = SignaturePartyInputSchema.safeParse({
        name: field("name"),
        email,
        role: field("role") || "signer",
        org: field("org") || null,
      });
      if (!party.success || seen.has(email)) return;
      if (parties.length === 25)
        throw new ApiError(
          "bad_request",
          "A request can include up to 25 parties.",
        );
      seen.add(email);
      parties.push(party.data);
    },
  });
  // Drain incrementally. The entry may be a large HTML bundle.
  await rewriter
    .transform(new Response(body.body))
    .body?.pipeTo(new WritableStream());
  if (!parties.length) throw supplyParties();
  return { version: entry.version, parties };
}

export function registerEsigningTools(server: McpServer, t: ToolEnv): void {
  const sp = spacesOn(t.env);
  server.registerTool(
    "request_signatures",
    toolConfig("request_signatures", sp),
    ({ id, ...input }) =>
      guard(async () => {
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
