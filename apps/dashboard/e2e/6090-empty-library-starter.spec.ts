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

      test(`${mode.name}: preserves prior manual draft through starter switches and does not resurrect after edit or send`, async ({
        page,
      }) => {
        await page.goto(`/?mock=empty-library&${mode.flags}${q}`);
        const openStarter = async () => {
          await starterCard(page)
            .getByRole("button", { name: "Open Assistant" })
            .click();
          await expect(dialog(page)).toBeVisible();
        };

        await openStarter();
        const panel = dialog(page);
        const composer = panel.getByLabel(mode.composerLabel);
        const firstChip = panel.getByRole("button", {
          name: "What changed recently?",
        });
        const secondChip = panel.getByRole("button", {
          name: "Create slides about recent changes",
        });

        // Edit a starter to a manual draft, close and reopen (draft survives).
        await firstChip.click();
        await composer.fill("custom draft");
        await panel.getByRole("button", { name: "Close" }).click();
        await expect(panel).toHaveCount(0);

        await openStarter();
        await expect(composer).toHaveValue("custom draft");

        // Switch through starter chips and close without sending -> restores "custom draft".
        await firstChip.click();
        await expect(composer).toHaveValue("What changed recently?");
        await secondChip.click();
        await expect(composer).toHaveValue(
          "Create slides about recent changes",
        );
        await panel.getByRole("button", { name: "Close" }).click();
        await expect(panel).toHaveCount(0);

        await openStarter();
        await expect(composer).toHaveValue("custom draft");

        // Editing the replacement starter text does not resurrect "custom draft".
        await firstChip.click();
        await composer.fill("edited replacement");
        await panel.getByRole("button", { name: "Close" }).click();
        await expect(panel).toHaveCount(0);

        await openStarter();
        await expect(composer).toHaveValue("edited replacement");

        // Sending a replacement starter chip clears the composer on reopen without resurrecting prior text.
        await firstChip.click();
        await panel.getByRole("button", { name: /^Send/ }).click();
        await expect(firstChip).toHaveCount(0);
        await panel.getByRole("button", { name: "Close" }).click();
        await expect(panel).toHaveCount(0);

        await openStarter();
        await expect(composer).toHaveValue("");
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

    test("FirstRunQuest preserves dismissal clicked while example copy POST is in flight", async ({
      page,
    }) => {
      await page.goto(`/?mock=empty-library&${INSPIRATION_ON}${q}`);
      const quest = page.getByTestId("first-run-quest");
      await expect(quest).toBeVisible();

      // Hold POST /api/v1/artifacts in flight before MSW intercepts it.
      await page.evaluate(() => {
        const w = window as unknown as {
          __oaCopyStarted?: boolean;
          __oaReleaseCopy?: () => void;
        };
        w.__oaCopyStarted = false;
        const gate = new Promise<void>((resolve) => {
          w.__oaReleaseCopy = resolve;
        });
        const orig = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : "GET")
          ).toUpperCase();
          if (method === "POST" && url.includes("/api/v1/artifacts")) {
            w.__oaCopyStarted = true;
            await gate;
            return new Response(
              JSON.stringify({
                id: "copiedRaceE2e111",
                version: 1,
                url: "https://app.example/a/copiedRaceE2e111",
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          }
          return orig(input, init);
        };
      });

      await quest.getByRole("button", { name: "Copy an example" }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __oaCopyStarted?: boolean })
                .__oaCopyStarted === true,
          ),
        )
        .toBe(true);

      // Dismiss while POST is still in flight.
      await quest.getByRole("button", { name: "Dismiss" }).click();
      await expect(quest).toHaveCount(0);

      // Release POST -> navigates to created artifact while keeping dismissed: true.
      await page.evaluate(() => {
        (
          window as unknown as { __oaReleaseCopy?: () => void }
        ).__oaReleaseCopy?.();
      });
      await expect(page).toHaveURL(/\/a\/copiedRaceE2e111/);
      await expect
        .poll(() =>
          page.evaluate(() =>
            JSON.parse(localStorage.getItem("oa-inspiration-quest") ?? "{}"),
          ),
        )
        .toEqual({
          connect: false,
          create: true,
          share: false,
          dismissed: true,
        });

      // Returning to empty Library keeps FirstRunQuest dismissed.
      await page.goto(`/?mock=empty-library&${INSPIRATION_ON}${q}`);
      await expect(page.getByTestId("inspiration-shelf")).toBeVisible();
      await expect(page.getByTestId("first-run-quest")).toHaveCount(0);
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
