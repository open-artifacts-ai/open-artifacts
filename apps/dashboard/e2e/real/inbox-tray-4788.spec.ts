import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { expect, test } from "./fixtures";
import {
  fallbacks,
  filtered,
  resizeComments,
  review,
  reviewQueue,
  screenshots,
  standaloneReview,
  trayAsks,
  trayFlag,
} from "./inbox-tray";

test.afterEach(async ({ page }) => {
  // A last answer invalidates /me and search even when the tray is gone.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function openFilteredInbox(page: Page, email: string) {
  await page.goto(freshSignInUrl(email, filtered));
  // Search can return before /me. The bell mounts once the same /me response
  // that enables the tray has rendered. Earlier clicks follow full-page links.
  await expect(page.locator("[data-for-you-bell]").first()).toBeAttached();
}

async function openQueue(page: Page, member: { pat: string; email: string }) {
  const asks = await trayAsks(member.pat);
  const me = await (await page.request.get(R.me)).json();
  expect(me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  const resize = async (width: number, colorScheme: "light" | "dark") => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await page.emulateMedia({ colorScheme });
  };
  const shot = screenshots(page, "web", resize);
  await resize(1280, "light");
  await trayFlag(page, true);
  await openFilteredInbox(page, member.email);
  return { asks, resize, shot };
}

test("#4933 Comments resize within the tray and share the full viewer preference", async ({
  page,
  member,
}) => {
  // Multiple cold loads across the tray, full viewer and phone sheet.
  test.slow();
  const { asks, resize, shot } = await openQueue(page, member);
  await resizeComments(page, asks, resize, shot);
});

test("#4788 Inbox review, Undo, queue, Back and full-route fallbacks", async ({
  page,
  member,
}) => {
  test.setTimeout(90_000);
  const { asks, resize, shot } = await openQueue(page, member);
  await reviewQueue(page, asks, shot, () => page.goBack());
  await fallbacks(page, asks.board, resize, shot);
});

test("#4788 standalone link, empty Comments and long title", async ({
  page,
  member,
}) => {
  await trayFlag(page, true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await standaloneReview(
    page,
    member.pat,
    screenshots(page, "web", async (_, colorScheme) =>
      page.emulateMedia({ colorScheme }),
    ),
  );
});

// Constrain only the initial search. The refetch, Asks and writes stay real.
async function limitInitialSearch(page: Page, limit: number) {
  const search = (url: URL) =>
    url.pathname === R.inboxSearch &&
    url.searchParams.get("q") === "type:ask is:open";
  await page.route(search, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({
      response,
      json: {
        ...data,
        groups: undefined,
        items: data.items.slice(0, limit),
        ...(limit ? { pageSize: limit, hasMore: true } : { total: 0 }),
      },
    });
  });
  return () => page.unroute(search);
}

test("#4993 an empty first search fills in around the open thread", async ({
  page,
  member,
}) => {
  const { first, board, last } = await trayAsks(member.pat);
  const { tray, rows, title, button, opened, close } = review(page);
  await trayFlag(page, true);
  await page.clock.install();
  const restore = await limitInitialSearch(page, 0);
  await page.goto(
    freshSignInUrl(
      member.email,
      `${filtered}&open=${board.id}&thread=${board.threadId}`,
    ),
  );
  await expect(page.locator("[data-inbox-empty]")).toBeAttached();
  await expect(title).toHaveText(board.title);
  await expect(tray.locator(".oa-tray-count")).toHaveText("1 of 1");
  await expect(button("Next (J)")).toBeDisabled();

  // Refocus after the search cache goes stale, without remounting the tray.
  await restore();
  await page.clock.fastForward(10_001);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(rows).toHaveCount(3);
  await opened(board, 2);
  await expect(button("Previous (K)")).toBeEnabled();
  await expect(button("Next (J)")).toBeEnabled();
  await close.press("j");
  await opened(last, 3);
  await close.press("k");
  await opened(board, 2);
  await button("Previous (K)").click();
  await opened(first, 1);
});

test("#4993 answering the first Ask keeps it open and appends the refill", async ({
  page,
  member,
}) => {
  const { first, board, last } = await trayAsks(member.pat);
  const { tray, row, link, choice, button, opened } = review(page);
  await trayFlag(page, true);
  // The last Ask is beyond the first page until the answer frees a slot.
  const restore = await limitInitialSearch(page, 2);
  await openFilteredInbox(page, member.email);
  await link(first).click();
  const count = tray.locator(".oa-tray-count");
  await expect(count).toHaveText("1 of 2");
  await expect(row(last)).toHaveCount(0);
  await restore();
  await choice.click();
  await expect(row(first)).toHaveCount(0);
  await expect(button("Undo send")).toBeVisible();
  await expect(count).toHaveText("1 of 2");
  await button("Send now").click();
  await expect(row(last)).toBeAttached();
  await expect(button("Unsend")).toBeVisible();
  await opened(first, 1);
  await page.keyboard.press("j");
  await opened(board, 2);
  await button("Next (J)").click();
  await opened(last, 3);
  await expect(button("Next (J)")).toBeDisabled();
});

test("#4993 Resolve at the end enables Next for newly arrived Asks", async ({
  page,
  member,
}) => {
  // Two batches of real publishes and Ask writes, with the tray open between them.
  test.slow();
  const { asks, shot } = await openQueue(page, member);
  const { tray, row, link, button, opened, title } = review(page);
  const count = tray.locator(".oa-tray-count");
  await link(asks.last).click();
  await opened(asks.last, 3);
  await expect(button("Next (J)")).toBeDisabled();
  const arrivals = await trayAsks(member.pat);
  await button("Resolve").click();
  await expect(row(arrivals.first)).toBeAttached();
  await expect(row(asks.last)).toHaveCount(0);
  await expect(title).toHaveText(asks.last.title);
  await expect(count).toHaveText("3 of 6");
  await expect(button("Next (J)")).toBeEnabled();
  await shot("resolved");
  await page.keyboard.press("j");
  await expect(count).toHaveText("4 of 6");
  await expect(
    tray.locator(`[data-thread="${arrivals.first.threadId}"]`),
  ).toBeVisible();
  await shot("arrival");
});

test("#4993 Next from a link outside the results reaches the first live Ask", async ({
  page,
  member,
}) => {
  const { first, board } = await trayAsks(member.pat);
  const { tray, title, close, button, opened } = review(page);
  await trayFlag(page, true);
  // The page itself is not the Ask on that page.
  await page.goto(freshSignInUrl(member.email, `${filtered}&open=${board.id}`));
  await expect(title).toHaveText(board.title);
  await expect(tray.locator(".oa-tray-count")).toHaveText("1 of 4");
  await expect(button("Previous (K)")).toBeDisabled();
  await expect(button("Next (J)")).toBeEnabled();
  await close.press("j");
  await opened(first, 1);
  await button("Next (J)").click();
  await opened(board, 2);
});

test("#4788 hover, focus, exact scroll and #4790 targets through step, refresh and full page", async ({
  page,
  member,
}) => {
  const { first, board, last } = await trayAsks(member.pat);
  const { tray, link, row, full, close, choice } = review(page);
  await trayFlag(page, true);
  await page.setViewportSize({ width: 960, height: 680 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Keep the boundary deterministic even while servers emit different link
  // shapes during the #4790 rollout. Use real Ask rows for all three targets.
  let searches = 0;
  await page.route(`**${R.inboxSearch}?*`, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (data.items.length !== 3) return route.fulfill({ response });
    const [a, b, c] = data.items;
    const items = Array.from({ length: 25 }, (_, i) => {
      if (i === 13) return { ...a, href: `/a/${first.id}` };
      if (i === 14)
        return {
          ...b,
          href: `/a/${board.id}?thread=${board.threadId}&comment=${board.commentId}`,
        };
      if (i === 15)
        return { ...c, href: `/a/${last.id}?thread=${last.threadId}` };
      return { ...a, id: `ask:other${i}`, href: `/a/other${i}` };
    });
    searches++;
    await route.fulfill({
      response,
      json: { ...data, items, total: 25, groups: undefined },
    });
  });
  const base = `${filtered}&sort=priority&group=date`;
  await page.goto(freshSignInUrl(member.email, base));
  await expect(link(board)).toBeAttached();
  const url = page.url();
  const href = `/a/${board.id}?thread=${board.threadId}&comment=${board.commentId}`;
  await expect(link(board)).toHaveAttribute("href", href);
  const check = row(board).locator('input[type="checkbox"]');
  const main = page.locator("#oa-main");
  const scroll = () => main.evaluate((el) => el.scrollTop);
  const prefetch = async (id: string, trigger: () => Promise<void>) => {
    const requests = [R.artifact(id), R.comments(id)].map((path) =>
      page.waitForResponse((r) => new URL(r.url()).pathname === path),
    );
    await trigger();
    for (const result of await Promise.all(requests))
      expect(result.ok()).toBe(true);
    await expect(tray).toHaveCount(0);
  };
  await link(board).evaluate((el) => el.scrollIntoView({ block: "center" }));
  await prefetch(last.id, () => link(last).focus());
  await prefetch(board.id, () => link(board).hover());
  await check.check();
  const top = await scroll();
  expect(top).toBeGreaterThan(0);
  const rowNode = await row(board).elementHandle();
  const before = searches;
  await link(board).click();
  await expect(choice).toBeVisible();
  await expect(full).toHaveAttribute("href", href);
  await expect(tray).toHaveCSS("animation-name", "none");
  await expect(tray.locator(".oa-tray-count")).toHaveText("15 of 25");
  expect(
    await tray
      .locator("[data-topnav-bar2]")
      .evaluate((n) => n.scrollWidth <= n.clientWidth),
  ).toBe(true);
  await expect(page).toHaveURL(
    (u) => u.searchParams.get("comment") === board.commentId,
  );
  await page.keyboard.press("j");
  await expect(full).toHaveAttribute(
    "href",
    `/a/${last.id}?thread=${last.threadId}`,
  );
  expect(new URL(page.url()).searchParams.has("comment")).toBe(false);
  await close.focus();
  await page.keyboard.press("k");
  await expect(full).toHaveAttribute("href", href);
  await close.focus();
  await page.keyboard.press("k");
  await expect(full).toHaveAttribute("href", `/a/${first.id}`);
  expect(new URL(page.url()).searchParams.has("thread")).toBe(false);
  await close.focus();
  await page.keyboard.press("j");
  await expect(full).toHaveAttribute("href", href);
  await close.click();
  await expect(page).toHaveURL(url);
  await expect(tray).toHaveCount(0);
  await expect(link(board)).toBeFocused();
  expect(await rowNode.evaluate((n) => n.isConnected)).toBe(true);
  await expect(check).toBeChecked();
  expect(await scroll()).toBe(top);
  expect(searches).toBe(before);
  await page.goForward();
  await expect(full).toHaveAttribute("href", href);
  await page.reload();
  await expect(choice).toBeVisible();
  await expect(full).toHaveAttribute("href", href);
  await full.click();
  await expect(page).toHaveURL((u) => u.pathname === `/a/${board.id}`);
  await expect(tray).toHaveCount(0);
  await page.goBack();
  await expect(full).toHaveAttribute("href", href);
  await page.goBack();
  await expect(page).toHaveURL(url);
});

test("#4788 stays at the same queue position for the full five seconds, rolls back a refusal and retries", async ({
  page,
  member,
}) => {
  const { board } = await trayAsks(member.pat);
  const { tray, link, row, choice, button, opened } = review(page);
  const path = R.commentAnswer(board.id, board.threadId, board.commentId);
  let writes = 0;
  await page.route(`**${path}`, async (route) => {
    writes++;
    expect(route.request().postDataJSON()).toEqual({ optionId: "revised" });
    if (writes === 1)
      return route.fulfill({ status: 403, json: { error: "forbidden" } });
    return route.continue();
  });
  const start = Date.now();
  await page.clock.install({ time: new Date(start) });
  await trayFlag(page, true);
  await openFilteredInbox(page, member.email);
  await link(board).click();
  await opened(board, 2);
  await expect(choice).toBeVisible();
  await page.clock.pauseAt(new Date(start + 60_000));
  await choice.click();
  await expect(tray).toContainText("Sending in 5s");
  await expect(row(board)).toHaveCount(0);
  await page.clock.runFor(4_999);
  await expect(tray).toContainText("Sending in 1s");
  expect(writes).toBe(0);
  const response = () =>
    page.waitForResponse((r) => new URL(r.url()).pathname === path);
  const denied = response();
  await page.clock.runFor(1);
  expect((await denied).status()).toBe(403);
  await page.clock.resume();
  await expect(row(board)).toBeAttached();
  await opened(board, 2);
  const sent = response();
  await button("Retry").click();
  expect((await sent).ok()).toBe(true);
  await expect(button("Unsend")).toBeVisible();
  await expect(row(board)).toHaveCount(0);
  await opened(board, 2);
  expect(writes).toBe(2);
});

test("#4788 Next, Previous and Close each commit the pending answer exactly once", async ({
  page,
  member,
}) => {
  const { first, board, last } = await trayAsks(member.pat);
  const { tray, rows, link, choice, button, opened, close } = review(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/answer"))
      posted.push(new URL(r.url()).pathname);
  });
  await trayFlag(page, true);
  await openFilteredInbox(page, member.email);
  const send = async (a: typeof first, leave: () => Promise<unknown>) => {
    const path = R.commentAnswer(a.id, a.threadId, a.commentId);
    await choice.click();
    await expect(button("Undo send")).toBeVisible();
    const saved = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path,
    );
    await leave();
    expect((await saved).ok()).toBe(true);
  };
  await link(board).click();
  await opened(board, 2);
  await send(board, () => button("Next (J)").click());
  await opened(last, 3);
  await send(last, () => page.keyboard.press("k"));
  await opened(board, 2);
  await expect(button("Unsend")).toBeVisible();
  await screenshots(page, "web", async (_, colorScheme) =>
    page.emulateMedia({ colorScheme }),
  )("answer");
  await button("Previous (K)").click();
  await opened(first, 1);
  await send(first, () => close.click());
  await expect(tray).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  expect(posted).toEqual(
    [board, last, first].map((a) =>
      R.commentAnswer(a.id, a.threadId, a.commentId),
    ),
  );
});

test("#4788 direct Inbox deep links, nested menus, keyboard focus and per-thread drafts", async ({
  page,
  member,
}) => {
  const { board, last } = await trayAsks(member.pat);
  const { tray, opened, button, link, close } = review(page);
  await trayFlag(page, true);
  await page.goto(
    freshSignInUrl(
      member.email,
      `${filtered}&open=${board.id}&thread=${board.threadId}`,
    ),
  );
  await opened(board, 2);
  // This direct link has no history row ID. Picking a more specific
  // timestamp must leave the opening queue and current position intact.
  await tray.locator("[data-comment-permalink]").first().click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("comment") === board.commentId,
  );
  await opened(board, 2);
  const menu = button("More actions");
  await menu.click();
  await expect(
    page.getByRole("menuitem", { name: "Version history" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("menuitem", { name: "Version history" }),
  ).toHaveCount(0);
  await opened(board, 2);
  const reply = tray.getByRole("textbox", { name: "Reply", exact: true });
  await reply.fill("Draft for this thread");
  await reply.press("j");
  await reply.press("k");
  await opened(board, 2);
  const draft = await reply.inputValue();
  await button("Next (J)").click();
  await opened(last, 3);
  await expect(reply).toHaveValue("");
  await button("Previous (K)").click();
  await opened(board, 2);
  await expect(reply).toHaveValue(draft);
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  await expect
    .poll(() => tray.evaluate((n) => n.contains(document.activeElement)))
    .toBe(true);
  await page.goBack();
  await expect(tray).toHaveCount(0);
  await expect(page).toHaveURL(
    (url) => url.pathname === "/inbox" && !url.searchParams.has("open"),
  );
  await expect(link(board)).toBeFocused();
  await page.goForward();
  await opened(board, 2);
  await page.setViewportSize({ width: 959, height: 800 });
  await expect(page).toHaveURL((url) => url.pathname === `/a/${board.id}`);
  await expect(tray).toHaveCount(0);
});

test("#4788 modified and middle clicks keep the Inbox open and use native full-page links", async ({
  page,
  member,
}) => {
  const { board } = await trayAsks(member.pat);
  const { tray, link } = review(page);
  await trayFlag(page, true);
  await openFilteredInbox(page, member.email);
  for (const action of ["modifier", "middle"]) {
    const next = page.context().waitForEvent("page");
    if (action === "modifier")
      await link(board).click({ modifiers: ["ControlOrMeta"] });
    else await link(board).click({ button: "middle" });
    const tab = await next;
    try {
      await review(tab).fullPage(board);
      await expect(tray).toHaveCount(0);
      await expect(page).toHaveURL(
        (url) => url.pathname === "/inbox" && !url.searchParams.has("open"),
      );
    } finally {
      await tab.close();
    }
  }
});

test("#4788 version history stays inside the same review entry and clears on Next", async ({
  page,
  member,
}) => {
  const { board, last } = await trayAsks(member.pat);
  const updated = await page.request.post(R.versions(board.id), {
    headers: { authorization: `Bearer ${member.pat}` },
    data: {
      id: board.id,
      format: "html",
      content: "<h1>Updated board memo</h1>",
    },
  });
  expect(updated.ok()).toBe(true);
  await trayFlag(page, true);
  // A slow permalink lookup must not reopen Comments over a panel the
  // reader has chosen, including after switching versions.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === R.comments(board.id),
    async (route) => {
      await held;
      await route.continue();
    },
  );
  await openFilteredInbox(page, member.email);
  const { link, tray, title, button, full, opened } = review(page);
  const older = tray.locator('[data-version="1"]');
  try {
    await link(board).click();
    await expect(title).toHaveText("Updated board memo");
    await button("More actions").click();
    await page.getByRole("menuitem", { name: "Version history" }).click();
    await expect(older).toBeVisible();
  } finally {
    release();
  }
  await expect(button("Comments, 1 open")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await older.click();
  await expect(title).toHaveText(board.title);
  await expect(older).toHaveAttribute("aria-current", "true");
  await expect(full).toHaveAttribute(
    "href",
    new RegExp(`^/a/${board.id}/v/1\\?thread=${board.threadId}`),
  );
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/inbox" && url.searchParams.get("openVersion") === "1",
  );
  await button("Comments, 1 open").click();
  await expect(
    tray.locator(`[data-thread="${board.threadId}"][data-active]`),
  ).toBeVisible();
  await button("Next (J)").click();
  await opened(last, 3);
  expect(new URL(page.url()).searchParams.has("openVersion")).toBe(false);
  await page.goBack();
  await expect(tray).toHaveCount(0);
});
