import { expect, type Page, test } from "@playwright/test";

async function resolvedColor(page: Page, cssVar: string) {
  return page.evaluate((v) => {
    const el = document.createElement("span");
    el.style.color = `var(${v})`;
    document.body.append(el);
    const color = getComputedStyle(el).color;
    el.remove();
    return color;
  }, cssVar);
}

for (const width of [1280, 800, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`ask headers and recommendations at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=deciders");
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      await expect(page.locator("[data-asks-for-you]:visible")).toHaveCount(1);
      const question = "Which pricing table goes on the landing page?";
      const comment = page
        .locator("[data-comment]")
        .filter({ has: page.getByText(question, { exact: true }) });
      await expect(comment.locator("[data-ask-from]")).toHaveCount(1);
      await expect(
        comment.locator("[data-agent-tag], [data-ask-body]"),
      ).toHaveCount(0);
      await expect(comment.getByText(question, { exact: true })).toHaveCount(1);
      await expect(comment.locator("[data-ask-from]")).toContainText(
        "asks Maya",
      );
      await expect(
        comment.getByText(/decides; you can weigh in/),
      ).toBeVisible();
      const recommended = comment.getByRole("button", { name: /Recommended/ });
      await expect(recommended).toHaveAccessibleDescription(
        "Why: It reads faster on a phone.",
      );
      await expect(recommended).not.toHaveAccessibleName(/Why:/);
      // #3803: recommended option has green outline; non-recommended keeps standard border.
      const green = await resolvedColor(page, "--oa-success-fg");
      await expect(recommended).toHaveCSS("border-top-color", green);
      await expect(recommended).toHaveCSS("border-top-style", "solid");
      await expect(recommended).toHaveCSS("border-top-width", "1px");
      const plain = comment
        .locator("[data-option]")
        .filter({ hasNotText: /Recommended|Something else/ })
        .first();
      await expect(plain).toHaveCSS("border-top-style", "solid");
      await expect(plain).not.toHaveCSS("border-top-color", green);
      const detail = recommended.getByText(
        "Solo and Team; Business as a line under them.",
      );
      const why = recommended.getByText("Why: It reads faster on a phone.");
      await expect(detail).toBeVisible();
      await expect(why).toHaveCSS(
        "color",
        await detail.evaluate((el) => getComputedStyle(el).color),
      );
      expect(
        await detail.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.scrollHeight <= el.clientHeight,
        ),
      ).toBe(true);
      // #3796: only the decider gets "Something else…"; weighing in does not.
      await expect(comment.locator("[data-own-words]")).toHaveCount(0);
      const mine = page
        .locator("[data-comment]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      const ownRow = mine.locator("[data-option]").last();
      await expect(ownRow).toHaveText("Something else…");
      // #3803: Something else… is a muted dashed row with regular font weight.
      await expect(ownRow).toHaveCSS("border-top-style", "dashed");
      await expect(ownRow).toHaveCSS("font-weight", "400");
      await expect(ownRow).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(ownRow).toHaveCSS(
        "color",
        await resolvedColor(page, "--oa-text-muted"),
      );
      await expect(ownRow.locator("b")).toHaveCount(0);
      const mineRec = mine.getByRole("button", { name: /Recommended/ });
      await expect(mineRec).toHaveCSS("border-top-color", green);
      await expect(mineRec).toHaveCSS("border-top-style", "solid");
      await expect(mine.locator("[data-ask-from]")).toContainText("asks you");
      await expect(mine.getByText("You decide")).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);

      if (width !== 800) {
        await test.info().attach(`ask-card-${width}-${theme}.png`, {
          body: await comment.screenshot(),
          contentType: "image/png",
        });
      }
      await page
        .getByRole("tab", { name: /Decisions/ })
        .first()
        .click();
      const decision = page
        .locator("[data-decision]")
        .filter({ hasText: "Which plan card is shown first?" });
      await decision.getByRole("button").click();
      const thread = page.locator("[data-decision-thread]");
      await thread.locator("[data-ask-decided]").click();
      await expect(
        thread.getByRole("button", { name: /Recommended/ }),
      ).toHaveAccessibleDescription("Why: It reads faster on a phone.");

      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=decisions");
      await page.getByRole("button", { name: /^Comments/ }).click();
      const verified = page
        .locator("[data-comment]")
        .filter({ hasText: "Deploy v0.171 to production?" });
      await expect(verified.locator("[data-ask-from]")).toHaveCount(1);
      await expect(verified.locator("[data-ask-body]")).toHaveCount(0);
      await expect(verified.getByText("Verified with passkey")).toBeVisible();
    });
  }
}

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`For you shows the same ask at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/?mock=foryou");
      await page.locator("[data-for-you-bell]").click();
      const question = "Ship the landing with the waitlist?";
      await page.getByRole("button", { name: question }).click();
      const card = page.locator("[data-for-you-ask]");
      await expect(card.locator("[data-ask-from]")).toContainText(
        "OA Manager asks you ·",
      );
      await expect(card.getByText(question, { exact: true })).toHaveCount(1);
      const forYouRec = card.getByRole("button", { name: /Recommended/ });
      await expect(forYouRec).toHaveAccessibleDescription(
        "Why: The landing page is ready.",
      );
      const green = await resolvedColor(page, "--oa-success-fg");
      await expect(forYouRec).toHaveCSS("border-top-color", green);
      await expect(forYouRec).toHaveCSS("border-top-style", "solid");
      const forYouPlain = card
        .locator("[data-option]")
        .filter({ hasNotText: /Recommended|Something else/ })
        .first();
      await expect(forYouPlain).not.toHaveCSS("border-top-color", green);
      const forYouOwn = card.locator("[data-option]").last();
      await expect(forYouOwn).toHaveText("Something else…");
      await expect(forYouOwn).toHaveCSS("border-top-style", "dashed");
      await expect(forYouOwn).toHaveCSS("font-weight", "400");
      await expect(forYouOwn).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(forYouOwn).toHaveCSS(
        "color",
        await resolvedColor(page, "--oa-text-muted"),
      );
      await expect(forYouOwn.locator("b")).toHaveCount(0);
    });
  }
}
