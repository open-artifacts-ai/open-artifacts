// #3795: ask card copy matches the approved mock (72J9 "1 Decider" and "Try it").
// Shots only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const FLAGS = "flags=comments.ask_cards_v2";
const OUT = process.env.DESIGN_SHOTS_DIR;
const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${w} ${theme}: weighed in, and the decider's own answer`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 1600 : 900 });
      await page.goto(`/a/${ID}?mock=deciders&ownwords=1&${FLAGS}`);
      if (
        !(await page
          .getByRole("complementary", { name: "Comments" })
          .isVisible())
      )
        await page
          .getByRole("button", { name: /asks? for you$|comments/i })
          .first()
          .click();
      // #4019: on desktop wide the toolbar keeps "N asks for you" alongside the open column's chip.
      await expect(page.locator("[data-asks-for-you]:visible")).toHaveCount(
        w >= 960 ? 2 : 1,
      );

      // 1 Decider, "Sam sees: weighing in": selecting marks the option; "Weigh in: B" confirms.
      const weigh = page
        .locator("[data-comment]")
        .filter({ hasText: "Which pricing table goes on the landing page?" });
      await expect(
        weigh.getByRole("button", { name: "Weigh in", exact: true }),
      ).toBeDisabled();
      // Unselected recommended option keeps the Recommended pill & reason, with neutral default border (no green highlight).
      const neutralBorder =
        theme === "dark" ? "rgb(59, 65, 74)" : "rgb(190, 196, 205)";
      const greenBorder =
        theme === "dark" ? "rgb(111, 208, 143)" : "rgb(21, 122, 58)";
      const greenFill =
        theme === "dark" ? "rgb(23, 48, 34)" : "rgb(227, 243, 232)";
      const weighA = weigh.locator('[data-option="a"]');
      const weighRec = weigh.locator('[data-option="b"]');
      await expect(weighRec).not.toHaveAttribute("data-recommended-outline");
      await expect(weighRec.getByText("Recommended")).toBeVisible();
      await expect(
        weighRec.getByText("Why: It reads faster on a phone."),
      ).toBeVisible();
      await expect(weighRec).toHaveCSS("border-top-color", neutralBorder);
      await expect(weighRec).toHaveCSS(
        "border-top-color",
        await weighA.evaluate((el) => getComputedStyle(el).borderTopColor),
      );
      await expect(weighRec).not.toHaveCSS("border-top-color", greenBorder);
      await expect(weighRec).not.toHaveCSS("background-color", greenFill);
      // Decided option on the same page DOES have green border & fill.
      const decidedCard = page
        .locator("[data-comment]")
        .filter({ hasText: "Which plan card is shown first?" });
      const decidedWin = decidedCard.locator('[data-option="b"]');
      await expect(decidedWin).toHaveCSS("border-top-color", greenBorder);
      await expect(decidedWin).toHaveCSS("background-color", greenFill);
      await weigh.getByRole("button", { name: /two columns/ }).click();
      await expect(weigh.locator("[data-ask-answer]")).toHaveCount(0);
      const weighConfirm = weigh.getByRole("button", {
        name: "Weigh in: B",
        exact: true,
      });
      await expect(weighConfirm).toBeEnabled();
      await shot(weigh, `product-weighing-staged-${w}-${theme}`);
      await weighConfirm.click();
      const line = weigh.locator("[data-ask-answer]");
      await expect(line).toHaveText(
        "Your view is in. Maya Chen decides.Change",
      );
      await expect(line.getByRole("button", { name: "Change" })).toHaveCSS(
        "text-decoration-line",
        "underline",
      );
      await shot(weigh, `product-weighed-in-${w}-${theme}`);

      // 1 Decider, "Maya sees: deciding" + Try it, "The decider writes their own answer".
      const own = page
        .locator("[data-comment]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      await expect(
        own.getByRole("button", { name: "Decide", exact: true }),
      ).toBeDisabled();
      await own.getByRole("button", { name: /two columns/ }).click();
      await expect(
        own.getByRole("button", { name: "Decide: B", exact: true }),
      ).toBeEnabled();
      await shot(own, `product-deciding-staged-${w}-${theme}`);
      await own.getByRole("button", { name: /Something else/ }).click();
      await own
        .getByPlaceholder("Say what you'd like instead")
        .fill(
          "Ideas 1 + 3 + 5: decider, pass it on, and Decisions showing who decided",
        );
      await expect(
        own.getByRole("button", { name: "Decide: my own answer" }),
      ).toBeEnabled();
      await expect(own.getByRole("button", { name: "Send" })).toHaveCount(0);
      await shot(own, `product-own-answer-${w}-${theme}`);
    });
  }
}

for (const w of [1280, 390]) {
  test(`${w} default prod (comments.ask_cards_v2: false): legacy weigh-in line and Send button`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
    await page.setViewportSize({ width: w, height: w < 600 ? 1600 : 900 });
    await page.goto(`/a/${ID}?mock=deciders&ownwords=1`);
    if (
      !(await page.getByRole("complementary", { name: "Comments" }).isVisible())
    )
      await page
        .getByRole("button", { name: /asks? for you$|comments/i })
        .first()
        .click();

    const weigh = page
      .locator("[data-comment]")
      .filter({ hasText: "Which pricing table goes on the landing page?" });
    await weigh.getByRole("button", { name: /two columns/ }).click();
    const line = weigh.locator("[data-ask-answer]");
    await expect(line).toHaveText("Your view is in. · Change");

    const own = page
      .locator("[data-comment]")
      .filter({ hasText: "Which hero image goes on the launch post?" });
    await own.getByRole("button", { name: /Something else/ }).click();
    await own
      .getByPlaceholder("Say what you'd like instead")
      .fill("Legacy own-words answer");
    await expect(
      own.getByRole("button", { name: "Send", exact: true }),
    ).toBeEnabled();
    await expect(
      own.getByRole("button", { name: "Decide: my own answer" }),
    ).toHaveCount(0);
  });
}
