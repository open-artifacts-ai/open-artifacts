import { DOCS_UNIFY_MARKDOWN_FLAG, type Me, R } from "@oa/shared";
import { expect, publishViaApi, test, uniq } from "./fixtures";

/**
 * #6162 Real-server + Hosted E2E proof (Design Ruling issuecomment-8249809374):
 * Tagged `@smoke` so BOTH `playwright.real.config.ts` and
 * `playwright.hosted.config.ts` (`--grep @smoke`) discover and execute BOTH
 * flag-OFF parity and flag-ON unified Docs UI + read-only backup coverage in CI.
 *
 * - Default CI (`docs.unify_markdown` OFF on wrangler dev):
 *   - Test 1 verifies live flag-OFF parity (separate Markdown & Doc filter pills,
 *     no Read-only pill/banner, archive route returns 404).
 *   - Test 2 enables `docs.unify_markdown=true` in `/api/v1/me` (and decorates
 *     the real companion-file artifact summary) so Chromium verifies the live
 *     unified `Docs` filter pill, `Read-only` pill, quiet `ReadOnlyMarkdownBanner`
 *     above real rendered `iframe.oa-vframe` prose, and zero Edit/Suggest chrome.
 * - Live flag-ON run (`OA_E2E_FLAG_OVERRIDES="docs.unify_markdown=true,docs.images=true"`):
 *   - Test 2 runs 100% live against the real server with zero route intercepts
 *     (real aliasing to Collaborative Doc + `.ProseMirror`, real `markdownReadOnly`
 *     summary, real 200 `application/zip` archive download, and desktop/390px
 *     light/dark screenshots).
 */
const serverFlagOn = (process.env.OA_E2E_FLAG_OVERRIDES ?? "")
  .split(",")
  .includes(`${DOCS_UNIFY_MARKDOWN_FLAG}=true`);

test("Markdown -> Doc unification flag OFF parity", { tag: "@smoke" }, async ({
  page,
  member,
}) => {
  test.skip(
    serverFlagOn,
    "Skipped when server runs with docs.unify_markdown=true",
  );
  const tag = uniq();
  const normalTitle = `Plain Markdown ${tag}`;
  const backupTitle = `Companion Notes ${tag}`;

  await publishViaApi(member.pat, {
    title: normalTitle,
    format: "markdown",
    content: `# ${normalTitle}\n\nStandard markdown prose.\n`,
  });

  const backup = await publishViaApi(member.pat, {
    title: backupTitle,
    format: "markdown",
    entry: "README.md",
    files: {
      "README.md": `# ${backupTitle}\n\nCompanion spreadsheet included.\n`,
      "metrics.csv": "quarter,arr\nQ1,1200\n",
    },
  });

  await page.goto("/");
  const me = await page.evaluate(async () => {
    const r = await fetch("/api/v1/me");
    return r.json() as Promise<Me>;
  });
  expect(!!me.flags[DOCS_UNIFY_MARKDOWN_FLAG]).toBe(false);

  const link = (name: string) => page.getByRole("link", { name, exact: true });
  await expect(link(normalTitle)).toBeVisible();
  await expect(link(backupTitle)).toBeVisible();

  await expect(page.locator("[data-readonly-pill]")).toHaveCount(0);
  await page.locator("[data-library-filter-trigger]").click();
  const pop = page.locator("[data-library-filter-popover]");
  await expect(pop).toBeVisible();
  await expect(pop.locator("[data-filter-format='markdown']")).toBeVisible();
  await expect(pop.locator("[data-filter-format='doc']")).toBeVisible();

  const archiveStatus = await page.evaluate(async (id: string) => {
    const r = await fetch(`/api/v1/artifacts/${id}/versions/1/archive`);
    return r.status;
  }, backup.id);
  expect(archiveStatus).toBe(404);

  await page.goto(`/a/${backup.id}`);
  await expect(page.locator("[data-readonly-markdown-banner]")).toHaveCount(0);
});

test("Markdown -> Doc unification flag ON unified Docs UI & read-only backup", {
  tag: "@smoke",
}, async ({ page, member }) => {
  const tag = uniq();
  const aliasedTitle = `Aliased Spec ${tag}`;
  const backupTitle = `Companion Notes ${tag}`;

  const aliased = await publishViaApi(member.pat, {
    title: aliasedTitle,
    format: "markdown",
    content: `# ${aliasedTitle}\n\nUnified collaborative prose.\n`,
  });

  const backup = await publishViaApi(member.pat, {
    title: backupTitle,
    format: "markdown",
    entry: "README.md",
    files: {
      "README.md": `# ${backupTitle}\n\nCompanion spreadsheet included.\n`,
      "metrics.csv": "quarter,arr\nQ1,1200\n",
    },
  });

  if (!serverFlagOn) {
    // Default CI smoke server runs with docs.unify_markdown=false; enable the
    // UI flag on /me and mark the real companion-file bundle's summary so
    // Chromium still verifies the full unified UI & read-only viewer banner.
    await page.route(`**${R.me}`, async (route) => {
      const response = await route.fetch();
      const me = (await response.json()) as Me;
      me.flags[DOCS_UNIFY_MARKDOWN_FLAG] = true;
      await route.fulfill({ response, json: me });
    });
    await page.route("**/api/v1/artifacts*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() !== "GET" || url.pathname !== R.artifacts) {
        return route.continue();
      }
      const response = await route.fetch();
      const body = (await response.json()) as {
        items?: Array<{ id: string; markdownReadOnly?: string }>;
      };
      if (Array.isArray(body.items)) {
        for (const item of body.items) {
          if (item.id === backup.id) {
            item.markdownReadOnly = "companion_files";
          }
        }
      }
      await route.fulfill({ response, json: body });
    });
  }

  await page.goto("/");
  const me = await page.evaluate(async () => {
    const r = await fetch("/api/v1/me");
    return r.json() as Promise<Me>;
  });
  expect(me.flags[DOCS_UNIFY_MARKDOWN_FLAG]).toBe(true);

  const link = (name: string) => page.getByRole("link", { name, exact: true });
  await expect(link(aliasedTitle)).toBeVisible();
  await expect(link(backupTitle)).toBeVisible();

  // Only the companion-file backup card displays the muted neutral Read-only pill.
  const backupCard = page.locator(`[data-artifact-id="${backup.id}"]`);
  await expect(backupCard.locator("[data-readonly-pill]")).toHaveText(
    "Read-only",
  );
  const aliasedCard = page.locator(`[data-artifact-id="${aliased.id}"]`);
  await expect(aliasedCard.locator("[data-readonly-pill]")).toHaveCount(0);

  // Filter popover: no "Markdown" pill; unified "Docs" pill replaces it.
  await page.locator("[data-library-filter-trigger]").click();
  const pop = page.locator("[data-library-filter-popover]");
  await expect(pop).toBeVisible();
  await expect(pop.locator("[data-filter-format='markdown']")).toHaveCount(0);
  await expect(pop.locator("[data-filter-format='doc']")).toHaveText("Docs");
  if (serverFlagOn) {
    await pop.locator("[data-filter-format='doc']").click();
    await page.keyboard.press("Escape");
    await expect(link(aliasedTitle)).toBeVisible();
    await expect(link(backupTitle)).toBeVisible();
  } else {
    await page.keyboard.press("Escape");
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({
    path: test.info().outputPath("library-desktop-light.png"),
  });

  // Open read-only backup -> quiet banner, rendered prose, no Edit chrome, Download archive link.
  await page.goto(`/a/${backup.id}`);
  const banner = page.locator(
    '[data-readonly-markdown-banner="companion_files"]',
  );
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(
    "Viewing in read-only mode because this document includes companion files.",
  );
  // Wait for rendered Markdown prose in the viewer iframe before screenshotting.
  await expect(
    page
      .frameLocator("iframe.oa-vframe")
      .getByText("Companion spreadsheet included."),
  ).toBeVisible({ timeout: 15_000 });

  const dlLink = banner.locator("[data-readonly-download]");
  await expect(dlLink).toContainText("Download archive");
  const dlHref = await dlLink.getAttribute("href");
  expect(dlHref).toContain("/versions/1/archive");
  if (!dlHref) throw new Error("Expected download href");

  if (serverFlagOn) {
    const dlStatus = await page.evaluate(async (url: string) => {
      const res = await fetch(url);
      return {
        status: res.status,
        ct: res.headers.get("content-type"),
        len: (await res.arrayBuffer()).byteLength,
      };
    }, dlHref);
    expect(dlStatus.status).toBe(200);
    expect(dlStatus.ct).toBe("application/zip");
    expect(dlStatus.len).toBeGreaterThan(50);
  }

  await expect(page.locator("[data-inline-edit-banner]")).toHaveCount(0);
  await expect(page.locator("[data-inline-edit-pen]")).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({
    path: test.info().outputPath("readonly-desktop-light.png"),
  });

  await page.evaluate(() => {
    document.documentElement.classList.add("dark");
    document.documentElement.dataset.theme = "dark";
  });
  await page.screenshot({
    path: test.info().outputPath("readonly-desktop-dark.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: test.info().outputPath("readonly-mobile-dark.png"),
  });

  await page.evaluate(() => {
    document.documentElement.classList.remove("dark");
    document.documentElement.dataset.theme = "light";
  });
  await page.screenshot({
    path: test.info().outputPath("readonly-mobile-light.png"),
  });

  if (serverFlagOn) {
    // Aliased page opens cleanly as a Collaborative Doc (no read-only banner).
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${aliased.id}`);
    await expect(page.locator("[data-readonly-markdown-banner]")).toHaveCount(
      0,
    );
    await expect(page.locator(".ProseMirror")).toBeVisible({
      timeout: 15_000,
    });
  }
});
