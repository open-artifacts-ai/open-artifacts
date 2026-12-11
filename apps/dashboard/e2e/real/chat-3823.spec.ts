// #3823: the page's agent goes away. The owner's Chat says the agent is
// stopped and offers Pick an agent; anyone else sees only "<agent> is stopped."
// Runs the happy path first (the agent answers), then the failure.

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

// The consent page's Secure cookie makes WebKit pointless for this flow.
test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("the agent answers, then goes away: owner sees Pick an agent, a member sees it is stopped", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(150_000);
  const { page } = await openMember(browser, "chat-stop-owner");
  const agent = await startChatAgent(page);
  let second: Awaited<ReturnType<typeof openMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat stopped ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    const notice = await agent.nextChatNotice();
    await agent.answer(notice, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".oa-chat .stop")).toHaveCount(0);

    second = await openMember(browser, "chat-stop-commenter");
    await sharePage(page, id, second.email, "commenter");
    await openChatTab(second.page, id);
    await expect(second.page.locator(".oa-chat .stop")).toHaveCount(0);

    // The failure: the agent's session ends.
    agent.goDown();
    const stopped = page.locator(".oa-chat .stop");
    await expect(stopped).toContainText(
      `${agent.name} is stopped. Your message is kept here. Pick a running agent to answer it.`,
      { timeout: 20_000 },
    );
    await expect(
      stopped.getByRole("button", { name: "Pick an agent" }),
    ).toBeVisible();
    await expect(page.getByText("No agent is answering.")).toHaveCount(0);
    // Still there after a reload: the server keeps the name, not the page.
    await openChatTab(page, id);
    await expect(page.locator(".oa-chat .stop")).toContainText(
      `${agent.name} is stopped.`,
    );

    await expect(second.page.locator(".oa-chat .stop")).toHaveText(
      `${agent.name} is stopped.`,
      { timeout: 20_000 },
    );
    await expect(
      second.page.getByRole("button", { name: "Pick an agent" }),
    ).toHaveCount(0);
  } finally {
    await agent.close();
    await second?.page.context().close();
    await page.context().close();
  }
});
