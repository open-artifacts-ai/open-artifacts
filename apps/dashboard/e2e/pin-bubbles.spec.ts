// #2019: bubble pins on images and pdfs, and the box beside the flag. The
// frame is a stand-in page with the real built runtime (packages/runtime/dist);
// run `pnpm --filter @oa/runtime build` first. Shots only when PINS_SHOTS_DIR is set.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@oa/shared";
import { devices, expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page, an image or a pdf under ?mock=pins
const DIST = join(process.cwd(), "../../packages/runtime/dist");
const OUT = process.env.PINS_SHOTS_DIR;

test.use({
  screenshot: "only-on-failure",
  launchOptions: async ({ browserName }, use) => {
    await use(
      browserName === "chromium"
        ? { args: ["--disable-features=LocalNetworkAccessChecks"] }
        : {},
    );
  },
});

const CHART = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="560" viewBox="0 0 900 560"><rect width="900" height="560" fill="#fff"/><text x="40" y="60" font-family="system-ui" font-size="30" font-weight="700" fill="#15181c">Q4 revenue</text><text x="40" y="92" font-family="system-ui" font-size="16" fill="#5f6670">All regions, in thousands</text>${[
    200, 270, 235, 330, 305, 400,
  ]
    .map(
      (h, i) =>
        `<rect x="${70 + i * 130}" y="${500 - h}" width="90" height="${h}" rx="6" fill="#2350d0" opacity=".85"/>`,
    )
    .join("")}</svg>`,
)}`;

function frameHtml(
  kind: "html" | "image" | "pdf",
  schemas: string,
  htmlBody?: string,
) {
  const body =
    kind === "html"
      ? (htmlBody ??
        '<h2 id="revenue" style="margin:100px 20px">Q4 revenue</h2>')
      : kind === "image"
        ? `<div class="oa-image" style="padding:16px"><img alt="chart" src="${CHART}" style="display:block;max-width:100%;margin:auto"></div>`
        : `<div class="page" data-page-number="1" style="width:560px;height:720px;margin:16px auto;background:#fff;box-shadow:0 2px 10px #0003;padding:32px;font:16px system-ui"><h2>Q4 revenue</h2><img alt="" src="${CHART}" style="width:100%"></div>`;
  // The runtime clears the nonce from the address, so it is read first.
  // The renderer says hello once the runtime's comments chunk is up; so does this
  // stand-in (the same module, already loaded by the runtime, so its handlers
  // are registered by the time this resolves).
  const hello = `import("/_oa/${schemas}").then(()=>setTimeout(()=>parent.postMessage({oa:1,type:"hello",protocol:${PROTOCOL_VERSION},kind:"${kind}",nonce:window.__nonce},"*"),0))`;
  return `<!doctype html><meta name="oa-format" content="${kind}"><body style="margin:0;background:#eceef1">${body}<div style="height:900px"></div><script>window.__nonce=new URLSearchParams(location.hash.slice(1)).get("oa")</script><script src="/_oa/runtime.js"></script><script>${kind === "html" ? "" : hello}</script>`;
}

async function open(
  page: Page,
  kind: "html" | "image" | "pdf",
  w: number,
  {
    theme = process.env.PINS_THEME ?? "light",
    htmlBody,
    topNavV2 = false,
    hosted = process.env.HOSTED === "1",
  }: {
    theme?: string;
    htmlBody?: () => string;
    topNavV2?: boolean;
    hosted?: boolean;
  } = {},
) {
  const manifest = JSON.parse(
    readFileSync(join(DIST, "runtime.manifest.json"), "utf8"),
  );
  await page.context().route("https://content.example.com/**", async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.startsWith("/_oa/")) {
      const name = u.pathname.endsWith("/runtime.js")
        ? manifest["src/index.ts"].file
        : u.pathname.split("/").pop();
      return r.fulfill({
        contentType: "text/javascript",
        body: readFileSync(join(DIST, name ?? ""), "utf8"),
      });
    }
    return r.fulfill({
      contentType: "text/html",
      body: frameHtml(kind, manifest["src/schemas.ts"].file, htmlBody?.()),
    });
  });
  // The overlay is a closed shadow root; open it for the test so roles can be read.
  await page.context().addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      return attach.call(this, { ...init, mode: "open" });
    };
  });
  await page.emulateMedia({ colorScheme: theme as "light" | "dark" });
  await page.setViewportSize({ width: w, height: w === 390 ? 844 : 800 });
  const mock = kind === "html" ? "1" : kind === "image" ? "pins" : "pins-pdf";
  await page.goto(
    `/a/${ID}?mock=${mock}&flags=viewer.top_nav_v2=${topNavV2}${hosted ? "&hosted=1" : ""}`,
  );
  return page.frameLocator("iframe.oa-vframe");
}
async function shot(page: Page, name: string) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  const sfx = process.env.PINS_THEME === "dark" ? "-dark" : "";
  await page.screenshot({
    path: `${OUT}/${name}${sfx}.png`,
    animations: "disabled",
  });
}

test.beforeAll(() => {
  expect(existsSync(join(DIST, "runtime.manifest.json"))).toBe(true);
});

for (const kind of ["image"] as const)
  test(`${kind}: bubbles show initials and faces, and open their thread`, async ({
    page,
  }) => {
    const frame = await open(page, kind, 1280);
    // The overlay is a closed shadow root: reach it through the accessible tree.
    await expect(
      frame.getByRole("button", { name: "Comment by Sam Rivera" }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      frame.getByRole("button", { name: "Comment by OA Product" }),
    ).toBeVisible({ timeout: 15_000 });
    // The resolved pin is hidden until its thread is open.
    await expect(
      frame.getByRole("button", { name: /Comment by Leo|Comment by Ada/ }),
    ).toHaveCount(0);
    await shot(page, `1280-${kind}-bubbles`);
    await frame.getByRole("button", { name: "Comment by Sam Rivera" }).click();
    await expect(
      page.getByRole("complementary", { name: "Comments" }),
    ).toBeVisible({ timeout: 15_000 });
    await shot(page, `1280-${kind}-open`);
  });

/** The ask pin's own look (#3128): its face's colour kept, an amber ring, and the chip. */
async function expectAskPin(
  frame: ReturnType<Page["frameLocator"]>,
  theme: "light" | "dark",
) {
  const ask = frame.getByRole("button", { name: "Ask: answer here" });
  await expect(ask).toBeVisible({ timeout: 15_000 });
  // The face it carries, and the ask on top of it.
  await expect(ask).toHaveClass(/\bask\b/);
  await expect(ask).toHaveClass(/\bface\b/);
  await expect(ask).toHaveClass(/\bdashed\b/);
  const look = () =>
    ask.evaluate((el) => {
      const s = getComputedStyle(el);
      const ink = el.querySelector("svg");
      return {
        background: s.backgroundColor,
        ring: s.boxShadow,
        ink: ink ? getComputedStyle(ink).stroke : null,
        chip: null as string | null,
      };
    });
  const pin = await look();
  // The face's own bubble colour, never the amber.
  expect(pin.background).toBe("rgb(255, 255, 255)");
  // The amber, outside the white ring, in this theme's tone.
  expect(pin.ring).toContain(
    theme === "dark" ? "rgb(242, 181, 29)" : "rgb(224, 160, 0)",
  );
  // The dashed robot's grey ink, readable on its white bubble as it always was.
  expect(pin.ink).toBe("rgb(95, 102, 112)");
  // A colour alone is not the signal: the chip says Ask, by name.
  const chip = frame.getByRole("button", { name: "Ask", exact: true });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveText("Ask");
  // Past the bubble: it never covers the initials or the number.
  const [a, b] = await Promise.all([ask.boundingBox(), chip.boundingBox()]);
  if (!a || !b) throw new Error("no box");
  const overlaps =
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height;
  expect(overlaps).toBe(false);
  return ask;
}

test("image: the first click on the Ask chip opens its thread during remeasurement (#3181)", async ({
  page,
}) => {
  const frame = await open(page, "image", 1280);
  const chip = frame.getByRole("button", { name: "Ask", exact: true });
  await chip.scrollIntoViewIfNeeded();
  const box = await chip.boundingBox();
  if (!box) throw new Error("Missing Ask chip");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await chip.evaluate(async () => {
    window.dispatchEvent(new Event("resize"));
    await new Promise(requestAnimationFrame);
  });
  await page.mouse.up();
  await expect(
    page.getByText("Which bar is Q4?", { exact: true }).first(),
  ).toBeVisible();
});

test("image: an ask pin keeps its face, is ringed amber and says Ask (#3128)", async ({
  page,
}) => {
  const frame = await open(page, "image", 1280);
  await expectAskPin(frame, "light");
  await shot(page, "1280-image-ask-pin");
});

test("image: the ask pin's ring and chip in the dark theme (#3128)", async ({
  page,
}) => {
  const frame = await open(page, "image", 1280, { theme: "dark" });
  await expectAskPin(frame, "dark");
  await shot(page, "1280-image-ask-pin-dark");
});

test("image: click-to-comment opens the box beside the flag on a wide screen", async ({
  page,
}) => {
  const frame = await open(page, "image", 1280);
  await expect(
    frame.getByRole("button", { name: "Comment by Sam Rivera" }),
  ).toBeVisible({ timeout: 15_000 });
  const img = frame.locator("img");
  const box = await img.boundingBox();
  if (!box) throw new Error("no image");
  // An image opens in pin mode: a click on it places the flag.
  await page.mouse.click(box.x + box.width * 0.12, box.y + box.height * 0.72);
  const textbox = page.getByRole("textbox", { name: "Add a comment" });
  await expect(textbox).toBeFocused();
  await expect(page.locator("[data-pin-beside]")).toContainText("Comment");
  const side = await page.locator("[data-pin-beside]").boundingBox();
  expect(side).not.toBeNull();
  // Right of the click, not in the 340px comments column.
  expect(side?.x ?? 0).toBeGreaterThan(box.x + box.width * 0.12);
  await shot(page, "1280-image-beside");
  await textbox.fill("Here is a comment");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-pin-beside]")).toHaveCount(0);
});

test.describe("phone image pins (#4987)", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const v2 of [false, true]) {
    for (const hosted of [false, true]) {
      for (const width of [599, 600, 601]) {
        test(`sheet boundary at ${width}px, ${v2 ? "top nav v2" : "classic"}, ${hosted ? "hosted" : "self-hosted"}`, async ({
          page,
        }) => {
          const frame = await open(page, "image", width, {
            topNavV2: v2,
            hosted,
          });
          await expect(
            frame.getByRole("button", { name: "Comment by Sam Rivera" }),
          ).toBeVisible({ timeout: 15_000 });
          const prefix = `${width}-${v2 ? "v2" : "classic"}-${hosted ? "hosted" : "self"}`;
          await shot(page, `${prefix}-image`);
          const phone = width <= 600;
          await expect(
            page.getByRole("navigation", { name: "Breadcrumb" }),
          ).toHaveCount(phone ? 0 : 1);
          if (v2) {
            await expect(page.locator("[data-topnav-mobile]")).toBeVisible({
              visible: phone,
            });
            await expect(page.locator("[data-topnav-bar2]")).toBeVisible({
              visible: !phone,
            });
          }
          await frame
            .locator(".oa-image img")
            .tap({ position: { x: 42, y: 140 } });
          const field = page.getByRole("textbox", { name: "Add a comment" });
          await expect(field).toBeFocused();
          await expect(page.locator("[data-pin-beside]")).toHaveCount(0);
          await field.fill("@cl");
          const menu = page.getByRole("listbox");
          await expect(
            menu.getByRole("option", { name: /Claude Code/ }),
          ).toBeVisible();
          await shot(page, `${prefix}-mention`);
          // A focused field can still be above the viewport if the dialog has
          // no height rule. Check the rendered geometry on both sides of 600.
          await expect(field).toBeInViewport({ ratio: 1 });
          await expect(menu).toBeInViewport({ ratio: 1 });
          await expect(page.locator("[data-sheet-handle]")).toHaveCount(
            phone ? 1 : 0,
          );
          const surface = page.locator(
            phone ? "[data-sheet-height]" : "aside[aria-label='Side panel']",
          );
          await expect(surface).toHaveCSS(
            "position",
            phone ? "fixed" : "absolute",
          );
          if (phone) {
            await expect
              .poll(() =>
                surface.evaluate((el) => {
                  const { height, bottom } = el.getBoundingClientRect();
                  return [Math.round(height), Math.round(bottom)];
                }),
              )
              .toEqual([v2 ? 720 : 272, 800]);
          }
          await expect
            .poll(() =>
              field.evaluate((el) => {
                const f = el.getBoundingClientRect();
                const m = document
                  .getElementById(el.getAttribute("aria-controls") ?? "")
                  ?.getBoundingClientRect();
                return (
                  m && Math.round(Math.max(m.top - f.bottom, f.top - m.bottom))
                );
              }),
            )
            .toBe(4);
        });
      }
    }

    test(`${v2 ? "top nav v2" : "classic"} opens the sheet and keeps a complete mention next to the field`, async ({
      page,
    }) => {
      const frame = await open(page, "image", 390, { topNavV2: v2 });
      await expect(
        frame.getByRole("button", { name: "Comment by Sam Rivera" }),
      ).toBeVisible({ timeout: 15_000 });
      const prefix = v2 ? "390-image-v2" : "390-image";
      await shot(page, `${prefix}-bubbles`);
      await frame.locator(".oa-image img").tap({ position: { x: 42, y: 140 } });
      const sheet = page.locator(
        v2
          ? "[data-flat-shelf][data-sheet-height]"
          : '[role="dialog"][data-sheet-height]',
      );
      const field = sheet.getByRole("textbox", { name: "Add a comment" });
      await expect(field).toBeFocused();
      await expect(field).toBeInViewport({ ratio: 1 });
      await expect(frame.locator(".pin.ghost")).toHaveCount(1);
      await expect(page.locator("[data-pin-beside]")).toHaveCount(0);
      await shot(page, `${prefix}-sheet`);
      await field.fill("@cl");
      const menu = page.getByRole("listbox");
      const option = menu.getByRole("option", { name: /Claude Code/ });
      await expect(option).toBeVisible();
      // Move the visual viewport with the picker already open, as on iOS.
      for (const [height, offsetTop, width, offsetLeft] of [
        [420, 0, 390, 0],
        [360, 120, 390, 0],
        [360, 160, 390, 0], // pan without a resize
        [330, 150, 280, 55], // zoom and pan sideways
      ]) {
        await page.evaluate(
          (next) => {
            const vv = window.visualViewport;
            if (!vv) throw Error("No visual viewport");
            const resize = next.height !== vv.height || next.width !== vv.width;
            for (const [key, value] of Object.entries(next)) {
              Object.defineProperty(vv, key, { configurable: true, value });
            }
            if (resize) vv.dispatchEvent(new Event("resize"));
            vv.dispatchEvent(new Event("scroll"));
          },
          { height, offsetTop, width, offsetLeft },
        );
        await expect
          .poll(() =>
            field.evaluate((el) => {
              const picker = document.getElementById(
                el.getAttribute("aria-controls") ?? "",
              );
              const row = picker
                ?.querySelector('[role="option"]')
                ?.getBoundingClientRect();
              if (!picker || !row || !window.visualViewport) return null;
              const m = picker.getBoundingClientRect();
              const f = el.getBoundingClientRect();
              const { offsetTop, height, offsetLeft, width } =
                window.visualViewport;
              return {
                gap: Math.round(Math.max(m.top - f.bottom, f.top - m.bottom)),
                visible: m.top >= offsetTop && m.bottom <= offsetTop + height,
                aligned:
                  m.left === Math.max(f.left, offsetLeft + 12) &&
                  m.right === Math.min(f.right, offsetLeft + width - 12),
                fullRow: row.top >= m.top && row.bottom <= m.bottom,
                overflow: picker.scrollWidth - picker.clientWidth,
              };
            }),
          )
          .toEqual({
            gap: 4,
            visible: true,
            aligned: true,
            fullRow: true,
            overflow: 0,
          });
      }
      await shot(page, `${prefix}-mention`);
      await option.tap();
      await expect(field).toHaveValue("@Claude Code ");
      await expect(field).toBeFocused();
      await expect(menu).toHaveCount(0);
    });
  }
});

for (const width of [1280, 720, 390] as const) {
  test(`HTML comments composer and text selection have no Pin/Record controls and zero clipping at ${width}px`, async ({
    page,
  }) => {
    const frame = await open(page, "html", width, {
      theme: "light",
      htmlBody: () =>
        "<style>body{font:16px/1.6 system-ui;padding:24px}</style><article><h1>Review notes</h1><p>Select this sentence to comment on it.</p></article>",
    });
    await expect(frame.locator("h1")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Comment on an element" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: /^Comments/ }).click();
    await expect(
      page.getByRole("button", { name: "Pin", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("checkbox", { name: "Record as a decision" }),
    ).toHaveCount(0);
    const noteBox = page.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    await expect(noteBox).toBeVisible();
    await noteBox.click();
    const noteSubmit = page.getByRole("button", {
      name: "Comment",
      exact: true,
    });
    await expect(noteSubmit).toBeVisible();
    const noteBounds = await noteSubmit.boundingBox();
    expect(noteBounds).not.toBeNull();
    expect((noteBounds?.x ?? 0) + (noteBounds?.width ?? 0)).toBeLessThanOrEqual(
      width + 1,
    );
    if (width >= 720) {
      if (width < 960)
        await page.getByRole("button", { name: "Close panel" }).click();
      await frame.locator("p").evaluate((el) => {
        getSelection()?.selectAllChildren(el);
        document.dispatchEvent(new Event("selectionchange"));
      });
      const bubble = frame.getByRole("button", {
        name: "Comment",
        exact: true,
      });
      await expect(bubble).toBeVisible();
      await bubble.click();
      const draftBox = page.getByRole("textbox", { name: "Add a comment" });
      await expect(draftBox).toBeVisible();
      await expect(
        page.getByRole("checkbox", { name: "Record as a decision" }),
      ).toHaveCount(0);
      const cancelBtn = page.getByRole("button", {
        name: "Cancel",
        exact: true,
      });
      const commentBtn = page.getByRole("button", {
        name: "Comment",
        exact: true,
      });
      for (const btn of [cancelBtn, commentBtn]) {
        const b = await btn.boundingBox();
        expect(b).not.toBeNull();
        expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual(width + 1);
      }
      await cancelBtn.click();
      await expect(noteBox).toBeVisible();
    }
  });
}

for (const size of [
  { width: 1280, device: undefined },
  { width: 390, device: devices["iPhone 13"] },
  { width: 820, device: devices["iPad (gen 7)"] },
]) {
  test.describe(`HTML selection at ${size.width}px`, () => {
    test.use({
      hasTouch: !!size.device,
      isMobile: !!size.device,
      deviceScaleFactor: size.device?.deviceScaleFactor ?? 1,
      userAgent: size.device?.userAgent,
    });
    for (const theme of ["light", "dark"] as const) {
      test(`selection controls clear the selected line in ${theme}`, {
        tag: "@smoke",
      }, async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-04T00:00:00Z"));
        const frame = await open(page, "html", size.width, {
          theme,
          htmlBody: () =>
            `<meta name="viewport" content="width=device-width,initial-scale=1"><style>html{color-scheme:${theme};background:Canvas;color:CanvasText;font:16px system-ui}body{background:Canvas!important;min-height:180vh}article{padding:24px;max-width:38em}p{position:absolute;right:16px;bottom:18px;margin:0}</style><article><h1>Review notes</h1><div>Select the closing line to leave a comment.</div></article><p>Review the selected paragraph</p>`,
        });
        await expect(frame.locator("h1")).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Comment on an element" }),
        ).toHaveCount(0);
        if (size.device)
          await page.setViewportSize({
            width: size.width,
            height: size.width === 390 ? 844 : 1180,
          });
        const line = frame.locator("p");
        const bubble = frame.getByRole("button", {
          name: "Comment",
          exact: true,
        });
        const bar = page
          .locator("[data-oa-keep-selection] button")
          .filter({ hasText: "Comment on selection" });
        for (const position of ["bottom", "zoomed", "top"] as const) {
          await line.evaluate((el, pos) => {
            el.style.top = pos === "top" ? "2px" : "auto";
            el.style.bottom = pos === "top" ? "auto" : "18px";
            document.documentElement.style.zoom =
              pos === "bottom" ? "1" : "1.5";
            getSelection()?.selectAllChildren(el);
            document.dispatchEvent(new Event("selectionchange"));
          }, position);
          if (size.device) {
            await expect(bar).toBeVisible();
            await expect(bubble).toHaveCount(0);
            if (position === "bottom") {
              await expect
                .poll(async () => {
                  const [selected, action] = await Promise.all([
                    line.boundingBox(),
                    bar.boundingBox(),
                  ]);
                  return (
                    !!selected &&
                    !!action &&
                    selected.y + selected.height < action.y
                  );
                })
                .toBe(true);
            }
          } else {
            await expect(bubble).toBeVisible();
            await expect(bubble.locator("svg")).toBeVisible();
            await expect
              .poll(() =>
                bubble.evaluate((el) => {
                  const range = getSelection()
                    ?.getRangeAt(0)
                    .getBoundingClientRect();
                  if (!range) return null;
                  const pill = el.getBoundingClientRect();
                  const below = el.classList.contains("below");
                  const pointer = getComputedStyle(el, "::after");
                  return {
                    below,
                    centered:
                      Math.abs(
                        (range.left + range.right - pill.left - pill.right) / 2,
                      ) < 2,
                    radius: getComputedStyle(el).borderRadius,
                    pointerSize: pointer.width,
                    clear:
                      (below
                        ? pill.top - range.bottom
                        : range.top - pill.bottom) > 5,
                  };
                }),
              )
              .toEqual({
                below: position === "top",
                centered: true,
                radius: "9px",
                pointerSize: "10px",
                clear: true,
              });
          }
          if (position === "bottom") {
            const name = `selection-${size.width}-${theme}.png`;
            if (OUT) mkdirSync(OUT, { recursive: true });
            await test.info().attach(name, {
              body: await page.screenshot({
                path: OUT ? join(OUT, name) : undefined,
                animations: "disabled",
              }),
              contentType: "image/png",
            });
          }
        }
        await line.evaluate(() => getSelection()?.removeAllRanges());
      });
    }
  });
}

test("a visible bubble moves with the selection before the next paint at 150% zoom", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-04T00:00:00Z"));
  const frame = await open(page, "html", 1280, {
    theme: "dark",
    htmlBody: () =>
      "<style>html{font:16px/1.6 system-ui;color-scheme:dark}article{padding:24px;max-width:38em}</style><article><h1>Review notes</h1><p>Your agents put their work in an artifact. Your team reads it, comments and decides, right where the work is. Works with Claude, Codex, Gemini and any agent that can publish a page.</p></article>",
  });
  await expect(frame.locator("h1")).toBeVisible();
  await frame
    .locator("h1")
    .evaluate((el) => getSelection()?.selectAllChildren(el));
  const bubble = frame.getByRole("button", { name: "Comment", exact: true });
  await expect(bubble).toHaveClass(/below/);
  const gap = await bubble.evaluate((el) => {
    document.documentElement.style.zoom = "1.5";
    const text = document.querySelector("p")?.firstChild;
    const selection = getSelection();
    if (!text || !selection) throw new Error("Missing selectable paragraph");
    const range = document.createRange();
    range.setStart(text, 5);
    range.setEnd(text, 150);
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    // Read in the same event turn: polling would miss the stale heading position.
    return (
      range.getBoundingClientRect().top - el.getBoundingClientRect().bottom
    );
  });
  expect(gap).toBeCloseTo(15, 0);
});
