import { type AnalyticsConfig, parseUrl } from "./analytics-config";

type Placement = "nav" | "hero" | "download" | "closer" | "footer";
type Billing = "monthly" | "annual";
type SiteEvent =
  | ["$pageview" | "$pageleave"]
  | [
      "landing_cta_clicked",
      {
        placement: Placement;
        cta:
          | "get_started"
          | "download_desktop"
          | "pricing"
          | "docs"
          | "self_host"
          | "sign_in";
      },
    ]
  | [
      "landing_download_dialog_opened" | "landing_download_selected",
      {
        os: "macos_arm64" | "macos_x64" | "windows" | "other";
        placement: Placement;
      },
    ]
  | [
      "landing_video_played" | "landing_video_completed",
      { video_id: string; page_path: string },
    ]
  | ["pricing_billing_toggled", { billing: Billing }]
  | [
      "pricing_plan_cta_clicked",
      {
        plan: "free" | "pro" | "team" | "business" | "self_host";
        billing: Billing;
        placement: "cards" | "comparison" | "footer";
      },
    ]
  | ["docs_cta_clicked" | "docs_snippet_copied", { page_path: string }];

export type Capture = (...event: SiteEvent) => void;

// Never forward the address bar, arbitrary query keys, click IDs, a fragment,
// or a referring page's path or query. Campaign labels only, not free text.
export function attribution(search: string, referrer: string) {
  const params = new URLSearchParams(search);
  const fields: Record<string, string> = {};
  for (const key of [
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_id",
  ]) {
    const value = params.get(key);
    if (
      value &&
      /^[\p{L}\d][\p{L}\d _.+-]{0,63}$/u.test(value) &&
      !/(?:\d[ .-]?){7}|[a-z\d]{32}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i.test(
        value,
      )
    )
      fields[key] = value;
  }
  const from = parseUrl(referrer);
  if (
    from &&
    /^https?:$/.test(from.protocol) &&
    /\.[a-z]+$/i.test(from.hostname)
  ) {
    fields.$referrer = from.origin;
    fields.$referring_domain = from.hostname;
  }
  return fields;
}

// Use PostHog's Capture API directly. Even the slim JS bundle probes
// localStorage on import, before init can set cookieless_mode: "always".
// https://posthog.com/docs/api/capture
export function createCapture(
  analytics: AnalyticsConfig,
  page: URL,
  allowed: () => boolean,
): Capture {
  const source = attribution(location.search, document.referrer);
  const endpoint = `${analytics.api_host}/i/v0/e/`;
  return (...[event, properties]) => {
    if (
      !allowed() ||
      analytics.cookieless_mode !== "always" ||
      analytics.autocapture ||
      !analytics.disable_session_recording
    )
      return;
    // A string body is a CORS-simple POST. Keep it alive across navigation
    // without sendBeacon's implicit credentials or a preflight at pagehide.
    void fetch(endpoint, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      keepalive: true,
      body: JSON.stringify({
        api_key: analytics.token,
        event,
        distinct_id: "$posthog_cookieless",
        timestamp: new Date().toISOString(),
        properties: {
          $cookieless_mode: true,
          $process_person_profile: false,
          // Required inputs to PostHog's daily cookieless hash. The service
          // strips the user agent and transport IP during ingestion.
          $host: page.host,
          $raw_user_agent: navigator.userAgent,
          $current_url: page.href,
          $pathname: page.pathname,
          ...(properties ?? source),
        },
      }),
    }).catch(() => {});
  };
}
