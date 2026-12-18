import { isId } from "@oa/shared";
import type { Context } from "hono";
import { caller, interactiveSession, requireUser } from "../auth/authz.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, requestCaller } from "../http/middleware.js";
import type { AppType } from "../routes/index.js";
import { createAgentSignatureRequest } from "./confirm.js";
import { checkInviteEligibility, dispatchInvites } from "./delivery.js";
import { publicSigningJwks } from "./keys.js";
import {
  CreateSignatureRequestSchema,
  createSignatureRequest,
  DeclineRequestSchema,
  declineSignatureRequest,
  getSignatureCertificate,
  listSignatureRequests,
  SignRequestSchema,
  signSignatureRequest,
  withdrawSignatureRequest,
} from "./service.js";

const ARTS = "/api/v1/artifacts/:id";
const SIGNATURES = `${ARTS}/signatures`;
const SIGNATURE_REQ = `${SIGNATURES}/:requestId`;
export const WELL_KNOWN_SIGNING_PATH = "/.well-known/oa-signing.json";

const notFound = () => new ApiError("not_found", "Not found");

const idParam = (c: Context<AppEnv>, name: string): string => {
  const value = c.req.param(name);
  if (!value || !isId(value)) throw notFound();
  return value;
};

const requestIdParam = (c: Context<AppEnv>): string => {
  const value = c.req.param("requestId");
  if (!value || !isId(value)) {
    throw new ApiError("bad_request", "Invalid signature request id");
  }
  return value;
};

/**
 * Require a human interactive browser session (no PAT, no OAuth bearer token, no agent).
 * Throws 403 human_session_required otherwise.
 */
function requireHumanSession(c: Context<AppEnv>) {
  const user = requireUser(c);
  const authMethod = c.get("authMethod");
  if (!interactiveSession(c) || !authMethod) {
    throw new ApiError(
      "human_session_required",
      "Signing or declining requires an interactive human browser session. Agents and API tokens cannot sign.",
    );
  }
  return { user, authMethod };
}

export function mountEsigning(app: AppType): void {
  // Public Ed25519 JWKS endpoint (gated behind artifacts.esigning via ROUTE_POLICY).
  app.get(WELL_KNOWN_SIGNING_PATH, async (c) => {
    const jwks = await publicSigningJwks(c.env);
    c.header(
      "cache-control",
      c.env.ENVIRONMENT === "dev" ? "no-store" : "public, max-age=300",
    );
    return c.json(jwks);
  });

  app.get(SIGNATURES, async (c) => {
    const artifactId = idParam(c, "id");
    return c.json(await listSignatureRequests(c.env, caller(c), artifactId));
  });

  app.post(SIGNATURES, async (c) => {
    const user = requireUser(c);
    const artifactId = idParam(c, "id");
    const body = await jsonBody(c, CreateSignatureRequestSchema);
    if (!interactiveSession(c)) {
      return c.json(
        await createAgentSignatureRequest(
          c.env,
          user,
          artifactId,
          body,
          null,
          requestCaller(c),
        ),
        201,
      );
    }
    await checkInviteEligibility(c.env, user);
    const created = await createSignatureRequest(c.env, user, artifactId, body);
    const invitations = await dispatchInvites(c.env, created, user);
    return c.json({ request: created, invitations }, 201);
  });

  app.get(`${SIGNATURE_REQ}/certificate`, async (c) => {
    const artifactId = idParam(c, "id");
    const requestId = requestIdParam(c);
    return c.json(
      await getSignatureCertificate(c.env, caller(c), artifactId, requestId),
    );
  });

  app.post(`${SIGNATURE_REQ}/sign`, async (c) => {
    const { user, authMethod } = requireHumanSession(c);
    const artifactId = idParam(c, "id");
    const requestId = requestIdParam(c);
    const body = await jsonBody(c, SignRequestSchema);
    const ip = c.req.header("cf-connecting-ip") ?? null;
    const userAgent = c.req.header("user-agent") ?? null;
    return c.json(
      await signSignatureRequest(
        c.env,
        user,
        authMethod,
        artifactId,
        requestId,
        body,
        { ip, userAgent },
      ),
    );
  });

  app.post(`${SIGNATURE_REQ}/decline`, async (c) => {
    const { user, authMethod } = requireHumanSession(c);
    const artifactId = idParam(c, "id");
    const requestId = requestIdParam(c);
    const body = await jsonBody(c, DeclineRequestSchema);
    return c.json(
      await declineSignatureRequest(
        c.env,
        user,
        authMethod,
        artifactId,
        requestId,
        body,
      ),
    );
  });

  app.post(`${SIGNATURE_REQ}/withdraw`, async (c) => {
    const user = requireUser(c);
    const artifactId = idParam(c, "id");
    const requestId = requestIdParam(c);
    return c.json(
      await withdrawSignatureRequest(c.env, user, artifactId, requestId),
    );
  });
}
