// #3823: the mock's "Coach stopped" moment (TUCoH3j1CB6Bs2pA) in the Chat tab.
// The page's agent is known but not running. Shots only when CHAT_SHOTS_DIR is
// set; the assertions always run.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;
const OWNER_PAGE = "Cd5fGhJkLm6nPqRs";
// Owned by someone else, shared with the signed-in person as an editor.
const MEMBER_PAGE = "JkBnPqRsTu5vWxYz";

async function openChat(page: Page, pageId: string, away = true) {
  await page.goto(`/a/${pageId}?mock=bus${away ? "&awayName" : ""}`);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`${theme} ${width}px: owner sees the stopped line and can pick an agent`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      // The page is already bound to the away role (the picker no longer
      // offers one), so the owner sees the stopped line at once.
      await openChat(page, OWNER_PAGE);
      const box = page.getByRole("textbox", { name: "Message" });
      await box.fill("dinner");
      await box.press("Enter");
      await expect(
        page.getByRole("log").getByText("dinner", { exact: true }),
      ).toBeVisible();
      const line = page.locator(".oa-chat .stop");
      await expect(line).toContainText(
        "manager is stopped. Your message is kept here. Pick a running agent to answer it.",
      );
      await expect(
        line.getByRole("button", { name: "Pick an agent" }),
      ).toHaveClass(/btn p/);
      await expect(page.getByText("No agent is answering.")).toHaveCount(0);
      // The mock draws the line after the last message, above the box.
      // Read both rects in one frame so the mobile sheet's height transition
      // cannot shift the panel between two separate boundingBox() calls.
      const boxes = await page.evaluate(() => {
        const log = document
          .querySelector('[role="log"]')
          ?.getBoundingClientRect();
        const stop = document
          .querySelector(".oa-chat .stop")
          ?.getBoundingClientRect();
        return log && stop
          ? { logBottom: log.bottom, lineTop: stop.top }
          : null;
      });
      expect(boxes).not.toBeNull();
      expect(boxes?.lineTop ?? 0).toBeGreaterThanOrEqual(
        (boxes?.logBottom ?? 0) - 1,
      );
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await page.screenshot({
          path: `${OUT}/stopped-owner-${theme}-${width}.png`,
        });
      }
      await line.getByRole("button", { name: "Pick an agent" }).click();
      await expect(page.getByLabel("Who answers this page?")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Save agent" }),
      ).toBeVisible();
    });

    test(`${theme} ${width}px: a member sees only that the agent is stopped`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await openChat(page, MEMBER_PAGE);
      const line = page.locator(".oa-chat .stop");
      await expect(line).toHaveText("manager is stopped.");
      await expect(
        page.getByRole("button", { name: "Pick an agent" }),
      ).toHaveCount(0);
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await page.screenshot({
          path: `${OUT}/stopped-member-${theme}-${width}.png`,
        });
      }
    });
  }
}

test("with no agent at all the panel keeps its line, not the stopped one", async ({
  page,
}) => {
  await openChat(page, OWNER_PAGE, false);
  await expect(page.getByText("No agent is answering.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Pick an agent" }),
  ).toBeVisible();
  await expect(page.locator(".oa-chat .stop")).toHaveCount(0);
});
