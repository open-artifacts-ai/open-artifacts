// #5250: Rich CSS/Grid/Gradient/SVG slide decks keep the real slide iframe visible
// instead of being flattened behind the lossy SlidesVisualCanvas (Phase 0), and
// support #4143 in-place text editing directly on the active .os-page (Phase 1).
// Deterministic Playwright mock E2E spec — ZERO sleeps (`pnpm check-no-sleeps`).
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const RUNTIME_DIST = path.join(process.cwd(), "../../packages/runtime/dist");
let cachedRuntimeManifest: Record<string, { file: string }> | null = null;
function getRuntimeManifest(): Record<string, { file: string }> {
  if (!cachedRuntimeManifest) {
    cachedRuntimeManifest = JSON.parse(
      readFileSync(path.join(RUNTIME_DIST, "runtime.manifest.json"), "utf8"),
    ) as Record<string, { file: string }>;
  }
  return cachedRuntimeManifest;
}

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
      localStorage.setItem("oa:theme", theme);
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
                createdBy: { id: "u1", email: "leo@example.com", name: "Leo" },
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

async function wireRichDeckInlineEditMock(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const appOrigin = `http://localhost:${Number(process.env.OA_E2E_PORT) || 5199}`;
  const manifest = getRuntimeManifest();
  const entryFile = manifest["src/index.ts"]?.file ?? "";

  let storedHtml = RICH_DECK_HTML.replace(
    "</head>",
    `<script src="/_oa/runtime.js" data-oa-app-origin="${appOrigin}"></script>\n</head>`,
  );
  const savedUpdates: Array<{ html: string; manifest: typeof RICH_MANIFEST }> =
    [];

  await page.context().route("https://content.example.com/**", async (r) => {
    const reqUrl = new URL(r.request().url());
    if (reqUrl.pathname === "/_oa/runtime.js") {
      await r.fulfill({
        contentType: "application/javascript; charset=utf-8",
        body: readFileSync(path.join(RUNTIME_DIST, entryFile), "utf8"),
      });
      return;
    }
    if (reqUrl.pathname.startsWith("/_oa/")) {
      const file = reqUrl.pathname.slice("/_oa/".length);
      await r.fulfill({
        contentType: "application/javascript; charset=utf-8",
        body: readFileSync(path.join(RUNTIME_DIST, file), "utf8"),
      });
      return;
    }
    await r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: storedHtml,
    });
  });

  await page.exposeFunction(
    "__oaPersistRichSlide",
    (nextHtml: string, nextManifest: typeof RICH_MANIFEST) => {
      storedHtml = nextHtml;
      savedUpdates.push({ html: nextHtml, manifest: nextManifest });
    },
  );

  await page.addInitScript(
    ({ id, initialHtml, initialManifest }) => {
      if (window.top !== window) return;
      localStorage.setItem("oa:theme", "light");
      const w = window as unknown as {
        __iePayloads?: Array<Record<string, unknown>>;
        __slidesEditPayloads?: Array<Record<string, unknown>>;
        __ieHtml?: string;
        __ieManifest?: typeof initialManifest;
        __ieNotes?: Record<string, string>;
        __ieVer?: number;
        __oaPersistRichSlide?: (
          html: string,
          manifest: typeof initialManifest,
        ) => Promise<void>;
      };
      w.__iePayloads = [];
      w.__slidesEditPayloads = [];
      const savedHtml = sessionStorage.getItem("oa.test.richHtml");
      const savedManifest = sessionStorage.getItem("oa.test.richManifest");
      const savedVer = sessionStorage.getItem("oa.test.richVer");
      const savedNotes = sessionStorage.getItem("oa.test.richNotes");
      w.__ieHtml = savedHtml ?? initialHtml;
      w.__ieManifest = savedManifest
        ? (JSON.parse(savedManifest) as typeof initialManifest)
        : initialManifest;
      w.__ieNotes = savedNotes
        ? (JSON.parse(savedNotes) as Record<string, string>)
        : { title: "Opening pitch talking point." };
      w.__ieVer = savedVer ? Number(savedVer) : 2;
      if (savedHtml && w.__ieManifest) {
        void w.__oaPersistRichSlide?.(savedHtml, w.__ieManifest);
      }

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
                "slides.manual_edit": true,
                "artifacts.inline_edit": true,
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
              currentVersion: w.__ieVer ?? 2,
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
          const cur = w.__ieVer ?? 2;
          return new Response(
            JSON.stringify([
              {
                version: cur,
                entry: "index.html",
                format: "slides",
                language: null,
                message: null,
                createdAt: "2026-12-19T00:00:00.000Z",
                createdBy: {
                  id: "u1",
                  email: "leo@example.com",
                  name: "Leo",
                },
                agent: null,
                contentHash: `hash-rich-v${cur}`,
                textIndexed: true,
                files: [
                  {
                    path: "index.html",
                    size: (w.__ieHtml ?? "").length,
                    contentType: "text/html; charset=utf-8",
                  },
                  {
                    path: "slides.json",
                    size: JSON.stringify(w.__ieManifest ?? initialManifest)
                      .length,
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
          new RegExp(`^/api/v1/artifacts/${id}/versions/\\d+$`).test(p)
        ) {
          const cur = w.__ieVer ?? 2;
          return new Response(
            JSON.stringify({
              version: cur,
              entry: "index.html",
              format: "slides",
              language: null,
              message: null,
              createdAt: "2026-12-19T00:00:00.000Z",
              createdBy: { id: "u1", email: "leo@example.com", name: "Leo" },
              agent: null,
              contentHash: `hash-rich-v${cur}`,
              textIndexed: true,
              files: [
                {
                  path: "index.html",
                  size: (w.__ieHtml ?? "").length,
                  contentType: "text/html; charset=utf-8",
                },
                {
                  path: "slides.json",
                  size: JSON.stringify(w.__ieManifest ?? initialManifest)
                    .length,
                  contentType: "application/json; charset=utf-8",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "GET" &&
          p === `/api/v1/artifacts/${id}/content-url`
        ) {
          const cur = w.__ieVer ?? 2;
          return new Response(
            JSON.stringify({
              url: `https://content.example.com/p/${id}/v${cur}/__view`,
              expiresAt: null,
              version: cur,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "GET" &&
          new RegExp(
            `^/api/v1/artifacts/${id}/versions/\\d+/files/slides\\.json$`,
          ).test(p)
        ) {
          return new Response(
            JSON.stringify(w.__ieManifest ?? initialManifest),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        if (
          req.method === "GET" &&
          new RegExp(
            `^/api/v1/artifacts/${id}/versions/\\d+/files/index\\.html$`,
          ).test(p)
        ) {
          return new Response(w.__ieHtml ?? initialHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (
          req.method === "GET" &&
          new RegExp(
            `^/api/v1/artifacts/${id}/versions/\\d+/presenter-notes$`,
          ).test(p)
        ) {
          return new Response(JSON.stringify({ notes: w.__ieNotes ?? {} }), {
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
          w.__slidesEditPayloads?.push(
            body as unknown as Record<string, unknown>,
          );
          const cur = w.__ieVer ?? 2;
          if (body.expectedVersion !== cur) {
            return new Response(
              JSON.stringify({
                error: {
                  code: "version_conflict",
                  message: `Version ${cur} is current.`,
                  details: {
                    currentVersion: cur,
                    expectedVersion: body.expectedVersion,
                  },
                },
              }),
              { status: 409, headers: { "content-type": "application/json" } },
            );
          }
          const wSlides = w as unknown as {
            __lastSlidesEditSessionId?: string;
          };
          const sameSession =
            typeof body.editSessionId === "string" &&
            wSlides.__lastSlidesEditSessionId === body.editSessionId;
          const nextVer = sameSession ? cur : cur + 1;
          wSlides.__lastSlidesEditSessionId = body.editSessionId;
          const coalesced = sameSession;
          const updatedFiles: string[] = [];
          const fileDigests: Record<string, string> = {};
          let nextHtml = w.__ieHtml ?? initialHtml;
          let nextManifest = w.__ieManifest ?? initialManifest;
          for (const f of body.files ?? []) {
            updatedFiles.push(f.path);
            fileDigests[f.path] = `hash-rich-v${nextVer}`;
            if (f.path === "index.html") nextHtml = f.content;
            if (f.path === "slides.json") {
              nextManifest = JSON.parse(f.content) as typeof initialManifest;
            }
          }
          const nextNotes = body.presenterNotes ?? w.__ieNotes ?? {};
          w.__ieHtml = nextHtml;
          w.__ieManifest = nextManifest;
          w.__ieNotes = nextNotes;
          w.__ieVer = nextVer;
          sessionStorage.setItem("oa.test.richHtml", nextHtml);
          sessionStorage.setItem(
            "oa.test.richManifest",
            JSON.stringify(nextManifest),
          );
          sessionStorage.setItem(
            "oa.test.richNotes",
            JSON.stringify(nextNotes),
          );
          sessionStorage.setItem("oa.test.richVer", String(nextVer));
          await w.__oaPersistRichSlide?.(nextHtml, nextManifest);
          return new Response(
            JSON.stringify({
              id,
              version: nextVer,
              previousVersion: coalesced ? Math.max(1, cur - 1) : cur,
              coalesced,
              editSessionId: body.editSessionId,
              contentHash: `hash-rich-v${nextVer}`,
              updatedFiles,
              fileDigests,
              presenterNotes: nextNotes,
              url: `${location.origin}/a/${id}`,
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }

        if (
          req.method === "POST" &&
          p === `/api/v1/artifacts/${id}/inline-edit`
        ) {
          const text =
            typeof init?.body === "string" ? init.body : await req.text();
          const body = JSON.parse(text) as {
            editSessionId: string;
            expectedVersion: number;
            patches: Array<{
              locator: { kind: string; path?: string; oaId?: string };
              beforeText: string;
              afterText: string;
            }>;
          };
          w.__iePayloads?.push(body as unknown as Record<string, unknown>);
          const prev = w.__ieVer ?? 2;
          if (body.expectedVersion !== prev) {
            return new Response(
              JSON.stringify({
                error: {
                  code: "version_conflict",
                  message: `Version ${prev} is current.`,
                  details: {
                    currentVersion: prev,
                    expectedVersion: body.expectedVersion,
                  },
                },
              }),
              { status: 409, headers: { "content-type": "application/json" } },
            );
          }
          let nextHtml = w.__ieHtml ?? initialHtml;
          let nextManifest = w.__ieManifest ?? initialManifest;
          for (const patch of body.patches) {
            nextHtml = nextHtml.replace(patch.beforeText, patch.afterText);
            if (nextManifest.slides.some((s) => s.title === patch.beforeText)) {
              nextManifest = {
                ...nextManifest,
                slides: nextManifest.slides.map((s) =>
                  s.title === patch.beforeText
                    ? { ...s, title: patch.afterText }
                    : s,
                ),
              };
            }
          }
          const nextVer = prev + 1;
          w.__ieHtml = nextHtml;
          w.__ieManifest = nextManifest;
          w.__ieVer = nextVer;
          sessionStorage.setItem("oa.test.richHtml", nextHtml);
          sessionStorage.setItem(
            "oa.test.richManifest",
            JSON.stringify(nextManifest),
          );
          sessionStorage.setItem("oa.test.richVer", String(nextVer));
          await w.__oaPersistRichSlide?.(nextHtml, nextManifest);
          return new Response(
            JSON.stringify({
              id,
              version: nextVer,
              previousVersion: prev,
              coalesced: false,
              editSessionId: body.editSessionId,
              contentHash: `hash-rich-v${nextVer}`,
              appliedPatches: body.patches.length,
              url: `${location.origin}/a/${id}`,
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }

        return realFetch(input, init);
      };
    },
    { id: DECK_ID, initialHtml: storedHtml, initialManifest: RICH_MANIFEST },
  );

  await page.route(`**/api/v1/artifacts/${DECK_ID}/inline-edit/ws`, (r) =>
    r.abort(),
  );

  return { savedUpdates };
}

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
  await activeH1.click();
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
  await activeH1.click();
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
  await slide1H1.click();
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
  await slide5Heading.click();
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
