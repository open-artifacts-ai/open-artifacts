// #5708 Slice 2 against the real server: "Select all matching" (design
// 8XEtSP8EBb9fPXMf v1). Set OA_5708_SHOTS to save light and dark screenshots.
// Run with OA_E2E_HOSTED=1 for the hosted mode.
import { R } from "@oa/shared";
import { freshSignInUrl } from "./bus-confirm";
import {
  APP,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "./fixtures";

const headers = { "X-OA-Request": "1" };
const TOTAL = 30;

for (const width of [1280, 390]) {
  test(`#5708 Select all matching at ${width}px`, async ({
    page,
    member,
    browser,
  }) => {
    const hosted = process.env.OA_E2E_HOSTED === "1";
    const me = await (await page.request.get(R.me)).json();
    expect(me.instance.hosted).toBe(hosted);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await page.addInitScript(() => localStorage.setItem("oa:shortcuts", "on"));

    const peer = await browser.newPage({ baseURL: APP });
    try {
      const email = freshEmail("reviewer");
      await loginAs(peer, email, "member");
      await peer.request.patch(R.me, {
        headers,
        data: { displayName: "Ada Rivera" },
      });
      const { id } = await publishViaApi(member.pat, {
        format: "html",
        title: "Atlas launch plan",
        content: "<p>Field notes</p>",
        comments: true,
      });
      const share = await page.request.put(R.shares(id), {
        headers,
        data: { email, role: "commenter" },
      });
      expect(share.ok()).toBe(true);
      for (let i = 1; i <= TOTAL; i++) {
        const comment = await peer.request.post(R.comments(id), {
          headers,
          data: { anchor: { kind: "note" }, body: `Launch note ${i}` },
        });
        expect(comment.ok(), await comment.text()).toBe(true);
      }
    } finally {
      await peer.close();
    }

    const capture = async (state: string) => {
      const dir = process.env.OA_5708_SHOTS;
      if (!dir) return;
      await page.evaluate(() => document.fonts.ready);
      await page.mouse.move(0, 0);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.screenshot({
          path: `${dir}/${hosted ? "hosted" : "self"}-${width}-${theme}-${state}.png`,
          animations: "disabled",
        });
      }
    };

    const rows = page.locator("[data-inbox-search-row]");
    const header = page.locator("[data-inbox-select-all]");
    const banner = page.locator("[data-inbox-match-banner]");
    const count = page.locator("[data-inbox-bulk-count]");
    const notice = page.locator("[data-inbox-bulk-notice]");
    const badge = page
      .getByRole("tab", { name: /Updates/ })
      .locator(".oa-ib-tab-badge");
    const selectAll = async (total: number) => {
      await header.check();
      await banner
        .getByRole("button", {
          name: `Select all ${total} updates matching this view`,
        })
        .click();
      await expect(banner).toContainText(
        `All ${total} updates matching this view are selected.`,
      );
    };
    const bulk = async (click: () => Promise<unknown>) => {
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === R.inboxBulk,
      );
      await click();
      const res = await response;
      return { status: res.status(), body: res.request().postDataJSON() };
    };
    const updates = "/inbox?scope=updates";

    await page.goto(freshSignInUrl(member.email, updates));
    await expect(rows).toHaveCount(25);
    await header.check();
    await expect(banner).toHaveText(
      `All 25 updates on this page are selected. Select all ${TOTAL} updates matching this view`,
    );
    await expect(count).toHaveText("25 selected");
    await expect(page.locator("[data-inbox-bulk-mute]")).toBeVisible();
    await capture("page");

    await banner.getByRole("button", { name: /^Select all/ }).click();
    await expect(count).toHaveText(`All ${TOTAL} selected`);
    await expect(page.locator("[data-inbox-bulk-mute]")).toHaveCount(0);
    await expect(page.locator("[data-inbox-bulk-withdraw]")).toHaveCount(0);
    await capture("all");

    const box = rows.first().getByRole("checkbox");
    await box.uncheck();
    await expect(banner).toContainText(
      `${TOTAL - 1} of ${TOTAL} updates selected. 1 excluded.`,
    );
    await expect(count).toHaveText(`${TOTAL - 1} selected`);
    await capture("excluded");

    if (width === 390) await rows.nth(24).scrollIntoViewIfNeeded();
    const read = await bulk(() =>
      page.locator("[data-inbox-bulk-read]").click(),
    );
    expect(read.status).toBe(200);
    expect(read.body.matchQuery).toEqual({ q: "", scope: "updates" });
    expect(read.body.excludedIds).toHaveLength(1);
    await expect(notice).toContainText(`${TOTAL - 1} updated`);
    await expect(badge).toHaveText("1");
    await expect(notice).toBeInViewport({ ratio: 1 });
    await capture("read");

    // The reload proves the server, not the optimistic edit.
    await page.reload();
    await expect(badge).toHaveText("1");

    await selectAll(TOTAL);
    const done = await bulk(() =>
      page.locator("[data-inbox-bulk-done]").click(),
    );
    expect(done.status).toBe(200);
    await expect(notice).toContainText(`${TOTAL} updated`);
    await expect(rows).toHaveCount(0);
    await capture("done");
    await notice.getByRole("button", { name: "Reopen as unread" }).click();
    await expect(notice).toContainText(`${TOTAL} reopened as unread.`);
    await expect(rows).toHaveCount(25);
    await expect(count).toHaveText(`All ${TOTAL} selected`);
    await capture("undone");

    // A tab change starts again.
    await page.getByRole("tab", { name: /Needs you/ }).click();
    await expect(banner).toHaveCount(0);
    await page.goto(updates);
    await expect(rows).toHaveCount(25);

    // A refusal restores the selection.
    await page.route(`**${R.inboxBulk}`, (route) =>
      route.fulfill({
        status: 403,
        json: { error: { code: "forbidden", message: "Not allowed." } },
      }),
    );
    await selectAll(TOTAL);
    await page.locator("[data-inbox-bulk-done]").click();
    await expect(notice).toContainText(
      "Couldn’t apply changes. Your selection is restored.",
    );
    await expect(count).toHaveText(`All ${TOTAL} selected`);
    await expect(rows).toHaveCount(25);
    await capture("refused");

    // A lost response blocks the list until a refresh.
    await page.unroute(`**${R.inboxBulk}`);
    await page.route(`**${R.inboxBulk}`, (route) => route.abort());
    await page.locator("[data-inbox-bulk-done]").click();
    await expect(notice).toContainText("Status unknown.");
    await expect(header).toBeDisabled();
    await capture("unknown");
    await notice.getByRole("button", { name: "Refresh Inbox" }).click();
    await expect(header).toBeEnabled();
    await expect(notice).toHaveCount(0);
    // Past 500, the limit is stated before acting. 30 real rows, a larger total.
    await page.unroute(`**${R.inboxBulk}`);
    await page.route(`**${R.inboxSearch}?*`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), total: 701 },
      });
    });
    await page.goto(updates);
    await expect(rows).toHaveCount(25);
    await header.check();
    await banner.getByRole("button", { name: /^Select all 701/ }).click();
    await expect(banner).toContainText(
      "Only the newest 500 selected items will be processed.",
    );
    await capture("cap");

    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
  });
}
