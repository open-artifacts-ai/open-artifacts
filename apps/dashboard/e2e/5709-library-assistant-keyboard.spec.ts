// #5709: on a phone the on-screen keyboard shrinks only the visual viewport, so
// the Library Assistant panel has to lift above it and stay inside what is left,
// including while iOS pans the page and snaps back. Zero sleeps.
import { expect, type Page, test } from "@playwright/test";

const ON = "flags=agents.hosted_ai,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;
/** iOS 26 floats an accessory bar over the bottom of the visible area. */
const ACCESSORY = 54;

const pill = (page: Page) =>
  page.getByRole("button", { name: "Open Assistant" }).first();
const dialog = (page: Page) => page.getByRole("dialog");
const prompt = (page: Page) => dialog(page).getByLabel("Prompt");

async function setVisualViewport(
  page: Page,
  height: number,
  offsetTop: number,
  dispatch = true,
) {
  await page.evaluate(
    ({ height, offsetTop, dispatch }) => {
      const vv = window.visualViewport;
      if (!vv) throw Error("No visual viewport");
      Object.defineProperties(vv, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: offsetTop },
      });
      if (dispatch) {
        vv.dispatchEvent(new Event("resize"));
        vv.dispatchEvent(new Event("scroll"));
      }
    },
    { height, offsetTop, dispatch },
  );
}

const box = (page: Page, selector: string) =>
  page.locator(`.oa-lib-panel ${selector}`.trim()).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  });

/**
 * Every part a typist needs lies in the visible area, and the composer also
 * clears the accessory bar at its bottom.
 */
async function expectInside(page: Page, top: number, bottom: number) {
  const parts = [
    "",
    "header",
    ".oa-lib-compose textarea",
    ".oa-lib-compose button[type=submit]",
  ];
  await expect
    .poll(async () => {
      const outside: string[] = [];
      for (const part of parts) {
        const r = await box(page, part);
        const limit = part.includes("compose") ? bottom - ACCESSORY : bottom;
        if (r.top < top - 0.5 || r.bottom > limit + 0.5)
          outside.push(`${part || "panel"} ${r.top}..${r.bottom}`);
      }
      return outside;
    })
    .toEqual([]);
}

async function open(page: Page, q: string) {
  await page.clock.install({ time: new Date("2026-12-23T18:00:00Z") });
  await page.goto(`/?${ON}${q}`);
  await pill(page).click();
  await expect(prompt(page)).toBeFocused();
  await page.clock.runFor(1000);
}

for (const [install, q] of INSTALLS) {
  for (const vp of [
    { width: 390, height: 844, kb: 440 },
    { width: 375, height: 548, kb: 290 },
  ]) {
    test.describe(`${install} keyboard on ${vp.width}x${vp.height}`, () => {
      test.use({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: true,
      });

      test("keeps the composer above the keyboard through a pan and snap-back", async ({
        page,
      }) => {
        await open(page, q);
        // The panel's rise animation scales it; measure once that has ended.
        await dialog(page).evaluate((el) =>
          Promise.all(el.getAnimations().map((a) => a.finished)),
        );
        const rest = await box(page, "");

        // The keyboard opens and iOS pans the page to show the field.
        await setVisualViewport(page, vp.kb, 120);
        await page.clock.runFor(16);
        await expectInside(page, 120, 120 + vp.kb);

        // iOS snaps the pan back without firing another event.
        await setVisualViewport(page, vp.kb, 0, false);
        await page.clock.runFor(700);
        await expectInside(page, 0, vp.kb);
        await prompt(page).pressSequentially("Typed above the keyboard");
        await expect(prompt(page)).toHaveValue("Typed above the keyboard");
        await expect(prompt(page)).toBeFocused();
        await expectInside(page, 0, vp.kb);

        // A later pan snaps back after the settle window has ended, with no
        // event at all: the next keystroke re-reads the viewport.
        await setVisualViewport(page, vp.kb, 120);
        await page.clock.runFor(800);
        await setVisualViewport(page, vp.kb, 0, false);
        await prompt(page).pressSequentially("!");
        await expectInside(page, 0, vp.kb);

        // Closing the keyboard puts the panel back where it was.
        await setVisualViewport(page, vp.height, 0);
        await page.clock.runFor(700);
        await expect
          .poll(() => box(page, ""))
          .toMatchObject({
            bottom: rest.bottom,
          });
      });

      test("does not depend on innerHeight matching the layout viewport", async ({
        page,
      }) => {
        await open(page, q);
        // Safari's toolbar leaves innerHeight 80px short of the fixed box.
        await page.evaluate((height) => {
          Object.defineProperty(window, "innerHeight", {
            configurable: true,
            value: height,
          });
        }, vp.height - 80);
        await setVisualViewport(page, vp.kb, 0);
        await page.clock.runFor(700);
        await expectInside(page, 0, vp.kb);
      });

      test("keeps the newest turn and a follow-up in view", async ({
        page,
      }) => {
        await open(page, q);
        await setVisualViewport(page, vp.kb, 0);
        await page.clock.runFor(700);
        // A starter chip fills the prompt with the keyboard open, after a
        // silent snap-back that no event reported.
        await setVisualViewport(page, vp.kb, 120);
        await page.clock.runFor(800);
        await setVisualViewport(page, vp.kb, 0, false);
        await dialog(page)
          .getByRole("button", { name: "What changed recently?" })
          .click();
        await expect(prompt(page)).toHaveValue("What changed recently?");
        await expect(prompt(page)).toBeFocused();
        await expectInside(page, 0, vp.kb);
        await prompt(page).fill("Which color for Ask badges?");
        await prompt(page).press("Control+Enter");
        await page.clock.runFor(2000);
        await expect(dialog(page).getByText(/Use gold for Ask/)).toBeVisible();
        await expectInside(page, 0, vp.kb);

        // The trail scrolls on its own, down to its last control.
        const trail = page.locator(".oa-lib-trail");
        await trail.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        const last = dialog(page).getByRole("button", {
          name: "Make slides from that",
        });
        await expect(last).toBeInViewport();
        expect((await last.boundingBox())?.y).toBeLessThan(vp.kb - ACCESSORY);
        await expectInside(page, 0, vp.kb);
      });
    });
  }

  test.describe(`${install} short landscape`, () => {
    test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

    test("scrolls the panel to the focused composer", async ({ page }) => {
      await open(page, q);
      await setVisualViewport(page, 200, 0);
      await page.clock.runFor(700);
      await expect
        .poll(async () => {
          const r = await box(page, ".oa-lib-compose textarea");
          return r.top >= 0 && r.bottom <= 200;
        })
        .toBe(true);
      await prompt(page).pressSequentially("Landscape");
      await expect(prompt(page)).toHaveValue("Landscape");
    });
  });
}

test.describe("desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("keeps its place and type size", async ({ page }) => {
    await open(page, "");
    await expect(prompt(page)).toHaveCSS("font-size", "14px");
    await expect(dialog(page)).not.toHaveAttribute("data-keyboard", /.*/);
    await expect(dialog(page)).toHaveCSS("overflow", "visible");
  });
});

test.describe("touch wider than a phone", () => {
  test.use({
    viewport: { width: 1024, height: 768 },
    hasTouch: true,
    isMobile: true,
  });

  test("uses a 16px composer so iOS does not zoom", async ({ page }) => {
    await open(page, "");
    await expect(prompt(page)).toHaveCSS("font-size", "16px");
  });
});
