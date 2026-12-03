import { expect, test } from "@playwright/test";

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
      const recommended = comment
        .getByRole("listitem")
        .filter({ hasText: "Recommended" });
      await expect(recommended).toContainText(
        "Why: It reads faster on a phone.",
      );
      await expect(recommended.getByRole("button")).not.toHaveAccessibleName(
        /Why:/,
      );
      await expect(comment.locator("[data-option]").last()).toHaveText(
        "Something else…",
      );
      const mine = page
        .locator("[data-comment]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      await expect(mine.locator("[data-ask-from]")).toContainText("asks you");
      await expect(mine.getByText("You decide")).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);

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

for (const theme of ["light", "dark"] as const) {
  test(`For you shows the same ask on a 390px phone in ${theme}`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
    await page.setViewportSize({ width: 390, height: 844 });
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
    await expect(card.locator("[data-option]").last()).toHaveText(
      "Something else…",
    );
  });
}
