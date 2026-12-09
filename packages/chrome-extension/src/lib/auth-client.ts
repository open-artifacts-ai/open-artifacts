import { OaApiClient } from "./api-client.ts";
import { refreshAccessToken } from "./oauth.ts";
import {
  type InstanceConfig,
  type StorageLike,
  updateInstanceAuth,
} from "./storage.ts";

const TOKEN_REFRESH_MARGIN_MS = 60_000;

/**
 * Returns an `OaApiClient` configured with the instance's `authMode` (`"oauth"` or `"pat"`),
 * automatically refreshing an expired (or soon-expiring) OAuth access token and persisting
 * the refreshed credentials to storage.
 */
export async function getValidAuthClient(
  instance: InstanceConfig,
  options: { storage?: StorageLike; fetchFn?: typeof fetch } = {},
): Promise<OaApiClient> {
  if (!instance.auth?.accessToken) {
    throw new Error(
      "Not signed in to this instance. Open Extension Options to sign in.",
    );
  }

  let auth = instance.auth;
  if (
    auth.kind === "oauth" &&
    auth.refreshToken &&
    typeof auth.expiresAt === "number" &&
    Date.now() >= auth.expiresAt - TOKEN_REFRESH_MARGIN_MS
  ) {
    auth = await refreshAccessToken({
      instanceUrl: instance.url,
      refreshToken: auth.refreshToken,
      storage: options.storage,
      fetchFn: options.fetchFn,
    });
    await updateInstanceAuth(instance.id, auth, options.storage);
  }

  return new OaApiClient({
    instanceUrl: instance.url,
    accessToken: auth.accessToken,
    authMode: auth.kind,
    fetchFn: options.fetchFn,
  });
}
