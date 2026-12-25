// #5793: owner/publisher face and live presence faces share 24x24px dimensions
// and vertical centerline in the 36px header bar on both mobile (390px) and
// desktop (1280px), in light/dark and self-hosted/hosted modes. The editing
// highlight sits on the 24px face (1px surface gap + 1px accent ring = 28px
// outer diameter, clearing the divider by 3.5px), keyboard focus stays distinct
// and inside the bar, and profile popover row faces remain 28px.
import { expect, type Page, test } from "@playwright/test";

type Events = {
  emitPresence(id: string, viewers: unknown[]): number;
  presenceYou?: () => string;
};

const ARTIFACT_ID = "Cd5fGhJkLm6nPqRs";

const person = (i: number, extra: Record<string, unknown> = {}) => ({
  key: String(i).padStart(16, "0"),
  kind: "person",
  name: `Visitor ${i}`,
  color: i,
  named: true,
  ...extra,
});

const editingAgent = {
  key: String(1).padStart(16, "0"),
  kind: "agent",
  name: "Giraffe Agent",
  color: 1,
  named: true,
  agent: {
    animal: { id: "giraffe", color: 1 },
    linked: true,
    owner: "Leo",
    state: "editing",
  },
};

const viewers = [
  person(0),
  editingAgent,
  person(2, { name: "Maya Chen", color: 3 }),
  person(3, { name: "Sam Rivera", color: 4 }),
  person(4, { name: "Alex Kim", color: 5 }),
  person(5, { name: "Priya Nair", color: 2 }),
];

async function openWithPresence(
  page: Page,
  mode: "self-hosted" | "hosted",
  theme: "light" | "dark",
) {
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((me) => {
    let events: Events | undefined;
    Object.defineProperty(window, "__oaEvents", {
      get: () => events,
      set: (next: Events) => {
        next.presenceYou = () => me;
        events = next;
      },
    });
  }, person(0).key);

  const query =
    mode === "hosted"
      ? "hosted=1&flags=artifacts.viewer_presence"
      : "flags=artifacts.viewer_presence";
  await page.goto(`/a/${ARTIFACT_ID}?${query}`);

  await expect(async () => {
    await page.evaluate(
      ({ id, list }) =>
        (window as unknown as { __oaEvents?: Events }).__oaEvents?.emitPresence(
          id,
          list,
        ),
      { id: ARTIFACT_ID, list: viewers },
    );
    await expect(page.locator(".vp-group [data-editing]")).toBeVisible({
      timeout: 500,
    });
  }).toPass();
}

async function measureHeaderFaces(
  page: Page,
  barSel: string,
  ownerSel: string,
) {
  return page.evaluate(
    ({ barSel, ownerSel }) => {
      const parseShadowSpread = (shadow: string) => {
        if (!shadow || shadow === "none") return 0;
        let max = 0;
        for (const part of shadow.split(/,(?![^(]*\))/)) {
          const cleaned = part
            .replace(
              /rgba?\([^)]*\)|hsla?\([^)]*\)|oklch\([^)]*\)|color\([^)]*\)/g,
              "",
            )
            .trim();
          const nums = cleaned.match(/-?\d*\.?\d+px/g);
          if (nums && nums.length >= 4) {
            max = Math.max(max, Number.parseFloat(nums[3]));
          }
        }
        return max;
      };
      const extents = (el: Element) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const spread = parseShadowSpread(cs.boxShadow);
        const outline =
          cs.outlineStyle !== "none"
            ? Number.parseFloat(cs.outlineWidth) +
              Number.parseFloat(cs.outlineOffset)
            : 0;
        const extra = Math.max(spread, outline, 0);
        return {
          w: r.width,
          h: r.height,
          centerY: r.top + r.height / 2,
          spread,
          outlineStyle: cs.outlineStyle,
          outlineWidth: Number.parseFloat(cs.outlineWidth) || 0,
          outlineOffset: Number.parseFloat(cs.outlineOffset) || 0,
          outerTop: r.top - extra,
          outerBottom: r.bottom + extra,
        };
      };

      const bar = document.querySelector(barSel);
      const ownerEl = document.querySelector(ownerSel);
      const btnEl = document.querySelector(".vp-group > button[data-editing]");
      const faceEl = btnEl?.querySelector(
        ":scope > .vp-face, :scope > [data-avatar='agent']",
      );
      if (!bar || !ownerEl || !btnEl || !faceEl) {
        throw new Error("Missing expected header face elements");
      }

      const barRect = bar.getBoundingClientRect();
      const borderB =
        Number.parseFloat(getComputedStyle(bar).borderBottomWidth) || 0;
      const innerBottom = barRect.bottom - borderB;

      const owner = extents(ownerEl);
      const btn = extents(btnEl);
      const face = extents(faceEl);
      const plusBtnEl = document.querySelector(".vp-group > button.vp-plus");
      const plusFaceEl = plusBtnEl?.querySelector(":scope > .vp-plus-face");
      if (!plusBtnEl || !plusFaceEl) {
        throw new Error("Missing expected +N overflow pill elements");
      }
      const plusBtn = extents(plusBtnEl);
      const plusFace = extents(plusFaceEl);
      const allFaces = Array.from(
        document.querySelectorAll<HTMLElement>(
          ".vp-group > button > :is(.vp-face, [data-avatar='agent'])",
        ),
      ).map((el) => {
        const r = el.getBoundingClientRect();
        return { w: r.width, h: r.height, centerY: r.top + r.height / 2 };
      });
      const outerTop = Math.min(btn.outerTop, face.outerTop);
      const outerBottom = Math.max(btn.outerBottom, face.outerBottom);

      return {
        owner,
        btn,
        face,
        plusBtn,
        plusFace,
        allFaces,
        ringTopClearance: outerTop - barRect.top,
        ringBottomClearance: innerBottom - outerBottom,
        docScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      };
    },
    { barSel, ownerSel },
  );
}

for (const mode of ["self-hosted", "hosted"] as const) {
  for (const [label, width, height, hasTouch] of [
    ["mobile 390px", 390, 844, true],
    ["desktop 1280px", 1280, 800, false],
  ] as const) {
    test.describe(`${mode} ${label}`, () => {
      test.use({ viewport: { width, height }, hasTouch });

      for (const theme of ["light", "dark"] as const) {
        test(`owner and live faces match 24px and ring clears divider (${theme})`, async ({
          page,
        }) => {
          await openWithPresence(page, mode, theme);

          const isMobile = width <= 600;
          const barSel = isMobile
            ? "[data-topnav-mobile] .mob-row:first-child"
            : "[data-topnav-bar1]";
          const ownerSel = isMobile
            ? '[data-topnav-mobile] button[aria-label^="Published by"]'
            : '[data-topnav-bar1] [data-slot="avatar"]';
          await expect(page.locator(ownerSel).first()).toBeVisible();

          const m = await measureHeaderFaces(page, barSel, ownerSel);

          // Owner and all visible live faces are 24x24px on the same centerline.
          expect(m.owner.w).toBe(24);
          expect(m.owner.h).toBe(24);
          expect(m.face.w).toBe(24);
          expect(m.face.h).toBe(24);
          expect(
            Math.abs(m.face.centerY - m.owner.centerY),
          ).toBeLessThanOrEqual(0.5);
          for (const f of m.allFaces) {
            expect(f.w).toBe(24);
            expect(f.h).toBe(24);
            expect(Math.abs(f.centerY - m.owner.centerY)).toBeLessThanOrEqual(
              0.5,
            );
          }

          // Existing 28px presence button hit area is preserved.
          expect(m.btn.w).toBe(28);
          expect(m.btn.h).toBe(28);

          // +N overflow pill matches the 24px face height and centerline
          // while preserving its 28px hit area.
          expect(m.plusBtn.h).toBe(28);
          expect(m.plusBtn.w).toBeGreaterThanOrEqual(28);
          expect(m.plusFace.h).toBe(24);
          expect(
            Math.abs(m.plusFace.centerY - m.owner.centerY),
          ).toBeLessThanOrEqual(0.5);

          // Editing ring sits on the face (2px max spread -> 28px outer),
          // not on the button, clearing the 36px row divider by 3.5px.
          expect(m.btn.spread).toBe(0);
          expect(m.face.spread).toBe(2);
          expect(m.ringTopClearance).toBeCloseTo(3.5, 1);
          expect(m.ringBottomClearance).toBeCloseTo(3.5, 1);

          // No horizontal overflow.
          expect(m.docScrollWidth).toBeLessThanOrEqual(m.viewportWidth);

          // Keyboard focus stays distinct from the editing ring and clears divider.
          if (mode === "self-hosted" && theme === "light") {
            await page.keyboard.press("Tab");
            await page.locator(".vp-group > button[data-editing]").focus();
            const focused = await measureHeaderFaces(page, barSel, ownerSel);
            expect(focused.face.spread).toBe(2);
            expect(focused.btn.outlineStyle).toBe("solid");
            expect(focused.btn.outlineWidth).toBe(2);
            expect(focused.btn.outlineOffset).toBe(0);
            expect(focused.ringTopClearance).toBeCloseTo(1.5, 1);
            expect(focused.ringBottomClearance).toBeCloseTo(1.5, 1);

            // Profile roster popover rows keep 28x28px faces.
            await page
              .locator('.vp-group > button[data-viewer="more"]')
              .click();
            const popoverFace = page
              .locator('.vp-panel .vp-row [data-avatar="agent"]')
              .first();
            await expect(popoverFace).toBeVisible();
            const pBox = await popoverFace.boundingBox();
            expect(pBox?.width).toBe(28);
            expect(pBox?.height).toBe(28);
          }
        });
      }
    });
  }
}
