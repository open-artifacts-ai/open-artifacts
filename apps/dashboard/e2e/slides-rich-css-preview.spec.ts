// #5250: Rich CSS/Grid/Gradient/SVG slide decks keep the real slide iframe visible
// instead of being flattened behind the lossy SlidesVisualCanvas.
// Deterministic Playwright mock E2E spec — ZERO sleeps (`pnpm check-no-sleeps`).
import { expect, type Page, test } from "@playwright/test";

const DECK_ID = "Cd5fGhJkLm6nPqRs";

const RICH_MANIFEST = {
  schemaVersion: 1,
  assets: [],
  slides: [
    {
      id: "title",
      title: "The context layer.",
      text: "Keep every artifact, decision, and memory in one open workspace.",
      alt: [],
    },
    {
      id: "problem",
      title: "AI work is trapped in chat transcripts.",
      text: "Specs and decisions disappear in scrollback.",
      alt: [],
    },
    {
      id: "closing",
      title: "Thank you.",
      text: "Open Artifacts.",
      alt: [],
    },
  ],
};

const RICH_DECK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="oa-format" content="slides" />
<title>Pitch Deck Repro</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #0b0d0f; overflow: hidden; font-family: system-ui, -apple-system, sans-serif; }
  h1, h2, p { margin: 0; }
  .os-stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: #0b0d0f; }
  .os-frame { width: 100%; height: 100%; position: relative; overflow: hidden; }
  .os-page { position: absolute; inset: 0; }
  .os-page[hidden] { display: none !important; }
  .slide { width: 100%; height: 100%; display: flex; flex-direction: column; padding: 36px 48px; }
  .s-cobalt {
    color: #ffffff;
    background:
      linear-gradient(225deg, rgba(140, 170, 255, 0.45) 0%, rgba(140, 170, 255, 0) 46%),
      radial-gradient(80% 70% at 0% 100%, #15308f 0%, rgba(21, 48, 143, 0) 62%),
      #2350d0;
  }
  .s-light { background: #eef0f3; color: #15181c; }
  .deck-top { display: flex; align-items: center; justify-content: space-between; padding-bottom: 16px; border-bottom: 1px solid rgba(255,255,255,0.2); margin-bottom: 24px; }
  .s-light .deck-top { border-bottom-color: #d6dbe3; }
  .brand-lockup { display: inline-flex; align-items: center; gap: 10px; font-weight: 600; }
  .oa-mark { width: 32px; height: 32px; flex: none; }
  .hero-grid { flex: 1; display: grid; grid-template-columns: 1.05fr 0.95fr; gap: 32px; align-items: center; }
  .tile { background: #ffffff; color: #15181c; border-radius: 18px; padding: 24px; border: 1px solid #e0e3e8; box-shadow: 0 18px 40px -16px rgba(10, 20, 60, 0.4); }
  .os-counter { position: fixed; right: 14px; bottom: 10px; font: 600 12px/1 ui-monospace, monospace; color: rgba(255,255,255,0.75); }
</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0">
    <section data-slide-id="title" class="slide s-cobalt">
      <header class="deck-top">
        <div class="brand-lockup">
          <svg class="oa-mark" viewBox="0 0 32 32" aria-label="Open Artifacts mark"><rect x="2" y="2" width="28" height="28" rx="6" fill="#ffffff" fill-opacity="0.2"/><path d="M9 16h14M16 9v14" stroke="#ffffff" stroke-width="2.5"/></svg>
          <span>Open Artifacts</span>
        </div>
        <span>01 / 03</span>
      </header>
      <div class="hero-grid">
        <div>
          <h1 style="font-size:40px;line-height:1.05;margin-bottom:12px;">The context layer.</h1>
          <p style="font-size:18px;opacity:0.9;">Keep every artifact, decision, and memory in one open workspace.</p>
        </div>
        <div class="tile" data-testid="hero-tile">
          <h2>Live workspace</h2>
          <p>Styled card rendered by real CSS Grid &amp; gradients.</p>
        </div>
      </div>
    </section>
  </div>
  <div class="os-page" data-idx="1" hidden>
    <section data-slide-id="problem" class="slide s-light">
      <header class="deck-top">
        <div class="brand-lockup"><span>Open Artifacts</span></div>
        <span>02 / 03</span>
      </header>
      <div class="hero-grid">
        <article class="tile"><h2>Problem</h2><p>AI work is trapped in chat transcripts.</p></article>
        <article class="tile"><h2>Solution</h2><p>Durable, versioned artifacts.</p></article>
      </div>
    </section>
  </div>
  <div class="os-page" data-idx="2" hidden>
    <section data-slide-id="closing" class="slide s-cobalt">
      <div class="hero-grid"><h1>Thank you.</h1><div class="tile"><p>Open Artifacts.</p></div></div>
    </section>
  </div>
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
    if (m.type === 'slides.goto' && typeof m.index === 'number') { show(m.index); report(); return; }
  });
})();
</script>
</body>
</html>`;

async function wireRichDeckMock(
  page: Page,
  opts: { theme: "light" | "dark"; hosted?: boolean },
) {
  await page.context().route("https://content.example.com/**", async (r) => {
    await r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: RICH_DECK_HTML,
    });
  });

  await page.addInitScript(
    ({ id, manifest, html, theme, hosted }) => {
      localStorage.setItem("oa.theme", theme);
      const currentVersion = 2;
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
              ...(hosted ? { mode: "hosted", hosted: true } : {}),
              flags: {
                ...flags,
                "slides.enabled": true,
                "slides.manual_edit": true,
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
              title: "Pitch Deck Repro",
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
          return new Response(
            JSON.stringify([
              {
                version: currentVersion,
                entry: "index.html",
                format: "slides",
                language: null,
                message: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                createdBy: { id: "u1", name: "Leo" },
                agent: null,
                contentHash: "hash-rich-v2",
                textIndexed: true,
                files: [
                  {
                    path: "index.html",
                    size: html.length,
                    contentType: "text/html; charset=utf-8",
                  },
                  {
                    path: "slides.json",
                    size: JSON.stringify(manifest).length,
                    contentType: "application/json; charset=utf-8",
                  },
                ],
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "GET" &&
          p === `/api/v1/artifacts/${id}/content-url`
        ) {
          return new Response(
            JSON.stringify({
              url: `https://content.example.com/p/${id}/v${currentVersion}/__view`,
              expiresAt: null,
              version: currentVersion,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "GET" &&
          p ===
            `/api/v1/artifacts/${id}/versions/${currentVersion}/files/slides.json`
        ) {
          return new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (
          req.method === "GET" &&
          p ===
            `/api/v1/artifacts/${id}/versions/${currentVersion}/files/index.html`
        ) {
          return new Response(html, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (
          req.method === "GET" &&
          p ===
            `/api/v1/artifacts/${id}/versions/${currentVersion}/presenter-notes`
        ) {
          return new Response(
            JSON.stringify({
              notes: { title: "Opening pitch talking point." },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return realFetch(input, init);
      };
    },
    {
      id: DECK_ID,
      manifest: RICH_MANIFEST,
      html: RICH_DECK_HTML,
      theme: opts.theme,
      hosted: opts.hosted ?? false,
    },
  );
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
