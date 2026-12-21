import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page, type Request } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const temp = mkdtempSync(resolve("node_modules/.landing-analytics-"));
const collector = "https://capture.example.test";
const token = "phc_fixture";
const servers: ReturnType<typeof createTestHarness>[] = [];
let enabled: URL;
let disabled: URL;
let original: URL;
let browser: Browser;

async function build(name: string, key: string, host: string) {
  const directory = join(temp, name);
  execFileSync("pnpm", ["exec", "astro", "build", "--outDir", directory], {
    env: {
      ...process.env,
      LANDING_V10: String(name !== "original"),
      HOSTED_SIGNUP_URL: "https://signup.example.test/",
      PUBLIC_POSTHOG_KEY: key,
      PUBLIC_POSTHOG_HOST: host,
      LANDING_VIDEO_MANIFEST: join(temp, "films.json"),
      LANDING_VIDEO_BASE_URL: "/films",
    },
  });
  const server = createTestHarness({
    workers: [
      {
        config: {
          name,
          compatibility_date: "2026-10-01",
          assets: { directory },
        },
      },
    ],
  });
  servers.push(server);
  return (await server.listen()).url;
}

beforeAll(async () => {
  const video = {
    title: "Example",
    themes: ["light"],
    cues: [{ start: 0, end: 60, voice: "Example" }],
  };
  writeFileSync(
    join(temp, "films.json"),
    JSON.stringify({ launch: video, setup: video }),
  );
  enabled = await build("enabled", token, `${collector}/`);
  disabled = await build("disabled", "", collector);
  original = await build("original", token, "");
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await Promise.all(servers.map((server) => server.close()));
  rmSync(temp, { recursive: true, force: true });
});

type Options = {
  site?: URL;
  privacy?: "dnt" | "gpc";
  platform?: string;
  architecture?: string;
};

// Inspect real requests under the Workers CSP. No traffic leaves the harness.
// Catch temporary storage probes too, even a set followed by an immediate delete.
async function visit(
  path: string,
  { site = enabled, privacy, platform = "Linux", architecture }: Options = {},
) {
  const page = await browser.newPage({
    reducedMotion: "reduce",
    userAgent:
      platform === "macOS"
        ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"
        : undefined,
  });
  const errors: string[] = [];
  const external: Request[] = [];
  const scripts: string[] = [];
  const writes: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("request", (req) => {
    if (req.resourceType() === "script") scripts.push(req.url());
  });
  await page.route(
    (url) => url.origin !== site.origin,
    (route) => {
      external.push(route.request());
      return route.fulfill({
        status: 200,
        headers: { "Access-Control-Allow-Origin": "*" },
        json: { status: 1 },
      });
    },
  );
  await page.exposeFunction("recordWrite", (key: string) => writes.push(key));
  await page.addInitScript(
    ({ privacy, platform, architecture }) => {
      Object.defineProperties(navigator, {
        doNotTrack: {
          value: privacy === "dnt" ? "1" : "0",
          configurable: true,
        },
        globalPrivacyControl: { value: privacy === "gpc", configurable: true },
        userAgentData: {
          value: {
            platform,
            getHighEntropyValues: async () => ({ architecture, bitness: "64" }),
          },
        },
      });
      const report = (key: string) =>
        (
          window as Window & { recordWrite?: (key: string) => void }
        ).recordWrite?.(key);
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        report(key);
        set.call(this, key, value);
      };
      const cookie = Object.getOwnPropertyDescriptor(
        Document.prototype,
        "cookie",
      );
      Object.defineProperty(document, "cookie", {
        get() {
          return cookie?.get?.call(this);
        },
        set(value) {
          report("cookie");
          cookie?.set?.call(this, value);
        },
      });
      // Preserve native button and modal behavior, but stay on the page for
      // assertions when a conversion would navigate or open another tab.
      document.addEventListener("click", (e) => {
        if (e.target instanceof Element && e.target.closest("a"))
          e.preventDefault();
      });
    },
    { privacy, platform, architecture },
  );
  if (platform !== "Linux") {
    await page.route(
      (url) => url.pathname === "/" || url.pathname === "/pricing/",
      async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(
          /data-installers="[^"]*"/,
          'data-installers=\'{"mac-arm64":"/apple.dmg","mac-x64":"/intel.dmg","win-x64":"/setup.exe"}\'',
        );
        await route.fulfill({ response, body });
      },
    );
  }
  const response = await page.goto(new URL(path, site).href, {
    referer: "https://ref.test/private?token=secret",
  });
  const csp = await response?.headerValue("content-security-policy");
  const host = site === original ? "https://us.i.posthog.com" : collector;
  expect(csp).toContain("script-src 'self';");
  expect(csp).toContain(
    `connect-src 'self'${site === disabled ? "" : ` ${host}`};`,
  );

  const events = () =>
    external.map((req) => {
      expect(req.url()).toBe(`${host}/i/v0/e/`);
      expect(req.method()).toBe("POST");
      expect(req.headers().referer).toBeUndefined();
      const { api_key, distinct_id, timestamp, event, properties } =
        req.postDataJSON();
      expect(api_key).toBe(token);
      expect(distinct_id).toBe("$posthog_cookieless");
      expect(new Date(timestamp).toISOString()).toBe(timestamp);
      const {
        $host,
        $raw_user_agent,
        $current_url,
        $pathname,
        $cookieless_mode,
        $process_person_profile,
        ...props
      } = properties;
      expect($host).toBe("open-artifacts.com");
      expect($raw_user_agent).toContain("Mozilla");
      expect($current_url).toBe(`https://open-artifacts.com${$pathname}`);
      expect($cookieless_mode).toBe(true);
      expect($process_person_profile).toBe(false);
      return { event, path: $pathname, props };
    });

  if (
    site !== disabled &&
    !privacy &&
    !["/privacy/", "/terms/", "/dpa/", "/download/"].includes(path)
  ) {
    await expect
      .poll(() => events()[0]?.event, { timeout: 5000 })
      .toBe("$pageview");
  }
  const verify = async () => {
    expect(await page.evaluate(() => "recordWrite" in window)).toBe(true);
    expect(await page.context().cookies()).toEqual([]);
    expect(
      await page.evaluate(() => [localStorage.length, sessionStorage.length]),
    ).toEqual([0, 0]);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
  };
  return { page, events, external, scripts, verify };
}

async function copy(page: Page, selector: string) {
  await page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
  await page.keyboard.press("ControlOrMeta+c");
}

// A Chromium keepalive request can outlive Playwright's interception on
// navigation. Exercise pagehide and bfcache restore with the route still live.
async function pageHide(page: Page) {
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    ),
  );
}

it("loads after paint and preserves sanitized attribution across pagehide and restore", async () => {
  const { page, events, verify } = await visit(
    "/?utm_source=abc&utm_medium=feed&utm_term=alice%40test.com&token=secret#private",
  );
  const timing = await page.evaluate(() => ({
    paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
    capture: performance
      .getEntriesByType("resource")
      .find((r) => r.name.includes("/analytics.client."))?.startTime,
  }));
  expect(timing.paint).toBeGreaterThan(0);
  expect(timing.capture).toBeGreaterThanOrEqual(timing.paint);
  const props = {
    $referrer: "https://ref.test",
    $referring_domain: "ref.test",
    utm_source: "abc",
    utm_medium: "feed",
  };
  expect(events()).toEqual([{ event: "$pageview", path: "/", props }]);
  await pageHide(page);
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    ),
  );
  await expect.poll(() => events().length).toBe(3);
  expect(events().slice(1)).toEqual([
    { event: "$pageleave", path: "/", props },
    { event: "$pageview", path: "/", props },
  ]);
  await verify();
});

it("leaves legal and standalone download pages uninstrumented in a configured build", async () => {
  const { page, scripts, external, verify } = await visit("/privacy/");
  for (const route of ["/terms/", "/dpa/", "/download/"]) {
    await page.goto(new URL(route, enabled).href);
  }
  expect(scripts.some((src) => src.includes("PrivacyGate.astro"))).toBe(false);
  expect(external).toEqual([]);
  await verify();
});

it("stops counting immediately if privacy preferences change after load", async () => {
  const { page, events, verify } = await visit("/pricing/");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "globalPrivacyControl", { value: true });
  });
  await page.locator("#year-offer").click();
  await page.locator(".pp-0 a").click();
  await pageHide(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "globalPrivacyControl", { value: false });
  });
  await page.locator("[data-p=m]").click();
  await expect
    .poll(() => events().at(-1)?.event)
    .toBe("pricing_billing_toggled");
  expect(events().map(({ event }) => event)).toEqual([
    "$pageview",
    "pricing_billing_toggled",
  ]);
  expect(events()[1].props).toEqual({ billing: "monthly" });
  await verify();
});

it.each(["unset", "dnt", "gpc"] as const)(
  "sends nothing with %s and keeps interactions usable",
  async (mode) => {
    const site = mode === "unset" ? disabled : enabled;
    const { page, external, scripts, verify } = await visit("/", {
      site,
      privacy: mode === "unset" ? undefined : mode,
      platform: "macOS",
    });
    await page.locator(".hero [data-download]").click();
    await page.locator("#dl-dialog[open]").waitFor();
    await page.keyboard.press("Escape");
    await page.goto(new URL("/pricing/", site).href);
    await page.locator("#year-offer").click();
    expect(await page.locator(".pp-rate b").first().innerText()).toBe("$50/yr");
    await page.goto(new URL("/docs/connectors/codex/", site).href);
    await copy(page, ".prose pre");
    await page.locator(".prose a").first().click();
    await page.goto(new URL("/terms/", site).href);
    expect(external).toEqual([]);
    expect(scripts.filter((src) => /analytics|posthog/i.test(src))).toEqual([]);
    if (mode === "unset")
      expect(scripts.some((src) => src.includes("PrivacyGate.astro"))).toBe(
        false,
      );
    await verify();
  },
);

it("attributes both navs, hero, download, closer and footer links without collecting link text", async () => {
  const { page, events, verify } = await visit("/");
  const actions = [
    [".hero-top .nav-price", "nav", "pricing"],
    ["#bar a[href='/docs/get-started/']", "nav", "docs"],
    [".hero-top [data-signup]", "nav", "get_started"],
    ["[data-browser]", "hero", "get_started"],
    [".facts a[href='/pricing#self-host']", "download", "self_host"],
    [".facts a[href='/download/']", "download", "download_desktop"],
    ["#get [data-signup]", "closer", "get_started"],
    ["footer a[href='/docs/get-started/']", "footer", "docs"],
  ];
  for (const [selector] of actions) {
    await page.locator(selector).evaluate((el: HTMLElement) => el.click());
  }
  await expect
    .poll(() => events().slice(1))
    .toEqual(
      actions.map(([, placement, cta]) => ({
        event: "landing_cta_clicked",
        path: "/",
        props: { placement, cta },
      })),
    );
  await verify();
});

it("associates chooser selections with the control that opened it", async () => {
  const { page, events, verify } = await visit("/", { platform: "macOS" });
  const expected = [];
  for (const [selector, placement, id, os] of [
    [".hero", "hero", "mac-arm64", "macos_arm64"],
    ["#get", "closer", "mac-x64", "macos_x64"],
  ]) {
    await page.locator(`${selector} [data-download] span`).click();
    await page.locator(`#dl-dialog [data-installer="${id}"] small`).click();
    await page.keyboard.press("Escape");
    expected.push(
      {
        event: "landing_cta_clicked",
        path: "/",
        props: { placement, cta: "download_desktop" },
      },
      {
        event: "landing_download_dialog_opened",
        path: "/",
        props: { placement, os: "other" },
      },
      {
        event: "landing_download_selected",
        path: "/",
        props: { placement, os },
      },
    );
  }
  await expect.poll(() => events().slice(1)).toEqual(expected);
  await verify();
});

it.each([
  ["Windows", "x86", "windows"],
  ["macOS", "arm", "macos_arm64"],
  ["macOS", "x86", "macos_x64"],
])(
  "counts a direct %s %s download once",
  async (platform, architecture, os) => {
    const { page, events, verify } = await visit("/pricing/", {
      platform,
      architecture,
    });
    await page.locator("#get [data-download]").click();
    await expect
      .poll(() => events().slice(1))
      .toEqual([
        {
          event: "landing_download_selected",
          path: "/pricing/",
          props: { placement: "closer", os },
        },
      ]);
    await verify();
  },
);

it("measures actual changes to billing and the current period on each pricing CTA", async () => {
  const { page, events, verify } = await visit("/pricing/");
  await page.locator("[data-p=m]").click();
  await page.locator(".pp-0 a").click();
  await page.locator("#year-offer").click();
  await page.locator("[data-p=y]").click();
  for (const selector of [
    ".pp-1 a",
    ".pp-2 a",
    "#self-host a",
    "#get [data-signup]",
  ]) {
    await page.locator(selector).click();
  }
  await page.locator("[data-p=m]").click();
  await expect
    .poll(() => events().slice(1))
    .toEqual([
      {
        event: "pricing_plan_cta_clicked",
        path: "/pricing/",
        props: { plan: "pro", billing: "monthly", placement: "cards" },
      },
      {
        event: "pricing_billing_toggled",
        path: "/pricing/",
        props: { billing: "annual" },
      },
      ...["team", "business", "self_host", "free"].map((plan) => ({
        event: "pricing_plan_cta_clicked",
        path: "/pricing/",
        props: {
          plan,
          billing: "annual",
          placement: plan === "free" ? "footer" : "cards",
        },
      })),
      {
        event: "pricing_billing_toggled",
        path: "/pricing/",
        props: { billing: "monthly" },
      },
    ]);
  await verify();
});

it("uses the default host on the existing home, including sign-in and comparison CTAs", async () => {
  const { page, events, verify } = await visit("/", { site: original });
  await page.locator(".login").click();
  await page.locator(".cmp a").first().click();
  await expect
    .poll(() => events().slice(1))
    .toEqual([
      {
        event: "landing_cta_clicked",
        path: "/",
        props: { placement: "nav", cta: "sign_in" },
      },
      {
        event: "pricing_plan_cta_clicked",
        path: "/",
        props: { billing: "annual", plan: "pro", placement: "comparison" },
      },
    ]);
  await verify();
});

it.each([
  ["get-started", "blockquote"],
  ["desktop", ""],
  ["connectors/codex", "pre code"],
  ["connectors/chatgpt", "code"],
  ["setup", "pre code"],
])(
  "only records links and snippet copies in the designated %s guide",
  async (slug, snippet) => {
    const path = `/docs/${slug}/`;
    const { page, events, verify } = await visit(path);
    const props = { page_path: path };
    await page.locator(".md-link a").click();
    await copy(page, ".prose h1");
    if (snippet) await copy(page, `.prose ${snippet}`);
    await page.locator(".prose a").first().click();
    await pageHide(page);
    await expect.poll(() => events().at(-1)?.event).toBe("$pageleave");
    const expected =
      slug === "setup"
        ? []
        : [
            ...(snippet ? [{ event: "docs_snippet_copied", path, props }] : []),
            { event: "docs_cta_clicked", path, props },
          ];
    expect(events().slice(1, -1)).toEqual(expected);
    await verify();
  },
);

it.each([
  ["/", "launch", "#watch"],
  ["/docs/get-started/", "setup", ".film .start"],
])(
  "counts actual starts, completions and replays on %s",
  async (path, id, selector) => {
    const { page, events, verify } = await visit(path);
    await page.route("**/films/**", (route) => {
      const url = route.request().url();
      if (url.endsWith(".vtt"))
        return route.fulfill({
          contentType: "text/vtt",
          body: "WEBVTT\n\n00:00:00.000 --> 00:01:00.000\nExample\n",
        });
      return route.fulfill({
        path: url.endsWith(".png")
          ? "public/og.png"
          : "test-browser/fixtures/blank.mp4",
        headers: { "Accept-Ranges": "bytes" },
      });
    });
    await page.locator(selector).click();
    await page.waitForFunction(
      () => (document.querySelector("video")?.currentTime ?? 0) > 0,
    );
    await page.locator("video").evaluate(async (v: HTMLVideoElement) => {
      v.pause();
      await v.play();
      v.currentTime = v.duration - 0.1;
    });
    await page.locator(".end button").click();
    const props = { video_id: id, page_path: path };
    await expect
      .poll(() => events().slice(1))
      .toEqual([
        { event: "landing_video_played", path, props },
        { event: "landing_video_completed", path, props },
        { event: "landing_video_played", path, props },
      ]);
    await verify();
  },
);
