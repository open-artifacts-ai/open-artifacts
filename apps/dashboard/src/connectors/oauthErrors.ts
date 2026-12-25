import { ApiClientError } from "../api/client";

const generic = "Authorization failed. Try connecting again.";

/** What a person reads for each reason the OAuth callback can come back with. */
const callbackCopy: Record<string, string> = {
  access_denied: "Authorization was cancelled. Try connecting again.",
  expired: "Authorization took too long. Try connecting again.",
  not_configured:
    "This connector isn't set up for your workspace yet. Try again later.",
  issuer_mismatch:
    "The provider sent an unexpected response. Try connecting again.",
  invalid_grant: "The provider rejected the sign-in. Try connecting again.",
  invalid_client: "The provider rejected the sign-in. Try connecting again.",
  discovery_failed:
    "Connected, but its tools couldn't be loaded. Refresh the connector.",
};

export function callbackErrorTitle(code: string | null) {
  return (
    (code && Object.hasOwn(callbackCopy, code) && callbackCopy[code]) || generic
  );
}

/** Codes whose message the server worded for a person and is safe to show as is. */
const worded = new Set([
  "connector_oauth_unavailable",
  "connector_unreachable",
  "connector_exists",
]);

export function startErrorTitle(error: unknown) {
  if (
    error instanceof ApiClientError &&
    worded.has(error.code) &&
    error.message &&
    error.message !== "Unable to start authorization."
  )
    return error.message;
  return "Couldn't start authorization. Try again.";
}
