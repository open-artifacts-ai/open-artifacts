// #4400 Slice 3: image suggestions in Suggesting mode, behind docs.images.
// Insert image -> badge + rail card (Accept / Reject), delete image, caption
// suggestion, and a commenter who sees Withdraw, never Accept. Flag off: no
// suggest-image button and no badges. Writes PNGs to SHOTS_DIR when set (1280x800
// and 390x844, light and dark). Zero sleeps.
import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const ID = "Cd5fGhJkLm6nPqRs";
const DIR = process.env.SHOTS_DIR;
const ON = "flags=docs.suggesting_and_ask_bar,docs.images=1";
const OFF = "flags=docs.suggesting_and_ask_bar,docs.images=0";
// A 1x1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
let room: ChildProcess | undefined;
test.afterEach(async () => {
  await stopRoom(room);
  room = undefined;
});

async function open(
  page: Page,
  info: Parameters<typeof startRoom>[0],
  opts: { flag: string; hello?: string; mock?: string; image?: boolean },
) {
  room = await startRoom(info, page, [
    ...(opts.image === false ? [] : ["--image"]),
    "--hello",
    opts.hello ?? "edit",
  ]);
  await page.goto(`/a/${ID}?mock=${opts.mock ?? "doc"}&${opts.flag}`);
  await expect(page.locator(".ProseMirror")).toBeVisible();
}

async function suggesting(page: Page) {
  await page.getByRole("button", { name: /Document mode:/ }).click();
  await page.locator("[data-mode-pick='suggesting']").click();
  await expect(
    page.getByRole("button", { name: /Document mode: Suggesting/ }),
  ).toBeVisible();
}

async function suggestImage(page: Page) {
  await page.locator("input[type=file]").first().setInputFiles({
    name: "chart.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  await expect(
    page.locator("[data-doc-image][data-suggestion-id]"),
  ).toBeVisible();
}

async function openRail(page: Page) {
  const card = page.locator("[data-suggestion-card]").first();
  if (!(await card.isVisible())) {
    await page.getByRole("button", { name: /^Comments/ }).click();
  }
  await expect(card).toBeVisible();
  return card;
}

async function shot(page: Page, name: string) {
  const w = page.viewportSize()?.width ?? 1280;
  if (w <= 390) {
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(sw, `scrollWidth at 390 (${name})`).toBeLessThanOrEqual(390);
  }
  if (!DIR) return;
  mkdirSync(DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${DIR}/${name}.png`, animations: "disabled" });
}

test.describe("flag off", () => {
  test("no Suggest image button and no suggestion badges", async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, info, { flag: OFF });
    await suggesting(page);
    await expect(page.getByLabel("Suggest image")).toHaveCount(0);
    await page.locator(".oa-doc-img-box img").click();
    await expect(page.locator(".oa-doc-img-sug-badge")).toHaveCount(0);
    await expect(page.getByLabel("Suggest a caption")).toHaveCount(0);
  });
});

for (const scheme of ["light", "dark"] as const) {
  for (const [vw, vh] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    const tag = `${vw}-${scheme}`;
    test.describe(`flag on, ${tag}`, () => {
      test.use({ colorScheme: scheme, viewport: { width: vw, height: vh } });

      test("insert image: badge, rail card, Accept", async ({ page }, info) => {
        await open(page, info, { flag: ON });
        await suggesting(page);
        await suggestImage(page);
        await expect(page.locator(".oa-doc-img-sug-badge")).toContainText(
          "Suggested insert",
        );
        const card = await openRail(page);
        await expect(card).toContainText("Insert image");
        await shot(page, `insert-badge-rail-${tag}`);
        await card.getByRole("button", { name: "Accept" }).click();
        await expect(
          page.locator("[data-doc-image][data-suggestion-id]"),
        ).toHaveCount(0);
        await expect(page.locator("[data-doc-image]")).toHaveCount(2);
      });

      test("insert image: Reject removes it", async ({ page }, info) => {
        await open(page, info, { flag: ON });
        await suggesting(page);
        await suggestImage(page);
        const card = await openRail(page);
        await card.getByRole("button", { name: "Reject" }).click();
        await expect(page.locator("[data-doc-image]")).toHaveCount(1);
        await expect(
          page.locator("[data-doc-image][data-suggestion-id]"),
        ).toHaveCount(0);
      });

      test("delete image: badge, rail card, Accept removes it", async ({
        page,
      }, info) => {
        await open(page, info, { flag: ON });
        await suggesting(page);
        await page.locator(".oa-doc-img-box img").click();
        await page.getByRole("button", { name: "Suggest delete" }).click();
        await expect(
          page.locator(".oa-doc-img-sug-badge.is-del"),
        ).toContainText("Suggested delete");
        // Still there until accepted.
        await expect(page.locator("[data-doc-image]")).toHaveCount(1);
        const card = await openRail(page);
        await expect(card).toContainText("Delete image");
        await shot(page, `delete-badge-rail-${tag}`);
        await card.getByRole("button", { name: "Accept" }).click();
        await expect(page.locator("[data-doc-image]")).toHaveCount(0);
      });

      test("caption suggestion: card shows old to new; Accept applies", async ({
        page,
      }, info) => {
        await open(page, info, { flag: ON });
        await suggesting(page);
        await page.locator(".oa-doc-img-box img").click();
        const input = page.getByLabel("Suggest a caption");
        await input.fill("Launch week traffic");
        await input.press("Enter");
        const card = await openRail(page);
        await expect(card).toContainText("Caption");
        await expect(card).toContainText("Launch week traffic");
        await expect(page.getByText(/^(Saving|Saved)/)).toHaveCount(0);
        await shot(page, `caption-rail-${tag}`);
        await card.getByRole("button", { name: "Accept" }).click();
        await expect(page.getByLabel("Suggest a caption")).toHaveValue(
          "Launch week traffic",
        );
        await expect(page.locator("[data-suggestion-card]")).toHaveCount(0);
      });

      test("a commenter's suggestion card has no Accept", async ({
        page,
      }, info) => {
        await open(page, info, {
          flag: ON,
          hello: "suggest",
          mock: "doc-commenter",
        });
        await suggestImage(page);
        const card = await openRail(page);
        await expect(card).toContainText("Insert image");
        await expect(card.getByRole("button", { name: "Accept" })).toHaveCount(
          0,
        );
        await expect(card.getByRole("button", { name: "Reject" })).toHaveCount(
          0,
        );
        await shot(page, `commenter-card-${tag}`);
      });
    });
  }
}
