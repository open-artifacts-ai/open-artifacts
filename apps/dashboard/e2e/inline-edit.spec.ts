// #4143 Slice 2: Direct In-Place HTML & Markdown Editing (Two-Origin Safe) behind
// Quonfig `artifacts.inline_edit`. Zero sleeps. Supports OA_4143_S2_SHOTS_DIR for
// reviewer visual capture at desktop 1280px and mobile 390px in light & dark modes,
// plus mock reference captures from /tmp/mock-4143-inline-edit.html.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const HTML_ID = "Cd5fGhJkLm6nPqRs"; // Landing page (html, owned, currentVersion=2)
const MD_ID = "Cd5fGhJkLm6nPqRs"; // Overridden to markdown format in E2E init script
const FLAG = "flags=artifacts.inline_edit";
const SHOTS_DIR =
  process.env.OA_4143_S3_SHOTS_DIR ?? process.env.OA_4143_S2_SHOTS_DIR;
const MOCK_HTML = "/tmp/mock-4143-inline-edit.html";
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

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="oa-format" content="html" />
<style>
  :root{color-scheme:light;--bg:#eef0f3;--surface:#ffffff;--divider:#e0e3e8;--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--ok:#157a3a}
  @media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--divider:#2c3037;--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--ok:#6fd08f}}
  body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
  .page{max-width:820px;margin:0 auto;background:var(--surface);border:1px solid var(--divider);border-radius:10px;padding:22px 24px;display:grid;gap:16px}
  .kicker{font:600 11px/1.3 ui-monospace,monospace;text-transform:uppercase;color:var(--muted)}
  h1{margin:0;font-size:21px;font-weight:600;letter-spacing:-0.015em}
  p{margin:0;color:var(--text-2)}
  .kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
  .kpi{background:var(--bg);border:1px solid var(--divider);border-radius:8px;padding:12px 14px;display:grid;gap:4px}
  .kpi-lbl{font-size:11.5px;color:var(--muted);font-weight:500}
  .kpi-val{font-size:22px;font-weight:600}
  .kpi-sub{font-size:11.5px;color:var(--ok)}
  .widget{background:var(--bg);border:1px solid var(--divider);border-radius:8px;padding:14px 16px;display:grid;gap:10px}
  .widget-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
  @media (max-width:600px){body{padding:12px}.page{padding:14px}.kpis{grid-template-columns:1fr}}
</style>
<script src="/_oa/runtime.js"></script>
</head>
<body>
  <article class="page">
    <div class="kicker">Q4 Executive Report · Sandboxed HTML</div>
    <h1 data-oa-id="hero-heading">Q4 Revenue &amp; Pipeline Snapshot</h1>
    <p>Enterprise self-host trials accelerated after the Quonfig flag rollout.</p>
    <div class="kpis">
      <div class="kpi">
        <span class="kpi-lbl">Net New ARR</span>
        <span class="kpi-val" data-oa-id="kpi-arr">$1.42M</span>
        <span class="kpi-sub">+18% QoQ across Solo &amp; Team</span>
      </div>
      <div class="kpi">
        <span class="kpi-lbl">Active Workspaces</span>
        <span class="kpi-val">1,284</span>
        <span class="kpi-sub">94% weekly retention</span>
      </div>
      <div class="kpi">
        <span class="kpi-lbl">Median Ask Turnaround</span>
        <span class="kpi-val">4m 12s</span>
        <span class="kpi-sub">Down from 19m in Q3</span>
      </div>
    </div>
    <div class="widget">
      <div class="widget-top">
        <strong>Monthly ARR Trend</strong>
        <button type="button" id="export-btn">Export CSV</button>
      </div>
      <svg id="arr-chart" width="240" height="48" viewBox="0 0 240 48" aria-label="ARR bars">
        <rect x="4" y="24" width="28" height="20" rx="3" fill="#2350d0"></rect>
        <rect x="44" y="16" width="28" height="28" rx="3" fill="#2350d0"></rect>
        <rect x="84" y="10" width="28" height="34" rx="3" fill="#2350d0"></rect>
        <rect x="124" y="4" width="28" height="40" rx="3" fill="#2350d0"></rect>
      </svg>
    </div>
  </article>
  <script>window.__oaUntouchedScript = "intact";</script>
</body>
</html>`;

// Inline rendered Markdown fixture matching @oa/render's DOM contract
// (data-oa-md-line / data-oa-md-kind / .oa-codeblock / locked frontmatter)
// so mock E2E never requires packages/render/dist to be prebuilt.
function renderMarkdownShellHtml(appOrigin: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="oa-entry" content="README.md">
<meta name="oa-format" content="markdown">
<meta name="oa-language" content="">
<style>
  :root{color-scheme:light;--bg:#ffffff;--surface:#f6f7f9;--divider:#e0e3e8;--text:#15181c;--text-2:#454c56}
  @media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--divider:#2c3037;--text:#e9ebee;--text-2:#b7bdc6}}
  body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:15px/1.6 ui-sans-serif,system-ui,-apple-system,sans-serif}
  article.oa-doc{max-width:740px;margin:0 auto}
  .oa-codeblock{background:var(--surface);border:1px solid var(--divider);border-radius:8px;padding:12px 14px;overflow:auto}
  .oa-codeblock pre{margin:0;font:13px/1.5 ui-monospace,monospace}
</style>
<script src="/_oa/runtime.js" data-oa-app-origin="${appOrigin}"></script>
<script>
(() => {
  const n = window.__oaShellNonce && window.__oaShellNonce.n;
  window.parent.postMessage(
    n
      ? { oa: 1, type: "hello", protocol: 15, kind: "markdown", nonce: n }
      : { oa: 1, type: "hello", protocol: 15, kind: "markdown" },
    "*",
  );
})();
</script>
</head><body>
  <article class="oa-doc">
    <hr>
    <h2 data-oa-editable="false">title: Release Checklist<br>owner: leo</h2>
    <h1 data-oa-md-line="6" data-oa-md-kind="heading">Release Checklist</h1>
    <p data-oa-md-line="8" data-oa-md-kind="paragraph">Ship surgical inline editing behind the Quonfig flag.</p>
    <ul>
      <li data-oa-md-line="10" data-oa-md-kind="list_item">Verify HTML leaf editing</li>
      <li data-oa-md-line="11" data-oa-md-kind="list_item">Verify Markdown frontmatter stays locked</li>
    </ul>
    <div class="oa-codeblock" data-lang="ts"><pre><code>export const flag = "artifacts.inline_edit";</code></pre></div>
  </article>
</body></html>`;
}

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

interface InlineEditApiMock {
  getRequests: () => Promise<
    Array<{
      editSessionId: string;
      expectedVersion: number;
      patches: Array<{
        locator: Record<string, unknown>;
        beforeText: string;
        afterText: string;
      }>;
    }>
  >;
  setMode: (mode: "ok" | "error500" | "conflict409") => Promise<void>;
}

async function wireContentAndInlineEditApi(
  page: Page,
  kind: "html" | "markdown",
  artifactId: string,
): Promise<InlineEditApiMock> {
  const baseUrl = test.info().project.use.baseURL ?? "http://localhost:5199";
  const appOrigin = new URL(baseUrl).origin;
  const htmlDoc = SAMPLE_HTML.replace(
    '<script src="/_oa/runtime.js"></script>',
    `<script src="/_oa/runtime.js" data-oa-app-origin="${appOrigin}"></script>`,
  );
  await page.context().route("https://content.example.com/**", async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.startsWith("/_oa/")) {
      const name = u.pathname.endsWith("/runtime.js")
        ? (getRuntimeManifest()["src/index.ts"]?.file ?? "")
        : u.pathname.slice("/_oa/".length);
      const filePath = path.join(RUNTIME_DIST, name);
      const contentType = name.endsWith(".css")
        ? "text/css; charset=utf-8"
        : name.endsWith(".woff2")
          ? "font/woff2"
          : "text/javascript; charset=utf-8";
      return r.fulfill({
        contentType,
        body: readFileSync(filePath),
      });
    }
    return r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: kind === "markdown" ? renderMarkdownShellHtml(appOrigin) : htmlDoc,
    });
  });

  // Intercept inline-edit POST before MSW Service Worker via window.fetch wrapper.
  await page.addInitScript(
    ({ id, isMd }) => {
      type ReqBody = {
        editSessionId: string;
        expectedVersion: number;
        patches: Array<{
          locator: Record<string, unknown>;
          beforeText: string;
          afterText: string;
        }>;
      };
      const w = window as unknown as {
        __ieRequests?: ReqBody[];
        __ieMode?: "ok" | "error500" | "conflict409";
        __ieVer?: number;
      };
      w.__ieRequests = [];
      w.__ieMode = "ok";
      w.__ieVer = 2;
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = req.url;
        if (
          req.method === "POST" &&
          url.includes(`/api/v1/artifacts/${id}/inline-edit`)
        ) {
          const text =
            typeof init?.body === "string" ? init.body : await req.text();
          const body = JSON.parse(text) as ReqBody;
          w.__ieRequests?.push(body);
          if (w.__ieMode === "error500") {
            return new Response(
              JSON.stringify({
                error: { code: "internal", message: "Connection lost" },
              }),
              {
                status: 500,
                headers: { "content-type": "application/json" },
              },
            );
          }
          if (w.__ieMode === "conflict409") {
            return new Response(
              JSON.stringify({
                error: {
                  code: "version_conflict",
                  message: "Version 5 is current.",
                  details: {
                    currentVersion: 5,
                    expectedVersion: body.expectedVersion,
                  },
                },
              }),
              {
                status: 409,
                headers: { "content-type": "application/json" },
              },
            );
          }
          const prev = body.expectedVersion;
          const cur = w.__ieVer ?? 2;
          const coalesced = cur > 2 && prev === cur;
          if (!coalesced) w.__ieVer = prev + 1;
          return new Response(
            JSON.stringify({
              id,
              version: w.__ieVer,
              previousVersion: prev,
              coalesced,
              editSessionId: body.editSessionId,
              contentHash: "a".repeat(64),
              appliedPatches: body.patches.length,
              url: `/a/${id}`,
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        const res = await realFetch(input, init);
        if (isMd) {
          if (url.endsWith(`/api/v1/artifacts/${id}`) && req.method === "GET") {
            const data = (await res.json()) as Record<string, unknown>;
            return new Response(
              JSON.stringify({
                ...data,
                format: "markdown",
                title: "Release Checklist",
                access: "owner",
              }),
              { status: res.status, headers: res.headers },
            );
          }
          if (url.includes(`/api/v1/artifacts/${id}/versions/`)) {
            const data = (await res.json()) as Record<string, unknown>;
            return new Response(
              JSON.stringify({
                ...data,
                format: "markdown",
                entry: "README.md",
              }),
              { status: res.status, headers: res.headers },
            );
          }
        }
        return res;
      };
    },
    { id: artifactId, isMd: kind === "markdown" },
  );

  return {
    getRequests: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __ieRequests?: Array<{
                editSessionId: string;
                expectedVersion: number;
                patches: Array<{
                  locator: Record<string, unknown>;
                  beforeText: string;
                  afterText: string;
                }>;
              }>;
            }
          ).__ieRequests ?? [],
      ),
    setMode: async (next) => {
      await page.evaluate((m) => {
        (window as unknown as { __ieMode?: string }).__ieMode = m;
      }, next);
    },
  };
}

test.describe("flag OFF parity (fail closed)", () => {
  test.use({ colorScheme: "light", viewport: { width: 1280, height: 800 } });

  test("hides pen icon and keeps sandboxed iframe untouched when artifacts.inline_edit is OFF", async ({
    page,
  }) => {
    const api = await wireContentAndInlineEditApi(page, "html", HTML_ID);
    await page.goto(`/a/${HTML_ID}`);
    await expect(
      page.getByRole("heading", { name: "Landing page" }),
    ).toBeVisible();
    const frame = page.frameLocator("iframe.oa-vframe");
    await expect(frame.locator('[data-oa-id="hero-heading"]')).toBeVisible();

    await expect(page.locator("[data-inline-edit-pen]")).toHaveCount(0);
    await expect(page.locator("[data-inline-edit-banner]")).toHaveCount(0);
    await expect(frame.locator("[contenteditable]")).toHaveCount(0);
    expect(await api.getRequests()).toHaveLength(0);
    await snap(page, "s2-desktop-light-flag-off");
  });
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Desktop 1280x800 (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 1280, height: 800 },
    });

    test("HTML direct inline editing: pen icon, edit banner, silent auto-save, protected widget cue, error/conflict banners, Ask Agent, and Done teardown", async ({
      page,
    }) => {
      const api = await wireContentAndInlineEditApi(page, "html", HTML_ID);
      await page.goto(`/a/${HTML_ID}?${FLAG}`);
      await expect(
        page.getByRole("heading", { name: "Landing page" }),
      ).toBeVisible();
      const frame = page.frameLocator("iframe.oa-vframe");
      const heading = frame.locator('[data-oa-id="hero-heading"]');
      await expect(heading).toBeVisible();

      const pen = page.locator("[data-inline-edit-pen]");
      await expect(pen).toBeVisible();
      await expect(pen).toHaveAttribute("aria-pressed", "false");
      await snap(page, `s2-desktop-${scheme}-pen-visible`);

      // Enter inline edit mode.
      await pen.click();
      await expect(pen).toHaveAttribute("aria-pressed", "true");
      const banner = page.locator("[data-inline-edit-banner]");
      await expect(banner).toBeVisible();
      await expect(banner).toContainText(
        "Click anywhere to type. Everyone editing sees it as you type, and it saves as you pause. Some parts can't be edited.",
      );
      await expect(heading).toHaveAttribute(
        "contenteditable",
        /plaintext-only|true/,
      );

      // Protected elements stay non-editable.
      await expect(frame.locator("#export-btn")).not.toHaveAttribute(
        "contenteditable",
      );
      await expect(frame.locator("#arr-chart")).not.toHaveAttribute(
        "contenteditable",
      );

      // Focus editable KPI leaf and hover heading to show cues in screenshot.
      const kpi = frame.locator('[data-oa-id="kpi-arr"]');
      await kpi.click();
      await heading.hover();
      await snap(page, `s2-desktop-${scheme}-html-editing`);

      // Edit KPI value -> silent auto-save sends exact oa_id locator + editSessionId + expectedVersion.
      await kpi.evaluate((el) => {
        el.textContent = "$1.58M";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await kpi.blur();

      await expect.poll(async () => (await api.getRequests()).length).toBe(1);
      const firstReq = (await api.getRequests())[0];
      expect(firstReq).toMatchObject({
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "kpi-arr" },
            beforeText: "$1.42M",
            afterText: "$1.58M",
          },
        ],
      });
      // Q1 silent auto-save: zero error, zero success toast.
      await expect(page.locator("[data-inline-edit-error]")).toHaveCount(0);
      await expect(page.locator("[data-inline-edit-conflict]")).toHaveCount(0);

      // Click protected SVG chart -> shows non-editable hint without making it editable.
      await frame.locator("#arr-chart").click();
      const hintVisible = await frame
        .locator("[data-oa-inline-edit-overlay]")
        .evaluate((host) =>
          Boolean(host.shadowRoot?.querySelector(".hint.show")),
        );
      expect(hintVisible).toBe(true);

      // Simulate 500 error -> error banner with Retry.
      await api.setMode("error500");
      await heading.evaluate((el) => {
        el.textContent = "Q4 Revenue & Pipeline (Updated)";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await heading.blur();
      await expect(page.locator("[data-inline-edit-error]")).toBeVisible();
      await snap(page, `s2-desktop-${scheme}-save-error`);

      // Retry succeeds and clears error banner.
      await api.setMode("ok");
      await page.locator("[data-inline-edit-retry]").click();
      await expect(page.locator("[data-inline-edit-error]")).toHaveCount(0);

      // Simulate 409 version conflict -> amber conflict banner.
      await api.setMode("conflict409");
      await heading.evaluate((el) => {
        el.textContent = "Q4 Revenue & Pipeline (Conflict)";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await heading.blur();
      await expect(page.locator("[data-inline-edit-conflict]")).toBeVisible();
      await expect(page.locator("[data-inline-edit-conflict]")).toContainText(
        "Version v5 was published while you were editing",
      );
      await snap(page, `s2-desktop-${scheme}-version-conflict`);

      // Keep my edits retries cleanly against v5.
      await api.setMode("ok");
      await page.locator("[data-inline-edit-keep]").click();
      await expect(page.locator("[data-inline-edit-conflict]")).toHaveCount(0);

      // Ask Agent button opens Comments surface & focuses composer.
      await page.locator("[data-inline-edit-ask]").click();
      await expect(
        page.locator("[data-oa-composer] textarea").first(),
      ).toBeVisible();

      // Done flushes cleanly and tears down contentEditable, preserving script/style.
      await page.locator("[data-inline-edit-done]").click();
      await expect(banner).toHaveCount(0);
      await expect(pen).toHaveAttribute("aria-pressed", "false");
      await expect(frame.locator("[contenteditable]")).toHaveCount(0);
      const scriptIntact = await frame
        .locator("body")
        .evaluate(
          () =>
            (window as unknown as { __oaUntouchedScript?: string })
              .__oaUntouchedScript,
        );
      expect(scriptIntact).toBe("intact");
    });

    test("Markdown direct inline editing: preserves YAML frontmatter & code fences while patching markdown_block", async ({
      page,
    }) => {
      const api = await wireContentAndInlineEditApi(page, "markdown", MD_ID);
      await page.goto(`/a/${MD_ID}?${FLAG}`);
      await expect(
        page.getByRole("heading", { name: "Release Checklist" }),
      ).toBeVisible();

      const frame = page.frameLocator("iframe.oa-vframe");
      const mdH1 = frame.locator("article.oa-doc h1");
      await expect(mdH1).toBeVisible();

      const pen = page.locator("[data-inline-edit-pen]");
      await expect(pen).toBeVisible();
      await pen.click();
      await expect(page.locator("[data-inline-edit-banner]")).toBeVisible();
      await expect(mdH1).toHaveAttribute(
        "contenteditable",
        /plaintext-only|true/,
      );

      // Fenced code block stays non-editable.
      await expect(frame.locator(".oa-codeblock")).not.toHaveAttribute(
        "contenteditable",
      );
      await expect(frame.locator(".oa-codeblock code")).not.toHaveAttribute(
        "contenteditable",
      );

      await mdH1.click();
      await snap(page, `s2-desktop-${scheme}-markdown-editing`);

      // Edit paragraph leaf and verify markdown_block locator.
      const mdP = frame.locator(
        'article.oa-doc p[data-oa-md-kind="paragraph"]',
      );
      await mdP.evaluate((el) => {
        el.textContent = "Ship surgical inline editing behind Quonfig today.";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await mdP.blur();

      await expect.poll(async () => (await api.getRequests()).length).toBe(1);
      const mdReq = (await api.getRequests())[0];
      expect(mdReq?.patches[0]).toMatchObject({
        locator: { kind: "markdown_block", blockKind: "paragraph" },
        beforeText: "Ship surgical inline editing behind the Quonfig flag.",
        afterText: "Ship surgical inline editing behind Quonfig today.",
      });
      expect(typeof mdReq?.patches[0]?.locator.line).toBe("number");

      await page.locator("[data-inline-edit-done]").click();
      await expect(page.locator("[data-inline-edit-banner]")).toHaveCount(0);
    });

    test("Slice 3 live presence pill, remote collaborator focus ring, and real-time remote patch sync", async ({
      page,
    }) => {
      await wireContentAndInlineEditApi(page, "html", HTML_ID);
      let serverWs: { send: (data: string) => void } | null = null;
      await page.routeWebSocket(
        "**/api/v1/artifacts/*/inline-edit/ws",
        (ws) => {
          serverWs = ws;
          ws.send(
            JSON.stringify({
              type: "hello",
              editorKey: "ed-lu",
              baseVersion: 2,
              editSessionId: "ie-e2e-live-1",
              editors: [
                {
                  editorKey: "ed-ar",
                  userId: "u-ar",
                  displayName: "Alex Rivera",
                  initials: "AR",
                  color: "#0d9488",
                  focusedLeafId: "leaf-2",
                  focusedLocator: {
                    kind: "element_path",
                    path: "body > article:nth-of-type(1) > p:nth-of-type(1)",
                  },
                },
                {
                  editorKey: "ed-lu",
                  userId: "u-lu",
                  displayName: "Leo Urbina",
                  initials: "LU",
                  color: "#7c3aed",
                  focusedLeafId: null,
                  focusedLocator: null,
                },
              ],
              liveLeaves: [],
            }),
          );
          ws.onMessage((raw) => {
            const parsed = JSON.parse(String(raw)) as {
              type?: string;
              requestId?: string;
            };
            if (parsed.type === "flush" && parsed.requestId) {
              ws.send(
                JSON.stringify({
                  type: "flushed",
                  requestId: parsed.requestId,
                  ok: true,
                  version: 3,
                }),
              );
            }
          });
        },
      );

      await page.goto(`/a/${HTML_ID}?${FLAG}`);
      await expect(
        page.getByRole("heading", { name: "Landing page" }),
      ).toBeVisible();
      const frame = page.frameLocator("iframe.oa-vframe");
      await expect(frame.locator('[data-oa-id="hero-heading"]')).toBeVisible();

      await page.locator("[data-inline-edit-pen]").click();
      const presence = page.locator("[data-inline-edit-presence]");
      await expect(presence).toBeVisible();
      await expect(presence).toContainText("AR");
      await expect(presence).toContainText("LU");
      await expect(presence).toContainText("2 editing live");

      // Remote collaborator focus outline + name tag appear inside the sandboxed iframe.
      const remoteParagraph = frame.locator("article.page > p").first();
      await expect(remoteParagraph).toHaveAttribute(
        "data-oa-inline-remote-focus",
        "ed-ar",
      );
      const remoteTagText = await frame
        .locator("[data-oa-inline-edit-overlay]")
        .evaluate(
          (host) =>
            host.shadowRoot?.querySelector(".remote-tag")?.textContent ?? "",
        );
      expect(remoteTagText).toBe("Alex Rivera · editing");

      // Remote collaborator live patch updates the paragraph in real time.
      expect(serverWs).not.toBeNull();
      (serverWs as unknown as { send: (data: string) => void }).send(
        JSON.stringify({
          type: "patch",
          editorKey: "ed-ar",
          userId: "u-ar",
          leafId: "leaf-2",
          locator: {
            kind: "element_path",
            path: "body > article:nth-of-type(1) > p:nth-of-type(1)",
          },
          beforeText:
            "Enterprise self-host trials accelerated after the Quonfig flag rollout.",
          afterText:
            "Q4 pipeline conversion reached 34.2% following live multi-editor sync.",
          clientSeq: 1,
        }),
      );
      await expect(remoteParagraph).toHaveText(
        "Q4 pipeline conversion reached 34.2% following live multi-editor sync.",
      );
      await snap(page, `s3-desktop-${scheme}-live-presence`);

      await page.locator("[data-inline-edit-done]").click();
      await expect(page.locator("[data-inline-edit-banner]")).toHaveCount(0);
    });
  });

  test.describe(`Mobile 390x844 (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 390, height: 844 },
    });

    test("390px pen icon, stacked edit banner, and error banner with zero horizontal overflow", async ({
      page,
    }) => {
      const api = await wireContentAndInlineEditApi(page, "html", HTML_ID);
      await page.goto(`/a/${HTML_ID}?${FLAG}`);
      await expect(
        page.getByRole("heading", { name: "Landing page" }),
      ).toBeVisible();
      const frame = page.frameLocator("iframe.oa-vframe");
      await expect(frame.locator('[data-oa-id="hero-heading"]')).toBeVisible();

      const pen = page.locator("[data-inline-edit-pen]");
      await expect(pen).toBeVisible();
      await expectNoHorizontalOverflow(page);

      await pen.click();
      await expect(page.locator("[data-inline-edit-banner]")).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await snap(page, `s2-mobile-${scheme}-html-editing`);

      await api.setMode("error500");
      const kpi = frame.locator('[data-oa-id="kpi-arr"]');
      await kpi.evaluate((el) => {
        el.textContent = "$1.99M";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await kpi.blur();
      await expect(page.locator("[data-inline-edit-error]")).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await snap(page, `s2-mobile-${scheme}-save-error`);
    });

    test("Slice 3 390px live presence pill and remote collaborator cue with zero horizontal overflow", async ({
      page,
    }) => {
      await wireContentAndInlineEditApi(page, "html", HTML_ID);
      await page.routeWebSocket(
        "**/api/v1/artifacts/*/inline-edit/ws",
        (ws) => {
          ws.send(
            JSON.stringify({
              type: "hello",
              editorKey: "ed-lu",
              baseVersion: 2,
              editSessionId: "ie-e2e-mob-1",
              editors: [
                {
                  editorKey: "ed-ar",
                  userId: "u-ar",
                  displayName: "Alex Rivera",
                  initials: "AR",
                  color: "#0d9488",
                  focusedLeafId: "leaf-2",
                  focusedLocator: {
                    kind: "element_path",
                    path: "body > article:nth-of-type(1) > p:nth-of-type(1)",
                  },
                },
                {
                  editorKey: "ed-lu",
                  userId: "u-lu",
                  displayName: "Leo Urbina",
                  initials: "LU",
                  color: "#7c3aed",
                  focusedLeafId: null,
                  focusedLocator: null,
                },
              ],
              liveLeaves: [],
            }),
          );
        },
      );

      await page.goto(`/a/${HTML_ID}?${FLAG}`);
      await expect(
        page.getByRole("heading", { name: "Landing page" }),
      ).toBeVisible();
      const frame = page.frameLocator("iframe.oa-vframe");
      await expect(frame.locator('[data-oa-id="hero-heading"]')).toBeVisible();

      await page.locator("[data-inline-edit-pen]").click();
      const presence = page.locator("[data-inline-edit-presence]");
      await expect(presence).toBeVisible();
      await expect(presence).toContainText("2 live");
      await expect(frame.locator("article.page > p").first()).toHaveAttribute(
        "data-oa-inline-remote-focus",
        "ed-ar",
      );
      await expectNoHorizontalOverflow(page);
      await snap(page, `s3-mobile-${scheme}-live-presence`);
    });
  });
}

test.describe("Mock reference captures (when OA_4143_S2_SHOTS_DIR is set)", () => {
  test("captures Design of Record mock at 1280px and 390px in light & dark", async ({
    page,
  }) => {
    if (!SHOTS_DIR || !existsSync(MOCK_HTML)) {
      test.skip();
      return;
    }
    const url = pathToFileURL(MOCK_HTML).href;
    for (const width of [1280, 390] as const) {
      await page.setViewportSize({
        width,
        height: width === 1280 ? 800 : 844,
      });
      await page.goto(url);
      for (const scheme of ["light", "dark"] as const) {
        await page.locator(`[data-theme-pick="${scheme}"]`).click();
        await page.locator('[data-mode="inline"]').click();
        await snap(
          page,
          `mock-${width === 1280 ? "desktop" : "mobile"}-${scheme}-inline`,
        );
        if (width === 1280) {
          await page.locator('[data-mode="error"]').click();
          await snap(page, `mock-desktop-${scheme}-error`);
          await page.locator('[data-mode="conflict"]').click();
          await snap(page, `mock-desktop-${scheme}-conflict`);
        }
      }
    }
  });
});
