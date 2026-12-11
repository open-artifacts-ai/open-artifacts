import { expect, test } from "@playwright/test";

// The first test asserts the pre-v2 card header ("decides; you can weigh in"):
// comments.ask_cards_v2 is GA, so it pins the flag off.

for (const width of [1280, 800, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`ask headers and recommendations at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(
        "/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=comments.ask_cards_v2=false",
      );
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      // #4019: on desktop wide the toolbar keeps "N asks for you" alongside the open column's chip.
      await expect(page.locator("[data-asks-for-you]:visible")).toHaveCount(
        width >= 960 ? 2 : 1,
      );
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
      await expect(mine.locator("[data-option]").last()).toHaveText(
        "Something else…",
      );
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
      // Once the waiting ask loads, the phone uses its label on the Comments button.
      await page
        .getByRole("button", {
          name: width === 390 ? /asks? for you$/ : /^Comments/,
        })
        .click();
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
      await expect(
        card.getByRole("button", { name: /Recommended/ }),
      ).toHaveAccessibleDescription("Why: The landing page is ready.");
      await expect(card.locator("[data-option]").last()).toHaveText(
        "Something else…",
      );
    });
  }
}

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Ask context keeps consistent font size when toggling More/Less at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=markdown");
      await page
        .getByRole("button", {
          name: width === 390 ? /asks? for you$/ : /^Comments/,
        })
        .click();

      const card = page.locator("[data-ask]", { hasText: "Which" });
      await expect(card).toBeVisible();
      const body = card.locator("[data-ask-body]");
      const toggle = card.getByRole("button", { name: "More" });
      await expect(toggle).toHaveAttribute("aria-expanded", "false");

      const readStyle = (locator: typeof body) =>
        locator.evaluate((el) => {
          const target = el.querySelector("p") ?? el;
          const cs = getComputedStyle(target);
          return { fontSize: cs.fontSize, lineHeight: cs.lineHeight };
        });

      const collapsed = await readStyle(body);

      await toggle.click();
      await expect(card.getByRole("button", { name: "Less" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      await expect(body.locator("p").first()).toBeVisible();
      const expanded = await readStyle(body);
      expect(expanded).toEqual(collapsed);

      const listItemStyle = await body
        .locator("li")
        .first()
        .evaluate((el) => {
          const cs = getComputedStyle(el);
          return { fontSize: cs.fontSize, lineHeight: cs.lineHeight };
        });
      expect(listItemStyle).toEqual(collapsed);

      await card.getByRole("button", { name: "Less" }).click();
      await expect(card.getByRole("button", { name: "More" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      const recollapsed = await readStyle(body);
      expect(recollapsed).toEqual(collapsed);
    });
  }
}
