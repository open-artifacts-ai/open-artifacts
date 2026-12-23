// #5257: objects on the real slide of a styled deck are selected, moved, sized,
// coloured, inserted and deleted through an overlay, and the filmstrip shows the
// real slides. The deck's own CSS, grid, gradients and SVG are never rewritten.
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  BOX_STYLE,
  FIELD_NOTES_HTML,
  FIELD_NOTES_MANIFEST,
} from "./fieldNotesDeck";
import {
  DECK_ID,
  RICH_DECK_HTML,
  wireRichDeckInlineEditMock,
} from "./richSlideDeck";

type Saved = Awaited<
  ReturnType<typeof wireRichDeckInlineEditMock>
>["savedUpdates"];

const tools = (page: Page) =>
  page.getByRole("toolbar", { name: "Slide objects" });
const undo = (page: Page) =>
  tools(page).getByRole("button", { name: "Undo", exact: true });
const outline = (page: Page) => page.locator(".oa-slide-outline");
const slide = (page: Page) => page.frameLocator("iframe.oa-vframe");
const styles = (html: string) => /<style>[\s\S]*?<\/style>/.exec(html)?.[0];

async function open(
  page: Page,
  opts: Parameters<typeof wireRichDeckInlineEditMock>[1] = {},
): Promise<Saved> {
  const { savedUpdates } = await wireRichDeckInlineEditMock(page, opts);
  await page.goto(`/a/${DECK_ID}`);
  await expect(tools(page)).toBeVisible();
  return savedUpdates;
}

async function middle(target: Locator) {
  const b = await target.boundingBox();
  if (!b) throw new Error("not on screen");
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** The outline sits on the object, to the pixel. */
async function expectOutlineOn(page: Page, target: Locator) {
  await expect
    .poll(async () => {
      const [a, b] = await Promise.all([
        outline(page).boundingBox(),
        target.boundingBox(),
      ]);
      if (!a || !b) return 99;
      return Math.max(
        Math.abs(a.x - b.x),
        Math.abs(a.y - b.y),
        Math.abs(a.width - b.width),
        Math.abs(a.height - b.height),
      );
    })
    .toBeLessThan(1.5);
}

for (const hosted of [false, true]) {
  for (const theme of ["light", "dark"] as const) {
    test(`select, drag, resize, color and delete keep the deck's own design (${theme}, hosted=${hosted})`, async ({
      page,
    }) => {
      const saved = await open(page, { theme, hosted });
      const h1 = slide(page).locator(".os-page[data-idx='0'] h1");
      const tile = slide(page).getByTestId("hero-tile");

      // Its padding: the text inside the card is an object of its own.
      const corner = await tile.boundingBox();
      if (!corner) throw new Error("the card is not on screen");
      const at = { x: corner.x + 10, y: corner.y + corner.height / 2 };
      await page.mouse.click(at.x, at.y);
      await expectOutlineOn(page, tile);
      // Nothing is saved by looking.
      expect(saved).toHaveLength(0);

      // Drag.
      const before = await tile.boundingBox();
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      await page.mouse.move(at.x - 20, at.y + 12, { steps: 4 });
      await expect(page.locator(".oa-slide-measure")).toBeVisible();
      await page.mouse.move(at.x - 60, at.y + 30, { steps: 4 });
      await page.mouse.up();
      await expect.poll(() => saved.length).toBe(1);
      const after = await tile.boundingBox();
      expect((after?.x ?? 0) - (before?.x ?? 0)).toBeCloseTo(-60, 0);
      expect((after?.y ?? 0) - (before?.y ?? 0)).toBeCloseTo(30, 0);
      await expectOutlineOn(page, tile);

      // Resize from the bottom right corner.
      const se = await middle(page.locator('[data-corner="se"]'));
      await page.mouse.move(se.x, se.y);
      await page.mouse.down();
      await page.mouse.move(se.x - 40, se.y + 20, { steps: 5 });
      await page.mouse.up();
      await expect.poll(() => saved.length).toBe(2);
      const sized = await tile.boundingBox();
      expect((sized?.width ?? 0) - (after?.width ?? 0)).toBeCloseTo(-40, 0);
      expect((sized?.height ?? 0) - (after?.height ?? 0)).toBeCloseTo(20, 0);

      // Color.
      await tools(page).getByRole("button", { name: "Color" }).click();
      await page.getByRole("button", { name: "Yellow #ffc94b" }).click();
      await expect.poll(() => saved.length).toBe(3);
      await expect(tile).toHaveCSS("background-color", "rgb(255, 201, 75)");

      // The heading did not move, and the deck's stylesheet, SVG and grid are untouched.
      const html = saved.at(-1)?.html ?? "";
      expect(styles(html)).toBe(styles(RICH_DECK_HTML));
      expect(html).toContain('<svg class="oa-mark"');
      expect(html).toContain("data-oa-el-id=");
      expect(
        await slide(page)
          .locator(".os-page[data-idx='0'] .hero-grid")
          .evaluate(
            (el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
          ),
      ).toBe(2);
      await expect(h1).toHaveText("The context layer.");

      // Delete, then undo from the notice.
      await tools(page).getByRole("button", { name: "Delete object" }).click();
      await expect(tile).toHaveCount(0);
      await expect(page.locator("[data-slide-notice='deleted']")).toContainText(
        "Object deleted.",
      );
      await expect.poll(() => saved.length).toBe(4);
      await page
        .locator("[data-slide-notice]")
        .getByRole("button", { name: "Undo" })
        .click();
      await expect(tile).toBeVisible();
      await expect(tile).toHaveCSS("background-color", "rgb(255, 201, 75)");
      await expect.poll(() => saved.length).toBe(5);

      // It is all still there after a reload.
      await page.reload();
      await expect(tile).toBeVisible();
      await expect(tile).toHaveCSS("background-color", "rgb(255, 201, 75)");
      await expect(page.locator("[data-slides-error-banner]")).toHaveCount(0);
    });
  }
}

const failSaves = (page: Page, status: 0 | 500) =>
  page.evaluate((s) => {
    (window as unknown as { __failSlidesEdit?: number }).__failSlidesEdit = s;
  }, status);

const field = { html: FIELD_NOTES_HTML, manifest: FIELD_NOTES_MANIFEST };
const now = (page: Page) =>
  slide(page).locator(".os-page:not([hidden]) > section");

async function selectTitle(page: Page) {
  const title = slide(page).locator(".os-page[data-idx='0'] h1");
  const at = await middle(title);
  await page.mouse.click(at.x, at.y);
  await expect(page.getByLabel("Selected text")).toBeVisible();
  return title;
}

test("insert text and shapes, type into them, and undo", async ({ page }) => {
  const saved = await open(page, field);
  await tools(page).getByRole("button", { name: "Insert text" }).click();
  await expect.poll(() => saved.length).toBe(1);
  const text = slide(page).getByText("Your text");
  await expect(text).toBeVisible();
  await expectOutlineOn(page, text);

  // A double click opens it; what is typed is saved in place.
  const at = await middle(text);
  await page.mouse.dblclick(at.x, at.y);
  await expect(tools(page)).toContainText("Editing text");
  await expect(outline(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("High water");
  await tools(page).getByRole("button", { name: "Done" }).click();
  await expect(slide(page).getByText("High water")).toBeVisible();
  await expect.poll(() => saved.at(-1)?.html).toContain("High water");

  await tools(page).getByRole("button", { name: "Insert shape" }).click();
  await page.getByRole("button", { name: "Ellipse" }).click();
  await expect(page.getByLabel("Selected shape")).toBeVisible();
  await expect.poll(() => saved.at(-1)?.html).toMatch(/data-oa-el-id="ellipse/);
  const added = saved.at(-1)?.html ?? "";
  expect(styles(added)).toBe(styles(FIELD_NOTES_HTML));
  expect(saved.at(-1)?.manifest.slides[0]?.title).toBe("Tidal forms");
  // The words went into the slide's text at the same time.
  expect(saved[0]?.manifest.slides[0]?.text).toContain("Your text");

  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => saved.at(-1)?.html)
    .not.toMatch(/data-oa-el-id="ellipse/);
  await expect(slide(page).getByText("High water")).toBeVisible();
});

test("typing waits for an object change still being saved, and keeps both", async ({
  page,
}) => {
  const saved = await open(page, field);
  const title = await selectTitle(page);
  await page.evaluate(() => {
    const w = window as unknown as {
      __holdSlidesEdit?: Promise<void>;
      __release?: () => void;
    };
    w.__holdSlidesEdit = new Promise((r) => {
      w.__release = r;
    });
  });
  await tools(page).getByRole("button", { name: "Color" }).click();
  await page.getByRole("button", { name: "Blue #1743b3" }).click();
  const at = await middle(title);
  await page.mouse.dblclick(at.x - 60, at.y - 30);
  await expect(title).toHaveCSS("color", "rgb(23, 67, 179)");
  await expect(page.getByText("Editing text")).toHaveCount(0);
  await page.evaluate(() =>
    (window as unknown as { __release: () => void }).__release(),
  );
  await expect(tools(page)).toContainText("Editing text");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Tidal notes");
  await tools(page).getByRole("button", { name: "Done" }).click();
  await expect.poll(() => saved.at(-1)?.html).toContain(">Tidal notes<");
  expect(saved.at(-1)?.html).toMatch(/<h1[^>]*color: #1743b3/);
  await page.reload();
  await expect(title).toHaveText("Tidal notes");
  await expect(title).toHaveCSS("color", "rgb(23, 67, 179)");
});

test("the keyboard moves, clears and deletes; Escape cancels a drag", async ({
  page,
}) => {
  const saved = await open(page, field);
  const title = await selectTitle(page);
  const start = await title.boundingBox();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await expect
    .poll(async () => {
      const b = await title.boundingBox();
      return [
        Math.round((b?.x ?? 0) - (start?.x ?? 0)),
        Math.round((b?.y ?? 0) - (start?.y ?? 0)),
      ];
    })
    .toEqual([1, 10]);
  // One run of keys is one save.
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]?.html).toMatch(/translate: 1px 10px/);

  const at = await middle(title);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 50, at.y + 50, { steps: 4 });
  await expect(page.locator(".oa-slide-measure")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(page.locator(".oa-slide-measure")).toHaveCount(0);
  await expectOutlineOn(page, title);
  expect((await title.boundingBox())?.x).toBeCloseTo((start?.x ?? 0) + 1, 0);
  expect(saved).toHaveLength(1);

  await page.keyboard.press("Escape");
  await expect(outline(page)).toHaveCount(0);
  await selectTitle(page);
  await page.keyboard.press("Delete");
  await expect(title).toHaveCount(0);
  await expect(page.locator("[data-slide-notice='deleted']")).toBeVisible();
  // The slide is named by what is left on it.
  await expect.poll(() => saved.length).toBe(2);
});

test("exact position, size and color from the menus", async ({ page }) => {
  const saved = await open(page, field);
  await selectTitle(page);
  await tools(page).getByRole("button", { name: "Move" }).click();
  await page.getByLabel("X", { exact: true }).fill("60");
  await page.getByLabel("Y", { exact: true }).fill("90");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect.poll(() => saved.length).toBe(1);
  await tools(page).getByRole("button", { name: "Size" }).click();
  await page.getByLabel("W", { exact: true }).fill("420");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect.poll(() => saved.length).toBe(2);
  await tools(page).getByRole("button", { name: "Move" }).click();
  await expect(page.getByLabel("X", { exact: true })).toHaveValue("60");
  await expect(page.getByLabel("Y", { exact: true })).toHaveValue("90");
  await page.keyboard.press("Escape");

  await tools(page).getByRole("button", { name: "Color" }).click();
  const hex = page.getByLabel("Hex color");
  await expect(hex).toHaveValue("#172420");
  await hex.fill("#12");
  await page.getByRole("button", { name: "Apply" }).click();
  expect(await hex.evaluate((i: HTMLInputElement) => i.validationMessage)).toBe(
    "Enter # and six hex digits.",
  );
  await hex.fill("#1743B3");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(slide(page).locator("h1").first()).toHaveCSS(
    "color",
    "rgb(23, 67, 179)",
  );
});

test("a failed save keeps the edit, locks the deck, and retries or discards", async ({
  page,
}) => {
  const saved = await open(page, field);
  const title = await selectTitle(page);
  await failSaves(page, 500);
  await page.keyboard.press("Shift+ArrowRight");
  const notice = page.locator("[data-slide-notice='save-failed']");
  await expect(notice).toContainText("Couldn’t save. Your edit is still here.");
  await expect(tools(page)).toHaveCount(0);
  await expect(outline(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Present", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Select slide 2 · Drift" }),
  ).toBeDisabled();
  // Nothing else about the deck can change until this is settled.
  const deckActions = page
    .locator("[data-slides-filmstrip]")
    .getByRole("button", { name: /Add slide|Move slide|Duplicate|Delete/ });
  await expect(deckActions).toHaveCount(0);
  await expect(title).toHaveCSS("translate", "10px");

  await failSaves(page, 0);
  await notice.getByRole("button", { name: "Retry" }).click();
  await expect(tools(page)).toBeVisible();
  await expect(deckActions).not.toHaveCount(0);
  await expect.poll(() => saved.length).toBe(1);

  await failSaves(page, 500);
  await selectTitle(page);
  await page.keyboard.press("Shift+ArrowRight");
  await expect(title).toHaveCSS("translate", "20px");
  await notice.getByRole("button", { name: "Discard" }).click();
  await expect(tools(page)).toBeVisible();
  // Back to what was saved: the first move only.
  await expect(title).toHaveCSS("translate", "10px");
  expect(saved).toHaveLength(1);

  // The discarded move is no step to undo: Undo takes back the first one.
  await failSaves(page, 0);
  await undo(page).click();
  await expect(title).toHaveCSS("translate", "none");
  await expect.poll(() => saved.length).toBe(2);
  expect(saved[1]?.html).not.toContain("translate:");
  await expect(undo(page)).toBeDisabled();
});

test("Discard works while the saved deck cannot be read back", async ({
  page,
}) => {
  const saved = await open(page, field);
  const title = await selectTitle(page);
  await page.evaluate(() => {
    const real = window.fetch;
    window.fetch = (input, init) => {
      const { url } = new Request(input, init);
      return /\/slides\/edit$|\/files\/(index\.html|slides\.json)/.test(url)
        ? Promise.reject(new TypeError("Failed to fetch"))
        : real(input, init);
    };
  });
  await page.keyboard.press("Shift+ArrowRight");
  const notice = page.locator("[data-slide-notice='save-failed']");
  await expect(notice).toBeVisible();
  await expect(title).toHaveCSS("translate", "10px");
  await notice.getByRole("button", { name: "Discard" }).click();
  await expect(notice).toHaveCount(0);
  await expect(title).toHaveCSS("translate", "none");
  await expect(tools(page)).toBeVisible();
  await expect(undo(page)).toBeDisabled();
  expect(saved).toHaveLength(0);
});

test("closing a menu gives the keyboard back", async ({ page }) => {
  const saved = await open(page, field);
  await selectTitle(page);
  const tool = (name: string) =>
    tools(page).getByRole("button", { name, exact: true });
  for (const name of ["Move", "Size", "Color", "Insert shape"]) {
    await tool(name).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(tool(name)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-slide-object-menu]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slide-object-menu]")).toHaveCount(0);
    await expect(tool(name)).toBeFocused();
  }
  // Applying a change goes back to the object, so the arrow keys work at once.
  await tool("Color").click();
  await page.getByRole("button", { name: "Blue #1743b3" }).click();
  await expect(outline(page)).toBeFocused();
  await expect.poll(() => saved.length).toBe(1);
  await tool("Move").click();
  await page.getByLabel("X", { exact: true }).fill("60");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(outline(page)).toBeFocused();
  await expect.poll(() => saved.length).toBe(2);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => saved.length).toBe(3);

  // Undo keeps the keyboard, so it can be pressed again.
  await undo(page).focus();
  for (const saves of [4, 5, 6]) {
    await expect(outline(page)).toBeVisible();
    await expect(undo(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => saved.length).toBe(saves);
  }
  // Nothing left to undo, and the object has no id to be found by again: the
  // keyboard stays on the slide.
  await expect(undo(page)).toBeDisabled();
  await expect(page.locator("[data-slide-objects]")).toBeFocused();
});

test("new text takes the slide's typeface, here, in its picture and after a reload", async ({
  page,
}) => {
  const saved = await open(page, field);
  const first = page.locator(".oa-slides-film-pic").nth(0).locator("img");
  await expect(first).toBeVisible();
  const was = await first.getAttribute("src");
  await tools(page).getByRole("button", { name: "Insert text" }).click();
  const added = slide(page).getByText("Your text");
  await expect(added).toHaveCSS("font-family", "Arial, sans-serif");
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]?.html).toMatch(
    /data-oa-el-id="text[^>]*font-family: Arial, sans-serif/,
  );
  expect(styles(saved[0]?.html ?? "")).toBe(styles(FIELD_NOTES_HTML));
  await expect.poll(() => first.getAttribute("src")).not.toBe(was);
  await page.reload();
  await expect(added).toHaveCSS("font-family", "Arial, sans-serif");
  await expect(first).toBeVisible();
});

for (const width of [360, 320])
  test(`${width}px: the tools stay on one row`, async ({ page }) => {
    await open(page, { ...field, width, height: 780 });
    await selectTitle(page);
    const tops = await tools(page)
      .getByRole("button")
      .evaluateAll((all) => all.map((b) => b.getBoundingClientRect().top));
    expect(tops).toHaveLength(8);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(1);
    await expect(undo(page)).toBeInViewport({ ratio: 1 });
    await expect(
      tools(page).getByRole("button", { name: "Delete object" }),
    ).toBeInViewport({ ratio: 1 });
  });

test("a newer version stops editing until it is loaded", async ({ page }) => {
  const saved = await open(page, field);
  const title = await selectTitle(page);
  // Someone else saves in the meantime.
  await page.evaluate(async () => {
    const w = window as unknown as {
      __ieVer: number;
      __ieHtml: string;
      __ieManifest: unknown;
      __oaPersistRichSlide(html: string, manifest: unknown): Promise<void>;
    };
    w.__ieVer += 1;
    w.__ieHtml = w.__ieHtml.replace(">Tidal forms<", ">Tidal studies<");
    await w.__oaPersistRichSlide(w.__ieHtml, w.__ieManifest);
  });
  expect(saved).toHaveLength(1);
  await page.keyboard.press("Shift+ArrowRight");
  const notice = page.locator("[data-slide-notice='conflict']");
  await expect(notice).toContainText(
    "A newer version is available. Your edit is unsaved.",
  );
  await expect(tools(page)).toHaveCount(0);
  await expect(title).toHaveText("Tidal forms");
  await notice.getByRole("button", { name: "Discard and reload" }).click();
  await expect(notice).toHaveCount(0);
  await expect(title).toHaveText("Tidal studies");
  await expect(tools(page)).toBeVisible();
  await expect(title).toHaveCSS("translate", "none");
  expect(saved).toHaveLength(1);

  // And editing goes on from there.
  await selectTitle(page);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => saved.length).toBe(2);
  expect(saved[1]?.html).toContain(">Tidal studies<");
});

test("Reload latest after a text conflict brings nothing made before it", async ({
  page,
}) => {
  const saved = await open(page, field);
  const title = await selectTitle(page);
  // Someone else saves while words are being typed.
  await tools(page).getByRole("button", { name: "Edit text" }).click();
  await expect(tools(page)).toContainText("Editing text");
  await page.evaluate(async () => {
    const w = window as unknown as {
      __ieVer: number;
      __ieHtml: string;
      __ieManifest: unknown;
      __oaPersistRichSlide(html: string, manifest: unknown): Promise<void>;
    };
    w.__ieVer += 1;
    w.__ieHtml = w.__ieHtml.replace("A coastal survey", "A harbour survey");
    await w.__oaPersistRichSlide(w.__ieHtml, w.__ieManifest);
  });
  expect(saved).toHaveLength(1);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Lost words");
  await tools(page).getByRole("button", { name: "Done" }).click();
  const reload = page.getByRole("button", { name: "Reload latest" });
  await expect(reload).toBeVisible();
  // The words are not saved, so neither is a move made after them.
  const kicker = slide(page).getByText("FIELD STUDIES / 01");
  const at = await middle(kicker);
  await page.mouse.click(at.x, at.y);
  await expectOutlineOn(page, kicker);
  await page.keyboard.press("Shift+ArrowRight");
  await expect(kicker).toHaveCSS("translate", "10px");
  await reload.click();
  await expect(slide(page).getByText("A harbour survey")).toBeVisible();
  await expect(tools(page)).toBeVisible();
  await expect(title).toHaveText("Tidal forms");
  await expect(kicker).toHaveCSS("translate", "none");
  await expect(undo(page)).toBeDisabled();
  // The next change is the only one saved.
  await selectTitle(page);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => saved.length).toBe(2);
  expect(saved[1]?.html).toContain("A harbour survey");
  expect(saved[1]?.html).toContain("translate: 1px");
  expect(saved[1]?.html).not.toContain("translate: 10px");
  expect(saved[1]?.html).not.toContain("Lost words");
});

test("filmstrip pictures follow edits and keep to the slides on screen", async ({
  page,
}) => {
  const saved = await open(page, field);
  const pics = page.locator(".oa-slides-film-pic");
  await expect(page.locator("[data-thumb='ready'] img")).toHaveCount(4);
  const first = pics.nth(0).locator("img");
  const second = pics.nth(1).locator("img");
  const [a, b] = [
    await first.getAttribute("src"),
    await second.getAttribute("src"),
  ];
  expect(a).toMatch(/^data:image\/(webp|jpeg);base64,/);
  // The drawing keeps the color its stylesheet gives it.
  const ink = await first.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const c = document.createElement("canvas");
    c.width = 960;
    c.height = 540;
    const g = c.getContext("2d");
    g?.drawImage(img, 0, 0, 960, 540);
    return Array.from(g?.getImageData(700, 90, 1, 1).data ?? []);
  });
  expect(Math.abs((ink[0] ?? 0) - 242)).toBeLessThan(12);
  expect(Math.abs((ink[1] ?? 0) - 79)).toBeLessThan(12);

  await selectTitle(page);
  await tools(page).getByRole("button", { name: "Color" }).click();
  await page.getByRole("button", { name: "Orange #f24f2e" }).click();
  await expect.poll(() => saved.length).toBe(1);
  await expect.poll(() => first.getAttribute("src")).not.toBe(a);
  expect(await second.getAttribute("src")).toBe(b);
  // Drawing the others never moved the slide on screen.
  await expect(now(page)).toHaveAttribute("data-slide-id", "tidal");
});

test("an empty slide says so and takes its first object", async ({ page }) => {
  const html = FIELD_NOTES_HTML.replace(
    /(<section class="[^"]*" data-slide-id="tidal">)[\s\S]*?(<\/section>)/,
    "$1$2",
  );
  expect(html).not.toBe(FIELD_NOTES_HTML);
  const savedUpdates = await open(page, { ...field, html });
  const notice = page.locator("[data-slide-notice='empty']");
  await expect(notice).toHaveText(
    "Empty slide. Insert text or a shape to begin.",
  );
  await tools(page).getByRole("button", { name: "Insert text" }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => savedUpdates.length).toBeGreaterThan(0);
});

test("a slide that is slow to load says so, and one that never loads can be retried", async ({
  page,
}) => {
  await page.clock.install();
  await wireRichDeckInlineEditMock(page, field);
  let stuck = true;
  await page.context().route("**/__view*", async (r) => {
    // Never answered: the frame stays blank, as on a dead connection.
    if (!stuck) await r.fallback();
  });
  await page.goto(`/a/${DECK_ID}`);
  await expect(page.locator("iframe.oa-vframe")).toBeAttached();
  const note = page.locator(".oa-slide-stage-note");
  await expect(note).toBeAttached();
  await page.clock.fastForward(1_000);
  await expect(note).toHaveText("Loading slide…");
  const add = page.getByRole("button", { name: "Add slide" });
  const pictures = page.locator(".oa-slides-film-pic");
  await expect(add).toHaveCount(0);
  await expect(pictures.nth(1)).toHaveText("Loading…");
  await page.clock.fastForward(60_000);
  await expect(note).toContainText("Slide preview unavailable.");
  await expect(pictures.nth(1)).toHaveText("Drift");
  stuck = false;
  await note.getByRole("button", { name: "Retry" }).click();
  await expect(note).toHaveCount(0);
  await expect(add).toBeVisible();
  await expect(slide(page).locator(".os-page[data-idx='0'] h1")).toBeVisible();
});

test("a slide that cannot be drawn shows its title and stays editable", async ({
  page,
}) => {
  // The route registered last wins: wire the deck, then block its drawing code.
  const { savedUpdates } = await wireRichDeckInlineEditMock(page, field);
  await page.context().route("**/_oa/snapshot*", (r) => r.abort());
  await page.goto(`/a/${DECK_ID}`);
  await expect(page.locator("[data-slide-notice='thumbnail']")).toContainText(
    "Thumbnail unavailable. You can still edit.",
  );
  await expect(page.locator(".oa-slides-film-pic").nth(0)).toHaveText(
    "Tidal forms",
  );
  await selectTitle(page);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => savedUpdates.length).toBe(1);
});

test("a deck of plain boxes keeps its own canvas and gets real pictures", async ({
  page,
}) => {
  const box = (id: string, text: string, bg: string, i: number) =>
    `<div class="os-page" data-idx="${i}"${i ? " hidden" : ""}><section data-slide-id="${id}" style="position:relative;width:960px;height:540px;background:${bg}"><div data-oa-el-id="${id}-t" style="position:absolute;left:80px;top:120px;width:600px;height:90px;font-size:64px;color:#ffffff">${text}</div></section></div>`;
  await wireRichDeckInlineEditMock(page, {
    manifest: {
      schemaVersion: 1,
      assets: [],
      slides: [
        { id: "one", title: "First box", text: "", alt: [] },
        { id: "two", title: "Second box", text: "", alt: [] },
      ],
    },
    html: FIELD_NOTES_HTML.replace(
      /<style>[\s\S]*?<\/style>/,
      BOX_STYLE,
    ).replace(
      /(id="os-frame"[^>]*>)[\s\S]*?(<\/div><\/div>\n<script>)/,
      `$1${box("one", "First box", "#1743b3", 0)}${box("two", "Second box", "#142d28", 1)}$2`,
    ),
  });
  await page.goto(`/a/${DECK_ID}`);
  await expect(page.locator("[data-slides-visual-canvas]")).toBeVisible();
  await expect(tools(page)).toHaveCount(0);
  await expect(outline(page)).toHaveCount(0);
  await expect(page.locator("iframe.oa-vframe")).toBeHidden();
  await expect(page.locator("[data-thumb='ready'] img")).toHaveCount(2);
});

for (const theme of ["light", "dark"] as const) {
  for (const hosted of [false, true]) {
    test(`390px: touch sizes, More menu and no overflow (${theme}, hosted=${hosted})`, async ({
      page,
    }) => {
      const saved = await open(page, {
        ...field,
        theme,
        hosted,
        width: 390,
        height: 844,
      });
      const title = await selectTitle(page);
      await expect(page.locator(".oa-slide-knob")).toHaveCount(4);
      await expectOutlineOn(page, title);
      const bar = await tools(page).boundingBox();
      const frame = await page.locator("iframe.oa-vframe").boundingBox();
      expect((bar?.y ?? 0) + (bar?.height ?? 999)).toBeLessThanOrEqual(
        frame?.y ?? 0,
      );
      expect(bar?.x).toBeGreaterThanOrEqual(0);
      expect((bar?.x ?? 0) + (bar?.width ?? 999)).toBeLessThanOrEqual(390);

      // One slide pixel is less than one screen pixel here: the drag still lands under the finger.
      const before = await title.boundingBox();
      const at = await middle(title);
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      await page.mouse.move(at.x + 30, at.y + 12, { steps: 5 });
      await page.mouse.up();
      await expect.poll(() => saved.length).toBe(1);
      const after = await title.boundingBox();
      expect(
        Math.abs((after?.x ?? 0) - (before?.x ?? 0) - 30),
      ).toBeLessThanOrEqual(1);

      // A finger has no Ctrl+Z: Undo is the first tool, 44px wide.
      expect((await undo(page).boundingBox())?.width).toBe(44);
      await undo(page).click();
      await expect.poll(() => saved.length).toBe(2);
      await expect
        .poll(async () =>
          Math.abs(((await title.boundingBox())?.x ?? 0) - (before?.x ?? 0)),
        )
        .toBeLessThan(1);
      await expect(undo(page)).toBeDisabled();

      const opener = page.getByRole("button", { name: "Slide 2 actions" });
      const more = page.locator("[data-slide-more-menu]");
      for (const close of ["Escape", "Close"]) {
        await opener.click();
        if (close === "Escape") await page.keyboard.press("Escape");
        else await more.getByRole("button", { name: "Close" }).click();
        await expect(more).toHaveCount(0);
        await expect(opener).toBeFocused();
      }
      await opener.click();
      await expect(more).toContainText("Slide 2");
      await more.getByRole("button", { name: "Move up" }).click();
      const moved = page.getByRole("button", {
        name: "Select slide 1 · Drift",
      });
      await expect(moved).toBeVisible();
      await expect(moved).toBeFocused();
      await expect(more).toHaveCount(0);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(0);
    });
  }
}

test("only Editing changes objects: Viewing and Present show none of it", async ({
  page,
}) => {
  await open(page, field);
  await selectTitle(page);
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Exit presentation" }),
  ).toBeVisible();
  await expect(tools(page)).toHaveCount(0);
  await expect(outline(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Exit presentation" }).click();
  await expect(tools(page)).toBeVisible();
  await page.getByRole("button", { name: "Slide mode: Editing" }).click();
  await page.getByRole("menuitem", { name: /Viewing/i }).click();
  await expect(tools(page)).toHaveCount(0);
  await expect(page.locator("[data-slides-filmstrip]")).toHaveCount(0);
});
