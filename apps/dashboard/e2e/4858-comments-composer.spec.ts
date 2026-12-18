import { expect, type Locator, type Page, test } from "@playwright/test";

const id = "Cd5fGhJkLm6nPqRs";
const viewer = `/a/${id}?mock=agents&pageagent=own&flags=viewer.top_nav_v2,asks.undo_send${process.env.HOSTED === "1" ? "&hosted=1" : ""}`;
const url = `${viewer}&panel=open&tab=comments`;

const composer = (page: Page) =>
  page.locator("[data-oa-composer]").filter({
    has: page.getByRole("textbox", { name: "Comment on the whole page" }),
  });
const comment = (field: Locator) =>
  field.getByRole("button", { name: "Comment", exact: true });

async function keyboard(page: Page, height: number, offsetTop: number) {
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

async function checkFit(page: Page, top: number, bottom: number) {
  await expect
    .poll(() =>
      page
        .locator(
          "[data-oa-composer] :is(textarea, [data-oa-actions]), [role=listbox]",
        )
        .evaluateAll(
          (els, { top, bottom }) =>
            els
              .filter((el) => {
                const r = el.getBoundingClientRect();
                return (
                  r.top < top ||
                  r.bottom > bottom ||
                  r.left < 0 ||
                  r.right > innerWidth ||
                  el.scrollWidth > el.clientWidth
                );
              })
              .map((el) => el.className),
          { top, bottom },
        ),
    )
    .toEqual([]);
}

for (const width of [1280, 390]) {
  const phone = width === 390;
  test.describe(`shared comment composer at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: phone });
    test("compact at rest, grows with the draft, and fits the shared picker above the keyboard", async ({
      page,
    }) => {
      await page.goto(url);
      const field = composer(page);
      const note = field.getByRole("textbox");
      const post = comment(field);
      const sheet = page.locator("[data-flat-shelf][data-sheet-height]");
      if (phone)
        await expect(sheet).toHaveAttribute("data-sheet-height", "half");
      else await expect(page.locator("[data-sheet-handle]")).toHaveCount(0);
      await expect(field).toHaveAttribute("data-collapsed", "");
      await expect(note).toHaveCSS("height", phone ? "66px" : "60px");
      await expect(note).toHaveCSS("font-size", phone ? "16px" : "14px");
      await expect(post).toHaveCount(0);
      await expect(field.locator("[data-oa-actions]")).toHaveCount(0);
      if (phone) await note.tap();
      else await note.click();
      if (phone)
        await expect(sheet).toHaveAttribute("data-sheet-height", "full");
      await expect(post).toBeDisabled();
      await expect(post).toHaveCSS("height", "24px");
      await expect(field.locator("[data-attach-picture]")).toHaveCSS(
        "height",
        "30px",
      );
      const trigger = field.locator("[data-notify-trigger]");
      await expect(trigger).toHaveCSS("height", "24px");
      await expect(trigger.locator("[data-notify-face]")).toHaveCount(1);
      await note.blur();
      await expect(field).toHaveAttribute("data-collapsed", "");
      await note.fill("a line\n".repeat(12));
      await expect(note).toHaveCSS("height", phone ? "258px" : "228px");
      await note.blur();
      await expect(post).toBeEnabled();
      if (phone) {
        await note.focus();
        await keyboard(page, 460, 0);
        await expect(note).toHaveCSS("height", "184px");
      }
      await checkFit(page, 0, phone ? 460 : 844);
      await note.fill("Can you check this, @");
      const menu = page.getByRole("listbox");
      const first = menu.getByRole("option").first();
      await expect(first).toBeVisible();
      await expect
        .poll(() => first.evaluate((el) => el.clientHeight))
        .toBeLessThan(34);
      for (const [height, top] of phone
        ? ([
            [460, 0],
            [360, 120],
            [300, 160],
          ] as const)
        : ([[844, 0]] as const)) {
        if (phone) {
          await keyboard(page, height, top);
          await expect(sheet).toHaveCSS("height", `${height - 16}px`);
          await expect
            .poll(() => sheet.evaluate((el) => el.getBoundingClientRect().top))
            .toBe(top + 16);
          await expect(sheet.getByRole("tablist")).toHaveCount(
            height < 320 ? 0 : 1,
          );
        }
        await checkFit(page, top, top + height);
        await expect
          .poll(() => menu.evaluate((el) => el.getBoundingClientRect().top))
          .toBeGreaterThan(
            await note.evaluate((el) => el.getBoundingClientRect().bottom),
          );
        await expect
          .poll(() => menu.evaluate((el) => el.clientHeight))
          .toBeGreaterThanOrEqual(48);
      }
      // Wrapping to the last option scrolls just the picker.
      await expect(
        menu.getByText("@Sam Rivera", { exact: true }),
      ).toBeVisible();
      await expect(
        menu.getByText("@Claude Code", { exact: true }).first(),
      ).toBeVisible();
      const before = await note.boundingBox();
      await note.press("ArrowUp");
      const last = menu.getByRole("option").last();
      await expect(last).toHaveAttribute("aria-selected", "true");
      await expect(last).toBeInViewport({ ratio: 0.95 });
      if (phone)
        expect(await menu.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      expect(await note.boundingBox()).toEqual(before);
      await note.press("ArrowDown");
      await expect(first).toHaveAttribute("aria-selected", "true");
      await expect(first).toBeInViewport({ ratio: 0.95 });
      if (phone) await first.tap();
      else await note.press("Enter");
      await expect(menu).toBeHidden();
      await expect(note).toHaveValue(/^Can you check this, @.+ $/);
      if (phone) {
        await keyboard(page, 844, 0);
        await expect(sheet).toHaveAttribute("data-sheet-height", "full");
        await expect(sheet.getByRole("tablist")).toBeVisible();
      }
      await note.fill("Keep the draft");
      await page
        .locator(".filter-pills")
        .getByRole("button", { name: /^Resolved/ })
        .click();
      await page.getByRole("button", { name: "Close panel" }).click();
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await expect(note).toHaveValue("Keep the draft");
    });

    if (phone) {
      test("a delayed keyboard pan reveals the entire Ask reply on a scrolled page (#5016)", async ({
        page,
      }) => {
        await page.route("https://content.example.com/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><main style="height:300vh">Long article</main>',
          }),
        );
        await page.goto(`${viewer}&deciders=1`);
        const article = page.frameLocator("iframe.oa-vframe").locator("main");
        await article.evaluate(() => window.scrollTo(0, 780));
        await page
          .getByRole("button", { name: /^Comments/ })
          .first()
          .tap();
        const sheet = page.locator("[data-flat-shelf]");
        await expect(sheet).toHaveAttribute("data-sheet-height", "half");
        const thread = sheet.locator("[data-thread]", {
          hasText: "Which hero image goes on the launch post?",
        });
        const reply = thread.getByRole("button", {
          name: "Reply",
          exact: true,
        });
        // Start with the trigger at the foot of the half sheet. No typing or
        // scrolling after the tap: either would hide a missed keyboard update.
        await reply.evaluate((el) => {
          const box = el.closest(".shelf-comments");
          if (!box) throw Error("No comments scroller");
          box.scrollTop +=
            el.getBoundingClientRect().bottom -
            box.getBoundingClientRect().bottom +
            14;
        });
        await reply.tap();
        const field = thread.getByRole("textbox", { name: "Reply" });
        await expect(field).toBeFocused();
        await expect(sheet).toHaveAttribute("data-sheet-height", "full");
        await expect
          .poll(() => sheet.evaluate((el) => el.getAnimations().length))
          .toBe(0);
        await keyboard(page, 360, 140);
        await expect(sheet).toHaveAttribute("data-shelf-keyboard", "short");
        expect(
          await thread.evaluate((el) => el.getBoundingClientRect().height),
        ).toBeGreaterThan(360);
        await expect(reply).toBeInViewport({ ratio: 1 });
        // WebKit can deliver the final scroll notification just before
        // offsetTop settles, with no change in the sheet's size.
        await page.evaluate(() => {
          const vv = window.visualViewport;
          if (!vv) throw Error("No visual viewport");
          vv.dispatchEvent(new Event("scroll"));
          Object.defineProperty(vv, "offsetTop", {
            configurable: true,
            value: 50,
          });
        });
        await expect
          .poll(() => sheet.evaluate((el) => el.getBoundingClientRect().bottom))
          .toBe(410);
        await expect(field).toBeFocused();
        await expect(reply).toBeInViewport({ ratio: 1 });
        await expect(thread.locator("[data-oa-composer]")).toBeInViewport({
          ratio: 1,
        });
        const actions = await thread.locator("[data-oa-actions]").boundingBox();
        if (!actions) throw Error("No reply actions");
        expect(actions.y + actions.height).toBeLessThanOrEqual(410);
        expect(await article.evaluate(() => window.scrollY)).toBe(780);
      });

      test("the keyboard leaves a partially scrolled note and a growing Ask reply usable", async ({
        page,
      }) => {
        await page.goto(`${url}&deciders=1`);
        const field = composer(page);
        const note = field.getByRole("textbox");
        const tab = page.locator(".shelf-comments");
        await expect(note).toBeInViewport({ ratio: 1 });
        await tab.evaluate((box) => {
          box.scrollTop = 80;
        });
        const bounds = await note.boundingBox();
        if (!bounds) throw Error("No note");
        await page.touchscreen.tap(
          bounds.x + 20,
          bounds.y + bounds.height - 15,
        );
        await expect(note).toBeFocused();
        await keyboard(page, 360, 120);
        await expect(page.locator("[data-flat-shelf]")).toHaveAttribute(
          "data-shelf-keyboard",
          "short",
        );
        await expect(note).toBeInViewport({ ratio: 1 });
        await expect(comment(field)).toBeInViewport({ ratio: 1 });
        await note.pressSequentially("Cover @");
        await expect(note).toBeInViewport({ ratio: 1 });
        await expect(
          page.getByRole("listbox").getByRole("option").first(),
        ).toBeInViewport({
          ratio: 1,
        });
        await note.press("Escape");
        await note.fill("");
        await note.blur();
        await keyboard(page, 844, 0);
        const thread = page.locator("[data-thread]", {
          hasText: "Which hero image goes on the launch post?",
        });
        const replyButton = thread.getByRole("button", {
          name: "Reply",
          exact: true,
        });
        await replyButton.tap();
        const reply = thread.getByRole("textbox", { name: "Reply" });
        await expect(reply).toBeFocused();
        await keyboard(page, 360, 120);
        await reply.fill("More on the second option.\n".repeat(10));
        await expect(reply).toBeInViewport({ ratio: 1 });
        await expect(replyButton).toBeInViewport({ ratio: 1 });
        await reply.fill("Thread @");
        await expect(
          page.getByRole("listbox").getByRole("option").first(),
        ).toBeInViewport({
          ratio: 1,
        });
      });
    }

    test("an empty note can open the file chooser and stays open for a picture or a refusal", async ({
      page,
    }) => {
      await page.goto(url);
      const field = composer(page);
      const note = field.getByRole("textbox");
      if (phone) await note.tap();
      else await note.click();
      const attach = field.locator("[data-attach-picture]");
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }),
        phone ? attach.tap() : attach.click(),
      ]);
      const png = await page.evaluate(
        () => document.createElement("canvas").toDataURL().split(",")[1],
      );
      await chooser.setFiles({
        name: "only.png",
        mimeType: "image/png",
        buffer: Buffer.from(png ?? "", "base64"),
      });
      await note.focus();
      await note.blur();
      await expect(comment(field)).toBeEnabled();
      await expect(field.locator('[data-attached-picture="done"]')).toHaveCount(
        1,
      );
      await field
        .getByRole("button", { name: "Remove picture only.png" })
        .click();
      await note.focus();
      await note.blur();
      await expect(field).toHaveAttribute("data-collapsed", "");
      await note.focus();
      await field.locator("[data-attach-input]").setInputFiles({
        name: "wrong.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Not a picture"),
      });
      await note.blur();
      await expect(field.locator("[data-picture-note]")).toBeVisible();
      await expect(comment(field)).toBeDisabled();
    });

    test("the top field and an Ask reply keep independent recipients, text and square previews", async ({
      page,
    }) => {
      await page.goto(`${url}&deciders=1`);
      const field = composer(page);
      const note = field.getByRole("textbox");
      await note.focus();
      const trigger = field.locator("[data-notify-trigger]");
      if (phone) await trigger.tap();
      else await trigger.click();
      const recipient = page.getByRole("menuitemcheckbox", {
        name: /OA Design/,
      });
      await expect(recipient).toBeChecked();
      await recipient.click();
      await page.keyboard.press("Escape");
      await note.fill("Cover draft");
      await expect(trigger).toHaveAccessibleName("No one is notified");
      const data = await page.evaluate(
        () => document.createElement("canvas").toDataURL().split(",")[1],
      );
      const picture = (name: string) => ({
        name,
        mimeType: "image/png",
        buffer: Buffer.from(data ?? "", "base64"),
      });
      const preview = async (card: Locator, name: string) => {
        await card
          .locator("[data-attach-input]")
          .setInputFiles([picture("one.png"), picture(name)]);
        const tiles = card.locator('[data-attached-picture="done"]');
        await expect(tiles).toHaveCount(2);
        await expect(tiles.first()).toHaveCSS("width", "56px");
        await expect(tiles.first()).toHaveCSS("height", "56px");
        const second = card.getByRole("button", { name: "Picture 2 of 2" });
        if (phone) await second.tap();
        else await second.click();
        const dialog = page.locator("[data-lightbox]");
        await expect(dialog.getByRole("img", { name })).toBeVisible();
        await expect(
          dialog.getByRole("link", { name: "Open original" }),
        ).toHaveAttribute("href", /^blob:/);
        if (phone) {
          // Only one set of arrows as they move between the caption and the sides.
          const previous = dialog.getByRole("button", {
            name: "Previous picture",
          });
          const next = dialog.getByRole("button", { name: "Next picture" });
          for (const w of [600, 601, width]) {
            await page.setViewportSize({ width: w, height: 844 });
            await expect(previous).toHaveCount(1);
            await expect(next).toHaveCount(1);
          }
          await previous.tap();
        } else await page.keyboard.press("ArrowLeft");
        await expect(
          dialog.getByRole("img", { name: "one.png" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        const remove = card.getByRole("button", {
          name: "Remove picture one.png",
        });
        if (phone) await remove.tap();
        else await remove.click();
        await expect(tiles).toHaveCount(1);
        await expect(dialog).toHaveCount(0);
        await expect(
          card.getByRole("button", { name: `Remove picture ${name}` }),
        ).toBeVisible();
      };
      await preview(field, "cover.png");
      const thread = page.locator("[data-thread]", {
        hasText: "Which hero image goes on the launch post?",
      });
      await thread.getByRole("button", { name: "Reply", exact: true }).click();
      const reply = thread.getByRole("textbox", { name: "Reply" });
      await expect(reply).toBeFocused();
      if (phone) await expect(reply).toHaveCSS("font-size", "16px");
      await expect(reply).toHaveValue("");
      await reply.fill("Thread draft @");
      await page
        .getByRole("listbox")
        .getByRole("option", { name: /^@Sam Rivera/ })
        .first()
        .click();
      await expect(reply).toHaveValue("Thread draft @Sam Rivera ");
      await expect(
        thread.locator("[data-notify-trigger]"),
      ).toHaveAccessibleName("Who is notified");
      await preview(thread, "reply.png");
      await expect(note).toHaveValue("Cover draft");
      await expect(trigger).toHaveAccessibleName("No one is notified");
      await expect(
        field.getByRole("button", { name: "Remove picture cover.png" }),
      ).toBeVisible();
      await expect(field.locator("[data-attached-picture]")).toHaveCount(1);
      await expect(reply).toHaveValue("Thread draft @Sam Rivera ");
    });

    test("Resolve and Reply stay on the right through selection, countdown and confirmation", async ({
      page,
    }) => {
      await page.clock.install({ time: new Date("2026-12-13T10:00:00Z") });
      await page.goto(`${url}&deciders=1`);
      const thread = page.locator("[data-thread]", {
        hasText: "Which hero image goes on the launch post?",
      });
      const btn = (name: string) =>
        thread.getByRole("button", { name, exact: true });
      const choice = thread.locator('[data-option="b"]');
      await expect(choice).toBeVisible();
      if (phone) await page.locator("[data-sheet-handle]").click();
      await page.evaluate(() => document.fonts.ready);
      const actions = async () => {
        const [card, resolve, reply] = await Promise.all([
          thread.boundingBox(),
          btn("Resolve").boundingBox(),
          btn("Reply").boundingBox(),
        ]);
        if (!card || !resolve || !reply) throw Error("Missing thread actions");
        expect(resolve.y).toBe(reply.y);
        expect(resolve.x + resolve.width).toBeLessThan(reply.x);
        expect(card.x + card.width - reply.x - reply.width).toBeLessThan(16);
        return [resolve.x, reply.x];
      };
      await page.clock.pauseAt(new Date("2026-12-13T10:02:00Z"));
      const before = await actions();
      await choice.click();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      await expect(thread).toContainText("Sending in 5s");
      expect(await actions()).toEqual(before);
      await page.clock.fastForward(4000);
      await expect(thread).toContainText("Sending in 1s");
      expect(await actions()).toEqual(before);
      await page.clock.resume();
      await btn("Send now").click();
      await expect(btn("Unsend")).toBeVisible();
      expect(await actions()).toEqual(before);
    });

    test("retries uploads and posts with the same draft and opt-out, then reveals the new thread in All", async ({
      page,
    }) => {
      await page.addInitScript((id) => {
        const fetch = window.fetch.bind(window);
        const release = new Promise((resolve) =>
          window.addEventListener("fail-post", resolve, { once: true }),
        );
        let fail = true;
        window.fetch = async (input, init) => {
          const path = new URL(
            input instanceof Request ? input.url : String(input),
            location.href,
          ).pathname;
          if (
            fail &&
            path === `/api/v1/artifacts/${id}/comments` &&
            (input instanceof Request ? input.method : init?.method) === "POST"
          ) {
            fail = false;
            await release;
            return Response.json(
              { error: { code: "internal_error", message: "Try again" } },
              { status: 500 },
            );
          }
          return fetch(input, init);
        };
      }, id);
      await page.goto(`${url}&picfail=1`);
      const field = composer(page);
      const note = field.getByRole("textbox");
      const text = "Show renewals separately";
      await page.getByRole("button", { name: /^Resolved/ }).click();
      await note.fill(text);
      if (phone) await keyboard(page, 460, 0);
      const chip = field.locator("[data-notify-trigger]");
      await chip.click();
      await page.getByRole("menuitemcheckbox", { name: /OA Design/ }).click();
      await page.keyboard.press("Escape");
      const data = await page.evaluate(
        () => document.createElement("canvas").toDataURL().split(",")[1],
      );
      await field.locator("[data-attach-input]").setInputFiles({
        name: `${"renewals".repeat(15)}.png`,
        mimeType: "image/png",
        buffer: Buffer.from(data ?? "", "base64"),
      });
      const retry = field.getByRole("button", { name: "Try again" });
      await expect(retry).toBeInViewport({ ratio: 1 });
      expect(
        await retry.evaluate((el) => el.getBoundingClientRect().bottom),
      ).toBeLessThanOrEqual(
        await field
          .locator("[data-oa-actions]")
          .evaluate((el) => el.getBoundingClientRect().top),
      );
      await checkFit(page, 0, phone ? 460 : 844);
      await retry.click();
      const picture = field.locator('[data-attached-picture="done"]');
      await expect(picture).toBeVisible();
      if (phone) {
        await note.fill(`${text} @`);
        const first = page.getByRole("listbox").getByRole("option").first();
        await expect(first).toBeVisible();
        for (const height of [360, 320, 300]) {
          await keyboard(page, height, 120);
          await expect(first).toBeInViewport({ ratio: 1 });
          await expect
            .poll(() =>
              first.evaluate((el) => el.getBoundingClientRect().bottom),
            )
            .toBeLessThanOrEqual(120 + height);
        }
        await keyboard(page, 460, 0);
        await checkFit(page, 0, 460);
        await note.press("Escape");
        await note.fill(text);
      }
      await comment(field).click();
      await expect(note).not.toBeEditable();
      await expect(comment(field)).toBeDisabled();
      await expect(chip).toBeDisabled();
      await expect(field.locator("[data-attach-picture]")).toBeDisabled();
      await expect(
        picture.getByRole("button", { name: /^Remove/ }),
      ).toBeDisabled();
      await page.evaluate(() => window.dispatchEvent(new Event("fail-post")));
      await expect(field.getByRole("alert")).toHaveText(
        "Couldn't post your comment. Try again.",
      );
      await expect(note).toBeEditable();
      await expect(note).toHaveValue(text);
      await expect(picture).toBeVisible();
      await expect(chip).toHaveAccessibleName("No one is notified");
      await checkFit(page, 0, phone ? 460 : 844);
      const request = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === `/api/v1/artifacts/${id}/comments`,
      );
      await comment(field).click();
      expect((await request).postDataJSON()).toMatchObject({
        body: text,
        notifyPageAgent: false,
        pictures: [{ pictureId: expect.any(String) }],
      });
      await expect(note).toHaveValue("");
      await expect(picture).toHaveCount(0);
      await note.focus();
      await expect(chip).toHaveAccessibleName("Who is notified");
      await expect(
        page.locator(".filter-pills").getByRole("button", { name: /^All/ }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.locator(".shelf-threads [data-thread]").first(),
      ).toContainText(text);
    });
  });
}
