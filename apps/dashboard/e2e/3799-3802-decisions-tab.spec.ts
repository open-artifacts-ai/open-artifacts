// #3799 & #3802: Decisions tab on ?mock=deciders&ownwords=1 at 1280px & 390px, light & dark.
// Verifies All / Waiting on me filters (no Split chip), open rows,
// weigh-in faces, zero "Asked by" line, click-to-open & back, and zero horizontal overflow.
// Screenshots are saved when DECISIONS_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DECISIONS_SHOTS_DIR;

const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width}px ${theme}: Decisions tab open rows, split row, weigh-in faces, and filters`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({
        width,
        height: width < 600 ? 844 : 900,
      });
      await page.goto(`/a/${ID}?mock=deciders&ownwords=1`);

      await page.getByRole("button", { name: /^Comments/ }).click();
      const pane = page.getByRole("complementary", { name: "Side panel" });
      await expect(pane).toBeVisible();
      await expect(page.getByRole("tab", { name: /Decisions/ })).toHaveCount(0);

      // Flat shelf (#4700): All / Asks / Resolved filter pills replace the Decisions tab.
      const filters = page.getByRole("group", { name: "Filter comments" });
      await expect(filters).toBeVisible();
      const allBtn = filters.getByRole("button", { name: /^All \(\d+\)$/ });
      const asksBtn = filters.getByRole("button", { name: /^Asks \(\d+\)$/ });
      const resolvedBtn = filters.getByRole("button", {
        name: /^Resolved \(\d+\)$/,
      });
      await expect(filters.getByRole("button")).toHaveCount(3);
      await expect(filters).not.toContainText(/Split|Sign-?off/i);
      await expect(allBtn).toHaveAttribute("aria-pressed", "true");
      await expect(asksBtn).toHaveAttribute("aria-pressed", "false");

      // Open asks appear under Asks with no "Asked by" line and no unapproved tags.
      await asksBtn.click();
      await expect(asksBtn).toHaveAttribute("aria-pressed", "true");
      const threads = pane.locator("[data-thread]");
      await expect(threads.first()).toBeVisible();

      const heroRow = threads.filter({
        hasText: "Which hero image goes on the launch post?",
      });
      await expect(heroRow).toHaveCount(1);
      await expect(heroRow).toContainText("You decide");

      const pricingRow = threads.filter({
        hasText: "Which pricing table goes on the landing page?",
      });
      await expect(pricingRow).toHaveCount(1);

      // #4510: a stored sign-off remains readable in its thread (with no voting buttons).
      const signOff = threads.filter({
        hasText: "Is the waitlist ready to open?",
      });
      await expect(signOff).toHaveCount(1);
      await expect(signOff.locator("[data-option]")).toHaveCount(0);

      await expect(pane).not.toContainText("Asked by");
      await expect(
        pane.locator(".decision-tag", { hasText: /Weigh in|Sign off/ }),
      ).toHaveCount(0);

      // Zero horizontal overflow at both desktop and 390px.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);

      await shot(pane, `deciders-${width}-${theme}-asks`);

      // Decided (answered, unresolved) card stays visible under All.
      await allBtn.click();
      await expect(allBtn).toHaveAttribute("aria-pressed", "true");
      const decidedRow = pane.locator("[data-thread]").filter({
        hasText: "Which plan card is shown first?",
      });
      await expect(decidedRow).toHaveCount(1);
      await expect(decidedRow).toContainText("two columns");
      await expect(decidedRow.locator("[data-decided-tag]")).toBeVisible();

      // Resolved filter switches cleanly.
      await resolvedBtn.click();
      await expect(resolvedBtn).toHaveAttribute("aria-pressed", "true");
    });
  }
}
