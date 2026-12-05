// #3825: a member whose share is viewer reads the chat but is not offered a box
// that fails. Happy path first (owner types, the agent answers), then the
// viewer-share member: the log, a read-only line, no textbox, and the server's
// 404 for a write they should never be able to send.

import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  sendChat,
  sharePage,
  startChatAgent,
} from "./chat-harness";
import { APP, expect, test } from "./fixtures";

test.afterEach(async () => {
  await spendDeviceCodes();
});

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("owner chats with the agent; a viewer-share member reads it and is not offered a box", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await openMember(browser, "chat3825-owner");
  const agent = await startChatAgent(page);
  let viewer: Awaited<ReturnType<typeof openMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat who writes ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    const notice = await agent.nextChatNotice();
    await agent.answer(notice, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    viewer = await openMember(browser, "chat3825-viewer");
    await sharePage(page, id, viewer.email, "viewer");
    await openChatTab(viewer.page, id);
    await expect(
      chatLog(viewer.page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
    await expect(
      viewer.page.getByText(
        "You can read this chat. Your access to this page doesn't let you write in it.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      viewer.page.getByRole("textbox", { name: "Message" }),
    ).toHaveCount(0);
    // The route policy still refuses the write, as it must.
    const post = await viewer.page.request.post(
      `${APP}/api/v1/artifacts/${id}/chat`,
      {
        headers: { "X-OA-Request": "1" },
        data: { text: "let me in" },
      },
    );
    expect(post.status()).toBe(404);
  } finally {
    await agent.close();
    await viewer?.page.context().close();
    await page.context().close();
  }
});
