import { afterEach, describe, expect, it, vi } from "vitest";
import { posthogConfig } from "../src/lib/analytics-config";
import { attribution, createCapture } from "../src/lib/posthog";
import { allowsTracking } from "../src/lib/privacy";

describe("landing analytics", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([undefined, "", " \n "])("disables capture with key %j", (key) => {
    expect(posthogConfig(key, "https://collector.example")).toBeUndefined();
  });

  it("defaults to the US API outside the EU release build and enforces cookieless capture", () => {
    expect(posthogConfig(" phc_test ", " ")).toEqual({
      token: "phc_test",
      api_host: "https://us.i.posthog.com",
      cookieless_mode: "always",
      autocapture: false,
      disable_session_recording: true,
    });
    expect(
      posthogConfig("phc_test", " https://EU.i.posthog.com/ ")?.api_host,
    ).toBe("https://eu.i.posthog.com");
  });

  it.each([
    "http://insecure.example",
    "//insecure.example",
    "https://*.example",
    "https://valid.example; script-src *",
    "https://valid.example\n  X-Injection: bad",
    "https://user:pass@bad.example",
    "https://valid.example?secret=test",
    "https://bad.example:99999",
    "https://bad.example/path",
    "data:bad",
  ])("fails closed on an invalid CSP source %j", (host) => {
    expect(posthogConfig("phc_test", host)).toBeUndefined();
  });

  it("keeps campaign labels and the referring origin only", () => {
    expect(
      attribution(
        "?utm_source=weekly&utm_medium=email&utm_campaign=winter+launch&utm_content=hero-2&utm_term=docs&utm_id=abc&utm_secret=private&gclid=private&email=alice@example.org",
        "https://search.example.org/people/alice?token=private#more",
      ),
    ).toEqual({
      utm_source: "weekly",
      utm_medium: "email",
      utm_campaign: "winter launch",
      utm_content: "hero-2",
      utm_term: "docs",
      utm_id: "abc",
      $referrer: "https://search.example.org",
      $referring_domain: "search.example.org",
    });
  });

  it.each([
    "",
    "broken URL",
    "file:///private",
    "https://127.0.0.1/private",
    "https://intranet/private",
  ])("discards sensitive fields and non-public referrers (%s)", (referrer) => {
    expect(
      attribution(
        "?utm_source=alice%40example.org&utm_term=555-123-4567&utm_campaign=https%3A%2F%2Fexample.org&utm_id=0123456789abcdef0123456789abcdef&utm_medium=alice%2540example.org&utm_content=de305d54-75b4-431b-adb2-eb6b9e546014",
        referrer,
      ),
    ).toEqual({});
  });

  it("sends only explicit events and rechecks both privacy signals before every request", () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("location", { search: "?utm_source=guide&token=secret" });
    vi.stubGlobal("document", { referrer: "https://ref.test/path?q=secret" });
    const browser = {
      doNotTrack: "0",
      globalPrivacyControl: false,
      userAgent: "Test browser",
    };
    vi.stubGlobal("navigator", browser);
    const config = posthogConfig("phc_test");
    if (!config) throw new Error("Missing test configuration");
    const page = new URL("https://open-artifacts.com/pricing/");
    const capture = createCapture(config, page, () => allowsTracking(browser));
    capture("$pageview");
    capture("pricing_billing_toggled", { billing: "annual" });
    browser.globalPrivacyControl = true;
    capture("pricing_plan_cta_clicked", {
      plan: "pro",
      billing: "annual",
      placement: "cards",
    });
    browser.globalPrivacyControl = false;
    browser.doNotTrack = "1";
    capture("$pageleave");
    expect(request).toHaveBeenCalledTimes(2);
    const common = {
      $host: page.host,
      $current_url: page.href,
      $pathname: page.pathname,
      $raw_user_agent: "Test browser",
      $cookieless_mode: true,
      $process_person_profile: false,
    };
    expect(
      request.mock.calls.map(([url, options]) => {
        expect(url).toBe("https://us.i.posthog.com/i/v0/e/");
        expect(options).toMatchObject({
          method: "POST",
          credentials: "omit",
          keepalive: true,
          referrerPolicy: "no-referrer",
          redirect: "error",
        });
        const { api_key, distinct_id, timestamp, ...event } = JSON.parse(
          String(options?.body),
        );
        expect(api_key).toBe("phc_test");
        expect(distinct_id).toBe("$posthog_cookieless");
        expect(new Date(timestamp).toISOString()).toBe(timestamp);
        return event;
      }),
    ).toEqual([
      {
        event: "$pageview",
        properties: {
          ...common,
          utm_source: "guide",
          $referrer: "https://ref.test",
          $referring_domain: "ref.test",
        },
      },
      {
        event: "pricing_billing_toggled",
        properties: { ...common, billing: "annual" },
      },
    ]);
  });
});
