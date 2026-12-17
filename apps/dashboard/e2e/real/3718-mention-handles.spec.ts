import { type CommentThread, R } from "@oa/shared";
import { freshSignInUrl } from "./bus-confirm";
import {
  APP,
  createToken,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";
import { mcpWithToken } from "./mcp-client";

test("the picker, notification menu and post keep the same person through a handle change", async ({
  browser,
  page,
}) => {
  // Only an interactive browser session can post person mentions.
  const signedIn = await page.request.get(
    freshSignInUrl(freshEmail("author"), "/"),
    { maxRedirects: 0 },
  );
  expect(signedIn.status()).toBe(302);
  const author = await page.request.patch(R.me, {
    headers: { "X-OA-Request": "1" },
    data: { displayName: "Jo Rivera" },
  });
  expect(author.ok(), await author.text()).toBe(true);
  const reader = await browser.newPage({
    baseURL: APP,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    colorScheme: "dark",
  });
  const email = freshEmail("reader");
  const name = "Pia Ortiz";
  const setHandle = async (handle: string) => {
    const profile = await reader.request.patch(R.me, {
      headers: { "X-OA-Request": "1" },
      data: { displayName: name, handle },
    });
    expect(profile.ok(), await profile.text()).toBe(true);
    return (await profile.json()).user.id as string;
  };
  try {
    await loginAs(reader, email, "member");
    const suffix = uniq();
    const handle = `pia.${suffix}`;
    const person = await setHandle(handle);
    const token = await createToken(page);
    const { id } = await publishViaApi(token, {
      title: "Release notes",
      format: "markdown",
      content: "# Release notes\n\nReview the new comment flow.",
      visibility: "public",
      comments: "signed-in",
    });
    const url = `/a/${id}?panel=open&tab=comments`;
    await page.goto(url);
    const box = page.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    await box.fill(`Please review @${handle}`);
    const match = page.getByRole("option", {
      name: `@${handle} ${name}`,
      exact: true,
    });
    await expect(match.locator("b")).toHaveText(`@${handle}`);
    await match.click();
    await expect(box).toHaveValue(`Please review @${handle} `);
    const composer = page.locator("[data-oa-composer]").filter({ has: box });
    const notify = composer.locator("[data-notify-trigger]");
    await expect(notify).toHaveCount(1);
    await notify.click();
    const item = page
      .getByRole("menuitemcheckbox")
      .filter({ hasText: `@${handle}` });
    await expect(item).toBeChecked();
    await expect(item).not.toContainText(name);
    await item.click();
    await expect(notify).toHaveAccessibleName("No one is notified");
    await item.click();
    await expect(item).toBeChecked();
    await page.keyboard.press("Escape");
    const post = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === R.comments(id) &&
        r.request().method() === "POST",
    );
    await composer
      .getByRole("button", { name: "Comment", exact: true })
      .click();
    const response = await post;
    expect(response.status()).toBe(201);
    const thread: CommentThread = await response.json();
    expect(thread.comments[0]?.body).toBe(`Please review @${handle}`);
    expect(response.request().postDataJSON()).toMatchObject({
      body: `Please review @${handle}`,
      people: [person],
    });
    const chip = page.locator("[data-mention-chip]");
    await expect(chip).toHaveText(`@${handle}`);
    // A maximum-length handle reaches the quick reactions regardless of the
    // width of the random suffix in either browser's font.
    const next = `${"w".repeat(17)}-${suffix}`;
    await setHandle(next);
    await page.reload();
    await expect(chip).toHaveText(`@${next}`);
    const row = page.locator("[data-comment]").filter({ has: chip });
    for (const hidden of [email, person, name, handle])
      await expect(row).not.toContainText(hidden);
    await chip.hover();
    const card = page.getByRole("dialog", { name, exact: true });
    await expect(card).toContainText(`@${next}`);
    await expect(card).not.toContainText(email);
    await card.hover();
    await expect(card).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card).toBeHidden();
    await row.getByRole("button", { name: "Comment actions" }).click();
    const reactions = row.getByRole("group", { name: "Quick reactions" });
    await expect(reactions).toBeVisible();
    await expect(reactions.getByRole("button")).toHaveCount(4);
    await expect(reactions).toHaveCSS("position", "static");
    await reader.goto(`/a/${id}?thread=${thread.id}`);
    const mine = reader.locator("[data-mention-chip][data-me]");
    await expect(mine).toHaveText(`@${next}`);
    await mine.tap();
    const profile = reader.getByRole("dialog", { name, exact: true });
    await expect(profile).toContainText(`@${next}`);
    await expect(profile).toBeInViewport({ ratio: 1 });
    const reply = reader.getByRole("button", { name: "Reply", exact: true });
    await expect(reply).toBeVisible();
    const cardBox = await profile.boundingBox();
    const replyBox = await reply.boundingBox();
    if (!cardBox || !replyBox) throw Error("Missing profile or Reply");
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(replyBox.y);
    await reader.keyboard.press("Escape");
    await expect(profile).toBeHidden();
    // A commenter still needs access to reactions on someone else's post.
    const theirs = reader.locator("[data-comment]").filter({ has: mine });
    await theirs.getByRole("button", { name: "Comment actions" }).tap();
    await expect(
      theirs.getByRole("button", { name: /^(Edit|Delete)$/ }),
    ).toHaveCount(0);
    await expect(
      theirs.getByRole("button", { name: /^React with / }),
    ).toHaveCount(4);
    await expect(
      theirs.getByRole("group", { name: "Quick reactions" }),
    ).toHaveCSS("position", "static");

    // An Ask has a plain preview. More exposes the same interactive chip
    // without covering the choices below it, even with a long handle.
    const agent = await mcpWithToken(token, "Analyst");
    try {
      const ask = await agent.call("add_comment", {
        id,
        body: `Review with @${next} first.`,
        ask: {
          question: "Which price should we show?",
          options: [
            { id: "annual", label: "Annual price" },
            { id: "monthly", label: "Monthly price" },
          ],
          to: [{ key: "me" }],
        },
      });
      expect(ask.ok, ask.text).toBe(true);
      await page.goto(`/a/${id}?thread=${ask.data?.threadId}`);
      const askCard = page
        .locator("[data-ask]")
        .filter({ hasText: "Which price should we show?" });
      const context = askCard.locator("[data-ask-body]");
      await expect(context).toHaveText(`Review with @${next} first.`);
      await expect(context.locator("[data-mention-chip]")).toHaveCount(0);
      await askCard.getByRole("button", { name: "More", exact: true }).click();
      await context.locator("[data-mention-chip]").focus();
      const detail = context.getByRole("dialog", { name, exact: true });
      await expect(detail).toBeInViewport({ ratio: 1 });
      await askCard.locator('[data-option="annual"]').click({ trial: true });
      await expect(detail).toBeVisible();
    } finally {
      await agent.close();
    }
  } finally {
    await reader.close();
  }
});
