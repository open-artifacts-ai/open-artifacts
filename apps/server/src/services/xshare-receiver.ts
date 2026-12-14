import {
  NOTES_PATH,
  parseSharing,
  REQUESTS_PATH,
  SHARING_MAX_BYTES,
  sharingOrigin,
  verifySharing,
} from "@oa/auth-core/sharing";
import { z } from "zod";
import { sharingProof } from "../auth/broker-transport.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { readCappedRequest } from "../http/body.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { serveXShare } from "../page-reads/index.js";
import { sha256HexBytes } from "../util/crypto.js";
import { receiveNote } from "./xshare-in.js";
import { seconds, sharingEnabled } from "./xshare-transport.js";

const proof = z
  .object({
    source: z.string().refine(sharingOrigin),
    destination: z.string().refine(sharingOrigin),
    x: z.string().length(43),
    home: z.boolean(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    expires: z.number().int(),
  })
  .strict();
const refuse = (status = 404) =>
  new Response(null, {
    status,
    headers: { "cache-control": "private, no-store" },
  });

/** Never an internet endpoint. Platform evidence is a capability of this
 * invocation, never a request header. The bytes are independently verified. */
export async function receiveSharing(
  req: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  try {
    const path = new URL(req.url).pathname;
    const bound = proof.safeParse(sharingProof());
    const destination = appOrigin(env);
    if (
      !bound.success ||
      req.method !== "POST" ||
      (path !== NOTES_PATH && path !== REQUESTS_PATH) ||
      req.url !== destination + path ||
      req.headers.get("content-type") !== "application/json" ||
      req.headers.has("content-encoding")
    )
      return refuse();
    const evidence = bound.data;
    if (
      evidence.destination !== destination ||
      evidence.source === destination ||
      evidence.expires < seconds() ||
      evidence.expires > seconds() + 60 ||
      !(await sharingEnabled(env))
    )
      return refuse();
    const bytes = await readCappedRequest(req, SHARING_MAX_BYTES);
    if (
      (await sha256HexBytes(bytes)) !== evidence.digest ||
      evidence.expires < seconds()
    )
      return refuse();
    // For a note the trusted platform selected the home on the exact bytes
    // above. Do not look up an address locally until the signature verifies.
    const audience =
      path === NOTES_PATH ? parseSharing(bytes)?.aud : destination;
    if (!audience) return refuse();
    const verified = await verifySharing(bytes, {
      issuer: evidence.source,
      audience,
      path,
      now: seconds(),
      vouch: { key: async () => evidence.x, home: async () => evidence.home },
      claim: async (issuer, nonce, expires) =>
        !!(await stmt(
          env.DB,
          "insert or ignore into xshare_seen(issuer,nonce,expires_s) values(?,?,?) returning nonce",
        )
          .bind(issuer, nonce, expires)
          .first()),
    });
    if (!verified || evidence.expires < seconds()) return refuse();
    if (verified.payload.type === "OnBehalfOf")
      return await serveXShare(env, verified.payload);
    ctx.waitUntil(
      receiveNote(env, verified.payload, verified.verifiedHome).catch(() => {}),
    );
    return new Response(null, { status: 202 });
  } catch (e) {
    return refuse(e instanceof ApiError ? 404 : 503);
  }
}
