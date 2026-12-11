// #3821: the agent publishes a new version and then replies with post_chat
// while the person has Chat open. Chat must stay selected (in the owner's
// browser and a second person's) and the reply must show live, no reload.
// First the happy path (type, agent answers), then the failure.

import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  publishVersion,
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

test("a new version keeps Chat open and the agent's reply shows live", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(150_000);
  const { page } = await openMember(browser, "chat3821-owner");
  const agent = await startChatAgent(page);
  let second: Awaited<ReturnType<typeof openMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat keep ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    second = await openMember(browser, "chat3821-commenter");
    await sharePage(page, id, second.email, "commenter");
    await openChatTab(second.page, id);

    // Happy path: the agent answers and the reply shows.
    const first = await agent.nextChatNotice();
    await agent.answer(first, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: unsent words, then the agent publishes, then replies.
    await sendChat(page, "make it shorter");
    const notice = await agent.nextChatNotice();
    const box = page.getByRole("textbox", { name: "Message" });
    await box.fill("and a second thing");
    await publishVersion(agent, id, "# shorter");
    await expect(
      page.getByRole("button", { name: /v2/ }).first(),
    ).toBeVisible();
    await agent.answer(notice, "Done, it is shorter.");

    for (const p of [page, second.page]) {
      await expect(
        chatLog(p).getByText("Done, it is shorter.", { exact: true }),
      ).toBeVisible();
      await expect(
        p.getByRole("tab", { name: /^Chat( with .+)?$/ }),
      ).toHaveAttribute("aria-selected", "true");
    }
    await expect(box).toHaveValue("and a second thing");
  } finally {
    await agent.close();
    await second?.page.context().close();
    await page.context().close();
  }
});
