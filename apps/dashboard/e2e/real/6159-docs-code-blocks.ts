// #6159: Real-server E2E verification (self-hosted and HOSTED=1) for
// Syntax highlighting, pinned header (searchable language picker + Copy button),
// and DocBottomBar Code block insertion popover in Collaborative Docs
// (DoR v2 QqhbZpVqYjMYbZS4) across 1280px & 390px, light & dark, edit & read-only.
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
const SHOTS_DIR = process.env.OA_SHOTS_6159_DIR;

test.skip(
  !hosted && process.env.OA_E2E_PLAN !== "paid",
  "Live Docs requires OA_E2E_PLAN=paid on self-hosts",
);

const WEBHOOK_GUIDE_MD = [
  "# Webhook verification guide",
  "",
  "Every webhook request includes an `X-Signature-256` header computed with your signing secret. Verify the raw request body using `verifySignature` before parsing or dispatching events.",
  "",
  "## 1. Verify the request signature",
  "",
  "Drop this TypeScript helper into your request handler. In Edit mode, select the language label to search and change syntax highlighting; click Copy to copy the raw snippet.",
  "",
  "```typescript",
  "// Reject requests whose HMAC digest does not match.",
  'import { createHmac, timingSafeEqual } from "node:crypto";',
  "",
  "export interface WebhookEvent {",
  "  id: string;",
  "  attempt: number;",
  "}",
  "",
  "export function verifySignature(",
  "  payload: string,",
  "  header: string,",
  "  secret: string,",
  "): boolean {",
  '  const expected = createHmac("sha256", secret)',
  '    .update(payload, "utf8")',
  '    .digest("hex");',
  '  const actual = Buffer.from(header, "hex");',
  '  const target = Buffer.from(expected, "hex");',
  "  return actual.length === target.length && timingSafeEqual(actual, target);",
  "}",
  "```",
  "",
  "## 2. Send a signed test request",
  "",
  "Long horizontal lines scroll strictly inside the code body. The header bar with the language label and Copy button remains pinned at both desktop and 390px mobile widths.",
  "",
  "```bash",
  'curl --request POST "https://hooks.example.org/v2/deliveries/ingest?region=us-east&strict=true" --header "Content-Type: application/json" --header "X-Signature-256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" --data \'{"event_id":"evt_01J8X9K2M4","attempt":1,"status":"delivered"}\'',
  "```",
  "",
  "## 3. Inspect the plain text response",
  "",
  "Blocks with no language or an unknown fence identifier fall back cleanly to unhighlighted monospace with a quiet Plain text label and working Copy action.",
  "",
  "```",
  "HTTP/1.1 200 OK",
  "Content-Type: text/plain; charset=utf-8",
  "X-Delivery-Id: dlv_9482a10c",
  "",
  "accepted event evt_01J8X9K2M4 (attempt 1)",
  "```",
  "",
].join("\n");

async function setTheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  await page.evaluate(async (t) => {
    document.documentElement.dataset.theme = t;
    try {
      localStorage.setItem("oa-theme", t);
    } catch {
      // ignore
    }
    await Promise.all(
      document.getAnimations().map((a) => a.finished.catch(() => undefined)),
    );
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

async function assertSingleRowBottomPill(page: Page) {
  const metrics = await page.evaluate(() => {
    const pill = document.querySelector<HTMLElement>("[data-doc-bottom-bar]");
    if (!pill) return null;
    const rect = pill.getBoundingClientRect();
    const btns = [...pill.querySelectorAll<HTMLElement>("button")].filter(
      (b) => {
        const s = getComputedStyle(b);
        return s.display !== "none" && b.getBoundingClientRect().width > 0;
      },
    );
    const tops = btns.map((b) => Math.round(b.getBoundingClientRect().top));
    const maxTopDelta = Math.max(...tops) - Math.min(...tops);
    return {
      pillRight: rect.right,
      pillLeft: rect.left,
      pillHeight: rect.height,
      scrollWidth: pill.scrollWidth,
      clientWidth: pill.clientWidth,
      innerWidth: window.innerWidth,
      maxTopDelta,
      buttonCount: btns.length,
    };
  });
  expect(metrics).not.toBeNull();
  if (!metrics) return;
  expect(metrics.buttonCount).toBeGreaterThanOrEqual(8);
  expect(metrics.maxTopDelta).toBeLessThanOrEqual(2);
  expect(metrics.pillHeight).toBeLessThanOrEqual(42);
  expect(metrics.pillLeft).toBeGreaterThanOrEqual(0);
  expect(metrics.pillRight).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
}

test("Doc fenced code blocks highlight, copy, switch languages, insert via DocBottomBar, and stay read-only for viewers across 1280px & 390px, light & dark (#6159)", async ({
  page,
  browser,
  member,
}, testInfo) => {
  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(hosted);
  const install = hosted ? "hosted" : "self-hosted";

  const { id } = await publishViaApi(member.pat, {
    title: "Webhook verification guide",
    format: "doc",
    content: WEBHOOK_GUIDE_MD,
    comments: true,
  });

  // Grant clipboard permissions for Copy button verification
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  // 1. Desktop (1280px) light & dark rendering + Shiki token colors + Copy + popovers
  await page.setViewportSize({ width: 1280, height: 960 });
  await setTheme(page, "light");
  await page.goto(`${viewerPath(id)}?panel=closed`);

  const blocks = page.locator(".oa-doc-prose .oa-cb");
  await expect(blocks).toHaveCount(3);

  const tsBlock = blocks.nth(0);
  const bashBlock = blocks.nth(1);
  const plainBlock = blocks.nth(2);

  await expect(tsBlock.locator(".oa-cb-lang-text")).toHaveText("TypeScript");
  await expect(bashBlock.locator(".oa-cb-lang-text")).toHaveText("Bash");
  await expect(plainBlock.locator(".oa-cb-lang-text")).toHaveText("Plain text");

  // Wait for lazy Shiki TypeScript grammar to apply token decorations
  await expect(tsBlock.locator(".tok-k").first()).toBeVisible();
  await expect(tsBlock.locator(".tok-s").first()).toBeVisible();
  await expect(tsBlock.locator(".tok-c").first()).toBeVisible();
  await expect(tsBlock.locator(".tok-f").first()).toBeVisible();
  await expect(tsBlock.locator(".tok-t").first()).toBeVisible();
  await expect(plainBlock.locator("[class^='tok-']")).toHaveCount(0);

  // Verify exact DoR v2 light surface and Shiki token colors
  const lightPalette = await tsBlock.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    headBg: getComputedStyle(el.querySelector(".oa-cb-head") as Element)
      .backgroundColor,
    headHeight: (
      el.querySelector(".oa-cb-head") as Element
    ).getBoundingClientRect().height,
    keyword: getComputedStyle(el.querySelector(".tok-k") as Element).color,
    string: getComputedStyle(el.querySelector(".tok-s") as Element).color,
    func: getComputedStyle(el.querySelector(".tok-f") as Element).color,
    type: getComputedStyle(el.querySelector(".tok-t") as Element).color,
    comment: getComputedStyle(el.querySelector(".tok-c") as Element).color,
  }));
  expect(lightPalette).toEqual({
    bg: "rgb(246, 247, 249)",
    headBg: "rgb(241, 243, 246)",
    headHeight: 36,
    keyword: "rgb(29, 69, 184)",
    string: "rgb(21, 122, 58)",
    func: "rgb(106, 63, 165)",
    type: "rgb(14, 107, 115)",
    comment: "rgb(95, 102, 112)",
  });
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-1280-light-edit`);

  // Test Copy button on TypeScript block -> optimistic Copied state + exact clipboard contents
  const tsCopyBtn = tsBlock.locator(".oa-cb-copy");
  await tsCopyBtn.click();
  await expect(tsCopyBtn).toHaveAttribute("data-copied", "true");
  await expect(tsCopyBtn.locator(".copy-label")).toHaveText("Copied");
  const copiedText = await page.evaluate(() => navigator.clipboard.readText());
  expect(copiedText).toContain("export function verifySignature(");
  expect(copiedText).not.toContain("TypeScript");
  expect(copiedText).not.toContain("Copy");

  // Open language picker popover in desktop light and capture
  await tsBlock.locator(".oa-cb-lang-btn").click();
  await expect(tsBlock.locator(".oa-cb-menu.is-open")).toBeVisible();
  await capture(page, testInfo, `${install}-1280-light-lang-pop`);
  await page.keyboard.press("Escape");
  await expect(tsBlock.locator(".oa-cb-menu.is-open")).toHaveCount(0);

  // Open DocBottomBar Insert code block popover and capture
  const insertCodeBtn = page.locator(
    '[data-doc-bottom-bar] [data-tool="codeBlock"]',
  );
  await expect(insertCodeBtn).toBeVisible();
  await insertCodeBtn.click();
  const insertPop = page.locator("[data-code-insert-popover]");
  await expect(insertPop).toBeVisible();
  await capture(page, testInfo, `${install}-1280-light-insert-pop`);
  await page.keyboard.press("Escape");
  await expect(insertPop).toHaveCount(0);

  // 2. Desktop (1280px) dark mode colors & shot
  await setTheme(page, "dark");
  const darkPalette = await tsBlock.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    headBg: getComputedStyle(el.querySelector(".oa-cb-head") as Element)
      .backgroundColor,
    keyword: getComputedStyle(el.querySelector(".tok-k") as Element).color,
    string: getComputedStyle(el.querySelector(".tok-s") as Element).color,
    func: getComputedStyle(el.querySelector(".tok-f") as Element).color,
    type: getComputedStyle(el.querySelector(".tok-t") as Element).color,
  }));
  expect(darkPalette).toEqual({
    bg: "rgb(22, 27, 34)",
    headBg: "rgb(28, 34, 43)",
    keyword: "rgb(163, 184, 255)",
    string: "rgb(111, 208, 143)",
    func: "rgb(200, 168, 255)",
    type: "rgb(98, 198, 204)",
  });
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-1280-dark-edit`);

  // 3. Mobile 390px light & dark: pinned header, horizontal scroll strictly inside pre, 1-row DocBottomBar, zero overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await assertSingleRowBottomPill(page);
  await capture(page, testInfo, `${install}-390-light-edit`);

  // Verify long Bash line scrolls horizontally inside <pre> while header stays pinned
  await bashBlock.scrollIntoViewIfNeeded();
  const bashScroll = await bashBlock.evaluate((el) => {
    const pre = el.querySelector("pre") as HTMLElement;
    const head = el.querySelector(".oa-cb-head") as HTMLElement;
    const beforeHeadLeft = head.getBoundingClientRect().left;
    pre.scrollLeft = 120;
    const afterHeadLeft = head.getBoundingClientRect().left;
    return {
      preScrollWidth: pre.scrollWidth,
      preClientWidth: pre.clientWidth,
      scrollLeft: pre.scrollLeft,
      headMoved: Math.abs(afterHeadLeft - beforeHeadLeft),
    };
  });
  expect(bashScroll.preScrollWidth).toBeGreaterThan(bashScroll.preClientWidth);
  expect(bashScroll.scrollLeft).toBeGreaterThan(0);
  expect(bashScroll.headMoved).toBeLessThanOrEqual(1);
  await assertNoHorizontalOverflow(page);

  await setTheme(page, "dark");
  await page.locator(".oa-doc-prose h1").scrollIntoViewIfNeeded();
  await assertNoHorizontalOverflow(page);
  await assertSingleRowBottomPill(page);
  await capture(page, testInfo, `${install}-390-dark-edit`);

  // 4. Switch language on Plain text block -> JSON, insert a new Python block via DocBottomBar, verify reload persistence
  await page.setViewportSize({ width: 1280, height: 960 });
  await setTheme(page, "light");
  await plainBlock.locator(".oa-cb-lang-btn").click();
  await plainBlock.locator(".oa-cb-search").fill("json");
  await plainBlock.locator('[data-lang-id="json"]').click();
  await expect(plainBlock.locator(".oa-cb-lang-text")).toHaveText("JSON");

  // Insert a new Python code block via DocBottomBar popover at end of doc
  await page.locator(".oa-doc-prose h1").click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await insertCodeBtn.click();
  await insertPop.locator(".oa-cb-search").fill("python");
  await insertPop.locator('[data-insert-lang="python"]').click();
  await expect(blocks).toHaveCount(4);
  await page.keyboard.type('def hello(): return "world"');
  await expect(
    page.locator('.oa-cb[data-lang="python"] .tok-k').first(),
  ).toBeVisible();

  // Reload and confirm Yjs persistence of both language change and newly inserted Python block
  await page.reload();
  await expect(page.locator(".oa-doc-prose .oa-cb")).toHaveCount(4);
  await expect(
    page.locator('.oa-cb[data-lang="json"] .oa-cb-lang-text'),
  ).toHaveText("JSON");
  await expect(
    page.locator('.oa-cb[data-lang="python"] .tok-k').first(),
  ).toBeVisible();

  // 5. Read-only viewer verification (refusal of language edits, static badge visible, Copy works)
  const readerEmail = freshEmail("cb-reader");
  const shareRes = await page.request.put(R.shares(id), {
    headers: { "X-OA-Request": "1" },
    data: { email: readerEmail, role: "viewer" },
  });
  expect(shareRes.ok(), await shareRes.text()).toBe(true);

  const readerCtx = await browser.newContext({
    viewport: { width: 1280, height: 960 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const readerPage = await readerCtx.newPage();
    await signInAsPerson(readerPage, readerEmail);
    await setTheme(readerPage, "light");
    await readerPage.goto(`${viewerPath(id)}?panel=closed`);

    const readerTs = readerPage.locator(
      '.oa-doc-prose .oa-cb[data-lang="typescript"]',
    );
    await expect(readerTs).toBeVisible();
    await expect(readerTs).toHaveAttribute("data-cb-editable", "false");
    await expect(readerTs.locator(".oa-cb-lang-static")).toBeVisible();
    await expect(readerTs.locator(".oa-cb-lang-static")).toHaveText(
      "TypeScript",
    );
    await expect(readerTs.locator(".oa-cb-lang-btn")).toBeHidden();
    await expect(readerTs.locator(".tok-k").first()).toBeVisible();

    // Copy button works in read-only mode
    const readerCopy = readerTs.locator(".oa-cb-copy");
    await readerCopy.click();
    await expect(readerCopy).toHaveAttribute("data-copied", "true");
    await expect(readerCopy.locator(".copy-label")).toHaveText("Copied");
    await capture(readerPage, testInfo, `${install}-1280-light-readonly`);

    // Refusal: viewer cannot mutate artifact via API and data stays unchanged
    const patchRefusal = await readerPage.request.patch(R.artifact(id), {
      headers: { "X-OA-Request": "1" },
      data: { title: "Unauthorized Code Edit" },
    });
    expect([403, 404]).toContain(patchRefusal.status());
    const afterRefusal = await (
      await readerPage.request.get(R.artifact(id))
    ).json();
    expect(afterRefusal.title).toBe("Webhook verification guide");
  } finally {
    await readerCtx.close();
  }
});
