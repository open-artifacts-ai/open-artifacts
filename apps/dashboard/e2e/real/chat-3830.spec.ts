// #3830: chat messages are bubbles. The happy path (owner types, the linked agent
// answers), then the bug: the owner's own message is a right-hand bubble labelled
// "You" (not their email), the agent's reply a left bubble with the agent's name,
// and a second person sees the owner's message as someone else's, by name.

import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  sendChat,
  sharePage,
  startChatAgent,
} from "./chat-harness";
import { expect, test } from "./fixtures";

test.afterEach(async () => {
  await spendDeviceCodes();
});

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("the owner's message is a You bubble and the agent's reply a named bubble", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page, email } = await openMember(browser, "chat-owner");
  const agent = await startChatAgent(page);
  let second: Awaited<ReturnType<typeof openMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat bubbles ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    second = await openMember(browser, "chat-commenter");
    await sharePage(page, id, second.email, "commenter");
    await openChatTab(second.page, id);

    const notice = await agent.nextChatNotice();
    await agent.answer(notice, "Yes, I am here.");

    const mine = chatLog(page).locator(".b.me", { hasText: "hello" });
    await expect(mine.locator("small")).toHaveText("You");
    const reply = chatLog(page).locator(".b.ag", {
      hasText: "Yes, I am here.",
    });
    await expect(reply.locator("small")).toHaveText(agent.name);
    await expect(chatLog(page)).not.toContainText(email);
    const logBox = await chatLog(page).boundingBox();
    const meBox = await mine.boundingBox();
    const agBox = await reply.boundingBox();
    if (!logBox || !meBox || !agBox) throw new Error("no boxes");
    expect(meBox.x).toBeGreaterThan(agBox.x);

    // The second person: the owner's message is not theirs: no You bubble, and it keeps today's rendering.
    const theirs = chatLog(second.page).locator("article", {
      hasText: "hello",
    });
    await expect(theirs.locator("strong")).toHaveText("E2E chat-owner");
    await expect(chatLog(second.page).locator(".b.me")).toHaveCount(0);
  } finally {
    await agent.close();
    await second?.page.context().close();
    await page.context().close();
  }
});
