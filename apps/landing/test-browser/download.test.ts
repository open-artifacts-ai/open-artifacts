import type { Server } from "node:http";
import { REPO_URL } from "@oa/shared";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serveDist } from "./serve";

let server: Server;
let base: string;
let browser: Browser;
beforeAll(async () => {
  ({ server, base } = await serveDist());
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  server?.close();
});

for (const width of [1280, 390])
  for (const colorScheme of ["light", "dark"] as const) {
    it(`renders all choices and highlights only the detected installer at ${width}px in ${colorScheme}`, async () => {
      for (const [platform, architecture, id] of [
        ["macOS", "arm", "mac-arm64"],
        ["macOS", "x86", "mac-x64"],
        ["Windows", "x86", "win-x64"],
        ["Linux", "x86", null],
      ] as const) {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          colorScheme,
        });
        await page.addInitScript(
          ({ platform, architecture }) => {
            Object.defineProperty(navigator, "userAgentData", {
              value: {
                platform,
                getHighEntropyValues: async () => ({
                  architecture,
                  bitness: "64",
                }),
              },
            });
          },
          { platform, architecture },
        );
        await page.goto(`${base}/download/`);
        await page.evaluate(() => document.fonts.ready);
        expect(await page.locator(".dl-card").count()).toBe(3);
        if (id) {
          const selected = page.locator(`[data-installer="${id}"].hi .dl-pill`);
          await selected.waitFor({ state: "visible" });
          expect(await selected.textContent()).toBe("Detected");
        }
        expect(await page.locator(".dl-pill:visible").count()).toBe(id ? 1 : 0);
        const layout = await page.evaluate(() => {
          const cards = Array.from(document.querySelectorAll(".dl-card"));
          return {
            overflow: Math.max(
              ...[document.documentElement, ...cards].map(
                (e) => e.scrollWidth - e.clientWidth,
              ),
            ),
            columns: new Set(cards.map((el) => el.getBoundingClientRect().left))
              .size,
            background: getComputedStyle(
              document.querySelector(".dl-hero") as Element,
            ).backgroundColor,
          };
        });
        expect(layout).toEqual({
          overflow: 0,
          columns: width === 390 ? 1 : 3,
          background:
            colorScheme === "light" ? "rgb(255, 255, 255)" : "rgb(27, 31, 39)",
        });
        await page.close();
      }
    });
  }

it("ships either all stable links or the unavailable state even without scripts", async () => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto(`${base}/download/`);
  const release = page.locator(".dl-release");
  const links = page.locator(".dl-card a");
  const notes = release.locator("a");
  if (await links.count()) {
    expect(await links.count()).toBe(3);
    const version = (await release.textContent())?.match(
      /Version (\d+\.\d+\.\d+) \(Stable\)/,
    )?.[1];
    expect(version).toBeTruthy();
    for (const [index, suffix] of [
      "mac-arm64.dmg",
      "mac-x64.dmg",
      "win-x64-setup.exe",
    ].entries()) {
      expect(await links.nth(index).getAttribute("href")).toBe(
        `${REPO_URL}/releases/download/desktop-stable/Open-Artifacts-${version}-${suffix}`,
      );
      expect(await links.nth(index).getAttribute("title")).toMatch(
        /^SHA-256: [a-f0-9]{64}$/,
      );
    }
    expect(await notes.getAttribute("href")).toBe(
      `${REPO_URL}/releases/tag/desktop-stable`,
    );
  } else {
    expect(await page.locator(".dl-card button:disabled").count()).toBe(3);
    expect(await release.textContent()).toContain(
      "downloads aren’t available yet",
    );
    expect(await page.locator("main").textContent()).not.toMatch(
      /signed|notarized|\(Stable\)/i,
    );
    expect(await notes.getAttribute("href")).toBe(`${REPO_URL}/releases`);
  }
  await page.close();
});
