import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const server = createTestHarness({
  workers: [{ configPath: "./wrangler.jsonc" }],
});
let base: URL;
let browser: Browser;
beforeAll(async () => {
  ({ url: base } = await server.listen());
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await server.close();
});

it("keeps the board intact without a published video URL", async () => {
  const page = await browser.newPage();
  await page.goto(new URL("/", base).href);
  expect(
    await page
      .locator("#watch, #movie, .videoUnit, video, .transcript")
      .count(),
    "/",
  ).toBe(0);
  expect(await page.locator("#pause").isVisible()).toBe(true);
  expect(await page.locator("[data-demo]").count()).toBe(0);
  expect(await page.locator("[data-browser]").getAttribute("href")).toMatch(
    /^https:\/\//,
  );
  await page.close();
});

for (const width of [1440, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    it(`renders the scenes under the deployed CSP at ${width}px in ${colorScheme}`, async () => {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme,
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (msg) => {
        if (/content.security.policy/i.test(msg.text()))
          errors.push(msg.text());
      });
      const response = await page.goto(base.href);
      expect(await response?.headerValue("content-security-policy")).toContain(
        "script-src 'self'",
      );
      await page.evaluate(() => document.fonts.ready);
      expect(await page.locator("html").getAttribute("data-theme")).toBe(
        colorScheme,
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      expect(await page.locator("h1").textContent()).toBe(
        "Where humans and agents get their best work done.",
      );
      expect(
        await page.locator('.try, .notes-d, a[href*="/releases"]').count(),
      ).toBe(0);
      expect(await page.locator('a[href="/pricing"]').count()).toBe(3);
      expect(
        await page
          .locator(
            '.hero-top nav a[href="/pricing"], .hero-top nav a[href="/download/"]',
          )
          .evaluateAll((els) =>
            els.map((e) => [e.textContent?.trim(), e.getAttribute("href")]),
          ),
      ).toEqual([
        ["Pricing", "/pricing"],
        ["Download", "/download/"],
      ]);
      expect(
        await page
          .locator("footer nav a")
          .evaluateAll((els) =>
            els.map((e) => [e.textContent?.trim(), e.getAttribute("href")]),
          ),
      ).toEqual([
        [
          "Docs",
          "https://docs.open-artifacts.com/getting-started/what-is-open-artifacts",
        ],
        ["Pricing", "/pricing"],
        ["Download", "/download/"],
        ["GitHub", "https://github.com/open-artifacts-ai/open-artifacts"],
        ["Privacy", "/privacy/"],
        ["Terms", "/terms/"],
        ["DPA", "/dpa/"],
      ]);
      expect(await page.locator(".hero-top .nav-download").isVisible()).toBe(
        true,
      );
      expect(await page.locator(".hero-top [data-signup]").isVisible()).toBe(
        width > 760,
      );
      expect(
        await page.locator('#bar a[href="/download/"]').textContent(),
      ).toBe("Download");
      expect(
        await page
          .locator(
            'a[href="https://docs.open-artifacts.com/getting-started/what-is-open-artifacts"]',
          )
          .count(),
      ).toBe(3);
      await page.locator(".hero-top [data-theme-toggle]").click();
      const other = colorScheme === "light" ? "dark" : "light";
      expect(await page.evaluate(() => localStorage.getItem("oa-theme"))).toBe(
        other,
      );
      await page.reload();
      expect(await page.locator("html").getAttribute("data-theme")).toBe(other);
      await page.locator("#pause").click();
      expect(await page.locator("#pause").getAttribute("aria-label")).toBe(
        "Play the demo",
      );
      await page.locator("#takeOver").click();
      await page
        .locator("#inbox")
        .getByText("60 people", { exact: true })
        .click();
      expect(await page.locator(".choice p").first().textContent()).toContain(
        "60 people",
      );
      expect(await page.locator("#totalDue").textContent()).toBe("$27,600");
      expect(await page.locator("#guestVote").textContent()).toBe("60");
      await page.locator("#propYes").click();
      await page.locator("#prop [role=switch]").click();
      expect(
        await page.locator("#prop [role=switch]").getAttribute("aria-checked"),
      ).toBe("false");
      await page.locator('#busScene [data-s="5"]').click();
      expect(await page.locator("#busCap").textContent()).toContain("Receipt.");
      await page.locator("#signBtn").click();
      await page.locator("#sign.done").waitFor();
      expect(await page.locator("#sigN").textContent()).toBe("2 of 2");
      await page.locator("#signAgain").click();
      expect(await page.locator("#sigN").textContent()).toBe("1 of 2");
      expect(errors).toEqual([]);
      await page.close();
    });

    it(`compares all plans and changes billing at ${width}px in ${colorScheme}`, async () => {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (msg) => {
        if (/content.security.policy/i.test(msg.text()))
          errors.push(msg.text());
      });
      await page.goto(base.href);
      await page.locator("#asks").evaluate((el) => el.scrollIntoView());
      await page.locator("#bar.on").waitFor();
      const stickyPricing = page.locator('#bar a[href="/pricing"]');
      expect(await stickyPricing.textContent()).toBe("Pricing");
      if (width === 1440) {
        await stickyPricing.click();
      } else {
        expect(
          await stickyPricing.evaluate((el) => getComputedStyle(el).display),
        ).toBe("none");
        await page.locator(".hero-top .nav-price").click();
      }
      await page.waitForURL(/\/pricing\/?$/);
      await page.evaluate(() => document.fonts.ready);
      expect(await page.locator("html").getAttribute("data-theme")).toBe(
        colorScheme,
      );
      expect(await page.locator("h1").innerText()).toBe("Simple pricing.");
      expect(await page.locator("body").textContent()).not.toMatch(
        /invite-only|waitlist/i,
      );
      expect(await page.locator(".pp-note p").innerText()).toBe(
        "Solo is free for 30 days, no card needed. Viewers and commenters are always free.",
      );
      expect(await page.locator(".pp-note a").getAttribute("href")).toBe(
        "#compare",
      );
      expect(await page.locator(".pp-2 .pp-trial").innerText()).toBe(
        "View and export 400 days of audit history. 1,000 AI credits/creator/mo, Standard GDPR DPA, $0 overage cap.",
      );
      const prices = page.locator(".pp-rate b");
      const monthly = ["$5/mo", "$10/mo", "$25/mo", "Free"];
      expect(await prices.allTextContents()).toEqual(monthly);
      expect(await page.locator("#self-host a").getAttribute("href")).toBe(
        "https://docs.open-artifacts.com/technical-details/self-hosting-set-up",
      );
      expect(
        await page
          .locator(
            'a[href="https://docs.open-artifacts.com/getting-started/what-is-open-artifacts"]',
          )
          .count(),
      ).toBe(2);
      expect(await page.locator(".pp-2 a").getAttribute("href")).toMatch(
        /\/contact$/,
      );
      await page.locator("#year-offer").click();
      expect(await prices.allTextContents()).toEqual([
        "$50/yr",
        "$100/yr",
        "$250/yr",
        "Free",
      ]);
      expect(await page.locator(".pp-bill").allTextContents()).toEqual([
        "Save $10 a year",
        "Save $20 a year",
        "Save $50 a year",
      ]);
      expect(
        await page.locator("[data-p=y]").getAttribute("aria-pressed"),
      ).toBe("true");
      expect(await page.locator("#pp-live").textContent()).toContain(
        "Team $100/yr per creator",
      );
      expect(await page.locator(".pp-credits-note").innerText()).toContain(
        "$10 for 1,500 credits or $24 for 4,000 credits",
      );
      expect(await page.locator(".pp-credits-note").innerText()).toContain(
        "DeepSeek v4.1 Flash 1214 = 1, GPT-6 Luna = 1, GPT-6.1 Terra = 4, Claude Sonnet 5.5 = 8",
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      await page.locator("[data-p=m]").click();
      expect(await prices.allTextContents()).toEqual(monthly);
      await page.locator("[data-p=y]").click();
      expect(await prices.first().textContent()).toBe("$50/yr");
      expect(await page.locator("select, details, #studio").count()).toBe(0);
      expect(await page.locator(".pp-wide").isVisible()).toBe(width > 390);
      expect(await page.locator(".pp-compact").isVisible()).toBe(width === 390);
      const table = page.locator("#compare table:visible");
      expect(await table.innerText()).toContain("Shared folders");
      expect(await table.innerText()).toContain("400 days");
      const sync = table
        .locator(width === 390 ? "tbody" : "tbody tr")
        .filter({ hasText: "Google group sync" });
      expect(
        await sync
          .locator('td[data-plan="2"], td[data-plan="3"]')
          .allTextContents(),
      ).toEqual(["Soon", "Soon"]);
      if (width === 390) {
        expect(await table.locator("tbody").count()).toBe(10);
        expect(await page.locator(".pp-all li").count()).toBe(8);
        await table
          .locator("tbody")
          .nth(2)
          .evaluate((el) => el.scrollIntoView());
        const headers = table.locator("thead th");
        expect(await headers.allInnerTexts()).toEqual([
          "Solo",
          "Team",
          "Business",
          "Self-host",
        ]);
        expect(
          await headers.evaluateAll((els) =>
            els.map((el) => el.getBoundingClientRect().top),
          ),
        ).toEqual([0, 0, 0, 0]);
      }
      await page.locator("[data-theme-toggle]").click();
      await page.locator(".hero-top > a").click();
      await page.waitForURL(base.href);
      expect(await page.locator("html").getAttribute("data-theme")).toBe(
        colorScheme === "light" ? "dark" : "light",
      );
      expect(errors).toEqual([]);
      await page.close();
    });
  }
}

it("keeps every /pricing/ top nav link inside the sky panel at tablet widths", async () => {
  for (const width of [761, 768, 820]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      colorScheme: "light",
    });
    await page.goto(new URL("/pricing/", base).href);
    await page.evaluate(() => document.fonts.ready);
    const layout = await page.evaluate(() => {
      const sky = document
        .querySelector(".pp-top .sky")
        ?.getBoundingClientRect();
      const links = [
        ...document.querySelectorAll<HTMLAnchorElement>(".pp-top .nav a"),
      ].map((a) => ({
        text: a.textContent?.trim(),
        left: a.getBoundingClientRect().left,
        right: a.getBoundingClientRect().right,
      }));
      return {
        scrollWidth: document.documentElement.scrollWidth,
        skyLeft: sky?.left ?? 0,
        links,
      };
    });
    expect(layout.scrollWidth, `${width}px scrollWidth`).toBe(width);
    expect(layout.links.map((l) => l.text)).toEqual([
      "Docs",
      "Pricing",
      "Download",
      "GitHub",
      "Get started",
    ]);
    for (const link of layout.links) {
      expect(
        link.left,
        `${width}px ${link.text} stays right of .sky`,
      ).toBeGreaterThan(layout.skyLeft);
      expect(
        link.right,
        `${width}px ${link.text} stays inside viewport`,
      ).toBeLessThanOrEqual(width);
    }
    await page.close();
  }
});

it("preserves old deep links, search parameters and back navigation", async () => {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.goto(base.href);
  expect(await page.locator("#pause").isHidden()).toBe(true);
  await page.locator("#hands").waitFor();
  await page.goto(new URL("/?source=old#pricing", base).href).catch((error) => {
    if (!String(error).includes("ERR_ABORTED")) throw error;
  });
  await page.waitForURL(/\/pricing\/?\?source=old$/);
  expect(await page.locator("#pricing").textContent()).toContain(
    "Shared folders",
  );
  await page.goBack();
  await page.waitForURL(base.href);
  await page.evaluate(() => {
    location.hash = "self-host";
  });
  await page.waitForURL(/\/pricing\/?#self-host$/);
  await page.locator("#self-host").waitFor();
  await page.close();
});

async function mockInstallers(page: Page, installers: Record<string, string>) {
  // Exercise the real compiled client with a deterministic release fixture.
  await page.route(
    (url) => ["/", "/pricing", "/pricing/"].includes(url.pathname),
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        /data-installers="[^"]*"/,
        `data-installers='${JSON.stringify(installers)}'`,
      );
      await route.fulfill({ response, body });
    },
  );
}

it("keeps Home and Pricing browser-first without signed installers", async () => {
  const page = await browser.newPage();
  await mockInstallers(page, {});
  for (const path of ["/", "/pricing/"]) {
    await page.goto(new URL(path, base).href);
    expect(await page.locator("[data-download]:visible").count()).toBe(0);
    const closer = page.locator("#get .cta a:visible");
    expect(await closer.allInnerTexts()).toEqual(["Open in your browser"]);
    if (path === "/") {
      expect(await page.locator("[data-demo]").count()).toBe(0);
      const heroCta = page.locator(".hero .cta a:visible");
      expect(await heroCta.allInnerTexts()).toEqual(["Open in your browser"]);
      expect(await heroCta.first().getAttribute("class")).toBe("btn btn-white");
    }
  }
  await page.close();
});

it.each(["Windows NT 10.0; Win64; x64", "Windows NT 10.0"])(
  "keeps the browser path with a quiet Download Desktop fallback on %s when only Mac installers are signed",
  async (userAgent) => {
    const page = await browser.newPage({
      userAgent,
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { platform: "Windows" },
      });
    });
    await mockInstallers(page, {
      "mac-arm64": "/apple.dmg",
      "mac-x64": "/intel.dmg",
    });
    for (const path of ["/", "/pricing/"]) {
      await page.goto(new URL(path, base).href);
      const closer = page.locator("#get .cta a:visible");
      expect(await closer.allInnerTexts()).toEqual([
        "Open in your browser",
        "Download Desktop",
      ]);
      expect(
        await closer.evaluateAll((els) =>
          els.map((e) => [e.className, e.getAttribute("href")]),
        ),
      ).toEqual([
        ["btn btn-white", expect.stringMatching(/^https:\/\//)],
        ["btn btn-glass", "/download/"],
      ]);
      if (path === "/") {
        const heroCta = page.locator(".hero .cta a:visible");
        expect(await heroCta.allInnerTexts()).toEqual([
          "Open in your browser",
          "Download Desktop",
        ]);
        expect(
          await heroCta.evaluateAll((els) =>
            els.map((e) => [
              e.className,
              e.getAttribute("href"),
              e.getAttribute("aria-haspopup"),
            ]),
          ),
        ).toEqual([
          ["btn btn-white", expect.stringMatching(/^https:\/\//), null],
          ["btn btn-glass", "/download/", null],
        ]);
      }
    }
    await page.close();
  },
);

it("reveals keyboard skip links on Home and Pricing", async () => {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  for (const [path, target] of [
    ["/", "#main"],
    ["/pricing/", "#plans"],
  ]) {
    await page.goto(new URL(path, base).href);
    if (path === "/") {
      expect(await page.locator("#bar nav").getAttribute("aria-label")).toBe(
        "Page sections",
      );
      expect(await page.locator('nav[aria-label="Site"]').count()).toBe(1);
    }
    await page.keyboard.press("Tab");
    const skip = page.locator("a.sr:focus-visible");
    expect(await skip.getAttribute("href")).toBe(target);
    expect(await skip.evaluate((el) => getComputedStyle(el).clipPath)).toBe(
      "none",
    );
    expect((await skip.boundingBox())?.height).toBeGreaterThan(20);
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.hash === target);
  }
  await page.close();
});

it("defaults hidden-chip Macs to Apple silicon on Home and keeps the chooser dialog on Pricing", async () => {
  const page = await browser.newPage({
    reducedMotion: "reduce",
    userAgent: "Macintosh; Intel Mac OS X 10_15_7",
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", {
      value: { platform: "macOS" },
    });
  });
  await mockInstallers(page, {
    "mac-arm64": "/apple.dmg",
    "mac-x64": "/intel.dmg",
  });
  await page.goto(base.href);
  expect(await page.locator(".hero [data-main]").getAttribute("href")).toBe(
    "/apple.dmg",
  );
  expect((await page.locator(".hero [data-chip]").innerText()).trim()).toBe(
    "Apple silicon",
  );
  await page.locator(".hero [data-intel]").click();
  expect(await page.locator(".hero [data-main]").getAttribute("href")).toBe(
    "/intel.dmg",
  );
  expect((await page.locator(".hero [data-chip]").innerText()).trim()).toBe(
    "Intel",
  );

  // Pricing bottom section is unchanged (still uses the chooser dialog).
  await page.goto(new URL("/pricing/", base).href);
  const trigger = page.locator('[data-download][aria-haspopup="dialog"]');
  expect(await trigger.count()).toBe(1);
  const dialog = page.getByRole("dialog", { name: "Choose your computer" });
  for (const action of ["Close", "Escape"]) {
    await trigger.click();
    await dialog.waitFor();
    expect(await dialog.innerText()).toContain(
      "On a Mac, check About This Mac for your chip or processor.",
    );
    expect(
      await dialog
        .locator("a")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
    ).toEqual(["/apple.dmg", "/intel.dmg"]);
    if (action === "Escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: "Close" }).click();
    await dialog.waitFor({ state: "hidden" });
    expect(await trigger.evaluate((el) => el === document.activeElement)).toBe(
      true,
    );
    expect(new URL(page.url()).pathname).toBe("/pricing/");
  }
  await page.close();
});

it("shows quiet Download Desktop after browser button on phones and unsupported desktops", async () => {
  for (const [
    label,
    userAgent,
    platform,
    architecture,
    bitness,
    maxTouchPoints,
  ] of [
    ["Linux", "Mozilla/5.0 (X11; Linux x86_64)", "Linux", "x86", "64", 0],
    ["Chrome OS", "Chrome OS", "Chrome OS", "x86", "64", 0],
    ["Windows ARM", "Windows", "Windows", "arm", "64", 0],
    ["Windows 32-bit", "Windows", "Windows", "x86", "32", 0],
    [
      "Android",
      "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
      "Android",
      "arm",
      "64",
      5,
    ],
    [
      "iPhone",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      "iOS",
      "arm",
      "64",
      5,
    ],
    [
      "iPad",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      "macOS",
      "arm",
      "64",
      5,
    ],
  ] as const) {
    const page = await browser.newPage({ userAgent });
    await page.addInitScript(
      ({ platform, architecture, bitness, maxTouchPoints }) => {
        Object.defineProperty(navigator, "maxTouchPoints", {
          value: maxTouchPoints,
        });
        Object.defineProperty(navigator, "userAgentData", {
          value: {
            platform,
            getHighEntropyValues: async () => ({ architecture, bitness }),
          },
        });
      },
      { platform, architecture, bitness, maxTouchPoints },
    );
    await mockInstallers(page, {
      "mac-arm64": "/apple.dmg",
      "mac-x64": "/intel.dmg",
      "win-x64": "/setup.exe",
    });
    for (const path of ["/", "/pricing/"]) {
      await page.goto(new URL(path, base).href);
      const closer = page.locator("#get .cta a:visible");
      expect(await closer.allInnerTexts(), `${label} ${path}`).toEqual([
        "Open in your browser",
        "Download Desktop",
      ]);
      expect(
        await closer.evaluateAll((els) =>
          els.map((e) => [e.className, e.getAttribute("href")]),
        ),
        `${label} ${path}`,
      ).toEqual([
        ["btn btn-white", expect.stringMatching(/^https:\/\//)],
        ["btn btn-glass", "/download/"],
      ]);
      if (path === "/") {
        const heroCta = page.locator(".hero .cta a:visible");
        expect(await heroCta.allInnerTexts(), label).toEqual([
          "Open in your browser",
          "Download Desktop",
        ]);
        expect(
          await heroCta.evaluateAll((els) =>
            els.map((e) => [
              e.className,
              e.getAttribute("href"),
              e.getAttribute("aria-haspopup"),
            ]),
          ),
          label,
        ).toEqual([
          ["btn btn-white", expect.stringMatching(/^https:\/\//), null],
          ["btn btn-glass", "/download/", null],
        ]);
      }
    }
    await page.close();
  }
});

it("offers matching split installers on Home and preserves Pricing closer", async () => {
  for (const [platform, architecture, homeFile, pricingFile, chip] of [
    ["macOS", "arm", "apple.dmg", "apple.dmg", "Apple silicon"],
    ["macOS", "x86", "intel.dmg", "intel.dmg", "Intel"],
    ["Windows", "x86", "setup.exe", "setup.exe", "x64"],
    ["macOS", "", "apple.dmg", "", "Apple silicon"],
  ]) {
    const page = await browser.newPage({
      userAgent:
        platform === "macOS" ? "Macintosh; Intel Mac OS X 10_15_7" : platform,
    });
    await page.addInitScript(
      ({ platform, architecture }) => {
        Object.defineProperty(navigator, "userAgentData", {
          value: {
            platform,
            getHighEntropyValues: async () => ({ architecture, bitness: "64" }),
          },
        });
      },
      { platform, architecture },
    );
    await mockInstallers(page, {
      "mac-arm64": "/apple.dmg",
      "mac-x64": "/intel.dmg",
      "win-x64": "/setup.exe",
    });
    await page.goto(base.href);
    const homeLabel =
      platform === "Windows" ? "Download for Windows" : "Download for Mac";
    const pricingLabel = !architecture ? "Download Desktop" : homeLabel;
    const homeLinks = page.locator("[data-main]");
    expect(
      await homeLinks.evaluateAll((els) =>
        els.map((e) => e.getAttribute("href")),
      ),
    ).toEqual(Array(2).fill(`/${homeFile}`));
    expect(await page.locator(".hero .cta a:visible").allInnerTexts()).toEqual([
      homeLabel,
      "Open in your browser",
    ]);
    expect((await page.locator(".hero [data-chip]").innerText()).trim()).toBe(
      chip,
    );
    expect(await page.locator("#get .cta a:visible").allInnerTexts()).toEqual([
      homeLabel,
      "Open in your browser",
    ]);
    expect(
      await page
        .locator("#get .cta a:visible")
        .evaluateAll((els) => els.map((e) => e.className)),
    ).toEqual(["btn btn-white", "btn btn-glass"]);
    expect(await page.locator("[data-demo]").count()).toBe(0);
    expect(await page.locator("[data-browser]").isVisible()).toBe(true);
    expect(await page.locator("[data-browser]").getAttribute("class")).toBe(
      "btn btn-glass",
    );
    expect(await homeLinks.first().isVisible()).toBe(true);
    if (platform === "Windows") {
      await page.evaluate(() => document.fonts.ready);
      for (const [width, font, padding] of [
        [1280, 13, 13],
        [390, 12, 10],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        const styles = await homeLinks.first().evaluate((el) => {
          const cta = document.querySelector(".hero .cta");
          const navLink = document.querySelector(".hero-top .nav a");
          return {
            font: getComputedStyle(el).fontSize,
            padding: getComputedStyle(el).paddingInline,
            gap: cta ? getComputedStyle(cta).gap : "",
            nav: navLink ? getComputedStyle(navLink).fontWeight : "",
          };
        });
        expect(styles).toEqual({
          font: `${font}px`,
          padding: `${padding}px`,
          gap: "6px",
          nav: "500",
        });
      }
    }
    await page.goto(new URL("/pricing/", base).href);
    const pricingLinks = page.locator("[data-download]");
    expect(await pricingLinks.getAttribute("href")).toBe(
      pricingFile ? `/${pricingFile}` : "/download/",
    );
    expect(await pricingLinks.isVisible()).toBe(true);
    expect(await page.locator("#get .cta a:visible").allInnerTexts()).toEqual([
      pricingLabel,
      "Open in your browser",
    ]);
    expect(
      await page
        .locator("#get .cta a:visible")
        .evaluateAll((els) => els.map((e) => e.className)),
    ).toEqual(["btn btn-white", "btn btn-glass"]);
    await page.close();
  }
});

it("sends the board deck section to slide editing, Kimi Code, connections and Assistant", async () => {
  const page = await browser.newPage();
  await page.goto(base.href);
  const section = page.locator("section.statement");
  expect(await section.locator(".say").textContent()).toBe(
    "Your agent made a board deck. Ask for revenue by region in a comment. Then move the chart and resize it right on the slide.",
  );
  expect(await section.locator(".works").textContent()).toContain(
    "Connect an agent you already use",
  );
  expect(await section.locator(".tray li").count()).toBe(6);
  for (const [name, href] of [
    [
      "How to edit a slide",
      "https://docs.open-artifacts.com/working-with-artifacts/presentations-and-signatures",
    ],
    [
      "Kimi Code",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents#kimi-code",
    ],
    [
      "All connections",
      "https://docs.open-artifacts.com/getting-started/connect-your-agents",
    ],
    [
      "Start with @Assistant",
      "https://docs.open-artifacts.com/working-with-artifacts/desktop-and-assistant#@assistant",
    ],
  ] as const) {
    const link = section.getByRole("link", { name });
    expect(await link.getAttribute("href"), name).toBe(href);
  }
  expect(
    await section
      .locator(".kimi img")
      .evaluate((img: HTMLImageElement) => img.naturalWidth),
  ).toBeGreaterThan(0);
  await page.close();
});

for (const { width, size } of [
  { width: 1280, size: 52 },
  { width: 390, size: 44 },
  { width: 320, size: 44 },
]) {
  it(`fits the six agents and the Kimi Code link at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(base.href);
    const section = page.locator("section.statement");
    const link = section.getByRole("link", { name: "Kimi Code" });
    const box = await link.boundingBox();
    expect([box?.width, box?.height]).toEqual([size, size]);
    const tiles = await section.locator(".tray li").evaluateAll((items) =>
      items.map((item) => {
        const { top, right, left } = item.getBoundingClientRect();
        return { top: Math.round(top), right, left };
      }),
    );
    expect(tiles.every((t) => t.left >= 0 && t.right <= width)).toBe(true);
    if (width >= 390) expect(new Set(tiles.map((t) => t.top)).size).toBe(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    // Tab from the link before it, so the focus is a keyboard focus.
    await section.getByRole("link", { name: "How to edit a slide" }).focus();
    await page.keyboard.press("Tab");
    expect(await link.evaluate((a) => a === document.activeElement)).toBe(true);
    const label = link.locator("span");
    await expect
      .poll(() => label.evaluate((s) => getComputedStyle(s).opacity))
      .toBe("1");
    expect(await link.evaluate((a) => getComputedStyle(a).outlineStyle)).toBe(
      "solid",
    );
    await page.close();
  });
}

async function mockDesktopFirst(
  page: Page,
  opts: { installers: Record<string, string>; preview: string[] },
) {
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.text())
        .replace(
          /data-installers="[^"]*"/,
          `data-installers='${JSON.stringify(opts.installers)}'`,
        )
        .replace(
          /data-preview-installers="[^"]*"/,
          `data-preview-installers='${JSON.stringify(opts.preview)}'`,
        )
        .replace("<body ", '<body data-desktop-first="1" ');
      await route.fulfill({ response, body });
    },
  );
}

it("shows Download for Mac/Windows + Get started in browser + unsigned preview copy when desktop-first is enabled (#5851)", async () => {
  for (const { platform, architecture, ua, button, note, href } of [
    {
      platform: "macOS",
      architecture: "arm",
      ua: "Macintosh; Intel Mac OS X 10_15_7",
      button: "Download for Mac",
      note: "Unsigned preview. Your Mac will ask you to confirm before it opens.",
      href: "/download/?installer=mac-arm64",
    },
    {
      platform: "Windows",
      architecture: "x86",
      ua: "Windows NT 10.0; Win64; x64",
      button: "Download for Windows",
      note: "Unsigned preview. Windows will ask you to confirm before it opens.",
      href: "/download/?installer=win-x64",
    },
  ]) {
    const page = await browser.newPage({ userAgent: ua });
    await page.addInitScript(
      ({ platform, architecture }) => {
        Object.defineProperty(navigator, "userAgentData", {
          value: {
            platform,
            getHighEntropyValues: async () => ({ architecture, bitness: "64" }),
          },
        });
      },
      { platform, architecture },
    );
    await mockDesktopFirst(page, {
      installers: {
        "mac-arm64": "/download/?installer=mac-arm64",
        "mac-x64": "/download/?installer=mac-x64",
        "win-x64": "/download/?installer=win-x64",
      },
      preview: ["mac-arm64", "mac-x64", "win-x64"],
    });
    await page.goto(base.href);

    const download = page.locator(".hero [data-download][data-phone]");
    expect(await download.isVisible()).toBe(true);
    expect((await download.innerText()).trim()).toBe(button);
    expect(await download.getAttribute("href")).toBe(href);

    const browserCta = page.locator(".hero [data-browser]");
    expect(await browserCta.isVisible()).toBe(true);
    expect(await browserCta.getAttribute("class")).toBe("btn btn-glass");
    expect((await browserCta.innerText()).trim()).toBe(
      "Get started in browser",
    );
    expect(await page.locator(".hero [data-demo]").count()).toBe(0);
    expect((await page.locator(".hero .plat").innerText()).trim()).toBe(note);
    await page.close();
  }

  // macOS Safari (no navigator.userAgentData, MacIntel platform) also reads "Download for Mac".
  const safariPage = await browser.newPage({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  });
  await safariPage.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", { value: undefined });
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 0 });
  });
  await mockDesktopFirst(safariPage, {
    installers: {
      "mac-arm64": "/download/?installer=mac-arm64",
      "mac-x64": "/download/?installer=mac-x64",
    },
    preview: ["mac-arm64", "mac-x64"],
  });
  await safariPage.goto(base.href);
  expect(
    (
      await safariPage.locator(".hero [data-download][data-phone]").innerText()
    ).trim(),
  ).toBe("Download for Mac");
  await safariPage.close();
});

it("keeps Linux and iPhone browser-first even when desktop-first is enabled (#5851)", async () => {
  for (const [platform, ua] of [
    ["Linux", "Mozilla/5.0 (X11; Linux x86_64)"],
    ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"],
  ]) {
    const page = await browser.newPage({ userAgent: ua });
    await page.addInitScript((p) => {
      Object.defineProperty(navigator, "userAgentData", {
        value: {
          platform: p,
          getHighEntropyValues: async () => ({
            architecture: "x86",
            bitness: "64",
          }),
        },
      });
    }, platform);
    await mockDesktopFirst(page, {
      installers: {
        "mac-arm64": "/download/?installer=mac-arm64",
        "win-x64": "/download/?installer=win-x64",
      },
      preview: ["mac-arm64", "win-x64"],
    });
    await page.goto(base.href);
    const dl = page.locator(".hero [data-download][data-phone]");
    expect(await dl.getAttribute("href")).toBe("/download/");
    expect((await dl.innerText()).trim()).toBe("Download Desktop");
    expect(await dl.getAttribute("class")).toContain("btn-glass");
    expect(await page.locator(".hero [data-browser]").isVisible()).toBe(true);
    expect(
      await page.locator(".hero [data-browser]").getAttribute("class"),
    ).toBe("btn btn-white");
    expect((await page.locator(".hero .plat").innerText()).trim()).toBe(
      "Open source. Works with any agent.",
    );
    await page.close();
  }
});

it.each(["split", "legacy"] as const)(
  "swaps Hero [data-browser] from btn-white to btn-glass without white-on-white transition flash on delayed %s detection (#6098)",
  async (mode) => {
    const page = await browser.newPage({
      userAgent: "Windows NT 10.0; Win64; x64",
    });
    await page.addInitScript(() => {
      let resolveEntropy:
        | ((value: { architecture: string; bitness: string }) => void)
        | undefined;
      const entropy = new Promise<{ architecture: string; bitness: string }>(
        (resolve) => {
          resolveEntropy = resolve;
        },
      );
      (
        window as unknown as { __resolveEntropy?: () => void }
      ).__resolveEntropy = () => {
        resolveEntropy?.({ architecture: "x86", bitness: "64" });
      };
      Object.defineProperty(navigator, "userAgentData", {
        value: {
          platform: "Windows",
          getHighEntropyValues: () => entropy,
        },
      });
    });
    const installers = {
      "mac-arm64": "/apple.dmg",
      "mac-x64": "/intel.dmg",
      "win-x64": "/setup.exe",
    };
    if (mode === "legacy") {
      await mockDesktopFirst(page, {
        installers,
        preview: ["mac-arm64", "mac-x64", "win-x64"],
      });
    } else {
      await mockInstallers(page, installers);
    }

    await page.goto(base.href);
    await page.evaluate(() => document.fonts.ready);

    // Ensure initial btn-white paint has settled before architecture detection resolves.
    const initial = await page.evaluate(
      () =>
        new Promise<{ cls: string; bg: string; color: string }>((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const el = document.querySelector<HTMLElement>(
                ".hero [data-browser]",
              );
              if (!el) throw new Error("missing [data-browser]");
              const style = getComputedStyle(el);
              resolve({
                cls: el.className,
                bg: style.backgroundColor,
                color: style.color,
              });
            }),
          );
        }),
    );
    expect(initial).toEqual({
      cls: "btn btn-white",
      bg: "rgb(255, 255, 255)",
      color: "rgb(21, 24, 28)",
    });

    // Observe transitionrun and computed colors across the delayed swap.
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>(".hero [data-browser]");
      if (!el) throw new Error("missing [data-browser]");
      const log = {
        swapTransitions: [] as string[],
        hoverTransitions: [] as string[],
        phase: "swap" as "swap" | "hover",
        samples: [] as Array<{ bg: string; color: string }>,
      };
      (window as unknown as { __swapLog?: typeof log }).__swapLog = log;
      el.addEventListener("transitionrun", (event) => {
        if (log.phase === "swap") log.swapTransitions.push(event.propertyName);
        else log.hoverTransitions.push(event.propertyName);
      });
      const observer = new MutationObserver(() => {
        const s = getComputedStyle(el);
        log.samples.push({ bg: s.backgroundColor, color: s.color });
      });
      observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    });

    await page.evaluate(() => {
      (
        window as unknown as { __resolveEntropy?: () => void }
      ).__resolveEntropy?.();
    });

    const browserCta = page.locator(".hero [data-browser]");
    await expect
      .poll(() => browserCta.getAttribute("class"))
      .toBe("btn btn-glass");

    // Sample computed style across two frames after activation.
    const afterSwap = await page.evaluate(
      () =>
        new Promise<{
          swapTransitions: string[];
          samples: Array<{ bg: string; color: string }>;
          frameBg: string;
          frameColor: string;
          transitionProperty: string;
          transitionDuration: string;
        }>((resolve) => {
          const el = document.querySelector<HTMLElement>(
            ".hero [data-browser]",
          );
          if (!el) throw new Error("missing [data-browser]");
          const log = (
            window as unknown as {
              __swapLog: {
                swapTransitions: string[];
                samples: Array<{ bg: string; color: string }>;
              };
            }
          ).__swapLog;
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const s = getComputedStyle(el);
              resolve({
                swapTransitions: [...log.swapTransitions],
                samples: [...log.samples],
                frameBg: s.backgroundColor,
                frameColor: s.color,
                transitionProperty: s.transitionProperty,
                transitionDuration: s.transitionDuration,
              });
            }),
          );
        }),
    );

    expect(afterSwap.swapTransitions).toEqual([]);
    expect(afterSwap.frameBg).toBe("rgba(255, 255, 255, 0.16)");
    expect(afterSwap.frameColor).toBe("rgb(255, 255, 255)");
    for (const sample of afterSwap.samples) {
      expect(sample.bg).toBe("rgba(255, 255, 255, 0.16)");
      expect(sample.color).toBe("rgb(255, 255, 255)");
    }
    expect(afterSwap.transitionProperty).toContain("background-color");
    expect(afterSwap.transitionDuration).toContain("0.15s");

    // Hover transition must still be intact after the initial swap.
    await page.evaluate(() => {
      (window as unknown as { __swapLog: { phase: string } }).__swapLog.phase =
        "hover";
    });
    await browserCta.hover();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __swapLog: { hoverTransitions: string[] };
              }
            ).__swapLog.hoverTransitions,
        ),
      )
      .toContain("background-color");

    await page.close();
  },
);
