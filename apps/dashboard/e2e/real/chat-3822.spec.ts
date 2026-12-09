// #3822: the happy path, then an agent that gets the notice and never reads chat.
// Helpers come from chat-harness.ts (PR 3854). The notice text itself is covered
// by the server test (the harness's nextChatNotice does not return the body).
import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  sendChat,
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

test("chat answered by the agent, then one the agent never reads", {
  tag: "@smoke",
}, async ({ browser }) => {
  // The server stamps messages with the real clock and has no test knob for it,
  // so the 60 s wait is real time, polled by the panel (no sleeps).
  test.setTimeout(240_000);
  const { page } = await openMember(browser, "chat3822");
  const agent = await startChatAgent(page);
  try {
    const id = await agent.publish({ title: `Chat ${Date.now()}` });
    await openChatTab(page, id);
    const line = page.getByText(
      `${agent.name} has not read your message. Its session may be older than page chat. Restart it, or pick another agent.`,
    );

    // Happy path: the agent reads, answers, and the reply shows with no notice.
    await sendChat(page, "Are you there?");
    const first = await agent.nextChatNotice();
    expect(first.artifactId).toBe(id);
    await agent.answer(first, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: the notice arrives, the agent never calls list_chat.
    await sendChat(page, "Anyone reading this?");
    const second = await agent.nextChatNotice();
    await expect(line).toHaveCount(0);
    await expect(line).toBeVisible({ timeout: 120_000 });
    await expect(
      page.locator(".stop").getByRole("button", { name: "Pick an agent" }),
    ).toBeVisible();

    // Reading it clears the line.
    const late = await agent.mcp.call("list_chat", {
      id,
      messageId: second.messageId,
    });
    expect(late.ok, late.text).toBe(true);
    await expect(line).toHaveCount(0);
  } finally {
    await agent.close();
    await page.context().close();
  }
});
