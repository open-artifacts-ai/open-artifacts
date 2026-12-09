// #3438 / #3448 + unlayered component CSS cascade verification:
// confirms focusable text fields compute >= 16px on mobile / coarse-pointer
// viewports without zooming or overflowing horizontally at 390px, while
// leaving desktop fine-pointer sizing completely unchanged.
import { devices, expect, type Page, test } from "@playwright/test";

const { defaultBrowserType: _bt, ...IPHONE } = devices["iPhone 14"];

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
    const results: {
      label: string;
      fontSize: number;
      scaleBefore: number;
      scaleAfter: number;
    }[] = [];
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
      const scaleBefore = window.visualViewport?.scale ?? 1;
      el.focus();
      const scaleAfter = window.visualViewport?.scale ?? 1;
      results.push({
        label:
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          el.id ||
          el.tagName.toLowerCase(),
        fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
        scaleBefore,
        scaleAfter,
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

  test("keeps pinch zoom enabled, computes >= 16px on focused text fields, and has no horizontal overflow at 390px", async ({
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

    // Phone touch viewport (390x844): every visible text field >= 16px, scale stays 1, no horizontal overflow.
    const phone = await measureVisibleFields(page);
    expect(phone.fields.length).toBeGreaterThanOrEqual(2);
    for (const f of phone.fields) {
      expect(f.fontSize, `${f.label} at 390px`).toBeGreaterThanOrEqual(16);
      expect(f.scaleAfter, `${f.label} viewport scale`).toBe(1);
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
      expect(f.scaleAfter, `${f.label} tablet viewport scale`).toBe(1);
    }
  });

  test("unlayered viewer, chat, library, and inbox text-field classes compute >= 16px while larger titles keep their size", async ({
    page,
  }) => {
    // Viewer + Chat route loads viewer.css, chat.css, passAsk.css.
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    const chatComposer = page.locator("#oa-panel-chat .inp textarea");
    await expect(chatComposer).toBeVisible();

    const viewerCheck = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.inset = "0 auto auto 0";
      host.style.visibility = "hidden";
      host.innerHTML = `
        <input class="oa-sug-reply-in" type="text" />
        <input class="oa-ask-input" type="text" />
        <input class="oa-chip-date-input" type="date" />
        <input class="pass-reason" type="text" />
        <input class="oa-doc-title" type="text" />
        <div class="oa-src-cm-host"><div class="cm-editor"><div class="cm-content" contenteditable="true"></div></div></div>
      `;
      document.body.append(host);
      const px = (sel: string) =>
        Number.parseFloat(
          getComputedStyle(host.querySelector(sel) as Element).fontSize,
        );
      const cmHost = host.querySelector(".oa-src-cm-host") as Element;
      const out = {
        chatTextarea: Number.parseFloat(
          getComputedStyle(
            document.querySelector("#oa-panel-chat .inp textarea") as Element,
          ).fontSize,
        ),
        sugReplyIn: px(".oa-sug-reply-in"),
        askInput: px(".oa-ask-input"),
        chipDateInput: px(".oa-chip-date-input"),
        passReason: px(".pass-reason"),
        docTitle: px(".oa-doc-title"),
        cmContent: px(".cm-content"),
        cmVar: getComputedStyle(cmHost)
          .getPropertyValue("--oa-src-editor-font-size")
          .trim(),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
      host.remove();
      return out;
    });

    expect(viewerCheck.chatTextarea).toBeGreaterThanOrEqual(16);
    expect(viewerCheck.sugReplyIn).toBeGreaterThanOrEqual(16);
    expect(viewerCheck.askInput).toBeGreaterThanOrEqual(16);
    expect(viewerCheck.chipDateInput).toBeGreaterThanOrEqual(16);
    expect(viewerCheck.passReason).toBeGreaterThanOrEqual(16);
    expect(viewerCheck.cmContent).toBeGreaterThanOrEqual(16);
    expect(viewerCheck.cmVar).not.toBe("");
    // Intentionally larger field must not be shrunk to 16px.
    expect(viewerCheck.docTitle).toBeGreaterThanOrEqual(26);
    expect(viewerCheck.scrollWidth).toBeLessThanOrEqual(viewerCheck.innerWidth);

    // Library route loads searchFilters.css and libraryHeaderV2.css.
    await page.goto("/");
    await expect(page.getByRole("searchbox")).toBeVisible();
    const libraryCheck = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.inset = "0 auto auto 0";
      host.style.visibility = "hidden";
      host.innerHTML = `
        <input class="sf-inp" type="text" />
        <div class="sf-dates"><input type="date" /></div>
        <input class="libv2-agent-search" type="text" />
      `;
      document.body.append(host);
      const px = (sel: string) =>
        Number.parseFloat(
          getComputedStyle(host.querySelector(sel) as Element).fontSize,
        );
      const out = {
        sfInp: px(".sf-inp"),
        sfDate: px(".sf-dates input"),
        agentSearch: px(".libv2-agent-search"),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
      host.remove();
      return out;
    });

    expect(libraryCheck.sfInp).toBeGreaterThanOrEqual(16);
    expect(libraryCheck.sfDate).toBeGreaterThanOrEqual(16);
    expect(libraryCheck.agentSearch).toBeGreaterThanOrEqual(16);
    expect(libraryCheck.scrollWidth).toBeLessThanOrEqual(
      libraryCheck.innerWidth,
    );

    // Inbox route loads searchable-inbox.css.
    await page.goto("/inbox");
    await expect(page.locator("#oa-main")).toBeVisible();
    const inboxCheck = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.inset = "0 auto auto 0";
      host.style.visibility = "hidden";
      host.innerHTML = `
        <input class="oa-ib-search-input" type="text" />
        <input class="oa-ib-save-input" type="text" />
        <input class="oa-ib-save-input mono" type="text" />
      `;
      document.body.append(host);
      const px = (sel: string) =>
        Number.parseFloat(
          getComputedStyle(host.querySelector(sel) as Element).fontSize,
        );
      const out = {
        searchInput: px(".oa-ib-search-input"),
        saveInput: px(".oa-ib-save-input:not(.mono)"),
        saveMono: px(".oa-ib-save-input.mono"),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
      host.remove();
      return out;
    });

    expect(inboxCheck.searchInput).toBeGreaterThanOrEqual(16);
    expect(inboxCheck.saveInput).toBeGreaterThanOrEqual(16);
    expect(inboxCheck.saveMono).toBeGreaterThanOrEqual(16);
    expect(inboxCheck.scrollWidth).toBeLessThanOrEqual(inboxCheck.innerWidth);
  });
});

test.describe("desktop fine-pointer profile (1280x800)", () => {
  test.use({
    viewport: { width: 1280, height: 800 },
    hasTouch: false,
    isMobile: false,
  });

  test("preserves desktop input font sizes unchanged", async ({ page }) => {
    await page.goto("/settings/instance");
    const search = page.getByRole("searchbox");
    const instanceName = page.getByLabel("Instance name");
    await expect(search).toBeVisible();
    await expect(instanceName).toBeVisible();

    const settingsSizes = await page.evaluate(() => {
      const searchEl = document.querySelector(
        'input[type="search"]',
      ) as Element;
      const instEl = document.querySelector(
        'input[id]:not([type="search"])',
      ) as Element;
      return {
        search: Number.parseFloat(getComputedStyle(searchEl).fontSize),
        instance: Number.parseFloat(getComputedStyle(instEl).fontSize),
      };
    });
    expect(settingsSizes.search).toBe(13);
    expect(settingsSizes.instance).toBe(14);

    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    await expect(page.locator("#oa-panel-chat .inp textarea")).toBeVisible();

    const viewerDesktop = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.inset = "0 auto auto 0";
      host.style.visibility = "hidden";
      host.innerHTML = `
        <input class="oa-sug-reply-in" type="text" />
        <input class="oa-ask-input" type="text" />
        <input class="oa-chip-date-input" type="date" />
        <input class="pass-reason" type="text" />
        <div class="oa-src-cm-host"></div>
      `;
      document.body.append(host);
      const px = (sel: string) =>
        Number.parseFloat(
          getComputedStyle(host.querySelector(sel) as Element).fontSize,
        );
      const out = {
        chatTextarea: Number.parseFloat(
          getComputedStyle(
            document.querySelector("#oa-panel-chat .inp textarea") as Element,
          ).fontSize,
        ),
        sugReplyIn: px(".oa-sug-reply-in"),
        askInput: px(".oa-ask-input"),
        chipDateInput: px(".oa-chip-date-input"),
        passReason: px(".pass-reason"),
        cmVar: getComputedStyle(
          host.querySelector(".oa-src-cm-host") as Element,
        )
          .getPropertyValue("--oa-src-editor-font-size")
          .trim(),
      };
      host.remove();
      return out;
    });

    expect(viewerDesktop.chatTextarea).toBe(13.5);
    expect(viewerDesktop.sugReplyIn).toBe(12);
    expect(viewerDesktop.askInput).toBe(13);
    expect(viewerDesktop.chipDateInput).toBe(12);
    expect(viewerDesktop.passReason).toBe(14);
    expect(viewerDesktop.cmVar).toBe("");
  });
});
