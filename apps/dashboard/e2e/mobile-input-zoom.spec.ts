// #3438 / #3448: single-screen e2e check that the live compiled global rule in
// styles.css computes >= 16px on focusable text fields on a phone/touch profile
// without zooming the visual viewport or disabling pinch zoom.
// Multi-screen and selector coverage lives in test/mobile-input-zoom.test.tsx.
import { devices, expect, test } from "@playwright/test";

const { defaultBrowserType: _bt, ...IPHONE } = devices["iPhone 14"];

test.use(IPHONE);

test("iPhone profile keeps pinch zoom enabled and computes >= 16px on focused text fields", async ({
  page,
}) => {
  // One screen that renders both the global SearchBox (formerly 13px) and a
  // Settings field (Instance name, formerly 13px on phone / 14px on tablet).
  await page.goto("/settings/instance");
  const search = page.getByRole("searchbox");
  const instanceName = page.getByLabel("Instance name");
  await expect(search).toBeVisible();
  await expect(instanceName).toBeVisible();

  // Viewport meta must keep pinch zoom enabled.
  const viewportMeta = await page.evaluate(
    () =>
      document
        .querySelector('meta[name="viewport"]')
        ?.getAttribute("content") ?? "",
  );
  expect(viewportMeta).toContain("width=device-width");
  expect(viewportMeta).toContain("initial-scale=1.0");
  expect(viewportMeta).toContain("viewport-fit=cover");
  expect(viewportMeta).not.toMatch(/maximum-scale\s*=/i);
  expect(viewportMeta).not.toMatch(/user-scalable\s*=\s*(no|0)/i);

  const measureFields = () =>
    page.evaluate(() => {
      const NON_TEXT = new Set([
        "hidden",
        "checkbox",
        "radio",
        "file",
        "button",
        "submit",
        "reset",
        "range",
        "color",
        "image",
      ]);
      const results: {
        label: string;
        fontSize: number;
        scaleBefore: number;
        scaleAfter: number;
      }[] = [];
      for (const el of document.querySelectorAll<HTMLElement>(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      )) {
        if (el instanceof HTMLInputElement) {
          const t = (el.getAttribute("type") ?? "text").toLowerCase();
          if (NON_TEXT.has(t) || el.disabled) continue;
        } else if (
          (el instanceof HTMLTextAreaElement ||
            el instanceof HTMLSelectElement) &&
          el.disabled
        ) {
          continue;
        }
        if (el.getAttribute("aria-hidden") === "true" && el.tabIndex < 0)
          continue;
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (
          rect.width === 0 ||
          rect.height === 0 ||
          cs.visibility === "hidden" ||
          cs.display === "none"
        )
          continue;
        const scaleBefore = window.visualViewport?.scale ?? 1;
        el.focus();
        const scaleAfter = window.visualViewport?.scale ?? 1;
        results.push({
          label:
            el.getAttribute("aria-label") ||
            el.getAttribute("placeholder") ||
            el.id ||
            el.tagName.toLowerCase(),
          fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
          scaleBefore,
          scaleAfter,
        });
      }
      return results;
    });

  // Phone touch viewport (390x844): every visible text field >= 16px, scale stays 1.
  const phoneFields = await measureFields();
  expect(phoneFields.length).toBeGreaterThanOrEqual(2);
  for (const f of phoneFields) {
    expect(f.fontSize, `${f.label} at 390px`).toBeGreaterThanOrEqual(16);
    expect(f.scaleAfter, `${f.label} viewport scale`).toBe(1);
  }

  // Same loaded page resized above 767px (coarse pointer tablet width, 0ms):
  // touch-device rule still keeps fields >= 16px over Tailwind md:text-sm.
  await page.setViewportSize({ width: 810, height: 1080 });
  const tabletFields = await measureFields();
  expect(tabletFields.length).toBeGreaterThanOrEqual(2);
  for (const f of tabletFields) {
    expect(f.fontSize, `${f.label} at 810px touch`).toBeGreaterThanOrEqual(16);
    expect(f.scaleAfter, `${f.label} tablet viewport scale`).toBe(1);
  }
});
