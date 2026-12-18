// #3797: a decided ask stays a card (72J9 tab "1 Decider", "Everyone sees: decided"; Try it "Decided").
// The assertions are the regression test; PNGs are written only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { openAsks } from "./3801-open";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DESIGN_SHOTS_DIR;
const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

test.use({ timezoneId: "UTC" });

for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${w} ${theme}: decided ask stays a card`, async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: 1400 });
      await page.goto(
        `/a/${ID}?mock=deciders&ownwords=1&flags=comments.ask_cards_v2`,
      );
      await openAsks(page);
      const card = page
        .locator("[data-comment]")
        .filter({ hasText: "Which plan card is shown first?" });
      const head = card.locator("[data-ask-from]");
      // Past tense once decided; no green bar, no "weigh in" prompt, no greyed row.
      await expect(head).toContainText("asked");
      await expect(head).not.toContainText("asks");
      await expect(card.locator("[data-ask-decided]")).toHaveCount(0);
      await expect(card.getByText("Reply to ask for a change")).toHaveCount(0);
      await expect(card.getByText(/B, B:/)).toHaveCount(0);
      await expect(card.getByText(/you can weigh in/)).toHaveCount(0);
      await expect(card.getByText(/Something else/)).toHaveCount(0);
      await expect(card.locator("[data-option]")).toHaveCount(2);
      // "✓ Maya Chen decided" sits on the chosen option, in its label row.
      const a = card.locator('[data-option="a"]');
      const b = card.locator('[data-option="b"]');
      await expect(b.locator("[data-decided-tag]")).toHaveText(
        "✓ Maya Chen decided",
      );
      // Winning option keeps its distinct green border (--oa-success-fg) & fill (--oa-success-soft) vs unpicked (--oa-border / --oa-surface) in both light and dark.
      const winBg = await b.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      );
      const loseBg = await a.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      );
      expect(winBg).not.toBe(loseBg);
      expect(winBg).toBe(
        theme === "dark" ? "rgb(23, 48, 34)" : "rgb(227, 243, 232)",
      );
      expect(loseBg).toBe(
        theme === "dark" ? "rgb(28, 31, 35)" : "rgb(255, 255, 255)",
      );
      await expect(b).toHaveCSS(
        "border-top-color",
        theme === "dark" ? "rgb(111, 208, 143)" : "rgb(21, 122, 58)",
      );
      await expect(a).toHaveCSS(
        "border-top-color",
        theme === "dark" ? "rgb(59, 65, 74)" : "rgb(190, 196, 205)",
      );
      await expect(card.getByText("Recommended")).toHaveCount(0);
      await expect(
        card.locator('[data-option="a"] [data-decided-tag]'),
      ).toHaveCount(0);
      await expect(card.locator("[data-ask-decided-foot]")).toHaveText(
        "Decided 11:00.",
      );
      // The mock's decided card drops the option detail lines.
      await expect(
        card.getByText("Solo, Team and Business side by side."),
      ).toHaveCount(0);
      await shot(
        page.locator("[data-thread]").filter({ has: card }),
        `product-decided-${w}-${theme}`,
      );

      // Own words: the decision card, then the foot line.
      const mine = page
        .locator("[data-comment]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      await mine.getByRole("button", { name: "Something else…" }).click();
      await mine
        .getByPlaceholder(/./)
        .fill(
          "Ideas 1 + 3 + 5: decider, pass it on, and Decisions showing who decided",
        );
      await mine
        .getByRole("button", { name: "Decide: my own answer", exact: true })
        .click();
      await expect(mine.locator("[data-own-decided]")).toBeVisible();
      await expect(
        mine.locator("[data-own-decided] [data-decided-tag]"),
      ).toHaveText("✓ You decided");
      await expect(mine.locator("[data-ask-from]")).toContainText("asked");
      await expect(mine.locator("[data-ask-decided-foot]")).toHaveText(
        "Decided 12:00.",
      );
      const change = mine.getByRole("button", { name: "Change", exact: true });
      await expect(change).toBeVisible();
      await expect(change).toHaveCSS("text-decoration-line", "underline");
      // A team ask (Sam and Priya weighed in) lists its options with their weigh-ins above the green box, not folded.
      await expect(mine.getByText("options not picked")).toHaveCount(0);
      await expect(mine.locator("[data-option]")).toHaveCount(2);
      await expect(mine.getByText("Sam Rivera weighed in")).toBeVisible();
      await expect(mine.getByText("Reply to ask for a change")).toHaveCount(0);
      await shot(
        page.locator("[data-thread]").filter({ has: mine }),
        `product-ownwords-decided-${w}-${theme}`,
      );
    });
  }
}
