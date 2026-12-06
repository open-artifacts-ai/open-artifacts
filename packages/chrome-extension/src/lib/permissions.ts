import { validateInstanceUrl } from "./url.ts";

/**
 * Requests host permission ONLY for the user's configured Open Artifacts
 * instance origin (`https://example.com/*`), using `optional_host_permissions`.
 * Must be called from an interactive user gesture (e.g., Options form submit or button click).
 */
export async function requestInstanceOriginPermission(
  instanceUrl: string,
): Promise<boolean> {
  const origin = validateInstanceUrl(instanceUrl);
  const pattern = `${origin}/*`;
  if (typeof chrome === "undefined" || !chrome.permissions) {
    return true;
  }
  const alreadyGranted = await chrome.permissions.contains({
    origins: [pattern],
  });
  if (alreadyGranted) return true;
  return chrome.permissions.request({ origins: [pattern] });
}

export async function hasInstanceOriginPermission(
  instanceUrl: string,
): Promise<boolean> {
  const origin = validateInstanceUrl(instanceUrl);
  if (typeof chrome === "undefined" || !chrome.permissions) {
    return true;
  }
  return chrome.permissions.contains({ origins: [`${origin}/*`] });
}
