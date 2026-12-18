// #4143 Slice 4: Edit Source Escape Hatch (lazy-loaded CodeMirror 6 + multi-file
// bundle switcher + sniff.ts UTF-8/binary guard + two-origin sandboxed live preview)
// behind Quonfig `artifacts.inline_edit`. Zero sleeps. Supports OA_4143_S4_SHOTS_DIR
// for reviewer visual verification at 1280px and 390px in light & dark modes.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const ARTIFACT_ID = "Cd5fGhJkLm6nPqRs"; // Landing page fixture (owned, v2)
const FLAG = "flags=artifacts.inline_edit";
const SHOTS_DIR = process.env.OA_4143_S4_SHOTS_DIR;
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

const BUNDLE_INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<link rel="stylesheet" href="styles.css" />
<style>
  :root{color-scheme:light;--bg:#eef0f3;--surface:#ffffff;--divider:#e0e3e8;--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--ok:#157a3a}
  @media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--divider:#2c3037;--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--ok:#6fd08f}}
  body{margin:0;padding:18px;background:var(--bg);color:var(--text);font:13.5px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
  .card{background:var(--surface);border:1px solid var(--divider);border-radius:8px;padding:16px;display:grid;gap:8px}
  h1{margin:0;font-size:17px;font-weight:600}
  .pills{display:flex;gap:8px;flex-wrap:wrap}
  .pill{padding:2px 8px;border-radius:999px;background:var(--bg);border:1px solid var(--divider);font-size:11.5px;color:var(--text-2)}
</style>
</head>
<body>
  <article class="card">
    <h1 data-oa-id="blk-title">Q4 Revenue &amp; Pipeline Snapshot</h1>
    <div class="pills">
      <span class="pill">ARR: $1.42M</span>
      <span class="pill">Workspaces: 1,284</span>
      <span class="pill">Live sync active</span>
    </div>
  </article>
</body>
</html>`;

const BUNDLE_STYLES_CSS = `/* Studio KPI overrides */
h1 {
  letter-spacing: -0.015em;
}
.pill {
  font-weight: 500;
}
`;

const BUNDLE_APP_JS = `export function formatArr(millions) {
  return "$" + millions.toFixed(2) + "M";
}
`;

const RAW_MARKDOWN = `---
title: Release Checklist
owner: leo
---

# Release Checklist

Ship **Edit Source** (CodeMirror 6) behind \`artifacts.inline_edit\`.

- Multi-file bundle switcher
- Sandboxed live preview

\`\`\`ts
export const flag = "artifacts.inline_edit";
\`\`\`
`;

const RAW_PYTHON = `"""Revenue aggregation helper."""

def net_new_arr(closed_won: list[float]) -> float:
    return round(sum(closed_won), 2)

if __name__ == "__main__":
    print(net_new_arr([420_000.0, 1_000_000.0]))
`;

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

interface SourceApiMock {
  getRequests: () => Promise<
    Array<{
      editSessionId: string;
      expectedVersion: number;
      files: Array<{ path: string; content: string }>;
    }>
  >;
  setMode: (mode: "ok" | "error500" | "conflict409") => Promise<void>;
}

async function wireSourceFixture(
  page: Page,
  kind: "html-bundle" | "markdown" | "code",
): Promise<SourceApiMock> {
  const baseUrl = test.info().project.use.baseURL ?? "http://localhost:5199";
  const appOrigin = new URL(baseUrl).origin;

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
      return r.fulfill({ contentType, body: readFileSync(filePath) });
    }
    const htmlWithRuntime = BUNDLE_INDEX_HTML.replace(
      "</head>",
      `<script src="/_oa/runtime.js" data-oa-app-origin="${appOrigin}"></script></head>`,
    );
    return r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: htmlWithRuntime,
    });
  });

  await page.addInitScript(
    ({
      id,
      fixtureKind,
      htmlContent,
      cssContent,
      jsContent,
      mdContent,
      pyContent,
    }) => {
      type SourceReq = {
        editSessionId: string;
        expectedVersion: number;
        files: Array<{ path: string; content: string }>;
      };
      const w = window as unknown as {
        __srcRequests?: SourceReq[];
        __srcMode?: "ok" | "error500" | "conflict409";
        __srcVer?: number;
      };
      w.__srcRequests = [];
      w.__srcMode = "ok";
      w.__srcVer = 2;

      const format =
        fixtureKind === "html-bundle"
          ? "html"
          : fixtureKind === "markdown"
            ? "markdown"
            : "code";
      const title =
        fixtureKind === "html-bundle"
          ? "Q4 Revenue Dashboard"
          : fixtureKind === "markdown"
            ? "Release Checklist"
            : "revenue_metrics.py";
      const entry =
        fixtureKind === "html-bundle"
          ? "index.html"
          : fixtureKind === "markdown"
            ? "README.md"
            : "revenue_metrics.py";
      const language = fixtureKind === "code" ? "py" : null;

      const fileMap: Record<string, string> =
        fixtureKind === "html-bundle"
          ? {
              "index.html": htmlContent,
              "styles.css": cssContent,
              "app.js": jsContent,
            }
          : fixtureKind === "markdown"
            ? { "README.md": mdContent }
            : { "revenue_metrics.py": pyContent };

      const manifestFiles =
        fixtureKind === "html-bundle"
          ? [
              {
                path: "index.html",
                size: htmlContent.length,
                contentType: "text/html; charset=utf-8",
              },
              {
                path: "styles.css",
                size: cssContent.length,
                contentType: "text/css; charset=utf-8",
              },
              {
                path: "app.js",
                size: jsContent.length,
                contentType: "text/javascript; charset=utf-8",
              },
              {
                path: "logo.png",
                size: 4096,
                contentType: "image/png",
              },
            ]
          : fixtureKind === "markdown"
            ? [
                {
                  path: "README.md",
                  size: mdContent.length,
                  contentType: "text/markdown; charset=utf-8",
                },
              ]
            : [
                {
                  path: "revenue_metrics.py",
                  size: pyContent.length,
                  contentType: "text/plain; charset=utf-8",
                },
                {
                  path: "weights.bin",
                  size: 16,
                  contentType: "application/octet-stream",
                },
              ];

      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = req.url;

        // Intercept POST /inline-edit/source
        if (
          req.method === "POST" &&
          url.includes(`/api/v1/artifacts/${id}/inline-edit/source`)
        ) {
          const text =
            typeof init?.body === "string" ? init.body : await req.text();
          const body = JSON.parse(text) as SourceReq;
          w.__srcRequests?.push(body);
          if (w.__srcMode === "error500") {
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
          if (w.__srcMode === "conflict409") {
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
          for (const f of body.files) {
            fileMap[f.path] = f.content;
          }
          const prev = body.expectedVersion;
          const cur = w.__srcVer ?? 2;
          const coalesced = cur > 2 && prev === cur;
          if (!coalesced) w.__srcVer = prev + 1;
          return new Response(
            JSON.stringify({
              id,
              version: w.__srcVer,
              previousVersion: prev,
              coalesced,
              editSessionId: body.editSessionId,
              contentHash: "a".repeat(64),
              updatedFiles: body.files.map((f) => f.path),
              url: `/a/${id}`,
            }),
            {
              status: coalesced ? 200 : 201,
              headers: { "content-type": "application/json" },
            },
          );
        }

        // Intercept GET version files
        const filePrefix = `/api/v1/artifacts/${id}/versions/`;
        const filesIdx = url.indexOf("/files/");
        if (req.method === "GET" && url.includes(filePrefix) && filesIdx > 0) {
          const filePath = decodeURIComponent(
            url.slice(filesIdx + "/files/".length).split("?")[0] ?? "",
          );
          if (Object.hasOwn(fileMap, filePath)) {
            return new Response(fileMap[filePath], {
              status: 200,
              headers: { "content-type": "text/plain; charset=utf-8" },
            });
          }
          // Return PNG magic header for binary fixtures
          return new Response(
            new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            },
          );
        }

        const res = await realFetch(input, init);
        if (url.endsWith(`/api/v1/artifacts/${id}`) && req.method === "GET") {
          const data = (await res.json()) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              ...data,
              title,
              format,
              access: "owner",
            }),
            { status: res.status, headers: res.headers },
          );
        }
        if (
          url.includes(`/api/v1/artifacts/${id}/versions`) &&
          !url.includes("/files/") &&
          req.method === "GET"
        ) {
          const versions = (await res.json()) as Array<Record<string, unknown>>;
          return new Response(
            JSON.stringify(
              versions.map((v) => ({
                ...v,
                format,
                entry,
                language,
                files: manifestFiles,
              })),
            ),
            { status: res.status, headers: res.headers },
          );
        }
        return res;
      };
    },
    {
      id: ARTIFACT_ID,
      fixtureKind: kind,
      htmlContent: BUNDLE_INDEX_HTML,
      cssContent: BUNDLE_STYLES_CSS,
      jsContent: BUNDLE_APP_JS,
      mdContent: RAW_MARKDOWN,
      pyContent: RAW_PYTHON,
    },
  );

  return {
    getRequests: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __srcRequests?: Array<{
                editSessionId: string;
                expectedVersion: number;
                files: Array<{ path: string; content: string }>;
              }>;
            }
          ).__srcRequests ?? [],
      ),
    setMode: (mode) =>
      page.evaluate((m) => {
        (window as unknown as { __srcMode?: string }).__srcMode = m;
      }, mode),
  };
}

test.describe("Edit Source escape hatch (#4143 Slice 4)", () => {
  test("flag OFF: zero Edit Source UI and zero CodeMirror chunk fetches", async ({
    page,
  }) => {
    const cmRequests: string[] = [];
    page.on("request", (req) => {
      const u = req.url();
      if (/EditSourcePane|codemirror|@codemirror/i.test(u)) {
        cmRequests.push(u);
      }
    });

    await wireSourceFixture(page, "html-bundle");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${ARTIFACT_ID}`);
    await expect(
      page.getByRole("heading", { name: "Q4 Revenue Dashboard" }),
    ).toBeVisible();
    await expect(page.locator("[data-inline-edit-pen]")).toHaveCount(0);
    await expect(page.locator("[data-edit-source-pane]")).toHaveCount(0);
    expect(cmRequests).toEqual([]);
  });

  test("desktop 1280px (light & dark): lazy CodeMirror 6, multi-file bundle switcher, sandboxed preview, save, error & 409 conflict", async ({
    page,
  }) => {
    const cmChunkUrls: string[] = [];
    page.on("request", (req) => {
      const u = req.url();
      if (/EditSourcePane|CodeMirrorEditor|@codemirror/i.test(u)) {
        cmChunkUrls.push(u);
      }
    });

    const api = await wireSourceFixture(page, "html-bundle");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/a/${ARTIFACT_ID}?${FLAG}`);
    await expect(
      page.getByRole("heading", { name: "Q4 Revenue Dashboard" }),
    ).toBeVisible();

    // CodeMirror chunk MUST NOT load while just viewing the artifact
    expect(cmChunkUrls).toEqual([]);

    // Enter inline edit, then click Edit source
    await page.locator("[data-inline-edit-pen]").click();
    await expect(
      page.locator("[data-inline-edit-source-toggle]"),
    ).toBeVisible();
    await page.locator("[data-inline-edit-source-toggle]").click();

    // Lazy chunk loads and mounts CodeMirror 6 + multi-file switcher + split preview
    await expect(page.locator("[data-edit-source-pane]")).toBeVisible();
    await expect(
      page.locator('[data-source-codemirror][data-source-lang-loaded="html"]'),
    ).toBeVisible();
    await expect(page.locator("[data-source-file-switcher]")).toBeVisible();
    expect(cmChunkUrls.length).toBeGreaterThan(0);

    // Verify all 4 bundle files appear in the switcher (3 text + 1 locked binary)
    await expect(
      page.locator('[data-source-file-tab="index.html"]'),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator('[data-source-file-tab="styles.css"]'),
    ).toBeVisible();
    await expect(page.locator('[data-source-file-tab="app.js"]')).toBeVisible();
    await expect(
      page.locator('[data-source-file-tab="logo.png"]'),
    ).toHaveAttribute("data-binary", "true");

    // Verify sandboxed preview iframe strictly preserves two-origin isolation
    const prevFrame = page.locator("[data-source-preview-frame]");
    await expect(prevFrame).toBeVisible();
    const initialSandbox = (await prevFrame.getAttribute("sandbox")) ?? "";
    expect(initialSandbox).not.toContain("allow-same-origin");
    expect(initialSandbox).not.toContain("allow-top-navigation");

    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-desktop-light-html-bundle");

    // Dark theme visual proof
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-desktop-dark-html-bundle");
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });

    // Clicking binary asset logo.png shows read-only notice (no CodeMirror)
    await page.locator('[data-source-file-tab="logo.png"]').click();
    await expect(page.locator("[data-source-binary-notice]")).toBeVisible();
    await expect(page.locator("[data-source-codemirror]")).toHaveCount(0);

    // Switch back to index.html and edit text in CodeMirror 6
    await page.locator('[data-source-file-tab="index.html"]').click();
    await expect(page.locator("[data-source-codemirror]")).toBeVisible();
    const cmContent = page.locator("[data-oa-cm-editor]");
    await cmContent.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(
      BUNDLE_INDEX_HTML.replace(
        "Q4 Revenue &amp; Pipeline Snapshot",
        "Q4 Revenue &amp; Live Edited Snapshot",
      ),
    );

    // Live opaque-origin preview updates immediately and strictly omits allow-same-origin
    const liveSandbox = (await prevFrame.getAttribute("sandbox")) ?? "";
    expect(liveSandbox).toBe("allow-scripts");
    await expect(
      page.frameLocator("[data-source-preview-frame]").getByRole("heading"),
    ).toContainText("Live Edited Snapshot");

    // Silent auto-save fires POST /inline-edit/source with expectedVersion=2 & ZERO green toast
    await expect
      .poll(async () => (await api.getRequests()).length)
      .toBeGreaterThanOrEqual(1);
    const reqs = await api.getRequests();
    expect(reqs[0]?.expectedVersion).toBe(2);
    expect(reqs[0]?.files[0]?.path).toBe("index.html");
    expect(reqs[0]?.files[0]?.content).toContain("Live Edited Snapshot");
    await expect(page.locator("[data-inline-edit-error]")).toHaveCount(0);

    // Split preview toggle switches cleanly to code-only and back
    const splitBtn = page.locator("[data-source-split-toggle]");
    await expect(splitBtn).toHaveAttribute("aria-pressed", "true");
    await splitBtn.click();
    await expect(splitBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("[data-source-preview-pane]")).toHaveCount(0);
    await splitBtn.click();
    await expect(page.locator("[data-source-preview-pane]")).toBeVisible();

    // Error-only banner on 500 + Retry recovery
    await api.setMode("error500");
    await page.locator('[data-source-file-tab="styles.css"]').click();
    await expect(page.locator("[data-source-meta]")).toContainText("CSS");
    await page.locator("[data-oa-cm-editor]").click();
    await page.keyboard.insertText("/* err test */\n");
    await expect(page.locator("[data-inline-edit-error]")).toBeVisible();
    await api.setMode("ok");
    await page.locator("[data-inline-edit-retry]").click();
    await expect(page.locator("[data-inline-edit-error]")).toHaveCount(0);

    // 409 conflict banner + Keep my edits (v6) recovery
    await api.setMode("conflict409");
    await page.locator("[data-oa-cm-editor]").click();
    await page.keyboard.insertText("/* conflict test */\n");
    await expect(page.locator("[data-inline-edit-conflict]")).toBeVisible();
    await expect(page.locator("[data-inline-edit-keep]")).toContainText(
      "Keep my edits (v6)",
    );
    await api.setMode("ok");
    await page.locator("[data-inline-edit-keep]").click();
    await expect(page.locator("[data-inline-edit-conflict]")).toHaveCount(0);
    const latestReq = (await api.getRequests()).at(-1);
    expect(latestReq?.expectedVersion).toBe(5);
  });

  test("desktop 1280px (light & dark): Markdown raw source editing with scriptless sandboxed preview", async ({
    page,
  }) => {
    const api = await wireSourceFixture(page, "markdown");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/a/${ARTIFACT_ID}?${FLAG}`);
    await expect(
      page.getByRole("heading", { name: "Release Checklist" }),
    ).toBeVisible();

    await page.locator("[data-inline-edit-pen]").click();
    await page.locator("[data-inline-edit-source-toggle]").click();

    await expect(page.locator("[data-edit-source-pane]")).toBeVisible();
    await expect(page.locator("[data-source-meta]")).toContainText("Markdown");

    const cm = page.locator("[data-oa-cm-editor]");
    await cm.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(
      RAW_MARKDOWN.replace("# Release Checklist", "# Release Checklist v2"),
    );

    // Markdown live preview uses scriptless opaque sandbox=""
    const prevFrame = page.locator("[data-source-preview-frame]");
    await expect(prevFrame).toHaveAttribute("sandbox", "");
    await expect(
      page.frameLocator("[data-source-preview-frame]").getByRole("heading"),
    ).toContainText("Release Checklist v2");

    await expect
      .poll(async () => (await api.getRequests()).length)
      .toBeGreaterThanOrEqual(1);
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-desktop-light-markdown");

    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-desktop-dark-markdown");
  });

  test("desktop 1280px (light & dark): code artifact opens CodeMirror 6 directly with inferLanguage() & binary guard", async ({
    page,
  }) => {
    const api = await wireSourceFixture(page, "code");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/a/${ARTIFACT_ID}?${FLAG}`);
    await expect(
      page.getByRole("heading", { name: "revenue_metrics.py" }),
    ).toBeVisible();

    // Clicking Pen on a `code` artifact opens CodeMirror 6 directly (no inline-edit intermediary)
    await page.locator("[data-inline-edit-pen]").click();
    await expect(page.locator("[data-edit-source-pane]")).toBeVisible();
    await expect(
      page.locator('[data-source-codemirror][data-source-lang-loaded="py"]'),
    ).toBeVisible();
    await expect(page.locator("[data-source-meta]")).toContainText("Python");
    await expect(page.locator("[data-source-back-inline]")).toHaveCount(0);
    await expect(page.locator("[data-source-preview-pane]")).toHaveCount(0);

    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-desktop-light-code");

    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-desktop-dark-code");

    // Edit Python code & verify silent auto-save
    await page.locator("[data-oa-cm-editor]").click();
    await page.keyboard.insertText("# updated\n");
    await expect
      .poll(async () => (await api.getRequests()).length)
      .toBeGreaterThanOrEqual(1);

    // Binary file in bundle is locked read-only
    await page.locator('[data-source-file-tab="weights.bin"]').click();
    await expect(page.locator("[data-source-binary-notice]")).toBeVisible();
  });

  test("mobile 390px (light & dark): single-pane CodeMirror with Preview toggle and 0px overflow", async ({
    page,
  }) => {
    await wireSourceFixture(page, "html-bundle");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/a/${ARTIFACT_ID}?${FLAG}`);
    await expect(
      page.getByRole("heading", { name: "Q4 Revenue Dashboard" }),
    ).toBeVisible();

    await page.locator("[data-inline-edit-pen]").click();
    await page.locator("[data-inline-edit-source-toggle]").click();

    await expect(page.locator("[data-edit-source-pane]")).toBeVisible();
    await expect(
      page.locator('[data-source-codemirror][data-source-lang-loaded="html"]'),
    ).toBeVisible();
    // Single-pane on 390px: preview hidden until Preview toggle clicked
    await expect(page.locator("[data-source-preview-pane]")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-mobile-light-source");

    // Dark theme 390px
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-mobile-dark-source");

    // Toggle Preview pane on 390px
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });
    const mobToggle = page.locator("[data-source-mobile-preview-toggle]");
    await expect(mobToggle).toHaveText("Preview");
    await mobToggle.click();
    await expect(mobToggle).toHaveText("Code");
    await expect(page.locator("[data-source-preview-pane]")).toBeVisible();
    await expect(page.locator("[data-source-code-pane]")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await snap(page, "s4-mobile-light-preview");
  });

  test("Design of Record reference captures (when OA_4143_S4_SHOTS_DIR is set)", async ({
    page,
  }) => {
    test.skip(!SHOTS_DIR || !existsSync(MOCK_HTML));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(pathToFileURL(MOCK_HTML).href);
    await page.locator('button[data-mode="source"]').click();
    await page.locator("#viewer-root").scrollIntoViewIfNeeded();
    await snap(page, "mock-desktop-light-source");

    await page.locator('button[data-theme-pick="dark"]').click();
    await snap(page, "mock-desktop-dark-source");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('button[data-theme-pick="light"]').click();
    await page
      .locator('[aria-label="Phone 390px Edit Source and error-only alert"]')
      .scrollIntoViewIfNeeded();
    await snap(page, "mock-mobile-light-source");

    await page.locator('button[data-theme-pick="dark"]').click();
    await snap(page, "mock-mobile-dark-source");
  });
});
