// #4513: Global Command Palette (Cmd+K / Ctrl+K) behind `app.command_palette`.
// DoR: artifact qa4kyjboqSssYV3C v1. Flag off (today's SearchBox), flag on,
// keyboard navigation and search, and 1280px / 390px in light and dark. Zero
// sleeps. With OA_4513_SHOTS_DIR set it also writes the app shots there.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("oa:shortcuts", "on"));
});

const LANDING = "Cd5fGhJkLm6nPqRs";
const ON = "flags=app.command_palette";
// Every + New gate open, so Quick actions match the DoR (docs on needs ?mock=newdoc).
const FULL = "mock=newdoc&flags=app.command_palette,design.enabled";
const OFF = "flags=app.command_palette=false";
const SHOTS = process.env.OA_4513_SHOTS_DIR;

type Scheme = "light" | "dark";
const SIZES = {
  "1280": { width: 1280, height: 900 },
  "390": { width: 390, height: 844 },
} as const;

async function snap(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({
    path: path.join(SHOTS, `${name}.png`),
    animations: "disabled",
  });
}

async function noHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth,
  );
  expect(overflow, "horizontal overflow px").toBeLessThanOrEqual(0);
}

const palette = (page: Page) =>
  page.getByRole("dialog", { name: "Command palette" });
const field = (page: Page) =>
  page.getByRole("combobox", {
    name: "Search artifacts, folders, or run a command",
  });

async function openPalette(page: Page) {
  // The shortcut listener mounts with /me: the hint renders on the same data.
  const hint = page.getByRole("button", { name: "Open command palette" });
  if (!page.url().includes("/a/")) await expect(hint).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(palette(page)).toBeVisible();
  await expect(field(page)).toBeFocused();
}

test.describe("app.command_palette OFF (today's SearchBox)", () => {
  test("no hint, no phone trigger, and Ctrl+K / Cmd+K do nothing", async ({
    page,
  }) => {
    await page.setViewportSize(SIZES["1280"]);
    await page.goto(`/?${OFF}`);
    const box = page.getByRole("searchbox", { name: "Search artifacts" });
    await expect(box).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Open command palette" }),
    ).toHaveCount(0);
    await box.focus();
    await page.keyboard.press("Control+k");
    await page.keyboard.press("Meta+k");
    await expect(palette(page)).toHaveCount(0);
    await expect(box).toBeFocused();

    await page.setViewportSize(SIZES["390"]);
    await expect(
      page.getByRole("button", { name: "Quick open and commands" }),
    ).toHaveCount(0);
    await noHorizontalOverflow(page);
  });

  test("no flag param at all is the same (default false)", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByRole("searchbox", { name: "Search artifacts" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Open command palette" }),
    ).toHaveCount(0);
  });
});

test.describe("app.command_palette ON", () => {
  test("hint opens the palette; typing in the SearchBox keeps inline search", async ({
    page,
  }) => {
    await page.setViewportSize(SIZES["1280"]);
    await page.goto(`/?${ON}`);
    const hint = page.getByRole("button", { name: "Open command palette" });
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText(/^(⌘K|Ctrl K)$/);
    const box = page.getByRole("searchbox", { name: "Search artifacts" });
    await box.fill("landing");
    await expect(hint).toHaveCount(0);
    await expect(page).toHaveURL(/\/search\?q=landing/);
    await box.fill("");
    await hint.click();
    await expect(palette(page)).toBeVisible();
  });

  test("keyboard: open, arrows, search, Enter opens, Esc restores focus", async ({
    page,
  }) => {
    await page.setViewportSize(SIZES["1280"]);
    await page.goto(`/?${ON}`);
    const box = page.getByRole("searchbox", { name: "Search artifacts" });
    await box.focus();
    await openPalette(page);
    const options = palette(page).getByRole("option");
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(palette(page)).toHaveCount(0);
    await expect(box).toBeFocused();

    await openPalette(page);
    await field(page).fill("landing");
    const hit = palette(page).getByRole("option", { name: /Landing page/ });
    await expect(hit).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/a/${LANDING}`));
    await expect(palette(page)).toHaveCount(0);
  });

  test("Ctrl+Enter opens the result in a new tab", async ({
    page,
    context,
  }) => {
    await page.goto(`/?${ON}`);
    await openPalette(page);
    await field(page).fill("landing");
    await expect(
      palette(page).getByRole("option", { name: /Landing page/ }),
    ).toBeVisible();
    const popup = context.waitForEvent("page");
    await page.keyboard.press("Control+Enter");
    expect((await popup).url()).toContain(`/a/${LANDING}`);
  });

  test("shows No Matches for a query nothing answers", async ({ page }) => {
    await page.goto(`/?${ON}`);
    await openPalette(page);
    await field(page).fill("quarterly-tax-2029");
    await expect(page.getByTestId("palette-no-matches")).toContainText(
      'No matches for "quarterly-tax-2029"',
    );
  });

  test("Quick actions follow the + New gates: all four with every flag on, only retired Slides without", async ({
    page,
  }) => {
    await page.goto(`/?${FULL}`);
    await openPalette(page);
    for (const name of ["New Doc", "New Slides", "New Design", "New Folder"])
      await expect(
        palette(page).getByRole("option", { name: new RegExp(`^${name}`) }),
      ).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goto(`/?${ON}`);
    await openPalette(page);
    await expect(
      palette(page).getByRole("option", { name: /^New Slides/ }),
    ).toBeVisible();
    await expect(
      palette(page).getByRole("option", { name: /^New (Doc|Design)/ }),
    ).toHaveCount(0);
  });

  test("New Folder opens the Library's dialog", async ({ page }) => {
    await page.goto(`/?${FULL}`);
    await openPalette(page);
    await palette(page)
      .getByRole("option", { name: /^New Folder/ })
      .click();
    await expect(page.getByLabel("Folder name")).toBeVisible();
  });

  test("a scrim click closes it", async ({ page }) => {
    await page.goto(`/?${ON}`);
    await openPalette(page);
    await page.mouse.click(8, 8);
    await expect(palette(page)).toHaveCount(0);
  });

  test("the viewer's own actions list first", async ({ page }) => {
    await page.goto(`/a/${LANDING}?${ON}`);
    await expect(
      page.getByRole("heading", { name: "Landing page" }),
    ).toBeVisible();
    await openPalette(page);
    const first = palette(page).locator("[data-group]").first();
    await expect(first).toHaveAttribute("data-group", "viewer");
    await expect(
      first.getByRole("option", { name: /Copy link/ }),
    ).toBeVisible();
  });

  test("phone: command icon trigger, Cancel, no keyboard footer, 44px rows, no overflow", async ({
    page,
  }) => {
    await page.setViewportSize(SIZES["390"]);
    await page.goto(`/?${ON}`);
    await expect(
      page.getByRole("button", { name: "Open command palette" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Quick open and commands" }).click();
    await expect(palette(page)).toBeVisible();
    await expect(
      palette(page).getByRole("button", { name: "Cancel" }),
    ).toBeVisible();
    await expect(
      palette(page).getByRole("button", { name: "Close command palette" }),
    ).toBeHidden();
    await expect(palette(page).locator(".oa-cp-footer")).toBeHidden();
    const row = palette(page).getByRole("option").first();
    expect((await row.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await noHorizontalOverflow(page);
    await palette(page).getByRole("button", { name: "Cancel" }).click();
    await expect(palette(page)).toHaveCount(0);
  });

  test("desktop geometry: 600px wide, top at 13vh, 38px rows, 10px radius", async ({
    page,
  }) => {
    await page.setViewportSize(SIZES["1280"]);
    await page.goto(`/?${ON}`);
    await openPalette(page);
    const box = await palette(page).boundingBox();
    expect(box?.width).toBe(600);
    expect(box?.y).toBeCloseTo(0.13 * 900, 0);
    expect(box?.height).toBeLessThanOrEqual(492);
    const row = palette(page).getByRole("option").first();
    expect((await row.boundingBox())?.height).toBeGreaterThanOrEqual(38);
    expect(
      await palette(page).evaluate((el) => getComputedStyle(el).borderRadius),
    ).toBe("10px");
  });
});

// Shots of the app, named to pair with the DoR's: app-<w>-<scheme>-<state>.png.
for (const [size, vp] of Object.entries(SIZES)) {
  for (const scheme of ["light", "dark"] as Scheme[]) {
    test.describe(`shots ${size} ${scheme}`, () => {
      test.skip(!SHOTS, "set OA_4513_SHOTS_DIR to write shots");
      test.beforeEach(async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize(vp);
      });
      const open = async (page: Page) => {
        if (size === "390")
          await page
            .getByRole("button", { name: "Quick open and commands" })
            .click();
        else await page.keyboard.press("Control+k");
        await expect(palette(page)).toBeVisible();
        await expect(palette(page).getByRole("option").first()).toBeVisible();
      };
      test("closed, recent, filtered", async ({ page }) => {
        await page.goto(`/?${FULL}`);
        await expect(
          page.getByRole("button", {
            name:
              size === "390"
                ? "Quick open and commands"
                : "Open command palette",
          }),
        ).toBeVisible();
        await snap(page, `app-${size}-${scheme}-closed`);
        await open(page);
        await snap(page, `app-${size}-${scheme}-recent`);
        await field(page).fill("q4");
        await expect(palette(page).getByRole("option").first()).toBeVisible();
        await snap(page, `app-${size}-${scheme}-filtered`);
      });
      test("viewer", async ({ page }) => {
        await page.goto(`/a/${LANDING}?${FULL}`);
        await expect(
          page.getByRole("heading", { name: "Landing page" }),
        ).toBeVisible();
        // The viewer has no SearchBox, so the shortcut opens it.
        await page.keyboard.press("Control+k");
        await expect(palette(page)).toBeVisible();
        await expect(
          palette(page).locator("[data-group='viewer']"),
        ).toBeVisible();
        await snap(page, `app-${size}-${scheme}-viewer`);
      });
    });
  }
}
