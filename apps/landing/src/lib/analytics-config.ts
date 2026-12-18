// URL.parse is still missing on some browsers that support ES modules.
export function parseUrl(value: string) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

// Shared by the static pages, the capture client and the deployed CSP.
export function posthogConfig(key?: string, host?: string) {
  const token = key?.trim();
  if (!token) return;

  // Only an HTTPS origin can become a connect-src source. In particular,
  // never interpolate wildcards, credentials or extra directives into CSP.
  const origin = host?.trim() || "https://us.i.posthog.com";
  if (!/^https:\/\/[a-z\d.-]+(?::\d+)?\/?$/i.test(origin)) return;
  const url = parseUrl(origin);
  if (!url) return;
  return {
    token,
    api_host: url.origin,
    cookieless_mode: "always",
    autocapture: false,
    disable_session_recording: true,
  } as const;
}

export type AnalyticsConfig = NonNullable<ReturnType<typeof posthogConfig>>;

export const analytics = posthogConfig(
  import.meta.env.PUBLIC_POSTHOG_KEY,
  import.meta.env.PUBLIC_POSTHOG_HOST,
);
