// #5688: the viewer popover opens over the artifact's sandboxed iframe, whose
// clicks never reach the parent document. One click or tap there must dismiss
// it, and must not reach the artifact.
import { expect, type Page, test } from "@playwright/test";

type Events = {
  emitPresence(id: string, viewers: unknown[]): number;
  presenceYou?: () => string;
};

const person = (i: number) => ({
  key: String(i).padStart(16, "0"),
  kind: "person",
  name: `Visitor ${i}`,
  color: i,
  named: true,
});

const open = async (page: Page, theme: "light" | "dark") => {
  await page.emulateMedia({ colorScheme: theme });
  // Presence frames are ignored unless the socket's hello named "you", so set
  // that as the mock assigns its events socket, before the page connects.
  await page.addInitScript((me) => {
    let events: Events;
    Object.defineProperty(window, "__oaEvents", {
      get: () => events,
      set: (next: Events) => {
        next.presenceYou = () => me;
        events = next;
      },
    });
  }, person(0).key);
  await page.goto(
    "/a/Cd5fGhJkLm6nPqRs?flags=artifacts.viewer_presence,viewer.top_nav_v2",
  );
  // The page replaces its socket once /me turns presence on, so send the frame
  // until a socket that takes it has it.
  await expect(async () => {
    await page.evaluate(
      (viewers) =>
        (window as unknown as { __oaEvents: Events }).__oaEvents.emitPresence(
          "Cd5fGhJkLm6nPqRs",
          viewers,
        ),
      [0, 1, 2, 3, 4, 5].map(person),
    );
    await expect(page.locator(".vp-group")).toBeVisible({ timeout: 500 });
  }).toPass();
};

/** Count the presses that reach the artifact's own document. */
const watchArtifact = async (page: Page) => {
  const body = page.locator("iframe").first().contentFrame().locator("body");
  await body.evaluate((el) => {
    el.dataset.presses = "0";
    for (const type of ["pointerdown", "click"])
      el.ownerDocument.addEventListener(
        type,
        () => {
          el.dataset.presses = String(Number(el.dataset.presses) + 1);
        },
        true,
      );
  });
  return body;
};

for (const [name, width, touch] of [
  ["phone", 390, true],
  ["desktop", 1280, false],
] as const) {
  test.describe(name, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: touch });

    for (const theme of ["light", "dark"] as const) {
      test(`one press on the artifact dismisses a pinned viewer popover, ${theme}`, async ({
        page,
        browserName,
      }, info) => {
        await open(page, theme);
        const faces = page.locator(".vp-group");
        const panel = page.locator(".vp-panel");
        const frame = page.locator("iframe").first();
        await expect(frame).toHaveAttribute("sandbox", /allow-scripts/);
        const artifact = await watchArtifact(page);
        const press = async (x: number, y: number) =>
          touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
        const pressOn = async (selector: string) => {
          const box = await faces.locator(selector).first().boundingBox();
          if (!box) throw new Error(`No box for ${selector}`);
          await press(box.x + box.width / 2, box.y + box.height / 2);
        };
        const box = await frame.boundingBox();
        if (!box) throw new Error("No artifact frame");
        const outside = () => press(box.x + 20, box.y + box.height - 40);

        await pressOn("[data-viewer=more]");
        await expect(panel).toBeVisible();
        await page.screenshot({
          path: info.outputPath(`${name}-${theme}-pinned.png`),
        });
        await outside();
        await expect(panel).toHaveCount(0);
        await expect(artifact).toHaveAttribute("data-presses", "0");

        // A popover pinned over a face closes and stays closed. A mouse is left
        // resting on that face, which the layer's removal uncovers; that must
        // not open its hover preview either. Chromium "enters" the face then,
        // so wait for it; WebKit sends nothing to a mouse that has not moved.
        const uncovers = !touch && browserName === "chromium";
        const dismissOn = async (
          selector: string,
          dismiss = () => pressOn(selector),
        ) => {
          const face = faces.locator(selector).first();
          if (uncovers)
            await face.evaluate((el) => {
              delete el.dataset.uncovered;
              el.addEventListener(
                "pointerover",
                () => {
                  el.dataset.uncovered = "true";
                },
                { once: true },
              );
            });
          await dismiss();
          if (uncovers)
            await expect(face).toHaveAttribute("data-uncovered", "true");
          await expect(panel).toHaveCount(0);
        };
        const plus = "[data-viewer=more]";
        const first = "[data-viewer]:not(.vp-plus)";
        for (const [active, pressed] of [
          [plus, plus],
          [first, first],
          [plus, first],
        ] as const) {
          await pressOn(active);
          await expect(panel).toBeVisible();
          await expect(page.locator(".vp-backdrop")).toHaveCount(1);
          await dismissOn(pressed);
        }

        // Escape, on a face the mouse has not dismissed before (a phone shows
        // only one face).
        const other = touch ? first : "[data-viewer]:nth-of-type(2)";
        await pressOn(other);
        await expect(panel).toBeVisible();
        await dismissOn(other, () => page.keyboard.press("Escape"));

        // With nothing pinned, the artifact takes presses again.
        await outside();
        await expect(artifact).not.toHaveAttribute("data-presses", "0");
      });
    }
  });
}

test("a hover preview leaves the artifact clickable", async ({ page }) => {
  await open(page, "light");
  const artifact = await watchArtifact(page);
  await page.locator(".vp-group [data-viewer]").first().hover();
  await expect(page.locator(".vp-panel")).toBeVisible();
  await expect(page.locator(".vp-backdrop")).toHaveCount(0);
  const box = await page.locator("iframe").first().boundingBox();
  if (!box) throw new Error("No artifact frame");
  await page.mouse.click(box.x + 20, box.y + box.height - 40);
  await expect(artifact).not.toHaveAttribute("data-presses", "0");
  await expect(page.locator(".vp-panel")).toHaveCount(0);
});
