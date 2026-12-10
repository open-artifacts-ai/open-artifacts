// #3825 + #4201: a member whose only share on a private page is viewer cannot
// read or write chat (#4201: no Comments/Chat button, 404 on GET and POST); a
// read-only member (restricted commenter) reads the chat with the read-only
// line, no textbox, and the server's 404 for a write they should never send.

import { R } from "@oa/shared";
import type { Browser, Page } from "@playwright/test";
import { freshSignInUrl, spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  sendChat,
  sharePage,
  startChatAgent,
} from "./chat-harness";
import { APP, expect, freshEmail, test } from "./fixtures";

async function openRestrictedMember(
  browser: Browser,
  tag: string,
): Promise<{ page: Page; email: string }> {
  const m = await openMember(browser, tag);
  const meRes = await m.page.request.get(`${APP}${R.me}`);
  expect(meRes.ok(), await meRes.text()).toBe(true);
  const { user } = (await meRes.json()) as { user: { id: string } };
  const adminCtx = await browser.newContext({ baseURL: APP });
  try {
    const adminPage = await adminCtx.newPage();
    const loginRes = await adminPage.request.get(
      freshSignInUrl(freshEmail(`${tag}-admin`), "/", "admin"),
      { maxRedirects: 0 },
    );
    expect(loginRes.status(), await loginRes.text()).toBe(302);
    const restrictRes = await adminPage.request.put(
      `${APP}/api/v1/members/${user.id}/restricted`,
      { headers: { "X-OA-Request": "1" } },
    );
    expect(restrictRes.ok(), await restrictRes.text()).toBe(true);
  } finally {
    await adminCtx.close();
  }
  return m;
}

test.afterEach(async () => {
  await spendDeviceCodes();
});

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("owner chats with the agent; viewer-share member is denied (#4201) and read-only member reads with no box", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await openMember(browser, "chat3825-owner");
  const agent = await startChatAgent(page);
  let viewer: Awaited<ReturnType<typeof openMember>> | undefined;
  let readOnly: Awaited<ReturnType<typeof openRestrictedMember>> | undefined;
  try {
    const id = await agent.publish({ title: `Chat who writes ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    const notice = await agent.nextChatNotice();
    await agent.answer(notice, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // #4201: a pure viewer share on a private page cannot read or write chat.
    viewer = await openMember(browser, "chat3825-viewer");
    await sharePage(page, id, viewer.email, "viewer");
    await viewer.page.goto(`/a/${id}`);
    await expect(viewer.page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(
      viewer.page.getByRole("button", { name: /^(Comments|Chat)/ }),
    ).toHaveCount(0);
    await expect(
      viewer.page.getByRole("textbox", { name: "Message" }),
    ).toHaveCount(0);
    const viewerGet = await viewer.page.request.get(
      `${APP}/api/v1/artifacts/${id}/chat`,
    );
    expect(viewerGet.status()).toBe(404);
    const viewerPost = await viewer.page.request.post(
      `${APP}/api/v1/artifacts/${id}/chat`,
      {
        headers: { "X-OA-Request": "1" },
        data: { text: "let me in" },
      },
    );
    expect(viewerPost.status()).toBe(404);

    // #3825: a read-only member who can read chat (restricted + commenter share)
    // sees the log and read-only copy, no textbox, and 404 on POST.
    readOnly = await openRestrictedMember(browser, "chat3825-readonly");
    await sharePage(page, id, readOnly.email, "commenter");
    await openChatTab(readOnly.page, id);
    await expect(
      chatLog(readOnly.page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
    await expect(
      readOnly.page.getByText(
        "You can read this chat. Your access to this page doesn't let you write in it.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      readOnly.page.getByRole("textbox", { name: "Message" }),
    ).toHaveCount(0);
    // The route policy still refuses the write, as it must.
    const post = await readOnly.page.request.post(
      `${APP}/api/v1/artifacts/${id}/chat`,
      {
        headers: { "X-OA-Request": "1" },
        data: { text: "let me in" },
      },
    );
    expect(post.status()).toBe(404);
  } finally {
    await agent.close();
    await readOnly?.page.context().close();
    await viewer?.page.context().close();
    await page.context().close();
  }
});
