// #6151: Real-server mobile touch (390px, hasTouch: true) and desktop (1280px)
// E2E verification for pinned Delete table toolbar (ZvChSS1z1PKiJtE5 v2) in both
// self-hosted and HOSTED=1 modes, light and dark. Zero sleeps.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { R, viewerPath } from "@oa/shared";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, publishViaApi, test } from "./fixtures";

const hosted = process.env.OA_E2E_HOSTED === "1";
const SHOTS_DIR = process.env.OA_SHOTS_6151_DIR;

test.skip(
  !hosted && process.env.OA_E2E_PLAN !== "paid",
  "Live Docs requires OA_E2E_PLAN=paid on self-hosts",
);

const POPULATED_DOC_MD = [
  "# API v2 Integration Guide",
  "",
  "This guide summarizes the core endpoints for partner bank integrations.",
  "",
  "## Endpoint Reference",
  "",
  "| Endpoint | Status | Notes |",
  "| :--- | :---: | :--- |",
  "| `GET /v2/accounts` | **Stable** | Returns balances and settlement metadata. Supports **cursor pagination**. |",
  "| `POST /v2/transfers` | **Stable** | Requires `Idempotency-Key`. Replaces ~~`/v1/payouts`~~. |",
  "| `WEBHOOK account.sync` | *Beta* | Fires within 5 seconds of ledger updates. See [retry rules](https://example.com/webhooks). |",
  "| `GET /v2/balances` | Legacy | Consolidated into `/v2/accounts` starting Q2 2027. |",
].join("\n");

async function setTheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  await page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
    try {
      localStorage.setItem("oa-theme", t);
    } catch {
      // ignore
    }
  }, scheme);
}

async function capture(page: Page, info: TestInfo, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: info.outputPath(`${name}.png`),
    animations: "disabled",
  });
  if (SHOTS_DIR) {
    mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({
      path: join(SHOTS_DIR, `${name}.png`),
      animations: "disabled",
    });
  }
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    overflow.scrollWidth,
    `Horizontal overflow: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
  ).toBeLessThanOrEqual(overflow.innerWidth + 1);
}

async function assertPinnedDeleteVisibleInViewport(
  toolbar: Locator,
  viewportWidth: number,
) {
  const pinSlot = toolbar.locator(".oa-tt-pin");
  const scrollStrip = toolbar.locator(".oa-tt-scroll");
  const delBtn = pinSlot.locator('[data-table-action="del-table"]');
  await expect(pinSlot).toBeVisible();
  await expect(scrollStrip).toBeVisible();
  await expect(delBtn).toBeVisible();

  const [tbBox, delBox, pinBox] = await Promise.all([
    toolbar.boundingBox(),
    delBtn.boundingBox(),
    pinSlot.boundingBox(),
  ]);
  expect(tbBox, "toolbar bounding box").not.toBeNull();
  expect(delBox, "Delete table button bounding box").not.toBeNull();
  expect(pinBox, "pinned slot bounding box").not.toBeNull();
  if (!tbBox || !delBox || !pinBox) return;

  expect(tbBox.x).toBeGreaterThanOrEqual(0);
  expect(tbBox.x + tbBox.width).toBeLessThanOrEqual(viewportWidth + 1);
  expect(delBox.x).toBeGreaterThanOrEqual(0);
  expect(delBox.x + delBox.width).toBeLessThanOrEqual(viewportWidth + 1);
  expect(delBox.x + delBox.width).toBeLessThanOrEqual(tbBox.x + tbBox.width);
  expect(delBox.width).toBeGreaterThanOrEqual(24);
  expect(delBox.height).toBeGreaterThanOrEqual(24);

  // Confirm scroll fade shadow is applied on .oa-tt-pin.
  const pinStyle = await pinSlot.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { boxShadow: cs.boxShadow, flexShrink: cs.flexShrink };
  });
  expect(pinStyle.boxShadow).not.toBe("none");
  expect(pinStyle.flexShrink).toBe("0");

  // On 390px, the middle strip overflows internally while Delete table stays pinned on-screen.
  if (viewportWidth <= 400) {
    const scrollMetrics = await scrollStrip.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    }));
    expect(scrollMetrics.scrollWidth).toBeGreaterThan(
      scrollMetrics.clientWidth,
    );
    expect(scrollMetrics.scrollLeft).toBe(0);
  }
}

test("Mobile 390px touch toolbar pins Delete table 1-tap visible, deletes empty tables cleanly, and restores via Undo (#6151)", async ({
  page,
  browser,
  member,
}, testInfo) => {
  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(hosted);
  const install = hosted ? "hosted" : "self-hosted";

  // 1. Desktop (1280px) light & dark parity on populated table (ZvChSS1z1PKiJtE5 v2)
  const populated = await publishViaApi(member.pat, {
    title: "API v2 Integration Guide",
    format: "doc",
    content: POPULATED_DOC_MD,
    comments: true,
  });

  await page.setViewportSize({ width: 1280, height: 860 });
  await setTheme(page, "light");
  await page.goto(`${viewerPath(populated.id)}?panel=closed`);

  const desktopTable = page.locator("table.oa-doc-table").first();
  await expect(desktopTable).toBeVisible();
  await desktopTable.locator("td").first().click();
  const desktopToolbar = page.locator("[data-doc-table-toolbar]");
  await expect(desktopToolbar).toBeVisible();
  await assertPinnedDeleteVisibleInViewport(desktopToolbar, 1280);

  // Desktop single-row strip fits without horizontal clipping.
  const desktopScroll = await desktopToolbar
    .locator(".oa-tt-scroll")
    .evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
  expect(desktopScroll.scrollWidth).toBeLessThanOrEqual(
    desktopScroll.clientWidth + 1,
  );
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-populated-1280-light`);

  await setTheme(page, "dark");
  await capture(page, testInfo, `${install}-populated-1280-dark`);

  // 2. Mobile 390px touch context (hasTouch: true, WebKit-compatible without isMobile)
  const storageState = await page.context().storageState();
  const mobileCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    storageState,
  });
  const mobilePage = await mobileCtx.newPage();

  try {
    // 2a. Populated table at 390px light & dark -> 1-tap Delete -> Undo -> restore BEFORE picker step
    await setTheme(mobilePage, "light");
    await mobilePage.goto(`${viewerPath(populated.id)}?panel=closed`);

    const mobPopTable = mobilePage.locator("table.oa-doc-table").first();
    await expect(mobPopTable).toBeVisible();
    await mobPopTable.locator("td").first().tap();
    const mobPopToolbar = mobilePage.locator("[data-doc-table-toolbar]");
    await expect(mobPopToolbar).toBeVisible();
    await assertPinnedDeleteVisibleInViewport(mobPopToolbar, 390);
    await assertNoHorizontalOverflow(mobilePage);
    await capture(mobilePage, testInfo, `${install}-populated-390-light`);

    await setTheme(mobilePage, "dark");
    await capture(mobilePage, testInfo, `${install}-populated-390-dark`);
    await setTheme(mobilePage, "light");

    // 1-tap Delete on populated table at 390px -> Undo banner appears -> tap Undo restores table
    await mobPopToolbar
      .locator('.oa-tt-pin [data-table-action="del-table"]')
      .tap();
    await expect(mobilePage.locator("table.oa-doc-table")).toHaveCount(0);
    const popDeletedBanner = mobilePage.locator("[data-table-deleted-banner]");
    await expect(popDeletedBanner).toBeVisible();
    await expect(popDeletedBanner).toContainText(
      "Table removed from document.",
    );
    const popUndoBtn = popDeletedBanner.locator("[data-table-undo-delete]");
    await expect(popUndoBtn).toBeVisible();
    const isCoarse = await mobilePage.evaluate(
      () => window.matchMedia("(pointer: coarse)").matches,
    );
    if (isCoarse) {
      await expect
        .poll(() =>
          popUndoBtn.evaluate((el) =>
            Number.parseFloat(getComputedStyle(el, "::after").height),
          ),
        )
        .toBeGreaterThanOrEqual(44);
    }
    await popUndoBtn.tap();
    await expect(mobilePage.locator("table.oa-doc-table")).toHaveCount(1);
    await expect(popDeletedBanner).toHaveCount(0);

    // 2b. Freshly inserted EMPTY table on 390px touch -> tap outside -> tap cell -> tap actions -> tap Delete table -> tap Undo delete
    const emptyDoc = await publishViaApi(member.pat, {
      title: "Mobile Empty Table Test",
      format: "doc",
      content: "Tap below to test inserting and deleting an empty table.",
      comments: true,
    });

    await setTheme(mobilePage, "light");
    await mobilePage.goto(`${viewerPath(emptyDoc.id)}?panel=closed`);
    const introPara = mobilePage
      .locator(".oa-doc-prose p", { hasText: "Tap below" })
      .first();
    await expect(introPara).toBeVisible();
    await introPara.tap();

    // Insert a 3x3 empty table via DocBottomBar Insert table popover using real .tap()
    const tableToolBtn = mobilePage.locator("[data-tool='table']");
    await expect(tableToolBtn).toBeEnabled();
    await tableToolBtn.tap();
    const popover = mobilePage.locator("[data-table-insert-popover]");
    await expect(popover).toBeVisible();
    await popover.locator('[data-gr="3"][data-gc="3"]').tap();
    await expect(popover).toBeHidden();

    const emptyTable = mobilePage.locator("table.oa-doc-table").first();
    await expect(emptyTable).toBeVisible();
    await expect(emptyTable.locator("tr")).toHaveCount(3);

    // Tap outside the table to deselect it, then tap back into an empty cell to verify 1-tap reveal.
    await introPara.tap();
    await expect(mobilePage.locator("[data-doc-table-toolbar]")).toHaveCount(0);

    await emptyTable.locator("td").first().tap();
    const emptyToolbar = mobilePage.locator("[data-doc-table-toolbar]");
    await expect(emptyToolbar).toBeVisible();
    await assertPinnedDeleteVisibleInViewport(emptyToolbar, 390);
    await assertNoHorizontalOverflow(mobilePage);
    await capture(mobilePage, testInfo, `${install}-empty-390-light`);

    await setTheme(mobilePage, "dark");
    await capture(mobilePage, testInfo, `${install}-empty-390-dark`);
    await setTheme(mobilePage, "light");

    // Touch-safe middle toolbar actions: tap Align center and Row Below without dropping selection.
    await emptyToolbar.locator('[data-table-action="align-center"]').tap();
    await expect(emptyTable.locator("th").first()).toHaveAttribute(
      "data-align",
      "center",
    );
    await emptyToolbar.locator('[data-table-action="add-row"]').tap();
    await expect(emptyTable.locator("tr")).toHaveCount(4);

    // 1-tap Delete table on the visible pinned trash button without scrolling the toolbar.
    await emptyToolbar
      .locator('.oa-tt-pin [data-table-action="del-table"]')
      .tap();
    await expect(mobilePage.locator("table.oa-doc-table")).toHaveCount(0);
    await expect(mobilePage.locator(".oa-doc-prose p").first()).toBeVisible();

    // Undo recovery banner appears cleanly at 390px and tapping Undo delete restores the table.
    const deletedBanner = mobilePage.locator("[data-table-deleted-banner]");
    await expect(deletedBanner).toBeVisible();
    await expect(deletedBanner).toContainText("Table removed from document.");
    await assertNoHorizontalOverflow(mobilePage);
    await capture(mobilePage, testInfo, `${install}-undo-banner-390-light`);

    await setTheme(mobilePage, "dark");
    await capture(mobilePage, testInfo, `${install}-undo-banner-390-dark`);
    await setTheme(mobilePage, "light");

    await deletedBanner.locator("[data-table-undo-delete]").tap();
    await expect(mobilePage.locator("table.oa-doc-table")).toHaveCount(1);
    await expect(
      mobilePage.locator("table.oa-doc-table").first().locator("tr"),
    ).toHaveCount(4);
    await expect(deletedBanner).toHaveCount(0);

    // Delete once more, wait for persistence ACK, reload and confirm deletion persisted.
    await mobilePage.locator("table.oa-doc-table td").first().tap();
    await expect(emptyToolbar).toBeVisible();
    await emptyToolbar
      .locator('.oa-tt-pin [data-table-action="del-table"]')
      .tap();
    await expect(mobilePage.locator("table.oa-doc-table")).toHaveCount(0);
    await expect(mobilePage.locator(".oa-doc")).not.toHaveAttribute(
      "data-reload-guard",
      /.+/,
    );
    await mobilePage.reload();
    await expect(introPara).toBeVisible();
    await expect(mobilePage.locator("table.oa-doc-table")).toHaveCount(0);
  } finally {
    await mobileCtx.close();
  }
});
