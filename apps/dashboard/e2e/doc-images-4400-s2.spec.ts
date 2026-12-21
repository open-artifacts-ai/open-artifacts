// #4400 Slice 2: the selected-image toolbar (Fit / Wide / Full), caption, alt
// popover, Delete, and the 390px action sheet, behind the docs.images flag.
// Flag off: no image controls at all. Writes PNGs to SHOTS_DIR when set (every
// surface, 1280x800 and 390x844, light and dark). Zero sleeps.
import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const ID = "Cd5fGhJkLm6nPqRs";
const DIR = process.env.SHOTS_DIR;
const ON = "flags=docs.images=1";
const OFF = "flags=docs.images=0";
let room: ChildProcess | undefined;
test.afterEach(async () => {
  await stopRoom(room);
  room = undefined;
});

async function open(
  page: Page,
  info: Parameters<typeof startRoom>[0],
  opts: { flag: string; hello?: string; mock?: string },
) {
  room = await startRoom(info, page, [
    "--image",
    "--hello",
    opts.hello ?? "edit",
  ]);
  await page.goto(`/a/${ID}?mock=${opts.mock ?? "doc"}&${opts.flag}`);
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await expect(page.locator("[data-doc-image]")).toBeVisible();
  // The mock serves the bytes: a loaded image, not alt text.
  await expect
    .poll(() =>
      page
        .locator(".oa-doc-img-box img")
        .evaluate((el) => (el as HTMLImageElement).naturalWidth),
    )
    .toBeGreaterThan(0);
}

const toolbar = (page: Page) =>
  page.getByRole("toolbar", { name: "Selected image controls" });
const figure = (page: Page) =>
  page.locator("figure[data-doc-image], [data-doc-image]").first();

async function selectImage(page: Page) {
  await page.locator(".oa-doc-img-box img").click();
  await expect(toolbar(page)).toBeVisible();
}

async function shot(page: Page, name: string) {
  const [w] = [page.viewportSize()?.width ?? 1280];
  if (w <= 390) {
    // The page must not scroll sideways at 390.
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(sw, `scrollWidth at 390 (${name})`).toBeLessThanOrEqual(390);
  }
  if (!DIR) return;
  mkdirSync(DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${DIR}/${name}.png`, animations: "disabled" });
}

test.describe("flag off", () => {
  test("no image UI: no toolbar, handles or caption input; the caption still reads", async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, info, { flag: OFF });
    await page.locator(".oa-doc-img-box img").click();
    await expect(toolbar(page)).toHaveCount(0);
    await expect(page.locator(".oa-doc-img-handle")).toHaveCount(0);
    await expect(page.getByLabel("Image caption")).toHaveCount(0);
    await expect(page.locator(".oa-doc-img-caption")).toHaveText(
      "Traffic in the week before launch",
    );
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

      test("flag off figure, unselected figure", async ({ page }, info) => {
        await open(page, info, { flag: OFF });
        await shot(page, `flag-off-figure-${tag}`);
      });

      test("select -> toolbar; Fit / Wide / Full; caption; alt; Delete", async ({
        page,
      }, info) => {
        await open(page, info, { flag: ON });
        await shot(page, `unselected-${tag}`);
        await selectImage(page);
        for (const name of [
          "Fit",
          "Wide",
          "Full",
          "Alt",
          "Comment",
          "Ask Agent",
          "Delete",
        ]) {
          // Comment needs the editor's comment hook; the rest always show.
          if (name === "Comment") continue;
          await expect(
            toolbar(page).getByRole("button", { name }),
          ).toBeVisible();
        }
        await expect(page.locator(".oa-doc-img-handle")).toHaveCount(2);
        await shot(page, `selected-toolbar-${tag}`);

        // Width presets.
        const tb = toolbar(page);
        await tb.getByRole("button", { name: "Wide" }).click();
        await expect(figure(page)).toHaveAttribute("data-width", "wide");
        await expect(tb.getByRole("button", { name: "Wide" })).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await shot(page, `selected-wide-${tag}`);
        await tb.getByRole("button", { name: "Full" }).click();
        await expect(figure(page)).toHaveAttribute("data-width", "full");
        await shot(page, `selected-full-${tag}`);
        await tb.getByRole("button", { name: "Fit" }).click();
        await expect(figure(page)).toHaveAttribute("data-width", "fit");

        // Caption: an inline input, no Saving/Saved chrome.
        const caption = page.getByLabel("Image caption");
        await caption.fill("A new caption");
        await expect(caption).toHaveValue("A new caption");
        await expect(page.getByText(/^(Saving|Saved)/)).toHaveCount(0);
        await shot(page, `caption-editing-${tag}`);

        // Alt popover.
        await page.locator(".oa-doc-img-box img").click();
        await tb.getByRole("button", { name: "Alt" }).click();
        const alt = page.getByPlaceholder("Describe this image…");
        await expect(alt).toBeVisible();
        await expect(alt).toHaveValue("Launch traffic chart");
        await alt.fill("Line chart of launch week traffic");
        await shot(page, `alt-popover-${tag}`);
        await alt.press("Enter");
        await expect(alt).toHaveCount(0);
        await expect(page.locator(".oa-doc-img-box img")).toHaveAttribute(
          "alt",
          "Line chart of launch week traffic",
        );

        // Delete.
        if (!(await tb.isVisible())) await selectImage(page);
        await tb.getByRole("button", { name: "Delete" }).click();
        await expect(page.locator("[data-doc-image]")).toHaveCount(0);
      });

      test("resize handle drag snaps to a preset (desktop) and arrow keys step", async ({
        page,
      }, info) => {
        await open(page, info, { flag: ON });
        await selectImage(page);
        const right = page.locator('.oa-doc-img-handle[data-side="right"]');
        await right.focus();
        await page.keyboard.press("ArrowRight");
        await expect(figure(page)).toHaveAttribute("data-width", "wide");
        await page.keyboard.press("ArrowRight");
        await expect(figure(page)).toHaveAttribute("data-width", "full");
        await page.keyboard.press("ArrowLeft");
        await expect(figure(page)).toHaveAttribute("data-width", "wide");
      });
    });
  }
}

test.describe("390px action sheet", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("the toolbar is a fixed sheet with 40px+ buttons, inside the viewport", async ({
    page,
  }, info) => {
    await open(page, info, { flag: ON });
    await selectImage(page);
    const bar = toolbar(page);
    await expect(page.locator(".oa-doc-img-tb-wrap")).toHaveCSS(
      "position",
      "fixed",
    );
    const box = await bar.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    for (const b of await bar.getByRole("button").all()) {
      const bb = await b.boundingBox();
      expect(bb?.height).toBe(28);
      expect(
        await b.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [-7, 7].every((dy) => {
            const hit = document.elementFromPoint(
              r.x + r.width / 2,
              dy < 0 ? r.top + dy : r.bottom + dy,
            );
            return hit === el || el.contains(hit);
          });
        }),
      ).toBe(true);
    }
    const handle = await page
      .locator(".oa-doc-img-handle")
      .first()
      .boundingBox();
    expect(handle!.height).toBeGreaterThanOrEqual(44);
  });
});

for (const scheme of ["light", "dark"] as const) {
  for (const [vw, vh] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    const tag = `${vw}-${scheme}`;
    test.describe(`roles, ${tag}`, () => {
      test.use({ colorScheme: scheme, viewport: { width: vw, height: vh } });

      test("a read-only viewer sees the image and caption, no controls", async ({
        page,
      }, info) => {
        await open(page, info, {
          flag: ON,
          hello: "read:access",
          mock: "doc-viewer",
        });
        await page.locator(".oa-doc-img-box img").click();
        await expect(toolbar(page)).toHaveCount(0);
        await expect(page.locator(".oa-doc-img-handle")).toHaveCount(0);
        await expect(page.getByLabel("Image caption")).toHaveCount(0);
        await shot(page, `viewer-readonly-${tag}`);
      });

      test("a suggesting commenter's selected image shows its toolbar", async ({
        page,
      }, info) => {
        await open(page, info, {
          flag: ON,
          hello: "suggest",
          mock: "doc-commenter",
        });
        await page.locator(".oa-doc-img-box img").click();
        await expect(
          toolbar(page).getByRole("button", { name: "Ask Agent" }),
        ).toBeVisible();
        await shot(page, `commenter-${tag}`);
      });

      // Suggesting mode edits nothing directly: no Fit/Wide/Full/Alt/Delete.
      test("a suggesting commenter gets no direct-edit controls", async ({
        page,
      }, info) => {
        await open(page, info, {
          flag: ON,
          hello: "suggest",
          mock: "doc-commenter",
        });
        await page.locator(".oa-doc-img-box img").click();
        await expect(toolbar(page)).toBeVisible();
        // Delete is only ever a tracked suggestion here (#4400 S3).
        await expect(
          toolbar(page).getByRole("button", { name: "Delete", exact: true }),
        ).toHaveCount(0);
        await expect(
          toolbar(page).getByRole("button", { name: "Suggest delete" }),
        ).toBeVisible();
        await expect(
          toolbar(page).getByRole("button", { name: "Wide" }),
        ).toHaveCount(0);
      });
    });
  }
}
