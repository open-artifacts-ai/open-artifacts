// #6003: in short windows (1280x600, 390x500, phone landscape), keep the
// Library @Assistant header and message box pinned in view while only the
// conversation (.oa-lib-trail) scrolls and the border stays around the panel.
// Fall back to scrolling the inner panel body (.oa-lib-body) only in
// ultra-short windows too short for header + message box together, keeping
// .oa-lib-panel::after stationary around the frame, while preserving #5709's
// phone keyboard handling.
import { expect, type Page, test } from "@playwright/test";

const FLAG_OFF = "flags=agents.hosted_ai,slides.enabled";
const FLAG_ON = "flags=agents.hosted_ai,ai.library_thread,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;
const SHORT_VIEWPORTS = [
  { name: "1280x600", width: 1280, height: 600, hasTouch: false },
  { name: "390x500", width: 390, height: 500, hasTouch: true },
  { name: "844x390-landscape", width: 844, height: 390, hasTouch: true },
  { name: "667x375-landscape", width: 667, height: 375, hasTouch: true },
] as const;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

async function settleAnimations(page: Page) {
  await dialog(page).evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.finished)),
  );
}

async function openPanel(page: Page, url: string) {
  await page.goto(url);
  await pill(page).click();
  await expect(dialog(page)).toBeVisible();
  await settleAnimations(page);
}

async function measureLayout(page: Page) {
  return dialog(page).evaluate((panel) => {
    const body = panel.querySelector(".oa-lib-body");
    const header = panel.querySelector("header");
    const trail = panel.querySelector(".oa-lib-trail");
    const compose = panel.querySelector(".oa-lib-compose");
    const textarea = panel.querySelector(".oa-lib-compose textarea");
    const send = panel.querySelector('.oa-lib-compose button[type="submit"]');
    if (!body || !header || !trail || !compose || !textarea || !send) {
      throw new Error("Missing Assistant panel parts");
    }
    const pr = panel.getBoundingClientRect();
    const hr = header.getBoundingClientRect();
    const tr = trail.getBoundingClientRect();
    const cr = compose.getBoundingClientRect();
    const sr = send.getBoundingClientRect();
    const panelStyle = getComputedStyle(panel);
    const bodyStyle = getComputedStyle(body);
    const afterStyle = getComputedStyle(panel, "::after");
    return {
      panel: {
        top: pr.top,
        bottom: pr.bottom,
        height: pr.height,
        left: pr.left,
        right: pr.right,
        scrollHeight: panel.scrollHeight,
        clientHeight: panel.clientHeight,
        scrollTop: panel.scrollTop,
        overflow: panelStyle.overflow,
        afterContent: afterStyle.content,
      },
      body: {
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
        scrollTop: body.scrollTop,
        overflow: bodyStyle.overflow,
      },
      header: { top: hr.top, bottom: hr.bottom, height: hr.height },
      trail: {
        top: tr.top,
        bottom: tr.bottom,
        height: tr.height,
        scrollHeight: trail.scrollHeight,
        clientHeight: trail.clientHeight,
        scrollTop: trail.scrollTop,
      },
      compose: { top: cr.top, bottom: cr.bottom, height: cr.height },
      send: { top: sr.top, bottom: sr.bottom },
    };
  });
}

async function setVisualViewport(
  page: Page,
  height: number,
  offsetTop: number,
) {
  await page.evaluate(
    ({ height, offsetTop }) => {
      const vv = window.visualViewport;
      if (!vv) throw new Error("No visual viewport");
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

async function seedLongLegacyTurns(page: Page) {
  const input = dialog(page).getByLabel("Prompt");
  for (const q of [
    "Which color for Ask badges?",
    "Which color for Ask badges? (follow-up 1)",
    "Which color for Ask badges? (follow-up 2)",
  ]) {
    await input.fill(q);
    await input.press("Control+Enter");
    await expect(input).toBeVisible();
    await expect(input).toHaveValue("");
  }
}

for (const vp of SHORT_VIEWPORTS) {
  test.describe(`short window ${vp.name}`, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      hasTouch: vp.hasTouch,
    });

    for (const [install, q] of INSTALLS) {
      for (const scheme of ["light", "dark"] as const) {
        test(`thread ON (${install}, ${scheme}): pins header and composer while only trail scrolls`, async ({
          page,
        }) => {
          await page.emulateMedia({ colorScheme: scheme });
          await openPanel(page, `/?${FLAG_ON}&thread=answered${q}`);
          await expect(
            dialog(page).getByText(/October slipped on sign-in/),
          ).toBeVisible();

          const panel = dialog(page);
          await expect(panel.locator("header")).toBeInViewport({ ratio: 1 });
          await expect(panel.getByLabel("Message @Assistant")).toBeInViewport({
            ratio: 1,
          });
          await expect(
            panel.getByRole("button", { name: /^Send/ }),
          ).toBeInViewport({ ratio: 1 });

          const before = await measureLayout(page);
          // Outer panel and inner body stay inside viewport and do not scroll.
          expect(before.panel.top).toBeGreaterThanOrEqual(0);
          expect(before.panel.bottom).toBeLessThanOrEqual(vp.height + 0.5);
          expect(before.panel.left).toBeGreaterThanOrEqual(0);
          expect(before.panel.right).toBeLessThanOrEqual(vp.width + 0.5);
          expect(before.panel.overflow).toBe("visible");
          expect(before.panel.scrollHeight).toBeLessThanOrEqual(
            before.panel.clientHeight + 1,
          );
          expect(before.panel.scrollTop).toBe(0);
          expect(before.panel.afterContent).toBe('""');
          expect(before.body.overflow).toBe("visible");
          expect(before.body.scrollHeight).toBeLessThanOrEqual(
            before.body.clientHeight + 1,
          );

          // Header and composer stay strictly inside the panel bounds.
          expect(before.header.top).toBeGreaterThanOrEqual(
            before.panel.top - 0.5,
          );
          expect(before.compose.bottom).toBeLessThanOrEqual(
            before.panel.bottom + 0.5,
          );
          expect(before.send.bottom).toBeLessThanOrEqual(
            before.panel.bottom + 0.5,
          );

          // Only the conversation trail overflows and scrolls independently.
          expect(before.trail.scrollHeight).toBeGreaterThan(
            before.trail.clientHeight + 10,
          );
          expect(before.trail.scrollTop).toBeGreaterThan(0);

          // Scroll trail to the top: header and composer remain pinned.
          await panel.locator(".oa-lib-trail").evaluate((el) => {
            el.scrollTop = 0;
          });
          const atTop = await measureLayout(page);
          expect(atTop.trail.scrollTop).toBe(0);
          expect(atTop.panel.scrollTop).toBe(0);
          expect(atTop.body.scrollTop).toBe(0);
          expect(Math.abs(atTop.header.top - before.header.top)).toBeLessThan(
            1,
          );
          expect(Math.abs(atTop.compose.top - before.compose.top)).toBeLessThan(
            1,
          );
          expect(Math.abs(atTop.send.bottom - before.send.bottom)).toBeLessThan(
            1,
          );
        });
      }
    }

    for (const scheme of ["light", "dark"] as const) {
      test(`thread OFF (${scheme}, hosted + self-hosted): pins header and composer while only trail scrolls`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: scheme });
        for (const [, q] of INSTALLS) {
          await openPanel(page, `/?${FLAG_OFF}${q}`);
          await seedLongLegacyTurns(page);

          const panel = dialog(page);
          await expect(panel.locator("header")).toBeInViewport({ ratio: 1 });
          await expect(panel.getByLabel("Prompt")).toBeInViewport({ ratio: 1 });
          await expect(
            panel.getByRole("button", { name: /^Send/ }),
          ).toBeInViewport({ ratio: 1 });

          const m = await measureLayout(page);
          expect(m.panel.top).toBeGreaterThanOrEqual(0);
          expect(m.panel.bottom).toBeLessThanOrEqual(vp.height + 0.5);
          expect(m.panel.overflow).toBe("visible");
          expect(m.panel.afterContent).toBe('""');
          expect(m.panel.scrollHeight).toBeLessThanOrEqual(
            m.panel.clientHeight + 1,
          );
          expect(m.body.overflow).toBe("visible");
          expect(m.body.scrollHeight).toBeLessThanOrEqual(
            m.body.clientHeight + 1,
          );
          expect(m.send.bottom).toBeLessThanOrEqual(m.panel.bottom + 0.5);
          expect(m.trail.scrollHeight).toBeGreaterThan(
            m.trail.clientHeight + 10,
          );
        }
      });
    }
  });
}

test.describe("desktop 1280x800 border & height parity", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("preserves the masked ::after border with zero height growth and 16px top on tall drafts", async ({
    page,
  }) => {
    await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=answered`);
    const m = await measureLayout(page);
    expect(m.panel.afterContent).toBe('""');
    expect(m.panel.overflow).toBe("visible");
    // #6078 DoR v2 composer padding (bottom 14->12px, footer top 12->10px) lowers resting height from 702 to 698.
    expect(Math.round(m.panel.height)).toBe(698);

    await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=draft`);
    const tall = await measureLayout(page);
    expect(Math.round(tall.panel.top)).toBe(16);
    expect(tall.panel.overflow).toBe("visible");
  });
});

for (const height of [290, 320] as const) {
  test.describe(`short draft with 5 page chips at 1280x${height}`, () => {
    test.use({ viewport: { width: 1280, height } });

    test("hides .oa-lib-next, keeps chips on a single scrolling row, and keeps composer inside panel", async ({
      page,
    }) => {
      await page.goto(`/?${FLAG_ON}&hosted=solo&thread=draft`);
      await page.getByRole("button", { name: "Select", exact: true }).click();
      const boxes = page.locator(
        'input[type="checkbox"][aria-label^="Select "]',
      );
      await expect(boxes.nth(4)).toBeVisible();
      for (let i = 0; i < 5; i++) {
        await boxes.nth(i).check();
      }
      await pill(page).click();
      const panel = dialog(page);
      await expect(panel).toBeVisible();
      await settleAnimations(page);

      // .oa-lib-next is hidden <= 360px so the composer stays inside the panel.
      await expect(panel.locator(".oa-lib-next")).toBeHidden();
      await expect(panel.locator(".oa-lib-chip")).toHaveCount(5);

      const chipsInfo = await panel.locator(".oa-lib-chips").evaluate((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const chipTops = [...el.querySelectorAll(".oa-lib-chip")].map((c) =>
          Math.round(c.getBoundingClientRect().top),
        );
        return {
          flexWrap: s.flexWrap,
          overflowX: s.overflowX,
          height: r.height,
          singleRow: new Set(chipTops).size === 1,
        };
      });
      expect(chipsInfo.flexWrap).toBe("nowrap");
      expect(chipsInfo.overflowX).toBe("auto");
      expect(chipsInfo.singleRow).toBe(true);
      expect(chipsInfo.height).toBeLessThanOrEqual(30);

      const m = await measureLayout(page);
      expect(m.panel.top).toBeGreaterThanOrEqual(0);
      expect(m.panel.bottom).toBeLessThanOrEqual(height + 0.5);
      expect(m.panel.overflow).toBe("visible");
      expect(m.panel.scrollTop).toBe(0);
      expect(m.compose.bottom).toBeLessThanOrEqual(m.panel.bottom + 0.5);
      expect(m.send.bottom).toBeLessThanOrEqual(m.panel.bottom + 0.5);
      await expect(panel.locator("header")).toBeInViewport({ ratio: 1 });
      await expect(panel.getByLabel("Message @Assistant")).toBeInViewport({
        ratio: 1,
      });
      await expect(panel.getByRole("button", { name: /^Send/ })).toBeInViewport(
        { ratio: 1 },
      );
    });
  });
}

test.describe("hosted model picker at 1280x600", () => {
  test.use({ viewport: { width: 1280, height: 600 } });

  test("opens the model menu without panel clipping", async ({ page }) => {
    await openPanel(page, `/?${FLAG_ON}&hosted=solo`);
    await dialog(page).getByRole("button", { name: /model/i }).click();
    const menu = dialog(page).locator(".oa-ai-mp-menu");
    await expect(menu).toBeVisible();
    await expect(menu).toBeInViewport({ ratio: 1 });
  });
});

for (const vp of [
  { name: "1280x220", width: 1280, height: 220, hasTouch: false },
  { name: "390x200", width: 390, height: 200, hasTouch: true },
] as const) {
  test.describe(`ultra-short fallback ${vp.name}`, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      hasTouch: vp.hasTouch,
    });

    test("scrolls the inner body while keeping .oa-lib-panel::after stationary", async ({
      page,
    }) => {
      await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=answered`);
      const panel = dialog(page);
      const initial = await measureLayout(page);

      // Outer panel stays stationary so ::after never moves with scrolled content.
      expect(initial.panel.overflow).toBe("visible");
      expect(initial.panel.scrollTop).toBe(0);
      expect(initial.panel.afterContent).toBe('""');

      // Inner body scrolls and opens at the bottom so composer + Send are in view.
      expect(initial.body.overflow).toBe("auto");
      expect(initial.body.scrollHeight).toBeGreaterThan(
        initial.body.clientHeight + 10,
      );
      expect(initial.body.scrollTop).toBeGreaterThan(0);
      await expect(panel.getByLabel("Message @Assistant")).toBeInViewport({
        ratio: 1,
      });
      await expect(panel.getByRole("button", { name: /^Send/ })).toBeInViewport(
        { ratio: 1 },
      );

      // Scrolling inner body to top reaches the header cleanly while panel stays fixed.
      await panel.locator(".oa-lib-body").evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(panel.locator("header")).toBeInViewport({ ratio: 1 });
      const atTop = await measureLayout(page);
      expect(atTop.panel.scrollTop).toBe(0);
    });
  });
}

test.describe("phone keyboard with ai.library_thread ON", () => {
  test("390x844 keeps header and composer pinned above the keyboard while trail scrolls", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install({ time: new Date("2026-12-26T12:00:00Z") });
    await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=answered`);
    await page.clock.runFor(1000);

    await setVisualViewport(page, 440, 0);
    await page.clock.runFor(700);

    const panel = dialog(page);
    await expect(panel).toHaveAttribute("data-keyboard", /.*/);
    const m = await measureLayout(page);
    expect(m.panel.top).toBeGreaterThanOrEqual(0);
    expect(m.panel.bottom).toBeLessThanOrEqual(440);
    expect(m.panel.overflow).toBe("visible");
    expect(m.panel.scrollTop).toBe(0);
    expect(m.header.top).toBeGreaterThanOrEqual(0);
    expect(m.send.bottom).toBeLessThanOrEqual(440 - 54 + 0.5);
    expect(m.body.scrollHeight).toBeLessThanOrEqual(m.body.clientHeight + 1);
    expect(m.trail.scrollHeight).toBeGreaterThan(m.trail.clientHeight + 10);
  });

  test("844x390 landscape with keyboard scrolls inner body to the focused composer", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.clock.install({ time: new Date("2026-12-26T12:00:00Z") });
    await openPanel(page, `/?${FLAG_ON}&hosted=solo&thread=answered`);
    await page.clock.runFor(1000);

    await setVisualViewport(page, 200, 0);
    await page.clock.runFor(700);

    const panel = dialog(page);
    await expect(panel).toHaveAttribute("data-keyboard", /.*/);
    await expect
      .poll(async () => {
        const m = await measureLayout(page);
        return (
          m.panel.scrollTop === 0 &&
          m.panel.overflow === "visible" &&
          m.compose.top >= 0 &&
          m.send.bottom <= 200
        );
      })
      .toBe(true);
    const input = panel.getByLabel("Message @Assistant");
    await input.pressSequentially("Landscape thread reply");
    await expect(input).toHaveValue("Landscape thread reply");
  });
});
