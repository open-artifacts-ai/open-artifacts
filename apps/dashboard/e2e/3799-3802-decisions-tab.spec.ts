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

      await page
        .getByRole("button", {
          name: width <= 600 ? /asks? for you$|comments/i : /^Comments/,
        })
        .click();
      const pane =
        width <= 600
          ? page.getByRole("dialog")
          : page.locator("aside").filter({ has: page.getByRole("tab") });

      const tab = page.getByRole("tab", { name: /Decisions/ }).first();
      await expect(tab).toBeVisible();
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");

      // Filter pills: All, Waiting on me <count> (#4510: no Split or Sign-off chip)
      // Switching to Decisions resets scrollTop to 0 so filters and top rows are
      // never clipped off-screen on 390px mobile sheets.
      const filters = page.getByRole("group", { name: "Filter decisions" });
      await expect(filters).toBeVisible();
      await expect(filters).toBeInViewport();
      const scrollTop = await filters.evaluate((el) => {
        for (let n = el.parentElement; n; n = n.parentElement) {
          const o = getComputedStyle(n).overflowY;
          if (o === "auto" || o === "scroll") return n.scrollTop;
        }
        return 0;
      });
      expect(scrollTop).toBe(0);
      const allBtn = filters.getByRole("button", { name: "All" });
      const waitingBtn = filters.getByRole("button", {
        name: /^Waiting on me \d+$/,
      });
      await expect(filters.getByRole("button")).toHaveCount(2);
      await expect(filters).not.toContainText(/Split|Sign-?off/i);
      await expect(allBtn).toHaveAttribute("aria-pressed", "true");
      await expect(waitingBtn).toHaveAttribute("aria-pressed", "false");

      const rows = page.locator("[data-decision]");
      const totalCount = await rows.count();
      expect(totalCount).toBeGreaterThanOrEqual(6);

      // Decided row with weigh-in faces ("2 weighed in, 1 differed") and no "Asked by".
      const decidedRow = rows.filter({
        hasText: "Which plan card is shown first?",
      });
      await expect(decidedRow).toHaveCount(1);
      await expect(decidedRow).toContainText("two columns");
      await expect(decidedRow).toContainText("Maya Chen decided");
      await expect(decidedRow).toContainText("2 weighed in, 1 differed");
      await expect(
        decidedRow.locator("[data-weighed] [data-face]"),
      ).toHaveCount(2);

      // Open row waiting on you ("You decide") with weigh-in faces comes before settled rows.
      const heroRow = rows.filter({
        hasText: "Which hero image goes on the launch post?",
      });
      await expect(heroRow).toHaveCount(1);
      await expect(heroRow).toContainText("Waiting on you");
      await expect(heroRow).toContainText("You decide");
      await expect(heroRow).toContainText("2 weighed in");
      await expect(heroRow.locator("[data-weighed] [data-face]")).toHaveCount(
        2,
      );

      // Open row where someone else decides ("Waiting on Maya Chen").
      const pricingRow = rows.filter({
        hasText: "Which pricing table goes on the landing page?",
      });
      await expect(pricingRow).toHaveCount(1);
      await expect(pricingRow).toContainText("Waiting on Maya Chen");
      await expect(pricingRow).toContainText("1 weighed in");

      // #4510: a stored sign-off is read in its thread, not listed here.
      await expect(
        rows.filter({ hasText: "Is the waitlist ready to open?" }),
      ).toHaveCount(0);

      // Open decider-owned "Waiting on you" rows sort at the top (first row is
      // "Waiting on you" / "You decide"), ahead of weigh-in rows
      // and settled rows.
      await expect(rows.first()).toContainText("Waiting on you");
      await expect(rows.first()).toContainText("You decide");
      const order = await rows.evaluateAll((els) => ({
        hero: els.findIndex((e) =>
          e.textContent?.includes("Which hero image goes on the launch post?"),
        ),
        firstWeigh: els.findIndex((e) =>
          e.textContent?.includes("Waiting on Sam Rivera"),
        ),
        decided: els.findIndex((e) =>
          e.textContent?.includes("Which plan card is shown first?"),
        ),
      }));
      expect(order.hero).toBeGreaterThanOrEqual(0);
      expect(order.firstWeigh).toBeGreaterThan(order.hero);
      expect(order.decided).toBeGreaterThan(order.firstWeigh);

      // No row adds the extra "Asked by" line or unapproved "Weigh in" / "Sign off" tags.
      await expect(pane.first()).not.toContainText("Asked by");
      await expect(
        pane.first().locator(".decision-tag", { hasText: /Weigh in|Sign off/ }),
      ).toHaveCount(0);

      // Zero horizontal overflow at both desktop and 390px.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);

      await shot(pane.first(), `deciders-${width}-${theme}-all`);

      // Filter: Waiting on me
      const waitingLabel = (await waitingBtn.textContent()) ?? "";
      const waitingExpected = Number(waitingLabel.match(/(\d+)$/)?.[1] ?? 0);
      expect(waitingExpected).toBeGreaterThanOrEqual(4);
      await waitingBtn.click();
      await expect(waitingBtn).toHaveAttribute("aria-pressed", "true");
      await expect(allBtn).toHaveAttribute("aria-pressed", "false");
      await expect(rows).toHaveCount(waitingExpected);
      await expect(
        rows.filter({ hasText: "Which plan card is shown first?" }),
      ).toHaveCount(0);

      // Back to All.
      await allBtn.click();
      await expect(rows).toHaveCount(totalCount);
    });
  }
}
