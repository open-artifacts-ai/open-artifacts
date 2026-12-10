// #3826: a guest reads the chat and is told why there is no box; a signed-out
// visitor on a public page is asked to sign in. Happy path first.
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

test("owner chats with the agent; a guest reads it with the guest line and no box", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await openMember(browser, "chat3826-owner");
  const agent = await startChatAgent(page);
  let guest: Awaited<ReturnType<typeof openMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat guest line ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    const notice = await agent.nextChatNotice();
    await agent.answer(notice, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // #4201: a guest with a viewer share on a private page cannot read chat;
    // upgrading to commenter lets them read chat with the guest line and no box.
    guest = await openMember(browser, "chat3826-guest", "guest");
    await sharePage(page, id, guest.email, "viewer");
    await guest.page.goto(`/a/${id}`);
    await expect(guest.page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(
      guest.page.getByRole("button", { name: /^(Comments|Chat)/ }),
    ).toHaveCount(0);
    const viewerGet = await guest.page.request.get(
      `${APP}/api/v1/artifacts/${id}/chat`,
    );
    expect(viewerGet.status()).toBe(404);

    await sharePage(page, id, guest.email, "commenter");
    await openChatTab(guest.page, id);
    await expect(
      chatLog(guest.page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
    await expect(
      guest.page.getByText("Guests can read this chat but can't write in it.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      guest.page.getByRole("textbox", { name: "Message" }),
    ).toHaveCount(0);
    const post = await guest.page.request.post(
      `${APP}/api/v1/artifacts/${id}/chat`,
      { headers: { "X-OA-Request": "1" }, data: { text: "let me in" } },
    );
    expect(post.ok()).toBe(false);
  } finally {
    await agent.close();
    await guest?.page.context().close();
    await page.context().close();
  }
});
