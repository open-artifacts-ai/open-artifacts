// #6118: Real-server verification (self-hosted and HOSTED=1) for full GFM
// rendering across Comments, Markdown pages (@oa/render), Edit Source live
// preview (preview.ts), and Library @Assistant threads.
// Zero sleeps; supports OA_SHOTS_6118_DIR for visual inspection at 1280px &
// 390px in light & dark modes.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import type { Page } from "@playwright/test";
import {
  artifactFrame,
  expect,
  publishViaApi,
  signInAsPerson,
  test,
} from "./fixtures";

const SHOTS_DIR = process.env.OA_SHOTS_6118_DIR;

const VIEWPORTS = [
  { label: "desktop-1280", width: 1280, height: 800 },
  { label: "mobile-390", width: 390, height: 844 },
] as const;

const SAMPLE_MD = [
  "# GFM Parity Specification",
  "",
  "See https://example.com/status_check for live status and ~~legacy mode~~[^1].",
  "",
  "| Surface | Alignment | Latency | Throughput | Notes | Escaped |",
  "|:--------|:---------:|--------:|-----------:|-------|---------|",
  "| **Comments** | `center` | 12ms | 1,240/s | Full GFM + ~~old~~ | a \\| b |",
  "| **Markdown** | `center` | 8ms | 2,400/s | Scroll wrapped at 390px | x \\| y |",
  "| **Preview** | `center` | 4ms | 3,100/s | Scriptless sandbox | m \\| n |",
  "",
  "- [x] GFM pipe tables with horizontal scroll",
  "  - Nested bullet level 2",
  "    - Nested bullet level 3",
  "- [ ] Remaining follow-up item",
  "",
  "---",
  "",
  "> [!NOTE]",
  "> Useful context for readers and `<script>alert(1)</script>` plus <script>alert(1)</script>.",
  "",
  "> [!TIP]",
  "> Reuse Studio tokens across Light and Dark themes.",
  "",
  "> [!IMPORTANT]",
  "> Always wrap wide tables so narrow screens never clip.",
  "",
  "> [!WARNING]",
  "> Raw HTML is escaped everywhere.",
  "",
  "> [!CAUTION]",
  "> Never bypass sandboxed preview boundaries.",
  "",
  "[^1]: Footnote reference verified across Markdown page and Edit Source preview.",
].join("\n");

const SAMPLE_COMMENT = [
  "## Review Table",
  "",
  "| Check | Status | Score | Detail | Extra |",
  "|:------|:------:|------:|--------|-------|",
  "| **Tables** | `pass` | 100 | pipe \\| escaped | ~~old~~ |",
  "| [Spec](https://example.com/spec) | *live* | 98 | narrow scroll | <img src=x onerror=alert(1)> |",
  "",
  "- [x] Verified **bold** & `code`",
  "  - Nested item A",
  "    - Nested item B",
  "- [ ] Pending follow-up",
  "",
  "---",
  "",
  "> [!NOTE]",
  "> Callouts render cleanly in comments too.",
  "",
  "> [!WARNING]",
  "> Hostile <script>alert(1)</script> stays literal.",
].join("\n");

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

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

test("Markdown pages and comments render full GFM safely across 1280px & 390px, light & dark (#6118)", async ({
  page,
  member,
}) => {
  await signInAsPerson(page, member.email);
  const me = await (await page.request.get(R.me)).json();
  const isHosted = process.env.OA_E2E_HOSTED === "1";
  expect(!!me.instance.hosted).toBe(isHosted);
  const install = isHosted ? "hosted" : "self-hosted";

  const published = await publishViaApi(member.pat, {
    title: "GFM Parity Page",
    format: "markdown",
    content: SAMPLE_MD,
  });

  // Post a rich GFM comment via the real API.
  const commentRes = await page.request.post(R.comments(published.id), {
    headers: { "X-OA-Request": "1" },
    data: { anchor: { kind: "note" }, body: SAMPLE_COMMENT },
  });
  expect(commentRes.ok(), await commentRes.text()).toBe(true);

  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const scheme of ["light", "dark"] as const) {
      await setTheme(page, scheme);
      await page.goto(`/a/${published.id}`);
      await expect(
        page.getByRole("heading", { name: "GFM Parity Page" }),
      ).toBeVisible();

      // Verify Markdown page inside content-origin iframe.
      const frame = artifactFrame(page);
      await expect(
        frame.locator(".oa-doc .oa-table-wrap > table"),
      ).toBeVisible();
      for (const kind of ["note", "tip", "important", "warning", "caution"]) {
        await expect(
          frame.locator(`blockquote.oa-alert[data-oa-alert="${kind}"]`),
        ).toBeVisible();
      }
      await expect(frame.locator(".oa-doc script")).toHaveCount(0);
      await expect(frame.locator(".oa-doc s").first()).toContainText(
        "legacy mode",
      );
      await expect(frame.locator('.oa-doc input[type="checkbox"]')).toHaveCount(
        2,
      );
      await expect(frame.locator(".oa-doc section.footnotes")).toBeVisible();

      // Zero page-level horizontal overflow inside the Markdown iframe at 390px.
      const mdOverflow = await frame
        .locator("article.oa-doc")
        .evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        );
      expect(mdOverflow).toBeLessThanOrEqual(1);

      await snap(page, `md-page-${install}-${vp.label}-${scheme}`);

      // Open Comments and verify full GFM comment rendering.
      const commentsBtn = page.getByRole("button", { name: /^Comments/ });
      if ((await commentsBtn.getAttribute("aria-pressed")) !== "true") {
        await commentsBtn.click();
      }
      const thread = page
        .locator("li[data-thread]")
        .filter({ hasText: "Review Table" })
        .first();
      await expect(thread).toBeVisible();
      await expect(thread.locator(".oa-cm-table-wrap > table")).toBeVisible();
      await expect(thread.locator("th.oa-cm-align-center")).toHaveText(
        "Status",
      );
      await expect(thread.locator("td.oa-cm-align-right").first()).toHaveText(
        "100",
      );
      await expect(
        thread.locator("td").filter({ hasText: "pipe | escaped" }),
      ).toBeVisible();
      await expect(thread.locator("del").first()).toHaveText("old");
      await expect(thread.locator('input[type="checkbox"]')).toHaveCount(2);
      await expect(
        thread.locator("[data-comment-body] ul ul ul li"),
      ).toContainText("Nested item B");
      await expect(thread.locator("hr.oa-cm-hr")).toHaveCount(1);
      await expect(
        thread.locator('blockquote[data-alert="note"]'),
      ).toBeVisible();
      await expect(
        thread.locator('blockquote[data-alert="warning"]'),
      ).toBeVisible();
      await expect(
        thread.locator("[data-comment-body] script, [data-comment-body] img"),
      ).toHaveCount(0);

      // Zero app-level horizontal overflow at 390px.
      const appOverflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(appOverflow).toBeLessThanOrEqual(1);

      await snap(page, `comments-${install}-${vp.label}-${scheme}`);
    }
  }
});

test("Edit Source live preview renders full GFM parity across 1280px & 390px, light & dark (#6118)", async ({
  page,
  member,
}) => {
  await signInAsPerson(page, member.email);
  const me = await (await page.request.get(R.me)).json();
  const isHosted = process.env.OA_E2E_HOSTED === "1";
  expect(!!me.instance.hosted).toBe(isHosted);
  const install = isHosted ? "hosted" : "self-hosted";

  const published = await publishViaApi(member.pat, {
    title: "GFM Edit Source Parity",
    format: "markdown",
    content: SAMPLE_MD,
  });

  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const scheme of ["light", "dark"] as const) {
      await setTheme(page, scheme);
      await page.goto(`/a/${published.id}`);
      await expect(
        page.getByRole("heading", { name: "GFM Edit Source Parity" }),
      ).toBeVisible();

      if (vp.width <= 640) {
        await page.getByRole("button", { name: "More actions" }).click();
        await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "Edit artifact" }).click();
      }
      await expect(page.locator("[data-inline-edit-banner]")).toBeVisible();
      await page.locator("[data-inline-edit-source-toggle]").click();
      await expect(page.locator("[data-edit-source-pane]")).toBeVisible();

      // Type into CodeMirror to trigger live opaque srcdoc preview via buildMarkdownPreviewDoc.
      const cmContent = page.locator("[data-source-codemirror] .cm-content");
      await expect(cmContent).toBeVisible();
      await cmContent.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" ");

      if (vp.width <= 860) {
        await page.locator("[data-source-mobile-preview-toggle]").click();
      }

      const prevFrameEl = page.locator("[data-source-preview-frame]");
      await expect(prevFrameEl).toBeVisible();
      await expect(prevFrameEl).toHaveAttribute("sandbox", "");

      // Inspect the rendered srcdoc HTML directly from the iframe attribute
      // (since sandbox="" has opaque origin, DOM inspection reads srcdoc cleanly).
      await expect
        .poll(async () => (await prevFrameEl.getAttribute("srcdoc")) ?? "")
        .toContain('data-oa-alert="caution"');
      const srcdoc = (await prevFrameEl.getAttribute("srcdoc")) ?? "";
      expect(srcdoc).toContain('<div class="oa-table-wrap"><table>');
      expect(srcdoc).toContain('<th align="center">Alignment</th>');
      expect(srcdoc).toContain("<del>legacy mode</del>");
      expect(srcdoc).toContain("task-list-item-checkbox");
      expect(srcdoc).toContain('<section class="footnotes">');
      expect(srcdoc).toContain('href="https://example.com/status_check"');
      expect(srcdoc).not.toContain("<script>alert(1)</script>");

      await snap(page, `edit-source-preview-${install}-${vp.label}-${scheme}`);
    }
  }
});

test("Library @Assistant thread renders GFM tables, lists, strikethrough and alerts across 1280px & 390px, light & dark (#6118)", async ({
  page,
  member,
}) => {
  await signInAsPerson(page, member.email);
  const me = await (await page.request.get(R.me)).json();
  test.skip(
    me.flags?.[HOSTED_AI_FLAG] !== true ||
      me.flags?.[LIBRARY_THREAD_FLAG] !== true,
    `Requires ${HOSTED_AI_FLAG}=true and ${LIBRARY_THREAD_FLAG}=true`,
  );
  const isHosted = process.env.OA_E2E_HOSTED === "1";
  const install = isHosted ? "hosted" : "self-hosted";

  const now = new Date().toISOString();
  const threadState: LibraryThread = {
    status: "answered",
    empty: false,
    hasEarlier: false,
    summarized: false,
    draft: null,
    steps: [],
    pending: [],
    unread: false,
    entries: [
      {
        id: "e2e6118u1",
        seq: 1,
        role: "user",
        body: "Summarize rollout status as a table",
        status: "answered",
        createdAt: now,
      },
      {
        id: "e2e6118a2",
        seq: 2,
        role: "assistant",
        replyTo: 1,
        body: SAMPLE_COMMENT,
        status: "answered",
        createdAt: now,
      },
    ],
  };

  await page.route(`**${R.aiLibrary}`, (route) =>
    route.fulfill({ json: { available: true, docs: true, slides: true } }),
  );
  await page.route(`**${R.assistantThread}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: threadState })
      : route.continue(),
  );

  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const scheme of ["light", "dark"] as const) {
      await setTheme(page, scheme);
      await page.goto("/");
      const openBtn = page
        .getByRole("button", { name: "Open Assistant" })
        .first();
      await expect(openBtn).toBeVisible();
      await openBtn.click();

      const panel = page.getByRole("dialog");
      await expect(panel).toBeVisible();
      const reply = panel.locator(".oa-lib-reply").first();
      await expect(reply.locator(".oa-cm-table-wrap > table")).toBeVisible();
      await expect(
        reply.locator('blockquote[data-alert="note"]'),
      ).toBeVisible();
      await expect(reply.locator('input[type="checkbox"]')).toHaveCount(2);
      await expect(reply.locator("del").first()).toHaveText("old");
      await expect(reply.locator("script, img")).toHaveCount(0);

      // Ensure narrow 390px panel has no horizontal page overflow.
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);

      await snap(page, `library-thread-${install}-${vp.label}-${scheme}`);
    }
  }
});
