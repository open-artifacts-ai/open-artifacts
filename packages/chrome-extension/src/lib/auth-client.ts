import { OaApiClient, OaApiError } from "./api-client.ts";
import { refreshAccessToken } from "./oauth.ts";
import {
  type InstanceAuth,
  type InstanceConfig,
  type StorageLike,
  updateInstanceAuth,
} from "./storage.ts";

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const inFlightRefreshes = new Map<string, Promise<InstanceAuth>>();

/**
 * Returns an `OaApiClient` configured with the instance's `authMode` (`"oauth"` or `"pat"`),
 * automatically refreshing an expired (or soon-expiring) OAuth access token and persisting
 * the refreshed credentials to storage. Concurrent refreshes for the same instance share
 * a single in-flight request to avoid single-use refresh token races.
 */
export async function getValidAuthClient(
  instance: InstanceConfig,
  options: {
    storage?: StorageLike;
    fetchFn?: typeof fetch;
    onAuthResolved?: (auth: InstanceAuth) => void;
  } = {},
): Promise<OaApiClient> {
  if (!instance.auth?.accessToken) {
    throw new Error(
      "Not signed in to this workspace. Open Extension settings to sign in.",
    );
  }

  let auth = instance.auth;
  if (
    auth.kind === "oauth" &&
    auth.refreshToken &&
    typeof auth.expiresAt === "number" &&
    Date.now() >= auth.expiresAt - TOKEN_REFRESH_MARGIN_MS
  ) {
    const refreshKey = `${instance.id}::${instance.url}`;
    let pending = inFlightRefreshes.get(refreshKey);
    if (!pending) {
      const refreshToken = auth.refreshToken;
      pending = (async () => {
        const refreshed = await refreshAccessToken({
          instanceUrl: instance.url,
          refreshToken,
          storage: options.storage,
          fetchFn: options.fetchFn,
        });
        await updateInstanceAuth(instance.id, refreshed, options.storage);
        return refreshed;
      })().finally(() => {
        if (inFlightRefreshes.get(refreshKey) === pending) {
          inFlightRefreshes.delete(refreshKey);
        }
      });
      inFlightRefreshes.set(refreshKey, pending);
    }
    auth = await pending;
  } else if (
    auth.kind === "oauth" &&
    !auth.refreshToken &&
    typeof auth.expiresAt === "number" &&
    Date.now() >= auth.expiresAt
  ) {
    throw new OaApiError("OAuth session expired. Sign in again.", {
      status: 401,
      kind: "unauthorized",
    });
  }

  options.onAuthResolved?.(auth);
  return new OaApiClient({
    instanceUrl: instance.url,
    accessToken: auth.accessToken,
    authMode: auth.kind,
    fetchFn: options.fetchFn,
  });
}
