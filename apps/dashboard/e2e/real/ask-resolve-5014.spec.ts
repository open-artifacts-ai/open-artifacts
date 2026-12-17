import { type CommentList, R } from "@oa/shared";
import { freshSignInUrl } from "./bus-confirm";
import { expect, publishViaApi, test } from "./fixtures";
import { filtered, trayFlag } from "./inbox-tray";
import { mcpWithToken } from "./mcp-client";

test.afterEach(async ({ page }) => {
  // Both writes refresh /me, including after the thread disappears.
  await page.unrouteAll({ behavior: "wait" });
});

const cases = ["Comments", "inline", "Inbox"].flatMap((surface) =>
  [true, false].map((undo) => ({ surface, undo })),
);
for (const { surface, undo } of cases) {
  test(`#5014 #5015 ${surface} saves the pick before resolving its thread (Undo ${undo ? "on" : "off"})`, async ({
    page,
    member,
  }) => {
    const me = await (await page.request.get(R.me)).json();
    expect(me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
    const { id } = await publishViaApi(member.pat, {
      format: "html",
      title: "Launch brief",
      content: '<h1>Launch brief</h1><div data-oa-ask="launch"></div>',
      comments: true,
    });
    const agent = await mcpWithToken(member.pat, "Planner");
    const ask = await agent
      .call("add_comment", {
        id,
        body: "Please confirm the launch date.",
        ask: {
          question: "When should we publish?",
          options: [
            { id: "thu", label: "Thursday" },
            { id: "fri", label: "Friday" },
          ],
          to: [{ key: "me" }],
          ...(surface === "inline" && { slot: "launch" }),
        },
      })
      .finally(() => agent.close());
    expect(ask.ok, ask.text).toBe(true);
    const { threadId, commentId } = ask.data as {
      threadId: string;
      commentId: string;
    };

    await trayFlag(page, true, undo);
    const start = Date.now();
    if (undo) await page.clock.install({ time: new Date(start) });
    await page.goto(
      freshSignInUrl(
        member.email,
        surface === "Inbox" ? filtered : `/a/${id}?thread=${threadId}`,
      ),
    );
    if (surface === "Inbox") {
      await page
        .locator(`[data-inbox-search-row="ask:${commentId}"] .oa-ib-row-link`)
        .click();
      await expect(page.locator("[data-inbox-tray]")).toBeVisible();
    }
    const thread = page.locator(`[data-thread="${threadId}"]`);
    const resolve = thread.getByRole("button", {
      name: "Resolve",
      exact: true,
    });
    const choice =
      surface === "inline"
        ? page.locator('[data-ask-slot-option="fri"]')
        : thread.locator('[data-option="fri"]');
    await expect(resolve).toBeVisible();
    await expect(choice).toBeVisible();
    if (undo) await page.clock.pauseAt(new Date(start + 60_000));

    // Hold the real POST. Resolve must flush a draft with the grace clock
    // stopped, or wait for a request already in flight with Undo off.
    // A PATCH sent before the answer commits would close the Ask (409).
    const answerPath = R.commentAnswer(id, threadId, commentId);
    const threadPath = R.commentThread(id, threadId);
    const writes: string[] = [];
    page.on("request", (r) => {
      if ([answerPath, threadPath].includes(new URL(r.url()).pathname))
        writes.push(r.method());
    });
    page.on("response", (r) => {
      const path = new URL(r.url()).pathname;
      if (path === answerPath) writes.push(`answer ${r.status()}`);
      if (path === threadPath) writes.push(`resolve ${r.status()}`);
    });
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    await page.route(`**${answerPath}`, async (route) => {
      await held;
      await route.continue();
    });
    try {
      await choice.click();
      const cancel = page.getByRole("button", { name: "Undo send" });
      if (undo) {
        await expect(cancel).toBeVisible();
        expect(writes).toEqual([]);
      } else {
        await expect.poll(() => writes).toEqual(["POST"]);
        await expect(cancel).toHaveCount(0);
      }
      await resolve.click();
      await expect.poll(() => writes.length).toBeGreaterThan(0);
      expect(writes).toEqual(["POST"]);
      if (undo) await page.clock.resume();
      await expect(resolve).toBeDisabled();
      expect(writes).toEqual(["POST"]);
    } finally {
      release();
    }
    await expect
      .poll(() => writes)
      .toEqual(["POST", "answer 200", "PATCH", "resolve 200"]);
    await expect(thread).toBeHidden();
    const response = await page.request.get(`${R.comments(id)}?status=all`);
    expect(response.ok()).toBe(true);
    const data = (await response.json()) as CommentList;
    const saved = data.threads.find((t) => t.id === threadId);
    expect(saved?.status).toBe("resolved");
    expect(
      saved?.comments.find((c) => c.id === commentId)?.ask?.answer,
    ).toMatchObject({
      optionId: "fri",
      typed: true,
    });
    if (surface === "Inbox")
      await expect(page.locator("[data-inbox-tray]")).toBeVisible();
  });
}
