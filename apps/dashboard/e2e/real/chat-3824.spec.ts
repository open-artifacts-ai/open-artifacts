// #3824: messages sent before the owner picks an agent reach it on the pick.
// First the shared happy path (owner types, the linked agent answers), then
// the failure: two messages with no agent, then the pick, then the agent gets
// ONE notice for both, answers each, and the replies show.

import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  pickChatAgent,
  sendChat,
  startChatAgent,
} from "./chat-harness";
import { createToken, expect, test } from "./fixtures";
import { MCP_URL, mcpWithToken } from "./mcp-client";

test.afterEach(async () => {
  await spendDeviceCodes();
});

// The consent page's Secure cookie makes WebKit pointless for this flow.
test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("owner types in Chat and the linked agent answers; messages sent before a pick reach the picked agent", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(180_000);
  const { page } = await openMember(browser, "chat-3824");
  const agent = await startChatAgent(page);
  try {
    // Happy path: the agent publishes, so it answers with nothing picked.
    const happy = await agent.publish({ title: `Chat happy ${Date.now()}` });
    await openChatTab(page, happy);
    await sendChat(page, "hello");
    const first = await agent.nextChatNotice();
    expect(first.artifactId).toBe(happy);
    await agent.answer(first, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: a page published by a client with no linked agent has no
    // chat agent, so nothing answers (and nothing is delivered).
    const plain = await mcpWithToken(await createToken(page), "plain", MCP_URL);
    const published = await plain.call("publish_artifact", {
      title: `Chat pick ${Date.now()}`,
      format: "markdown",
      content: "# no agent",
      comments: true,
    });
    expect(published.ok, published.text).toBe(true);
    const id = String(published.data?.id);
    await plain.close();
    await openChatTab(page, id);
    await sendChat(page, "one before the pick");
    await sendChat(page, "two before the pick");

    // Picking the agent delivers one notice for both messages.
    await pickChatAgent(page, id, agent.name);
    // The harness' nextChatNotice expects a messageId, which this notice does
    // not carry (it names list_chat for the whole page), so read the frames.
    const chatFrames = () =>
      agent.frames.filter(
        (f) =>
          f.type === "deliver" &&
          (f.meta as { kind?: string } | undefined)?.kind === "chat",
      );
    await expect.poll(() => chatFrames().length).toBe(1);
    const notice = chatFrames()[0] as { body: string; meta: unknown };
    expect(notice.meta).toMatchObject({ artifact_id: id });
    expect(notice.body).toContain("has 2 unanswered chat messages");
    const listed = await agent.mcp.call("list_chat", { id });
    expect(listed.ok, listed.text).toBe(true);
    const messages = (
      listed.data as { messages: { id: string; text: string }[] }
    ).messages;
    expect(messages.map((m) => m.text)).toEqual([
      "one before the pick",
      "two before the pick",
    ]);
    for (const [i, m] of messages.entries()) {
      const r = await agent.mcp.call("post_chat", {
        id,
        inReplyTo: m.id,
        text: `Answer ${i + 1}`,
        done: true,
      });
      expect(r.ok, r.text).toBe(true);
    }
    await expect(
      chatLog(page).getByText("Answer 1", { exact: true }),
    ).toBeVisible();
    await expect(
      chatLog(page).getByText("Answer 2", { exact: true }),
    ).toBeVisible();
  } finally {
    await agent.close();
    await page.context().close();
  }
});
