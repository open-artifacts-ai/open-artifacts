import { z } from "zod";

/**
 * Chrome extension offers and settings status (#6011, behind
 * `capture.chrome_extension`, default false).
 */

/** OAuth client name registered by `@oa/chrome-extension`. */
export const CHROME_EXTENSION_OAUTH_CLIENT_NAME =
  "Open Artifacts Chrome Extension" as const;

/**
 * Chrome Web Store URL opened by "Get the extension" buttons, "+ New -> From
 * your browser", and the Cmd+K "Get the Chrome extension" action.
 * Uses the Chrome Web Store search URL until the store listing is published;
 * `capture.chrome_extension` stays off by default until the live listing URL
 * is wired in (#6011).
 */
export const CHROME_EXTENSION_STORE_URL =
  "https://chromewebstore.google.com/search/Open%20Artifacts" as const;

/** GET/PUT /api/v1/capture/chrome-extension response body. */
export const ChromeExtensionStatusSchema = z.object({
  /** True while the caller's account has an active Chrome extension OAuth grant. */
  connected: z.boolean(),
  /** True once the caller clicked "Don't show again" on the Save from URL offer. */
  offerDismissed: z.boolean(),
});
export type ChromeExtensionStatus = z.infer<typeof ChromeExtensionStatusSchema>;

/** PUT /api/v1/capture/chrome-extension request body. */
export const ChromeExtensionStatusPutInputSchema = z
  .object({
    offerDismissed: z.boolean(),
  })
  .strict();
export type ChromeExtensionStatusPutInput = z.infer<
  typeof ChromeExtensionStatusPutInputSchema
>;
