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

for (const width of [1280, 560, 390])
  for (const colorScheme of ["light", "dark"] as const) {
    it(`renders the available choices and highlights only the detected installer at ${width}px in ${colorScheme}`, async () => {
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
        const count = await page.locator(".dl-card").count();
        expect([2, 3]).toContain(count);
        const detected =
          id && (await page.locator(`[data-installer="${id}"]`).count());
        if (detected) {
          const selected = page.locator(`[data-installer="${id}"].hi .dl-pill`);
          await selected.waitFor({ state: "visible" });
          expect(await selected.textContent()).toBe("Detected");
        }
        expect(await page.locator(".dl-pill:visible").count()).toBe(
          detected ? 1 : 0,
        );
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
          columns: width === 390 ? 1 : width === 560 ? 2 : count,
          background:
            colorScheme === "light" ? "rgb(255, 255, 255)" : "rgb(27, 31, 39)",
        });
        if (platform === "Linux") {
          const footer = page.locator(".dl-release");
          const signup = footer.getByRole("link", {
            name: "Open in your browser",
          });
          const notes = footer.locator('a[href*="/releases"]');
          const linkBox = await signup.boundingBox();
          const notesBox = await notes.boundingBox();
          if (!linkBox || !notesBox)
            throw new Error("Missing download footer link");
          expect(await footer.locator(".dl-browser > span").isVisible()).toBe(
            width === 1280,
          );
          if (width === 1280) {
            expect(linkBox.y).toBe(notesBox.y);
          } else {
            expect(linkBox.y).toBeGreaterThanOrEqual(
              notesBox.y + notesBox.height,
            );
            expect(
              Math.abs(linkBox.x + linkBox.width / 2 - width / 2),
            ).toBeLessThan(1);
          }
        }
        await page.close();
      }
    });
  }

it("offers only eligible stable links even without scripts", async () => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto(`${base}/download/`);
  const release = page.locator(".dl-release");
  const links = page.locator(".dl-card a");
  const notes = release.locator('a[href*="/releases"]');
  const browserLink = release.getByRole("link", {
    name: "Open in your browser",
  });
  expect(await browserLink.getAttribute("href")).toBe(
    process.env.HOSTED_SIGNUP_URL?.trim() ||
      "https://signup.open-artifacts.app/",
  );
  if (await links.count()) {
    const windows = page.locator('[data-installer="win-x64"] a');
    const digest = (await windows.count())
      ? await windows.getAttribute("title")
      : null;
    if (digest) {
      expect(digest).toBe(
        `SHA-256: ${process.env.SIGNED_WINDOWS_INSTALLER_SHA256}`,
      );
      expect(await release.textContent()).toContain("Windows signed");
    } else {
      expect(await page.locator("main").textContent()).not.toMatch(
        /Windows|\.exe/i,
      );
    }
    expect(await release.textContent()).toContain("macOS signed & notarized");
    expect(await links.count()).toBe(digest ? 3 : 2);
    const version = (await release.textContent())?.match(
      /Version (\d+\.\d+\.\d+) \(Stable\)/,
    )?.[1];
    expect(version).toBeTruthy();
    for (const [index, suffix] of [
      "mac-arm64.dmg",
      "mac-x64.dmg",
      ...(digest ? ["win-x64-setup.exe"] : []),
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
      /signed|notarized|\(Stable\)|\.exe/i,
    );
    expect(await notes.getAttribute("href")).toBe(`${REPO_URL}/releases`);
  }
  await page.close();
});
