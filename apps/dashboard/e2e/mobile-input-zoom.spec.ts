// #3438 / #3448: Chromium verification of the >= 16px computed font-size CSS
// invariant, non-clipped input geometry, zero horizontal overflow, and
// pinch-zoom-preserving viewport meta across real mounted screens on phone
// (390px) and coarse-pointer tablet (810px) viewports, while confirming
// desktop (>= 768px fine-pointer) input sizes stay unchanged.
// Note: Playwright Chromium verifies the CSS invariant + viewport meta that
// prevents iOS Safari auto-zoom; Chromium itself does not emulate iOS Safari's
// native tap-to-zoom heuristic.
import {
  devices,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

const { defaultBrowserType: _bt, ...IPHONE } = devices["iPhone 14"];

interface FieldMetrics {
  label: string;
  fontSize: number;
  height: number;
  contentHeight: number;
  right: number;
  innerWidth: number;
}

async function measureLocator(locator: Locator): Promise<FieldMetrics> {
  await expect(locator).toBeVisible();
  return locator.evaluate((el) => {
    const htmlEl = el as HTMLElement;
    const rect = htmlEl.getBoundingClientRect();
    const cs = getComputedStyle(htmlEl);
    const fontSize = Number.parseFloat(cs.fontSize);
    const padY =
      Number.parseFloat(cs.paddingTop) + Number.parseFloat(cs.paddingBottom);
    const borderY =
      Number.parseFloat(cs.borderTopWidth) +
      Number.parseFloat(cs.borderBottomWidth);
    return {
      label:
        htmlEl.getAttribute("aria-label") ||
        htmlEl.getAttribute("placeholder") ||
        htmlEl.id ||
        htmlEl.tagName.toLowerCase(),
      fontSize,
      height: rect.height,
      contentHeight: rect.height - padY - borderY,
      right: rect.right,
      innerWidth: window.innerWidth,
    };
  });
}

async function assertMobileField(locator: Locator, context: string) {
  const m = await measureLocator(locator);
  expect(
    m.fontSize,
    `${context} (${m.label}) font-size`,
  ).toBeGreaterThanOrEqual(16);
  // Ensure the input box is never vertically clipped below its 16px glyph size
  // and stays within the viewport width.
  expect(m.height, `${context} (${m.label}) height`).toBeGreaterThanOrEqual(
    m.fontSize,
  );
  expect(
    m.contentHeight,
    `${context} (${m.label}) content height`,
  ).toBeGreaterThanOrEqual(m.fontSize - 1);
  expect(m.right, `${context} (${m.label}) right edge`).toBeLessThanOrEqual(
    m.innerWidth + 1,
  );
}

async function assertNoHorizontalOverflow(page: Page, context: string) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth, `${context} horizontal overflow`).toBeLessThanOrEqual(
    innerWidth,
  );
}

function measureVisibleFields(page: Page) {
  return page.evaluate(() => {
    const NON_TEXT = new Set([
      "hidden",
      "checkbox",
      "radio",
      "file",
      "button",
      "submit",
      "reset",
      "range",
      "color",
      "image",
    ]);
    const results: FieldMetrics[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
    )) {
      if (el instanceof HTMLInputElement) {
        const t = (el.getAttribute("type") ?? "text").toLowerCase();
        if (NON_TEXT.has(t) || el.disabled) continue;
      } else if (
        (el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement) &&
        el.disabled
      ) {
        continue;
      }
      if (el.getAttribute("aria-hidden") === "true" && el.tabIndex < 0)
        continue;
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (
        rect.width === 0 ||
        rect.height === 0 ||
        cs.visibility === "hidden" ||
        cs.display === "none"
      )
        continue;
      el.focus();
      const focusedCs = getComputedStyle(el);
      const fontSize = Number.parseFloat(focusedCs.fontSize);
      const padY =
        Number.parseFloat(focusedCs.paddingTop) +
        Number.parseFloat(focusedCs.paddingBottom);
      const borderY =
        Number.parseFloat(focusedCs.borderTopWidth) +
        Number.parseFloat(focusedCs.borderBottomWidth);
      const focusedRect = el.getBoundingClientRect();
      results.push({
        label:
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          el.id ||
          el.tagName.toLowerCase(),
        fontSize,
        height: focusedRect.height,
        contentHeight: focusedRect.height - padY - borderY,
        right: focusedRect.right,
        innerWidth: window.innerWidth,
      });
    }
    return {
      fields: results,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
}

test.describe("iPhone touch profile (390px & 810px coarse pointer)", () => {
  test.use(IPHONE);

  test("keeps pinch zoom enabled and computes >= 16px without clipping or overflow on Settings", async ({
    page,
  }) => {
    await page.goto("/settings/instance");
    const search = page.getByRole("searchbox");
    const instanceName = page.getByLabel("Instance name");
    await expect(search).toBeVisible();
    await expect(instanceName).toBeVisible();

    // Viewport meta must keep pinch zoom enabled.
    const viewportMeta = await page.evaluate(
      () =>
        document
          .querySelector('meta[name="viewport"]')
          ?.getAttribute("content") ?? "",
    );
    expect(viewportMeta).toContain("width=device-width");
    expect(viewportMeta).toContain("initial-scale=1.0");
    expect(viewportMeta).toContain("viewport-fit=cover");
    expect(viewportMeta).not.toMatch(/maximum-scale\s*=/i);
    expect(viewportMeta).not.toMatch(/user-scalable\s*=\s*(no|0)/i);

    // Phone touch viewport (390x844): every visible text field >= 16px, non-clipped, no overflow.
    const phone = await measureVisibleFields(page);
    expect(phone.fields.length).toBeGreaterThanOrEqual(2);
    for (const f of phone.fields) {
      expect(f.fontSize, `${f.label} at 390px`).toBeGreaterThanOrEqual(16);
      expect(
        f.contentHeight,
        `${f.label} content height at 390px`,
      ).toBeGreaterThanOrEqual(f.fontSize - 1);
      expect(f.right, `${f.label} right edge at 390px`).toBeLessThanOrEqual(
        f.innerWidth + 1,
      );
    }
    expect(phone.scrollWidth).toBeLessThanOrEqual(phone.innerWidth);

    // Resized above 767px (coarse-pointer tablet width): touch rule still keeps fields >= 16px.
    await page.setViewportSize({ width: 810, height: 1080 });
    const tablet = await measureVisibleFields(page);
    expect(tablet.fields.length).toBeGreaterThanOrEqual(2);
    for (const f of tablet.fields) {
      expect(f.fontSize, `${f.label} at 810px touch`).toBeGreaterThanOrEqual(
        16,
      );
      expect(
        f.contentHeight,
        `${f.label} content height at 810px touch`,
      ).toBeGreaterThanOrEqual(f.fontSize - 1);
    }
  });

  test("Library search, filter inputs, and Library v2 agent search compute >= 16px without clipping or overflow at 390px", async ({
    page,
  }) => {
    // Real Library /search route + Owner & Date range filter inputs (.sf-inp, .sf-dates input).
    await page.goto("/search");
    await assertMobileField(page.getByRole("searchbox"), "/search searchbox");
    await assertNoHorizontalOverflow(page, "/search");

    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "Add a person" }).click();
    await assertMobileField(
      page.getByLabel("Find owners"),
      "/search Find owners (.sf-inp)",
    );
    await assertNoHorizontalOverflow(page, "/search owner filter");

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Range…", exact: true }).click();
    await assertMobileField(
      page.getByLabel("From"),
      "/search date From (.sf-dates input)",
    );
    await assertMobileField(
      page.getByLabel("Through"),
      "/search date Through (.sf-dates input)",
    );
    await assertNoHorizontalOverflow(page, "/search date range");

    // Real Library Header v2 route + Agent search input (.libv2-agent-search).
    await page.goto("/?hosted=plan-team&mock=bus&flags=library.header_v2");
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    await page.locator("[data-library-filter-trigger]").click();
    const agentSearch = page
      .locator("[data-library-filter-popover]")
      .getByRole("textbox", { name: "Search agents" });
    await assertMobileField(agentSearch, "Library v2 agent search");
    await assertNoHorizontalOverflow(page, "Library v2 filter");
  });

  test("Viewer title rename, comment composer, Ask custom input, Chat composer, and Inbox filter inputs compute >= 16px without clipping or overflow at 390px", async ({
    page,
  }) => {
    // Real Viewer TitleBar inline title rename (.oa-vt-input), Comments, and Ask custom input.
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=deciders");
    await page.locator("[data-rename-title]").click();
    await assertMobileField(
      page.getByRole("textbox", { name: "Title" }),
      "Viewer TitleBar rename (.oa-vt-input)",
    );
    await assertNoHorizontalOverflow(page, "Viewer TitleBar rename");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: /asks? for you$/ }).click();
    const commentBox = page.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    await assertMobileField(commentBox, "Viewer comment composer");

    const mine = page
      .locator("[data-comment]")
      .filter({ hasText: "Which hero image goes on the launch post?" });
    await mine.locator("[data-option]").last().click();
    const askCustomBox = mine.locator("textarea");
    await assertMobileField(askCustomBox, "Ask custom textarea");
    await assertNoHorizontalOverflow(page, "Viewer comments & ask custom");

    // Real Viewer Chat composer (#oa-panel-chat .inp textarea).
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    const chatComposer = page.locator("#oa-panel-chat .inp textarea");
    await assertMobileField(chatComposer, "Viewer chat composer");
    await assertNoHorizontalOverflow(page, "Viewer chat");

    // Real Searchable Inbox query input + Save filter popover inputs.
    await page.goto("/inbox?flags=inbox.search_v2");
    const inboxSearch = page.locator("[data-inbox-search-input]");
    await assertMobileField(inboxSearch, "Inbox search input");
    await assertNoHorizontalOverflow(page, "Inbox search");

    // Enter a non-empty filter query so [data-inbox-save-query] is visible both
    // before and after PR #4212 (flat Inbox layout shows Save filter on active query).
    await inboxSearch.fill("type:ask");
    await inboxSearch.press("Enter");
    await page.locator("[data-inbox-save-query]").click();
    await assertMobileField(
      page.locator("[data-inbox-save-name]"),
      "Inbox save filter name",
    );
    await assertMobileField(
      page.locator("[data-inbox-save-query-input]"),
      "Inbox save filter query",
    );
    await assertNoHorizontalOverflow(page, "Inbox save filter popover");
  });
});

test.describe("desktop fine-pointer profile (1280x800)", () => {
  test.use({
    viewport: { width: 1280, height: 800 },
    hasTouch: false,
    isMobile: false,
  });

  test("preserves desktop input font sizes unchanged across real mounted screens", async ({
    page,
  }) => {
    // Settings: global searchbox + Field .control.
    await page.goto("/settings/instance");
    expect((await measureLocator(page.getByRole("searchbox"))).fontSize).toBe(
      13,
    );
    expect(
      (await measureLocator(page.getByLabel("Instance name"))).fontSize,
    ).toBe(14);

    // Library /search filters: .sf-inp and .sf-dates input.
    await page.goto("/search");
    await page.getByRole("button", { name: "Owner", exact: true }).click();
    expect(
      (await measureLocator(page.getByLabel("Find owners"))).fontSize,
    ).toBe(13);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Updated", exact: true }).click();
    await page.getByText("Pick a date range…", { exact: true }).click();
    expect((await measureLocator(page.getByLabel("From"))).fontSize).toBe(13);

    // Library Header v2: .libv2-agent-search.
    await page.goto("/?hosted=plan-team&mock=bus&flags=library.header_v2");
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    await page.locator("[data-library-filter-trigger]").click();
    expect(
      (
        await measureLocator(
          page
            .locator("[data-library-filter-popover]")
            .getByRole("textbox", { name: "Search agents" }),
        )
      ).fontSize,
    ).toBe(12);

    // Viewer Chat composer (#oa-panel-chat .inp textarea).
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    expect(
      (await measureLocator(page.locator("#oa-panel-chat .inp textarea")))
        .fontSize,
    ).toBe(13.5);

    // Viewer Ask custom textarea (the pre-v2 card: comments.ask_cards_v2 pinned off).
    await page.goto(
      "/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=comments.ask_cards_v2=false",
    );
    await page
      .getByRole("button", { name: /asks? for you$/ })
      .first()
      .click();
    const mine = page
      .locator("[data-comment]")
      .filter({ hasText: "Which hero image goes on the launch post?" });
    await mine.locator("[data-option]").last().click();
    expect((await measureLocator(mine.locator("textarea"))).fontSize).toBe(13);

    // Inbox search + Save filter inputs.
    await page.goto("/inbox?flags=inbox.search_v2");
    const inboxSearch = page.locator("[data-inbox-search-input]");
    expect((await measureLocator(inboxSearch)).fontSize).toBe(12.5);
    await inboxSearch.fill("type:ask");
    await inboxSearch.press("Enter");
    await page.locator("[data-inbox-save-query]").click();
    const saveNameFontSize = (
      await measureLocator(page.locator("[data-inbox-save-name]"))
    ).fontSize;
    expect([12, 12.5]).toContain(saveNameFontSize);
    const saveQueryFontSize = (
      await measureLocator(page.locator("[data-inbox-save-query-input]"))
    ).fontSize;
    expect([11.5, 12]).toContain(saveQueryFontSize);
  });
});
