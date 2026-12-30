import { expect, type Page, test } from "@playwright/test";

// #6090: empty-library @Assistant starter chips stay visible until send,
// clear unsent starter text on close, and FirstRunQuest reconciles stale
// localStorage when returning to an empty Library. Zero sleeps.

const THREAD_ON = "flags=agents.hosted_ai,ai.library_thread,slides.enabled";
const ONE_SHOT_ON = "flags=agents.hosted_ai,slides.enabled";
const INSPIRATION_ON = "flags=onboarding.inspiration_v1";

const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;

const dialog = (page: Page) => page.getByRole("dialog");
const starterCard = (page: Page) =>
  page.locator("[data-library-assistant-starter]");

for (const [install, q] of INSTALLS) {
  test.describe(`${install} empty-library starter (#6090)`, () => {
    for (const mode of [
      {
        name: "library thread",
        flags: THREAD_ON,
        composerLabel: "Message @Assistant",
      },
      {
        name: "one-shot assistant",
        flags: ONE_SHOT_ON,
        composerLabel: "Prompt",
      },
    ]) {
      test(`${mode.name}: starter chips stay visible on click, clear on close, and transition on send`, async ({
        page,
      }) => {
        await page.goto(`/?mock=empty-library&${mode.flags}${q}`);

        await expect(
          starterCard(page).getByRole("heading", {
            name: "Start with Assistant",
          }),
        ).toBeVisible();

        await starterCard(page)
          .getByRole("button", { name: "Open Assistant" })
          .click();
        const panel = dialog(page);
        await expect(panel).toBeVisible();

        const firstChip = panel.getByRole("button", {
          name: "What changed recently?",
        });
        const secondChip = panel.getByRole("button", {
          name: "Create slides about recent changes",
        });
        const composer = panel.getByLabel(mode.composerLabel);

        // Clicking a starter chip fills the composer and keeps both chips visible.
        await expect(firstChip).toBeVisible();
        await expect(secondChip).toBeVisible();
        await firstChip.click();
        await expect(composer).toHaveValue("What changed recently?");
        await expect(firstChip).toBeVisible();
        await expect(secondChip).toBeVisible();

        // Switching to the second starter chip keeps both chips visible too.
        await secondChip.click();
        await expect(composer).toHaveValue(
          "Create slides about recent changes",
        );
        await expect(firstChip).toBeVisible();
        await expect(secondChip).toBeVisible();

        // Closing without sending clears unsent starter text and keeps the empty-library starter accessible.
        await panel.getByRole("button", { name: "Close" }).click();
        await expect(panel).toHaveCount(0);
        await expect(
          starterCard(page).getByRole("heading", {
            name: "Start with Assistant",
          }),
        ).toBeVisible();

        // Reopening shows a clean empty composer and both starter chips.
        await starterCard(page)
          .getByRole("button", { name: "Open Assistant" })
          .click();
        await expect(panel).toBeVisible();
        await expect(composer).toHaveValue("");
        await expect(firstChip).toBeVisible();
        await expect(secondChip).toBeVisible();

        // Sending actually transitions out of the starter chips.
        await firstChip.click();
        await panel.getByRole("button", { name: /^Send/ }).click();
        await expect(firstChip).toHaveCount(0);
        await expect(secondChip).toHaveCount(0);
      });
    }

    test("FirstRunQuest reconciles stale localStorage on empty library while respecting explicit dismiss", async ({
      page,
    }) => {
      await page.addInitScript(() => {
        localStorage.setItem(
          "oa-inspiration-quest",
          JSON.stringify({
            connect: true,
            create: true,
            share: true,
            dismissed: false,
          }),
        );
      });

      await page.goto(`/?mock=empty-library&${INSPIRATION_ON}${q}`);
      const quest = page.getByTestId("first-run-quest");
      await expect(quest).toBeVisible();
      await expect(
        quest.getByRole("button", { name: "Copy an example" }),
      ).toBeVisible();

      const reconciled = await page.evaluate(() =>
        JSON.parse(localStorage.getItem("oa-inspiration-quest") ?? "{}"),
      );
      expect(reconciled).toEqual({
        connect: false,
        create: false,
        share: false,
        dismissed: false,
      });

      // Explicit dismiss hides the quest and persists across reload.
      await quest.getByRole("button", { name: "Dismiss" }).click();
      await expect(quest).toHaveCount(0);

      // Remove initScript side effects by checking stored value after dismiss.
      const dismissed = await page.evaluate(() =>
        JSON.parse(localStorage.getItem("oa-inspiration-quest") ?? "{}"),
      );
      expect(dismissed.dismissed).toBe(true);
    });
  });
}

for (const vp of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile-390", width: 390, height: 844 },
]) {
  for (const scheme of ["light", "dark"] as const) {
    test(`layout check: ${vp.name} ${scheme} keeps starter chips visible after click without overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`/?mock=empty-library&${THREAD_ON}&hosted=solo`);

      await starterCard(page)
        .getByRole("button", { name: "Open Assistant" })
        .click();
      const panel = dialog(page);
      const firstChip = panel.getByRole("button", {
        name: "What changed recently?",
      });
      await firstChip.click();

      await expect(panel.getByLabel("Message @Assistant")).toHaveValue(
        "What changed recently?",
      );
      await expect(firstChip).toBeVisible();
      await expect(
        panel.getByRole("button", {
          name: "Create slides about recent changes",
        }),
      ).toBeVisible();

      // Panel stays within viewport bounds with no horizontal overflow.
      const box = await panel.boundingBox();
      expect(box).not.toBeNull();
      if (!box) throw new Error("Missing panel bounding box");
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(vp.width + 1);
    });
  }
}
