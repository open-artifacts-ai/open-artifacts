import { type Browser, chromium } from "playwright";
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

for (const colorScheme of ["light", "dark"] as const) {
  it(`loads all public page types under the deployed CSP in ${colorScheme} mode`, async () => {
    const page = await browser.newPage({ colorScheme });
    const errors: string[] = [];
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        document.documentElement.dataset.cspViolation =
          event.effectiveDirective;
      });
    });
    page.on("console", (msg) => {
      if (/content.security.policy/i.test(msg.text())) errors.push(msg.text());
    });
    for (const path of [
      "/",
      "/download/",
      "/docs/setup/",
      "/privacy/",
      "/terms/",
      "/dpa/",
    ]) {
      const response = await page.goto(new URL(path, base).href);
      expect(response?.status()).toBe(200);
      expect(await response?.headerValue("content-security-policy")).toContain(
        "script-src 'self';",
      );
      await page.evaluate(() => document.fonts.ready);
      if (path === "/") await page.locator("#lp.lp-js").waitFor();
      expect(
        await page.locator("html").getAttribute("data-csp-violation"),
        path,
      ).toBeNull();
      expect(errors, path).toEqual([]);
    }
    await page.close();
  });
}
