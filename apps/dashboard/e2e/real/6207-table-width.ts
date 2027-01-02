// #6207: Real-server E2E verification (self-hosted and HOSTED=1) for adjustable
// Doc table width beyond prose margins (Fit / Wide / Full + left resize grip +
// keyboard resize + dynamic sidebar clamping + 390px mobile + Viewing mode).
// Zero sleeps; supports OA_SHOTS_6207_DIR for side-by-side DoR v2 comparison.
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
const SHOTS_DIR = process.env.OA_SHOTS_6207_DIR;

test.skip(
  !hosted && process.env.OA_E2E_PLAN !== "paid",
  "Live Docs requires OA_E2E_PLAN=paid on self-hosts",
);

const TABLE_WIDTH_DOC_MD = [
  "# API v2 Integration Guide",
  "",
  "Use this table to check endpoint status, retry rules and typical response times before connecting your first bank account.",
  "",
  "| Endpoint | Status | Notes | Latency |",
  "| :--- | :---: | :--- | ---: |",
  "| `GET /v2/accounts` | **Stable** | Returns balances and settlement metadata. Supports **cursor pagination**. | 42 ms |",
  "| `POST /v2/transfers` | **Stable** | Requires `Idempotency-Key`. Replaces ~~`/v1/payouts`~~. | 118 ms |",
  "| `WEBHOOK account.sync` | *Beta* | Fires within 5 seconds of ledger updates. See [retry rules](https://example.com/webhooks). | 95 ms |",
  "| `GET /v2/balances` | Legacy | Consolidated into `/v2/accounts` starting Q2 2027. | 164 ms |",
  "",
  "## Retrying a transfer",
  "",
  "Reuse the original idempotency key if a request times out. This prevents a second transfer when the first request succeeded.",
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

async function measureTableGeometry(page: Page) {
  return page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>(".oa-table-stage");
    const prose = document.querySelector<HTMLElement>(".oa-doc-prose");
    const pane = document.querySelector<HTMLElement>(".oa-doc-scroll");
    if (!stage || !prose || !pane) return null;
    const sr = stage.getBoundingClientRect();
    const pr = prose.getBoundingClientRect();
    return {
      savedWidth: stage.getAttribute("data-table-width"),
      stageWidth: Math.round(sr.width),
      stageCenter: sr.left + sr.width / 2,
      proseWidth: Math.round(pr.width),
      proseCenter: pr.left + pr.width / 2,
      paneWidth: Math.round(pane.clientWidth),
      stageLeft: Math.round(sr.left),
      stageRight: Math.round(sr.right),
    };
  });
}

test(
  "Adjustable Doc table width (Fit / Wide / Full + left grip + keyboard resize + sidebar clamping + 390px + Viewing) (#6207)",
  { tag: "@smoke" },
  async ({ page, browser, member }, testInfo) => {
    const me = await (await page.request.get(R.me)).json();
    expect(!!me.instance.hosted).toBe(hosted);
    const install = hosted ? "hosted" : "self-hosted";

    const { id } = await publishViaApi(member.pat, {
      title: "API v2 Integration Guide",
      format: "doc",
      content: TABLE_WIDTH_DOC_MD,
      comments: true,
    });

    // 1. Desktop (1280px) light: Fit -> Wide -> Full presets, centering, menu, dark theme
    await page.setViewportSize({ width: 1280, height: 860 });
    await setTheme(page, "light");
    await page.goto(`${viewerPath(id)}?panel=closed`);

    const table = page.locator("table.oa-doc-table").first();
    await expect(table).toBeVisible();
    await table.locator("td").first().click();

    const toolbar = page.locator("[data-doc-table-toolbar]");
    await expect(toolbar).toBeVisible();
    const widthBtn = toolbar.locator('[data-table-action="width"]');
    await expect(widthBtn).toBeVisible();
    await expect(widthBtn).toContainText("Fit");

    const grip = page.locator("[data-table-resize-grip]");
    await expect(grip).toBeVisible();
    await expect(grip).toHaveAttribute("role", "slider");
    await expect(page.locator('[data-table-edge="add-col"]')).toBeVisible();

    const fitGeo = await measureTableGeometry(page);
    if (!fitGeo) throw new Error("Missing fit geometry");
    expect(Math.abs(fitGeo.stageWidth - fitGeo.proseWidth)).toBeLessThanOrEqual(
      2,
    );
    await assertNoHorizontalOverflow(page);
    await capture(page, testInfo, `${install}-fit-1280-light`);

    // Open width menu and capture light menu state
    await widthBtn.click();
    const menu = page.locator("[data-table-width-menu]");
    await expect(menu).toBeVisible();
    await expect(menu.locator('[role="menuitemradio"]')).toHaveCount(3);
    await expect(
      menu.locator('[data-table-width-option="fit"]'),
    ).toHaveAttribute("aria-checked", "true");
    await capture(page, testInfo, `${install}-menu-1280-light`);

    // Select Wide -> expands beyond prose margins and stays centered
    await menu.locator('[data-table-width-option="wide"]').click();
    await expect(menu).toHaveCount(0);
    await expect(widthBtn).toContainText("Wide");
    await expect(table.locator("td.cell-selected")).toHaveCount(1);

    await expect
      .poll(async () => {
        const g = await measureTableGeometry(page);
        return g ? g.stageWidth - g.proseWidth : 0;
      })
      .toBeGreaterThan(100);
    const wideGeo = await measureTableGeometry(page);
    if (!wideGeo) throw new Error("Missing wide geometry");
    expect(
      Math.abs(wideGeo.stageCenter - wideGeo.proseCenter),
    ).toBeLessThanOrEqual(2);
    await assertNoHorizontalOverflow(page);
    await capture(page, testInfo, `${install}-wide-1280-light`);

    await setTheme(page, "dark");
    await capture(page, testInfo, `${install}-wide-1280-dark`);
    await setTheme(page, "light");

    // Select Full -> fills pane minus 64px (32px clearance per side for left grip + right add-col)
    await widthBtn.click();
    await page.locator('[data-table-width-option="full"]').click();
    await expect(widthBtn).toContainText("Full");
    await expect
      .poll(async () => {
        const g = await measureTableGeometry(page);
        return g ? Math.abs(g.stageWidth - (g.paneWidth - 64)) : 999;
      })
      .toBeLessThanOrEqual(3);
    const fullClosedGeo = await measureTableGeometry(page);
    if (!fullClosedGeo) throw new Error("Missing full geometry");
    await assertNoHorizontalOverflow(page);
    await capture(page, testInfo, `${install}-full-1280-light`);

    await setTheme(page, "dark");
    await widthBtn.click();
    await expect(menu).toBeVisible();
    await capture(page, testInfo, `${install}-full-menu-1280-dark`);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await setTheme(page, "light");

    // 2. Open Comments sidebar -> Full table clamps cleanly without overflow, then restores when closed
    const commentsBtn = page.getByRole("button", { name: /Comments/i }).first();
    await expect(commentsBtn).toBeVisible();
    await commentsBtn.click();
    await expect
      .poll(async () => {
        const g = await measureTableGeometry(page);
        return g ? g.paneWidth : 9999;
      })
      .toBeLessThan(fullClosedGeo.paneWidth - 100);
    const fullCommentsGeo = await measureTableGeometry(page);
    if (!fullCommentsGeo) throw new Error("Missing comments geometry");
    expect(fullCommentsGeo.stageWidth).toBeLessThan(fullClosedGeo.stageWidth);
    expect(
      Math.abs(fullCommentsGeo.stageWidth - (fullCommentsGeo.paneWidth - 64)),
    ).toBeLessThanOrEqual(3);
    await assertNoHorizontalOverflow(page);
    await capture(page, testInfo, `${install}-full-comments-1280-light`);

    // Close Comments sidebar -> Full width restores cleanly
    await commentsBtn.click();
    await expect
      .poll(async () => {
        const g = await measureTableGeometry(page);
        return g ? g.stageWidth : 0;
      })
      .toBeGreaterThan(fullCommentsGeo.stageWidth + 100);

    // 3. Left-edge drag resize -> custom pixel width + single-step Undo + Escape cancel
    await widthBtn.click();
    await page.locator('[data-table-width-option="fit"]').click();
    await expect(widthBtn).toContainText("Fit");

    const gripBox = await grip.boundingBox();
    if (!gripBox) throw new Error("Missing grip bounding box");
    const startX = gripBox.x + gripBox.width / 2;
    const startY = gripBox.y + gripBox.height / 2;

    // Drag left by 130px (+260px symmetric width), then press Escape to cancel
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX - 130, startY, { steps: 4 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(widthBtn).toContainText("Fit");

    // Drag left by 130px and release -> commits custom pixel width
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX - 130, startY, { steps: 5 });
    await page.mouse.up();
    await expect(widthBtn).toContainText(/\d+ px/);
    const customLabel = (await widthBtn.innerText()).trim();
    const customPxMatch = /(\d+) px/.exec(customLabel);
    if (!customPxMatch) {
      throw new Error(`Expected custom pixel label, got: ${customLabel}`);
    }
    const savedCustomPx = Number(customPxMatch[1]);
    expect(savedCustomPx).toBeGreaterThan(fitGeo.proseWidth + 150);

    // Open menu to verify "Custom · NNN px" note
    await widthBtn.click();
    await expect(page.locator("[data-table-width-custom-note]")).toHaveText(
      `Custom · ${savedCustomPx} px`,
    );
    await capture(page, testInfo, `${install}-custom-1280-light`);
    await page.keyboard.press("Escape");

    // Single Undo on focused grip reverts drag back to Fit
    await grip.focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(widthBtn).toContainText("Fit");

    // 4. Keyboard resize on left grip: ArrowLeft (+8px), Shift+ArrowLeft (+1px), End (Full), Home (Fit), then persist Wide across reload
    await grip.focus();
    const beforeNow = Number(await grip.getAttribute("aria-valuenow"));
    await page.keyboard.press("ArrowLeft");
    await expect(grip).toHaveAttribute("aria-valuenow", String(beforeNow + 8));
    await page.keyboard.press("Shift+ArrowLeft");
    await expect(grip).toHaveAttribute("aria-valuenow", String(beforeNow + 9));
    await page.keyboard.press("End");
    await expect(widthBtn).toContainText("Full");
    await page.keyboard.press("Home");
    await expect(widthBtn).toContainText("Fit");

    await widthBtn.click();
    await page.locator('[data-table-width-option="wide"]').click();
    await expect(widthBtn).toContainText("Wide");

    // Wait for server storage ACK then reload and confirm Wide persists
    await expect(page.locator(".oa-doc")).not.toHaveAttribute(
      "data-reload-guard",
      /.+/,
    );
    await page.reload();
    await expect(table).toBeVisible();
    await expect
      .poll(async () => {
        const g = await measureTableGeometry(page);
        return g ? g.savedWidth : null;
      })
      .toBe("wide");
    const reloadedGeo = await measureTableGeometry(page);
    if (!reloadedGeo) throw new Error("Missing reloaded geometry");
    expect(reloadedGeo.stageWidth).toBeGreaterThan(
      reloadedGeo.proseWidth + 100,
    );

    // 5. Mobile 390px: collapses to 100% + horizontal scroll, grip hidden, width + Delete pinned
    await page.setViewportSize({ width: 390, height: 844 });
    await table.locator("td").first().click();
    await expect(toolbar).toBeVisible();
    await expect(grip).toBeHidden();
    await expect(page.locator('[data-table-edge="add-col"]')).toBeHidden();
    await expect(widthBtn).toBeVisible();
    await expect(
      toolbar.locator('.oa-tt-pin [data-table-action="del-table"]'),
    ).toBeVisible();

    const mobGeo = await measureTableGeometry(page);
    if (!mobGeo) throw new Error("Missing mobile geometry");
    expect(Math.abs(mobGeo.stageWidth - mobGeo.proseWidth)).toBeLessThanOrEqual(
      2,
    );
    const wrapScroll = await page
      .locator(".oa-table-wrap")
      .first()
      .evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
    expect(wrapScroll.scrollWidth).toBeGreaterThan(wrapScroll.clientWidth);
    await assertNoHorizontalOverflow(page);
    await capture(page, testInfo, `${install}-390-light`);

    await widthBtn.click();
    await expect(menu).toBeVisible();
    await capture(page, testInfo, `${install}-390-menu-light`);
    await page.keyboard.press("Escape");

    await setTheme(page, "dark");
    await capture(page, testInfo, `${install}-390-dark`);
    await setTheme(page, "light");

    // 6. Viewing / Read-Only mode: second user sees persisted Wide table with zero toolbar/grip/handles
    const viewerEmail = freshEmail("viewer6207");
    const shareRes = await page.request.put(R.shares(id), {
      headers: { "X-OA-Request": "1" },
      data: { email: viewerEmail, role: "viewer" },
    });
    expect(shareRes.ok(), await shareRes.text()).toBe(true);

    const viewerCtx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    });
    const viewerPage = await viewerCtx.newPage();
    try {
      await signInAsPerson(viewerPage, viewerEmail);
      await setTheme(viewerPage, "light");
      await viewerPage.goto(`${viewerPath(id)}?panel=closed`);

      const roTable = viewerPage.locator("table.oa-doc-table").first();
      await expect(roTable).toBeVisible();
      await expect(viewerPage.locator(".oa-table-stage").first()).toHaveClass(
        /read-only/,
      );
      await expect(viewerPage.locator("[data-doc-table-toolbar]")).toHaveCount(
        0,
      );
      await expect(viewerPage.locator("[data-table-resize-grip]")).toHaveCount(
        0,
      );
      await expect(viewerPage.locator("[data-table-edge]")).toHaveCount(0);
      await expect(viewerPage.locator(".ProseMirror")).toHaveAttribute(
        "contenteditable",
        "false",
      );

      await expect
        .poll(async () => {
          const g = await measureTableGeometry(viewerPage);
          return g ? g.stageWidth - g.proseWidth : 0;
        })
        .toBeGreaterThan(100);
      await assertNoHorizontalOverflow(viewerPage);
      await capture(viewerPage, testInfo, `${install}-viewing-wide-1280-light`);
    } finally {
      await viewerCtx.close();
    }
  },
);
