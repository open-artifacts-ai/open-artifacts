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
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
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
  theme = process.env.PINS_THEME ?? "light",
  htmlBody?: () => string,
  guestShare?: "commenter" | "viewer",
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
  await page.setViewportSize({ width: w, height: w < 600 ? 844 : 800 });
  await page.goto(
    `/a/${ID}?mock=${kind === "html" ? "1" : kind === "image" ? "pins" : "pins-pdf"}${guestShare ? `&role=guest&share=${guestShare}` : ""}`,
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
  const frame = await open(page, "image", 1280, "dark");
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

test("phone: the flag drops and the box is in the comments sheet", async ({
  page,
}) => {
  const frame = await open(page, "image", 390);
  await expect(
    frame.getByRole("button", { name: "Comment by Sam Rivera" }),
  ).toBeVisible({ timeout: 15_000 });
  await shot(page, "390-image-bubbles");
  const img = frame.locator("img");
  const box = await img.boundingBox();
  if (!box) throw new Error("no image");
  await page.mouse.click(box.x + box.width * 0.12, box.y + box.height * 0.72);
  const textbox = page.getByRole("textbox", { name: "Add a comment" });
  await expect(textbox).toBeVisible();
  await expect(page.locator("[data-pin-beside]")).toHaveCount(0);
  await shot(page, "390-image-sheet");
});

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const)
    test(`guest HTML pin stays on the heading after reload at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T10:00:00Z"));
      const frame = await open(
        page,
        "html",
        width,
        theme,
        undefined,
        "commenter",
      );
      const entry = page.getByRole("button", {
        name: "Comment on an element",
        exact: true,
      });
      await expect(entry).toHaveAttribute("aria-keyshortcuts", "C");
      const heading = frame.getByRole("heading", { name: "Q4 revenue" });
      if (width === 1280 && theme === "dark") {
        await heading.click();
        await page.keyboard.press("c");
      } else if (width === 1280) {
        await page.keyboard.press("c");
      } else {
        await entry.click();
      }
      await expect(heading).toHaveCSS("cursor", /crosshair/);
      await heading.click({ position: { x: 12, y: 12 } });
      const box =
        width === 390
          ? page.getByRole("dialog", { name: "Comments" })
          : page.locator("[data-pin-beside]");
      if (width === 390)
        await expect(page.locator("[data-pin-beside]")).toHaveCount(0);
      await box
        .getByRole("textbox", { name: "Add a comment" })
        .fill("Check this total");
      await box.getByRole("button", { name: "Comment", exact: true }).click();
      const pin = frame.getByRole("button", { name: /^Pin [0-9]+$/ });
      await expect(pin).toBeVisible();
      const number = await pin.textContent();
      // The in-browser mock API resets on navigation. Replay its actual stored
      // list on the second load, exercising a fresh shell, bridge and frame.
      const path = `/api/v1/artifacts/${ID}/comments`;
      const list = await page.evaluate(
        async (path) => (await fetch(path)).json(),
        path,
      );
      expect(list.threads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            anchor: expect.objectContaining({
              kind: "element",
              path: "#revenue",
            }),
          }),
        ]),
      );
      await page.addInitScript(
        ({ path, list }) => {
          const original = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const req = new Request(input, init);
            return new URL(req.url).pathname === path && req.method === "GET"
              ? Promise.resolve(Response.json(list))
              : original(input, init);
          };
        },
        { path, list },
      );
      await page.reload();
      await expect(pin).toBeVisible();
      const target = await heading.boundingBox();
      const flag = await pin.boundingBox();
      if (!target || !flag) throw new Error("Missing heading or pin");
      const point = list.threads.find(
        (t: { anchor: { kind: string } }) => t.anchor.kind === "element",
      ).anchor;
      expect(flag.x - target.x).toBeCloseTo(point.x * target.width, 0);
      expect(flag.y + flag.height - target.y).toBeCloseTo(
        point.y * target.height,
        0,
      );
      await pin.click();
      const thread = page
        .locator("[data-thread]")
        .filter({ hasText: "Check this total" });
      await expect(thread.locator("[data-pin-number]")).toHaveText(
        number ?? "",
      );
      if (width === 390)
        await expect(
          page.getByRole("dialog", { name: "Comments" }),
        ).toBeVisible();
      await expect(
        page.getByText("Check this total", { exact: true }).first(),
      ).toBeVisible();
      await heading.evaluate((el) => {
        el.setAttribute("hidden", "");
      });
      await expect(pin).toHaveCount(0);
      await expect(
        page.getByText("Check this total", { exact: true }).first(),
      ).toBeVisible();
    });
}

test("an HTML element pin follows a move, then becomes hollow at the heading after deletion", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-03T10:00:00Z"));
  const heading = '<h2 style="margin-top:100px">Revenue</h2>';
  let content = `<section>${heading}<p>Gross margin</p></section>`;
  const frame = await open(page, "html", 1280, "light", () => content);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await frame.getByText("Gross margin").click({ position: { x: 12, y: 9 } });
  const box = page.locator("[data-pin-beside]");
  await box
    .getByRole("textbox", { name: "Add a comment" })
    .fill("Check this amount");
  const posted = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/artifacts/${ID}/comments`) &&
      r.request().method() === "POST",
  );
  await box.getByRole("button", { name: "Comment", exact: true }).click();
  const post = await posted;
  expect(post.ok()).toBe(true);
  const { anchor } = await post.json();
  const pin = frame.getByRole("button", { name: /^Pin [0-9]+$/ });
  await expect(pin).toBeVisible();

  async function publish(next: string) {
    const iframe = page.locator("iframe.oa-vframe");
    const previous = await iframe.getAttribute("src");
    content = next;
    const version = await page.evaluate(
      async ({ id, content }) => {
        const response = await fetch(`/api/v1/artifacts/${id}/versions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, format: "html", content }),
        });
        if (!response.ok)
          throw new Error(`Mock publish returned ${response.status}`);
        return (await response.json()).version;
      },
      { id: ID, content },
    );
    await page.getByRole("button", { name: `View version ${version}` }).click();
    await expect(
      page.getByRole("button", { name: `Version: v${version} · Current` }),
    ).toBeVisible();
    await expect(iframe).toHaveCount(1);
    await expect(iframe).not.toHaveAttribute("src", previous ?? "");
  }
  await publish(
    `<section>${heading}<p>Replacement</p><article style="margin-top:80px"><p>Gross margin</p></article></section>`,
  );
  const moved = frame.getByText("Gross margin");
  await expect(pin).toBeVisible();
  const flag = await pin.boundingBox(),
    target = await moved.boundingBox();
  if (!flag || !target) throw new Error("Missing moved pin");
  expect(
    Math.abs(flag.y + flag.height - target.y - target.height * anchor.y),
  ).toBeLessThan(2);
  await pin.click();
  await publish(`<section>${heading}<p>Replacement</p></section>`);
  const hollow = frame.getByRole("button", {
    name: /^Pin [0-9]+, from version 2$/,
    exact: true,
  });
  await expect(hollow).toHaveCSS("border-top-style", "dashed");
  await expect(hollow).toHaveAttribute("data-from-version", "from version 2");
  const fallback = await hollow.boundingBox(),
    section = await frame
      .getByRole("heading", { name: "Revenue" })
      .boundingBox();
  if (!fallback || !section) throw new Error("Missing fallback pin");
  expect(fallback.y + fallback.height).toBeGreaterThanOrEqual(section.y);
  expect(fallback.y + fallback.height).toBeLessThanOrEqual(
    section.y + section.height,
  );
  await hollow.click();
  await expect(
    page.getByText("Check this amount", { exact: true }).first(),
  ).toBeVisible();
});

test("an HTML viewer without comment access has no Comment entry or shortcut", async ({
  page,
}) => {
  const frame = await open(page, "html", 1280, "light", undefined, "viewer");
  const heading = frame.getByRole("heading", { name: "Q4 revenue" });
  await expect(page.locator("[data-guest-bar]")).toBeVisible();
  await expect(page.locator('[aria-keyshortcuts="C"]')).toHaveCount(0);
  await heading.click();
  await page.keyboard.press("c");
  await heading.click();
  await expect(
    page.getByRole("textbox", { name: "Add a comment" }),
  ).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`only the open element has a numbered pin at ${width}px`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date("2026-12-03T10:00:00Z"));
    const frame = await open(
      page,
      "html",
      width,
      "light",
      () =>
        '<p>Landing page</p><h2 id="countries" style="margin-top:1100px">COUNTRIES</h2>',
    );
    const quote = frame.getByText("Landing page", { exact: true });
    const highlighted = () =>
      quote.evaluate((el) =>
        ["oa-comment", "oa-comment-active"].some((key) =>
          Array.from(CSS.highlights.get(key) ?? []).some(
            (range) => range.toString() === el.textContent,
          ),
        ),
      );
    await expect.poll(highlighted).toBe(true);
    const saved = await page.evaluate(async (id) => {
      const response = await fetch(`/api/v1/artifacts/${id}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: "Check the country list",
          anchor: {
            kind: "element",
            version: 2,
            path: "#countries",
            label: "heading: COUNTRIES",
            x: 0.5,
            y: 0.5,
          },
        }),
      });
      if (!response.ok)
        throw new Error(`Mock post returned ${response.status}`);
      return (await response.json()).id as string;
    }, ID);
    const pin = frame.getByRole("button", { name: "Pin 1", exact: true });
    await expect(pin).toHaveText("1");
    await expect(frame.locator(".pin")).toHaveCount(1);

    await page
      .getByRole("button", { name: /^Comments/ })
      .first()
      .click();
    const elementRow = page.locator(`[data-thread="${saved}"]`);
    const quoteRow = page.locator("[data-thread]").filter({
      has: page.getByRole("button", { name: "Show in page: Landing page" }),
    });
    await expect(quoteRow.locator("[data-pin-number]")).toHaveCount(0);
    await expect(elementRow.locator("[data-pin-number]")).toHaveText("1");

    await page.getByRole("button", { name: /^Show resolved/ }).click();
    await elementRow
      .getByRole("button", { name: "Resolve", exact: true })
      .click();
    await expect(frame.locator(".pin")).toHaveCount(0);
    await quote.evaluate(() => window.scrollTo(0, 0));
    await elementRow
      .getByRole("button", { name: /^Show pin 1 in page/ })
      .click();
    await expect
      .poll(() => quote.evaluate(() => window.scrollY))
      .toBeGreaterThan(0);
    await expect(frame.locator(".pin")).toHaveCount(0);
    // The active card's action row is in the sheet footer on phones.
    await elementRow
      .or(page.locator("[data-oa-action-outlet]"))
      .getByRole("button", { name: "Reopen", exact: true })
      .click();
    await expect(pin).toHaveText("1");
    await quoteRow
      .getByRole("button", { name: "Resolve", exact: true })
      .click();
    await expect.poll(highlighted).toBe(false);
    await quoteRow.getByRole("button", { name: "Reopen", exact: true }).click();
    await expect.poll(highlighted).toBe(true);
    await expect(frame.locator(".pin")).toHaveCount(1);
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
        const frame = await open(
          page,
          "html",
          size.width,
          theme,
          () =>
            `<meta name="viewport" content="width=device-width,initial-scale=1"><style>html{color-scheme:${theme};background:Canvas;color:CanvasText;font:16px system-ui}body{background:Canvas!important;min-height:180vh}article{padding:24px;max-width:38em}p{position:absolute;right:16px;bottom:18px;margin:0}</style><article><h1>Review notes</h1><div>Select the closing line to leave a comment.</div></article><p>Review the selected paragraph</p>`,
        );
        const entry = page.getByRole("button", {
          name: "Comment on an element",
        });
        await expect(entry).toBeVisible();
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
          await expect(entry).toBeHidden();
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
        await expect(entry).toBeVisible();
      });
    }
  });
}

test("a visible bubble moves with the selection before the next paint at 150% zoom", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-04T00:00:00Z"));
  const frame = await open(
    page,
    "html",
    1280,
    "dark",
    () =>
      "<style>html{font:16px/1.6 system-ui;color-scheme:dark}article{padding:24px;max-width:38em}</style><article><h1>Review notes</h1><p>Your agents put their work in an artifact. Your team reads it, comments and decides, right where the work is. Works with Claude, Codex, Gemini and any agent that can publish a page.</p></article>",
  );
  await expect(
    page.getByRole("button", { name: "Comment on an element" }),
  ).toBeVisible();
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
