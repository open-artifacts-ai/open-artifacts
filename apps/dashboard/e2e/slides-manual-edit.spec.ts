// #4232 Slice 1: Manual Editing for Native Slides behind Quonfig `slides.manual_edit`.
// Deterministic Playwright mock E2E spec — ZERO sleeps (`pnpm check-no-sleeps`).
import { expect, type Page, test } from "@playwright/test";

const DECK_ID = "Cd5fGhJkLm6nPqRs";

const SAMPLE_MANIFEST = {
  schemaVersion: 1,
  assets: [],
  slides: [
    {
      id: "cover",
      title: "The Invisible Architecture of Color.",
      text: "Optics and perceptually uniform color systems.",
      alt: [],
    },
    {
      id: "trap",
      title: "HSL Trap",
      text: "RGB and HSL lie to your eyes about lightness.",
      alt: [],
    },
    {
      id: "oklch",
      title: "Enter OKLCH.",
      text: "Perceptually uniform lightness across every hue.",
      alt: [],
    },
  ],
};

const SAMPLE_DECK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="oa-format" content="slides" />
<title>Color Deck</title>
<style>
  html,body{margin:0;height:100%;background:#13161b;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;overflow:hidden}
  .os-stage{position:relative;width:100%;height:100%;display:grid;place-items:center}
  .os-frame{position:relative;width:100%;height:100%}
  .os-page{position:absolute;inset:0;display:grid;place-items:center;padding:32px;box-sizing:border-box}
  .os-page[hidden]{display:none}
  .os-counter{position:fixed;right:14px;bottom:10px;font:600 12px/1 ui-monospace,monospace;opacity:.7}
</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec"><div class="cover-copy"><h1>The Invisible Architecture of Color.</h1><p style="color:#b7bdc6">Optics and perceptually uniform color systems.</p></div><div class="cover-art"><svg aria-label="Prism Graphic" viewBox="0 0 220 220" fill="none"><circle cx="110" cy="110" r="92" stroke="rgba(255,255,255,0.16)" stroke-width="2"/><circle cx="110" cy="110" r="74" stroke="#ff6b4a" stroke-width="10" stroke-dasharray="60 16 42 16" stroke-linecap="round"/><polygon points="110,58 158,142 62,142" fill="rgba(255,255,255,0.06)" stroke="#f6f3ec" stroke-width="2.5"/></svg></div></main></div>
  <div class="os-page" data-idx="1" hidden><main data-slide-id="trap" style="background:#0f2636;color:#f4efe6"><h1>HSL Trap</h1></main></div>
  <div class="os-page" data-idx="2" hidden><main data-slide-id="oklch" style="background:#f6f3ec"><h1>Enter OKLCH.</h1></main></div>
</div></div>
<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">3</span></div>
<script>
(() => {
  let idx = 0;
  let nonce = null;
  const pages = () => Array.from(document.querySelectorAll('.os-page'));
  const show = (next) => {
    const list = pages();
    idx = Math.max(0, Math.min(list.length - 1, next));
    list.forEach((p, i) => { if (i === idx) p.removeAttribute('hidden'); else p.setAttribute('hidden', ''); });
    const cur = document.getElementById('os-cur');
    const tot = document.getElementById('os-total');
    if (cur) cur.textContent = String(idx + 1);
    if (tot) tot.textContent = String(list.length);
  };
  const report = () => {
    if (!nonce) return;
    window.parent.postMessage({
      oa: 1,
      type: 'slides.state',
      protocol: 1,
      nonce,
      index: idx,
      count: pages().length,
      step: 0,
      steps: 0,
    }, '*');
  };
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object' || m.oa !== 1 || m.protocol !== 1) return;
    if (typeof m.nonce === 'string' && !nonce) nonce = m.nonce;
    if (m.nonce !== nonce) return;
    if (m.type === 'slides.state') { report(); return; }
    if (m.type === 'slides.next') { show(idx + 1); report(); return; }
    if (m.type === 'slides.previous') { show(idx - 1); report(); return; }
    if (m.type === 'slides.first') { show(0); report(); return; }
    if (m.type === 'slides.last') { show(pages().length - 1); report(); return; }
    if (m.type === 'slides.goto' && typeof m.index === 'number') { show(m.index); report(); }
  });
})();
</script>
</body>
</html>`;

async function wireSlidesMock(
  page: Page,
  opts: {
    manualEdit: boolean;
    theme?: "light" | "dark";
    html?: string;
    manifest?: typeof SAMPLE_MANIFEST;
  },
) {
  const initialHtml = opts.html ?? SAMPLE_DECK_HTML;
  const initialManifest = opts.manifest ?? SAMPLE_MANIFEST;
  await page.context().route("https://content.example.com/**", async (r) => {
    await r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: initialHtml,
    });
  });

  await page.addInitScript(
    ({ id, manualEdit, manifest, html, theme }) => {
      if (theme) {
        localStorage.setItem("oa.theme", theme);
      }
      // Match Cd5fGhJkLm6nPqRs fixture currentVersion (v2) so the MSW live-events
      // WebSocket hello never announces a spurious v2 while editing.
      let currentVersion = 2;
      let currentManifest = structuredClone(manifest);
      let currentHtml = html;
      let currentNotes: Record<string, string> = {
        cover: "Open calmly on the prism graphic.",
      };
      const win = window as unknown as {
        __oaSlidesState?: {
          html: string;
          manifest: typeof manifest;
          saves: number;
        };
      };
      win.__oaSlidesState = {
        html: currentHtml,
        manifest: currentManifest,
        saves: 0,
      };
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url, location.origin);
        const p = url.pathname;

        if (req.method === "GET" && p === "/api/v1/me") {
          const orig = await realFetch(input, init);
          const data = (await orig.json()) as Record<string, unknown>;
          const flags = ((data.flags as Record<string, boolean>) ??
            {}) as Record<string, boolean>;
          return new Response(
            JSON.stringify({
              ...data,
              flags: {
                ...flags,
                "slides.enabled": true,
                "slides.manual_edit": manualEdit,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (req.method === "GET" && p === `/api/v1/artifacts/${id}`) {
          const orig = await realFetch(input, init);
          const data = (await orig.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              ...data,
              id,
              title: "The Invisible Architecture of Color",
              format: "slides",
              currentVersion,
              comments: true,
              can: {
                edit: true,
                delete: true,
                share: true,
                setVisibility: true,
                transfer: true,
                move: true,
                comment: true,
                dataWrite: true,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (req.method === "GET" && p === `/api/v1/artifacts/${id}/versions`) {
          const list = [];
          for (let v = currentVersion; v >= 1; v -= 1) {
            list.push({
              version: v,
              entry: "deck.html",
              format: "slides",
              language: null,
              message: null,
              createdAt: "2026-12-10T00:00:00.000Z",
              createdBy: { id: "u1", name: "Leo", email: "leo@example.com" },
              agent: null,
              contentHash: null,
              textIndexed: true,
              files: [
                {
                  path: "deck.html",
                  size: currentHtml.length,
                  contentType: "text/html; charset=utf-8",
                },
                {
                  path: "slides.json",
                  size: JSON.stringify(currentManifest).length,
                  contentType: "application/json; charset=utf-8",
                },
              ],
            });
          }
          return new Response(JSON.stringify(list), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "GET" &&
          p === `/api/v1/artifacts/${id}/content-url`
        ) {
          return new Response(
            JSON.stringify({
              url: `https://content.example.com/p/${id}/v${currentVersion}/deck.html`,
              expiresAt: null,
              version: currentVersion,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "GET" &&
          p.startsWith(`/api/v1/artifacts/${id}/versions/`) &&
          p.endsWith("/files/slides.json")
        ) {
          return new Response(JSON.stringify(currentManifest), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "GET" &&
          p.startsWith(`/api/v1/artifacts/${id}/versions/`) &&
          p.endsWith("/files/deck.html")
        ) {
          return new Response(currentHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (
          req.method === "GET" &&
          p.startsWith(`/api/v1/artifacts/${id}/versions/`) &&
          p.endsWith("/presenter-notes")
        ) {
          return new Response(JSON.stringify({ notes: currentNotes }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "POST" &&
          p === `/api/v1/artifacts/${id}/slides/edit`
        ) {
          const text =
            typeof init?.body === "string" ? init.body : await req.text();
          const body = JSON.parse(text) as {
            editSessionId: string;
            expectedVersion: number;
            files?: Array<{ path: string; content: string }>;
            presenterNotes?: Record<string, string>;
          };
          const coalesced = currentVersion > 2;
          if (!coalesced) currentVersion += 1;
          for (const f of body.files ?? []) {
            if (f.path === "deck.html") currentHtml = f.content;
            if (f.path === "slides.json")
              currentManifest = JSON.parse(f.content);
          }
          if (body.presenterNotes) {
            currentNotes = { ...body.presenterNotes };
          }
          win.__oaSlidesState = {
            html: currentHtml,
            manifest: currentManifest,
            saves: (win.__oaSlidesState?.saves ?? 0) + 1,
          };
          return new Response(
            JSON.stringify({
              id,
              version: currentVersion,
              previousVersion: body.expectedVersion,
              coalesced,
              editSessionId: body.editSessionId,
              contentHash: "a".repeat(64),
              updatedFiles: (body.files ?? []).map((f) => f.path),
              fileDigests: {},
              presenterNotes: currentNotes,
              url: `${location.origin}/a/${id}`,
            }),
            {
              status: coalesced ? 200 : 201,
              headers: { "content-type": "application/json" },
            },
          );
        }

        return realFetch(input, init);
      };
    },
    {
      id: DECK_ID,
      manualEdit: opts.manualEdit,
      manifest: initialManifest,
      html: initialHtml,
      theme: opts.theme ?? null,
    },
  );
}

test.describe("Slides manual editing E2E (#4232 slice 1)", () => {
  test("flag OFF: zero edit chrome and baseline playback controls work", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, { manualEdit: false });
    await page.goto(`/a/${DECK_ID}`);

    await expect(
      page.getByRole("button", { name: "Read slide text" }),
    ).toBeVisible();
    await expect(page.locator("[data-doc-mode]")).toHaveCount(0);
    await expect(page.locator("[data-slides-filmstrip]")).toHaveCount(0);
    await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
    await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);
    await expect(page.locator("[data-slides-floating-bar]")).toHaveCount(0);
    await expect(page.locator("[data-slides-notes-drawer]")).toHaveCount(0);
  });

  test("flag ON at 1280px: mode pill, filmstrip, notes drawer, clean Reading Mode with zero blank gap and zero overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, { manualEdit: true, theme: "light" });
    await page.goto(`/a/${DECK_ID}`);

    // Mode pill, filmstrip, and bottom bar are visible
    await expect(
      page.getByRole("button", { name: "Slide mode: Editing" }),
    ).toBeVisible();
    await expect(page.locator("[data-slides-filmstrip]")).toBeVisible();
    await expect(page.locator("[data-slides-floating-bar]")).toBeVisible();

    // Visual parity with DoR (/tmp/dor-4232-v3.html): per-slide miniature backgrounds, 6px padding (0px border), and soft-tinted Ask Agent pill
    await expect(page.locator(".oa-slides-film-mini").nth(0)).toHaveCSS(
      "background-color",
      "rgb(11, 13, 18)",
    );
    const lightVisuals = await page.evaluate(() => {
      const minis = Array.from(
        document.querySelectorAll<HTMLElement>(".oa-slides-film-mini"),
      );
      const ask = document.querySelector(
        "[data-slides-bottom-dock] .oa-ask-trigger",
      );
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--oa-accent-soft)";
      probe.style.borderColor = "var(--oa-accent)";
      probe.style.color = "var(--oa-accent-fg)";
      document.body.appendChild(probe);
      const expectedSoft = getComputedStyle(probe).backgroundColor;
      const expectedBorder = getComputedStyle(probe).borderTopColor;
      const expectedFg = getComputedStyle(probe).color;
      probe.remove();
      const miniStyles = minis.map((m) => {
        const cs = getComputedStyle(m);
        return {
          justify: cs.justifyContent,
          bg: cs.backgroundColor,
          color: cs.color,
          paddingTop: cs.paddingTop,
          paddingLeft: cs.paddingLeft,
          borderTopWidth: cs.borderTopWidth,
        };
      });
      const askStyle = ask ? getComputedStyle(ask) : null;
      return {
        miniStyles,
        hasSnippet: Boolean(
          document.querySelector(".oa-slides-film-mini-snippet"),
        ),
        askBg: askStyle?.backgroundColor,
        askBorder: askStyle?.borderTopColor,
        askColor: askStyle?.color,
        expectedSoft,
        expectedBorder,
        expectedFg,
      };
    });
    expect(lightVisuals.miniStyles).toHaveLength(3);
    expect(lightVisuals.miniStyles[0]).toMatchObject({
      justify: "space-between",
      bg: "rgb(11, 13, 18)",
      color: "rgb(246, 243, 236)",
      paddingTop: "6px",
      paddingLeft: "6px",
      borderTopWidth: "0px",
    });
    expect(lightVisuals.miniStyles[1]).toMatchObject({
      bg: "rgb(15, 38, 54)",
      color: "rgb(244, 239, 230)",
    });
    // Light slide (#f6f3ec) automatically gets dark contrasting ink (#111827)!
    expect(lightVisuals.miniStyles[2]).toMatchObject({
      bg: "rgb(246, 243, 236)",
      color: "rgb(17, 24, 39)",
    });
    expect(lightVisuals.hasSnippet).toBe(false);
    expect(lightVisuals.askBg).toBe(lightVisuals.expectedSoft);
    expect(lightVisuals.askBorder).toBe(lightVisuals.expectedBorder);
    expect(lightVisuals.askColor).toBe(lightVisuals.expectedFg);

    // Open Speaker Notes drawer and confirm initial note loads
    await page.getByRole("button", { name: "Notes" }).click();
    const notesInput = page.getByLabel("Speaker notes for slide 1");
    await expect(notesInput).toBeVisible();
    await expect(notesInput).toHaveValue("Open calmly on the prism graphic.");

    // Check 0px horizontal overflow at 1280px
    const overflow1280 = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow1280).toBeLessThanOrEqual(0);

    // Enter Reading Mode: hide edit dock & filmstrip, and verify NO blank gap above slide text!
    await page.getByRole("button", { name: "Read slide text" }).click();
    const reader = page.locator("section.oa-slide-reader");
    await expect(reader).toBeVisible();
    await expect(page.locator("[data-slides-floating-bar]")).toHaveCount(0);
    await expect(page.locator("[data-slides-filmstrip]")).toHaveCount(0);

    const stageColBox = await page
      .locator(".oa-slides-stage-col")
      .boundingBox();
    const readerBox = await reader.boundingBox();
    expect(stageColBox).not.toBeNull();
    expect(readerBox).not.toBeNull();
    // Reader starts cleanly right at the top of the stage column (no blank gap!).
    expect(
      Math.abs((readerBox?.y ?? 999) - (stageColBox?.y ?? 0)),
    ).toBeLessThan(4);
  });

  for (const theme of ["light", "dark"] as const) {
    test(`flag ON at 390px (${theme}): bottom dock never overlaps playback controls and 0px horizontal overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await wireSlidesMock(page, { manualEdit: true, theme });
      await page.goto(`/a/${DECK_ID}`);

      const dock = page.locator("[data-slides-bottom-dock]");
      const controls = page.locator("nav.oa-slide-controls");
      const readBtn = page.getByRole("button", { name: "Read slide text" });
      const prevBtn = page.getByRole("button", { name: "Previous" });
      const nextBtn = page.getByRole("button", { name: "Next" });
      const presentBtn = page.getByRole("button", { name: "Present" });

      await expect(dock).toBeVisible();
      await expect(controls).toBeVisible();
      await expect(readBtn).toBeVisible();
      await expect(prevBtn).toBeVisible();
      await expect(nextBtn).toBeVisible();
      await expect(presentBtn).toBeVisible();

      const dockBox = await dock.boundingBox();
      const controlsBox = await controls.boundingBox();
      expect(dockBox).not.toBeNull();
      expect(controlsBox).not.toBeNull();
      // Bottom dock MUST sit strictly above playback controls (zero overlap!).
      expect((dockBox?.y ?? 0) + (dockBox?.height ?? 0)).toBeLessThanOrEqual(
        (controlsBox?.y ?? 0) + 1,
      );

      // Verify soft-tinted Ask Agent pill parity in both light and dark themes
      const askColors = await page.evaluate(() => {
        const ask = document.querySelector(
          "[data-slides-bottom-dock] .oa-ask-trigger",
        );
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--oa-accent-soft)";
        probe.style.borderColor = "var(--oa-accent)";
        probe.style.color = "var(--oa-accent-fg)";
        document.body.appendChild(probe);
        const expectedSoft = getComputedStyle(probe).backgroundColor;
        const expectedBorder = getComputedStyle(probe).borderTopColor;
        const expectedFg = getComputedStyle(probe).color;
        probe.remove();
        const askStyle = ask ? getComputedStyle(ask) : null;
        return {
          askBg: askStyle?.backgroundColor,
          askBorder: askStyle?.borderTopColor,
          askColor: askStyle?.color,
          expectedSoft,
          expectedBorder,
          expectedFg,
        };
      });
      expect(askColors.askBg).toBe(askColors.expectedSoft);
      expect(askColors.askBorder).toBe(askColors.expectedBorder);
      expect(askColors.askColor).toBe(askColors.expectedFg);

      // Verify zero horizontal overflow at 390px
      const overflow390 = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow390).toBeLessThanOrEqual(0);

      // Verify Slice 2 visual canvas + single-row floating bottom pill at 390px
      // (matching /tmp/dor-4232-v3.html Section 3 phone frame: <= 48px tall, all controls on ONE row, visible Notes label, 0px overflow)
      await expect(page.locator("[data-slides-visual-canvas]")).toBeVisible();
      const pill = page.locator("[data-slides-floating-bar]");
      const addTextBtn = page.locator("[data-slides-add-text]");
      const addShapeBtn = page.locator("[data-slides-add-shape]");
      const colorBtn = page.locator("[data-slides-cycle-color]");
      const deleteBtn = page.locator("[data-slides-delete-el]");
      const notesBtn = page.locator("[data-slides-notes-toggle]");
      const sourceBtn = page.locator("[data-slides-source-toggle]");
      const askBtn = page.locator("[data-slides-ask-trigger]");

      await expect(pill).toBeVisible();
      await expect(addTextBtn).toBeVisible();
      await expect(addShapeBtn).toBeVisible();
      await expect(colorBtn).toBeVisible();
      await expect(deleteBtn).toBeVisible();
      await expect(notesBtn).toBeVisible();
      await expect(sourceBtn).toBeVisible();
      await expect(askBtn).toBeVisible();

      const pillBox = await pill.boundingBox();
      const addTextBox = await addTextBtn.boundingBox();
      const addShapeBox = await addShapeBtn.boundingBox();
      const notesBtnBox = await notesBtn.boundingBox();
      const askBtnBox = await askBtn.boundingBox();
      expect(pillBox).not.toBeNull();
      expect(addTextBox).not.toBeNull();
      expect(addShapeBox).not.toBeNull();
      expect(notesBtnBox).not.toBeNull();
      expect(askBtnBox).not.toBeNull();

      // Single-row guarantee: compact pill height <= 44px (strictly <= 48px) and Ask Agent on same horizontal row as T / Shape / Notes!
      expect(pillBox?.height ?? 999).toBeLessThanOrEqual(44);
      const centerY = (b: { y: number; height: number } | null) =>
        (b?.y ?? 0) + (b?.height ?? 0) / 2;
      expect(Math.abs(centerY(askBtnBox) - centerY(addTextBox))).toBeLessThan(
        4,
      );
      expect(Math.abs(centerY(askBtnBox) - centerY(addShapeBox))).toBeLessThan(
        4,
      );
      expect(Math.abs(centerY(askBtnBox) - centerY(notesBtnBox))).toBeLessThan(
        4,
      );

      // Zero internal pill horizontal overflow and Ctrl+J shortcut hidden on mobile
      const pillOverflow = await pill.evaluate(
        (el) => el.scrollWidth - el.clientWidth,
      );
      expect(pillOverflow).toBeLessThanOrEqual(0);
      await expect(askBtn.locator(".oa-ask-kbd")).toBeHidden();

      const notesLbl = page.locator(
        "[data-slides-notes-toggle] .oa-slides-fb-lbl",
      );
      await expect(notesLbl).toBeVisible();
      await expect(notesLbl).toHaveText("Notes");
      const notesLblBox = await notesLbl.boundingBox();
      expect((notesLblBox?.width ?? 0) > 20).toBe(true);
    });
  }
});

test.describe("Slides visual canvas & bottom tools E2E (#4232 slice 2)", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`flag ON at 1280px (${theme}): drag with center snap guides, resize with dim pill, double-click edit, +Text/+Shape/Color/Delete, Ask Agent element chip, and 0px overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await wireSlidesMock(page, { manualEdit: true, theme });
      await page.goto(`/a/${DECK_ID}`);

      const canvas = page.locator("[data-slides-visual-canvas]");
      await expect(canvas).toBeVisible();

      // 16:9 canvas aspect ratio sanity check
      const canvasBox = await canvas.boundingBox();
      expect(canvasBox).not.toBeNull();
      const ratio =
        (canvasBox?.width ?? 0) / Math.max(1, canvasBox?.height ?? 1);
      expect(Math.abs(ratio - 16 / 9)).toBeLessThan(0.08);

      // Cover Prism inline SVG renders as an actual sanitized <svg>, NOT a dashed placeholder card!
      const prismSvg = canvas.locator("[data-canvas-svg-preview]");
      await expect(prismSvg).toBeVisible();
      await expect(canvas.locator(".oa-slides-cv-graphic-card")).toHaveCount(0);

      // Select Title box -> shows 4 handles + live dimension pill
      const titleEl = canvas.locator('[data-canvas-el-label="Title box"]');
      await expect(titleEl).toBeVisible();
      await titleEl.click();
      await expect(titleEl).toHaveAttribute("data-selected", "true");
      await expect(titleEl.locator(".oa-slides-h-dot")).toHaveCount(4);
      const dimPill = titleEl.locator("[data-canvas-dim-pill]");
      await expect(dimPill).toBeVisible();
      const initialDim = await dimPill.textContent();

      // Drag Title box toward center of canvas -> triggers center snap guides & persists position
      const elBox = await titleEl.boundingBox();
      expect(elBox).not.toBeNull();
      if (!canvasBox || !elBox) throw new Error("Missing bounding boxes");
      const startX = elBox.x + elBox.width / 2;
      const startY = elBox.y + elBox.height / 2;
      const centerX = canvasBox.x + canvasBox.width / 2;
      const centerY = canvasBox.y + canvasBox.height / 2;

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(centerX, centerY, { steps: 6 });
      await expect(page.locator("[data-slides-snap-v='on']")).toBeVisible();
      await expect(page.locator("[data-slides-snap-h='on']")).toBeVisible();
      await page.mouse.up();
      await expect(page.locator("[data-slides-snap-v='on']")).toHaveCount(0);

      // Resize via bottom-right handle -> dimension pill updates live
      const brHandle = titleEl.locator('[data-canvas-handle="br"]');
      const brBox = await brHandle.boundingBox();
      expect(brBox).not.toBeNull();
      if (!brBox) throw new Error("Missing resize handle box");
      await page.mouse.move(
        brBox.x + brBox.width / 2,
        brBox.y + brBox.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        brBox.x + brBox.width / 2 - 48,
        brBox.y + brBox.height / 2 + 28,
        { steps: 4 },
      );
      await page.mouse.up();
      await expect(dimPill).not.toHaveText(initialDim ?? "");

      // Double-click inline text edit preserving line break & sibling subtitle + SVG intact!
      await titleEl.dblclick();
      const editable = titleEl.locator("[data-canvas-el-text]");
      await expect(editable).toHaveAttribute("contenteditable", "true");
      await editable.evaluate((node) => {
        node.innerHTML = "Rebalanced<div>Color Architecture</div>";
      });
      await editable.blur();
      await expect(titleEl.locator("[data-canvas-el-text]")).toHaveText(
        "Rebalanced\nColor Architecture",
      );
      // Sibling subtitle and prism SVG remain intact after editing headline!
      await expect(
        canvas.locator('[data-canvas-el-label="Subtitle"]'),
      ).toContainText("Optics and perceptually uniform color systems.");
      await expect(canvas.locator("[data-canvas-svg-preview]")).toBeVisible();

      // + Text tool inserts positioned text box
      await page.locator("[data-slides-add-text]").click();
      const insertedText = canvas.locator('[data-canvas-el-label="Text box"]');
      await expect(insertedText).toBeVisible();
      await expect(insertedText).toContainText("New callout text");

      // + Shape tool inserts positioned shape block & selects it
      await page.locator("[data-slides-add-shape]").click();
      const insertedShape = canvas.locator('[data-canvas-el-label="Card"]');
      await expect(insertedShape).toBeVisible();
      await expect(insertedShape).toContainText("New card");
      const bgBeforeColor = await insertedShape.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      );

      // Color tool cycles shape fill color
      await page.locator("[data-slides-cycle-color]").click();
      await expect
        .poll(() =>
          insertedShape.evaluate((el) => getComputedStyle(el).backgroundColor),
        )
        .not.toBe(bgBeforeColor);

      // Open Ask Agent while shape is selected -> anchor chip shows "Element: Card" with stable slideId="cover" + elementId
      const insertedShapeId =
        await insertedShape.getAttribute("data-canvas-el");
      expect(insertedShapeId).toBeTruthy();
      await page.locator("[data-slides-ask-trigger]").click();
      const askAnchor = page.locator("[data-slides-ask-anchor]");
      await expect(askAnchor).toHaveText("Element: Card");
      await expect(askAnchor).toHaveAttribute(
        "data-slides-ask-slide-id",
        "cover",
      );
      await expect(askAnchor).toHaveAttribute(
        "data-slides-ask-element-id",
        insertedShapeId ?? "",
      );
      await page.locator("[data-slides-ask-trigger]").click();

      // Delete tool removes selected shape
      await page.locator("[data-slides-delete-el]").click();
      await expect(insertedShape).toHaveCount(0);

      // Silent auto-save (#4139): zero Saving... / Saved text anywhere
      await expect(page.getByText(/Saving\.\.\.|Saved/i)).toHaveCount(0);

      // Switch to Viewing mode -> zero visual canvas overlays or insert tools
      await page.getByRole("button", { name: "Slide mode: Editing" }).click();
      await page.getByRole("menuitem", { name: /Viewing/i }).click();
      await expect(page.locator("[data-slides-visual-canvas]")).toHaveCount(0);
      await expect(page.locator("[data-slides-canvas-tools]")).toHaveCount(0);

      // 0px horizontal overflow at 1280px
      const overflow1280 = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow1280).toBeLessThanOrEqual(0);
    });
  }

  test("Codex v3 regressions: same-SVG url(#warm), 4,008-char Reading mode text, real Chromium Shift+Enter single <br>, full UUID non-reuse, and untouched <a href='#appendix'><img></a> on move", async ({
    page,
  }) => {
    const longParagraph = `${"p".repeat(4_000)}TAIL9876`;
    const v3Html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>V3 Regressions</title></head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    <div class="col-left" style="position:relative;width:50%;height:100%">
      <h1>Initial Title</h1>
      <p>${longParagraph}</p>
    </div>
    <div class="col-right" style="position:relative;width:50%;height:100%">
      <svg aria-label="Warm Gradient Graphic" viewBox="0 0 100 100">
        <defs>
          <linearGradient id="warm"><stop offset="0%" stop-color="#ff6b4a" /><stop offset="100%" stop-color="#f6b26b" /></linearGradient>
        </defs>
        <rect class="grad-rect" x="0" y="0" width="80" height="80" fill="url(#warm)" />
        <circle class="bad-circle" cx="50" cy="50" r="20" fill="url(https://evil.test/grad)" />
      </svg>
      <a href="#appendix"><img src="https://cdn.example.com/appendix.png" alt="Appendix Diagram" /></a>
    </div>
  </main></div>
</div></div>
</body>
</html>`;
    const v3Manifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "cover",
          title: "Initial Title",
          text: longParagraph,
          alt: [],
        },
      ],
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await wireSlidesMock(page, {
      manualEdit: true,
      theme: "dark",
      html: v3Html,
      manifest: v3Manifest,
    });
    await page.goto(`/a/${DECK_ID}`);

    const canvas = page.locator("[data-slides-visual-canvas]");
    await expect(canvas).toBeVisible();

    // 1. Same-SVG url(#warm) survives preview while external url(https://...) is stripped
    const svgPreview = canvas.locator("[data-canvas-svg-preview]");
    await expect(svgPreview).toBeVisible();
    await expect(svgPreview.locator("linearGradient#warm")).toHaveCount(1);
    await expect(svgPreview.locator("rect")).toHaveAttribute(
      "fill",
      "url(#warm)",
    );
    expect(await svgPreview.locator("circle").getAttribute("fill")).toBeNull();

    // 2. Real Chromium Shift+Enter on inline editor emits SINGLE A<br> (NOT A<br><br>)
    // AND preserves untouched 4,008-char paragraph in slides.json!
    const titleEl = canvas.locator('[data-canvas-el-label="Title box"]');
    await titleEl.dblclick();
    const editable = titleEl.locator("[data-canvas-el-text]");
    await expect(editable).toHaveAttribute("contenteditable", "true");
    await editable.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.press("Backspace");
    await page.keyboard.type("A");
    await page.keyboard.press("Shift+Enter");
    await editable.blur();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __oaSlidesState?: { html: string; saves: number };
              }
            ).__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(1);

    const afterTextEdit = await page.evaluate(
      () =>
        (
          window as unknown as {
            __oaSlidesState?: {
              html: string;
              manifest: { slides: Array<{ title: string; text: string }> };
            };
          }
        ).__oaSlidesState,
    );
    expect(afterTextEdit?.html).toContain("A<br></h1>");
    expect(afterTextEdit?.html).not.toContain("A<br><br>");
    expect(afterTextEdit?.manifest.slides[0]?.text).toHaveLength(4_008);
    expect(afterTextEdit?.manifest.slides[0]?.text.endsWith("TAIL9876")).toBe(
      true,
    );

    // 3. Move nested Title box -> ONLY Title box moves to slide root; <a href="#appendix"><img></a> stays intact!
    const canvasBox = await canvas.boundingBox();
    const titleBox = await titleEl.boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(titleBox).not.toBeNull();
    if (!canvasBox || !titleBox) throw new Error("Missing boxes");
    const savesBeforeMove = await page.evaluate(
      () =>
        (window as unknown as { __oaSlidesState?: { saves: number } })
          .__oaSlidesState?.saves ?? 0,
    );
    await page.mouse.move(
      titleBox.x + titleBox.width / 2,
      titleBox.y + titleBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      titleBox.x + titleBox.width / 2 + 80,
      titleBox.y + titleBox.height / 2 + 40,
      { steps: 5 },
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oaSlidesState?: { saves: number } })
              .__oaSlidesState?.saves ?? 0,
        ),
      )
      .toBeGreaterThan(savesBeforeMove);

    const anchorIntact = await page.evaluate(() => {
      const html =
        (window as unknown as { __oaSlidesState?: { html: string } })
          .__oaSlidesState?.html ?? "";
      const doc = new DOMParser().parseFromString(html, "text/html");
      const img = doc.querySelector(
        '.col-right > a[href="#appendix"] > img[src="https://cdn.example.com/appendix.png"]',
      );
      return Boolean(img);
    });
    expect(anchorIntact).toBe(true);

    // 4. Add shape -> delete shape -> add shape again -> full UUID IDs, distinct and never reused
    await page.locator("[data-slides-add-shape]").click();
    const card = canvas.locator('[data-canvas-el-label="Card"]');
    await expect(card).toBeVisible();
    const firstCardId = await card.getAttribute("data-canvas-el");
    expect(firstCardId).toMatch(
      /^cover-shp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    await page.locator("[data-slides-delete-el]").click();
    await expect(card).toHaveCount(0);

    await page.locator("[data-slides-add-shape]").click();
    await expect(card).toBeVisible();
    const secondCardId = await card.getAttribute("data-canvas-el");
    expect(secondCardId).toMatch(
      /^cover-shp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(secondCardId).not.toBe(firstCardId);
  });
});
