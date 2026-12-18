import type {
  AuthRequest,
  ClientInfo,
} from "@cloudflare/workers-oauth-provider";
import { MEMORY_MCP_PATH, type Member } from "@oa/shared";
import type { Env } from "../env.js";
import { redirectInfo } from "../services/agent-usage.js";
import { getUser } from "../services/users.js";
import { isMemoryEnabled, oauthApi, withOAuthApiStore } from "./oauth-api.js";
import {
  beginAuthorizationReceipt,
  commitAuthorizationReceipt,
  completeAuthorizationWithReceipt,
  finishOAuthWriterRequest,
  prepareOAuthWriterEnv,
} from "./oauth-receipts.js";
import { issuerOrigin, mcpResource } from "./server.js";

// Both the OAuth server/metadata gate and the authenticated resource gate
// must be open. Neither accepts stale flag snapshots.
export async function desktopMemoryEnabled(
  env: Env,
  user: Member,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  return (
    (await isMemoryEnabled(env, ctx)) && (await isMemoryEnabled(env, ctx, user))
  );
}

/**
 * Only after the single-use browser consent and Desktop PKCE exchange.
 * The authorization code travels inside the no-store token response, never
 * on the browser redirect. The app redeems it at the normal /oauth/token
 * endpoint with the same S256 verifier and the Memory resource indicator.
 */
export async function desktopMemoryCode(
  env: Env,
  userId: string,
  desktopTokenId: string,
  codeChallenge: string,
  issuedAt: number,
) {
  const clientName = "Open Artifacts Desktop Memory";
  // The actual handoff is always this HTTPS (dev: loopback) response,
  // including when signup used a private scheme for the Desktop callback.
  const redirectUri = `${issuerOrigin(env)}/auth/desktop/token`;
  // Client creation and consent cannot hold the same client's producer at
  // once. This fixed phase owns/drains its original client-create request
  // before the existing consent receipt claims that client; it is never an
  // unmanaged helper or a fresh tracker for an earlier unknown write.
  const clientStore = prepareOAuthWriterEnv(env);
  let client: ClientInfo | undefined;
  let failed = false;
  let failure: unknown;
  try {
    client = await withOAuthApiStore(env, clientStore, () =>
      oauthApi(env, true).createClient({
        clientName,
        redirectUris: [redirectUri],
        tokenEndpointAuthMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
      }),
    );
  } catch (error) {
    failed = true;
    failure = error;
  }
  let completion: Awaited<ReturnType<typeof finishOAuthWriterRequest>>;
  try {
    completion = await finishOAuthWriterRequest(clientStore);
  } catch (error) {
    if (failed && error !== failure)
      throw new AggregateError(
        [failure, error],
        "desktop_memory_client_and_completion_failed",
      );
    throw error;
  }
  if (failed) throw failure;
  if (!completion.complete || !client)
    throw new Error("Desktop Memory client creation is still completing");
  const { clientId } = client;
  const request: AuthRequest = {
    clientId,
    redirectUri,
    responseType: "code",
    resource: mcpResource(env, MEMORY_MCP_PATH),
    codeChallenge,
    codeChallengeMethod: "S256",
    state: "",
    scope: [],
  };
  const user = await getUser(env, userId);
  if (!user) throw new Error("Desktop Memory member is no longer active");
  // The Desktop route already consumed its single-use browser consent and
  // verified PKCE. Enroll this fixed fresh-client issuance in the existing
  // receipt path; do not return a code before its original owner commits.
  const receipt = await beginAuthorizationReceipt(env, user, {
    request,
    headers: new Headers(),
  });
  const { redirectTo } = await completeAuthorizationWithReceipt(receipt, {
    request,
    userId,
    metadata: { clientName, ...redirectInfo(redirectUri) },
    props: { userId, clientName, issuedAt, desktopTokenId },
    scope: [],
    // This client was just created for this sign-in, so the canonical
    // replacement manifest has no prior client grants to revoke.
  });
  const code = new URL(redirectTo).searchParams.get("code");
  const grantId = code?.split(":")[1];
  if (!code || !grantId) throw new Error("Missing Memory authorization code");
  await commitAuthorizationReceipt(receipt, { clientName });
  return { client_id: clientId, code };
}
