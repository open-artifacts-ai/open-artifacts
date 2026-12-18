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
const notes = [
  "The mobile layout is ready for another look.",
  "I moved the screenshots next to the instructions so readers can compare the two layouts without scrolling back.",
  "Can you check the revised introduction?",
  "I've added the final illustrations.",
] as const;

for (const width of [1280, 390]) {
  test(`#4789 Read, Unread, Done and restore at ${width}px`, async ({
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
      const name = await peer.request.patch(R.me, {
        headers,
        data: { displayName: "Ada Rivera" },
      });
      expect(name.ok()).toBe(true);
      // Opening the viewer reads all visible threads on that page.
      for (const [title, comments] of [
        ["Mobile preview", notes.slice(0, 1)],
        ["Illustrated field guide", notes.slice(1)],
      ] as const) {
        const { id } = await publishViaApi(member.pat, {
          format: "html",
          title,
          content: "<p>Field notes</p>",
          comments: true,
        });
        const share = await page.request.put(R.shares(id), {
          headers,
          data: { email, role: "commenter" },
        });
        expect(share.ok()).toBe(true);
        for (const body of comments) {
          const comment = await peer.request.post(R.comments(id), {
            headers,
            data: { anchor: { kind: "note" }, body },
          });
          expect(comment.ok(), await comment.text()).toBe(true);
        }
      }
    } finally {
      await peer.close();
    }

    const capture = async (state: string) => {
      const dir = process.env.OA_4789_SHOTS;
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
    const row = (i: number) => rows.filter({ hasText: notes[i] });
    const badge = page
      .getByRole("tab", { name: /Updates/ })
      .locator(".oa-ib-tab-badge");
    const bulk = async (click: () => Promise<unknown>, status = 200) => {
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === R.inboxBulk,
      );
      await click();
      expect((await response).status()).toBe(status);
    };
    const updates = "/inbox?scope=updates";
    const done = page.locator("[data-inbox-bulk-done]");
    const read = page.locator("[data-inbox-bulk-read]");
    // The ordinary dev login can list items, but can't triage them. Check
    // rollback and the visible notice before signing in interactively.
    await page.goto(updates);
    await expect(rows).toHaveCount(4);
    await row(3).getByRole("checkbox").check();
    await bulk(() => done.click(), 404);
    await expect(
      page.locator('[data-inbox-bulk-notice="error"]'),
    ).toBeVisible();
    await expect(row(3).getByRole("checkbox")).toBeChecked();
    await expect(badge).toHaveText("4");
    await capture("refusal");

    await page.goto(freshSignInUrl(member.email, updates));
    await expect(rows).toHaveCount(4);
    await expect(badge).toHaveText("4");
    const receipt = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === R.meInboxRead &&
        r.request().postDataJSON().threadIds,
    );
    await row(0).locator(".oa-ib-row-link").click();
    expect(await (await receipt).json()).toEqual({ read: 1 });
    await page.goto(updates);
    await expect(rows).toHaveCount(4);
    await expect(badge).toHaveText("3");
    const title = (i: number) => row(i).locator(".oa-ib-row-title");
    for (const selector of [".oa-ib-row-title", ".oa-ib-row-page"]) {
      await expect(row(0).locator(selector)).toHaveCSS("font-weight", "400");
      await expect(row(1).locator(selector)).toHaveCSS("font-weight", "600");
    }
    await expect(title(0)).not.toHaveCSS(
      "color",
      await title(1).evaluate((el) => getComputedStyle(el).color),
    );
    await expect(row(0)).toHaveCSS("content", "none", { pseudo: "before" });
    await expect(row(1)).toHaveCSS("width", "4px", { pseudo: "before" });
    await expect(row(1)).toHaveCSS("left", "0px", { pseudo: "before" });
    await expect(row(0).locator(".oa-ib-row-link")).not.toHaveAccessibleName(
      /, unread$/,
    );
    await expect(row(1).locator(".oa-ib-row-link")).toHaveAccessibleName(
      /, unread$/,
    );
    await capture("rows");

    await row(1).getByRole("checkbox").check();
    await row(2).getByRole("checkbox").check();
    await expect(done).toHaveClass(/oa-ib-btn-primary/);
    await expect(read).not.toHaveClass(/oa-ib-btn-primary/);
    await capture("selection");
    await bulk(() => read.click());
    await expect(rows).toHaveCount(4);
    await expect(badge).toHaveText("1");
    await expect(title(1)).toHaveCSS("font-weight", "400");
    await page.locator('[data-inbox-preset="unread"]').click();
    await expect(rows).toHaveCount(1);
    await expect(row(3)).toBeVisible();
    await capture("unread");
    await page.locator("[data-inbox-search-clear]").click();
    await expect(rows).toHaveCount(4);
    await row(0).getByRole("checkbox").check();
    await row(3).getByRole("checkbox").check();
    await bulk(() => done.click());
    await expect(rows).toHaveCount(2);
    await expect(badge).toHaveCount(0);

    await page.goto(`${updates}&q=is%3Adone`);
    await expect(rows).toHaveCount(2);
    await expect(row(0)).toBeVisible();
    await expect(row(3)).toBeVisible();
    await row(0).getByRole("checkbox").check();
    await expect(done).toHaveCount(0);
    await capture("archive");
    await bulk(() => page.locator("[data-inbox-bulk-unread]").click());
    await expect(rows).toHaveCount(1);
    await expect(badge).toHaveText("1");
    await page.locator("[data-inbox-search-clear]").click();
    await expect(rows).toHaveCount(3);
    await expect(row(0)).toHaveCSS("width", "4px", { pseudo: "before" });
    // The restored note is oldest. Read moves it below the other notes
    // immediately under Unread first and keeps that order across a reload.
    await page.goto(`${updates}&sort=unread`);
    await expect(rows.first()).toContainText(notes[0]);
    await expect(rows).toHaveCount(3);
    await capture("restored");
    await row(0).getByRole("checkbox").check();
    await bulk(() => read.click());
    await expect(rows.last()).toContainText(notes[0]);
    await page.reload();
    await expect(rows).toHaveCount(3);
    await expect(rows.last()).toContainText(notes[0]);
    if (width === 1280) {
      await bulk(() => row(0).locator("[data-inbox-row-done]").click());
    } else {
      await row(0).getByRole("checkbox").check();
      // Shortcuts are deliberately suppressed while a form input has focus.
      await page.keyboard.press("Tab");
      await bulk(() => page.keyboard.press("e"));
    }
    await expect(rows).toHaveCount(2);
    await page.goto(`${updates}&group=page`);
    await bulk(() => page.locator("[data-inbox-group-done]").click());
    await expect(page.locator("[data-inbox-empty]")).toBeVisible();
    await capture("empty");
  });
}
