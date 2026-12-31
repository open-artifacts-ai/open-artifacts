import { DOCS_UNIFY_MARKDOWN_FLAG } from "@oa/shared";
import { expect, publishViaApi, test, uniq } from "./fixtures";

/**
 * #6162 Real-server + Hosted E2E proof (Design Ruling issuecomment-8249809374):
 * - Default CI (`docs.unify_markdown` OFF): verifies flag-OFF parity (separate
 *   Markdown & Doc filter pills, no Read-only pill/banner, archive route 404).
 * - With `OA_E2E_FLAG_OVERRIDES="docs.unify_markdown=true,docs.images=true"`:
 *   1. Library format filter pills remove "Markdown" and unify under "Docs".
 *   2. Aliased `format: "markdown"` creates a Collaborative Doc (`format: "doc"`).
 *   3. Non-image companion-file Markdown bundle stays in Read-Only Backup Mode:
 *      - Shows Doc icon + muted neutral "Read-only" pill in Library
 *      - Shows quiet Read-Only Backup Fallback Banner above rendered prose with
 *        NO Edit/Suggest chrome and working "Download archive" button
 *      - Waits for rendered iframe prose before capturing desktop & 390px,
 *        light & dark screenshots.
 */
const flagOn = (process.env.OA_E2E_FLAG_OVERRIDES ?? "")
  .split(",")
  .includes(`${DOCS_UNIFY_MARKDOWN_FLAG}=true`);

test("Markdown -> Doc unification (flag OFF parity & flag ON unified UI + read-only backup)", async ({
  page,
  member,
}) => {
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

  await page.goto("/");
  const me = await page.evaluate(async () => {
    const r = await fetch("/api/v1/me");
    return r.json() as Promise<{
      instance: { hosted: boolean };
      flags: Record<string, boolean>;
    }>;
  });
  expect(!!me.flags[DOCS_UNIFY_MARKDOWN_FLAG]).toBe(flagOn);

  const link = (name: string) => page.getByRole("link", { name, exact: true });
  await expect(link(aliasedTitle)).toBeVisible();
  await expect(link(backupTitle)).toBeVisible();

  if (!flagOn) {
    // Flag OFF: separate Markdown & Doc pills, no Read-only pill, archive route 404.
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
    await expect(page.locator("[data-readonly-markdown-banner]")).toHaveCount(
      0,
    );
    return;
  }

  // Flag ON: only companion-file backup card displays muted neutral Read-only pill.
  const backupCard = page.locator(`[data-artifact-id="${backup.id}"]`);
  await expect(backupCard.locator("[data-readonly-pill]")).toHaveText(
    "Read-only",
  );
  const aliasedCard = page.locator(`[data-artifact-id="${aliased.id}"]`);
  await expect(aliasedCard.locator("[data-readonly-pill]")).toHaveCount(0);

  // Filter popover: no "Markdown" pill; unified "Docs" pill includes BOTH pages.
  await page.locator("[data-library-filter-trigger]").click();
  const pop = page.locator("[data-library-filter-popover]");
  await expect(pop).toBeVisible();
  await expect(pop.locator("[data-filter-format='markdown']")).toHaveCount(0);
  await expect(pop.locator("[data-filter-format='doc']")).toHaveText("Docs");
  await pop.locator("[data-filter-format='doc']").click();
  await page.keyboard.press("Escape");
  await expect(link(aliasedTitle)).toBeVisible();
  await expect(link(backupTitle)).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({
    path: test.info().outputPath("library-desktop-light.png"),
  });

  // Open read-only backup -> quiet banner, rendered prose, no Edit chrome, working archive download.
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

  // Aliased page opens cleanly as a Collaborative Doc (no read-only banner).
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/a/${aliased.id}`);
  await expect(page.locator("[data-readonly-markdown-banner]")).toHaveCount(0);
  await expect(page.locator(".ProseMirror")).toBeVisible({ timeout: 15_000 });
});
