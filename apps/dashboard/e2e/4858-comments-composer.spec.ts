import { expect, type Page, test } from "@playwright/test";

const id = "Cd5fGhJkLm6nPqRs";
const url = `/a/${id}?mock=agents&pageagent=own&panel=open&tab=comments&flags=viewer.top_nav_v2${process.env.HOSTED === "1" ? "&hosted=1" : ""}`;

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
          ".shelf-write, .shelf-field, .shelf-field textarea, .shelf-field [data-oa-actions], .shelf-field [role=listbox]",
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
  test.describe(`whole-page shelf note at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: phone });
    test("always open above threads, grows, and keeps the picker below the toolbar", async ({
      page,
    }) => {
      await page.goto(url);
      const note = page.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      const mention = page.getByRole("button", {
        name: "Mention a person or agent",
      });
      const post = page.getByRole("button", { name: "Post", exact: true });
      const sheet = page.locator("[data-flat-shelf][data-sheet-height]");
      if (phone)
        await expect(sheet).toHaveAttribute("data-sheet-height", "half");
      else await expect(page.locator("[data-sheet-handle]")).toHaveCount(0);
      await expect(note).toHaveCSS("height", "84px");
      await expect(note).toHaveCSS("font-size", phone ? "16px" : "14px");
      await expect(post).toBeDisabled();
      await expect(mention).toBeVisible();
      await expect(
        page.locator(".shelf-write [data-attach-picture]"),
      ).toBeVisible();
      await expect(page.locator(".shelf-notify")).toBeVisible();
      const filters = page.locator(".filter-pills");
      const y = await note.evaluate((el) => el.getBoundingClientRect().top);
      expect(y).toBeGreaterThan(
        await filters.evaluate((el) => el.getBoundingClientRect().bottom),
      );
      await note.focus();
      if (phone)
        await expect(sheet).toHaveAttribute("data-sheet-height", "full");
      await note.blur();
      await expect(note).toHaveCSS("height", "84px");
      await note.fill("a line\n".repeat(12));
      await expect(note).toHaveCSS("height", phone ? "160px" : "172px");
      if (phone) {
        await keyboard(page, 460, 0);
        await expect(note).toHaveCSS("height", "106px");
        await expect(post).toHaveCSS("height", "44px");
      }
      await checkFit(page, 0, phone ? 460 : 844);
      await note.fill("Can you check this,");
      await mention.click();
      await expect(note).toHaveValue("Can you check this, @");
      const menu = page.getByRole("listbox");
      const first = menu.getByRole("option").first();
      await expect(first).toBeVisible();
      await expect
        .poll(() => first.evaluate((el) => el.clientHeight))
        .toBeGreaterThanOrEqual(phone ? 48 : 46);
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
            await post.evaluate((el) => el.getBoundingClientRect().bottom),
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
        menu.getByText("Claude Code", { exact: true }).first(),
      ).toBeVisible();
      const before = await note.boundingBox();
      await note.press("ArrowUp");
      const last = menu.getByRole("option").last();
      await expect(last).toHaveAttribute("aria-selected", "true");
      await expect(last).toBeInViewport({ ratio: 0.95 });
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
      await filters.getByRole("button", { name: /^Resolved/ }).click();
      await page.getByRole("button", { name: "Close panel" }).click();
      await page
        .getByRole("button", { name: /^Comments/ })
        .first()
        .click();
      await expect(note).toHaveValue("Keep the draft");
    });

    test("retries uploads and posts with the same draft and opt-out, then reveals the new thread in All", async ({
      page,
    }) => {
      await page.addInitScript((id) => {
        const fetch = window.fetch.bind(window);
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
            return Response.json(
              { error: { code: "internal_error", message: "Try again" } },
              { status: 500 },
            );
          }
          return fetch(input, init);
        };
      }, id);
      await page.goto(`${url}&picfail=1`);
      const field = page.locator(".shelf-field");
      const note = field.getByRole("textbox");
      const text = "Show renewals separately";
      await page.getByRole("button", { name: /^Resolved/ }).click();
      await note.fill(text);
      if (phone) await keyboard(page, 460, 0);
      const chip = field.locator(".shelf-notify");
      await chip.click();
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
        const first = field.getByRole("option").first();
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
      await field.getByRole("button", { name: "Post", exact: true }).click();
      await expect(field.getByRole("alert")).toHaveText(
        "Couldn’t post. Your draft is still here.",
      );
      await expect(note).toHaveValue(text);
      await expect(picture).toBeVisible();
      await expect(chip).toHaveAttribute("aria-pressed", "false");
      await checkFit(page, 0, phone ? 460 : 844);
      const request = page.waitForRequest(
        (r) =>
          r.method() === "POST" &&
          new URL(r.url()).pathname === `/api/v1/artifacts/${id}/comments`,
      );
      await field.getByRole("button", { name: "Retry", exact: true }).click();
      expect((await request).postDataJSON()).toMatchObject({
        body: text,
        notifyPageAgent: false,
        pictures: [{ pictureId: expect.any(String) }],
      });
      await expect(note).toHaveValue("");
      await expect(picture).toHaveCount(0);
      await expect(chip).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.locator(".filter-pills").getByRole("button", { name: /^All/ }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.locator(".shelf-threads [data-thread]").first(),
      ).toContainText(text);
    });
  });
}
