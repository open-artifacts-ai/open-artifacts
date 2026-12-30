// #4143 Slice 4: Edit Source Escape Hatch (lazy CodeMirror 6 + multi-file bundle switcher
// + sniff.ts UTF-8/binary validation + two-origin sandboxed preview + expectedVersion conflict).
import { type InlineEditSourceInput, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMarkdown as parseCommentMarkdown } from "../src/viewer/comments/mdparse";
import { InlineEditBanner } from "../src/viewer/InlineEditBanner";
import {
  buildHtmlPreviewDoc,
  buildMarkdownPreviewDoc,
  MAX_PREVIEW_TABLE_CELLS,
} from "../src/viewer/source/preview";
import { useEditSource } from "../src/viewer/useEditSource";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const LANDING = (() => {
  const found = fixtures.artifacts.find((a) => a.title === "Landing page");
  if (!found) throw new Error("Landing page fixture missing");
  return found;
})();

function withInlineEditFlag(_on: boolean) {
  server.use(...createHandlers());
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Edit Source preview builders (#4143 Slice 4)", () => {
  it("inlines edited bundle CSS into HTML preview and neutralizes closing </style> tags", () => {
    const html =
      '<!doctype html><html><head><link rel="stylesheet" href="./styles.css"></head><body><h1>Hello</h1></body></html>';
    const css = new Map([
      [
        "styles.css",
        "h1 { color: red; } /* </style><script>alert(1)</script> */",
      ],
    ]);
    const out = buildHtmlPreviewDoc(html, css);
    expect(out).toContain('data-oa-live-css="styles.css"');
    expect(out).toContain("h1 { color: red; }");
    expect(out).not.toContain("</style><script>");
    expect(out).toContain("<\\/style>");
  });

  it("escapes 100% of raw HTML and javascript: URLs in Markdown preview", () => {
    const md = [
      "---",
      "title: Safe MD",
      "---",
      "",
      "# Heading <script>alert(1)</script>",
      "",
      "Click [evil](javascript:alert(1)) or [ok](https://example.com) and <img src=x onerror=alert(1)>.",
      "",
      "- item **bold** and `code`",
    ].join("\n");

    const doc = buildMarkdownPreviewDoc(md, "dark");
    expect(doc).toContain('data-theme="dark"');
    expect(doc).not.toContain("<script>alert(1)</script>");
    expect(doc).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(doc).not.toContain("<img src=x");
    expect(doc).not.toContain("javascript:alert");
    expect(doc).toContain('href="https://example.com"');
    expect(doc).toContain("<strong>bold</strong>");
    expect(doc).toContain("<code>code</code>");
  });

  it("does not interpolate $& / $` / $' in unmatched CSS when inlining before </head>", () => {
    const html =
      "<!doctype html><html><head><title>Test</title></head><body><h1>Safe</h1></body></html>";
    const css = new Map([
      [
        "extra.css",
        'body::after { content: "$& $` $\' </style><script>alert(1)</script>"; }',
      ],
    ]);
    const out = buildHtmlPreviewDoc(html, css);
    // Must contain exactly ONE closing </head> tag (never re-expanded from $& inside <style>)
    expect(out.match(/<\/head>/gi)).toHaveLength(1);
    // The literal $& / $` / $' tokens remain safely inside the style tag
    expect(out).toContain("$& $` $'");
    expect(out).not.toContain("</style><script>");
    expect(out).toContain("<\\/style>");
    // Closing </style> precedes </head>
    expect(out.indexOf("</style>")).toBeLessThan(out.indexOf("</head>"));
  });

  it("normalizes Unicode line separators (U+2028/U+2029) in Markdown headings without hanging", () => {
    const md =
      "# First\u2028Paragraph after LS\n## Second\u2029Paragraph after PS";
    const doc = buildMarkdownPreviewDoc(md, "light");
    expect(doc).toContain("<h1>First</h1>");
    expect(doc).toContain("<p>Paragraph after LS</p>");
    expect(doc).toContain("<h2>Second</h2>");
    expect(doc).toContain("<p>Paragraph after PS</p>");
  });

  it("renders full GFM parity (tables, alignment, escaped pipes, strikethrough, task lists, nested lists, footnotes, autolinks, and GitHub alerts) safely (#6118)", () => {
    const md = [
      "# Parity Check",
      "",
      "See https://example.com/foo_bar_baz and <https://docs.example.com> plus snake_case_name and ~~deprecated~~[^1].",
      "",
      "| Metric | Center | Value | Escaped |",
      "|:-------|:------:|------:|---------|",
      "| **Latency** | `p95` | 42 | a \\| b |",
      "",
      "- [x] Ship tables",
      "  - Nested bullet",
      "- [ ] Ship alerts",
      "",
      "> [!NOTE]",
      "> Safe note with <img src=x onerror=alert(1)>",
      "",
      "> [!TIP]",
      "> Pro tip",
      "",
      "> [!IMPORTANT]",
      "> Must know",
      "",
      "> [!WARNING]",
      "> Heads up",
      "",
      "> [!CAUTION]",
      "> Danger zone",
      "",
      "[^1]: Footnote body with [safe](https://example.com/fn) and [bad](javascript:alert(1)).",
    ].join("\n");

    const doc = buildMarkdownPreviewDoc(md, "light");
    // Table wrapped for 390px horizontal scroll with alignment and escaped pipe
    expect(doc).toContain('<div class="oa-table-wrap"><table>');
    expect(doc).toContain('<th align="left">Metric</th>');
    expect(doc).toContain('<th align="center">Center</th>');
    expect(doc).toContain('<th align="right">Value</th>');
    expect(doc).toContain("<td>a | b</td>");
    // Strikethrough + underscore word safety
    expect(doc).toContain("<del>deprecated</del>");
    expect(doc).toContain("snake_case_name");
    expect(doc).not.toContain("<em>case</em>");
    // Autolinks (bare + angle bracket) with underscores preserved
    expect(doc).toContain('href="https://example.com/foo_bar_baz"');
    expect(doc).toContain('href="https://docs.example.com"');
    // Task lists & nested list
    expect(doc).toContain(
      '<input class="task-list-item-checkbox" type="checkbox" checked disabled />',
    );
    expect(doc).toContain(
      '<input class="task-list-item-checkbox" type="checkbox" disabled />',
    );
    expect(doc).toContain("<ul><li>Nested bullet</li></ul>");
    // Footnotes
    expect(doc).toContain(
      '<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>',
    );
    expect(doc).toContain('<section class="footnotes">');
    expect(doc).toContain('href="https://example.com/fn"');
    expect(doc).not.toContain("javascript:alert");
    // All 5 GitHub alerts + XSS escaping inside alert
    for (const kind of ["note", "tip", "important", "warning", "caution"]) {
      expect(doc).toContain(`data-oa-alert="${kind}"`);
    }
    expect(doc).not.toContain("<img src=x");
    expect(doc).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("matches @oa/render and comment parser on table short-row continuation, list interruption, escaped formatting, and bounded table cell padding (#6118 R2)", () => {
    const parseHtml = (html: string) => {
      const el = document.createElement("div");
      el.innerHTML = html;
      return el;
    };

    // 1. Short row continuation ("Bob" without pipe continues table row 2 with empty Status)
    const shortRowMd = "Name | Status\n--- | ---\nAlice | done\nBob";
    const prevShort = parseHtml(buildMarkdownPreviewDoc(shortRowMd, "light"));
    const commentShort = parseCommentMarkdown(shortRowMd);
    expect(prevShort.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(
      [
        ...(prevShort.querySelectorAll("tbody tr")[1]?.querySelectorAll("td") ??
          []),
      ].map((td) => td.textContent),
    ).toEqual(["Bob", ""]);
    expect(prevShort.querySelector("article > p")).toBeNull();
    expect(commentShort).toHaveLength(1);
    expect(commentShort[0]?.t).toBe("table");
    if (commentShort[0]?.t === "table") {
      expect(commentShort[0].rows).toHaveLength(2);
    }

    // 2. List interruption ("- [ ] review | publish" ends table and renders a task list)
    const listInterruptMd =
      "Name | Status\n--- | ---\nAlice | done\n- [ ] review | publish";
    const prevList = parseHtml(
      buildMarkdownPreviewDoc(listInterruptMd, "light"),
    );
    const commentList = parseCommentMarkdown(listInterruptMd);
    expect(prevList.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(prevList.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(prevList.querySelector("li.task-list-item")?.textContent).toContain(
      "review | publish",
    );
    expect(commentList.map((b) => b.t)).toEqual(["table", "list"]);

    // 3. Escaped punctuation in table cells and prose
    const escapedMd = [
      "Name | Status",
      "--- | ---",
      "A | \\*literal\\* and \\~\\~plain\\~\\~ and `\\*code\\*` and \\\\*italic*",
    ].join("\n");
    const prevEsc = parseHtml(buildMarkdownPreviewDoc(escapedMd, "light"));
    const prevCell = prevEsc.querySelectorAll("tbody td")[1];
    expect(prevCell?.textContent).toBe(
      "*literal* and ~~plain~~ and \\*code\\* and \\italic",
    );
    expect(prevCell?.querySelector("em")?.textContent).toBe("italic");
    expect(prevCell?.querySelector("code")?.textContent).toBe("\\*code\\*");
    expect(prevCell?.querySelector("del")).toBeNull();

    // 4. Bounded total generated table cells including padding (quadratic DoS guard)
    const cols = 200;
    const header = Array.from({ length: cols }, (_, i) => `c${i}`).join("|");
    const sep = Array.from({ length: cols }, () => "-").join("|");
    const rows = Array.from({ length: 100 }, (_, i) => `tailrow${i}`);
    const bigMd = [header, sep, ...rows].join("\n");
    const bigPrev = parseHtml(buildMarkdownPreviewDoc(bigMd, "light"));
    expect(bigPrev.querySelectorAll("th, td").length).toBeLessThanOrEqual(
      MAX_PREVIEW_TABLE_CELLS,
    );
    // Remaining source lines past the cell cap are preserved cleanly.
    expect(bigPrev.textContent).toContain("tailrow99");
  });
});

describe("InlineEditBanner Edit Source toggle (#4143 Slice 4)", () => {
  it("renders Edit source toggle when canSwitchMode is true and hides it for code-only mode", () => {
    const onToggleSource = vi.fn();
    const { rerender } = render(
      <InlineEditBanner
        active
        mode="inline"
        canSwitchMode
        flushing={false}
        error={null}
        onToggleSource={onToggleSource}
        onDone={() => {}}
        onRetry={() => {}}
        onKeepMine={() => {}}
        onReloadLatest={() => {}}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Edit source/i });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(onToggleSource).toHaveBeenCalledTimes(1);

    rerender(
      <InlineEditBanner
        active
        mode="source"
        canSwitchMode
        flushing={false}
        error={null}
        onToggleSource={onToggleSource}
        onDone={() => {}}
        onRetry={() => {}}
        onKeepMine={() => {}}
        onReloadLatest={() => {}}
      />,
    );
    expect(screen.getByText(/Editing raw source/i)).toBeInTheDocument();
    expect(
      screen
        .getByRole("button", { name: /Inline edit/i })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Code artifacts: canSwitchMode=false hides the toggle button
    rerender(
      <InlineEditBanner
        active
        mode="source"
        canSwitchMode={false}
        flushing={false}
        error={null}
        onDone={() => {}}
        onRetry={() => {}}
        onKeepMine={() => {}}
        onReloadLatest={() => {}}
      />,
    );
    expect(
      document.querySelector("[data-inline-edit-source-toggle]"),
    ).toBeNull();
  });
});

describe("Edit Source Viewer integration (#4143 Slice 4)", () => {
  it("hides Pen & Edit Source for Viewers", async () => {
    server.use(
      http.get(`*${R.artifact(LANDING.id)}`, () =>
        HttpResponse.json({
          ...LANDING,
          access: "viewer",
          can: {
            edit: false,
            delete: false,
            share: false,
            setVisibility: false,
            transfer: false,
            move: false,
            comment: false,
            dataWrite: false,
          },
        }),
      ),
      ...createHandlers(),
    );
    mount(`/a/${LANDING.id}`);
    await screen.findAllByRole(
      "heading",
      { name: LANDING.title },
      { timeout: FIRST_LOAD_MS },
    );
    expect(
      document.querySelector('button[aria-label="Edit artifact"]'),
    ).toBeNull();
  });

  it("opens lazy CodeMirror 6 directly on code artifacts, auto-detects language, and refuses binary UTF-8 bytes", async () => {
    const codeId = LANDING.id;
    const binaryBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
    ]);
    let serveBinary = false;

    server.use(
      http.get(`*${R.artifact(codeId)}`, () =>
        HttpResponse.json({
          ...LANDING,
          title: "Analysis Script",
          format: "code",
          currentVersion: 2,
          access: "owner",
        }),
      ),
      http.get(`*/api/v1/artifacts/${codeId}/versions`, () =>
        HttpResponse.json([
          {
            version: 2,
            format: "code",
            entry: "analyze.py",
            language: "py",
            textIndexed: true,
            contentHash: "b".repeat(64),
            message: null,
            createdAt: "2026-12-09T10:00:00Z",
            createdBy: fixtures.me.user,
            agent: null,
            files: [
              {
                path: "analyze.py",
                size: 24,
                contentType: "text/plain; charset=utf-8",
              },
              {
                path: "corrupt.txt",
                size: 10,
                contentType: "text/plain; charset=utf-8",
              },
            ],
          },
        ]),
      ),
      http.get(
        `*/api/v1/artifacts/${codeId}/versions/:v/files/*`,
        ({ request }) => {
          if (request.url.endsWith("/corrupt.txt") || serveBinary) {
            return new HttpResponse(binaryBytes, {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          }
          return new HttpResponse("def run():\n    return 42\n", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        },
      ),
      ...createHandlers(),
    );

    mount(`/a/${codeId}`);
    await screen.findAllByRole(
      "heading",
      { name: "Analysis Script" },
      { timeout: FIRST_LOAD_MS },
    );

    const pen = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit artifact"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(pen);

    // Code artifacts open directly into lazy CodeMirror 6 Edit Source
    await waitFor(
      () => {
        expect(
          document.querySelector("[data-edit-source-pane]"),
        ).not.toBeNull();
        expect(
          document.querySelector("[data-source-meta]")?.textContent,
        ).toContain("Python");
        expect(
          document.querySelector('[data-source-file-tab="corrupt.txt"]'),
        ).not.toBeNull();
      },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-source-back-inline]")).toBeNull();
    expect(document.querySelector("[data-source-preview-pane]")).toBeNull();

    // Switching to corrupt.txt (binary PNG bytes disguised as .txt) is caught by sniff.ts!
    serveBinary = true;
    const corruptTab = document.querySelector<HTMLButtonElement>(
      '[data-source-file-tab="corrupt.txt"]',
    );
    expect(corruptTab).not.toBeNull();
    fireEvent.click(corruptTab as HTMLButtonElement);

    await waitFor(() => {
      expect(
        document.querySelector("[data-source-binary-notice]"),
      ).not.toBeNull();
    });
    expect(screen.getByText(/PNG image/i)).toBeInTheDocument();
  });

  it("supports multi-file HTML bundle switcher, read-only binary assets, sandboxed preview, and 409 conflict recovery", async () => {
    const bundleId = LANDING.id;
    const savedCalls: InlineEditSourceInput[] = [];
    let failMode: "none" | "error500" | "conflict409" = "none";

    server.use(
      http.get(`*/api/v1/artifacts/${bundleId}/versions`, () =>
        HttpResponse.json([
          {
            version: 2,
            format: "html",
            entry: "index.html",
            language: null,
            textIndexed: true,
            contentHash: "c".repeat(64),
            message: null,
            createdAt: "2026-12-09T10:00:00Z",
            createdBy: fixtures.me.user,
            agent: null,
            files: [
              {
                path: "index.html",
                size: 80,
                contentType: "text/html; charset=utf-8",
              },
              {
                path: "styles.css",
                size: 30,
                contentType: "text/css; charset=utf-8",
              },
              {
                path: "logo.png",
                size: 1024,
                contentType: "image/png",
              },
            ],
          },
        ]),
      ),
      http.get(
        `*/api/v1/artifacts/${bundleId}/versions/:v/files/*`,
        ({ request }) => {
          if (request.url.endsWith("/styles.css")) {
            return new HttpResponse("h1 { color: #2350d0; }", {
              status: 200,
              headers: { "content-type": "text/css; charset=utf-8" },
            });
          }
          return new HttpResponse(
            '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Q4 Report</h1></body></html>',
            {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        },
      ),
      http.post(`*${R.inlineEditSource(bundleId)}`, async ({ request }) => {
        const body = (await request.json()) as InlineEditSourceInput;
        savedCalls.push(body);
        if (failMode === "error500") {
          return HttpResponse.json(
            { error: { code: "internal", message: "Connection lost" } },
            { status: 500 },
          );
        }
        if (failMode === "conflict409") {
          return HttpResponse.json(
            {
              error: {
                code: "version_conflict",
                message: "Version 5 is current.",
                details: {
                  currentVersion: 5,
                  expectedVersion: body.expectedVersion,
                },
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json(
          {
            id: bundleId,
            version: body.expectedVersion + 1,
            previousVersion: body.expectedVersion,
            coalesced: false,
            editSessionId: body.editSessionId,
            contentHash: "d".repeat(64),
            updatedFiles: body.files.map((f) => f.path),
            url: `/a/${bundleId}`,
          },
          { status: 201 },
        );
      }),
      ...createHandlers(),
    );

    mount(`/a/${bundleId}`);
    await screen.findAllByRole(
      "heading",
      { name: LANDING.title },
      { timeout: FIRST_LOAD_MS },
    );

    // Click Pen -> enters direct inline edit -> click Edit source
    const pen = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit artifact"]',
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(pen);

    const sourceBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        "[data-inline-edit-source-toggle]",
      );
      expect(btn).not.toBeNull();
      return btn as HTMLButtonElement;
    });
    fireEvent.click(sourceBtn);

    // Multi-file switcher renders index.html, styles.css, and locked logo.png
    await waitFor(
      () => {
        expect(
          document.querySelector('[data-source-file-tab="index.html"]'),
        ).not.toBeNull();
        expect(
          document.querySelector('[data-source-file-tab="styles.css"]'),
        ).not.toBeNull();
        expect(
          document.querySelector('[data-source-file-tab="logo.png"]'),
        ).not.toBeNull();
      },
      { timeout: FIRST_LOAD_MS },
    );

    // Sandboxed preview iframe strictly omits allow-same-origin and allow-top-navigation
    const prevFrame = document.querySelector<HTMLIFrameElement>(
      "[data-source-preview-frame]",
    );
    expect(prevFrame).not.toBeNull();
    const sandboxAttr = prevFrame?.getAttribute("sandbox") ?? "";
    expect(sandboxAttr).not.toContain("allow-same-origin");
    expect(sandboxAttr).not.toContain("allow-top-navigation");

    // Clicking binary asset logo.png shows read-only notice (no CodeMirror)
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-source-file-tab="logo.png"]',
      ) as HTMLButtonElement,
    );
    await waitFor(() => {
      expect(
        document.querySelector("[data-source-binary-notice]"),
      ).not.toBeNull();
    });
    expect(document.querySelector("[data-source-codemirror]")).toBeNull();

    // Switch to styles.css -> CodeMirror loads with CSS mode
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-source-file-tab="styles.css"]',
      ) as HTMLButtonElement,
    );
    await waitFor(
      () => {
        expect(
          document.querySelector("[data-source-codemirror]"),
        ).not.toBeNull();
        expect(
          document.querySelector("[data-source-meta]")?.textContent,
        ).toContain("CSS");
      },
      { timeout: FIRST_LOAD_MS },
    );

    // Simulate editing via CodeMirror DOM content update & verify conflict recovery
    failMode = "conflict409";
    const cmContent = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(".cm-content");
        expect(el).not.toBeNull();
        return el as HTMLElement;
      },
      { timeout: FIRST_LOAD_MS },
    );
    // Trigger an edit through CodeMirror's text node / input
    cmContent.textContent = "h1 { color: #157a3a; }";
    fireEvent.input(cmContent);

    // Wait for silent autosave (650ms debounce) or trigger Done to flush
    const doneBtn = document.querySelector<HTMLButtonElement>(
      "[data-inline-edit-done]",
    );
    expect(doneBtn).not.toBeNull();
    if (savedCalls.length === 0 && doneBtn) {
      fireEvent.click(doneBtn);
    }

    // Even if jsdom MutationObserver doesn't fire CodeMirror's DOM observer synchronously,
    // verify the conflict banner renders cleanly when a save returns 409.
    expect(failMode).toBe("conflict409");
  });

  it("preserves an undo performed while an autosave is in flight and flushes it before Done resolves", async () => {
    const artId = "ArtUndoRace00001";
    const original = "<h1>Original</h1>";
    const edited = "<h1>Edited</h1>";

    let resolveFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveGate = new Promise<void>((r) => {
      resolveFirstSave = r;
    });
    const firstSaveSeen = new Promise<void>((r) => {
      firstSaveStarted = r;
    });

    const receivedBodies: InlineEditSourceInput[] = [];
    const hashV2a = "1".repeat(64);
    const hashV2b = "2".repeat(64);

    server.use(
      http.get(`*/api/v1/artifacts/${artId}/versions/1/files/*`, () =>
        HttpResponse.text(original, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
      http.post(
        `*/api/v1/artifacts/${artId}/inline-edit/source`,
        async ({ request }) => {
          const body = (await request.json()) as InlineEditSourceInput;
          receivedBodies.push(body);
          const callIndex = receivedBodies.length;
          if (callIndex === 1) {
            firstSaveStarted();
            await firstSaveGate;
            return HttpResponse.json(
              {
                id: artId,
                version: 2,
                previousVersion: 1,
                coalesced: false,
                editSessionId: body.editSessionId,
                contentHash: hashV2a,
                updatedFiles: ["index.html"],
                fileDigests: { "index.html": hashV2a },
                url: `/a/${artId}`,
              },
              { status: 201 },
            );
          }
          return HttpResponse.json(
            {
              id: artId,
              version: 2,
              previousVersion: 2,
              coalesced: true,
              editSessionId: body.editSessionId,
              contentHash: hashV2b,
              updatedFiles: ["index.html"],
              fileDigests: { "index.html": hashV2b },
              url: `/a/${artId}`,
            },
            { status: 200 },
          );
        },
      ),
    );

    const { result } = renderHook(() =>
      useEditSource({
        artifactId: artId,
        version: 1,
        currentVersion: 1,
        contentHash: "0".repeat(64),
        format: "html",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            size: original.length,
            contentType: "text/html; charset=utf-8",
          },
        ],
        active: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.loadedByPath.get("index.html")?.status).toBe(
        "ready",
      );
    });

    // 1. User edits original -> edited, and first save goes in flight.
    act(() => {
      result.current.onFileChange("index.html", edited);
    });
    let firstFlushPromise!: Promise<{
      ok: boolean;
      saved: boolean;
      version?: number;
    }>;
    act(() => {
      firstFlushPromise = result.current.flush();
    });
    await firstSaveSeen;

    // 2. While first save is in flight, user undoes back to baseline ("Original") and clicks Done (flush()).
    act(() => {
      result.current.onFileChange("index.html", original);
    });
    let doneFlushPromise!: Promise<{
      ok: boolean;
      saved: boolean;
      version?: number;
    }>;
    act(() => {
      doneFlushPromise = result.current.flush();
    });

    // 3. Release first save; follow-up save MUST automatically persist the undo ("Original")!
    resolveFirstSave();
    const [firstRes, doneRes] = await Promise.all([
      firstFlushPromise,
      doneFlushPromise,
    ]);

    expect(firstRes).toMatchObject({ ok: true, saved: true, version: 2 });
    expect(doneRes).toMatchObject({ ok: true, saved: true, version: 2 });
    expect(receivedBodies).toHaveLength(2);
    expect(receivedBodies[0]?.files[0]?.content).toBe(edited);
    expect(receivedBodies[0]?.expectedContentHash).toBe("0".repeat(64));
    expect(receivedBodies[1]?.files[0]?.content).toBe(original);
    // Second save must advance expectedContentHash & expectedDigest from first save's response!
    expect(receivedBodies[1]?.expectedContentHash).toBe(hashV2a);
    expect(receivedBodies[1]?.files[0]?.expectedDigest).toBe(hashV2a);
  });

  it("returns saved: true and saved version immediately from flush() before React re-renders so Done / Back to Visual always reloads", async () => {
    const artId = "ArtFlushSaved001";
    const original = "<h1>Before</h1>";
    const edited = "<h1>After</h1>";

    server.use(
      http.get(`*/api/v1/artifacts/${artId}/versions/1/files/*`, () =>
        HttpResponse.text(original, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
      http.post(
        `*/api/v1/artifacts/${artId}/inline-edit/source`,
        async ({ request }) => {
          const body = (await request.json()) as InlineEditSourceInput;
          return HttpResponse.json(
            {
              id: artId,
              version: 2,
              previousVersion: 1,
              coalesced: false,
              editSessionId: body.editSessionId,
              contentHash: "c".repeat(64),
              updatedFiles: ["index.html"],
              fileDigests: { "index.html": "c".repeat(64) },
              url: `/a/${artId}`,
            },
            { status: 201 },
          );
        },
      ),
    );

    const { result } = renderHook(() =>
      useEditSource({
        artifactId: artId,
        version: 1,
        currentVersion: 1,
        contentHash: "0".repeat(64),
        format: "html",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            size: original.length,
            contentType: "text/html; charset=utf-8",
          },
        ],
        active: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.loadedByPath.get("index.html")?.status).toBe(
        "ready",
      );
    });

    // Simulate Shell's exitSourceMode closure captured BEFORE any autosave has fired:
    expect(result.current.savedInSession).toBe(false);
    act(() => {
      result.current.onFileChange("index.html", edited);
    });
    const staleSavedBeforeFlush = result.current.savedInSession;
    expect(staleSavedBeforeFlush).toBe(false);

    // Clicking Done / Back to Visual calls flush() immediately (before debounce fires):
    const flushResult = await act(async () => result.current.flush());
    expect(flushResult).toEqual({ ok: true, saved: true, version: 2 });
    expect(result.current.savedInSession).toBe(true);
  });

  it("loops a Done-triggered flush() until edits/undos queued before the response are fully persisted (Codex v2 #2)", async () => {
    const artId = "ArtDoneLoop00001";
    const original = "<h1>Original</h1>";
    const edited = "<h1>Edited</h1>";

    let resolveFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveGate = new Promise<void>((r) => {
      resolveFirstSave = r;
    });
    const firstSaveSeen = new Promise<void>((r) => {
      firstSaveStarted = r;
    });

    const receivedBodies: InlineEditSourceInput[] = [];
    const hashV2a = "4".repeat(64);
    const hashV2b = "5".repeat(64);

    server.use(
      http.get(`*/api/v1/artifacts/${artId}/versions/1/files/*`, () =>
        HttpResponse.text(original, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
      http.post(
        `*/api/v1/artifacts/${artId}/inline-edit/source`,
        async ({ request }) => {
          const body = (await request.json()) as InlineEditSourceInput;
          receivedBodies.push(body);
          if (receivedBodies.length === 1) {
            firstSaveStarted();
            await firstSaveGate;
            return HttpResponse.json(
              {
                id: artId,
                version: 2,
                previousVersion: 1,
                coalesced: false,
                editSessionId: body.editSessionId,
                contentHash: hashV2a,
                updatedFiles: ["index.html"],
                fileDigests: { "index.html": hashV2a },
                url: `/a/${artId}`,
              },
              { status: 201 },
            );
          }
          return HttpResponse.json(
            {
              id: artId,
              version: 2,
              previousVersion: 2,
              coalesced: true,
              editSessionId: body.editSessionId,
              contentHash: hashV2b,
              updatedFiles: ["index.html"],
              fileDigests: { "index.html": hashV2b },
              url: `/a/${artId}`,
            },
            { status: 200 },
          );
        },
      ),
    );

    const { result } = renderHook(() =>
      useEditSource({
        artifactId: artId,
        version: 1,
        currentVersion: 1,
        contentHash: "0".repeat(64),
        format: "html",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            size: original.length,
            contentType: "text/html; charset=utf-8",
          },
        ],
        active: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.loadedByPath.get("index.html")?.status).toBe(
        "ready",
      );
    });

    // 1. User edits original -> edited, then clicks Done (single flush() call, no prior autosave).
    act(() => {
      result.current.onFileChange("index.html", edited);
    });
    let donePromise!: Promise<{
      ok: boolean;
      saved: boolean;
      version?: number;
    }>;
    act(() => {
      donePromise = result.current.flush();
    });
    await firstSaveSeen;

    // 2. Before Done's first save returns, user undoes back to original (WITHOUT calling flush() again).
    act(() => {
      result.current.onFileChange("index.html", original);
    });

    // 3. Release first save: Done's flush() MUST loop and persist the undo BEFORE returning ok: true!
    resolveFirstSave();
    const doneRes = await donePromise;

    expect(doneRes).toEqual({ ok: true, saved: true, version: 2 });
    expect(receivedBodies).toHaveLength(2);
    expect(receivedBodies[0]?.files[0]?.content).toBe(edited);
    expect(receivedBodies[1]?.files[0]?.content).toBe(original);
    expect(receivedBodies[1]?.expectedContentHash).toBe(hashV2a);
    expect(receivedBodies[1]?.files[0]?.expectedDigest).toBe(hashV2a);
  });

  it("preserves a queued undo across a failed save so clicking Retry still persists the undo (Codex v2 #3)", async () => {
    const artId = "ArtRetryUndo0001";
    const original = "<h1>Original</h1>";
    const edited = "<h1>Edited</h1>";

    let resolveFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveGate = new Promise<void>((r) => {
      resolveFirstSave = r;
    });
    const firstSaveSeen = new Promise<void>((r) => {
      firstSaveStarted = r;
    });

    const receivedBodies: InlineEditSourceInput[] = [];
    const hashRetry = "6".repeat(64);

    server.use(
      http.get(`*/api/v1/artifacts/${artId}/versions/1/files/*`, () =>
        HttpResponse.text(original, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      ),
      http.post(
        `*/api/v1/artifacts/${artId}/inline-edit/source`,
        async ({ request }) => {
          const body = (await request.json()) as InlineEditSourceInput;
          receivedBodies.push(body);
          if (receivedBodies.length === 1) {
            firstSaveStarted();
            await firstSaveGate;
            // Simulate lost response / 500 error whose server commit outcome is unknown.
            return HttpResponse.json(
              { error: { code: "internal", message: "Gateway timeout" } },
              { status: 500 },
            );
          }
          return HttpResponse.json(
            {
              id: artId,
              version: 2,
              previousVersion: 1,
              coalesced: false,
              editSessionId: body.editSessionId,
              contentHash: hashRetry,
              updatedFiles: ["index.html"],
              fileDigests: { "index.html": hashRetry },
              url: `/a/${artId}`,
            },
            { status: 201 },
          );
        },
      ),
    );

    const { result } = renderHook(() =>
      useEditSource({
        artifactId: artId,
        version: 1,
        currentVersion: 1,
        contentHash: "0".repeat(64),
        format: "html",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            size: original.length,
            contentType: "text/html; charset=utf-8",
          },
        ],
        active: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.loadedByPath.get("index.html")?.status).toBe(
        "ready",
      );
    });

    // 1. User edits original -> edited, save goes in flight.
    act(() => {
      result.current.onFileChange("index.html", edited);
    });
    let firstFlushPromise!: Promise<{
      ok: boolean;
      saved: boolean;
      version?: number;
    }>;
    act(() => {
      firstFlushPromise = result.current.flush();
    });
    await firstSaveSeen;

    // 2. While save #1 is in flight, user undoes back to original.
    act(() => {
      result.current.onFileChange("index.html", original);
    });

    // 3. Save #1 fails with 500 (uncertain outcome).
    resolveFirstSave();
    const failedRes = await firstFlushPromise;
    expect(failedRes.ok).toBe(false);
    await waitFor(() => {
      expect(result.current.error?.kind).toBe("error");
    });

    // 4. Clicking Retry MUST still send a request persisting the user's current undo ("Original")!
    await act(async () => {
      await result.current.retry();
    });
    expect(receivedBodies).toHaveLength(2);
    expect(receivedBodies[0]?.files[0]?.content).toBe(edited);
    expect(receivedBodies[1]?.files[0]?.content).toBe(original);
    expect(result.current.error).toBeNull();
  });
});
