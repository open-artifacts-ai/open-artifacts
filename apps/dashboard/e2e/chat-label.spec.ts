import { expect, type Page, test } from "@playwright/test";

// #3831: the mock's strip "Comments · Chat with <agent>" (Q4s step 2; "Chat"
// on a phone, TUC) in the title bar and on the panel tab. The agent is named
// only while it answers. Shots go to CHAT_SHOTS_DIR when it is set (CI sets none).
const PAGE = "/a/Cd5fGhJkLm6nPqRs?mock=bus";
const shotsDir = process.env.CHAT_SHOTS_DIR;

const pick = async (page: Page, agent: RegExp) => {
  await page.getByRole("button", { name: "Pick an agent" }).click();
  const select = page.getByLabel("Who answers this page?");
  const label = await select
    .locator("option")
    .filter({ hasText: agent })
    .first()
    .textContent();
  await select.selectOption({ label: label ?? "" });
  await page.getByRole("button", { name: "Save agent" }).click();
};

for (const scheme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`chat label at ${width}px ${scheme}: named while answering, one click from the title bar`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 844 });
      await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
      await page.goto(PAGE);
      const strip = page.locator("[data-chat-bar]");
      const phone = width === 390;
      // No agent yet: nobody is named.
      await expect(strip).toHaveText("Chat");
      if (shotsDir)
        await page.screenshot({
          path: `${shotsDir}/titlebar-${width}-${scheme}-none.png`,
        });

      // One click from the title bar opens the panel on Chat.
      await strip.click();
      await expect(
        page.getByRole("textbox", { name: "Message" }),
      ).toBeVisible();
      await expect(
        page.getByRole("tab", { name: "Chat", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await expect(strip).toHaveAttribute("aria-expanded", "true");
      await expect(strip.locator("b")).toHaveText("Chat");

      // A role nobody holds is not named.
      await pick(page, /^reviewer/);
      await expect(strip).toHaveText("Chat");
      await expect(
        page.getByRole("tab", { name: "Chat", exact: true }),
      ).toBeVisible();

      // An agent that is live answers: named on desktop, "Chat" on a phone.
      await pick(page, /^manager/);
      await expect(page.getByText("No agent is answering.")).toHaveCount(0);
      const live = phone ? "Chat" : "Chat with manager";
      await expect(
        page.getByRole("tab", { name: live, exact: true }),
      ).toBeVisible();
      await expect(strip).toHaveText(live);
      if (shotsDir)
        await page.screenshot({
          path: `${shotsDir}/panel-${width}-${scheme}-live.png`,
        });

      // Toggling from the bar closes the panel again; the bar keeps the name.
      await strip.click();
      await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(
        0,
      );
      await expect(strip).toHaveText(live);
      if (shotsDir)
        await page.screenshot({
          path: `${shotsDir}/titlebar-${width}-${scheme}-live.png`,
        });
    });
  }
}

test("a long agent name ends in an ellipsis and keeps its full name in the title", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(PAGE);
  await page.locator("[data-chat-bar]").click();
  await pick(page, /^manager/);
  const tab = page.getByRole("tab", { name: "Chat with manager" });
  await expect(tab.locator("span").first()).toHaveAttribute(
    "title",
    "Chat with manager",
  );
  await expect(page.locator("[data-chat-bar]")).toHaveAttribute(
    "title",
    "Chat with manager",
  );
});

test("the Comments button keeps its name and behavior beside the Chat button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(PAGE);
  const comments = page.getByRole("button", { name: /^Comments/ }).first();
  await comments.click();
  await expect(comments).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("tab", { name: "Comments", exact: false }).first(),
  ).toHaveAttribute("aria-selected", "true");
  await comments.click();
  await expect(comments).toHaveAttribute("aria-expanded", "false");
});
