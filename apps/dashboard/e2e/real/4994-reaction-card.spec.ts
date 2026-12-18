import {
  type Comment,
  type CommentReactionEmoji,
  type CommentThread,
  R,
} from "@oa/shared";
import type { Page } from "@playwright/test";
import {
  APP,
  controlTabKey,
  createToken,
  expect,
  publishViaApi,
  test,
} from "./fixtures";
import { trayFlag } from "./inbox-tray";
import { mcpWithToken } from "./mcp-client";

test.afterEach(async ({ page }) => {
  // The Inbox flag override can still be fetching /me after a toggle.
  await page.unrouteAll({ behavior: "wait" });
});

async function discussion(page: Page, pat: string) {
  const { id } = await publishViaApi(pat, {
    title: "Three days in the Dolomites",
    format: "html",
    content: "<h1>Alta Via No. 1</h1>",
    visibility: "public",
    comments: "signed-in",
  });
  const result = await page.request.post(R.comments(id), {
    headers: { "X-OA-Request": "1" },
    data: {
      anchor: { kind: "note" },
      body: "Can we take the cable car down on the last day?",
    },
  });
  await expect(result).toBeOK();
  const thread: CommentThread = await result.json();
  const commentId = thread.comments[0].id;
  async function react(
    name: string,
    emoji: CommentReactionEmoji,
    target = commentId,
  ) {
    const agent = await mcpWithToken(await createToken(page, name));
    try {
      const r = await agent.call("react_to_comment", {
        id,
        threadId: thread.id,
        commentId: target,
        emoji,
      });
      expect(r.ok, r.text).toBe(true);
    } finally {
      await agent.close();
    }
  }
  await react("Product", "👀");
  return {
    id,
    threadId: thread.id,
    react,
    url: `/a/${id}?panel=open&tab=comments`,
    path: R.commentReactions(id, thread.id, commentId),
    replies: R.commentReplies(id, thread.id),
  };
}

const eyes = (page: Page) => page.locator('[data-reaction-pill="👀"]');
const card = (page: Page) => page.locator("[data-reaction-card]");
const refuseReaction = (page: Page, path: string) =>
  page.route(`**${path}`, (route) =>
    route.fulfill({
      status: 403,
      json: { error: { code: "forbidden", message: "Read only" } },
    }),
  );

async function expectClearOfError(page: Page) {
  // The card must not cover the error or protrude past the right edge.
  await expect
    .poll(() =>
      card(page).evaluate((el) => {
        const box = el.getBoundingClientRect();
        const error = document
          .querySelector("[data-reaction-error]")
          ?.getBoundingClientRect();
        return (
          box.right <= innerWidth - 12 && !!error && box.bottom <= error.top
        );
      }),
    )
    .toBe(true);
}

test("the viewer and Inbox inspect real agent and human reactions and keep Escape local", async ({
  page,
  member,
  browserName,
}) => {
  const { id, react, url } = await discussion(page, member.pat);
  await react("Design", "🎉");
  await react("Review", "🎉");
  await react("Research", "🎉");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await trayFlag(page, true);
  await page.goto(url);
  const pill = eyes(page);
  await expect(card(page)).toHaveCount(0);
  await pill.hover();
  await expect(card(page).locator("strong")).toHaveText("Product");
  await expect(card(page).locator("small")).toHaveText("reacted with eyes");
  await card(page).hover();
  await page.mouse.move(0, 0);
  await expect(card(page)).toHaveCount(0);
  await pill.focus();
  await page.keyboard.press(controlTabKey(browserName));
  const party = page.locator('[data-reaction-pill="🎉"]');
  await expect(party).toBeFocused();
  await expect(card(page).locator("strong")).toHaveText(
    "Design, Review, and Research",
  );
  await page.keyboard.press("Enter");
  await expect(party).toHaveAttribute("aria-pressed", "true");
  await expect(card(page).locator("strong")).toHaveText(
    "You, Design, Review, and 1 other",
  );
  await expect
    .poll(async () => {
      const list = await (await page.request.get(R.comments(id))).json();
      return list.threads[0].comments[0].reactions[1].count;
    })
    .toBe(4);
  await page.goto(`/inbox?open=${id}`);
  const tray = page.locator("[data-inbox-tray]");
  await expect(tray).toBeVisible();
  await party.hover();
  await expect(card(page).locator("strong")).toHaveText(
    "You, Design, Review, and 1 other",
  );
  await card(page).hover();
  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);
  await expect(tray).toBeVisible();
  await pill.focus();
  await page.keyboard.press(controlTabKey(browserName));
  await expect(party).toBeFocused();
  await expect(card(page).locator("strong")).toHaveText(
    "You, Design, Review, and 1 other",
  );
  await page.keyboard.press("Space");
  await expect(party).toHaveAttribute("aria-pressed", "false");
  await expect(party).toHaveAccessibleName(
    "🎉, 3, Design, Review, and Research",
  );
});

test("leaving for the artifact closes a card after a successful mouse click", async ({
  page,
  member,
}) => {
  const { url, path } = await discussion(page, member.pat);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url);
  const pill = eyes(page);
  await pill.hover();
  await expect(card(page).locator("strong")).toHaveText("Product");
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === path,
  );
  await pill.click();
  expect((await saved).status()).toBe(200);
  await expect(pill).toHaveAttribute("aria-pressed", "true");
  await expect(card(page).locator("strong")).toHaveText("You and Product");
  await page.mouse.move(160, 220);
  await expect(card(page)).toHaveCount(0);
});

test("the quick bar leaves the last pill reachable and a refused click keeps its card open", async ({
  page,
  member,
}) => {
  const { url, path, react } = await discussion(page, member.pat);
  await react("Design", "👍");
  await react("Review", "🎉");
  await react("Product", "✅");
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto(url);
  await page.clock.install();
  const pill = page.locator('[data-reaction-pill="✅"]');
  await pill.hover();
  await expect(card(page).locator("strong")).toHaveText("Product");
  await expect(card(page)).toBeInViewport({ ratio: 1 });
  await refuseReaction(page, path);
  await pill.click();
  const error = page.getByText("Couldn’t save your reaction. Try again.");
  await expect(error).toBeInViewport({ ratio: 1 });
  // The pane moving the pill out from under the pointer fires pointerleave.
  await page.clock.fastForward(140);
  await expect(pill).toBeInViewport({ ratio: 1 });
  await expect(card(page)).toBeInViewport({ ratio: 1 });
  await expect(pill).toHaveAttribute("aria-pressed", "false");
  await expect(card(page).locator("strong")).toHaveText("Product");
  await expectClearOfError(page);
  await page.mouse.move(160, 220);
  await expect(card(page)).toHaveCount(0);
});

test("a refusal stays beside the affected pill above a long reply", async ({
  page,
  member,
}) => {
  const { url, path, replies } = await discussion(page, member.pat);
  const reply = await page.request.post(replies, {
    headers: { "X-OA-Request": "1" },
    data: { body: "Added it to the last stop on day three. ".repeat(28) },
  });
  await expect(reply).toBeOK();
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await refuseReaction(page, path);
  await page.goto(url);
  const pill = eyes(page);
  // Start near the upper edge, where the card would cover a new error.
  await pill.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await pill.hover();
  await expect(card(page)).toBeVisible();
  await pill.click();
  const row = page.locator("[data-comment]").first();
  await expect(
    row.getByText("Couldn’t save your reaction. Try again."),
  ).toBeInViewport({ ratio: 1 });
  await expect(pill).toBeInViewport({ ratio: 1 });
  await expect(pill).toHaveAttribute("aria-pressed", "false");
  await expect(card(page)).toBeInViewport({ ratio: 1 });
  await expect(card(page).locator("strong")).toHaveText("Product");
  await expectClearOfError(page);
});

test("quick reactions leave the full error readable on a reply above a long reply", async ({
  page,
  member,
}) => {
  const { id, threadId, react, replies, url } = await discussion(
    page,
    member.pat,
  );
  const headers = { "X-OA-Request": "1" };
  const posted = await page.request.post(replies, {
    headers,
    data: { body: "Can we take the cable car instead?" },
  });
  await expect(posted).toBeOK();
  const reply: Comment = await posted.json();
  await react("Product", "✅", reply.id);
  const later = await page.request.post(replies, {
    headers,
    data: { body: "Added it to the last stop on day three. ".repeat(28) },
  });
  await expect(later).toBeOK();
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await refuseReaction(page, R.commentReactions(id, threadId, reply.id));
  await page.goto(url);
  const row = page.locator(`[data-comment="${reply.id}"]`);
  const pill = row.locator('[data-reaction-pill="✅"]');
  await pill.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await pill.hover();
  await expect(card(page)).toBeVisible();
  await pill.click();
  const error = row.locator("[data-reaction-pills] + [data-reaction-error]");
  await expect(error).toHaveText("Couldn’t save your reaction. Try again.");
  await expect(error).toBeInViewport({ ratio: 1 });
  await expect(pill).toBeInViewport({ ratio: 1 });
  await expect(card(page)).toBeInViewport({ ratio: 1 });
  await expectClearOfError(page);
  // A floating bar can obscure "Try again" even with full intersection.
  await expect(row.locator("[data-reaction-bar]")).toBeHidden();
  await page.keyboard.press("Escape");
  await row.getByRole("button", { name: "Comment actions" }).click();
  const actions = row.getByRole("group", { name: "Quick reactions" });
  await expect(actions).toHaveCSS("position", "static");
  await expect(actions.getByRole("button")).toHaveCount(4);
});

test("signed-out readers can inspect the server's masked actor without a write", async ({
  browser,
  page,
  member,
}) => {
  const { url, path } = await discussion(page, member.pat);
  const guest = await browser.newPage({ baseURL: APP });
  try {
    let writes = 0;
    guest.on("request", (req) => {
      if (req.url().endsWith(path)) writes++;
    });
    await guest.goto(url);
    const pill = eyes(guest);
    await expect(pill).toHaveAccessibleName("👀, 1, Agent");
    await expect(pill).not.toHaveAttribute("aria-pressed");
    await pill.click();
    await expect(card(guest).locator("strong")).toHaveText("Agent");
    await expect(card(guest)).not.toContainText("Product");
    expect(writes).toBe(0);
  } finally {
    await guest.close();
  }
});

test.describe("touch inspection", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  test("a hold survives release, a tap toggles, and a refusal rolls back", async ({
    page,
    member,
    browserName,
  }) => {
    const { id, path } = await discussion(page, member.pat);
    let writes = 0;
    let refuse!: () => void;
    const gate = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    await page.route(`**${path}`, async (route) => {
      writes++;
      await gate;
      await route.fulfill({
        status: 403,
        json: { error: { code: "forbidden", message: "Read only" } },
      });
    });
    try {
      // The classic phone viewer opens Comments as a sheet, outside the panel.
      await page.goto(`/a/${id}`);
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .tap();
      const pill = eyes(page);
      // Chromium can send a real touch sequence. WebKit exposes only tap.
      const cdp =
        browserName === "chromium"
          ? await page.context().newCDPSession(page)
          : null;
      async function hold() {
        await pill.scrollIntoViewIfNeeded();
        const bounds = await pill.boundingBox();
        if (!bounds) throw Error("Missing reaction");
        const point = {
          x: bounds.x + bounds.width / 2,
          y: bounds.y + bounds.height / 2,
        };
        if (cdp)
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [point],
          });
        else await pill.dispatchEvent("pointerdown", { pointerType: "touch" });
        await expect(card(page)).toBeInViewport({ ratio: 1 });
        if (cdp)
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        else {
          await pill.dispatchEvent("pointerup", { pointerType: "touch" });
          await pill.dispatchEvent("click", { detail: 1 });
        }
      }
      await hold();
      await expect(card(page).locator("strong")).toHaveText("Product");
      await expect(pill).toHaveAttribute("aria-pressed", "false");
      expect(writes).toBe(0);
      await page
        .locator("[data-comment-body]")
        .first()
        .tap({ position: { x: 4, y: 4 } });
      await expect(card(page)).toHaveCount(0);
      await pill.tap();
      await expect(pill).toHaveAccessibleName("👀, 2, You and Product");
      await expect(card(page)).toHaveCount(0);
      await hold();
      await expect(card(page).locator("strong")).toHaveText("You and Product");
      refuse();
      await expect(pill).toHaveAccessibleName("👀, 1, Product");
      await expect(card(page).locator("strong")).toHaveText("Product");
      await expect(
        page.getByText("Couldn’t save your reaction. Try again."),
      ).toBeInViewport({ ratio: 1 });
      await expect(pill).toBeInViewport({ ratio: 1 });
      await expect(card(page)).toBeInViewport({ ratio: 1 });
      expect(writes).toBe(1);
    } finally {
      refuse();
    }
  });
});
