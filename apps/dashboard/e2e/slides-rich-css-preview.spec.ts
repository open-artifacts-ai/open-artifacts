// #5250: Rich CSS/Grid/Gradient/SVG slide decks keep the real slide iframe visible
// instead of being flattened behind the lossy SlidesVisualCanvas (Phase 0), and
// support #4143 in-place text editing directly on the active .os-page (Phase 1).
// Deterministic Playwright mock E2E spec — ZERO sleeps (`pnpm check-no-sleeps`).
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  DECK_ID,
  wireRichDeckInlineEditMock,
  wireRichDeckMock,
} from "./richSlideDeck";

/** #5257: text on the real slide opens for typing on a double click. */
async function openText(page: Page, text: Locator) {
  await expect(
    page.getByRole("toolbar", { name: "Slide objects" }),
  ).toBeVisible();
  const box = await text.boundingBox();
  if (!box) throw new Error("the text is not on screen");
  await page.mouse.dblclick(box.x + 20, box.y + box.height / 2);
  await expect(page.getByText("Editing text")).toBeVisible();
  await expect(text).toBeFocused();
}

for (const theme of ["light", "dark"] as const) {
  test(`rich CSS/grid/gradient/SVG deck keeps real iframe visible (${theme}, desktop)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await wireRichDeckMock(page, { theme });
    await page.goto(`/a/${DECK_ID}`);

    const iframeEl = page.locator("iframe.oa-vframe");
    await expect(iframeEl).toBeVisible();
    await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
    await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);

    // Inspect rendered iframe DOM: gradient, 2-column grid, and 32x32 SVG icon stay intact!
    const frame = page.frameLocator("iframe.oa-vframe");
    const svgBox = await frame.locator("svg.oa-mark").boundingBox();
    expect(svgBox).not.toBeNull();
    expect(svgBox?.width).toBeCloseTo(32, 0);
    expect(svgBox?.height).toBeCloseTo(32, 0);
    const gridCols = await frame
      .locator(".os-page:not([hidden]) .hero-grid")
      .evaluate(
        (el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
      );
    expect(gridCols).toBe(2);

    // Filmstrip navigation updates real iframe
    await page.getByRole("button", { name: /Select slide 2/i }).click();
    await expect(frame.locator(".os-page[data-idx='1']")).toBeVisible();
    await expect(frame.locator("#os-cur")).toHaveText("2");

    // Previous/Next control updates real iframe
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(frame.locator(".os-page[data-idx='0']")).toBeVisible();

    // Notes drawer opens cleanly alongside real iframe
    await page.locator("[data-slides-notes-toggle]").click();
    await expect(page.locator("[data-slides-notes-drawer]")).toBeVisible();
    await page.locator("[data-slides-notes-toggle]").click();

    // Source toggle swaps to source editor and Back to slides restores real iframe
    await page.locator("[data-slides-source-toggle]").click();
    await expect(page.locator("iframe.oa-vframe")).toBeHidden();
    await page.getByRole("button", { name: "Back to slides" }).click();
    await expect(page.locator("iframe.oa-vframe")).toBeVisible();
    await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);

    // Present button enters presentation mode with the exact same real iframe
    await page.getByRole("button", { name: "Present", exact: true }).click();
    await expect(page.locator("iframe.oa-vframe")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Exit presentation" }),
    ).toBeVisible();
  });
}

test("rich CSS deck keeps real iframe visible in hosted mode (desktop, dark)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await wireRichDeckMock(page, { theme: "dark", hosted: true });
  await page.goto(`/a/${DECK_ID}`);

  await expect(page.locator("iframe.oa-vframe")).toBeVisible();
  await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
  await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);
  await expect(page.locator("[data-slides-notes-toggle]")).toBeVisible();
  await expect(page.locator("[data-slides-source-toggle]")).toBeVisible();
  await expect(page.locator("[data-slides-ask-trigger]")).toBeVisible();
});

test("rich CSS deck keeps real iframe visible at 390px mobile width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await wireRichDeckMock(page, { theme: "dark" });
  await page.goto(`/a/${DECK_ID}`);

  await expect(page.locator("iframe.oa-vframe")).toBeVisible();
  await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
  await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);
  await expect(page.locator("[data-slides-notes-toggle]")).toBeVisible();
});

test("rich CSS deck supports real-iframe in-place editing, keyboard safety, filmstrip sync, reload persistence, and disables on Present (#5250 Phase 1)", async ({
  page,
}) => {
  const { savedUpdates } = await wireRichDeckInlineEditMock(page);

  await page.goto(`/a/${DECK_ID}`);
  const iframeEl = page.locator("iframe.oa-vframe");
  await expect(iframeEl).toBeVisible();
  await expect(iframeEl).toBeVisible();
  await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);

  const frame = page.frameLocator("iframe.oa-vframe");
  const activeH1 = frame.locator(".os-page[data-idx='0'] h1");
  const hiddenH2 = frame.locator(".os-page[data-idx='1'] h2").first();
  await expect(activeH1).toHaveAttribute("data-oa-inline-leaf", "");
  await expect(hiddenH2).not.toHaveAttribute("data-oa-inline-leaf", "");

  // Edit active slide heading in place & verify Arrow/Space keys do NOT change slide.
  await openText(page, activeH1);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press(" ");
  await expect(frame.locator("#os-cur")).toHaveText("1");

  await activeH1.evaluate((el) => {
    el.textContent = "The live layer.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.blur();
  });

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __iePayloads?: unknown[] }).__iePayloads
            ?.length ?? 0,
      ),
    )
    .toBeGreaterThanOrEqual(1);
  expect(savedUpdates.length).toBeGreaterThanOrEqual(1);
  // Filmstrip updates cleanly without reloading iframe.
  await expect(
    page.getByRole("button", { name: /Select slide 1.*The live layer\./i }),
  ).toBeVisible();

  // Reload page: updated text persists in rendered slide AND filmstrip, CSS grid/SVG intact.
  await page.reload();
  await expect(iframeEl).toBeVisible();
  await expect(frame.locator(".os-page[data-idx='0'] h1")).toHaveText(
    "The live layer.",
  );
  await expect(
    page.getByRole("button", { name: /Select slide 1.*The live layer\./i }),
  ).toBeVisible();
  const gridCols = await frame
    .locator(".os-page:not([hidden]) .hero-grid")
    .evaluate(
      (el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
    );
  expect(gridCols).toBe(2);

  // Present mode disables inline editing inside the real iframe.
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Exit presentation" }),
  ).toBeVisible();
  await expect(frame.locator(".os-page[data-idx='0'] h1")).not.toHaveAttribute(
    "data-oa-inline-leaf",
    "",
  );
});

test("flushes dirty inline edit before Present and Viewing transitions (#5250 review #1)", async ({
  page,
}) => {
  await wireRichDeckInlineEditMock(page);
  await page.goto(`/a/${DECK_ID}`);
  const frame = page.frameLocator("iframe.oa-vframe");
  const activeH1 = frame.locator(".os-page[data-idx='0'] h1");
  await expect(activeH1).toHaveAttribute("data-oa-inline-leaf", "");

  // Edit heading WITHOUT blurring, then IMMEDIATELY click Present before debounce fires.
  await activeH1.evaluate((el) => {
    el.focus();
    el.textContent = "Saved on Present.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Exit presentation" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __ieManifest?: { slides: Array<{ title: string }> };
            }
          ).__ieManifest?.slides[0]?.title,
      ),
    )
    .toBe("Saved on Present.");

  // Exit presentation, edit again WITHOUT blurring, immediately switch to Viewing mode.
  await page.getByRole("button", { name: "Exit presentation" }).click();
  await expect(activeH1).toHaveAttribute("data-oa-inline-leaf", "");
  await activeH1.evaluate((el) => {
    el.focus();
    el.textContent = "Saved on Viewing.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByRole("button", { name: "Slide mode: Editing" }).click();
  await page.getByRole("menuitem", { name: /Viewing/i }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __ieManifest?: { slides: Array<{ title: string }> };
            }
          ).__ieManifest?.slides[0]?.title,
      ),
    )
    .toBe("Saved on Viewing.");
  await expect(page.locator("[data-slides-error-banner]")).toHaveCount(0);
});

test("edit text -> edit Speaker Notes -> edit text again produces zero false conflict banner (#5250 review #3)", async ({
  page,
}) => {
  await wireRichDeckInlineEditMock(page);
  await page.goto(`/a/${DECK_ID}`);
  const frame = page.frameLocator("iframe.oa-vframe");
  const activeH1 = frame.locator(".os-page[data-idx='0'] h1");
  await expect(activeH1).toHaveAttribute("data-oa-inline-leaf", "");

  // 1. Edit slide text (v2 -> v3).
  await activeH1.evaluate((el) => {
    el.textContent = "First edit.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.blur();
  });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __iePayloads?: unknown[] }).__iePayloads
            ?.length ?? 0,
      ),
    )
    .toBe(1);

  // 2. Open Speaker Notes and edit note (v3 -> v4 via POST /slides/edit).
  await page.locator("[data-slides-notes-toggle]").click();
  const noteInput = page.locator("[data-slides-notes-drawer] textarea");
  await expect(noteInput).toBeVisible();
  await noteInput.fill("Updated speaker note talking point.");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __slidesEditPayloads?: unknown[] })
            .__slidesEditPayloads?.length ?? 0,
      ),
    )
    .toBe(1);
  await expect(page.locator("[data-slides-error-banner]")).toHaveCount(0);

  // 3. Edit slide text again (v4 -> v5) with ZERO false 409 conflict banner.
  await activeH1.evaluate((el) => {
    el.textContent = "Second edit after notes.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.blur();
  });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __iePayloads?: unknown[] }).__iePayloads
            ?.length ?? 0,
      ),
    )
    .toBe(2);
  await expect(page.locator("[data-slides-error-banner]")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __ieManifest?: { slides: Array<{ title: string }> };
            }
          ).__ieManifest?.slides[0]?.title,
      ),
    )
    .toBe("Second edit after notes.");
});

test("editing Slide 1 and clicking Slide 2 in filmstrip saves Slide 1 and binds Slide 2 editable (#5250 review #4c)", async ({
  page,
}) => {
  await wireRichDeckInlineEditMock(page);
  await page.goto(`/a/${DECK_ID}`);
  const frame = page.frameLocator("iframe.oa-vframe");
  const slide1H1 = frame.locator(".os-page[data-idx='0'] h1");
  const slide2H2 = frame.locator(".os-page[data-idx='1'] h2").first();
  await expect(slide1H1).toHaveAttribute("data-oa-inline-leaf", "");
  await expect(slide2H2).not.toHaveAttribute("data-oa-inline-leaf", "");

  await slide1H1.evaluate((el) => {
    el.focus();
    el.textContent = "Slide 1 flushed on switch.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByRole("button", { name: /Select slide 2/i }).click();

  await expect(frame.locator(".os-page[data-idx='1']")).toBeVisible();
  await expect(slide2H2).toHaveAttribute("data-oa-inline-leaf", "");
  await expect(slide1H1).not.toHaveAttribute("data-oa-inline-leaf", "");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __ieManifest?: { slides: Array<{ title: string }> };
            }
          ).__ieManifest?.slides[0]?.title,
      ),
    )
    .toBe("Slide 1 flushed on switch.");
  await expect(page.locator("[data-slides-error-banner]")).toHaveCount(0);
});

test("pause-autosave keeps iframe focus, caret, and slide 1 intact so resumed typing with leading Space appends cleanly (#5250 design review)", async ({
  page,
}) => {
  await wireRichDeckInlineEditMock(page);
  const setStateWarnings: string[] = [];
  page.on("console", (msg) => {
    if (
      msg.type() === "error" &&
      msg.text().includes("Cannot update a component")
    ) {
      setStateWarnings.push(msg.text());
    }
  });
  let frameNavigations = 0;
  page.on("framenavigated", (f) => {
    if (f !== page.mainFrame()) frameNavigations += 1;
  });
  await page.goto(`/a/${DECK_ID}`);
  const iframeEl = page.locator("iframe.oa-vframe");
  await expect(iframeEl).toBeVisible();
  const frame = page.frameLocator("iframe.oa-vframe");
  const activeH1 = frame.locator(".os-page[data-idx='0'] h1");
  await expect(activeH1).toHaveAttribute("data-oa-inline-leaf", "");

  const navsBeforeEdit = frameNavigations;

  // Click heading, select all, and type "An edited title." WITHOUT blurring.
  await openText(page, activeH1);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("An edited title.");

  // Wait for silent autosave to complete and update the filmstrip WITHOUT blurring!
  await expect(
    page.getByRole("button", { name: /Select slide 1.*An edited title\./i }),
  ).toBeVisible();
  expect(frameNavigations).toBe(navsBeforeEdit);

  // Resume typing " More" (with leading Space) WITHOUT clicking again.
  await page.keyboard.type(" More");
  await expect(frame.locator("#os-cur")).toHaveText("1");
  await expect(activeH1).toHaveText("An edited title. More");
  await expect(
    page.getByRole("button", {
      name: /Select slide 1.*An edited title\. More/i,
    }),
  ).toBeVisible();
  expect(frameNavigations).toBe(navsBeforeEdit);

  // Full reload confirms the entire combined title persisted.
  await page.reload();
  await expect(iframeEl).toBeVisible();
  await expect(frame.locator(".os-page[data-idx='0'] h1")).toHaveText(
    "An edited title. More",
  );
  await expect(
    page.getByRole("button", {
      name: /Select slide 1.*An edited title\. More/i,
    }),
  ).toBeVisible();
  expect(setStateWarnings).toEqual([]);
});

test("inline edit -> Add slide twice (coalesced same-version) -> immediate inline edit reloads once per click with zero stale frame (#5250 r3)", async ({
  page,
}) => {
  await wireRichDeckInlineEditMock(page);
  const setStateWarnings: string[] = [];
  page.on("console", (msg) => {
    if (
      msg.type() === "error" &&
      msg.text().includes("Cannot update a component")
    ) {
      setStateWarnings.push(msg.text());
    }
  });
  const frameLoads: string[] = [];
  page.on("framenavigated", (f) => {
    if (f !== page.mainFrame() && f.url().includes("#oa=")) {
      frameLoads.push(f.url());
    }
  });

  await page.goto(`/a/${DECK_ID}`);
  const iframeEl = page.locator("iframe.oa-vframe");
  await expect(iframeEl).toBeVisible();
  const frame = page.frameLocator("iframe.oa-vframe");
  const slide1H1 = frame.locator(".os-page[data-idx='0'] h1");
  await expect(slide1H1).toHaveAttribute("data-oa-inline-leaf", "");

  // 1) Inline edit on Slide 1 (v2 -> v3).
  await openText(page, slide1H1);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("First edit");
  await expect(
    page.getByRole("button", { name: /Select slide 1.*First edit/i }),
  ).toBeVisible();
  const verAfterEdit1 = await page.evaluate(
    () => (window as unknown as { __ieVer?: number }).__ieVer ?? 0,
  );
  expect(verAfterEdit1).toBeGreaterThanOrEqual(3);

  // 2) Click Add slide (1st time, v3 -> v4) -> advances iframe URL once (zero double-reload).
  const loadsBeforeAdd1 = frameLoads.length;
  await page.getByRole("button", { name: "Add slide" }).click();
  await expect(
    page.getByRole("button", { name: /Select slide 4/i }),
  ).toBeVisible();
  const verAfterAdd1 = verAfterEdit1 + 1;
  await expect(iframeEl).toHaveAttribute(
    "src",
    new RegExp(`/v${verAfterAdd1}/__view(?:#|$)`),
  );
  await expect(frame.locator("#os-total")).toHaveText("4");
  await expect(frame.locator("#os-cur")).toHaveText("4");
  const slide4Heading = frame
    .locator(".os-page[data-idx='3'] h1, .os-page[data-idx='3'] h2")
    .first();
  await expect(slide4Heading).toHaveAttribute("data-oa-inline-leaf", "");
  expect(frameLoads.slice(loadsBeforeAdd1)).toHaveLength(1);
  expect(frameLoads[loadsBeforeAdd1]).toContain(`/v${verAfterAdd1}/__view#oa=`);

  // 3) Click Add slide (2nd time immediately, coalesced into SAME version v4, coalesced: true!)
  // -> must STILL reload iframe exactly once and show 5 slides (zero stale frame).
  const loadsBeforeAdd2 = frameLoads.length;
  await page.getByRole("button", { name: "Add slide" }).click();
  await expect(
    page.getByRole("button", { name: /Select slide 5/i }),
  ).toBeVisible();
  const verAfterAdd2 = await page.evaluate(
    () => (window as unknown as { __ieVer?: number }).__ieVer ?? 0,
  );
  expect(verAfterAdd2).toBe(verAfterAdd1);
  await expect.poll(() => frameLoads.length).toBe(loadsBeforeAdd2 + 1);
  expect(frameLoads[loadsBeforeAdd2]).toContain(`/v${verAfterAdd2}/__view#oa=`);
  await expect(frame.locator("#os-total")).toHaveText("5");
  await expect(frame.locator("#os-cur")).toHaveText("5");
  const slide5Heading = frame
    .locator(".os-page[data-idx='4'] h1, .os-page[data-idx='4'] h2")
    .first();
  await expect(slide5Heading).toHaveAttribute("data-oa-inline-leaf", "");

  // 4) Immediate inline edit on newly added Slide 5 and confirm persistence across reload.
  await openText(page, slide5Heading);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Added slide two");
  await expect(
    page.getByRole("button", { name: /Select slide 5.*Added slide two/i }),
  ).toBeVisible();

  await page.reload();
  await expect(iframeEl).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Select slide 1.*First edit/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Select slide 5.*Added slide two/i }),
  ).toBeVisible();
  expect(setStateWarnings).toEqual([]);
});
