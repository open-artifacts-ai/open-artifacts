import {
  COMMENT_BODY_MAX,
  type CreateSignatureRequestInput,
  SignaturePartyInputSchema,
} from "@oa/shared";
import { decodeHTMLAttribute } from "entities";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { RequestCaller } from "../page-reads/index.js";
import { listVersions, readVersionFile } from "../services/artifacts.js";

const supplyParties = () =>
  new ApiError(
    "bad_request",
    "Provide parties or add valid data-oa-sign blocks to the HTML entry.",
  );

export async function partiesFromVersion(
  t: { env: Env; caller: RequestCaller },
  id: string,
  version?: number,
) {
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

export function confirmationBody(
  parties: CreateSignatureRequestInput["parties"],
) {
  const body =
    "Signing invitations will be emailed to:\n" +
    parties.map((p) => p.email.trim().toLowerCase()).join("\n");
  if (body.length > COMMENT_BODY_MAX)
    throw new ApiError(
      "bad_request",
      "The recipient list exceeds the confirmation card limit. Split it into smaller requests.",
    );
  return body;
}
