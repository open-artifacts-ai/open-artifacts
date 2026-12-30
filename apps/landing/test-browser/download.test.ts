import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DESKTOP_DOWNLOADS_PREFIX, REPO_URL } from "@oa/shared";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  downloadLinksInDist,
  scan,
} from "../../../scripts/ops/check-landing-dist";
import { serveDist } from "./serve";

// Builds the site against deterministic immutable v*-desktop releases (the
// fixture answers the build's release lookup) and drives the real compiled page.
const temp = mkdtempSync(resolve("node_modules/.landing-download-"));
const preload = pathToFileURL(
  resolve(import.meta.dirname, "fixtures/desktop-release.mjs"),
).href;
const pin = "f".repeat(64);
const variants = {
  unsigned: "mac=unsigned,win=unsigned",
  signed: "mac=signed,win=signed",
  mixed: "mac=unsigned,win=signed",
  winPreview: "mac=signed,win=unsigned",
  macOnly: "mac=unsigned,win=absent",
  none: "mac=absent,win=absent",
} as const;
type Variant = keyof typeof variants;

const sites = {} as Record<Variant, { server: Server; base: string }>;
let browser: Browser;

beforeAll(async () => {
  for (const [name, release] of Object.entries(variants)) {
    const outDir = join(temp, name);
    execFileSync("pnpm", ["exec", "astro", "build", "--outDir", outDir], {
      env: {
        ...process.env,
        LANDING_V10: "true",
        LANDING_TEST_RELEASE: release,
        SIGNED_WINDOWS_INSTALLER_SHA256: pin,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${preload}`,
      },
    });
    sites[name as Variant] = await serveDist(outDir);
  }
  browser = await chromium.launch();
}, 240_000);

afterAll(async () => {
  await browser?.close();
  for (const { server } of Object.values(sites)) server?.close();
  rmSync(temp, { recursive: true, force: true });
});

const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const computers = {
  "mac-arm64": ["macOS", "arm", MAC],
  "mac-x64": ["macOS", "x86", MAC],
  "mac-unknown": ["macOS", "", MAC],
  "win-x64": ["Windows", "x86", WIN],
  linux: ["Linux", "x86", "Mozilla/5.0 (X11; Linux x86_64)"],
} as const;
type Computer = keyof typeof computers;

async function open(
  variant: Variant,
  computer: Computer,
  options: {
    width?: number;
    scheme?: "light" | "dark";
    query?: string;
    javaScriptEnabled?: boolean;
    lateChip?: boolean;
  } = {},
) {
  const [platform, architecture, userAgent] = computers[computer];
  const page = await browser.newPage({
    viewport: { width: options.width ?? 1280, height: 900 },
    colorScheme: options.scheme ?? "light",
    userAgent,
    javaScriptEnabled: options.javaScriptEnabled ?? true,
  });
  await page.addInitScript(
    ({ platform, architecture, lateChip }) => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      (window as unknown as { releaseChip: () => void }).releaseChip = release;
      Object.defineProperty(navigator, "userAgentData", {
        value: {
          platform,
          getHighEntropyValues: async () => {
            if (lateChip) await gate;
            return { architecture, bitness: "64" };
          },
        },
      });
    },
    { platform, architecture, lateChip: options.lateChip ?? false },
  );
  await page.goto(`${sites[variant].base}/download/${options.query ?? ""}`);
  if (options.javaScriptEnabled !== false)
    await page.evaluate(() => document.fonts.ready);
  return page;
}

// The status line is a wrapping flex row, so its parts read as separate lines.
const text = async (page: Page, selector: string) =>
  (await page.locator(selector).innerText()).replace(/\s+/g, " ").trim();
const state = async (page: Page) => ({
  picker: await text(page, "#platform"),
  download: (await page.locator("#download").isVisible())
    ? await page.locator("#download").getAttribute("href")
    : null,
  status: await text(page, "#status"),
  heading: await text(page, "#heading"),
});
const file = (suffix: string) =>
  `${DESKTOP_DOWNLOADS_PREFIX}v1.2.3-desktop/Open-Artifacts-1.2.3-${suffix}`;

describe("unsigned preview", () => {
  it.each([
    ["mac-arm64", "macOS · Apple silicon", "mac-arm64.dmg"],
    ["mac-x64", "macOS · Intel", "mac-x64.dmg"],
    ["win-x64", "Windows · x64", "win-x64-setup.exe"],
  ] as const)(
    "offers the detected %s installer labelled as an unsigned preview",
    async (computer, label, suffix) => {
      const page = await open("unsigned", computer);
      expect(await state(page)).toEqual({
        picker: label,
        download: file(suffix),
        status: "Version 1.2.3 · Unsigned preview ↘",
        heading: "First open",
      });
      const body = (await page.locator("body").innerText()).replace(
        /\s+/g,
        " ",
      );
      expect(body).toContain("Unsigned preview");
      expect(body).toContain("Install the first signed release manually");
      expect(body).not.toMatch(/notarized|Signed/);
      expect(body).toContain(
        computer === "win-x64"
          ? "More info → Run anyway"
          : "System Settings → Privacy & Security → Open Anyway",
      );
      // The digest stays on the offered link and the notes are one click away.
      expect(await page.locator("#download").getAttribute("title")).toMatch(
        /^SHA-256: [a-f0-9]{64}$/,
      );
      expect(await page.locator("#hash").getAttribute("href")).toBe(
        `${REPO_URL}/releases/tag/v1.2.3-desktop`,
      );
      expect(await page.locator("#status a").getAttribute("href")).toBe(
        "#info",
      );
      await page.close();
    },
  );

  it("asks for the Mac chip instead of guessing, and the answer sticks", async () => {
    const page = await open("unsigned", "mac-unknown");
    expect(await state(page)).toEqual({
      picker: "Choose your Mac chip",
      download: null,
      status: "Apple menu → About This Mac",
      heading: "System requirements",
    });
    expect(await page.locator("#platform.unknown").count()).toBe(1);
    await page.locator("#platform").click();
    expect(await page.locator("#platform").getAttribute("aria-expanded")).toBe(
      "true",
    );
    await page.getByRole("menuitemradio", { name: "macOS · Intel" }).click();
    expect(await state(page)).toEqual({
      picker: "macOS · Intel",
      download: file("mac-x64.dmg"),
      status: "Version 1.2.3 · Unsigned preview ↘",
      heading: "First open",
    });
    expect(await page.locator("#platform").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(
      await page
        .locator("#platform")
        .evaluate((e) => e === document.activeElement),
    ).toBe(true);
    await page.close();
  });

  it("keeps a manual choice when the browser reports the chip late", async () => {
    const page = await open("unsigned", "mac-arm64", { lateChip: true });
    await page.locator("#platform").click();
    await page.getByRole("menuitemradio", { name: "Windows · x64" }).click();
    await page.evaluate(() =>
      (window as unknown as { releaseChip: () => void }).releaseChip(),
    );
    await page.waitForFunction(() =>
      document.querySelector("#platform")?.textContent?.includes("Windows"),
    );
    // The late arm64 signal must not replace the visitor's choice.
    expect((await state(page)).download).toBe(file("win-x64-setup.exe"));
    await page.close();
  });

  it("selects the installer a page link asks for, but only if the release has it", async () => {
    let page = await open("unsigned", "linux", {
      query: "?installer=mac-x64",
    });
    expect((await state(page)).download).toBe(file("mac-x64.dmg"));
    await page.close();
    // A homepage link wins over detection, validated against the release.
    page = await open("unsigned", "win-x64", { query: "?installer=mac-arm64" });
    expect((await state(page)).download).toBe(file("mac-arm64.dmg"));
    await page.close();
    for (const query of [
      "?installer=linux-x64",
      "?installer=",
      "?installer=__proto__",
    ]) {
      page = await open("macOnly", "linux", { query });
      expect((await state(page)).download).toBeNull();
      await page.close();
    }
    page = await open("macOnly", "mac-arm64", { query: "?installer=win-x64" });
    expect((await state(page)).download).toBe(file("mac-arm64.dmg"));
    await page.close();
  });

  it("supports the keyboard and never downloads on load", async () => {
    const page = await open("unsigned", "mac-arm64");
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.reload();
    expect(
      requests.filter((url) => url.startsWith(DESKTOP_DOWNLOADS_PREFIX)),
    ).toEqual([]);
    await page.locator("#platform").focus();
    await page.keyboard.press("ArrowDown");
    expect(await text(page, "#choices [aria-checked=true]")).toBe(
      "macOS · Apple silicon",
    );
    expect(
      await page
        .locator("#choices [aria-checked=true]")
        .evaluate((e) => e === document.activeElement),
    ).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(
      await page.evaluate(
        () => (document.activeElement as HTMLElement).dataset.k,
      ),
    ).toBe("mac-x64");
    await page.keyboard.press("End");
    expect(
      await page.evaluate(
        () => (document.activeElement as HTMLElement).dataset.k,
      ),
    ).toBe("win-x64");
    await page.keyboard.press("Escape");
    expect(await page.locator("#choices").isHidden()).toBe(true);
    expect(
      await page
        .locator("#platform")
        .evaluate((e) => e === document.activeElement),
    ).toBe(true);
    await page.close();
  });

  it("falls back to every installer and the first-open steps without scripts", async () => {
    const page = await open("unsigned", "mac-arm64", {
      javaScriptEnabled: false,
    });
    const links = page.locator("#plain a");
    expect(
      await links.evaluateAll((els) => els.map((e) => e.getAttribute("href"))),
    ).toEqual([
      file("mac-arm64.dmg"),
      file("mac-x64.dmg"),
      file("win-x64-setup.exe"),
    ]);
    const plain = await text(page, "#plain");
    expect(plain).toContain("Unsigned preview");
    expect(plain).toContain("Open Anyway");
    expect(plain).toContain("Run anyway");
    expect(await page.locator("#download").isHidden()).toBe(true);
    await page.close();
  });
});

describe("deploy check", () => {
  it.each(["unsigned", "signed", "mixed", "macOnly", "none"] as const)(
    "sees exactly the live installers of the %s build",
    (variant) => {
      const links = downloadLinksInDist(join(temp, variant));
      const names = {
        macOnly: ["mac-arm64.dmg", "mac-x64.dmg"],
        none: [],
      } as const;
      const expected =
        variant === "macOnly" || variant === "none"
          ? names[variant]
          : ["mac-arm64.dmg", "mac-x64.dmg", "win-x64-setup.exe"];
      expect(links).toEqual(expected.map(file));
      expect(
        scan(join(temp, variant)).filter((hit) =>
          hit.file.endsWith("download/index.html"),
        ),
      ).toEqual([]);
    },
  );
});

describe("signed builds need no landing change", () => {
  it.each([
    ["mac-arm64", "Version 1.2.3 · Signed & notarized"],
    ["mac-x64", "Version 1.2.3 · Signed & notarized"],
    ["win-x64", "Version 1.2.3 · Signed"],
  ] as const)("shows the signed state for %s", async (computer, status) => {
    const page = await open("signed", computer);
    const view = await state(page);
    expect(view.status).toBe(status);
    expect(view.heading).toBe("System requirements");
    expect(view.download).toContain(
      `${DESKTOP_DOWNLOADS_PREFIX}v1.2.3-desktop/`,
    );
    const body = await page.locator("body").innerText();
    expect(body).toContain("Ready to install");
    expect(body).not.toMatch(/Unsigned|First open/);
    await page.close();
  });

  it("labels each platform on its own in a mixed release", async () => {
    let page = await open("mixed", "mac-arm64");
    expect((await state(page)).status).toBe(
      "Version 1.2.3 · Unsigned preview ↘",
    );
    await page.close();
    page = await open("mixed", "win-x64");
    expect((await state(page)).status).toBe("Version 1.2.3 · Signed");
    // Switching computers switches the label.
    await page.locator("#platform").click();
    await page.getByRole("menuitemradio", { name: "macOS · Intel" }).click();
    expect((await state(page)).status).toBe(
      "Version 1.2.3 · Unsigned preview ↘",
    );
    await page.close();
    page = await open("winPreview", "win-x64");
    expect((await state(page)).status).toBe(
      "Version 1.2.3 · Unsigned preview ↘",
    );
    await page.close();
    page = await open("winPreview", "mac-x64");
    expect((await state(page)).status).toBe(
      "Version 1.2.3 · Signed & notarized",
    );
    await page.close();
  });
});

describe("unavailable computers and releases", () => {
  it("keeps a Windows visitor on the browser path when the release has no Windows installer", async () => {
    const page = await open("macOnly", "win-x64");
    expect(await state(page)).toEqual({
      picker: "Choose your computer",
      download: null,
      status: "Windows is unavailable in this release.",
      heading: "System requirements",
    });
    expect(await text(page, "#requirements")).toBe("macOS 13 or later");
    await page.locator("#platform").click();
    expect(await page.locator("#choices button").count()).toBe(2);
    await page.close();
  });

  it("points to the browser when nothing is published", async () => {
    const page = await open("none", "mac-arm64");
    expect(await page.locator("#platform").isHidden()).toBe(true);
    expect(await state(page)).toMatchObject({
      download: null,
      status: "Desktop downloads are not available yet.",
    });
    expect(await text(page, "#guide")).toContain(
      "Your workspace is available on the web.",
    );
    expect(
      await page
        .getByRole("link", { name: "Open in browser" })
        .getAttribute("href"),
    ).toBe(
      process.env.HOSTED_SIGNUP_URL?.trim() ||
        "https://signup.open-artifacts.app/",
    );
    await page.close();
  });

  it("lets other computers choose an installer", async () => {
    const page = await open("unsigned", "linux");
    expect(await state(page)).toMatchObject({
      picker: "Choose your computer",
      download: null,
      status: "Choose an installer for another computer.",
    });
    await page.close();
  });
});

for (const width of [1280, 390])
  for (const scheme of ["light", "dark"] as const)
    describe(`layout at ${width}px in ${scheme}`, () => {
      it.each(["unsigned", "signed", "mixed", "none"] as const)(
        "%s fits the screen without overflow or em dashes",
        async (variant) => {
          const page = await open(variant, "mac-arm64", { width, scheme });
          const layout = await page.evaluate(() => ({
            overflow:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
            info: getComputedStyle(document.querySelector("#info") as Element)
              .backgroundColor,
            text: document.body.innerText,
          }));
          expect(layout.overflow).toBe(0);
          expect(layout.info).toBe(
            scheme === "light" ? "rgb(238, 240, 243)" : "rgb(24, 27, 31)",
          );
          expect(layout.text).not.toContain("—");
          expect(layout.text).not.toMatch(/cloudflare|wrangler/i);
          // The open menu stays inside the viewport.
          if (variant !== "none") {
            await page.locator("#platform").click();
            const box = await page.locator("#choices").boundingBox();
            expect(box?.x).toBeGreaterThanOrEqual(0);
            expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
              width,
            );
            expect(box?.y).toBeGreaterThanOrEqual(0);
          }
          await page.close();
        },
      );
    });

describe("homepage entry", () => {
  it.each([
    [
      "mac-arm64",
      "Download for Mac",
      "Apple silicon",
      "mac-arm64.dmg",
      "Unsigned preview. If your Mac blocks it, open System Settings → Privacy & Security → Open Anyway.",
      "Unsigned preview · Apple silicon · Other computers",
    ],
    [
      "mac-x64",
      "Download for Mac",
      "Intel",
      "mac-x64.dmg",
      "Unsigned preview. If your Mac blocks it, open System Settings → Privacy & Security → Open Anyway.",
      "Unsigned preview · Intel · Other computers",
    ],
    [
      "win-x64",
      "Download for Windows",
      "x64",
      "win-x64-setup.exe",
      "Unsigned preview. If Windows blocks it, choose More info → Run anyway.",
      "Unsigned preview · Windows x64 · Other computers",
    ],
  ] as const)(
    "downloads %s directly in one click with inline chip dropdown and honest unsigned note",
    async (computer, button, chip, suffix, heroNote, closerNote) => {
      const page = await open("unsigned", computer);
      await page.goto(`${sites.unsigned.base}/`);
      const main = page.locator(".hero [data-main]");
      const pick = page.locator(".hero [data-pick]");
      const close = page.locator("#get [data-close]");

      expect(await main.isVisible()).toBe(true);
      expect((await main.innerText()).trim()).toBe(button);
      expect(await main.getAttribute("href")).toBe(file(suffix));
      expect((await pick.innerText()).trim()).toBe(chip);
      expect(await pick.getAttribute("aria-expanded")).toBe("false");
      expect(await close.getAttribute("href")).toBe(file(suffix));
      expect((await close.innerText()).trim()).toBe(button);
      expect(await text(page, ".hero [data-note]")).toBe(heroNote);
      expect(
        await page
          .locator(".hero [data-note] [data-help]")
          .getAttribute("href"),
      ).toBe(`/download/?installer=${computer}#info`);
      expect(await text(page, "#get [data-note]")).toBe(closerNote);
      expect(
        await page.locator("#get [data-note] [data-all]").getAttribute("href"),
      ).toBe("/download/");
      const heroBrowser = page.locator(".hero [data-browser]");
      expect(await heroBrowser.isVisible()).toBe(true);
      expect(await heroBrowser.getAttribute("class")).toBe("btn btn-glass");
      expect(await heroBrowser.getAttribute("href")).toBe(
        "https://signup.open-artifacts.app/",
      );
      expect(await page.locator(".hero [data-demo]").count()).toBe(0);
      expect(await page.locator(".hero [data-phone]").isHidden()).toBe(true);
      await page.close();
    },
  );

  it("defaults hidden-chip Macs to Apple silicon with an Intel switcher and no dialog", async () => {
    const page = await open("unsigned", "mac-unknown");
    await page.goto(`${sites.unsigned.base}/`);
    expect(await page.locator(".hero [data-main]").getAttribute("href")).toBe(
      file("mac-arm64.dmg"),
    );
    expect((await page.locator(".hero [data-chip]").innerText()).trim()).toBe(
      "Apple silicon",
    );
    const intelBtn = page.locator(".hero [data-note] [data-intel]");
    expect(await intelBtn.isVisible()).toBe(true);
    expect((await intelBtn.innerText()).trim()).toBe(
      "Intel Mac? Get that version",
    );
    expect(await page.locator("#dl-dialog[open]").count()).toBe(0);

    // Switching to Intel updates both hero and closer without starting a download.
    const requests: string[] = [];
    page.on("request", (req) => requests.push(req.url()));
    await intelBtn.click();
    expect(
      requests.filter((u) => u.startsWith(DESKTOP_DOWNLOADS_PREFIX)),
    ).toEqual([]);
    expect(await page.locator(".hero [data-main]").getAttribute("href")).toBe(
      file("mac-x64.dmg"),
    );
    expect((await page.locator(".hero [data-chip]").innerText()).trim()).toBe(
      "Intel",
    );
    expect(await page.locator("#get [data-close]").getAttribute("href")).toBe(
      file("mac-x64.dmg"),
    );
    expect(await text(page, "#get [data-note]")).toBe(
      "Unsigned preview · Intel · Other computers",
    );
    expect(await intelBtn.count()).toBe(0);
    await page.close();
  });

  it("switches installers via dropdown and keyboard without starting a download, and tracks per-installer signing", async () => {
    const page = await open("mixed", "mac-arm64");
    await page.goto(`${sites.mixed.base}/`);
    const requests: string[] = [];
    page.on("request", (req) => requests.push(req.url()));

    // Mixed release: Mac is unsigned, Windows is signed.
    expect(await text(page, ".hero [data-note]")).toContain("Unsigned preview");
    expect(await text(page, "#get [data-note]")).toBe(
      "Unsigned preview · Apple silicon · Other computers",
    );

    const pick = page.locator(".hero [data-pick]");
    const menu = page.locator(".hero .dl-menu");
    await pick.focus();
    await page.keyboard.press("ArrowDown");
    expect(await menu.isVisible()).toBe(true);
    expect(await pick.getAttribute("aria-expanded")).toBe("true");
    expect(
      await menu
        .locator('[aria-checked="true"]')
        .evaluate((e) => e === document.activeElement),
    ).toBe(true);

    // Arrow navigation walks menuitemradio options and the /download/ link.
    await page.keyboard.press("ArrowDown");
    expect(
      await page.evaluate(
        () => (document.activeElement as HTMLElement).dataset.k,
      ),
    ).toBe("mac-x64");
    await page.keyboard.press("End");
    expect(
      await page.evaluate(() =>
        (document.activeElement as HTMLElement).getAttribute("href"),
      ),
    ).toBe("/download/");
    await page.keyboard.press("Escape");
    expect(await menu.isHidden()).toBe(true);
    expect(await pick.getAttribute("aria-expanded")).toBe("false");
    expect(await pick.evaluate((e) => e === document.activeElement)).toBe(true);

    // Selecting Windows (signed) removes the unsigned preview note automatically.
    await pick.click();
    await menu.getByRole("menuitemradio", { name: "Windows · x64" }).click();
    expect(
      requests.filter((u) => u.startsWith(DESKTOP_DOWNLOADS_PREFIX)),
    ).toEqual([]);
    expect(await page.locator(".hero [data-main]").getAttribute("href")).toBe(
      file("win-x64-setup.exe"),
    );
    expect((await page.locator(".hero [data-main]").innerText()).trim()).toBe(
      "Download for Windows",
    );
    expect((await page.locator(".hero [data-chip]").innerText()).trim()).toBe(
      "x64",
    );
    expect(await text(page, ".hero [data-note]")).toBe(
      "Open source. Works with any agent.",
    );
    expect(await text(page, "#get [data-note]")).toBe(
      "Windows x64 · Other computers",
    );
    expect(await page.locator("#get [data-close]").getAttribute("href")).toBe(
      file("win-x64-setup.exe"),
    );
    await page.close();
  });

  it("closes the open dropdown menu when clicking the Download half of the split button", async () => {
    const page = await open("unsigned", "mac-arm64");
    await page.goto(`${sites.unsigned.base}/`);
    const downloaded: string[] = [];
    await page.route(`${DESKTOP_DOWNLOADS_PREFIX}**`, async (route) => {
      downloaded.push(route.request().url());
      await route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition":
            'attachment; filename="Open-Artifacts-1.2.3-mac-arm64.dmg"',
        },
        body: "dmg",
      });
    });

    const pick = page.locator(".hero [data-pick]");
    const menu = page.locator(".hero .dl-menu");
    const main = page.locator(".hero [data-main]");

    await pick.click();
    expect(await menu.isVisible()).toBe(true);
    expect(await pick.getAttribute("aria-expanded")).toBe("true");

    const downloadPromise = page.waitForEvent("download");
    await main.click();
    const dl = await downloadPromise;
    expect(dl.suggestedFilename()).toBe("Open-Artifacts-1.2.3-mac-arm64.dmg");
    expect(downloaded).toEqual([file("mac-arm64.dmg")]);
    expect(await menu.isHidden()).toBe(true);
    expect(await pick.getAttribute("aria-expanded")).toBe("false");
    await page.close();
  });

  it("hides unsigned warning automatically when all installers are signed", async () => {
    const page = await open("signed", "mac-arm64");
    await page.goto(`${sites.signed.base}/`);
    expect(await page.locator(".hero [data-main]").getAttribute("href")).toBe(
      file("mac-arm64.dmg"),
    );
    expect(await text(page, ".hero [data-note]")).toBe(
      "Open source. Works with any agent.",
    );
    expect(await text(page, "#get [data-note]")).toBe(
      "Apple silicon · Other computers",
    );
    await page.close();

    // Signed + Mac chip hidden shows only the Intel switcher link under the button.
    const safari = await open("signed", "mac-unknown");
    await safari.goto(`${sites.signed.base}/`);
    expect(await text(safari, ".hero [data-note]")).toBe(
      "Intel Mac? Get that version",
    );
    await safari.locator(".hero [data-intel]").click();
    expect(await text(safari, ".hero [data-note]")).toBe(
      "Open source. Works with any agent.",
    );
    await safari.close();
  });

  it("keeps Download Desktop pointing to /download/ when JavaScript is disabled", async () => {
    const page = await open("unsigned", "mac-arm64", {
      javaScriptEnabled: false,
    });
    await page.goto(`${sites.unsigned.base}/`);
    expect(await page.locator(".hero [data-split]").isHidden()).toBe(true);
    expect(await page.locator(".hero .cta a:visible").allInnerTexts()).toEqual([
      "Open in your browser",
      "Download Desktop",
    ]);
    expect(
      await page.locator(".hero [data-browser]").getAttribute("class"),
    ).toBe("btn btn-white");
    expect(await page.locator(".hero [data-phone]").getAttribute("href")).toBe(
      "/download/",
    );
    await page.close();
  });

  it("shows Download in nav/footer and quiet Download Desktop buttons on Linux", async () => {
    const page = await open("unsigned", "linux");
    expect(
      await page
        .locator(".hero-top .nav-download")
        .getAttribute("aria-current"),
    ).toBe("page");
    await page.goto(`${sites.unsigned.base}/`);
    expect(await page.locator(".hero [data-split]").isHidden()).toBe(true);
    expect(await page.locator(".hero .cta a:visible").allInnerTexts()).toEqual([
      "Open in your browser",
      "Download Desktop",
    ]);
    expect(
      await page.locator(".hero [data-browser]").getAttribute("class"),
    ).toBe("btn btn-white");
    expect(await page.locator(".hero [data-phone]").getAttribute("href")).toBe(
      "/download/",
    );
    expect(await page.locator("#get .cta a:visible").allInnerTexts()).toEqual([
      "Open in your browser",
      "Download Desktop",
    ]);
    expect(await page.locator("#get [data-note]").isHidden()).toBe(true);
    await page.close();
  });

  for (const width of [1280, 390, 320])
    for (const scheme of ["light", "dark"] as const)
      it(`fits the homepage split button and open menu at ${width}px in ${scheme} with zero overflow`, async () => {
        const page = await open("unsigned", "mac-arm64", { width, scheme });
        await page.goto(`${sites.unsigned.base}/`);
        await page.evaluate(() => document.fonts.ready);
        const overflow = await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        );
        expect(overflow).toBe(0);
        const pick = page.locator(".hero [data-pick]");
        expect(
          await pick.evaluate((el) => getComputedStyle(el).fontWeight),
        ).toBe("400");
        await pick.click();
        const menu = page.locator(".hero .dl-menu");
        const box = await menu.boundingBox();
        expect(box?.x).toBeGreaterThanOrEqual(0);
        expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
        expect(box?.y).toBeGreaterThanOrEqual(0);
        expect(
          await menu
            .locator("a[data-all]")
            .evaluate((el) => getComputedStyle(el).justifyContent),
        ).toBe("flex-start");
        await page.close();
      });
});
