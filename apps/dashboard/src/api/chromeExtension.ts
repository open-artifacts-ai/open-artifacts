// #6011: Chrome extension account status & Save-from-URL offer dismissal hooks.
// Strictly gated behind Quonfig flag `capture.chrome_extension` (default false).
// Never issue requests unless the flag is on and the caller is an uncapped
// interactive member.

import {
  CAPTURE_CHROME_EXTENSION_FLAG,
  type ChromeExtensionStatus,
  type ChromeExtensionStatusPutInput,
  ChromeExtensionStatusSchema,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useMe } from "../auth/useMe";
import { api } from "./client";
import { useOptimisticMutation } from "./optimistic";
import { useOptionalFlag } from "./useFlag";

export const CHROME_EXTENSION_STATUS_KEY = [
  "capture",
  "chrome-extension",
] as const;

/**
 * True when `capture.chrome_extension` is enabled and the caller is an
 * uncapped interactive member (not a guest or PAT session).
 */
export function useCanUseChromeExtensionStatus(): boolean {
  const flagOn = useOptionalFlag(CAPTURE_CHROME_EXTENSION_FLAG);
  const state = useMe();
  return (
    flagOn &&
    state.status === "authed" &&
    state.me.user.role !== "guest" &&
    state.me.auth?.cap == null &&
    state.me.auth?.method !== "pat"
  );
}

export function useChromeExtensionStatus(enabled: boolean) {
  return useQuery({
    queryKey: CHROME_EXTENSION_STATUS_KEY,
    queryFn: ({ signal }) =>
      api.get(R.captureChromeExtension, ChromeExtensionStatusSchema, signal),
    enabled,
    // 404 (flag off) and 403 (guest/capped) will not recover on retry.
    retry: false,
  });
}

/**
 * Optimistically persists account-level "Don't show again" dismissal.
 * Reconciles from the server response on success and rolls back cleanly on error.
 */
export function useUpdateChromeExtensionStatus() {
  return useOptimisticMutation<
    ChromeExtensionStatusPutInput,
    ChromeExtensionStatus
  >({
    scope: "capture-chrome-extension",
    mutationFn: (input) =>
      api.send(
        "PUT",
        R.captureChromeExtension,
        input,
        ChromeExtensionStatusSchema,
      ),
    edit: (edit, input) => {
      edit<ChromeExtensionStatus>(
        CHROME_EXTENSION_STATUS_KEY,
        (data, result) => {
          if (result) return result;
          return {
            ...data,
            offerDismissed: input.offerDismissed,
          };
        },
      );
    },
  });
}
