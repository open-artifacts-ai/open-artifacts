import { validateInstanceUrl } from "./url.ts";

interface ExtensionPermissionsApi {
  request(permissions: chrome.permissions.Permissions): Promise<boolean>;
  contains(permissions: chrome.permissions.Permissions): Promise<boolean>;
}

function getPermissionsApi(): ExtensionPermissionsApi | undefined {
  const globalObj = globalThis as typeof globalThis & {
    browser?: { permissions?: ExtensionPermissionsApi };
    chrome?: { permissions?: ExtensionPermissionsApi };
  };
  return globalObj.browser?.permissions ?? globalObj.chrome?.permissions;
}

/**
 * Requests host permission ONLY for the user's configured Open Artifacts
 * instance origin (`https://example.com/*`), using `optional_host_permissions`.
 *
 * MUST be called synchronously inside an interactive user input handler (click
 * or form submit) before any `await`: Firefox rejects `permissions.request()`
 * if any microtask boundary (`await`) runs before it (Mozilla bug 1397658).
 * Both Chrome and Firefox resolve `true` silently without prompting when the
 * permission is already granted.
 */
export function requestInstanceOriginPermission(
  instanceUrl: string,
): Promise<boolean> {
  const origin = validateInstanceUrl(instanceUrl);
  const pattern = `${origin}/*`;
  const permissionsApi = getPermissionsApi();
  if (!permissionsApi) {
    return Promise.resolve(true);
  }
  return permissionsApi.request({ origins: [pattern] });
}

export async function hasInstanceOriginPermission(
  instanceUrl: string,
): Promise<boolean> {
  const origin = validateInstanceUrl(instanceUrl);
  const permissionsApi = getPermissionsApi();
  if (!permissionsApi) {
    return true;
  }
  return permissionsApi.contains({ origins: [`${origin}/*`] });
}
