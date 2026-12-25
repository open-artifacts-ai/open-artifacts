import {
  AuthorizationServerMismatchError,
  InsecureTokenEndpointError,
  IssuerMismatchError,
  OAuthError,
  RegistrationRejectedError,
} from "@modelcontextprotocol/client";
import { ApiError } from "../http/errors.js";

/**
 * The reasons a callback may carry back to the dashboard. A fixed set, so a
 * server's own text never reaches the page and the page can word each one.
 */
export const CALLBACK_ERRORS = [
  "access_denied",
  "authorization_failed",
  "discovery_failed",
  "expired",
  "invalid_client",
  "invalid_grant",
  "invalid_state",
  "issuer_mismatch",
  "not_configured",
] as const;
export type CallbackError = (typeof CALLBACK_ERRORS)[number];

/** A reason from the identity provider's redirect, kept only when it is one we word. */
export function knownCallbackError(
  raw: string | undefined,
): CallbackError | undefined {
  return CALLBACK_ERRORS.find((e) => e === raw);
}

/** Why finishing an authorization failed, as a reason the page can word. */
export function callbackFailure(e: unknown): CallbackError {
  if (
    e instanceof IssuerMismatchError ||
    e instanceof AuthorizationServerMismatchError
  )
    return "issuer_mismatch";
  if (e instanceof OAuthError)
    return knownCallbackError(String(e.code)) ?? "authorization_failed";
  if (e instanceof InsecureTokenEndpointError) return "authorization_failed";
  if (e instanceof ApiError && e.code === "connector_oauth_unavailable")
    return "not_configured";
  return "authorization_failed";
}

const noDcr =
  /does not support dynamic client registration|no registration_endpoint|registration endpoint/i;
const noDiscovery =
  /failed to discover|authorization server metadata|protected resource metadata|missing authorization_endpoint/i;

/**
 * Turns whatever stopped an authorization from starting into an error a person
 * can act on. Every cause that used to collapse into "Unable to start
 * authorization." keeps its own words here.
 */
export function startFailure(e: unknown, name: string): ApiError {
  if (e instanceof ApiError && e.code !== "unauthorized") return e;
  if (e instanceof RegistrationRejectedError)
    return new ApiError(
      "connector_oauth_unavailable",
      `${name} doesn't allow Open Artifacts to connect yet.`,
    );
  if (e instanceof Error && noDcr.test(e.message))
    return new ApiError(
      "connector_oauth_unavailable",
      `${name} needs an app registered ahead of time and can't be connected yet.`,
    );
  if (e instanceof Error && noDiscovery.test(e.message))
    return new ApiError(
      "connector_oauth_unavailable",
      `${name} doesn't advertise OAuth auto-discovery. Try connecting with a bearer token or API key.`,
    );
  if (e instanceof IssuerMismatchError || e instanceof OAuthError)
    return new ApiError(
      "connector_oauth_unavailable",
      `${name} returned an unexpected authorization response. Try again.`,
    );
  if (
    e instanceof TypeError ||
    (e instanceof Error &&
      /timeout|abort|fetch failed|network/i.test(e.message))
  )
    return new ApiError(
      "connector_unreachable",
      `Could not reach ${name}. Try again.`,
    );
  return new ApiError(
    "connector_oauth_unavailable",
    "Unable to start authorization.",
  );
}
