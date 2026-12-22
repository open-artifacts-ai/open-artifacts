// #5650: WhoIsNotified dropdown stays usable on 390px mobile touch (topNavV2
// flat sheet and legacy sheet, light and dark, hosted @Assistant and self-hosted
// pageAgent) before and after typing, above the keyboard, and sends
// notifyPageAgent: false / notify: [] on submit. Zero sleeps.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const HOSTED_AI_KEY = "hosted:assistant";

async function setKeyboard(page: Page, height: number, offsetTop = 0) {
  await page.evaluate(
    ({ height, offsetTop }) => {
      const vv = window.visualViewport;
      if (!vv) throw Error("No visual viewport");
      Object.defineProperties(vv, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: offsetTop },
      });
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    },
    { height, offsetTop },
  );
}

async function mockHostedAssistant(page: Page) {
  await page.addInitScript(
    ({ id, key }) => {
      const origFetch = window.fetch.bind(window);
      const hostedPageAgent = {
        key,
        name: "Assistant",
        for: "Ada Lovelace",
        me: true,
        hosted: true,
        linked: true,
      };
      window.fetch = async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          location.href,
        );
        const method =
          (input instanceof Request ? input.method : init?.method) ?? "GET";
        const res = await origFetch(input, init);
        if (method === "GET" && url.pathname === `/api/v1/artifacts/${id}`) {
          const data = (await res.clone().json()) as Record<string, unknown>;
          return Response.json(
            { ...data, pageAgent: hostedPageAgent },
            { status: res.status },
          );
        }
        if (
          method === "GET" &&
          url.pathname === `/api/v1/artifacts/${id}/comments`
        ) {
          const data = (await res.clone().json()) as {
            threads: Array<Record<string, unknown>>;
          };
          const threads = data.threads.map((t, i) =>
            i === 0
              ? {
                  ...t,
                  agents: [
                    {
                      key,
                      name: "Assistant",
                      hosted: true,
                      linked: true,
                      canRemove: false,
                    },
                  ],
                }
              : t,
          );
          return Response.json({ ...data, threads }, { status: res.status });
        }
        return res;
      };
    },
    { id: ID, key: HOSTED_AI_KEY },
  );
}

async function assertMenuUsableAboveSheet(
  page: Page,
  visibleTop: number,
  visibleBottom: number,
  expectedSide?: "top" | "bottom",
) {
  const menu = page.locator("[data-notify-menu]");
  await expect(menu).toBeVisible();
  await expect
    .poll(() =>
      menu.evaluate(
        (el, { visibleTop, visibleBottom, expectedSide }) => {
          const r = el.getBoundingClientRect();
          const heading = el.querySelector<HTMLElement>(
            '[data-slot="dropdown-menu-label"]',
          );
          const hr = heading?.getBoundingClientRect();
          const item = el.querySelector<HTMLElement>("[data-notify-item]");
          const ir = item?.getBoundingClientRect();
          const hit = ir
            ? document.elementFromPoint(
                ir.left + ir.width / 2,
                ir.top + ir.height / 2,
              )
            : null;
          const avail = Number.parseFloat(
            getComputedStyle(el).getPropertyValue(
              "--radix-dropdown-menu-content-available-height",
            ),
          );
          const side = el.getAttribute("data-side");
          return {
            inX: r.left >= 0 && r.right <= window.innerWidth,
            inY: r.top >= visibleTop && r.bottom <= visibleBottom,
            headingInY: Boolean(
              hr && hr.top >= visibleTop && hr.bottom <= visibleBottom,
            ),
            itemInY: Boolean(
              ir && ir.top >= visibleTop && ir.bottom <= visibleBottom,
            ),
            onTop: Boolean(hit && el.contains(hit)),
            availableHeightPositive: Number.isFinite(avail) && avail > 0,
            sideOk: expectedSide ? side === expectedSide : true,
          };
        },
        { visibleTop, visibleBottom, expectedSide },
      ),
    )
    .toEqual({
      inX: true,
      inY: true,
      headingInY: true,
      itemInY: true,
      onTop: true,
      availableHeightPositive: true,
      sideOk: true,
    });
}

async function selectInFrame(page: Page) {
  const src = await page.locator("iframe").first().getAttribute("src");
  const nonce = new URLSearchParams((src ?? "").split("#")[1] ?? "").get("oa");
  const frame = page.frames().find((f) => f !== page.mainFrame());
  await frame?.evaluate((n) => {
    parent.postMessage(
      {
        oa: 1,
        nonce: n,
        type: "comment.select",
        anchor: {
          kind: "text",
          exact: "Chat is great for asking, and bad for keeping.",
          prefix: "",
          suffix: "",
        },
      },
      "*",
    );
  }, nonce);
}

for (const scheme of ["light", "dark"] as const) {
  test.describe(`mobile 390px touch WhoIsNotified (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });

    test("topNavV2 flat sheet: unticks @Assistant before and after typing in NoteComposer and ReplyBox with keyboard open", async ({
      page,
    }) => {
      await mockHostedAssistant(page);
      await page.goto(
        `/a/${ID}?mock=agents&pageagent=own&hosted=1&flags=viewer.top_nav_v2,agents.hosted_ai&panel=open&tab=comments`,
      );

      const sheet = page.locator("[data-flat-shelf][data-sheet-height]");
      const field = sheet.locator("[data-oa-composer]").filter({
        has: page.getByRole("textbox", { name: "Comment on the whole page" }),
      });
      const note = field.getByRole("textbox", {
        name: "Comment on the whole page",
      });

      // Initially collapsed in compact topNavV2 mobile sheet.
      await expect(field).toHaveAttribute("data-collapsed", "");
      await note.tap();
      await expect(field).not.toHaveAttribute("data-collapsed", "");
      await expect(note).toBeFocused();

      // Simulate virtual keyboard lifting the mobile sheet.
      await setKeyboard(page, 400, 0);
      const trigger = field.locator("[data-notify-trigger]");
      await expect(trigger).toHaveAccessibleName("Who is notified");

      // 1) Untick @Assistant BEFORE typing (text === "").
      await trigger.tap();
      await assertMenuUsableAboveSheet(page, 0, 400);
      await expect(field).not.toHaveAttribute("data-collapsed", "");
      await expect(note).toBeFocused();

      const itemBefore = page.getByRole("menuitemcheckbox", {
        name: /Assistant/,
      });
      await expect(itemBefore).toBeChecked();
      await itemBefore.tap();
      await expect(itemBefore).not.toBeChecked();
      await expect(trigger).toHaveAccessibleName("No one is notified");

      // Dismiss menu by tapping trigger again, type text, submit, and assert notifyPageAgent: false.
      await trigger.tap();
      await expect(page.locator("[data-notify-menu]")).toHaveCount(0);
      await note.fill("Note unticked before typing");
      await expect(trigger).toHaveAccessibleName("No one is notified");

      const postBefore = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === `/api/v1/artifacts/${ID}/comments`,
      );
      await field.getByRole("button", { name: "Comment", exact: true }).tap();
      expect((await postBefore).postDataJSON()).toMatchObject({
        body: "Note unticked before typing",
        notifyPageAgent: false,
      });
      await expect(note).toHaveValue("");

      // 2) Untick @Assistant AFTER typing (with keyboard open).
      await note.tap();
      await note.fill("Note unticked after typing");
      await expect(trigger).toHaveAccessibleName("Who is notified");
      await trigger.tap();
      await assertMenuUsableAboveSheet(page, 0, 400);
      await expect(note).toBeFocused();
      await page.getByRole("menuitemcheckbox", { name: /Assistant/ }).tap();
      await expect(trigger).toHaveAccessibleName("No one is notified");
      await trigger.tap();
      await expect(page.locator("[data-notify-menu]")).toHaveCount(0);

      const postAfter = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === `/api/v1/artifacts/${ID}/comments`,
      );
      await field.getByRole("button", { name: "Comment", exact: true }).tap();
      expect((await postAfter).postDataJSON()).toMatchObject({
        body: "Note unticked after typing",
        notifyPageAgent: false,
      });

      // 3) ReplyBox: untick @Assistant before typing with keyboard open.
      await setKeyboard(page, 844, 0);
      const thread = sheet
        .locator("[data-thread]")
        .filter({
          has: page.getByRole("button", { name: "Reply", exact: true }),
        })
        .last();
      await thread.scrollIntoViewIfNeeded();
      await thread.getByRole("button", { name: "Reply", exact: true }).tap();
      const replyBox = thread.getByRole("textbox", { name: "Reply" });
      await expect(replyBox).toBeFocused();
      await setKeyboard(page, 400, 0);

      const replyTrigger = thread.locator("[data-notify-trigger]");
      await expect(replyTrigger).toHaveAccessibleName("Who is notified");
      await replyTrigger.tap();
      await assertMenuUsableAboveSheet(page, 0, 400);
      await expect(replyBox).toBeFocused();
      await page.getByRole("menuitemcheckbox", { name: /Assistant/ }).tap();
      await expect(replyTrigger).toHaveAccessibleName("No one is notified");
      await replyTrigger.tap();
      await expect(page.locator("[data-notify-menu]")).toHaveCount(0);
      await replyBox.fill("Quiet mobile reply");

      const postReply = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          /\/api\/v1\/artifacts\/[^/]+\/comments\/[^/]+\/replies$/.test(
            new URL(r.url()).pathname,
          ),
      );
      await thread.getByRole("button", { name: "Reply", exact: true }).tap();
      expect((await postReply).postDataJSON()).toMatchObject({
        body: "Quiet mobile reply",
        notify: [],
      });
    });

    test("legacy mobile sheet: unticks @Assistant in NoteComposer and NewThread cleanly above the sheet", async ({
      page,
    }) => {
      await mockHostedAssistant(page);
      await page.goto(
        `/a/${ID}?mock=agents&pageagent=own&hosted=1&flags=viewer.top_nav_v2=false,agents.hosted_ai`,
      );
      await page
        .getByRole("button", { name: /^(Comments|\d+ asks? for you)/ })
        .first()
        .tap();

      const dialog = page.getByRole("dialog", { name: "Comments" });
      const note = dialog.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      await expect(note).toBeVisible();
      await note.tap();
      await setKeyboard(page, 400, 0);

      const trigger = dialog.locator("[data-notify-trigger]").first();
      await expect(trigger).toHaveAccessibleName("Who is notified");
      await trigger.tap();
      await assertMenuUsableAboveSheet(page, 0, 400);
      await page.getByRole("menuitemcheckbox", { name: /Assistant/ }).tap();
      await expect(trigger).toHaveAccessibleName("No one is notified");
      await trigger.tap();
      await expect(page.locator("[data-notify-menu]")).toHaveCount(0);
      await note.fill("Legacy sheet note");

      const postNote = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === `/api/v1/artifacts/${ID}/comments`,
      );
      await dialog.getByRole("button", { name: "Comment", exact: true }).tap();
      expect((await postNote).postDataJSON()).toMatchObject({
        body: "Legacy sheet note",
        notifyPageAgent: false,
      });
      await expect(note).toHaveValue("");
      await expect(dialog.getByText("Legacy sheet note")).toBeVisible();

      // NewThread (selection draft) in legacy mobile sheet: test BOTH a high
      // trigger (opens below, side="bottom", the WebKit #5652 regression case)
      // and a lower trigger (flips above, side="top", above the keyboard).
      await setKeyboard(page, 844, 0);
      await selectInFrame(page);
      const draftBox = dialog.getByRole("textbox", { name: "Add a comment" });
      await expect(draftBox).toBeVisible();
      await draftBox.tap();
      await expect(draftBox).toBeFocused();
      const draftCard = dialog.locator("[data-oa-composing]", {
        has: page.getByRole("textbox", { name: "Add a comment" }),
      });
      await setKeyboard(page, 400, 0);
      const draftTrigger = draftCard.locator("[data-notify-trigger]");
      await expect(draftTrigger).toHaveAccessibleName("Who is notified");

      // 1) High trigger placement: scroll draftTrigger near y = 80 in the 400px
      // visual viewport (exact WebKit #5652 regression geometry) so the menu must
      // open below (side="bottom") with heading + checkbox visible inside [0, 400].
      await draftTrigger.evaluate((el) => {
        const scroller = el.closest(".overflow-y-auto");
        if (!scroller) return;
        const r = el.getBoundingClientRect();
        scroller.scrollTop += r.top - 80;
      });
      await expect
        .poll(() =>
          draftTrigger.evaluate((el) => el.getBoundingClientRect().top),
        )
        .toBeLessThan(120);
      await draftTrigger.tap();
      await assertMenuUsableAboveSheet(page, 0, 400, "bottom");
      await page.getByRole("menuitemcheckbox", { name: /Assistant/ }).tap();
      await expect(draftTrigger).toHaveAccessibleName("No one is notified");
      await draftTrigger.tap();
      await expect(page.locator("[data-notify-menu]")).toHaveCount(0);
      await draftBox.fill("Legacy selection note");

      const postSelection = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === `/api/v1/artifacts/${ID}/comments`,
      );
      await draftCard
        .getByRole("button", { name: "Comment", exact: true })
        .tap();
      expect((await postSelection).postDataJSON()).toMatchObject({
        body: "Legacy selection note",
        notifyPageAgent: false,
      });

      // 2) Low trigger placement: ReplyBox on the @Assistant thread positioned
      // near the bottom of the 400px visual viewport (trigger bottom > 290) so
      // menu must flip above the trigger and stay above the keyboard.
      await setKeyboard(page, 844, 0);
      const replyThread = dialog
        .locator("[data-thread]")
        .filter({ hasText: "Can we tighten this headline?" })
        .first();
      await replyThread.scrollIntoViewIfNeeded();
      await replyThread
        .getByRole("button", { name: "Reply", exact: true })
        .tap();
      const legacyReplyBox = replyThread.getByRole("textbox", {
        name: "Reply",
      });
      await expect(legacyReplyBox).toBeFocused();
      await setKeyboard(page, 400, 0);
      const legacyReplyTrigger = replyThread.locator("[data-notify-trigger]");
      await expect(legacyReplyTrigger).toHaveAccessibleName("Who is notified");
      await legacyReplyTrigger.evaluate((el) => {
        const scroller = el.closest(".overflow-y-auto");
        if (!scroller) return;
        const r = el.getBoundingClientRect();
        scroller.scrollTop += r.bottom - 360;
      });
      await expect
        .poll(() =>
          legacyReplyTrigger.evaluate(
            (el) => el.getBoundingClientRect().bottom,
          ),
        )
        .toBeGreaterThan(290);
      await legacyReplyTrigger.tap();
      await assertMenuUsableAboveSheet(page, 0, 400, "top");
      await page.getByRole("menuitemcheckbox", { name: /Assistant/ }).tap();
      await expect(legacyReplyTrigger).toHaveAccessibleName(
        "No one is notified",
      );
      await legacyReplyTrigger.tap();
      await expect(page.locator("[data-notify-menu]")).toHaveCount(0);
    });
  });
}
