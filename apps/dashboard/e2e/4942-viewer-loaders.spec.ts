import { readFileSync } from "node:fs";
import { R } from "@oa/shared";
import { expect, type Page, test } from "@playwright/test";

const id = "Cd5fGhJkLm6nPqRs";
const hosted = process.env.HOSTED === "1" ? "&hosted=1" : "";
const flags = "flags=viewer.top_nav_v2,inbox.search_v2,inbox.slide_over_tray";
const shots = process.env.OA_4942_SHOTS;
const fixture = process.env.OA_4942_PAGE;

// Hold the request before the mock service worker, including StrictMode retries.
async function hold(page: Page, path: string) {
  await page.addInitScript(
    ({ path, attachments }) => {
      const fetch = window.fetch;
      const gate = new Promise<void>((resolve) =>
        window.addEventListener("release-metadata", () => resolve(), {
          once: true,
        }),
      );
      window.fetch = async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : input,
          location.href,
        );
        if (url.pathname === attachments) return Response.json({ items: [] });
        if (url.pathname === path) await gate;
        return fetch(input, init);
      };
    },
    { path, attachments: R.artifactAttachments(id) },
  );
}

async function release(page: Page) {
  await page.evaluate(() =>
    window.dispatchEvent(new Event("release-metadata")),
  );
}

const artifact = (page: Page) =>
  page.getByRole("status", { name: "Loading artifact" });
const comments = (page: Page) =>
  page.getByRole("status", { name: "Loading comments" });

test("readable URL uses the same loader until the slug resolves", async ({
  page,
}) => {
  await hold(page, R.resolveSlug("leo", "q4-report"));
  await page.route("https://content.example.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Q4 report</h1>" }),
  );
  await page.goto(`/@leo/q4-report?flags=artifacts.slug_urls${hosted}`);
  await expect(artifact(page)).toBeVisible();
  await release(page);
  await expect(page.locator("iframe.oa-vframe")).toHaveAttribute(
    "title",
    "Q4 report",
  );
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    for (const reducedMotion of ["no-preference", "reduce"] as const) {
      const phone = width === 390;
      const key = [width, colorScheme, reducedMotion].join("-");
      const dark = colorScheme === "dark";
      const shot = async (page: Page, surface: string) => {
        if (!shots) return;
        // Freeze at the mock's starting angle after checking the actual motion.
        await page.locator(".oa-artifact-loader svg").evaluateAll((nodes) => {
          for (const node of nodes)
            for (const animation of node.getAnimations()) {
              animation.pause();
              animation.currentTime = 0;
            }
        });
        await page.screenshot({
          path: `${shots}/${hosted ? "hosted" : "self"}-${key}-${surface}.png`,
        });
      };
      async function checkRing(page: Page) {
        const canvas = artifact(page);
        const ring = canvas.locator("svg");
        await expect(ring).toHaveCSS("width", "48px");
        await expect(ring).toHaveCSS("height", "48px");
        await expect(ring).toHaveCSS(
          "color",
          dark ? "rgb(127, 156, 255)" : "rgb(35, 80, 208)",
        );
        await expect(ring).toHaveCSS(
          "animation-duration",
          reducedMotion === "reduce" ? "0s" : "0.95s",
        );
        await expect(ring).toHaveCSS(
          "animation-name",
          reducedMotion === "reduce" ? "none" : "oa-artifact-spin",
        );
        const offset = await ring.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const canvas = el.closest('[role="status"]')?.getBoundingClientRect();
          if (!canvas) throw new Error("Missing loader region");
          return [
            box.x + box.width / 2 - canvas.x - canvas.width / 2,
            box.y + box.height / 2 - canvas.y - canvas.height / 2,
          ].map(Math.round);
        });
        expect(offset.map(Math.abs)).toEqual([0, 0]);
      }
      async function checkCards(page: Page) {
        const list = comments(page);
        await expect(list).toHaveCSS("gap", "12px");
        const cards = list.locator(":scope > div");
        await expect(cards).toHaveCount(3);
        await expect(cards.first()).toHaveCSS(
          "background-color",
          dark ? "rgb(27, 31, 39)" : "rgb(255, 255, 255)",
        );
        await expect(cards.first()).toHaveCSS("padding", "12px");
        await expect(cards.first()).toHaveCSS("border-radius", "8px");
        await expect(list.locator(".author i").first()).toHaveCSS(
          "width",
          "24px",
        );
        await expect(list.locator(".body").first()).toHaveCSS(
          "margin-left",
          "32px",
        );
        expect(
          await cards.evaluateAll((nodes) =>
            nodes.map((el) => el.getBoundingClientRect().height),
          ),
        ).toEqual([117, 176, 136]);
        expect(
          await list.evaluate(
            (el) => el.getAnimations({ subtree: true }).length,
          ),
        ).toBe(0);
      }

      test.describe(key, () => {
        test.use({
          viewport: { width, height: 844 },
          colorScheme,
          reducedMotion,
        });
        test("Inbox centers in the available canvas and uses the full viewer on phones", async ({
          page,
        }) => {
          await hold(page, R.artifact(id));
          await page.route("https://content.example.com/**", (route) =>
            route.fulfill({
              contentType: "text/html",
              body: "<h1>Landing page</h1>",
            }),
          );
          await page.goto(
            `/inbox?mock=foryou&open=${id}&${flags},artifacts.attachments${hosted}`,
          );
          await checkRing(page);
          const tray = page.locator("[data-inbox-tray]");
          if (phone) {
            await expect(tray).toHaveCount(0);
            await expect(page).toHaveURL(new RegExp(`/a/${id}`));
            await expect(artifact(page)).toHaveCSS("width", "390px");
          } else {
            await expect(
              tray.getByRole("link", { name: "Open full page" }),
            ).toBeVisible();
            await checkCards(page);
            await expect
              .poll(async () => (await artifact(page).boundingBox())?.x)
              .toBeCloseTo(206, 0);
            expect(await artifact(page).boundingBox()).toEqual(
              await tray.locator(".oa-vmain").boundingBox(),
            );
            await shot(page, "tray");
          }
          await release(page);
          await expect(page.locator("iframe.oa-vframe")).toBeAttached();
          await expect(comments(page)).toHaveCount(0);
        });

        test("artifact and threads finish independently, preserving the composer", async ({
          page,
        }) => {
          await hold(page, R.artifact(id));
          let paint!: () => void;
          const frame = new Promise<void>((resolve) => {
            paint = resolve;
          });
          await page.route("https://content.example.com/**", async (route) => {
            await frame;
            await route.fulfill({
              contentType: "text/html",
              body: fixture
                ? readFileSync(fixture, "utf8")
                : "<h1>Landing page</h1>",
            });
          });
          await page.goto(
            `/a/${id}?mock=agents&asks=1&pageagent=own&hold=comments&${flags}${hosted}`,
          );
          await checkRing(page);
          const top = phone ? 44 : 36;
          expect(await artifact(page).boundingBox()).toEqual({
            x: 0,
            y: top,
            width,
            height: 844 - top,
          });
          await shot(page, "full");
          await release(page);
          await expect(page.locator("iframe.oa-vframe")).toBeAttached();
          await checkRing(page);
          paint();
          await expect(artifact(page)).toHaveCount(0);
          await page
            .getByRole("button", { name: /^Comments/ })
            .first()
            .click();
          const composer = page.getByRole("textbox", {
            name: "Comment on the whole page",
          });
          await expect(composer).toBeVisible();
          await checkCards(page);
          const sheet = page.locator("[data-sheet-height]");
          if (phone) await expect(sheet).toHaveCSS("height", "422px");
          await shot(page, "comments");
          if (phone) {
            await sheet.locator("[data-sheet-handle]").click();
            await expect
              .poll(async () => (await sheet.boundingBox())?.height)
              .toBeCloseTo(844 * 0.9, 1);
            await expect(comments(page)).toBeInViewport({ ratio: 1 });
            await shot(page, "expanded");
          }
          await composer.fill("Draft while loading");
          await page.evaluate(() => window.__oaReleaseComments?.());
          await expect(comments(page)).toHaveCount(0);
          await expect(
            page.locator(".shelf-threads [data-thread]").first(),
          ).toBeVisible();
          await expect(composer).toHaveValue("Draft while loading");
        });
      });
    }
  }
}
