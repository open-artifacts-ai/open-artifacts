// #3794: weigh-ins sit inside the option box they were made for (mock 72J9 v13,
// tab "1 Decider"). Asserts the mock's structure and copy; writes shots only
// when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const OUT = process.env.DESIGN_SHOTS_DIR;
const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

const open = async (page: Page, width: number, theme: "light" | "dark") => {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width, height: 1400 });
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`/a/${ID}?mock=deciders`);
  await page.getByRole("button", { name: /^Comments/ }).click();
};
const card = (page: Page, question: string) =>
  page.locator("[data-comment]").filter({
    has: page.getByText(question, { exact: true }),
  });
const box = (c: ReturnType<typeof card>, id: string) =>
  c.locator(`[data-option="${id}"]`);

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`weigh-ins sit inside their options at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await open(page, width, theme);

      // Sam sees: weighing in. Priya's view is in A, as a face and a name.
      const weigh = card(page, "Which pricing table goes on the landing page?");
      await expect(box(weigh, "a").locator("[data-view-by=priya]")).toHaveText(
        /^PPriya Nair$/,
      );
      await expect(box(weigh, "a")).not.toContainText("weighed in");
      await expect(weigh.locator("[data-option-views]")).toHaveCount(0);
      await expect(weigh).not.toContainText("weighed in");
      await shot(weigh, `product-weighing-${width}-${theme}`);
      // The face is the mock's .av.sm: 18px, filled, one letter.
      const face = box(weigh, "a").locator(
        "[data-view-by=priya] [data-avatar]",
      );
      await expect(face).toHaveCSS("width", "18px");
      await expect(face).toHaveText("P");

      // After picking B: your view sits in B, A keeps full contrast, and the
      // footer reads "Your view is in. Change".
      await box(weigh, "b").click();
      const foot = weigh.locator("[data-ask-answer]");
      await expect(foot).toHaveText(/^Your view is in\. · Change$/);
      await expect(box(weigh, "b").locator("[data-view-by]")).toContainText(
        "You",
      );
      await expect(box(weigh, "a")).toHaveCSS("opacity", "1");
      await shot(weigh, `product-weighed-${width}-${theme}`);

      // Maya sees: deciding. Both views sit in the options they were made for.
      const decide = card(page, "Which hero image goes on the launch post?");
      await expect(box(decide, "a").locator("[data-view-by]")).toHaveCount(1);
      await expect(box(decide, "b").locator("[data-view-by=priya]")).toHaveText(
        /^PPriya Nair$/,
      );
      await expect(decide.locator("[data-option-views]")).toHaveCount(0);
      await shot(decide, `product-deciding-${width}-${theme}`);
      // Maya clicks B: the card does not dim A or its weigh-in.
      await box(decide, "b").click();
      await expect(box(decide, "a")).toHaveCSS("opacity", "1");

      // Everyone sees: decided. "Priya Nair weighed in" is inside A.
      await page
        .getByRole("tab", { name: /Decisions/ })
        .first()
        .click();
      await page
        .locator("[data-decision]")
        .filter({ hasText: "Which plan card is shown first?" })
        .getByRole("button")
        .click();
      const done = page.locator("[data-decision-thread]");
      await done.locator("[data-ask-decided]").click();
      await expect(box(done, "a").locator("[data-view-by=priya]")).toHaveText(
        /^PPriya Nair weighed in$/,
      );
      await expect(box(done, "b").locator("[data-view-by=dana]")).toHaveText(
        /^DDana Ortiz \(guest\) weighed in$/,
      );
      await expect(done.locator("[data-option-views]")).toHaveCount(0);
      // Mock "Everyone sees: decided": the tick is inside B beside its title,
      // in the same box as B's weigh-in, and A has none.
      await expect(done.locator("[data-decided-tag]")).toHaveCount(1);
      await expect(box(done, "b").locator("[data-decided-tag]")).toHaveText(
        "✓ Maya Chen decided",
      );
      await expect(box(done, "b").locator("[data-view-by=dana]")).toHaveCount(
        1,
      );
      await expect(box(done, "a").locator("[data-decided-tag]")).toHaveCount(0);
      // The collapsed label has no doubled letter: the badge says B, the label does not.
      await expect(box(done, "b")).toHaveText(/^Btwo columns/);
      await shot(done, `product-decided-${width}-${theme}`);

      // Viewer matrix: a reader with no role, the decider, the asker's own user.
      for (const [q, who] of [
        ["Which sidebar goes on the docs?", "✓ Maya Chen decided"],
        ["Which empty state do we draw?", "✓ You decided"],
        ["Which badge colour do we ship?", "✓ Sam Rivera decided"],
      ] as const) {
        await open(page, width, theme);
        await page
          .getByRole("tab", { name: /Decisions/ })
          .first()
          .click();
        await page
          .locator("[data-decision]")
          .filter({ hasText: q })
          .getByRole("button")
          .click();
        const t = page.locator("[data-decision-thread]");
        await t.locator("[data-ask-decided]").click();
        await expect(t.locator("[data-decided-tag]")).toHaveText(who);
        await expect(t.locator("[data-option] [data-decided-tag]")).toHaveCount(
          1,
        );
        await expect(
          t
            .locator("[data-option]")
            .filter({ has: page.locator("[data-decided-tag]") })
            .locator("[data-view-by]"),
        ).toHaveCount(1);
        await shot(t, `viewer-${q.split(" ")[1]}-${width}-${theme}`);
      }
    });
  }
}
