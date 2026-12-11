// #3794: weigh-ins sit inside the option box they were made for (mock 72J9 v13,
// tab "1 Decider"). The pre-v2 cards: comments.ask_cards_v2 is GA, so the
// spec pins it off (the kill-switch path, still shipped). Asserts the mock's structure and copy; writes shots only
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
  await page.goto(`/a/${ID}?mock=deciders&flags=comments.ask_cards_v2=false`);
  // On a phone the visible control is "N asks for you" (there is no Comments button).
  await page
    .getByRole("button", { name: width < 600 ? /asks? for you$/ : /^Comments/ })
    .click();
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
      await expect(box(weigh, "a").locator("[data-weigh-ins]")).toHaveText(
        /^PPriya Nair$/,
      );
      await expect(box(weigh, "a")).not.toContainText("weighed in");
      await expect(weigh.locator("[data-option-views]")).toHaveCount(0);
      await expect(weigh).not.toContainText("weighed in");
      await shot(weigh, `product-weighing-${width}-${theme}`);
      // The face is the mock's .av.sm: 18px, filled, one letter.
      const face = box(weigh, "a").locator("[data-weigh-ins] [data-avatar]");
      await expect(face).toHaveCSS("width", "18px");
      await expect(face).toHaveText("P");

      // After picking B: your view sits in B, A keeps full contrast, and the
      // footer reads "Your view is in. Change".
      await box(weigh, "b").click();
      const foot = weigh.locator("[data-ask-answer]");
      await expect(foot).toHaveText(/^Your view is in\. · Change$/);
      await expect(box(weigh, "b").locator("[data-weigh-ins]")).toContainText(
        "You",
      );
      await expect(box(weigh, "a")).toHaveCSS("opacity", "1");
      await shot(weigh, `product-weighed-${width}-${theme}`);

      // Maya sees: deciding. Both views sit in the options they were made for.
      const decide = card(page, "Which hero image goes on the launch post?");
      await expect(box(decide, "a").locator("[data-weigh-ins]")).toHaveCount(1);
      await expect(box(decide, "b").locator("[data-weigh-ins]")).toHaveText(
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
      await expect(box(done, "a").locator("[data-weigh-ins]")).toHaveText(
        /^PPriya Nair weighed in$/,
      );
      await expect(box(done, "b").locator("[data-weigh-ins]")).toHaveText(
        /^DDana Ortiz \(guest\) weighed in$/,
      );
      await expect(done.locator("[data-option-views]")).toHaveCount(0);
      // Mock "Everyone sees: decided": the tick is inside B beside its title,
      // in the same box as B's weigh-in, and A has none.
      await expect(done.locator("[data-decided-tag]")).toHaveCount(1);
      await expect(box(done, "b").locator("[data-decided-tag]")).toHaveText(
        "✓ Maya Chen decided",
      );
      await expect(box(done, "b").locator("[data-weigh-ins]")).toHaveCount(1);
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
            .locator("[data-weigh-ins]"),
        ).toHaveCount(1);
        await shot(t, `viewer-${q.split(" ")[1]}-${width}-${theme}`);
      }
    });
  }
}

// #3794 reviewer: two people on the same option share one faces row, as the
// mock's Try it draws it (".faces": faces first, then "Priya Nair, Sam Rivera"),
// open and decided, for the decider, a weigher, a reader and the asker.
for (const width of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const who of ["weigher", "decider", "reader", "asker"]) {
      test(`two weigh-ins on one option are one faces row as ${who} at ${width}px in ${theme}`, async ({
        page,
      }) => {
        await open(page, width, theme);
        const c = card(page, `Which ${who} layout goes on the dashboard?`);
        const a = box(c, "a");
        // Zero on B, two on A, drawn on one line.
        await expect(box(c, "b").locator("[data-avatar]")).toHaveCount(0);
        await expect(a.locator("[data-avatar]")).toHaveCount(2);
        await a.scrollIntoViewIfNeeded();
        const [f1, f2] = await a
          .locator("[data-avatar]")
          .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
        expect(f1).toBe(f2);
        await expect(a.locator("[data-avatar]").first()).toBeVisible();
        await expect(a.locator("[data-avatar]").last()).toBeVisible();
        const row = a.locator("[data-weigh-ins]");
        await expect(row).toHaveCount(1);
        await expect(row).toHaveText(/^PSPriya Nair, Sam Rivera$/);
        await expect(row).toHaveCSS("display", "flex");
        await shot(c, `product-${who}-two-open-${width}-${theme}`);
        await page
          .getByRole("tab", { name: /Decisions/ })
          .first()
          .click();
        await page
          .locator("[data-decision]")
          .filter({
            hasText: `Which ${who} layout shipped on the dashboard?`,
          })
          .getByRole("button")
          .click();
        const done = page.locator("[data-decision-thread]");
        await done.locator("[data-ask-decided]").click();
        const da = box(done, "a");
        await expect(da.locator("[data-avatar]")).toHaveCount(2);
        const drow = da.locator("[data-weigh-ins]");
        await expect(drow).toHaveCount(1);
        await expect(drow).toHaveText(/^PSPriya Nair, Sam Rivera weighed in$/);
        // The chosen box holds the tick and no weigh-in row (the decider's pick is the tick).
        await expect(done.locator("[data-decided-tag]")).toHaveCount(1);
        await expect(box(done, "b").locator("[data-decided-tag]")).toHaveCount(
          1,
        );
        await expect(box(done, "b").locator("[data-weigh-ins]")).toHaveCount(0);
        await expect(da.locator("[data-decided-tag]")).toHaveCount(0);
        await shot(done, `product-${who}-two-decided-${width}-${theme}`);
      });
    }
  }
}

// #3794 reviewer: a real click as Sam. Priya is on A; Sam chooses B, then A,
// and A's row must show both faces on one line followed by "Priya Nair, You".
for (const width of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Sam changing B to A joins Priya's row at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await open(page, width, theme);
      const c = card(page, "Which pricing table goes on the landing page?");
      const faces = box(c, "a").locator("[data-avatar]");
      // Zero on B, one on A to start.
      await expect(faces).toHaveCount(1);
      await expect(box(c, "b").locator("[data-avatar]")).toHaveCount(0);
      await box(c, "b").click();
      await expect(box(c, "b").locator("[data-avatar]")).toHaveCount(1);
      await expect(faces).toHaveCount(1);
      await c
        .locator("[data-ask-answer]")
        .getByRole("button", { name: "Change" })
        .click();
      await box(c, "a").click();
      // A now has two faces; B is back to zero.
      await expect(faces).toHaveCount(2);
      await expect(box(c, "b").locator("[data-avatar]")).toHaveCount(0);
      await c.scrollIntoViewIfNeeded();
      await box(c, "a").scrollIntoViewIfNeeded();
      const [f1, f2] = await faces.evaluateAll((els) =>
        els.map((e) => e.getBoundingClientRect().top),
      );
      expect(f1).toBe(f2);
      await expect(faces.first()).toBeVisible();
      await expect(faces.last()).toBeVisible();
      const row = box(c, "a").locator("[data-weigh-ins]");
      await expect(row).toHaveCount(1);
      await expect(row).toHaveText(/^PAPriya Nair, You$/);
      await shot(c, `product-sam-two-${width}-${theme}`);
    });
  }
}

// Own-words weigh-ins are not in the mock: each keeps its author in the same
// row as its own typed words, never one shared name list.
for (const width of [1280, 390]) {
  test(`two own-words weigh-ins each keep their author at ${width}px`, async ({
    page,
  }) => {
    await open(page, width, "light");
    const c = card(page, "Which billing note goes on the pricing page?");
    await expect(c.first()).toBeVisible();
    const rowOf = (text: string) =>
      c
        .locator("[data-weigh-ins]")
        .filter({ has: page.getByText(text, { exact: true }) });
    const priya = rowOf("Keep the monthly price.");
    const sam = rowOf("Show the annual discount.");
    await expect(priya).toHaveCount(1);
    await expect(sam).toHaveCount(1);
    await expect(priya).toContainText("Priya");
    await expect(priya).not.toContainText("Sam");
    await expect(priya).not.toContainText("annual");
    await expect(sam).toContainText("Sam");
    await expect(sam).not.toContainText("Priya");
    await expect(sam).not.toContainText("monthly");
    await shot(c.first(), `own-words-${width}`);
  });
}
