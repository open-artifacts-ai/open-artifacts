// #6117 Slice 2: Real-server E2E verification (self-hosted and HOSTED=1)
// for Editable Tables & Full GFM in Docs at 1280px & 390px, light & dark.
// Zero sleeps; supports OA_SHOTS_6117_DIR for side-by-side DoR visual comparison.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { R, viewerPath } from "@oa/shared";
import type { Page, TestInfo } from "@playwright/test";
import {
  expect,
  freshEmail,
  publishViaApi,
  signInAsPerson,
  test,
} from "./fixtures";

const hosted = process.env.OA_E2E_HOSTED === "1";
const SHOTS_DIR = process.env.OA_SHOTS_6117_DIR;

test.skip(
  !hosted && process.env.OA_E2E_PLAN !== "paid",
  "Live Docs requires OA_E2E_PLAN=paid on self-hosts",
);

const FINQORE_DOC_MD = [
  "# API v2 Integration Guide",
  "",
  "This guide summarizes the core endpoints for partner bank integrations.",
  "",
  "## Endpoint Reference",
  "",
  "| Endpoint | Status | Notes | Latency |",
  "| :--- | :---: | :--- | ---: |",
  "| `GET /v2/accounts` | **Stable** | Returns balances and settlement metadata. Supports **cursor pagination**. | 42 ms |",
  "| `POST /v2/transfers` | **Stable** | Requires `Idempotency-Key`. Replaces ~~`/v1/payouts`~~. | 118 ms |",
  "| `WEBHOOK account.sync` | *Beta* | Fires within 5 seconds of ledger updates. See [retry rules](https://example.com/webhooks). | 95 ms |",
  "| `GET /v2/balances` | Legacy | Consolidated into `/v2/accounts` starting Q2 2027. Supports `a \\| b`. | 164 ms |",
  "",
  "## Alert Callouts",
  "",
  "> [!NOTE]",
  "> Ledger balances refresh asynchronously after each settlement batch completes.",
  "",
  "> [!TIP]",
  "> Send an `Idempotency-Key` header on retries so duplicate requests return the original transfer ID.",
  "",
  "> [!IMPORTANT]",
  "> Webhook endpoints must respond with `2xx` within 5 seconds before exponential backoff begins.",
  "",
  "> [!WARNING]",
  "> Legacy `GET /v2/balances` responses omit pending holds after May 1, 2027.",
  "",
  "> [!CAUTION]",
  "> Rotating your signing secret immediately invalidates active webhook signatures across all environments.",
  "",
  "#### Webhook Signature Verification",
  "",
  "##### Timestamp Tolerance Window",
  "",
  "###### Replay Protection Notes",
  "",
  "Track migration checks directly inline, link reference specs such as https://docs.finqore.example/v2/webhooks, and cite details with numbered footnotes.[^1]",
  "",
  "- [x] Migrate transfer creation to `POST /v2/transfers`",
  "- [ ] Verify `account.sync` webhook handler in staging",
  "- Validate HMAC signature header against raw request body",
  "- [ ] Remove legacy `/v1/payouts` fallback flag",
  "",
  "[^1]: Finqore delivers webhook events at least once; deduplicate using the `event_id` field.",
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

test("Editable tables and full GFM render, edit, persist, and refuse read-only edits across 1280px & 390px, light & dark (#6117)", async ({
  page,
  browser,
  member,
}, testInfo) => {
  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(hosted);
  const install = hosted ? "hosted" : "self-hosted";

  const { id } = await publishViaApi(member.pat, {
    title: "API v2 Integration Guide",
    format: "doc",
    content: FINQORE_DOC_MD,
    comments: true,
  });

  // 1. Desktop (1280px) light & dark visual states + insert popover + GFM blocks
  await page.setViewportSize({ width: 1280, height: 860 });
  await setTheme(page, "light");
  await page.goto(`${viewerPath(id)}?panel=closed`);

  const table = page.locator("table.oa-doc-table").first();
  await expect(table).toBeVisible();
  await expect(table.locator("th")).toHaveCount(4);
  await expect(table.locator("td")).toHaveCount(16);
  await expect(table.locator("td code").first()).toHaveText("GET /v2/accounts");
  await expect(table.locator("th").nth(0)).toHaveAttribute(
    "data-align",
    "left",
  );
  await expect(table.locator("th").nth(1)).toHaveAttribute(
    "data-align",
    "center",
  );
  await expect(table.locator("th").nth(3)).toHaveAttribute(
    "data-align",
    "right",
  );

  for (const kind of ["note", "tip", "important", "warning", "caution"]) {
    const alertEl = page.locator(`blockquote.oa-alert[data-alert="${kind}"]`);
    await expect(alertEl).toBeVisible();
    await expect(alertEl.locator(".oa-alert-title svg")).toBeVisible();
  }
  await expect(page.locator(".oa-doc-prose h4")).toHaveText(
    "Webhook Signature Verification",
  );
  await expect(page.locator(".oa-doc-prose h5")).toHaveText(
    "Timestamp Tolerance Window",
  );
  await expect(page.locator(".oa-doc-prose h6")).toHaveText(
    "Replay Protection Notes",
  );
  await expect(
    page.locator('.oa-doc-prose sup[data-footnote-ref="1"]'),
  ).toBeVisible();
  await expect(
    page.locator('.oa-doc-prose div[data-footnote-def="1"]'),
  ).toBeVisible();

  // Click first body cell -> floating table toolbar + active cell/column/row highlights
  await table.locator("td").first().click();
  const toolbar = page.locator("[data-doc-table-toolbar]");
  await expect(toolbar).toBeVisible();
  await expect(table.locator("td.cell-selected")).toHaveCount(1);
  await expect(table.locator("th.col-active")).toHaveCount(1);
  await expect(table.locator("tr.row-active")).toHaveCount(1);
  await expect(page.locator('[data-table-edge="add-col"]')).toBeVisible();
  await expect(page.locator('[data-table-edge="add-row"]')).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-editable-1280-light`);

  // Dark desktop shot
  await setTheme(page, "dark");
  await capture(page, testInfo, `${install}-editable-1280-dark`);

  // Insert Table 4x4 grid popover shot (light)
  await setTheme(page, "light");
  const tableToolBtn = page.locator("[data-tool='table']");
  await expect(tableToolBtn).toBeEnabled();
  await tableToolBtn.click();
  const popover = page.locator("[data-table-insert-popover]");
  await expect(popover).toBeVisible();
  await expect(popover.locator(".oa-pop-title")).toHaveText("Insert 3×3 table");
  await expect(popover.locator(".oa-grid-cell")).toHaveCount(16);
  await capture(page, testInfo, `${install}-insert-1280-light`);
  await tableToolBtn.click();
  await expect(popover).toBeHidden();

  // GFM alerts + H4-H6 + footnotes shot (light & dark)
  await page
    .locator('.oa-doc-prose div[data-footnote-def="1"]')
    .scrollIntoViewIfNeeded();
  await capture(page, testInfo, `${install}-gfm-1280-light`);
  await setTheme(page, "dark");
  await capture(page, testInfo, `${install}-gfm-1280-dark`);

  // 2. Mobile 390px: contained horizontal table scroll, zero viewport overflow, right edge handle hidden
  await page.setViewportSize({ width: 390, height: 844 });
  await table.scrollIntoViewIfNeeded();
  await table.locator("td").first().click();
  await expect(toolbar).toBeVisible();
  await expect(page.locator('[data-table-edge="add-col"]')).toBeHidden();
  await expect(page.locator('[data-table-edge="add-row"]')).toBeVisible();
  const tableScroll = await page
    .locator(".oa-table-wrap")
    .first()
    .evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
  expect(tableScroll.scrollWidth).toBeGreaterThan(tableScroll.clientWidth);
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-editable-390-dark`);
  await setTheme(page, "light");
  await capture(page, testInfo, `${install}-editable-390-light`);

  // 3. Real table editing operations + reload persistence
  await page.setViewportSize({ width: 1280, height: 860 });
  await table.locator("td").first().click();
  await expect(toolbar).toBeVisible();

  // Align col 0 center
  await toolbar.locator('[data-table-action="align-center"]').click();
  await expect(table.locator("th").first()).toHaveAttribute(
    "data-align",
    "center",
  );

  // Add row via toolbar
  await toolbar.locator('[data-table-action="add-row"]').click();
  await expect(table.locator("tr")).toHaveCount(6);

  // Add column via right edge + handle
  await page.locator('[data-table-edge="add-col"]').click();
  await expect(table.locator("th")).toHaveCount(5);

  // Tab from last cell adds a new row
  const lastCell = table.locator("tr").last().locator("td").last();
  await lastCell.scrollIntoViewIfNeeded();
  await lastCell.click();
  await expect(lastCell).toHaveClass(/cell-selected/);
  await page.keyboard.press("Tab");
  await expect(table.locator("tr")).toHaveCount(7);
  await page.keyboard.type("NEW_ENDPOINT");
  await expect(table).toContainText("NEW_ENDPOINT");

  // Insert a second 2x2 table via the 4x4 grid popover
  await tableToolBtn.click();
  await expect(popover).toBeVisible();
  await popover.locator('[data-gr="2"][data-gc="2"]').click();
  await expect(page.locator("table.oa-doc-table")).toHaveCount(2);

  // Wait for server storage ACK (reload guard clears) then reload and verify persistence
  await expect(page.locator(".oa-doc")).not.toHaveAttribute(
    "data-reload-guard",
    /.+/,
  );
  await page.reload();
  await expect(page.locator("table.oa-doc-table")).toHaveCount(2);
  await expect(page.locator("table.oa-doc-table").first()).toContainText(
    "NEW_ENDPOINT",
  );
  await expect(
    page.locator("table.oa-doc-table").first().locator("th").first(),
  ).toHaveAttribute("data-align", "center");

  // 4. Read-only / Viewer mode check: share read-only with a second user and verify zero edit chrome & refusal
  const viewerEmail = freshEmail("viewer6117");
  const shareRes = await page.request.put(R.shares(id), {
    headers: { "X-OA-Request": "1" },
    data: { email: viewerEmail, role: "viewer" },
  });
  expect(shareRes.ok(), await shareRes.text()).toBe(true);

  const viewerCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const viewerPage = await viewerCtx.newPage();
  try {
    await signInAsPerson(viewerPage, viewerEmail);
    await setTheme(viewerPage, "light");
    await viewerPage.goto(`${viewerPath(id)}?panel=closed`);

    const roTable = viewerPage.locator("table.oa-doc-table").first();
    await expect(roTable).toBeVisible();
    await expect(roTable).toContainText("NEW_ENDPOINT");
    await expect(viewerPage.locator(".oa-table-stage").first()).toHaveClass(
      /read-only/,
    );
    await expect(viewerPage.locator("[data-doc-table-toolbar]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-table-edge]")).toHaveCount(0);
    await expect(viewerPage.locator("[data-doc-bottom-bar]")).toHaveCount(0);
    await expect(viewerPage.locator(".ProseMirror")).toHaveAttribute(
      "contenteditable",
      "false",
    );
    await assertNoHorizontalOverflow(viewerPage);
    await capture(viewerPage, testInfo, `${install}-readonly-390-light`);

    await viewerPage.setViewportSize({ width: 1280, height: 860 });
    await assertNoHorizontalOverflow(viewerPage);
    await capture(viewerPage, testInfo, `${install}-readonly-1280-light`);
  } finally {
    await viewerCtx.close();
  }
});
