// #5658: On iOS Safari / standalone PWA (including iOS 26 floating accessory bar),
// tapping Reply on a 1-thread image/pin artifact from a half-height Comments sheet
// with transient visualViewport.offsetTop pan + silent snap-back must lift the
// sheet cleanly above the keyboard with both the textarea and action row
// (WhoIsNotified, Resolve, Reply) visible above the keyboard and accessory pill.
// Zero sleeps.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const HOSTED_QUERY = process.env.HOSTED === "1" ? "&hosted=1" : "";

// Minimal 1x1 PNG data URL for the mocked image artifact.
const ONE_PX_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

async function mockSingleThreadImageArtifact(page: Page) {
  await page.addInitScript(
    ({ id, img }) => {
      const origFetch = window.fetch.bind(window);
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
            {
              ...data,
              format: "image",
              title: "iOS keyboard screenshot",
              currentVersion: 1,
            },
            { status: res.status },
          );
        }
        if (
          method === "GET" &&
          url.pathname === `/api/v1/artifacts/${id}/versions`
        ) {
          const data = (await res.clone().json()) as {
            versions?: Array<Record<string, unknown>>;
          };
          const first = data.versions?.[0] ?? {};
          return Response.json(
            {
              ...data,
              versions: [
                {
                  ...first,
                  version: 1,
                  entry: "shot.png",
                  format: "image",
                  files: [
                    { path: "shot.png", size: 68, contentType: "image/png" },
                  ],
                },
              ],
            },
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
          const base = data.threads[0];
          const onePinThread = base
            ? {
                ...base,
                id: "kPAm3DeXANGoYAgF",
                status: "open",
                anchor: {
                  kind: "pin",
                  version: 1,
                  x: 0.48,
                  y: 0.62,
                  contentHash: null,
                },
              }
            : base;
          return Response.json(
            { ...data, threads: onePinThread ? [onePinThread] : [] },
            { status: res.status },
          );
        }
        if (method === "GET" && url.pathname.endsWith("/shot.png")) {
          const bytes = await (await origFetch(img)).arrayBuffer();
          return new Response(bytes, {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        return res;
      };
    },
    { id: ID, img: ONE_PX_PNG },
  );
}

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

for (const vp of [
  { width: 390, height: 844, kbHeight: 400 },
  { width: 430, height: 932, kbHeight: 430 },
] as const) {
  test.describe(`iOS keyboard snap-back on 1-thread image/pin sheet (${vp.width}x${vp.height})`, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      hasTouch: true,
    });

    test("recovers sheet lift after silent offsetTop snap-back and clears Reply composer + action row above keyboard and iOS 26 accessory bar", async ({
      page,
    }) => {
      await page.clock.install({ time: new Date("2026-12-22T18:00:00Z") });
      await mockSingleThreadImageArtifact(page);
      await page.goto(
        `/a/${ID}?mock=agents&pageagent=own${HOSTED_QUERY}&flags=viewer.top_nav_v2&panel=open&tab=comments`,
      );

      const sheet = page.locator("[data-flat-shelf][data-sheet-height]");
      await expect(sheet).toHaveAttribute("data-sheet-height", "half");
      await expect(
        sheet.getByText("Tap where you want to comment"),
      ).toBeVisible();
      await expect(sheet.locator("[data-thread]")).toHaveCount(1);

      const thread = sheet.locator("[data-thread]").first();
      const replyTrigger = thread.getByRole("button", {
        name: "Reply",
        exact: true,
      });
      await replyTrigger.scrollIntoViewIfNeeded();
      await replyTrigger.tap();

      const replyBox = thread.getByRole("textbox", { name: "Reply" });
      await expect(replyBox).toBeFocused();
      await expect(sheet).toHaveAttribute("data-sheet-height", "full");

      // 1) Simulate iOS opening the keyboard and transiently panning offsetTop by 210px.
      await setVisualViewport(page, vp.kbHeight, 210, true);
      await expect(sheet).toHaveAttribute(
        "data-shelf-keyboard",
        vp.kbHeight < 420 ? "short" : "open",
      );
      await expect
        .poll(() =>
          page.evaluate(() =>
            document.documentElement.style.getPropertyValue("--oa-vv-top"),
          ),
        )
        .toBe("210px");

      // Advance 100ms past the initial 16ms rAF while iOS is still panned.
      await page.clock.runFor(100);
      expect(
        await page.evaluate(() =>
          document.documentElement.style.getPropertyValue("--oa-vv-top"),
        ),
      ).toBe("210px");

      // 2) Simulate iOS snapping offsetTop back to 0 WITHOUT firing a visualViewport event.
      await setVisualViewport(page, vp.kbHeight, 0, false);
      await page.clock.runFor(300);

      const expectedKb = `${vp.height - vp.kbHeight}px`;
      await expect
        .poll(() =>
          page.evaluate(() => ({
            kb: document.documentElement.style.getPropertyValue("--oa-kb"),
            vvTop:
              document.documentElement.style.getPropertyValue("--oa-vv-top"),
          })),
        )
        .toEqual({ kb: expectedKb, vvTop: "0px" });

      // Sheet sits cleanly at [16, kbHeight] above the keyboard.
      await expect
        .poll(() =>
          sheet.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return {
              top: Math.round(r.top),
              bottom: Math.round(r.bottom),
            };
          }),
        )
        .toEqual({ top: 16, bottom: vp.kbHeight });

      // Both the textarea and full action row (WhoIsNotified, Resolve, Reply)
      // stay visible above the keyboard AND clear of iOS 26's ~54px accessory bar.
      const accessoryTop = vp.kbHeight - 54;
      await expect
        .poll(() =>
          thread.evaluate((el, maxBottom) => {
            const box = el.closest(".shelf-comments");
            const field = el.querySelector<HTMLElement>("textarea");
            const actions = el.querySelector<HTMLElement>("[data-oa-actions]");
            const notify = el.querySelector<HTMLElement>(
              "[data-notify-trigger]",
            );
            if (!box || !field || !actions || !notify) return null;
            const br = box.getBoundingClientRect();
            const fr = field.getBoundingClientRect();
            const ar = actions.getBoundingClientRect();
            const nr = notify.getBoundingClientRect();
            return {
              fieldVisible: fr.top >= br.top && fr.bottom <= maxBottom,
              actionsVisible: ar.top >= br.top && ar.bottom <= maxBottom,
              notifyVisible: nr.top >= br.top && nr.bottom <= maxBottom,
            };
          }, accessoryTop),
        )
        .toEqual({
          fieldVisible: true,
          actionsVisible: true,
          notifyVisible: true,
        });

      // Verify WhoIsNotified menu still opens cleanly inside [0, kbHeight] (#5652 invariant).
      const notifyTrigger = thread.locator("[data-notify-trigger]");
      await notifyTrigger.tap();
      const menu = page.locator("[data-notify-menu]");
      await expect(menu).toBeVisible();
      await expect
        .poll(() =>
          menu.evaluate((el, maxBottom) => {
            const r = el.getBoundingClientRect();
            return (
              r.left >= 0 &&
              r.right <= window.innerWidth &&
              r.top >= 0 &&
              r.bottom <= maxBottom
            );
          }, vp.kbHeight),
        )
        .toBe(true);
      await notifyTrigger.tap();
      await expect(menu).toHaveCount(0);

      // 3) Exhaust the settle window, trigger a late silent snap-back, and verify
      // typing in the composer immediately re-syncs --oa-kb and keeps the sheet clear.
      await page.clock.runFor(800);
      await setVisualViewport(page, vp.kbHeight, 180, true);
      await page.clock.runFor(800);
      await setVisualViewport(page, vp.kbHeight, 0, false);
      await replyBox.fill("Looks good above the iOS 26 keyboard");
      await page.clock.runFor(50);

      await expect
        .poll(() =>
          page.evaluate(() => ({
            kb: document.documentElement.style.getPropertyValue("--oa-kb"),
            vvTop:
              document.documentElement.style.getPropertyValue("--oa-vv-top"),
          })),
        )
        .toEqual({ kb: expectedKb, vvTop: "0px" });
      await expect(
        thread.getByRole("button", { name: "Reply", exact: true }),
      ).toBeEnabled();
      await expect(
        thread.getByRole("button", { name: "Reply", exact: true }),
      ).toBeInViewport({ ratio: 1 });
    });
  });
}
