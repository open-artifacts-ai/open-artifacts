// #4250: TitleBar inline title rename input must never be clipped on mobile
// (390px light & dark, with and without a folder pill), must collapse secondary
// inline pills while editing and restore them on blur/Enter/Escape, must stay
// >= 16px on mobile touch/narrow screens, and must produce 0px viewport overflow.
import { devices, expect, type Page, test } from "@playwright/test";

const { defaultBrowserType: _bt, ...IPHONE } = devices["iPhone 14"];
const ARTIFACT_ID = "Cd5fGhJkLm6nPqRs"; // Landing page (filed in Q4 Launch when folders.enabled)

async function measureTitleRename(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(".oa-vt");
    const left = bar?.querySelector<HTMLElement>("[data-editing-title]");
    const h1 = bar?.querySelector<HTMLElement>("h1");
    const input = bar?.querySelector<HTMLInputElement>("input.oa-vt-input");
    if (!bar || !left || !h1 || !input) {
      throw new Error("Missing TitleBar editing elements");
    }
    const barRect = bar.getBoundingClientRect();
    const leftRect = left.getBoundingClientRect();
    const h1Rect = h1.getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    const h1Cs = getComputedStyle(h1);
    const inputCs = getComputedStyle(input);
    const fontSize = Number.parseFloat(inputCs.fontSize);
    const padY =
      Number.parseFloat(inputCs.paddingTop) +
      Number.parseFloat(inputCs.paddingBottom);
    const borderY =
      Number.parseFloat(inputCs.borderTopWidth) +
      Number.parseFloat(inputCs.borderBottomWidth);
    return {
      h1OverflowX: h1Cs.overflowX,
      h1OverflowY: h1Cs.overflowY,
      fontSize,
      inputHeight: inputRect.height,
      inputContentHeight: inputRect.height - padY - borderY,
      inputWidth: inputRect.width,
      inputLeft: inputRect.left,
      inputRight: inputRect.right,
      inputTop: inputRect.top,
      inputBottom: inputRect.bottom,
      h1Left: h1Rect.left,
      h1Right: h1Rect.right,
      h1Top: h1Rect.top,
      h1Bottom: h1Rect.bottom,
      leftLeft: leftRect.left,
      leftRight: leftRect.right,
      barLeft: barRect.left,
      barRight: barRect.right,
      barTop: barRect.top,
      barBottom: barRect.bottom,
      barScrollWidth: bar.scrollWidth,
      barClientWidth: bar.clientWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const withFolder of [false, true] as const) {
    test.describe(`390px ${colorScheme} (${withFolder ? "with" : "without"} folder pill)`, () => {
      test.use({ ...IPHONE, colorScheme });

      test("inline title rename is unclipped, >= 16px, collapses/restores mobile pills, and has 0px overflow", async ({
        page,
      }) => {
        const url = withFolder
          ? `/a/${ARTIFACT_ID}?flags=folders.enabled`
          : `/a/${ARTIFACT_ID}`;
        await page.goto(url);

        const bar = page.locator(".oa-vt").first();
        const renameBtn = bar.getByTitle("Rename");
        await expect(renameBtn).toBeVisible();
        await expect(bar.locator("[data-chip-opens-sheet]")).toBeVisible();
        await expect(bar.locator("[data-publisher]")).toBeVisible();
        if (withFolder) {
          await expect(bar.locator("[data-viewer-folder-pill]")).toBeVisible();
        } else {
          await expect(bar.locator("[data-viewer-folder-pill]")).toHaveCount(0);
        }

        // Open inline rename.
        await renameBtn.click();
        const input = bar.getByRole("textbox", { name: "Title" });
        await expect(input).toBeVisible();
        await expect(input).toBeFocused();

        // Secondary inline pills collapse on mobile while editing.
        await expect(bar.locator("[data-viewer-folder-pill]")).toHaveCount(0);
        await expect(bar.locator("[data-chip-opens-sheet]")).toHaveCount(0);
        await expect(bar.locator("[data-access-label]")).toHaveCount(0);
        await expect(bar.locator("[data-publisher]")).toHaveCount(0);

        const m = await measureTitleRename(page);

        // No overflow:hidden clipping on wrapping <h1>.
        expect(m.h1OverflowX).toBe("visible");
        expect(m.h1OverflowY).toBe("visible");

        // <Input> bounding box stays completely inside <h1>, left container, bar, and viewport.
        expect(m.inputLeft).toBeGreaterThanOrEqual(m.h1Left - 0.5);
        expect(m.inputRight).toBeLessThanOrEqual(m.h1Right + 0.5);
        expect(m.inputTop).toBeGreaterThanOrEqual(m.h1Top - 0.5);
        expect(m.inputBottom).toBeLessThanOrEqual(m.h1Bottom + 0.5);
        expect(m.inputLeft).toBeGreaterThanOrEqual(m.leftLeft - 0.5);
        expect(m.inputRight).toBeLessThanOrEqual(m.leftRight + 0.5);
        expect(m.inputLeft).toBeGreaterThanOrEqual(0);
        expect(m.inputRight).toBeLessThanOrEqual(m.innerWidth);
        // Breathing room inside the bar for the 2px+2px focus outline.
        expect(m.inputTop - m.barTop).toBeGreaterThanOrEqual(4);
        expect(m.barRight - m.inputRight).toBeGreaterThanOrEqual(4);

        // Comfortable width on 390px phone with secondary pills collapsed.
        expect(m.inputWidth).toBeGreaterThanOrEqual(240);

        // iOS Safari auto-zoom guard: >= 16px font-size and unclipped vertical height.
        expect(m.fontSize).toBeGreaterThanOrEqual(16);
        expect(m.inputHeight).toBeGreaterThanOrEqual(36);
        expect(m.inputContentHeight).toBeGreaterThanOrEqual(m.fontSize - 1);

        // Zero horizontal overflow in TitleBar or viewport.
        expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
        expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);

        // Escape restores secondary pills immediately.
        await input.press("Escape");
        await expect(input).toHaveCount(0);
        await expect(bar.locator("[data-chip-opens-sheet]")).toBeVisible();
        await expect(bar.locator("[data-publisher]")).toBeVisible();
        if (withFolder) {
          await expect(bar.locator("[data-viewer-folder-pill]")).toBeVisible();
        }

        // Blur restores secondary pills immediately.
        await bar.getByTitle("Rename").click();
        await expect(input).toBeVisible();
        await expect(bar.locator("[data-chip-opens-sheet]")).toHaveCount(0);
        await input.blur();
        await expect(input).toHaveCount(0);
        await expect(bar.locator("[data-chip-opens-sheet]")).toBeVisible();
        await expect(bar.locator("[data-publisher]")).toBeVisible();
        if (withFolder) {
          await expect(bar.locator("[data-viewer-folder-pill]")).toBeVisible();
        }

        // Enter saves and restores secondary pills immediately.
        await bar.getByTitle("Rename").click();
        await expect(input).toBeVisible();
        await input.fill("Updated Mobile Title");
        await input.press("Enter");
        await expect(input).toHaveCount(0);
        await expect(bar.getByTitle("Rename")).toHaveText(
          "Updated Mobile Title",
        );
        await expect(bar.locator("[data-chip-opens-sheet]")).toBeVisible();
        await expect(bar.locator("[data-publisher]")).toBeVisible();
        if (withFolder) {
          await expect(bar.locator("[data-viewer-folder-pill]")).toBeVisible();
        }
      });
    });
  }
}

test.describe("desktop and tablet viewports", () => {
  test("stays unclipped within 480px max width and keeps secondary pills at 1280px", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${ARTIFACT_ID}?flags=folders.enabled`);

    const bar = page.locator(".oa-vt").first();
    await expect(bar.locator("[data-viewer-folder-pill]")).toBeVisible();
    await bar.getByTitle("Rename").click();
    const input = bar.getByRole("textbox", { name: "Title" });
    await expect(input).toBeVisible();

    // Desktop keeps secondary pills visible while editing.
    await expect(bar.locator("[data-viewer-folder-pill]")).toBeVisible();
    await expect(bar.locator("[data-publisher]")).toBeVisible();

    const m = await measureTitleRename(page);
    expect(m.h1OverflowX).toBe("visible");
    expect(m.h1OverflowY).toBe("visible");
    expect(m.inputWidth).toBeGreaterThanOrEqual(200);
    expect(m.inputWidth).toBeLessThanOrEqual(480.5);
    expect(m.inputRight).toBeLessThanOrEqual(m.h1Right + 0.5);
    expect(m.inputRight).toBeLessThanOrEqual(m.leftRight + 0.5);
    expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
    expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);
  });

  test("stays unclipped without horizontal overflow at 680px tablet width", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 680, height: 800 });
    await page.goto(`/a/${ARTIFACT_ID}?flags=folders.enabled`);

    const bar = page.locator(".oa-vt").first();
    await bar.getByTitle("Rename").click();
    const input = bar.getByRole("textbox", { name: "Title" });
    await expect(input).toBeVisible();

    const m = await measureTitleRename(page);
    expect(m.h1OverflowX).toBe("visible");
    expect(m.h1OverflowY).toBe("visible");
    expect(m.inputRight).toBeLessThanOrEqual(m.h1Right + 0.5);
    expect(m.inputRight).toBeLessThanOrEqual(m.leftRight + 0.5);
    expect(m.inputRight).toBeLessThanOrEqual(m.innerWidth);
    expect(m.fontSize).toBeGreaterThanOrEqual(16);
    expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
    expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);
  });
});
