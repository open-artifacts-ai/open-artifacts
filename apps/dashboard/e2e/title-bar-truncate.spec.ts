// #4268: Desktop TitleBar (> 600px, including 1024px and 1280px) must stay on
// one single row with a long title + folder pill + visibility badge + publisher
// chip, truncating the title with ellipsis (`scrollWidth > clientWidth`) and
// showing the full title in a clean tooltip on hover (both editable and
// read-only titles), while preserving the <= 600px two-row mobile layout.
import { expect, type Page, test } from "@playwright/test";

const ARTIFACT_ID = "Cd5fGhJkLm6nPqRs"; // Landing page (filed in Q4 Launch when folders=1)
const LONG_TITLE =
  "Quarterly planning notes: calibration study, harness results and the follow-ups nobody owns yet";

async function measureDesktopTitleBar(page: Page, editable: boolean) {
  return page.evaluate((isEditable) => {
    const bar = document.querySelector<HTMLElement>("[data-topnav-bar2]");
    const bar1 = document.querySelector<HTMLElement>("[data-topnav-bar1]");
    const left = bar?.children[0] as HTMLElement | undefined;
    const right = bar?.children[1] as HTMLElement | undefined;
    const h1 = bar?.querySelector<HTMLElement>("h1");
    const titleTarget = isEditable
      ? bar?.querySelector<HTMLElement>("h1 [data-rename-title]")
      : h1;
    const folderInBreadcrumb = Boolean(
      bar1
        ?.querySelector('nav[aria-label="Breadcrumb"]')
        ?.textContent?.includes("Q4 Launch"),
    );
    const publisher = bar?.querySelector<HTMLElement>("[data-publisher]");
    if (!bar || !left || !right || !h1 || !titleTarget) {
      throw new Error("Missing TopNavV2 elements");
    }

    const barRect = bar.getBoundingClientRect();
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    const h1Rect = h1.getBoundingClientRect();
    const h1CenterY = h1Rect.top + h1Rect.height / 2;

    const rightControls = Array.from(
      right.querySelectorAll<HTMLElement>("button, a"),
    )
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          width: r.width,
          height: r.height,
          top: r.top,
          bottom: r.bottom,
          right: r.right,
          centerY: r.top + r.height / 2,
        };
      })
      .filter((r) => r.width > 0 && r.height > 0);

    const maxCenterDelta = rightControls.reduce(
      (max, c) => Math.max(max, Math.abs(c.centerY - h1CenterY)),
      0,
    );
    const maxControlRight = rightControls.reduce(
      (max, c) => Math.max(max, c.right),
      0,
    );

    const titleCs = getComputedStyle(titleTarget);
    return {
      barHeight: barRect.height,
      barScrollWidth: bar.scrollWidth,
      barClientWidth: bar.clientWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      leftRight: leftRect.right,
      rightLeft: rightRect.left,
      rightTop: rightRect.top,
      rightBottom: rightRect.bottom,
      h1Top: h1Rect.top,
      h1Bottom: h1Rect.bottom,
      rightControlCount: rightControls.length,
      maxCenterDelta,
      maxControlRight,
      titleScrollWidth: titleTarget.scrollWidth,
      titleClientWidth: titleTarget.clientWidth,
      titleTextOverflow: titleCs.textOverflow,
      titleOverflowX: titleCs.overflowX,
      titleWhiteSpace: titleCs.whiteSpace,
      hasNativeTitleAttr: titleTarget.hasAttribute("title"),
      folderVisible: folderInBreadcrumb,
      publisherVisible: Boolean(
        publisher && publisher.getBoundingClientRect().width > 0,
      ),
    };
  }, editable);
}

for (const width of [1280, 1024] as const) {
  for (const mode of [
    {
      name: "editable title",
      editable: true,
      url: `/a/${ARTIFACT_ID}/v/2?folders=1&widest=1&mock=foryou`,
    },
    {
      name: "read-only title",
      editable: false,
      url: `/a/${ARTIFACT_ID}/v/2?folders=1&widest=1&role=guest`,
    },
  ] as const) {
    test(`${width}px ${mode.name}: single-row TitleBar, ellipsis truncation, and full-title tooltip on hover`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      const expectedTitle =
        !mode.editable && width === 1280
          ? `${LONG_TITLE} - Supplemental Architecture Review Notes and Verification Appendix`
          : LONG_TITLE;
      if (!mode.editable && width === 1280) {
        await page.addInitScript(
          ({ id, title }) => {
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const res = await origFetch(input, init);
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.href
                    : input.url;
              if (
                (!init?.method || init.method.toUpperCase() === "GET") &&
                url.includes(`/api/v1/artifacts/${id}`) &&
                new URL(url, location.origin).pathname ===
                  `/api/v1/artifacts/${id}`
              ) {
                const json = (await res.clone().json()) as Record<
                  string,
                  unknown
                >;
                return new Response(JSON.stringify({ ...json, title }), {
                  status: res.status,
                  statusText: res.statusText,
                  headers: res.headers,
                });
              }
              return res;
            };
          },
          { id: ARTIFACT_ID, title: expectedTitle },
        );
      }
      await page.goto(mode.url);

      const bar = page.locator("[data-topnav-bar2]").first();
      const titleTarget = mode.editable
        ? bar.locator("h1 [data-rename-title]")
        : bar.locator("h1");
      await expect(titleTarget).toBeVisible();
      if (mode.editable) {
        await expect(
          page
            .locator("[data-topnav-bar1]")
            .getByRole("navigation", { name: "Breadcrumb" }),
        ).toContainText("Q4 Launch");
      }
      await expect(bar.locator("[data-publisher]")).toBeVisible();
      await expect(bar).toContainText("Restricted");

      // Wait until publisher stage settles on a single row with zero overflow.
      await expect
        .poll(async () => {
          const m = await measureDesktopTitleBar(page, mode.editable);
          return (
            m.barScrollWidth <= m.barClientWidth && m.titleClientWidth > 60
          );
        })
        .toBe(true);

      const m = await measureDesktopTitleBar(page, mode.editable);

      // (a) Single-row TitleBar height: right controls share the exact vertical band as the title.
      expect(m.barHeight).toBeLessThan(64);
      expect(m.rightControlCount).toBeGreaterThanOrEqual(3);
      expect(m.maxCenterDelta).toBeLessThanOrEqual(6);
      expect(m.rightTop).toBeLessThan(m.h1Bottom);
      expect(m.rightBottom).toBeGreaterThan(m.h1Top);
      expect(m.rightLeft).toBeGreaterThanOrEqual(m.leftRight - 1);
      expect(m.maxControlRight).toBeLessThanOrEqual(m.innerWidth);
      expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);

      // Secondary metadata pills remain visible alongside the truncated title (breadcrumb hidden for guests).
      if (mode.editable) expect(m.folderVisible).toBe(true);
      expect(m.publisherVisible).toBe(true);

      // (b) Title truncates cleanly with ellipsis.
      expect(m.titleTextOverflow).toBe("ellipsis");
      expect(m.titleOverflowX).toBe("hidden");
      expect(m.titleWhiteSpace).toBe("nowrap");
      expect(m.titleClientWidth).toBeGreaterThan(60);
      expect(m.titleScrollWidth).toBeGreaterThan(m.titleClientWidth);
      expect(m.hasNativeTitleAttr).toBe(false);

      // (c) Full title tooltip appears on hover.
      await titleTarget.hover();
      const tooltip = page.locator('[data-slot="tooltip-content"]').first();
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText(expectedTitle);
      if (mode.editable) {
        await expect(tooltip).toContainText("Click to rename");
      } else {
        await expect(tooltip).not.toContainText("Click to rename");
      }

      // Moving pointer away dismisses the tooltip.
      await page.mouse.move(width - 20, 400);
      await expect(tooltip).toHaveCount(0);
    });
  }
}

test("390px mobile preserves two-row phone layout with long title", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/a/${ARTIFACT_ID}/v/2?folders=1&widest=1&mock=foryou`);

  const bar = page.locator("[data-topnav-mobile]").first();
  await expect(bar.locator("h1 [data-rename-title]")).toBeVisible();
  await expect(
    bar.getByRole("button", { name: /^Published by / }),
  ).toBeVisible();

  const m = await bar.evaluate((el) => {
    const left = el.children[0] as HTMLElement;
    const right = el.children[1] as HTMLElement;
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    const btn = el.querySelector<HTMLElement>("h1 [data-rename-title]");
    return {
      barHeight: el.getBoundingClientRect().height,
      leftBottom: leftRect.bottom,
      rightTop: rightRect.top,
      titleScrollWidth: btn?.scrollWidth ?? 0,
      titleClientWidth: btn?.clientWidth ?? 0,
      barScrollWidth: el.scrollWidth,
      barClientWidth: el.clientWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });

  // Two-row phone bar: right controls sit on row 2 below row 1, under 100px tall, 0px overflow.
  expect(m.rightTop).toBeGreaterThanOrEqual(m.leftBottom - 1);
  expect(m.barHeight).toBeGreaterThan(64);
  expect(m.barHeight).toBeLessThan(100);
  expect(m.titleScrollWidth).toBeGreaterThan(m.titleClientWidth);
  expect(m.barScrollWidth).toBeLessThanOrEqual(m.barClientWidth);
  expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth);
});

for (const width of [1280, 390] as const) {
  test(`${width}px rename: Enter and Escape refocus title without opening tooltip, while keyboard Tab focus still opens it`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/a/${ARTIFACT_ID}?folders=1`);

    const bar = page
      .locator(width > 600 ? "[data-topnav-bar2]" : "[data-topnav-mobile]")
      .first();
    const renameBtn = bar.locator("h1 [data-rename-title]");
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    await expect(renameBtn).toBeVisible();
    if (width > 600) {
      await expect(
        page
          .locator("[data-topnav-bar1]")
          .getByRole("navigation", { name: "Breadcrumb" }),
      ).toContainText("Q4 Launch");
    }

    // Escape exits rename and returns focus to the title button with no tooltip.
    await renameBtn.click();
    const input = bar.getByRole("textbox", { name: "Title" });
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    await input.press("Escape");
    await expect(input).toHaveCount(0);
    await expect(renameBtn).toBeFocused();
    await expect(tooltip).toHaveCount(0);

    // Enter saves rename and returns focus to the title button with no tooltip.
    await renameBtn.click();
    await expect(input).toBeVisible();
    await input.fill("Renamed Without Tooltip Flash");
    await input.press("Enter");
    await expect(input).toHaveCount(0);
    await expect(renameBtn).toHaveText("Renamed Without Tooltip Flash");
    await expect(renameBtn).toBeFocused();
    await expect(tooltip).toHaveCount(0);

    // Normal keyboard Tab focus onto the title button still opens the tooltip.
    await page.keyboard.press("Tab");
    await expect(renameBtn).not.toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(renameBtn).toBeFocused();
    await expect(tooltip.first()).toBeVisible();
    await expect(tooltip.first()).toContainText(
      "Renamed Without Tooltip Flash",
    );
    await expect(tooltip.first()).toContainText("Click to rename");
  });
}
