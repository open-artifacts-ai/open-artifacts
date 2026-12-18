import { expect, type Locator, type Page, test } from "@playwright/test";

const url = `/a/Cd5fGhJkLm6nPqRs?mock=agents&asks=1&pageagent=own&flags=viewer.top_nav_v2${process.env.HOSTED === "1" ? "&hosted=1" : ""}`;
const note = (page: Page) =>
  page.getByRole("textbox", { name: "Comment on the whole page" });
const open = (page: Page) =>
  page.getByRole("button", { name: /^Comments/ }).first();

async function atHeight(sheet: Locator, height: number) {
  await expect
    .poll(() =>
      sheet.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return [Math.round(rect.height), rect.bottom, el.scrollTop];
      }),
    )
    .toEqual([height, 844, 0]);
}

test.describe("phone Comments", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the handle follows a drag, snaps, and leaves dismissal to the backdrop, close or Escape", async ({
    page,
  }) => {
    await page.goto(url);
    const opener = open(page);
    await opener.tap();
    const sheet = page.locator("[data-flat-shelf][data-sheet-height]");
    const handle = sheet.locator("[data-sheet-handle]");
    await atHeight(sheet, 422);
    await expect(handle).toHaveCSS("touch-action", "none");
    await expect(sheet.getByRole("button", { name: "Write" })).toHaveCount(0);

    const drag = async (delta: number, during: number, end: number) => {
      const start = await handle.evaluate(
        (el) => el.getBoundingClientRect().top + 10,
      );
      await page.mouse.move(195, start);
      await page.mouse.down();
      await page.mouse.move(195, start + delta, { steps: 4 });
      await atHeight(sheet, during);
      await page.mouse.up();
      await atHeight(sheet, end);
    };
    await drag(-100, 522, 760);
    await drag(100, 660, 422);
    await drag(100, 422, 422);
    await handle.tap();
    await atHeight(sheet, 760);
    await page
      .locator("[data-sheet-backdrop]")
      .tap({ position: { x: 70, y: 30 } });
    await expect(sheet).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.tap();
    await atHeight(sheet, 422);
    await sheet.getByRole("button", { name: "Close panel" }).tap();
    await expect(opener).toBeFocused();
    await opener.press("Enter");
    await atHeight(sheet, 422);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test("filters and composer scroll past a long Ask, while tabs keep the reading position and draft", async ({
    page,
  }) => {
    await page.goto(url);
    await open(page).tap();
    const sheet = page.locator("[data-flat-shelf]");
    const tab = sheet.getByRole("tabpanel", { name: /Comments/ });
    const handle = sheet.locator("[data-sheet-handle]");
    const ask = tab
      .locator("[data-thread]")
      .filter({ hasText: "Which layout do we ship?" });
    const tabs = sheet.getByRole("tablist");
    const filters = tab.getByRole("group", { name: "Filter comments" });
    await expect(ask).toBeVisible();
    await expect(note(page)).toBeInViewport({ ratio: 1 });
    await note(page).tap();
    await atHeight(sheet, 760);
    await note(page).fill("Keep this draft");
    const trigger = sheet.locator("[data-notify-trigger]");
    await trigger.tap();
    await page.getByRole("menuitemcheckbox", { name: /OA Design/ }).tap();
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAccessibleName("No one is notified");
    await handle.tap();
    await atHeight(sheet, 422);
    const top = await tabs.boundingBox();
    // Read far enough to clear the whole note, toolbar and filters.
    await ask.evaluate((el) => {
      const box = el.closest('[role="tabpanel"]');
      if (!box) throw Error("No comments tab");
      box.scrollTop +=
        el.getBoundingClientRect().top - box.getBoundingClientRect().top;
    });
    await expect(ask).toBeInViewport();
    await expect(note(page)).not.toBeInViewport();
    await expect(sheet.locator("[data-oa-actions]")).not.toBeInViewport();
    await expect(filters).not.toBeInViewport();
    await expect(handle).toBeInViewport({ ratio: 1 });
    expect(await tabs.boundingBox()).toEqual(top);
    const at = await tab.evaluate((el) => el.scrollTop);
    expect(at).toBeGreaterThan(0);
    await tabs.getByRole("tab", { name: "Info" }).tap();
    await expect(note(page)).toHaveCount(0);
    await atHeight(sheet, 422);
    await tabs.getByRole("tab", { name: /Comments/ }).tap();
    await expect.poll(() => tab.evaluate((el) => el.scrollTop)).toBe(at);
    await expect(note(page)).toHaveValue("Keep this draft");
    await expect(trigger).toHaveAccessibleName("No one is notified");
    await tab.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(filters).toBeInViewport({ ratio: 1 });
    await expect(note(page)).toBeInViewport({ ratio: 1 });
  });

  test("crossing 600px leaves the desktop and tablet inspector intact", async ({
    page,
  }) => {
    await page.goto(url);
    await open(page).tap();
    const shelf = page.locator("[data-flat-shelf]");
    await note(page).fill("A draft across breakpoints");
    for (const width of [600, 601, 1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(shelf.locator("[data-sheet-handle]")).toHaveCount(
        width <= 600 ? 1 : 0,
      );
      await expect(shelf).toHaveCSS(
        "position",
        width <= 600 ? "fixed" : width === 601 ? "absolute" : "relative",
      );
      await expect(note(page)).toHaveValue("A draft across breakpoints");
      if (width > 600) {
        await shelf.locator("[data-thread]").last().scrollIntoViewIfNeeded();
        await expect(note(page)).not.toBeInViewport();
        await note(page).scrollIntoViewIfNeeded();
      }
    }
    await atHeight(shelf, 422);
    // Rotate while the pointer is captured. The panel outlives the handle.
    await page.mouse.move(195, 432);
    await page.mouse.down();
    await page.mouse.move(195, 332);
    await atHeight(shelf, 522);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(shelf.locator("[data-sheet-handle]")).toHaveCount(0);
    await page.mouse.up();
    await page.setViewportSize({ width: 390, height: 844 });
    await atHeight(shelf, 422);
    await expect(note(page)).toHaveValue("A draft across breakpoints");
  });

  test("a mention picker clears the tabs when its field scrolls away", async ({
    page,
  }) => {
    await page.goto(url);
    await open(page).tap();
    await note(page).fill("Check this @");
    const sheet = page.locator("[data-flat-shelf]");
    await atHeight(sheet, 760);
    const menu = page.getByRole("listbox");
    await expect(menu.getByRole("option").first()).toBeInViewport();
    const tab = sheet.getByRole("tabpanel", { name: /Comments/ });
    await tab.evaluate((box) => {
      const picker = document.querySelector('[role="listbox"]');
      if (!picker) throw Error("No picker");
      box.scrollTop +=
        picker.getBoundingClientRect().top -
        box.getBoundingClientRect().top +
        40;
    });
    // The top of the picker would cover the tab row if it floated outside the scroller.
    const tabs = sheet.getByRole("tablist");
    await expect
      .poll(() =>
        tabs.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(r.left + 50, r.bottom - 12),
          );
        }),
      )
      .toBe(true);
    await expect(menu).toBeHidden();
    await expect(note(page)).not.toBeInViewport();
  });
});

test("flag off keeps the desktop Comments column and classic phone sheet", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(
    url
      .replace("viewer.top_nav_v2", "viewer.top_nav_v2=false")
      .replace("&asks=1", ""),
  );
  await open(page).click();
  await expect(
    page.getByRole("complementary", { name: "Comments" }),
  ).toBeVisible();
  await expect(
    page.locator("[data-flat-shelf], [data-sheet-handle]"),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page).click();
  const classic = page.getByRole("dialog", { name: "Comments" });
  await atHeight(classic, 422);
  await classic.locator("[data-sheet-handle]").click();
  await atHeight(classic, 760);
  await expect(classic.getByRole("tab", { name: /Decisions/ })).toBeVisible();
});
