// A styled deck (grid, gradients, SVG) and the mock API behind it, shared by the
// slide specs (#5250, #5257).
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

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

export const DECK_ID = "Cd5fGhJkLm6nPqRs";

export const RICH_MANIFEST = {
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

export const RICH_DECK_HTML = `<!doctype html>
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

export async function wireRichDeckMock(
  page: Page,
  opts: { theme: "light" | "dark"; hosted?: boolean },
) {
  const appOrigin = `http://localhost:${Number(process.env.OA_E2E_PORT) || 5199}`;
  const runtimeManifest = getRuntimeManifest();
  const entryFile = runtimeManifest["src/index.ts"]?.file ?? "";
  const deckHtml = RICH_DECK_HTML.replace(
    "</head>",
    `<script src="/_oa/runtime.js" data-oa-app-origin="${appOrigin}"></script>\n</head>`,
  );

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
      body: deckHtml,
    });
  });

  await page.addInitScript(
    ({ id, manifest, html, theme, hosted }) => {
      if (window.top !== window) return;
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
      html: deckHtml,
      theme: opts.theme,
      hosted: opts.hosted ?? false,
    },
  );

  await page.route(`**/api/v1/artifacts/${DECK_ID}/inline-edit/ws`, (r) =>
    r.abort(),
  );
}

export async function wireRichDeckInlineEditMock(
  page: Page,
  opts: {
    theme?: "light" | "dark";
    hosted?: boolean;
    width?: number;
    height?: number;
    html?: string;
    manifest?: typeof RICH_MANIFEST;
  } = {},
) {
  await page.setViewportSize({
    width: opts.width ?? 1280,
    height: opts.height ?? 800,
  });
  const appOrigin = `http://localhost:${Number(process.env.OA_E2E_PORT) || 5199}`;
  const manifest = getRuntimeManifest();
  const entryFile = manifest["src/index.ts"]?.file ?? "";

  let storedHtml = (opts.html ?? RICH_DECK_HTML).replace(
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
    ({ id, initialHtml, initialManifest, theme, hosted }) => {
      if (window.top !== window) return;
      localStorage.setItem("oa:theme", theme);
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
              ...(hosted ? { mode: "hosted", hosted: true } : {}),
              flags: {
                ...flags,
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
          await (window as unknown as { __holdSlidesEdit?: Promise<void> })
            .__holdSlidesEdit;
          const fail = (window as unknown as { __failSlidesEdit?: number })
            .__failSlidesEdit;
          if (fail)
            return new Response(
              JSON.stringify({
                error: { code: "internal", message: "Something went wrong." },
              }),
              {
                status: fail,
                headers: { "content-type": "application/json" },
              },
            );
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
    {
      id: DECK_ID,
      initialHtml: storedHtml,
      initialManifest: opts.manifest ?? RICH_MANIFEST,
      theme: opts.theme ?? "light",
      hosted: opts.hosted ?? false,
    },
  );

  await page.route(`**/api/v1/artifacts/${DECK_ID}/inline-edit/ws`, (r) =>
    r.abort(),
  );

  return { savedUpdates };
}
