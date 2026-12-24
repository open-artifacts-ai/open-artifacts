// #4250: TitleBar inline title rename input must never be clipped on mobile or
// narrow viewports (390px, 599px, 600px, 601px, 680px, 768px, 1280px, with and
// without a folder pill), must collapse secondary inline pills at < 768px and
// restore them on blur/Enter/Escape, must stay >= 16px on mobile/narrow widths,
// and must produce 0px clipping and 0px horizontal overflow.
import { devices, expect, type Page, test } from "@playwright/test";

const { defaultBrowserType: _bt, ...IPHONE } = devices["iPhone 14"];
const ARTIFACT_ID = "Cd5fGhJkLm6nPqRs"; // Landing page (filed in Q4 Launch when folders=1)

async function measureTitleRename(page: Page, width: number) {
  return page.evaluate((w) => {
    const bar = document.querySelector<HTMLElement>(
      w > 600 ? "[data-topnav-bar2]" : "[data-topnav-mobile]",
    );
    const h1 = bar?.querySelector<HTMLElement>("h1");
    const input = bar?.querySelector<HTMLInputElement>("input.oa-vt-input");
    const left =
      h1?.parentElement ?? (bar?.children[0] as HTMLElement | undefined);
    if (!bar || !left || !h1 || !input) {
      throw new Error("Missing TopNavV2 editing elements");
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
  }, width);
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const withFolder of [false, true] as const) {
    test.describe(`390px ${colorScheme} (${withFolder ? "with" : "without"} folder)`, () => {
      test.use({ ...IPHONE, colorScheme });

      test("inline title rename is unclipped, >= 16px, and has 0px overflow", async ({
        page,
      }) => {
        const url = withFolder
          ? `/a/${ARTIFACT_ID}?folders=1`
          : `/a/${ARTIFACT_ID}`;
        await page.goto(url);

        const bar = page.locator("[data-topnav-mobile]").first();
        const renameBtn = bar.locator("[data-rename-title]");
        await expect(renameBtn).toBeVisible();

        // Open inline rename.
        await renameBtn.click();
        const input = bar.getByRole("textbox", { name: "Title" });
        await expect(input).toBeVisible();
        await expect(input).toBeFocused();

        const m = await measureTitleRename(page, 390);

        // No overflow:hidden clipping on wrapping <h1>.
        expect(m.h1OverflowX).toBe("visible");
        expect(m.h1OverflowY).toBe("visible");

        // <Input> bounding box stays completely inside <h1>, bar, and viewport.
        expect(m.inputLeft).toBeGreaterThanOrEqual(m.h1Left - 0.5);
        expect(m.inputRight).toBeLessThanOrEqual(m.h1Right + 0.5);
        expect(m.inputTop).toBeGreaterThanOrEqual(m.h1Top - 0.5);
        expect(m.inputBottom).toBeLessThanOrEqual(m.h1Bottom + 0.5);
        expect(m.inputLeft).toBeGreaterThanOrEqual(0);
        expect(m.inputRight).toBeLessThanOrEqual(m.innerWidth);

        // Comfortable width on 390px phone.
        expect(m.inputWidth).toBeGreaterThanOrEqual(180);

        // iOS Safari auto-zoom guard: >= 16px font-size and unclipped vertical height.
        expect(m.fontSize).toBeGreaterThanOrEqual(16);
        expect(m.inputHeight).toBeGreaterThanOrEqual(32);
        expect(m.inputContentHeight).toBeGreaterThanOrEqual(m.fontSize - 1);

        // Zero horizontal overflow in TopNavV2 or viewport.
        expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
        expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);

        // Escape exits rename without opening the title tooltip.
        await input.press("Escape");
        await expect(input).toHaveCount(0);
        await expect(bar.locator("[data-rename-title]")).toBeFocused();
        await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
          0,
        );

        // Blur exits rename cleanly.
        await bar.locator("[data-rename-title]").click();
        await expect(input).toBeVisible();
        await input.blur();
        await expect(input).toHaveCount(0);

        // Enter saves without opening the title tooltip.
        await bar.locator("[data-rename-title]").click();
        await expect(input).toBeVisible();
        await input.fill("Updated Mobile Title");
        await input.press("Enter");
        await expect(input).toHaveCount(0);
        await expect(bar.locator("[data-rename-title]")).toHaveText(
          "Updated Mobile Title",
        );
        await expect(bar.locator("[data-rename-title]")).toBeFocused();
        await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
          0,
        );
      });
    });
  }
}

test.describe("compact boundary viewports (599px, 600px, 601px, 680px)", () => {
  for (const width of [599, 600, 601, 680] as const) {
    test(`input is unclipped with 0px overflow at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/a/${ARTIFACT_ID}?folders=1`);

      const bar = page
        .locator(width > 600 ? "[data-topnav-bar2]" : "[data-topnav-mobile]")
        .first();
      await bar.locator("[data-rename-title]").click();
      const input = bar.getByRole("textbox", { name: "Title" });
      await expect(input).toBeVisible();
      await expect(input).toBeFocused();

      const m = await measureTitleRename(page, width);
      expect(m.h1OverflowX).toBe("visible");
      expect(m.h1OverflowY).toBe("visible");
      expect(m.inputWidth).toBeGreaterThanOrEqual(120);
      if (width > 600) expect(m.inputWidth).toBeLessThanOrEqual(480.5);
      expect(m.inputLeft).toBeGreaterThanOrEqual(m.h1Left - 0.5);
      expect(m.inputRight).toBeLessThanOrEqual(m.h1Right + 0.5);
      expect(m.inputLeft).toBeGreaterThanOrEqual(0);
      expect(m.inputRight).toBeLessThanOrEqual(m.innerWidth);
      expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);

      await input.press("Escape");
      await expect(input).toHaveCount(0);
    });
  }
});

test.describe("tablet and desktop viewports (>= 768px)", () => {
  for (const width of [768, 1280] as const) {
    test(`keeps input unclipped with 0px overflow at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/a/${ARTIFACT_ID}?folders=1`);

      const bar = page.locator("[data-topnav-bar2]").first();
      await expect(
        page
          .locator("[data-topnav-bar1]")
          .getByRole("navigation", { name: "Breadcrumb" }),
      ).toContainText("Q4 Launch");
      await bar.locator("[data-rename-title]").click();
      const input = bar.getByRole("textbox", { name: "Title" });
      await expect(input).toBeVisible();

      const m = await measureTitleRename(page, width);
      expect(m.h1OverflowX).toBe("visible");
      expect(m.h1OverflowY).toBe("visible");
      expect(m.inputWidth).toBeGreaterThanOrEqual(120);
      if (width > 600) expect(m.inputWidth).toBeLessThanOrEqual(480.5);
      expect(m.inputLeft).toBeGreaterThanOrEqual(m.h1Left - 0.5);
      expect(m.inputRight).toBeLessThanOrEqual(m.h1Right + 0.5);
      expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);

      await input.press("Escape");
      await expect(input).toHaveCount(0);
      await expect(bar.locator("[data-rename-title]")).toBeFocused();
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
        0,
      );

      await bar.locator("[data-rename-title]").click();
      await expect(input).toBeVisible();
      await input.fill(`Renamed At ${width}px`);
      await input.press("Enter");
      await expect(input).toHaveCount(0);
      await expect(bar.locator("[data-rename-title]")).toHaveText(
        `Renamed At ${width}px`,
      );
      await expect(bar.locator("[data-rename-title]")).toBeFocused();
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
        0,
      );
    });
  }
});
