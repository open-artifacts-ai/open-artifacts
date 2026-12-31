// #6129: Real-server E2E verification (self-hosted and HOSTED=1) for
// Collaborative Docs Light-Mode Reading Surface & Contrast Polish
// (DoR dWsEbduG7jkiXNS5 Option A: full_white_canvas) across 1280px & 390px,
// light & dark, editable & read-only viewer, and Markdown parity.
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
const SHOTS_DIR = process.env.OA_SHOTS_6129_DIR;

test.skip(
  !hosted && process.env.OA_E2E_PLAN !== "paid",
  "Live Docs requires OA_E2E_PLAN=paid on self-hosts",
);

const RELEASE_PLAN_MD = [
  "# Q1 Release Readiness Plan",
  "",
  "This plan tracks every gate for the upcoming workspace launch, including reading surface parity, collaborative editing reliability, and customer sign-off. Review the latest [release checklist](https://example.com/gates) and leave comments inline before Friday.",
  "",
  "> [!NOTE]",
  "> Collaborative docs match rendered Markdown pages 1:1. Inline code such as `--oa-surface` and `--oa-surface-2` sits subtly darker than the reading canvas in light mode.",
  "",
  "## Surface Hierarchy & Contrast",
  "",
  "Previously the editor canvas used `--oa-bg: #eef0f3` while code chips and fenced blocks used `--oa-surface-2: #f6f7f9`. Moving the canvas to `#ffffff` restores calm hierarchy for long reading sessions.",
  "",
  '> "Great reading tools get out of the way. A calm white page with clear ink hierarchy lets teams scan tables, code, and decisions without eye strain."',
  "",
  "### Heading Scale Preview",
  "",
  "#### H4: Secondary Section Title",
  "",
  "##### H5: Supporting Metadata Label",
  "",
  "###### H6: Compact Footnote Heading",
  "",
  "## Release Gates Matrix",
  "",
  "| Surface | Previous Token | Approved Token | Contrast | Status |",
  "| :--- | :--- | :--- | ---: | :--- |",
  "| Doc Canvas | `#eef0f3` | `#ffffff` | 15.8 : 1 | Ready |",
  "| Inline Code | `#f6f7f9` | `#f3f4f6` | 14.2 : 1 | Ready |",
  "| Body Prose | `#15181c` | `#1f242d` | 15.4 : 1 | Ready |",
  "| Muted Label | `#5f6670` | `#4b5563` | 7.5 : 1 | In Review |",
  "",
  "> [!TIP]",
  "> Pair the full-bleed white canvas with a crisp `1px` divider between the top bar, main editor, and right comment shelf for instant visual clarity.",
  "",
  "## Token Diff",
  "",
  "```css",
  "/* Light mode surface hierarchy fix */",
  ".oa-doc {",
  "  background: var(--oa-doc-canvas);",
  "  color: #1f242d;",
  "}",
  "",
  ".oa-doc-prose :not(pre) > code,",
  ".oa-doc-prose pre {",
  "  background: #f3f4f6;",
  "  border: 1px solid #e2e6ec;",
  "}",
  "```",
  "",
  "> [!WARNING]",
  "> Keep dark mode tokens balanced so headings do not glow harshly and embedded cards stay clearly lifted above the canvas.",
  "",
  "## Launch Checklist",
  "",
  "- [x] Audit `.oa-doc` background against rendered Markdown pages",
  "- [x] Verify inline code and fenced blocks read darker than canvas in light mode",
  "- [ ] Confirm floating dock shadow and inline ask contrast",
  "- [ ] Verify light and dark screenshots at 1280px and 390px[^1]",
  "",
  "---",
  "",
  "[^1]: Checked across both self-hosted and hosted workspaces.",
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

async function readDocSurfaceColors(page: Page) {
  return page.evaluate(() => {
    const pick = (sel: string, prop: "backgroundColor" | "color") => {
      const el = document.querySelector(sel);
      if (!el) return null;
      return getComputedStyle(el)[prop];
    };
    return {
      canvas: pick(".oa-doc", "backgroundColor"),
      h1: pick(".oa-doc-prose h1", "color"),
      body: pick(".oa-doc-prose p", "color"),
      blockquote: pick(".oa-doc-prose blockquote:not(.oa-alert)", "color"),
      inlineCodeBg: pick(".oa-doc-prose p code", "backgroundColor"),
      preBg: pick(".oa-doc-prose pre", "backgroundColor"),
      tblHeadBg: pick(
        ".oa-doc-prose .oa-doc-table th:not(.col-active)",
        "backgroundColor",
      ),
      tblHeadPColor: pick(
        ".oa-doc-prose .oa-doc-table th:not(.col-active) > p",
        "color",
      ),
      tblWrapBg: pick(".oa-doc-prose .oa-table-wrap", "backgroundColor"),
      noteAlertBg: pick(
        '.oa-doc-prose blockquote.oa-alert[data-alert="note"]',
        "backgroundColor",
      ),
      tipAlertBg: pick(
        '.oa-doc-prose blockquote.oa-alert[data-alert="tip"]',
        "backgroundColor",
      ),
      warnAlertBg: pick(
        '.oa-doc-prose blockquote.oa-alert[data-alert="warning"]',
        "backgroundColor",
      ),
    };
  });
}

test("Collaborative Docs light & dark surfaces match approved full_white_canvas DoR across 1280px & 390px and read-only refusal (#6129)", async ({
  page,
  browser,
  member,
}, testInfo) => {
  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(hosted);
  const install = hosted ? "hosted" : "self-hosted";

  const { id } = await publishViaApi(member.pat, {
    title: "Q1 Release Readiness Plan",
    format: "doc",
    content: RELEASE_PLAN_MD,
    comments: true,
  });

  // Seed one comment so the right comments shelf renders realistically next to the white canvas
  const commentRes = await page.request.post(R.comments(id), {
    headers: { "X-OA-Request": "1" },
    data: {
      anchor: { kind: "note" },
      body: "Checking the crisp white reading surface next to the comments shelf.",
    },
  });
  expect(commentRes.ok(), await commentRes.text()).toBe(true);

  // 1. Desktop (1280px) light mode with comments shelf open
  await page.setViewportSize({ width: 1280, height: 960 });
  await setTheme(page, "light");
  await page.goto(viewerPath(id));

  await expect(page.locator(".oa-doc-prose h1")).toHaveText(
    "Q1 Release Readiness Plan",
  );
  await expect(page.locator("table.oa-doc-table")).toBeVisible();
  await expect(page.locator(".oa-doc-prose pre")).toBeVisible();
  const commentsBtn = page.locator(
    '[data-topnav-bar2] button[title="Comments"]',
  );
  if (
    (await commentsBtn.count()) > 0 &&
    (await commentsBtn.getAttribute("aria-pressed")) !== "true"
  ) {
    await commentsBtn.click();
    await expect(page.locator('aside[aria-label="Side panel"]')).toBeVisible();
  }
  await assertNoHorizontalOverflow(page);

  const lightColors = await readDocSurfaceColors(page);
  expect(lightColors).toEqual({
    canvas: "rgb(255, 255, 255)",
    h1: "rgb(17, 19, 24)",
    body: "rgb(31, 36, 45)",
    blockquote: "rgb(75, 85, 99)",
    inlineCodeBg: "rgb(243, 244, 246)",
    preBg: "rgb(246, 247, 249)",
    tblHeadBg: "rgb(246, 247, 249)",
    tblHeadPColor: "rgb(75, 85, 99)",
    tblWrapBg: "rgb(255, 255, 255)",
    noteAlertBg: "rgb(238, 244, 255)",
    tipAlertBg: "rgb(236, 249, 240)",
    warnAlertBg: "rgb(255, 247, 230)",
  });
  await capture(page, testInfo, `${install}-doc-1280-light`);

  // Verify th > p inherits active column header color in light mode
  await page.locator("table.oa-doc-table td").first().click();
  await expect(page.locator("table.oa-doc-table th.col-active")).toHaveCount(1);
  const lightActiveThP = await page
    .locator("table.oa-doc-table th.col-active > p")
    .evaluate((el) => getComputedStyle(el).color);
  expect(lightActiveThP).toBe("rgb(29, 69, 184)");

  // Scroll to fenced code block, warning alert, and checklist in light mode
  await page.locator(".oa-doc-prose pre").scrollIntoViewIfNeeded();
  await capture(page, testInfo, `${install}-doc-code-1280-light`);

  // 2. Desktop (1280px) dark mode
  await setTheme(page, "dark");
  await page.locator(".oa-doc-prose h1").scrollIntoViewIfNeeded();
  const darkColors = await readDocSurfaceColors(page);
  expect(darkColors).toEqual({
    canvas: "rgb(15, 18, 22)",
    h1: "rgb(243, 245, 248)",
    body: "rgb(213, 218, 226)",
    blockquote: "rgb(154, 163, 178)",
    inlineCodeBg: "rgb(23, 27, 34)",
    preBg: "rgb(22, 27, 34)",
    tblHeadBg: "rgb(22, 26, 33)",
    tblHeadPColor: "rgb(154, 163, 178)",
    tblWrapBg: "rgb(15, 18, 22)",
    noteAlertBg: "rgb(22, 32, 54)",
    tipAlertBg: "rgb(18, 38, 28)",
    warnAlertBg: "rgb(41, 31, 16)",
  });
  const darkActiveThP = await page
    .locator("table.oa-doc-table th.col-active > p")
    .evaluate((el) => getComputedStyle(el).color);
  expect(darkActiveThP).toBe("rgb(163, 184, 255)");
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-doc-1280-dark`);

  // Print from dark mode: canvas stays white, title & links keep high-contrast light ink, active th > p resets to muted header color
  await page.evaluate(() => {
    document.querySelector(".oa-viewer")?.setAttribute("data-print-doc", "");
  });
  await page.emulateMedia({ media: "print" });
  const printFromDark = await page.evaluate(() => {
    const pick = (sel: string, prop: "backgroundColor" | "color") => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el)[prop] : null;
    };
    return {
      canvas: pick(".oa-doc", "backgroundColor"),
      printTitle: pick(".oa-doc-print-title", "color"),
      link: pick(".oa-doc-prose a", "color"),
      activeThP: pick("table.oa-doc-table th.col-active > p", "color"),
    };
  });
  expect(printFromDark).toEqual({
    canvas: "rgb(255, 255, 255)",
    printTitle: "rgb(17, 19, 24)",
    link: "rgb(35, 80, 208)",
    activeThP: "rgb(75, 85, 99)",
  });
  await page.emulateMedia({ media: "screen" });
  await page.evaluate(() => {
    document.querySelector(".oa-viewer")?.removeAttribute("data-print-doc");
  });

  await page.locator(".oa-doc-prose pre").scrollIntoViewIfNeeded();
  await capture(page, testInfo, `${install}-doc-code-1280-dark`);

  // 3. Reload persistence check in light mode
  await setTheme(page, "light");
  await page.reload();
  await expect(page.locator(".oa-doc-prose h1")).toHaveText(
    "Q1 Release Readiness Plan",
  );
  const reloadedLight = await readDocSurfaceColors(page);
  expect(reloadedLight.canvas).toBe("rgb(255, 255, 255)");
  expect(reloadedLight.inlineCodeBg).toBe("rgb(243, 244, 246)");

  // 4. Mobile 390px light & dark with zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${viewerPath(id)}?panel=closed`);
  await setTheme(page, "light");
  await expect(page.locator(".oa-doc-prose h1")).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-doc-390-light`);

  await setTheme(page, "dark");
  await assertNoHorizontalOverflow(page);
  await capture(page, testInfo, `${install}-doc-390-dark`);

  // 5. Read-only shared viewer refusal + clean surface check
  const viewerEmail = freshEmail("doc-6129-viewer");
  const shareRes = await page.request.put(R.shares(id), {
    headers: { "X-OA-Request": "1" },
    data: { email: viewerEmail, role: "viewer" },
  });
  expect(shareRes.ok(), await shareRes.text()).toBe(true);

  const viewerCtx = await browser.newContext({
    viewport: { width: 1280, height: 960 },
  });
  const viewerPage = await viewerCtx.newPage();
  try {
    await signInAsPerson(viewerPage, viewerEmail);
    await setTheme(viewerPage, "light");
    await viewerPage.goto(`${viewerPath(id)}?panel=closed`);
    await expect(viewerPage.locator(".oa-doc-prose h1")).toHaveText(
      "Q1 Release Readiness Plan",
    );
    await expect(viewerPage.locator(".ProseMirror")).toHaveAttribute(
      "contenteditable",
      "false",
    );
    await expect(viewerPage.locator(".oa-doc-bottom-dock")).toHaveCount(0);
    const viewerLight = await readDocSurfaceColors(viewerPage);
    expect(viewerLight.canvas).toBe("rgb(255, 255, 255)");
    expect(viewerLight.inlineCodeBg).toBe("rgb(243, 244, 246)");
    expect(viewerLight.tblHeadPColor).toBe("rgb(75, 85, 99)");
    await capture(viewerPage, testInfo, `${install}-doc-readonly-1280-light`);

    // Refusal: viewer cannot mutate artifact via API and data stays unchanged
    const patchRefusal = await viewerPage.request.patch(R.artifact(id), {
      headers: { "X-OA-Request": "1" },
      data: { title: "Unauthorized Edit" },
    });
    expect([403, 404]).toContain(patchRefusal.status());
    const afterRefusal = await (
      await viewerPage.request.get(R.artifact(id))
    ).json();
    expect(afterRefusal.title).toBe("Q1 Release Readiness Plan");
  } finally {
    await viewerCtx.close();
  }

  // 6. Rendered Markdown parity check (format: "markdown" stays #ffffff in light mode)
  const mdArtifact = await publishViaApi(member.pat, {
    title: "Markdown Parity Check",
    format: "markdown",
    content: "# Markdown Parity\n\nInline `code` stays crisp on white.",
  });
  await page.setViewportSize({ width: 1280, height: 860 });
  await setTheme(page, "light");
  await page.goto(`${viewerPath(mdArtifact.id)}?panel=closed`);
  const frame = page.frameLocator("iframe.oa-vframe");
  await expect(frame.locator(".oa-doc h1")).toHaveText("Markdown Parity");
  const mdBg = await frame
    .locator(".oa-doc")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(mdBg).toBe("rgb(255, 255, 255)");
});
