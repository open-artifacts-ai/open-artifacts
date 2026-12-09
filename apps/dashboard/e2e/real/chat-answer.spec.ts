// #3810 happy path for page chat: the owner types in Chat, the linked agent
// answers through post_chat, and the reply shows live (no reload) for the
// owner and for a second browser. Leo's rule: try making a comment before it
// ships. Later chat PRs add their own chat-<issue>.spec.ts on top of this.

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

test("owner types in Chat, the linked agent answers, the reply shows live", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await openMember(browser, "chat-owner");
  const agent = await startChatAgent(page);
  let second: Awaited<ReturnType<typeof openMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat answer ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");

    // A second person (commenter on the private page, #4201), in another browser context, watches without reloading.
    second = await openMember(browser, "chat-commenter");
    await sharePage(page, id, second.email, "commenter");
    await openChatTab(second.page, id);
    await expect(
      chatLog(second.page).getByText("hello", { exact: true }),
    ).toBeVisible();

    const notice = await agent.nextChatNotice();
    expect(notice.artifactId).toBe(id);
    await agent.answer(notice, "Yes, I am here.");

    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
    await expect(
      chatLog(second.page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
  } finally {
    await agent.close();
    await second?.page.context().close();
    await page.context().close();
  }
});
