// #4790. Use actual comment IDs, the reader's Inbox and the resolved slug.
import { type Comment, type CommentThread, R } from "@oa/shared";
import type { Browser, Locator, Page } from "@playwright/test";
import {
  APP,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
  uniq,
} from "./fixtures";
import { review, trayFlag } from "./inbox-tray";

const headers = { "X-OA-Request": "1" };

async function post(page: Page, path: string, data: object) {
  const r = await page.request.post(path, { headers, data });
  expect(r.status(), await r.text()).toBe(201);
  return r.json();
}

async function discussion(browser: Browser, page: Page, pat: string) {
  const handle = `reader-${uniq()}`;
  const profile = await page.request.patch(R.me, {
    headers,
    data: { handle, displayName: "Riley Hart" },
  });
  expect(profile.ok(), await profile.text()).toBe(true);
  const { id } = await publishViaApi(pat, {
    title: "Rollout schedule",
    format: "markdown",
    content: "# Rollout schedule\n\nReview the release window.",
    visibility: "public",
    comments: "signed-in",
  });
  const thread: CommentThread = await post(page, R.comments(id), {
    anchor: { kind: "note" },
    body: "Which review window works?",
  });
  // An unrelated reader replies between two other comments. It starts folded.
  const path = R.commentReplies(id, thread.id);
  await post(page, path, { body: "The previous slot was Thursday." });
  const other = await browser.newPage({ baseURL: APP });
  let reply: Comment;
  try {
    await loginAs(other, freshEmail("regional-reviewer"), "member");
    reply = await post(other, path, { body: "Friday morning works for me." });
  } finally {
    await other.close();
  }
  await post(page, path, { body: "I will update the schedule." });
  const slug = (await (await page.request.get(R.artifact(id))).json())
    .slugUrl as string;
  expect(slug).toContain(`/@${handle}/`);
  return {
    id,
    thread,
    slug,
    reply,
    query: `?thread=${thread.id}&comment=${reply.id}`,
  };
}

const comment = (page: Page, id: string) =>
  page.locator(`[data-comment-id="${id}"]`);
const timestamp = (row: Locator) => row.locator("a[data-comment-permalink]");
const actions = (row: Locator) =>
  row.getByRole("button", { name: "Comment actions" });

test("#4788 tray and full page reveal the same folded reply and timestamps keep one Back entry", async ({
  browser,
  page,
  member,
}) => {
  const { id, thread, reply, query } = await discussion(
    browser,
    page,
    member.pat,
  );
  const { tray, close, full } = review(page);
  const href = `/a/${id}${query}`;
  const target = comment(page, reply.id);
  const opened = async () => {
    await expect(full).toHaveAttribute("href", href);
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport({ ratio: 1 });
    const url = new URL(page.url());
    expect(url.searchParams.get("scope")).toBe("updates");
    expect(url.searchParams.get("thread")).toBe(thread.id);
    expect(url.searchParams.get("comment")).toBe(reply.id);
  };
  await trayFlag(page, true);
  try {
    await page.goto("/inbox?scope=updates");
    await page
      .locator(`[data-inbox-search-row] .oa-ib-row-link[href="${href}"]`)
      .click();
    await opened();
    await page.reload();
    await opened();
    await full.click();
    await expect(page).toHaveURL(APP + href);
    await expect(tray).toHaveCount(0);
    await expect(target).toBeFocused();
    await page.goBack();
    await opened();
    const [first] = thread.comments;
    if (!first) throw Error("The new thread has no root comment");
    const root = comment(page, first.id);
    await timestamp(root).click();
    await expect(root).toBeFocused();
    await expect(full).toHaveAttribute(
      "href",
      `/a/${id}?thread=${thread.id}&comment=${first.id}`,
    );
    await close.click();
    await expect(tray).toHaveCount(0);
    await expect(page).toHaveURL(`${APP}/inbox?scope=updates`);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("Inbox carries the exact folded reply through to its timestamp and Copy link", async ({
  browser,
  page,
  member,
}) => {
  const { id, thread, reply, query } = await discussion(
    browser,
    page,
    member.pat,
  );
  const href = `/a/${id}${query}`;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/inbox?scope=updates");
  const inbox = page.locator(
    `[data-inbox-search-row] .oa-ib-row-link[href="${href}"]`,
  );
  await expect(inbox).toBeVisible();
  await inbox.click();
  const target = comment(page, reply.id);
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect(page.locator("[data-comment-target]")).toHaveAttribute(
    "data-comment-id",
    reply.id,
  );
  await expect(timestamp(target)).toHaveAttribute("href", href);
  // The reviewer's long name must leave separate hit areas for the link
  // and the menu, even if the center of the link is still clickable.
  const timeBox = await timestamp(target).boundingBox();
  const menuBox = await actions(target).boundingBox();
  if (!timeBox || !menuBox) throw Error("Missing reply header controls");
  expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(menuBox.x);
  await timestamp(target).hover();
  await expect(timestamp(target)).toHaveCSS(
    "text-decoration-line",
    "underline",
  );
  await timestamp(target).click();
  await expect(target).toBeFocused();
  const ring = await target.evaluate((el) => {
    const s = getComputedStyle(el, "::after");
    return [s.animationName, s.boxShadow, s.borderRadius];
  });
  expect(ring).toEqual(["none", expect.stringContaining("1px"), "8px"]);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (url: string) => {
          document.body.dataset.copied = url;
        },
      },
    });
  });
  await actions(target).click();
  const copy = target.getByRole("button", { name: "Copy link" });
  await expect(copy.locator("svg")).toHaveCSS("width", "14px");
  await copy.click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", APP + href);
  await expect(page.getByText("Link copied", { exact: true })).toBeVisible();
  const [first] = thread.comments;
  if (!first) throw Error("The new thread has no root comment");
  const root = comment(page, first.id);
  await actions(root).click();
  const items = root
    .locator("[data-comment-body] > div")
    .first()
    .getByRole("button");
  await expect(items).toHaveText(["Copy link", "Edit", "Delete"]);
  await actions(root).click();
  await timestamp(root).hover();
  await expect(timestamp(root)).toHaveCSS("text-decoration-line", "underline");
  await timestamp(root).press("Enter");
  await expect(root).toBeFocused();
  await expect(page.locator("[data-comment-target]")).toHaveAttribute(
    "data-comment-id",
    first.id,
  );
  expect(new URL(page.url()).searchParams.get("comment")).toBe(first.id);
});

test("a resolved reply on a readable URL gets a temporary ring, a missing reply falls back to the thread", async ({
  browser,
  page,
  member,
}) => {
  const { id, thread, slug, reply, query } = await discussion(
    browser,
    page,
    member.pat,
  );
  const resolved = await page.request.patch(R.commentThread(id, thread.id), {
    headers,
    data: { status: "resolved" },
  });
  expect(resolved.ok(), await resolved.text()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  // Pause only the ring to inspect its real timing independently of runner load.
  await page.addInitScript(() =>
    document.addEventListener("DOMContentLoaded", () => {
      const css = document.createElement("style");
      css.textContent =
        "[data-comment-target]::after {animation-play-state:paused!important}";
      document.head.append(css);
    }),
  );
  await page.goto(slug + query);
  const target = comment(page, reply.id);
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect(timestamp(target)).toHaveAttribute("href", slug + query);
  const ring = await target.evaluate((el) => {
    const style = getComputedStyle(el, "::after");
    return [
      style.animationDelay,
      style.animationDuration,
      style.boxShadow,
      style.borderRadius,
    ];
  });
  expect(ring).toEqual(["2s", "0.5s", expect.stringContaining("2px"), "8px"]);
  await target.evaluate((el) =>
    el.getAnimations({ subtree: true }).forEach((a) => {
      if (a instanceof CSSAnimation && a.animationName === "oa-comment-fade")
        a.finish();
    }),
  );
  await expect(page.locator("[data-comment-target]")).toHaveCount(0);
  await page.goto(`${slug}?thread=${thread.id}&comment=missing`);
  await expect(page.locator(`[data-thread="${thread.id}"]`)).toBeFocused();
  await expect(page.locator("[data-comment-target]")).toHaveCount(0);

  // Anonymous readers have no /me flags and no comment mutations.
  await page.context().clearCookies();
  await page.goto(`${slug}?comment=${reply.id}`);
  await expect(target).toBeFocused();
  await expect(timestamp(target)).toHaveAttribute("href", slug + query);
  await actions(target).click();
  await expect(target.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect(
    target.getByRole("button", { name: /^(Edit|Delete)$/ }),
  ).toHaveCount(0);
});
