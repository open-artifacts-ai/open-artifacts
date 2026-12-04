// #3831: the title bar reads "Comments · Chat with <agent>" and the happy path
// (owner types in Chat, the linked agent answers, the reply shows) runs from
// that control. Then the failure this PR fixes: a gone agent is not named.
// Local helper (chat-harness.ts is not edited): openChatFromBar.

import type { Page } from "@playwright/test";
import { spendDeviceCodes } from "./bus-confirm";
import { chatLog, openMember, sendChat, startChatAgent } from "./chat-harness";
import { expect, test } from "./fixtures";

test.afterEach(async () => {
  await spendDeviceCodes();
});

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

/** The title bar's Chat button: one click from the page to the Chat panel. */
async function openChatFromBar(page: Page, id: string, name: string) {
  await page.goto(`/a/${id}`);
  const bar = page.locator("[data-chat-bar]");
  await expect(bar).toHaveText(`Chat with ${name}`);
  await bar.click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
}

test("owner opens Chat from the title bar, the agent answers, a gone agent is not named", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await openMember(browser, "chat-3831");
  const agent = await startChatAgent(page);
  try {
    const id = await agent.publish({ title: `Chat label ${Date.now()}` });
    await openChatFromBar(page, id, agent.name);
    await expect(
      page.getByRole("tab", { name: `Chat with ${agent.name}` }),
    ).toHaveAttribute("aria-selected", "true");
    await sendChat(page, "hello");
    const notice = await agent.nextChatNotice();
    expect(notice.artifactId).toBe(id);
    await agent.answer(notice, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The agent goes away: the next poll reads answering:false and the bar and
    // the tab stop naming it (#3823); a reload is not needed.
    agent.goDown();
    await expect(page.locator("[data-chat-bar]")).toHaveText("Chat", {
      timeout: 40_000,
    });
    await expect(
      page.getByRole("tab", { name: "Chat", exact: true }),
    ).toBeVisible();
  } finally {
    await agent.close();
    await page.context().close();
  }
});
