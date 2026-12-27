import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reloadState } from "../src/layout/reloadSafety";
import { SlidesVisualCanvas } from "../src/viewer/slides/SlidesVisualCanvas";
import {
  addCanvasShapeElementInDeck,
  addCanvasTextElementInDeck,
  cycleCanvasElementColorInDeck,
  deleteCanvasElementInDeck,
  extractPlainTextWithLineBreaks,
  isAllowedCanvasColor,
  moveCanvasElementInDeck,
  parseSlideCanvas,
  resizeCanvasElementInDeck,
  SLIDE_CANVAS_COLORS,
  sanitizeImageSrc,
  sanitizeInlineSvgElement,
  setCanvasElementColorInDeck,
  updateCanvasElementTextInDeck,
} from "../src/viewer/slides/slideCanvasHtml";
import { events, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const SLIDE_DECK_ID = (() => {
  const first = fixtures.artifacts[0];
  if (!first) throw new Error("Missing artifact fixture");
  return first.id;
})();

const RICH_DECK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Color Deck</title>
<style>.os-page { position: absolute; inset: 0; } .os-page[hidden] { display: none; }</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    <p style="color:#ff6b4a;font-family:monospace;text-transform:uppercase;font-size:11px">OPTICS · PERCEPTION</p>
    <h1>The Invisible Architecture of Color.</h1>
    <p style="color:#b7bdc6">Perceptually uniform color systems.</p>
    <svg aria-label="Prism Graphic" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>
  </main></div>
  <div class="os-page" data-idx="1" hidden><main data-slide-id="trap" style="background:#0f2636;color:#f4efe6">
    <h1>HSL Trap</h1>
    <div style="background:#2350d0;color:#ffffff">Blue Swatch</div>
  </main></div>
  <div class="os-page" data-idx="2" hidden><main data-slide-id="oklch" style="background:#f6f3ec;color:#111418">
    <h1>Enter OKLCH.</h1>
  </main></div>
</div></div>
<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">3</span></div>
</body>
</html>`;

const SAMPLE_MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: ["assets/diagram.png"],
  slides: [
    {
      id: "cover",
      title: "The Invisible Architecture of Color.",
      text: "Perceptually uniform color systems.",
      alt: [],
    },
    {
      id: "trap",
      title: "HSL Trap",
      text: "Blue Swatch",
      alt: [],
    },
    {
      id: "oklch",
      title: "Enter OKLCH.",
      text: "",
      alt: [],
    },
  ],
};

function setupSlidesCanvasMock(opts: {
  manualEdit?: boolean;
  access?: "owner" | "editor" | "commenter" | "viewer";
  initialHtml?: string;
  initialManifest?: SlidesManifest;
  onSave?: (
    body: SlidesEditInput,
  ) => Response | Promise<Response | undefined> | undefined;
  onComment?: (body: unknown) => void;
}) {
  const manualEdit = opts.manualEdit ?? true;
  const access = opts.access ?? "owner";
  const canEdit = access === "owner" || access === "editor";
  const canComment =
    access === "owner" || access === "editor" || access === "commenter";

  let currentVersion = 1;
  // Keep the socket and HTTP on the same deck. The shared fixture's v2
  // hello otherwise turns this v1 canvas read-only midway through an edit.
  const defaultVersion = events.currentVersion;
  events.currentVersion = (id) =>
    id === SLIDE_DECK_ID ? currentVersion : defaultVersion?.(id);
  let currentHtml = opts.initialHtml ?? RICH_DECK_HTML;
  let currentManifest = structuredClone(
    opts.initialManifest ?? SAMPLE_MANIFEST,
  );
  const savedPayloads: SlidesEditInput[] = [];

  const slideArtifact = {
    ...fixtures.artifacts[0],
    id: SLIDE_DECK_ID,
    title: "The Invisible Architecture of Color",
    format: "slides" as const,
    currentVersion,
    access: access === "commenter" ? ("viewer" as const) : access,
    ...(access === "commenter" ? { shareRole: "commenter" as const } : {}),
    comments: true,
    can: {
      edit: canEdit,
      delete: access === "owner",
      share: access === "owner",
      setVisibility: access === "owner",
      transfer: access === "owner",
      move: access === "owner",
      comment: canComment,
      dataWrite: canEdit,
    },
  };

  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [SLIDES_MANUAL_EDIT_FLAG]: manualEdit,
        },
      }),
    ),
    http.get(`*${R.artifact(SLIDE_DECK_ID)}`, () =>
      HttpResponse.json({ ...slideArtifact, currentVersion }),
    ),
    http.get(`*${R.versions(SLIDE_DECK_ID)}`, () =>
      HttpResponse.json([
        {
          version: currentVersion,
          entry: "deck.html",
          format: "slides",
          language: null,
          message: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          createdBy: fixtures.me.user,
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
              path: SLIDES_MANIFEST_PATH,
              size: JSON.stringify(currentManifest).length,
              contentType: "application/json; charset=utf-8",
            },
          ],
        },
      ]),
    ),
    http.get(`*${R.contentUrl(SLIDE_DECK_ID)}`, () =>
      HttpResponse.json({
        url: `https://content.example/p/${SLIDE_DECK_ID}/v${currentVersion}/__view`,
        expiresAt: null,
        version: currentVersion,
      }),
    ),
    http.get(
      `*/api/v1/artifacts/${SLIDE_DECK_ID}/versions/:v/files/slides.json`,
      () => HttpResponse.json(currentManifest),
    ),
    http.get(
      `*/api/v1/artifacts/${SLIDE_DECK_ID}/versions/:v/files/deck.html`,
      () =>
        new HttpResponse(currentHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    ),
    http.get(
      `*/api/v1/artifacts/${SLIDE_DECK_ID}/versions/:v/presenter-notes`,
      () => HttpResponse.json({ notes: { cover: "Cover note" } }),
    ),
    http.get(`*${R.artifactAgents(SLIDE_DECK_ID)}`, () =>
      HttpResponse.json([
        {
          key: "ns:design",
          name: "Design",
          online: true,
          state: "online",
          askState: "listening",
          product: "Claude Code",
          appKind: "claude",
        },
      ]),
    ),
    http.post(`*${R.comments(SLIDE_DECK_ID)}`, async ({ request }) => {
      const body = (await request.json()) as {
        body: string;
        anchor: { kind: string; slideId?: string };
      };
      opts.onComment?.(body);
      return HttpResponse.json(
        {
          id: "thr-canvas-ask-1",
          artifactId: SLIDE_DECK_ID,
          status: "open",
          anchor: body.anchor,
          createdAt: "2026-12-10T01:00:00.000Z",
          comments: [
            {
              id: "cmt-canvas-ask-1",
              body: body.body,
              createdAt: "2026-12-10T01:00:00.000Z",
              editedAt: null,
              author: {
                id: fixtures.me.user.id,
                name: fixtures.me.user.name,
                me: true,
              },
              mentions: [],
            },
          ],
        },
        { status: 201 },
      );
    }),
    http.post(`*${R.slidesEdit(SLIDE_DECK_ID)}`, async ({ request }) => {
      const body = (await request.json()) as SlidesEditInput;
      savedPayloads.push(body);
      const custom = await opts.onSave?.(body);
      if (custom) return custom;
      const coalesced = currentVersion > 1;
      if (!coalesced) currentVersion += 1;
      for (const f of body.files ?? []) {
        if (f.path === "deck.html") currentHtml = f.content;
        if (f.path === SLIDES_MANIFEST_PATH) {
          currentManifest = JSON.parse(f.content) as SlidesManifest;
        }
      }
      return HttpResponse.json(
        {
          id: SLIDE_DECK_ID,
          version: currentVersion,
          previousVersion: body.expectedVersion,
          coalesced,
          editSessionId: body.editSessionId,
          contentHash: "b".repeat(64),
          updatedFiles: (body.files ?? []).map((f) => f.path),
          fileDigests: {},
          presenterNotes: { cover: "Cover note" },
          url: `http://app.localhost/a/${SLIDE_DECK_ID}`,
        },
        { status: coalesced ? 200 : 201 },
      );
    }),
  );

  return {
    savedPayloads,
    getHtml: () => currentHtml,
    getManifest: () => currentManifest,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("slideCanvasHtml pure parser, mutations, and XSS hardening (#4232 slice 2)", () => {
  it("parses text, shape, and graphic elements cleanly and round-trips move, resize, text, color, add, and delete back into deck.html + slides.json", () => {
    const parsed0 = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 0);
    expect(parsed0).not.toBeNull();
    expect(parsed0?.slideId).toBe("cover");
    expect(parsed0?.background).toBe("#0b0d12");
    expect(parsed0?.elements.map((e) => [e.kind, e.label])).toEqual([
      ["text", "Eyebrow"],
      ["text", "Title box"],
      ["text", "Subtitle"],
      ["graphic", "Prism Graphic"],
    ]);

    const parsed1 = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 1);
    expect(parsed1?.elements.map((e) => [e.kind, e.label])).toEqual([
      ["text", "Title box"],
      ["shape", "Card"],
    ]);

    // Move Title box
    const titleEl = parsed0?.elements[1];
    expect(titleEl).toBeDefined();
    if (!titleEl) throw new Error("Missing title element");
    const moved = moveCanvasElementInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
      titleEl.id,
      22,
      34,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("move failed");
    const afterMove = parseSlideCanvas(moved.deck, moved.html, 0);
    const movedTitle = afterMove?.elements.find((e) => e.id === titleEl.id);
    expect(movedTitle?.x).toBe(22);
    expect(movedTitle?.y).toBe(34);

    // Resize Title box
    const resized = resizeCanvasElementInDeck(
      moved.deck,
      moved.html,
      {},
      0,
      titleEl.id,
      { x: 22, y: 34, w: 60, h: 28 },
    );
    expect(resized).not.toBeNull();
    if (!resized) throw new Error("resize failed");
    const afterResize = parseSlideCanvas(resized.deck, resized.html, 0);
    const resizedTitle = afterResize?.elements.find((e) => e.id === titleEl.id);
    expect(resizedTitle?.w).toBe(60);
    expect(resizedTitle?.h).toBe(28);

    // Edit text with XSS payload -> strictly escaped in serialized HTML, synced to slides.json
    const xssText = '<img src=x onerror="alert(1)"> & <script>evil()</script>';
    const textEdited = updateCanvasElementTextInDeck(
      resized.deck,
      resized.html,
      {},
      0,
      titleEl.id,
      xssText,
    );
    expect(textEdited).not.toBeNull();
    if (!textEdited) throw new Error("text edit failed");
    expect(textEdited.html).not.toContain("<script>evil()</script>");
    expect(textEdited.html).not.toContain('<img src=x onerror="alert(1)">');
    expect(textEdited.html).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(textEdited.deck.slides[0]?.title).toBe(xssText);
    const reparsedAfterXss = parseSlideCanvas(
      textEdited.deck,
      textEdited.html,
      0,
    );
    expect(
      reparsedAfterXss?.elements.find((e) => e.id === titleEl.id)?.text,
    ).toBe(xssText);

    // Add Text + Add Shape + Cycle Color + Delete
    const addedText = addCanvasTextElementInDeck(
      textEdited.deck,
      textEdited.html,
      {},
      0,
    );
    expect(addedText).not.toBeNull();
    if (!addedText?.selectedElementId) throw new Error("add text failed");
    expect(addedText.deck.slides[0]?.text).toContain("New callout text");

    const addedShape = addCanvasShapeElementInDeck(
      addedText.deck,
      addedText.html,
      {},
      0,
    );
    expect(addedShape).not.toBeNull();
    if (!addedShape?.selectedElementId) throw new Error("add shape failed");
    expect(addedShape.deck.slides[0]?.text).toContain("New card");

    const colored = cycleCanvasElementColorInDeck(
      addedShape.deck,
      addedShape.html,
      {},
      0,
      addedShape.selectedElementId,
    );
    expect(colored).not.toBeNull();
    if (!colored) throw new Error("cycle color failed");
    const afterColor = parseSlideCanvas(colored.deck, colored.html, 0);
    const coloredShape = afterColor?.elements.find(
      (e) => e.id === addedShape.selectedElementId,
    );
    expect(SLIDE_CANVAS_COLORS).toContain(coloredShape?.fill);
    expect(coloredShape?.fill).not.toBe("#2350d0");

    const deleted = deleteCanvasElementInDeck(
      colored.deck,
      colored.html,
      {},
      0,
      addedShape.selectedElementId,
    );
    expect(deleted).not.toBeNull();
    if (!deleted) throw new Error("delete failed");
    const afterDelete = parseSlideCanvas(deleted.deck, deleted.html, 0);
    expect(
      afterDelete?.elements.find((e) => e.id === addedShape.selectedElementId),
    ).toBeUndefined();
    expect(deleted.deck.slides[0]?.text).not.toContain("New card");
  });

  it("strictly rejects unsafe colors, unsafe image protocols, and fails closed on unrecognized deck HTML", () => {
    expect(isAllowedCanvasColor("#7f9cff")).toBe(true);
    expect(
      isAllowedCanvasColor("red; background:url(javascript:alert(1))"),
    ).toBe(false);
    expect(isAllowedCanvasColor("expression(alert(1))")).toBe(false);
    expect(isAllowedCanvasColor("url(https://evil.test/x.png)")).toBe(false);
    expect(
      setCanvasElementColorInDeck(
        SAMPLE_MANIFEST,
        RICH_DECK_HTML,
        {},
        0,
        "cover-el-2",
        "red; position:fixed",
      ),
    ).toBeNull();

    // Image src sanitization blocks javascript:/data:/http: and allows relative assets + https
    expect(sanitizeImageSrc("javascript:alert(1)")).toBeUndefined();
    expect(
      sanitizeImageSrc("data:text/html,<script>alert(1)</script>"),
    ).toBeUndefined();
    expect(sanitizeImageSrc("http://insecure.example/a.png")).toBeUndefined();
    expect(sanitizeImageSrc("../escape.png")).toBeUndefined();
    expect(sanitizeImageSrc("assets/diagram.png")).toBe("assets/diagram.png");
    expect(sanitizeImageSrc("https://cdn.example.com/a.png")).toBe(
      "https://cdn.example.com/a.png",
    );

    // Unrecognized HTML layout fails closed cleanly
    const customHtml =
      "<!doctype html><html><body><div class='custom-stage'>Hello</div></body></html>";
    expect(parseSlideCanvas(SAMPLE_MANIFEST, customHtml, 0)).toBeNull();
    expect(
      addCanvasTextElementInDeck(SAMPLE_MANIFEST, customHtml, {}, 0),
    ).toBeNull();
    expect(
      addCanvasShapeElementInDeck(SAMPLE_MANIFEST, customHtml, {}, 0),
    ).toBeNull();
    expect(
      moveCanvasElementInDeck(SAMPLE_MANIFEST, customHtml, {}, 0, "e1", 10, 10),
    ).toBeNull();
  });
});

describe("SlidesVisualCanvas direct interaction: drag + center snap guides, resize + dimension pill, double-click edit, keyboard delete", () => {
  it("shows pink center snap guides during drag, updates dimension pill on bottom-right resize, edits text safely on double-click, and deletes via keyboard Delete when not typing", () => {
    const parsed = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 0);
    if (!parsed) throw new Error("Expected parsed canvas");

    const onSelect = vi.fn();
    const onMove = vi.fn();
    const onResize = vi.fn();
    const onEditText = vi.fn();
    const onDelete = vi.fn();

    const titleEl = parsed.elements[1];
    if (!titleEl) throw new Error("Expected title element");

    const { container, rerender } = render(
      <SlidesVisualCanvas
        canvas={parsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={titleEl.id}
        onSelectElement={onSelect}
        onMoveElement={onMove}
        onResizeElement={onResize}
        onEditElementText={onEditText}
        onDeleteElement={onDelete}
      />,
    );

    const canvasEl = container.querySelector<HTMLElement>(
      "[data-slides-visual-canvas]",
    );
    expect(canvasEl).not.toBeNull();
    if (!canvasEl) throw new Error("Missing canvas");

    // Mock 720x405 16:9 canvas geometry for deterministic pointer math
    vi.spyOn(canvasEl, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 720,
      bottom: 405,
      width: 720,
      height: 405,
      toJSON: () => ({}),
    });

    const elBox = container.querySelector<HTMLElement>(
      `[data-canvas-el="${titleEl.id}"]`,
    );
    expect(elBox).not.toBeNull();
    if (!elBox) throw new Error("Missing title box");

    // Selected element exposes 4 corner handles + live dimension pill
    expect(elBox.querySelectorAll(".oa-slides-h-dot")).toHaveLength(4);
    const dimPill = elBox.querySelector("[data-canvas-dim-pill]");
    expect(dimPill?.textContent).toContain("Title box");

    // Drag toward center (cx = 50%, cy = 50%):
    // Target x = 50 - w/2, target y = 50 - h/2
    const targetDxPx = ((50 - titleEl.w / 2 - titleEl.x) / 100) * 720;
    const targetDyPx = ((50 - titleEl.h / 2 - titleEl.y) / 100) * 405;

    fireEvent.pointerDown(elBox, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, {
      clientX: 100 + targetDxPx,
      clientY: 100 + targetDyPx,
    });

    // Both vertical & horizontal pink center snap guides turn ON!
    expect(canvasEl).toHaveAttribute("data-dragging");
    expect(container.querySelector("[data-slides-snap-v='on']")).not.toBeNull();
    expect(container.querySelector("[data-slides-snap-h='on']")).not.toBeNull();

    fireEvent.pointerUp(window);
    expect(canvasEl).not.toHaveAttribute("data-dragging");
    expect(container.querySelector("[data-slides-snap-v='on']")).toBeNull();
    expect(container.querySelector("[data-slides-snap-h='on']")).toBeNull();
    expect(onMove).toHaveBeenCalledWith(
      titleEl.id,
      Math.round((50 - titleEl.w / 2) * 10) / 10,
      Math.round((50 - titleEl.h / 2) * 10) / 10,
    );

    // Resize via bottom-right corner handle (.h-br) and verify live dimension pill updates!
    const brHandle = elBox.querySelector<HTMLElement>(
      '[data-canvas-handle="br"]',
    );
    expect(brHandle).not.toBeNull();
    if (!brHandle) throw new Error("Missing br handle");
    fireEvent.pointerDown(brHandle, { button: 0, clientX: 200, clientY: 200 });
    fireEvent.pointerMove(window, { clientX: 272, clientY: 240.5 }); // +10% w, +10% h
    const expectedW = Math.min(100 - titleEl.x, titleEl.w + 10);
    const expectedH = Math.min(100 - titleEl.y, titleEl.h + 10);
    expect(dimPill?.textContent).toBe(
      `Title box · ${Math.round(expectedW * 19.2)}×${Math.round(expectedH * 10.8)}`,
    );
    fireEvent.pointerUp(window);
    expect(onResize).toHaveBeenCalledWith(titleEl.id, {
      x: titleEl.x,
      y: titleEl.y,
      w: Math.round(expectedW * 10) / 10,
      h: Math.round(expectedH * 10) / 10,
    });

    // Double-click enters inline text editing; pressing Backspace while editing does NOT delete element!
    fireEvent.doubleClick(elBox);
    const textEl = elBox.querySelector<HTMLElement>(
      `[data-canvas-el-text="${titleEl.id}"]`,
    );
    expect(textEl).toHaveAttribute("contenteditable", "true");
    if (!textEl) throw new Error("Missing text node");
    fireEvent.keyDown(textEl, { key: "Backspace" });
    expect(onDelete).not.toHaveBeenCalled();

    // Type XSS-looking string and blur -> passes raw plain text (never executed as HTML)
    textEl.textContent = "<b>Clean Title</b>";
    fireEvent.blur(textEl);
    expect(onEditText).toHaveBeenCalledWith(titleEl.id, "<b>Clean Title</b>");

    // Re-render non-editing with selected element and press Delete -> deletes element!
    rerender(
      <SlidesVisualCanvas
        canvas={parsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={titleEl.id}
        onSelectElement={onSelect}
        onMoveElement={onMove}
        onResizeElement={onResize}
        onEditElementText={onEditText}
        onDeleteElement={onDelete}
      />,
    );
    fireEvent.keyDown(window, { key: "Delete" });
    expect(onDelete).toHaveBeenCalledWith(titleEl.id);
  });
});

describe("Viewer Slice 2 integration: gating, bottom bar tools, Ask Agent element chip, silent auto-save & 409 recovery, unrecognized HTML fail-closed", () => {
  it("flag OFF: renders zero visual canvas overlays, handles, or insert tools", async () => {
    setupSlidesCanvasMock({ manualEdit: false, access: "owner" });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Go live" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();
    expect(document.querySelector("[data-slides-add-text]")).toBeNull();
  });

  it("role-gates commenter: Suggesting canvas (Slice 3) with Color / Delete only and zero insert tools", async () => {
    setupSlidesCanvasMock({ manualEdit: true, access: "commenter" });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Slide mode: Suggesting" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(
      () =>
        expect(
          document.querySelector(
            "[data-slides-visual-canvas][data-slides-suggesting]",
          ),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).not.toBeNull();
    expect(document.querySelector("[data-slides-add-text]")).toBeNull();
    expect(document.querySelector("[data-slides-add-shape]")).toBeNull();
    expect(document.querySelector("[data-slides-ask-trigger]")).not.toBeNull();
  });

  it("role-gates viewer: zero visual canvas overlay, zero tools, and zero floating bar", async () => {
    setupSlidesCanvasMock({ manualEdit: true, access: "viewer" });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findByRole(
      "button",
      { name: "Read slide text" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();
    expect(document.querySelector("[data-slides-floating-bar]")).toBeNull();
  });

  it("hides visual canvas and insert tools cleanly in Viewing and Reading modes", async () => {
    setupSlidesCanvasMock({ manualEdit: true, access: "owner" });
    mount(`/a/${SLIDE_DECK_ID}`);

    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).not.toBeNull();

    // Switch mode pill to Viewing -> visual canvas and tools disappear completely
    const viewer = document.querySelector(".oa-viewer");
    expect(viewer).not.toHaveAttribute("data-reload-guard");
    const modePill = screen.getByRole("button", {
      name: "Slide mode: Editing",
    });
    fireEvent.pointerDown(modePill, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Viewing/i }));
    await waitFor(() =>
      expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull(),
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();
    expect(viewer).not.toHaveAttribute("data-reload-guard");

    // Commenter Reading mode -> Suggesting visual canvas and tools disappear and restore
    cleanup();
    setupSlidesCanvasMock({ manualEdit: true, access: "commenter" });
    mount(`/a/${SLIDE_DECK_ID}`);
    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Read slide text" }));
    await waitFor(() =>
      expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull(),
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to slides" }));
    await waitFor(() =>
      expect(
        document.querySelector("[data-slides-visual-canvas]"),
      ).not.toBeNull(),
    );
  });

  it("lets an untouched deck in Editing reload, and holds it for each unsaved edit (#5685)", async () => {
    let answer: (res: Response | undefined) => void = () => {};
    let held: Promise<Response | undefined> | undefined;
    const { savedPayloads } = setupSlidesCanvasMock({ onSave: () => held });
    mount(`/a/${SLIDE_DECK_ID}`);
    const title = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(
          '[data-canvas-el-label="Title box"]',
        );
        expect(el).not.toBeNull();
        return el as HTMLElement;
      },
      { timeout: FIRST_LOAD_MS },
    );
    const viewer = document.querySelector(".oa-viewer") as HTMLElement;
    const blockedBy = () =>
      reloadState(new QueryClient(), document.createElement("section"), "me");
    expect(
      screen.getByRole("button", { name: "Slide mode: Editing" }),
    ).toBeInTheDocument();
    expect(viewer).not.toHaveAttribute("data-reload-guard");
    expect(blockedBy().blocked).toBeNull();

    // Words being typed on the canvas are nowhere else yet.
    fireEvent.doubleClick(title);
    const box = await screen.findByRole("textbox", { name: "Edit Title box" });
    expect(box.closest("[data-reload-guard]")).toHaveAttribute(
      "data-reload-guard",
      "draft",
    );
    fireEvent.keyDown(box, { key: "Escape" });
    expect(blockedBy().blocked).toBeNull();

    // A save on its way holds as "saving"; one that failed stays a draft.
    held = new Promise((resolve) => {
      answer = resolve;
    });
    fireEvent.click(
      document.querySelector("[data-slides-add-text]") as HTMLElement,
    );
    await waitFor(() => expect(savedPayloads).toHaveLength(1));
    expect(viewer).toHaveAttribute("data-reload-guard", "saving");
    await act(async () => {
      answer(HttpResponse.json({ error: "nope" }, { status: 500 }));
    });
    await waitFor(() =>
      expect(viewer).toHaveAttribute("data-reload-guard", "draft"),
    );
    expect(blockedBy().blocked).toBe("draft");
  });

  it("holds reload while typed speaker notes wait to save (#5685)", async () => {
    const { savedPayloads } = setupSlidesCanvasMock({});
    mount(`/a/${SLIDE_DECK_ID}`);
    const viewer = await waitFor(
      () => {
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull();
        return document.querySelector(".oa-viewer") as HTMLElement;
      },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Notes/ }));
    const notes = await screen.findByRole("textbox", {
      name: "Speaker notes for slide 1",
    });
    await waitFor(() => expect(notes).toBeEnabled());
    expect(viewer).not.toHaveAttribute("data-reload-guard");

    fireEvent.change(notes, { target: { value: "Slow down here." } });
    expect(viewer).toHaveAttribute("data-reload-guard", "draft");
    await waitFor(() => expect(savedPayloads).toHaveLength(1));
    await waitFor(() =>
      expect(viewer).not.toHaveAttribute("data-reload-guard"),
    );
  });

  it("editor uses + Text, + Shape, Color, Delete, Ask Agent element anchor chip, and silent auto-save (never shows Saving.../Saved)", async () => {
    const postedComments: Array<{
      body: string;
      anchor: { kind: string; slideId?: string; elementId?: string };
    }> = [];
    const mock = setupSlidesCanvasMock({
      manualEdit: true,
      access: "owner",
      onComment: (body) =>
        postedComments.push(
          body as {
            body: string;
            anchor: { kind: string; slideId?: string; elementId?: string };
          },
        ),
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );

    // Select untouched unstamped Title box -> open Ask Agent (Cmd+J) ->
    // chip shows "Element: Title box" with stable slideId="cover" and NO synthetic elementId!
    const titleBox = document.querySelector<HTMLElement>(
      '[data-canvas-el-label="Title box"]',
    );
    expect(titleBox).not.toBeNull();
    if (!titleBox) throw new Error("Missing Title box");
    fireEvent.pointerDown(titleBox, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerUp(window);

    fireEvent.keyDown(window, { key: "j", metaKey: true });
    const composer = await screen.findByRole("region", { name: "Ask Agent" });
    const anchorChip = composer.querySelector("[data-slides-ask-anchor]");
    expect(anchorChip).toHaveTextContent("Element: Title box");
    expect(anchorChip).toHaveAttribute("data-slides-ask-slide-id", "cover");
    expect(anchorChip).not.toHaveAttribute("data-slides-ask-element-id");

    const askInput = composer.querySelector<HTMLInputElement>(
      "[data-slides-ask-input]",
    );
    if (!askInput) throw new Error("Missing ask input");
    fireEvent.change(askInput, { target: { value: "Tighten this headline" } });
    fireEvent.click(screen.getByRole("button", { name: /Send/i }));
    await waitFor(() => expect(postedComments).toHaveLength(1));
    expect(postedComments[0]?.anchor).toEqual({
      kind: "note",
      slideId: "cover",
    });
    expect(postedComments[0]?.body).toContain(
      "[slide:cover · Element: Title box]",
    );
    expect(postedComments[0]?.body).not.toContain("cover-el-2");

    // Close Ask composer
    fireEvent.keyDown(composer, { key: "Escape" });

    // Click + Text -> persists to deck.html + slides.json silently
    fireEvent.click(screen.getByRole("button", { name: "Insert text box" }));
    await waitFor(() => expect(mock.getHtml()).toContain("New callout text"));
    expect(mock.getManifest().slides[0]?.text).toContain("New callout text");

    // Click + Shape -> persists shape block
    fireEvent.click(screen.getByRole("button", { name: "Insert shape" }));
    await waitFor(() => expect(mock.getHtml()).toContain("New card"));

    // Click Color -> cycles selected shape fill color and persists
    const htmlBeforeColor = mock.getHtml();
    fireEvent.click(
      screen.getByRole("button", { name: "Cycle element color" }),
    );
    await waitFor(() => expect(mock.getHtml()).not.toBe(htmlBeforeColor));

    // Click Delete -> removes selected shape block and persists
    fireEvent.click(
      screen.getByRole("button", { name: "Delete selected element" }),
    );
    await waitFor(() => expect(mock.getHtml()).not.toContain("New card"));

    // Silent auto-save (#4139): NEVER displays "Saving..." or "Saved" copy!
    expect(screen.queryByText(/Saving|Saved/i)).toBeNull();
  });

  it("recovers cleanly from 409 version conflict on canvas mutation via Keep mine", async () => {
    let conflictOnce = true;
    const mock = setupSlidesCanvasMock({
      manualEdit: true,
      access: "owner",
      onSave: () => {
        if (conflictOnce) {
          conflictOnce = false;
          return HttpResponse.json(
            {
              error: {
                code: "version_conflict",
                message: "Version 2 is current.",
                details: { currentVersion: 2, expectedVersion: 1 },
              },
            },
            { status: 409 },
          );
        }
        return undefined;
      },
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );

    fireEvent.click(screen.getByRole("button", { name: "Insert text box" }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveAttribute("data-error-kind", "conflict");
    expect(banner).toHaveTextContent(/Version 2 was published/i);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep mine" }));
    });

    await waitFor(() =>
      expect(document.querySelector("[data-slides-error-banner]")).toBeNull(),
    );
    expect(mock.savedPayloads).toHaveLength(2);
    expect(mock.savedPayloads[1]?.expectedVersion).toBe(2);
    expect(mock.getHtml()).toContain("New callout text");
  });

  it("fails closed on unrecognized deck HTML layout (no visual canvas, shows Open Source escape hatch on insert attempt)", async () => {
    const customHtml =
      "<!doctype html><html><body><div class='custom-webgl-stage'>Custom Deck</div></body></html>";
    const mock = setupSlidesCanvasMock({
      manualEdit: true,
      access: "owner",
      initialHtml: customHtml,
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Slide mode: Editing" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() =>
      expect(
        document.querySelector("[data-slides-floating-bar]"),
      ).not.toBeNull(),
    );

    // Visual canvas MUST NOT mount on unrecognized layout
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();

    // Attempting + Text surfaces unsupported_layout banner guiding to Open Source (zero POSTs!)
    fireEvent.click(screen.getByRole("button", { name: "Insert text box" }));
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveAttribute("data-error-kind", "unsupported_layout");
    expect(
      screen.getByRole("button", { name: "Open Source" }),
    ).toBeInTheDocument();
    expect(mock.savedPayloads).toHaveLength(0);
  });
});

describe("Codex high-effort review regressions (#4249 findings 1-7)", () => {
  it("Finding 1: nested multi-element cover deck edit modifies ONLY the leaf headline, preserves sibling eyebrow/subtitle/SVG, and never overwrites manifest title with running header/eyebrow", () => {
    const nestedCoverHtml = `<!doctype html>
<html lang="en">
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    <header class="running-header"><p>DECK 01 · OPTICS</p></header>
    <div class="cover-grid">
      <div class="cover-copy">
        <p class="eyebrow" style="color:#ff6b4a;font-family:monospace;text-transform:uppercase;font-size:11px">OPTICS · PERCEPTION</p>
        <h1>The Invisible Architecture of Color.</h1>
        <p class="subtitle" style="color:#b7bdc6">Perceptually uniform color systems.</p>
      </div>
      <div class="cover-visual">
        <svg aria-label="Prism Graphic" viewBox="0 0 220 220" fill="none">
          <circle cx="110" cy="110" r="74" stroke="#ff6b4a" stroke-width="10" />
          <polygon points="110,58 158,142 62,142" stroke="#f6f3ec" stroke-width="2.5" />
        </svg>
      </div>
    </div>
  </main></div>
</div></div>
</body>
</html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "cover",
          title: "The Invisible Architecture of Color.",
          text: "Perceptually uniform color systems.",
          alt: [],
        },
      ],
    };

    const parsed = parseSlideCanvas(manifest, nestedCoverHtml, 0);
    expect(parsed).not.toBeNull();
    // Leaf-walked into 5 distinct elements: running header, eyebrow, h1, subtitle, svg
    expect(parsed?.elements.map((e) => [e.tag, e.kind, e.label])).toEqual([
      ["p", "text", "Running header"],
      ["p", "text", "Eyebrow"],
      ["h1", "text", "Title box"],
      ["p", "text", "Subtitle"],
      ["svg", "graphic", "Prism Graphic"],
    ]);

    const h1El = parsed?.elements.find((e) => e.tag === "h1");
    expect(h1El).toBeDefined();
    if (!h1El) throw new Error("Missing h1 element");

    const edited = updateCanvasElementTextInDeck(
      manifest,
      nestedCoverHtml,
      {},
      0,
      h1El.id,
      "Rebalanced Color Systems",
    );
    expect(edited).not.toBeNull();
    if (!edited) throw new Error("Headline edit failed");

    // Headline updated, AND every sibling element (running header, eyebrow, subtitle, SVG) survived intact!
    expect(edited.html).toContain("Rebalanced Color Systems");
    expect(edited.html).toContain("DECK 01 · OPTICS");
    expect(edited.html).toContain("OPTICS · PERCEPTION");
    expect(edited.html).toContain("Perceptually uniform color systems.");
    expect(edited.html).toContain("<svg");
    expect(edited.html).toContain('points="110,58 158,142 62,142"');
    expect(edited.deck.slides[0]?.title).toBe("Rebalanced Color Systems");

    // Editing a running header on a heading-less slide must NEVER replace manifest title!
    const chromeOnlyHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <header><p>ACME DECK · 2026</p></header>
          <p class="eyebrow">SECTION ONE</p>
        </main></div>
      </div></body></html>`;
    const chromeManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Executive Overview", text: "", alt: [] }],
    };
    const chromeParsed = parseSlideCanvas(chromeManifest, chromeOnlyHtml, 0);
    const headerEl = chromeParsed?.elements[0];
    if (!headerEl) throw new Error("Missing header element");
    const editedChrome = updateCanvasElementTextInDeck(
      chromeManifest,
      chromeOnlyHtml,
      {},
      0,
      headerEl.id,
      "ACME DECK · 2027",
    );
    expect(editedChrome?.deck.slides[0]?.title).toBe("Executive Overview");
  });

  it("Finding 2: raw-text and executable tags (style, script, textarea, title, xmp, iframe, noembed, noframes, noscript, template) are strictly excluded from editable canvas targets", () => {
    const adversarialHtml = `<!doctype html>
<html lang="en">
<body>
<div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover">
    <style data-oa-el-id="bad-style">.x { color: red; }</style>
    <script data-oa-el-id="bad-script">window.__pwn = 1;</script>
    <textarea data-oa-el-id="bad-textarea">raw text</textarea>
    <title data-oa-el-id="bad-title">Raw Title</title>
    <xmp data-oa-el-id="bad-xmp">raw xmp</xmp>
    <iframe data-oa-el-id="bad-iframe" src="about:blank">fallback</iframe>
    <noembed data-oa-el-id="bad-noembed">noembed</noembed>
    <noframes data-oa-el-id="bad-noframes">noframes</noframes>
    <noscript data-oa-el-id="bad-noscript">noscript</noscript>
    <template data-oa-el-id="bad-template"><p>Inside template</p></template>
    <h1>Safe Heading</h1>
  </main></div>
</div>
</body>
</html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Safe Heading", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, adversarialHtml, 0);
    expect(parsed).not.toBeNull();
    expect(parsed?.elements).toHaveLength(1);
    expect(parsed?.elements[0]?.tag).toBe("h1");
    expect(parsed?.elements[0]?.text).toBe("Safe Heading");

    // Direct mutation against any raw-text element ID fails closed (returns null)
    for (const badId of [
      "bad-style",
      "bad-script",
      "bad-textarea",
      "bad-title",
      "bad-xmp",
      "bad-iframe",
      "bad-noembed",
      "bad-noframes",
      "bad-noscript",
      "bad-template",
    ]) {
      expect(
        updateCanvasElementTextInDeck(
          manifest,
          adversarialHtml,
          {},
          0,
          badId,
          "</textarea><img src=x onerror=alert(1)>",
        ),
      ).toBeNull();
    }
  });

  it("Finding 3: 85-block slide preserves block 85 in slides.json and deleting the last text element clears stale manifest title", () => {
    const blocks = Array.from(
      { length: 85 },
      (_, i) => `<p>Slide block number ${i + 1}</p>`,
    ).join("\n");
    const bigHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <h1>Dense Slide</h1>
          ${blocks}
        </main></div>
      </div></body></html>`;
    const bigManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Dense Slide", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(bigManifest, bigHtml, 0);
    expect(parsed?.elements).toHaveLength(80); // interactive cap stays 80
    const firstEl = parsed?.elements[0];
    if (!firstEl) throw new Error("Missing heading");

    const edited = updateCanvasElementTextInDeck(
      bigManifest,
      bigHtml,
      {},
      0,
      firstEl.id,
      "Dense Slide Updated",
    );
    expect(edited).not.toBeNull();
    expect(edited?.deck.slides[0]?.title).toBe("Dense Slide Updated");
    // Reading Mode manifest MUST include block 85 (never truncated at 80!)
    expect(edited?.deck.slides[0]?.text).toContain("Slide block number 85");

    // Deleting the last text element clears stale title & text cleanly
    const singleHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <h1>Deleted Soon</h1>
        </main></div>
      </div></body></html>`;
    const singleManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Deleted Soon", text: "Old", alt: [] }],
    };
    const singleParsed = parseSlideCanvas(singleManifest, singleHtml, 0);
    const sole = singleParsed?.elements[0];
    if (!sole) throw new Error("Missing sole element");
    const deleted = deleteCanvasElementInDeck(
      singleManifest,
      singleHtml,
      {},
      0,
      sole.id,
    );
    expect(deleted).not.toBeNull();
    expect(deleted?.selectedElementId).toBeNull();
    expect(deleted?.deck.slides[0]?.title).toBe("Slide 1");
    expect(deleted?.deck.slides[0]?.title).not.toBe("Deleted Soon");
    expect(deleted?.deck.slides[0]?.text).toBe("");
  });

  it("Finding 4: deleting 1st of 3 un-stamped elements stamps stable IDs and selects original 2nd survivor, never shifting to original 3rd", () => {
    const threeHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <p>First Block</p>
          <h1>Second Headline</h1>
          <p>Third Subtitle</p>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Second Headline", text: "", alt: [] }],
    };

    const initial = parseSlideCanvas(manifest, threeHtml, 0);
    expect(initial?.elements.map((e) => e.text)).toEqual([
      "First Block",
      "Second Headline",
      "Third Subtitle",
    ]);
    const firstId = initial?.elements[0]?.id;
    const secondId = initial?.elements[1]?.id;
    if (!firstId || !secondId) throw new Error("Missing initial IDs");

    const deleted = deleteCanvasElementInDeck(
      manifest,
      threeHtml,
      {},
      0,
      firstId,
    );
    expect(deleted).not.toBeNull();
    if (!deleted) throw new Error("Delete failed");

    // Selected survivor ID matches original 2nd element
    expect(deleted.selectedElementId).toBe(secondId);

    // Re-parsing serialized HTML preserves exact survivor identity (NOT shifted to Third Subtitle!)
    const reparsed = parseSlideCanvas(deleted.deck, deleted.html, 0);
    const selectedAfterReparse = reparsed?.elements.find(
      (e) => e.id === deleted.selectedElementId,
    );
    expect(selectedAfterReparse?.text).toBe("Second Headline");
    expect(selectedAfterReparse?.text).not.toBe("Third Subtitle");
  });

  it("Finding 5: multi-line inline edit preserves line breaks across contentEditable commit, deck.html <br> serialization, and reparse", () => {
    const parsed = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 0);
    if (!parsed) throw new Error("Expected parsed canvas");
    const titleEl = parsed.elements[1];
    if (!titleEl) throw new Error("Expected title element");

    const onEditText = vi.fn();
    const { container } = render(
      <SlidesVisualCanvas
        canvas={parsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={titleEl.id}
        onSelectElement={vi.fn()}
        onMoveElement={vi.fn()}
        onResizeElement={vi.fn()}
        onEditElementText={onEditText}
        onDeleteElement={vi.fn()}
      />,
    );

    const elBox = container.querySelector<HTMLElement>(
      `[data-canvas-el="${titleEl.id}"]`,
    );
    if (!elBox) throw new Error("Missing element box");

    // Simulate Enter / Shift+Enter creating <div> / <br> inside contentEditable
    fireEvent.doubleClick(elBox);
    const textEl = elBox.querySelector<HTMLElement>(
      `[data-canvas-el-text="${titleEl.id}"]`,
    );
    if (!textEl) throw new Error("Missing text node");
    textEl.innerHTML = "First<div>Second</div>";
    fireEvent.blur(textEl);
    expect(onEditText).toHaveBeenCalledWith(titleEl.id, "First\nSecond");

    // Persist multi-line edit into deck.html via safe Text + <br> nodes and verify round-trip
    const persisted = updateCanvasElementTextInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
      titleEl.id,
      "First\nSecond",
    );
    expect(persisted).not.toBeNull();
    if (!persisted) throw new Error("Persist failed");
    expect(persisted.html).toContain("First<br>Second");
    const reparsed = parseSlideCanvas(persisted.deck, persisted.html, 0);
    expect(reparsed?.elements.find((e) => e.id === titleEl.id)?.text).toBe(
      "First\nSecond",
    );
  });

  it("Finding 6: two identically-labeled Card shapes pass distinct stable elementId to Ask Agent anchor and comment body", async () => {
    const twoCardsHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <div data-oa-el-id="card-alpha" data-oa-el-kind="shape" data-oa-el-label="Card" style="left:6%;top:20%;width:36%;height:30%;background:#2350d0;color:#ffffff">First Card</div>
          <div data-oa-el-id="card-beta" data-oa-el-kind="shape" data-oa-el-label="Card" style="left:50%;top:20%;width:36%;height:30%;background:#2350d0;color:#ffffff">Second Card</div>
        </main></div>
      </div></body></html>`;
    const twoCardsManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Cards", text: "", alt: [] }],
    };
    const posted: Array<{
      body: string;
      anchor: { kind: string; slideId?: string; elementId?: string };
    }> = [];
    setupSlidesCanvasMock({
      manualEdit: true,
      access: "owner",
      initialHtml: twoCardsHtml,
      initialManifest: twoCardsManifest,
      onComment: (b) =>
        posted.push(
          b as {
            body: string;
            anchor: { kind: string; slideId?: string; elementId?: string };
          },
        ),
    });

    mount(`/a/${SLIDE_DECK_ID}`);
    await waitFor(
      () =>
        expect(
          document.querySelector('[data-canvas-el="card-alpha"]'),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );

    // Select first Card and submit Ask Agent
    const cardA = document.querySelector<HTMLElement>(
      '[data-canvas-el="card-alpha"]',
    );
    const cardB = document.querySelector<HTMLElement>(
      '[data-canvas-el="card-beta"]',
    );
    if (!cardA || !cardB) throw new Error("Missing cards");

    fireEvent.pointerDown(cardA, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(window);
    const askTriggerA = document.querySelector("[data-slides-ask-trigger]");
    if (!askTriggerA) throw new Error("Missing Ask Agent trigger");
    fireEvent.click(askTriggerA);
    const composerA = await screen.findByRole("region", { name: "Ask Agent" });
    expect(composerA.querySelector("[data-slides-ask-anchor]")).toHaveAttribute(
      "data-slides-ask-element-id",
      "card-alpha",
    );
    const inputA = composerA.querySelector("[data-slides-ask-input]");
    if (!inputA) throw new Error("Missing Ask input A");
    fireEvent.change(inputA, {
      target: { value: "Refine left card" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send/i }));
    await waitFor(() => expect(posted).toHaveLength(1));
    fireEvent.keyDown(composerA, { key: "Escape" });

    // Select second Card (identical label "Card") and submit Ask Agent
    fireEvent.pointerDown(cardB, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(window);
    const askTriggerB = document.querySelector("[data-slides-ask-trigger]");
    if (!askTriggerB) throw new Error("Missing Ask Agent trigger");
    fireEvent.click(askTriggerB);
    const composerB = await screen.findByRole("region", { name: "Ask Agent" });
    expect(composerB.querySelector("[data-slides-ask-anchor]")).toHaveAttribute(
      "data-slides-ask-element-id",
      "card-beta",
    );
    const inputB = composerB.querySelector("[data-slides-ask-input]");
    if (!inputB) throw new Error("Missing Ask input B");
    fireEvent.change(inputB, {
      target: { value: "Refine right card" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send/i }));
    await waitFor(() => expect(posted).toHaveLength(2));

    expect(posted[0]?.anchor).toEqual({
      kind: "note",
      slideId: "cover",
      elementId: "card-alpha",
    });
    expect(posted[1]?.anchor).toEqual({
      kind: "note",
      slideId: "cover",
      elementId: "card-beta",
    });
    expect(posted[0]?.body).toContain(
      "[slide:cover · Element: Card (card-alpha)]",
    );
    expect(posted[1]?.body).toContain(
      "[slide:cover · Element: Card (card-beta)]",
    );
  });

  it("Finding 7A: inline SVG renders actual sanitized <svg> preview (not dashed placeholder) and strips script/foreignObject/on*/javascript: href", () => {
    const svgHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <svg aria-label="Prism Graphic" viewBox="0 0 220 220" onload="alert(1)" fill="none">
            <script>alert("xss")</script>
            <foreignObject width="100" height="100"><div><img src="x" onerror="alert(2)"/></div></foreignObject>
            <a href="javascript:alert(3)"><rect x="0" y="0" width="10" height="10"/></a>
            <circle cx="110" cy="110" r="74" stroke="#ff6b4a" stroke-width="10" onclick="alert(4)" />
            <polygon points="110,58 158,142 62,142" stroke="#f6f3ec" stroke-width="2.5" />
          </svg>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Cover", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, svgHtml, 0);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("Expected parsed canvas");

    const { container } = render(
      <SlidesVisualCanvas
        canvas={parsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={null}
        onSelectElement={vi.fn()}
        onMoveElement={vi.fn()}
        onResizeElement={vi.fn()}
        onEditElementText={vi.fn()}
        onDeleteElement={vi.fn()}
      />,
    );

    const svgPreview = container.querySelector<SVGSVGElement>(
      "[data-canvas-svg-preview]",
    );
    expect(svgPreview).not.toBeNull();
    // Actual sanitized SVG rendered — NO dashed placeholder card!
    expect(container.querySelector(".oa-slides-cv-graphic-card")).toBeNull();
    expect(svgPreview?.querySelector("circle")).not.toBeNull();
    expect(svgPreview?.querySelector("polygon")).not.toBeNull();
    // Strictly sanitized: zero script, foreignObject, a/javascript:, or on* attributes!
    expect(svgPreview?.querySelector("script")).toBeNull();
    expect(
      svgPreview?.querySelector("foreignObject, foreignobject"),
    ).toBeNull();
    expect(svgPreview?.querySelector("a")).toBeNull();
    expect(svgPreview?.getAttribute("onload")).toBeNull();
    expect(
      svgPreview?.querySelector("circle")?.getAttribute("onclick"),
    ).toBeNull();
  });
});

describe("Codex round-2 review regressions (#4249 remaining 7 findings)", () => {
  it("Finding 1: editing <h1> (or <h2>) inside a semantic <header> preserves it as slide title in slides.json while keeping .os-chrome/.os-running-hdr/non-heading eyebrow as chrome", () => {
    const headerTitleHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <div class="os-running-hdr"><p>RUNNING DECK META</p></div>
          <header>
            <p class="eyebrow">CHAPTER 01</p>
            <h1>Semantic Header Title</h1>
          </header>
          <p>Supporting body copy.</p>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "cover",
          title: "Semantic Header Title",
          text: "Supporting body copy.",
          alt: [],
        },
      ],
    };

    const parsed = parseSlideCanvas(manifest, headerTitleHtml, 0);
    expect(parsed).not.toBeNull();
    const h1El = parsed?.elements.find((e) => e.tag === "h1");
    expect(h1El?.label).toBe("Title box");
    if (!h1El) throw new Error("Missing h1 inside <header>");

    const edited = updateCanvasElementTextInDeck(
      manifest,
      headerTitleHtml,
      {},
      0,
      h1El.id,
      "Updated Semantic Header Title",
    );
    expect(edited).not.toBeNull();
    expect(edited?.deck.slides[0]?.title).toBe("Updated Semantic Header Title");
    expect(edited?.deck.slides[0]?.text).toContain("Supporting body copy.");

    // Also verify <h2> inside <header> acts as slide title, while <header class="os-chrome"><h2> stays chrome
    const h2HeaderHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <header class="os-chrome"><h2>Chrome Banner</h2></header>
          <header><h2>Real Section Title</h2></header>
        </main></div>
      </div></body></html>`;
    const h2Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Real Section Title", text: "", alt: [] }],
    };
    const h2Parsed = parseSlideCanvas(h2Manifest, h2HeaderHtml, 0);
    const realH2 = h2Parsed?.elements.find(
      (e) => e.text === "Real Section Title",
    );
    const chromeH2 = h2Parsed?.elements.find((e) => e.text === "Chrome Banner");
    expect(chromeH2?.label).toBe("Running header");
    expect(realH2?.label).toBe("Headline");
    if (!realH2) throw new Error("Missing real h2");
    const editedH2 = updateCanvasElementTextInDeck(
      h2Manifest,
      h2HeaderHtml,
      {},
      0,
      realH2.id,
      "Renamed Section Title",
    );
    expect(editedH2?.deck.slides[0]?.title).toBe("Renamed Section Title");
  });

  it("Finding 2: SVG sanitizer rejects inherited Object.prototype keys (constructor, toString, __proto__) and raw non-color paint strings while allowing valid solid colors", () => {
    const doc = new DOMParser().parseFromString(
      `<svg viewBox="0 0 100 100" constructor="evil" toString="evil" __proto__="evil" fill="url(https://evil.test/p)" stroke="not-a-color">
        <constructor><circle cx="10" cy="10" r="5" /></constructor>
        <toString><rect x="0" y="0" width="10" height="10" /></toString>
        <circle cx="50" cy="50" r="40" fill="url(https://evil.test/p)" stroke="var(--evil)" />
        <rect x="5" y="5" width="20" height="20" fill="none" stroke="currentColor" />
        <polygon points="10,10 20,20 0,20" fill="transparent" stroke="rgba(255, 107, 74, 0.8)" />
        <path d="M0 0 L10 10" fill="rebeccapurple" stroke="hsl(210, 80%, 50%)" />
      </svg>`,
      "image/svg+xml",
    );
    const svgEl = doc.documentElement;
    const tree = sanitizeInlineSvgElement(svgEl);
    expect(tree).not.toBeNull();
    if (!tree) throw new Error("Expected sanitized SVG tree");

    // Inherited prototype attributes & tags are strictly dropped
    expect(Object.hasOwn(tree.attrs, "constructor")).toBe(false);
    expect(Object.hasOwn(tree.attrs, "toString")).toBe(false);
    expect(Object.hasOwn(tree.attrs, "__proto__")).toBe(false);
    expect(tree.children.map((c) => c.tag)).toEqual([
      "circle",
      "rect",
      "polygon",
      "path",
    ]);

    // Unsafe/non-color paint strings dropped (never fall through raw strings)
    expect(tree.attrs.fill).toBeUndefined();
    expect(tree.attrs.stroke).toBeUndefined();
    expect(tree.children[0]?.attrs.fill).toBeUndefined();
    expect(tree.children[0]?.attrs.stroke).toBeUndefined();

    // Valid paint keywords & strict solid colors preserved
    expect(tree.children[1]?.attrs.fill).toBe("none");
    expect(tree.children[1]?.attrs.stroke).toBe("currentColor");
    expect(tree.children[2]?.attrs.fill).toBe("transparent");
    expect(tree.children[2]?.attrs.stroke).toBe("rgba(255, 107, 74, 0.8)");
    expect(tree.children[3]?.attrs.fill).toBe("rebeccapurple");
    expect(tree.children[3]?.attrs.stroke).toBe("hsl(210, 80%, 50%)");
  });

  it("Finding 3: preserves paragraphs containing <a> links and inline phrasing tags during edit + Reading mode extraction, and preserves block 10,001 within manifest char budget", () => {
    const linkHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <h1>Color Systems</h1>
          <p>Read the <a href="https://example.com/spec"><strong>OKLCH</strong> <em>spec</em></a> and <code>clamp()</code> <mark>notes</mark> with <span>inline</span> H<sub>2</sub>O<sup>2</sup>.</p>
        </main></div>
      </div></body></html>`;
    const linkManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Color Systems", text: "", alt: [] }],
    };

    const parsedLink = parseSlideCanvas(linkManifest, linkHtml, 0);
    expect(parsedLink?.elements).toHaveLength(2);
    expect(parsedLink?.elements[1]?.text).toBe(
      "Read the OKLCH spec and clamp() notes with inline H2O2.",
    );

    const h1 = parsedLink?.elements[0];
    if (!h1) throw new Error("Missing h1");
    const editedSibling = updateCanvasElementTextInDeck(
      linkManifest,
      linkHtml,
      {},
      0,
      h1.id,
      "Updated Color Systems",
    );
    expect(editedSibling).not.toBeNull();
    // Sibling paragraph with <a> link stays intact in deck.html AND extracted into slides.json!
    expect(editedSibling?.html).toContain(
      '<a href="https://example.com/spec">',
    );
    expect(editedSibling?.deck.slides[0]?.title).toBe("Updated Color Systems");
    expect(editedSibling?.deck.slides[0]?.text).toContain(
      "Read the OKLCH spec and clamp() notes with inline H2O2.",
    );

    // >10,000 tiny text blocks within SLIDES_LIMITS.textChars (48,000) preserves block 10,001!
    const tinyBlocks = Array.from({ length: 10_000 }, () => "<p>a</p>").join(
      "",
    );
    const massiveHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <h1>Many Blocks</h1>
          ${tinyBlocks}
          <p>BLOCK-10001-PRESERVED</p>
        </main></div>
      </div></body></html>`;
    const massiveManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Many Blocks", text: "", alt: [] }],
    };
    const parsedMassive = parseSlideCanvas(massiveManifest, massiveHtml, 0);
    const massiveH1 = parsedMassive?.elements[0];
    if (!massiveH1) throw new Error("Missing massive h1");
    const editedMassive = updateCanvasElementTextInDeck(
      massiveManifest,
      massiveHtml,
      {},
      0,
      massiveH1.id,
      "Many Blocks Updated",
    );
    expect(editedMassive).not.toBeNull();
    expect(editedMassive?.deck.slides[0]?.text).toContain(
      "BLOCK-10001-PRESERVED",
    );
  });

  it("Finding 4: Chromium contentEditable trailing sentinel <br> produces exact newline count without doubling, and leading/trailing newlines round-trip cleanly on reparse and reopen", () => {
    const parseCe = (innerHTML: string) => {
      const div = document.createElement("div");
      div.innerHTML = innerHTML;
      return extractPlainTextWithLineBreaks(div, { fromContentEditable: true });
    };

    // Exact Chromium contentEditable Enter representations (no doubled newlines!)
    expect(parseCe("A<div><br></div>")).toBe("A\n");
    expect(parseCe("A<br><br>")).toBe("A\n");
    expect(parseCe("A<div><br></div><div><br></div>")).toBe("A\n\n");
    expect(parseCe("<div><br></div>A")).toBe("\nA");
    expect(parseCe("<div><br></div>A<div><br></div>")).toBe("\nA\n");
    expect(parseCe("<div><br></div><div>A</div><div><br></div>")).toBe("\nA\n");
    expect(parseCe("A<div>B</div><div><br></div>")).toBe("A\nB\n");
    expect(parseCe("<br>")).toBe("");

    // Persist "\nA\n" into deck.html -> "<br>A<br>" (NOT doubled, NOT trimmed!) -> reparse preserves "\nA\n"
    const initial = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 0);
    const titleEl = initial?.elements[1];
    if (!titleEl) throw new Error("Missing title element");

    const saved = updateCanvasElementTextInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
      titleEl.id,
      "\nA\n",
    );
    expect(saved).not.toBeNull();
    if (!saved) throw new Error("Save failed");
    expect(saved.html).toContain("<br>A<br></h1>");
    expect(saved.html).not.toContain("A<br><br>");

    const reparsed = parseSlideCanvas(saved.deck, saved.html, 0);
    const reparsedTitle = reparsed?.elements.find((e) => e.id === titleEl.id);
    expect(reparsedTitle?.text).toBe("\nA\n");

    // Reopen in SlidesVisualCanvas and blur untouched -> no spurious change; add one more line -> "\nA\n\n"
    if (!reparsed) throw new Error("Reparse failed");
    const onEditText = vi.fn();
    const { container } = render(
      <SlidesVisualCanvas
        canvas={reparsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={titleEl.id}
        onSelectElement={vi.fn()}
        onMoveElement={vi.fn()}
        onResizeElement={vi.fn()}
        onEditElementText={onEditText}
        onDeleteElement={vi.fn()}
      />,
    );
    const elBox = container.querySelector<HTMLElement>(
      `[data-canvas-el="${titleEl.id}"]`,
    );
    if (!elBox) throw new Error("Missing element box");

    // Reopen and blur untouched -> exact "\nA\n" preserved, zero spurious edit callback
    fireEvent.doubleClick(elBox);
    const editable1 = elBox.querySelector<HTMLElement>(
      `[data-canvas-el-text="${titleEl.id}"]`,
    );
    if (!editable1) throw new Error("Missing editable 1");
    expect(
      extractPlainTextWithLineBreaks(editable1, { fromContentEditable: true }),
    ).toBe("\nA\n");
    fireEvent.blur(editable1);
    expect(onEditText).not.toHaveBeenCalled();

    // Reopen, simulate one more Enter (appending <div><br></div>), blur -> "\nA\n\n"
    fireEvent.doubleClick(elBox);
    const editable2 = elBox.querySelector<HTMLElement>(
      `[data-canvas-el-text="${titleEl.id}"]`,
    );
    if (!editable2) throw new Error("Missing editable 2");
    const extraLine = document.createElement("div");
    extraLine.appendChild(document.createElement("br"));
    editable2.appendChild(extraLine);
    fireEvent.blur(editable2);
    expect(onEditText).toHaveBeenCalledWith(titleEl.id, "\nA\n\n");
  });

  it("Finding 5: deleting and re-adding a shape produces a distinct non-reused elementId, and untouched unstamped elements report hasPersistedId=false", () => {
    const initial = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 0);
    expect(initial?.elements.every((e) => e.hasPersistedId === false)).toBe(
      true,
    );

    // Add shape -> delete shape -> add shape again -> MUST NOT reuse first shape's ID!
    const added1 = addCanvasShapeElementInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
    );
    expect(added1?.selectedElementId).toBeTruthy();
    if (!added1?.selectedElementId) throw new Error("Add shape 1 failed");
    const firstId = added1.selectedElementId;
    expect(firstId).toMatch(
      /^cover-shp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const parsedAfterAdd1 = parseSlideCanvas(added1.deck, added1.html, 0);
    expect(
      parsedAfterAdd1?.elements.find((e) => e.id === firstId)?.hasPersistedId,
    ).toBe(true);

    const deleted = deleteCanvasElementInDeck(
      added1.deck,
      added1.html,
      {},
      0,
      firstId,
    );
    expect(deleted).not.toBeNull();
    if (!deleted) throw new Error("Delete shape failed");

    const added2 = addCanvasShapeElementInDeck(
      deleted.deck,
      deleted.html,
      {},
      0,
    );
    expect(added2?.selectedElementId).toBeTruthy();
    if (!added2?.selectedElementId) throw new Error("Add shape 2 failed");
    const secondId = added2.selectedElementId;
    expect(secondId).toMatch(
      /^cover-shp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(secondId).not.toBe(firstId);
  });

  it("Finding 7: moving a nested element inside a 50%-width positioned container promotes it directly onto the slide root so 40% persists as 40% of the slide (never halved to 20%) and preserves inherited styles", () => {
    const nestedColHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <div class="col-left" style="position:relative;width:50%;height:100%;color:#ff6b4a;font-family:monospace">
            <h1 style="left:6%;top:10%;width:40%;height:22%">Nested Headline</h1>
            <p>Nested Copy</p>
          </div>
          <div class="col-right" style="position:relative;width:50%;height:100%">
            <p>Right Column</p>
          </div>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Nested Headline", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, nestedColHtml, 0);
    const h1El = parsed?.elements.find((e) => e.tag === "h1");
    if (!h1El) throw new Error("Missing nested h1");

    const moved = moveCanvasElementInDeck(
      manifest,
      nestedColHtml,
      {},
      0,
      h1El.id,
      40,
      25,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move failed");

    const savedDoc = new DOMParser().parseFromString(moved.html, "text/html");
    const slideRoot = savedDoc.querySelector<HTMLElement>(
      '[data-slide-id="cover"]',
    );
    const movedH1 = savedDoc.querySelector<HTMLElement>(
      `[data-oa-el-id="${h1El.id}"]`,
    );
    expect(slideRoot).not.toBeNull();
    expect(movedH1).not.toBeNull();
    // Promoted directly onto the 16:9 slide root (NOT trapped inside 50% .col-left!)
    expect(movedH1?.parentElement).toBe(slideRoot);
    expect(movedH1?.style.position).toBe("absolute");
    expect(movedH1?.style.left).toBe("40%");
    expect(movedH1?.style.top).toBe("25%");
    // Inherited color & font-family from .col-left preserved!
    expect(movedH1?.style.color).toBe("rgb(255, 107, 74)");
    expect(movedH1?.style.fontFamily).toBe("monospace");
    // Untouched siblings stay inside their original containers (NEVER reparented!)
    // while an inert flow spacer preserves document order and layout spacing
    const colLeft = savedDoc.querySelector(".col-left");
    const colRight = savedDoc.querySelector(".col-right");
    expect(colLeft).not.toBeNull();
    expect(colRight).not.toBeNull();
    expect(
      colLeft?.querySelector(`[data-oa-flow-spacer="${h1El.id}"]`),
    ).not.toBeNull();
    expect(colLeft?.querySelector(":scope > p")?.textContent).toBe(
      "Nested Copy",
    );
    expect(colRight?.querySelector(":scope > p")?.textContent).toBe(
      "Right Column",
    );

    const reparsed = parseSlideCanvas(moved.deck, moved.html, 0);
    expect(reparsed?.elements.map((e) => e.text)).toEqual([
      "Nested Headline",
      "Nested Copy",
      "Right Column",
    ]);
    expect(reparsed?.elements[0]?.x).toBe(40);
    expect(reparsed?.elements[0]?.y).toBe(25);
    expect(reparsed?.elements[1]?.y).toBe(16);
    expect(reparsed?.elements[2]?.y).toBe(38);
  });
});

describe("Codex round-3 review regressions (#4249 5 surgical findings)", () => {
  it("v3 Finding 1: allows same-SVG url(#validId) for allowlisted gradient/pattern/clipPath defs while stripping external, data:, javascript:, cross-SVG, and missing refs", () => {
    const svgDeckHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <svg aria-label="First SVG" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#ff6b4a" />
                <stop offset="100%" stop-color="#f6b26b" />
              </linearGradient>
              <radialGradient id="halo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="#7f9cff" />
              </radialGradient>
              <pattern id="dots" width="10" height="10" patternUnits="userSpaceOnUse">
                <circle cx="5" cy="5" r="2" fill="#f6f3ec" />
              </pattern>
              <clipPath id="frame"><rect x="0" y="0" width="80" height="80" /></clipPath>
            </defs>
            <foreignObject width="10" height="10">
              <linearGradient id="smuggled"><stop offset="0%" stop-color="#ff0000" /></linearGradient>
            </foreignObject>
            <g id="plainGroup"></g>
            <rect x="0" y="0" width="100" height="100" fill="url(#warm)" stroke="url(#halo)" clip-path="url(#frame)" />
            <circle cx="50" cy="50" r="20" fill="url(#dots)" />
            <path d="M0 0 L10 10" fill="url(https://evil.test/grad#warm)" stroke="url(data:image/svg+xml,<svg/>)" />
            <line x1="0" y1="0" x2="10" y2="10" stroke="url(javascript:alert(1))" />
            <ellipse cx="10" cy="10" rx="5" ry="5" fill="url(#missing)" stroke="url(#otherSvgGrad)" />
            <polygon points="0,0 10,0 5,10" fill="url(#plainGroup)" stroke="url(#smuggled)" />
          </svg>
          <svg aria-label="Second SVG" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="otherSvgGrad"><stop offset="0%" stop-color="#5bc77f" /></linearGradient>
            </defs>
            <rect x="0" y="0" width="50" height="50" fill="url(#warm)" stroke="url(#otherSvgGrad)" />
          </svg>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "SVG Gradients", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, svgDeckHtml, 0);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("Expected parsed canvas");

    const firstSvgTree = parsed.elements[0]?.graphic?.svgTree;
    const secondSvgTree = parsed.elements[1]?.graphic?.svgTree;
    expect(firstSvgTree).toBeDefined();
    expect(secondSvgTree).toBeDefined();
    if (!firstSvgTree || !secondSvgTree) throw new Error("Missing SVG trees");

    const firstRect = firstSvgTree.children.find((c) => c.tag === "rect");
    const firstCircle = firstSvgTree.children.find((c) => c.tag === "circle");
    const firstPath = firstSvgTree.children.find((c) => c.tag === "path");
    const firstLine = firstSvgTree.children.find((c) => c.tag === "line");
    const firstEllipse = firstSvgTree.children.find((c) => c.tag === "ellipse");
    const firstPolygon = firstSvgTree.children.find((c) => c.tag === "polygon");

    // Valid same-SVG fragment paint/clip refs survive cleanly with per-SVG scoped IDs
    const firstScope = firstSvgTree.idScope;
    const secondScope = secondSvgTree.idScope;
    expect(firstScope).toBeTruthy();
    expect(secondScope).toBeTruthy();
    expect(firstScope).not.toBe(secondScope);
    expect(firstRect?.attrs.fill).toBe(`url(#${firstScope}-warm)`);
    expect(firstRect?.attrs.stroke).toBe(`url(#${firstScope}-halo)`);
    expect(firstRect?.attrs.clipPath).toBe(`url(#${firstScope}-frame)`);
    expect(firstCircle?.attrs.fill).toBe(`url(#${firstScope}-dots)`);

    // External URLs, data:/javascript:, missing IDs, cross-SVG IDs, non-paint tags, and smuggled defs are strictly stripped
    expect(firstPath?.attrs.fill).toBeUndefined();
    expect(firstPath?.attrs.stroke).toBeUndefined();
    expect(firstLine?.attrs.stroke).toBeUndefined();
    expect(firstEllipse?.attrs.fill).toBeUndefined();
    expect(firstEllipse?.attrs.stroke).toBeUndefined();
    expect(firstPolygon?.attrs.fill).toBeUndefined();
    expect(firstPolygon?.attrs.stroke).toBeUndefined();

    // Second SVG cannot reference First SVG's `#warm`, while its own `#otherSvgGrad` is allowed (and scoped)
    const secondRect = secondSvgTree.children.find((c) => c.tag === "rect");
    expect(secondRect?.attrs.fill).toBeUndefined();
    expect(secondRect?.attrs.stroke).toBe(`url(#${secondScope}-otherSvgGrad)`);

    // React preview renders scoped `<linearGradient id="${firstScope}-warm">` and matching `fill` cleanly
    const { container } = render(
      <SlidesVisualCanvas
        canvas={parsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={null}
        onSelectElement={vi.fn()}
        onMoveElement={vi.fn()}
        onResizeElement={vi.fn()}
        onEditElementText={vi.fn()}
        onDeleteElement={vi.fn()}
      />,
    );
    const previews = container.querySelectorAll("[data-canvas-svg-preview]");
    expect(previews).toHaveLength(2);
    expect(
      previews[0]?.querySelector(`linearGradient#${firstScope}-warm`),
    ).not.toBeNull();
    expect(
      previews[0]?.querySelector(":scope > rect")?.getAttribute("fill"),
    ).toBe(`url(#${firstScope}-warm)`);

    // Moving the SVG preserves authored `fill="url(#warm)"` on round-trip in deck.html
    // while stripping dangling/cross-SVG/external paint refs from the modified SVG
    const firstSvgEl = parsed.elements[0];
    if (!firstSvgEl) throw new Error("Missing first SVG element");
    const moved = moveCanvasElementInDeck(
      manifest,
      svgDeckHtml,
      {},
      0,
      firstSvgEl.id,
      15,
      20,
    );
    expect(moved?.html).toContain('fill="url(#warm)"');
    expect(moved?.html).not.toContain('fill="url(#missing)"');
    expect(moved?.html).not.toContain(
      'fill="url(https://evil.test/grad#warm)"',
    );
    expect(moved?.html).not.toContain('stroke="url(javascript:alert(1))"');
  });

  it("v3 Finding 2: preserves untouched 4,008-char paragraph in Reading mode slides.json without 4,000-char truncation (bounded only by 48,000-char manifest budget)", () => {
    const longParagraph = `${"a".repeat(4_000)}TAIL5678`;
    expect(longParagraph).toHaveLength(4_008);
    const html = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <h1>Short Heading</h1>
          <p>${longParagraph}</p>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        { id: "cover", title: "Short Heading", text: longParagraph, alt: [] },
      ],
    };

    const parsed = parseSlideCanvas(manifest, html, 0);
    const h1 = parsed?.elements.find((e) => e.tag === "h1");
    if (!h1) throw new Error("Missing heading");

    const edited = updateCanvasElementTextInDeck(
      manifest,
      html,
      {},
      0,
      h1.id,
      "Updated Heading",
    );
    expect(edited).not.toBeNull();
    expect(edited?.deck.slides[0]?.title).toBe("Updated Heading");
    expect(edited?.deck.slides[0]?.text).toHaveLength(4_008);
    expect(edited?.deck.slides[0]?.text.endsWith("TAIL5678")).toBe(true);

    // Global 48,000-char SLIDES_LIMITS.textChars budget is still enforced when exceeded
    const hugeParagraph = "b".repeat(50_000);
    const hugeHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover">
          <h1>Cap Test</h1>
          <p>${hugeParagraph}</p>
        </main></div>
      </div></body></html>`;
    const hugeManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Cap Test", text: "", alt: [] }],
    };
    const hugeH1 = parseSlideCanvas(hugeManifest, hugeHtml, 0)?.elements[0];
    if (!hugeH1) throw new Error("Missing huge h1");
    const hugeEdited = updateCanvasElementTextInDeck(
      hugeManifest,
      hugeHtml,
      {},
      0,
      hugeH1.id,
      "Cap Test 2",
    );
    expect(hugeEdited).not.toBeNull();
    const totalChars =
      (hugeEdited?.deck.slides[0]?.title.length ?? 0) +
      (hugeEdited?.deck.slides[0]?.text.length ?? 0);
    expect(totalChars).toBe(48_000);
  });

  it("v3 Finding 3: Chromium Shift+Enter single trailing break emits single <br> (not A<br><br>) while preserving genuine double breaks", () => {
    const parseCeFromNodes = (build: (root: HTMLDivElement) => void) => {
      const div = document.createElement("div");
      build(div);
      return extractPlainTextWithLineBreaks(div, { fromContentEditable: true });
    };
    const parseCeHtml = (innerHTML: string) =>
      parseCeFromNodes((d) => {
        d.innerHTML = innerHTML;
      });

    // Chromium `white-space: pre-wrap` Shift+Enter DOM shapes:
    // - Single Shift+Enter after "A": Text("A"), Text("\n"), Text("\n") -> "A\n" (NOT "A\n\n"!)
    expect(
      parseCeFromNodes((d) => {
        d.append(
          document.createTextNode("A"),
          document.createTextNode("\n"),
          document.createTextNode("\n"),
        );
      }),
    ).toBe("A\n");
    // - Genuine double Shift+Enter after "A": Text("A"), "\n", "\n", "\n" -> "A\n\n"
    expect(
      parseCeFromNodes((d) => {
        d.append(
          document.createTextNode("A"),
          document.createTextNode("\n"),
          document.createTextNode("\n"),
          document.createTextNode("\n"),
        );
      }),
    ).toBe("A\n\n");
    // - Shift+Enter + "B" -> "A\nB"; double Shift+Enter + "B" -> "A\n\nB"
    expect(parseCeHtml("A\nB")).toBe("A\nB");
    expect(parseCeHtml("A\n\nB")).toBe("A\n\nB");
    // - Empty + single Shift+Enter -> "\n"; A + Shift+Enter + Backspace -> "A"
    expect(parseCeHtml("\n\n")).toBe("\n");
    expect(parseCeHtml("A\n")).toBe("A");
    // - Mixed Enter + Shift+Enter combinations
    expect(parseCeHtml("A<div>B\n\n</div>")).toBe("A\nB\n");
    expect(parseCeHtml("A<div>\n<br></div>")).toBe("A\n\n");
    expect(parseCeHtml("A\n\n<div><br></div>")).toBe("A\n\n");
    expect(parseCeHtml("A\n\n<div>B</div>")).toBe("A\n\nB");
    // - Non-pre-wrap `<br>` sentinel forms
    expect(parseCeHtml("A<br><br>")).toBe("A\n");
    expect(parseCeHtml("A<br><br><br>")).toBe("A\n\n");
    expect(parseCeHtml("A<br><br><div>B</div>")).toBe("A\n\nB");
    expect(parseCeHtml("<br><div>A</div>")).toBe("\nA");

    // End-to-end persistence check: single Shift+Enter persists `A<br>`, double persists `A<br><br>`
    const initial = parseSlideCanvas(SAMPLE_MANIFEST, RICH_DECK_HTML, 0);
    const titleEl = initial?.elements[1];
    if (!titleEl) throw new Error("Missing title element");

    const singleShiftEnterText = parseCeHtml("A\n\n");
    const savedSingle = updateCanvasElementTextInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
      titleEl.id,
      singleShiftEnterText,
    );
    expect(savedSingle?.html).toContain("A<br></h1>");
    expect(savedSingle?.html).not.toContain("A<br><br>");

    const doubleShiftEnterText = parseCeHtml("A\n\n\n");
    const savedDouble = updateCanvasElementTextInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
      titleEl.id,
      doubleShiftEnterText,
    );
    expect(savedDouble?.html).toContain("A<br><br></h1>");
  });

  it("v3 Finding 4: uses full crypto.randomUUID() (never 8-char slice) and tracks deleted IDs so reinserted shapes/text boxes never reuse a deleted ID", () => {
    const dupUuid = "11111111-1111-4111-8111-111111111111";
    const freshShapeUuid = "22222222-2222-4222-8222-222222222222";
    const textUuid1 = "33333333-3333-4333-8333-333333333333";
    const textUuid2 = "44444444-4444-4444-8444-444444444444";

    const uuidSpy = vi
      .spyOn(globalThis.crypto, "randomUUID")
      .mockReturnValueOnce(dupUuid)
      .mockReturnValueOnce(dupUuid) // simulated collision with just-deleted shape ID
      .mockReturnValueOnce(freshShapeUuid)
      .mockReturnValueOnce(textUuid1)
      .mockReturnValueOnce(textUuid1) // simulated collision with just-deleted text ID
      .mockReturnValueOnce(textUuid2);

    // Shape: insert -> delete -> reinsert (must skip deleted dupUuid and use freshShapeUuid!)
    const shape1 = addCanvasShapeElementInDeck(
      SAMPLE_MANIFEST,
      RICH_DECK_HTML,
      {},
      0,
    );
    expect(shape1?.selectedElementId).toBe(`cover-shp-${dupUuid}`);
    if (!shape1?.selectedElementId) throw new Error("Shape 1 failed");

    const shapeDeleted = deleteCanvasElementInDeck(
      shape1.deck,
      shape1.html,
      {},
      0,
      shape1.selectedElementId,
    );
    expect(shapeDeleted).not.toBeNull();
    if (!shapeDeleted) throw new Error("Shape delete failed");

    const shape2 = addCanvasShapeElementInDeck(
      shapeDeleted.deck,
      shapeDeleted.html,
      {},
      0,
    );
    expect(shape2?.selectedElementId).toBe(`cover-shp-${freshShapeUuid}`);
    expect(shape2?.selectedElementId).not.toBe(shape1.selectedElementId);

    // Text box: insert -> delete -> reinsert (must skip deleted textUuid1 and use textUuid2!)
    const text1 = addCanvasTextElementInDeck(
      shape2?.deck ?? SAMPLE_MANIFEST,
      shape2?.html ?? RICH_DECK_HTML,
      {},
      0,
    );
    expect(text1?.selectedElementId).toBe(`cover-txt-${textUuid1}`);
    if (!text1?.selectedElementId) throw new Error("Text 1 failed");

    const textDeleted = deleteCanvasElementInDeck(
      text1.deck,
      text1.html,
      {},
      0,
      text1.selectedElementId,
    );
    expect(textDeleted).not.toBeNull();
    if (!textDeleted) throw new Error("Text delete failed");

    const text2 = addCanvasTextElementInDeck(
      textDeleted.deck,
      textDeleted.html,
      {},
      0,
    );
    expect(text2?.selectedElementId).toBe(`cover-txt-${textUuid2}`);
    expect(text2?.selectedElementId).not.toBe(text1.selectedElementId);
    expect(uuidSpy).toHaveBeenCalledTimes(6);

    // Very long slide ID still preserves the FULL 36-char UUID within the 64-char limit
    uuidSpy.mockRestore();
    const longSlideId = "s".repeat(55);
    const longSlideHtml = RICH_DECK_HTML.replace(
      'data-slide-id="cover"',
      `data-slide-id="${longSlideId}"`,
    );
    const firstSampleSlide = SAMPLE_MANIFEST.slides[0];
    if (!firstSampleSlide) throw new Error("Missing sample slide 0");
    const longManifest: SlidesManifest = {
      ...SAMPLE_MANIFEST,
      slides: [
        { ...firstSampleSlide, id: longSlideId },
        ...SAMPLE_MANIFEST.slides.slice(1),
      ],
    };
    const longAdded = addCanvasTextElementInDeck(
      longManifest,
      longSlideHtml,
      {},
      0,
    );
    expect(longAdded?.selectedElementId).toBeTruthy();
    expect((longAdded?.selectedElementId ?? "").length).toBeLessThanOrEqual(64);
    expect(longAdded?.selectedElementId).toMatch(
      /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("v3 Finding 5: reparenting a moved or resized nested element moves ONLY that element and leaves untouched sibling <a href='#appendix'><img></a> intact inside its anchor", () => {
    const anchoredSiblingHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <div class="col-left" style="position:relative;width:50%;height:100%;color:#ff6b4a">
            <h1>Moved Headline</h1>
            <p>Untouched Sibling Paragraph</p>
          </div>
          <div class="solo-wrap"><h2 style="color:#7f9cff">Solo Heading</h2></div>
          <div class="col-right" style="position:relative;width:50%;height:100%">
            <a href="#appendix"><img src="assets/diagram.png" alt="Appendix Diagram" /></a>
          </div>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: ["assets/diagram.png"],
      slides: [{ id: "cover", title: "Moved Headline", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, anchoredSiblingHtml, 0);
    const h1El = parsed?.elements.find((e) => e.tag === "h1");
    const h2El = parsed?.elements.find((e) => e.tag === "h2");
    if (!h1El || !h2El) throw new Error("Missing headings");

    // 1. Move h1 -> ONLY h1 is promoted to slide root; <a href="#appendix"><img></a> stays untouched inside its anchor!
    const moved = moveCanvasElementInDeck(
      manifest,
      anchoredSiblingHtml,
      {},
      0,
      h1El.id,
      35,
      20,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move failed");

    const movedDoc = new DOMParser().parseFromString(moved.html, "text/html");
    const slideRoot = movedDoc.querySelector('[data-slide-id="cover"]');
    const movedH1 = movedDoc.querySelector<HTMLElement>(
      `[data-oa-el-id="${h1El.id}"]`,
    );
    expect(movedH1?.parentElement).toBe(slideRoot);
    expect(movedH1?.style.position).toBe("absolute");
    expect(movedH1?.style.left).toBe("35%");
    expect(movedH1?.style.top).toBe("20%");

    // Untouched sibling <p> stays inside .col-left (NEVER reparented!) preceded by a cloned inert flow spacer,
    // and keeps its original parsed vertical position (46%, NOT shifted to 16%!)
    const untouchedP = movedDoc.querySelector<HTMLElement>(".col-left > p");
    expect(untouchedP?.textContent).toBe("Untouched Sibling Paragraph");
    const spacer = movedDoc.querySelector<HTMLElement>(
      `.col-left > h1[data-oa-flow-spacer="${h1El.id}"]`,
    );
    expect(spacer).not.toBeNull();
    expect(spacer?.getAttribute("aria-hidden")).toBe("true");
    expect(spacer?.hasAttribute("inert")).toBe(true);
    expect(spacer?.hasAttribute("data-oa-el-id")).toBe(false);
    const reparsedMoved = parseSlideCanvas(moved.deck, moved.html, 0);
    expect(
      reparsedMoved?.elements.find(
        (e) => e.text === "Untouched Sibling Paragraph",
      )?.y,
    ).toBe(46);

    // Untouched sibling <a href="#appendix"><img></a> remains 100% intact inside .col-right > <a>!
    const anchor = movedDoc.querySelector<HTMLAnchorElement>(
      '.col-right > a[href="#appendix"]',
    );
    expect(anchor).not.toBeNull();
    const anchoredImg = anchor?.querySelector<HTMLImageElement>(
      'img[src="assets/diagram.png"]',
    );
    expect(anchoredImg).not.toBeNull();
    expect(anchoredImg?.parentElement).toBe(anchor);

    // 2. Resize h2 (sole child of .solo-wrap) -> promotes ONLY h2, leaves cloned inert flow spacer in .solo-wrap, and keeps anchor intact!
    const resized = resizeCanvasElementInDeck(
      moved.deck,
      moved.html,
      {},
      0,
      h2El.id,
      { x: 10, y: 50, w: 45, h: 18 },
    );
    expect(resized).not.toBeNull();
    if (!resized) throw new Error("Resize failed");
    const resizedDoc = new DOMParser().parseFromString(
      resized.html,
      "text/html",
    );
    expect(
      resizedDoc.querySelector(
        `.solo-wrap > h2[data-oa-flow-spacer="${h2El.id}"]`,
      ),
    ).not.toBeNull();
    expect(
      resizedDoc.querySelector(
        '.col-right > a[href="#appendix"] > img[src="assets/diagram.png"]',
      ),
    ).not.toBeNull();

    // 3. Adding a new text box or shape ALSO leaves untouched sibling <a href="#appendix"><img></a> intact!
    const addedText = addCanvasTextElementInDeck(
      manifest,
      anchoredSiblingHtml,
      {},
      0,
    );
    expect(addedText).not.toBeNull();
    const addedDoc = new DOMParser().parseFromString(
      addedText?.html ?? "",
      "text/html",
    );
    expect(
      addedDoc.querySelector(
        '.col-right > a[href="#appendix"] > img[src="assets/diagram.png"]',
      ),
    ).not.toBeNull();
  });
});

describe("Codex round-4 review regressions (#4249 3 surgical findings)", () => {
  it("v4 Finding 1: removes mask from SVG def allowlist, scopes duplicate #warm IDs per SVG so two SVGs render distinct gradients, and strips dangling/invalid refs when serializing edited SVGs", () => {
    const dualSvgHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <svg aria-label="Red Warm SVG" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#ff0000" />
                <stop offset="100%" stop-color="#cc0000" />
              </linearGradient>
              <mask id="secretMask"><rect x="0" y="0" width="100" height="100" fill="#ffffff" /></mask>
              <clipPath id="clipBox"><rect x="0" y="0" width="90" height="90" /></clipPath>
            </defs>
            <rect class="swatch" x="0" y="0" width="100" height="100" fill="url(#warm)" mask="url(#secretMask)" clip-path="url(#clipBox)" />
            <circle class="bad-clip-paint" cx="50" cy="50" r="10" fill="url(#clipBox)" stroke="url(#missing)" />
          </svg>
          <svg aria-label="Blue Warm SVG" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#0000ff" />
                <stop offset="100%" stop-color="#0000cc" />
              </linearGradient>
            </defs>
            <rect class="swatch" x="0" y="0" width="100" height="100" fill="url(#warm)" />
          </svg>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Dual SVG", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, dualSvgHtml, 0);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("Expected parsed canvas");
    expect(parsed.elements).toHaveLength(2);

    const tree1 = parsed.elements[0]?.graphic?.svgTree;
    const tree2 = parsed.elements[1]?.graphic?.svgTree;
    expect(tree1?.idScope).toBeTruthy();
    expect(tree2?.idScope).toBeTruthy();
    expect(tree1?.idScope).not.toBe(tree2?.idScope);

    // `mask` tag and attribute are strictly excluded; `clipPath` is NOT accepted as a paint server for `fill`
    const defs1 = tree1?.children.find((c) => c.tag === "defs");
    expect(defs1?.children.some((c) => c.tag === ("mask" as string))).toBe(
      false,
    );
    const rect1 = tree1?.children.find((c) => c.tag === "rect");
    const circle1 = tree1?.children.find((c) => c.tag === "circle");
    expect(rect1?.attrs.mask).toBeUndefined();
    expect(rect1?.attrs.fill).toBe(`url(#${tree1?.idScope}-warm)`);
    expect(rect1?.attrs.clipPath).toBe(`url(#${tree1?.idScope}-clipBox)`);
    expect(circle1?.attrs.fill).toBeUndefined();
    expect(circle1?.attrs.stroke).toBeUndefined();

    const rect2 = tree2?.children.find((c) => c.tag === "rect");
    expect(rect2?.attrs.fill).toBe(`url(#${tree2?.idScope}-warm)`);
    expect(rect1?.attrs.fill).not.toBe(rect2?.attrs.fill);

    // Render BOTH SVGs in SlidesVisualCanvas -> zero duplicate DOM IDs, each references its own red/blue gradient!
    const { container } = render(
      <SlidesVisualCanvas
        canvas={parsed}
        artifactId={SLIDE_DECK_ID}
        version={1}
        selectedElementId={null}
        onSelectElement={vi.fn()}
        onMoveElement={vi.fn()}
        onResizeElement={vi.fn()}
        onEditElementText={vi.fn()}
        onDeleteElement={vi.fn()}
      />,
    );
    const previews = container.querySelectorAll("[data-canvas-svg-preview]");
    expect(previews).toHaveLength(2);
    const grad1 = previews[0]?.querySelector("linearGradient");
    const grad2 = previews[1]?.querySelector("linearGradient");
    expect(grad1?.id).toBe(`${tree1?.idScope}-warm`);
    expect(grad2?.id).toBe(`${tree2?.idScope}-warm`);
    expect(grad1?.id).not.toBe(grad2?.id);
    expect(
      previews[0]?.querySelector(":scope > rect")?.getAttribute("fill"),
    ).toBe(`url(#${grad1?.id})`);
    expect(
      previews[1]?.querySelector(":scope > rect")?.getAttribute("fill"),
    ).toBe(`url(#${grad2?.id})`);
    expect(grad1?.querySelector("stop")?.getAttribute("stop-color")).toBe(
      "#ff0000",
    );
    expect(grad2?.querySelector("stop")?.getAttribute("stop-color")).toBe(
      "#0000ff",
    );

    // Moving the first SVG strips dangling/invalid refs (`#missing`, `mask`, `fill=url(#clipBox)`) in deck.html
    // while preserving its valid authored `fill="url(#warm)"` and `clip-path="url(#clipBox)"`
    const firstEl = parsed.elements[0];
    if (!firstEl) throw new Error("Missing first SVG");
    const moved = moveCanvasElementInDeck(
      manifest,
      dualSvgHtml,
      {},
      0,
      firstEl.id,
      10,
      15,
    );
    expect(moved).not.toBeNull();
    const savedDoc = new DOMParser().parseFromString(
      moved?.html ?? "",
      "text/html",
    );
    const savedSvg1 = savedDoc.querySelector(`[data-oa-el-id="${firstEl.id}"]`);
    expect(
      savedSvg1?.querySelector(":scope > rect")?.getAttribute("fill"),
    ).toBe("url(#warm)");
    expect(
      savedSvg1?.querySelector(":scope > rect")?.getAttribute("clip-path"),
    ).toBe("url(#clipBox)");
    expect(
      savedSvg1?.querySelector(":scope > rect")?.getAttribute("mask"),
    ).toBeNull();
    expect(savedSvg1?.querySelector("circle")?.getAttribute("fill")).toBeNull();
    expect(
      savedSvg1?.querySelector("circle")?.getAttribute("stroke"),
    ).toBeNull();
  });

  it("v4 Finding 2: deleting paragraph 80 on an 81-paragraph slide NEVER reassigns cover-el-80 to paragraph 81", () => {
    const paragraphs = Array.from(
      { length: 81 },
      (_, idx) => `<p>Paragraph ${idx + 1}</p>`,
    ).join("");
    const html81 = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="dense">
          ${paragraphs}
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "dense", title: "Dense", text: "", alt: [] }],
    };

    const initial = parseSlideCanvas(manifest, html81, 0);
    expect(initial?.elements).toHaveLength(80);
    const el80 = initial?.elements[79];
    expect(el80?.id).toBe("dense-el-80");
    expect(el80?.text).toBe("Paragraph 80");
    if (!el80) throw new Error("Missing 80th paragraph");

    const deleted = deleteCanvasElementInDeck(manifest, html81, {}, 0, el80.id);
    expect(deleted).not.toBeNull();
    if (!deleted) throw new Error("Delete failed");

    const afterDelete = parseSlideCanvas(deleted.deck, deleted.html, 0);
    expect(afterDelete?.elements).toHaveLength(80);
    const promoted81 = afterDelete?.elements[79];
    expect(promoted81?.text).toBe("Paragraph 81");
    expect(promoted81?.id).not.toBe("dense-el-80");
    expect(afterDelete?.elements.some((e) => e.id === "dense-el-80")).toBe(
      false,
    );

    // Even if `data-oa-el-id` were manually absent on Paragraph 81, passing usedIds skips `dense-el-80`
    const unstamped81Doc = new DOMParser().parseFromString(
      deleted.html,
      "text/html",
    );
    const p81Dom = Array.from(unstamped81Doc.querySelectorAll("p")).find(
      (p) => p.textContent === "Paragraph 81",
    );
    p81Dom?.removeAttribute("data-oa-el-id");
    const unstampedHtml = `<!doctype html>${unstamped81Doc.documentElement.outerHTML}`;
    const reparsedUnstamped = parseSlideCanvas(deleted.deck, unstampedHtml, 0, {
      usedIds: new Set(["dense-el-80"]),
    });
    const reparsed81 = reparsedUnstamped?.elements[79];
    expect(reparsed81?.text).toBe("Paragraph 81");
    expect(reparsed81?.id).not.toBe("dense-el-80");
  });

  it("v4 Finding 3: moving nested heading keeps sibling subtitle at ~46%, keeps sibling <a href='#appendix'><img></a> intact inside <a>, AND moving middle paragraph preserves Reading mode order (First, Second, Third)", () => {
    // (a) + (b): Moving nested heading keeps sibling subtitle at 46% AND keeps <a href="#appendix"><img></a> inside <a>
    const layoutHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <div class="col-left" style="position:relative;width:50%;height:100%">
            <h1>Nested Heading</h1>
            <p>Untouched Subtitle</p>
          </div>
          <div class="col-right" style="position:relative;width:50%;height:100%">
            <a href="#appendix"><img src="assets/diagram.png" alt="Appendix Diagram" /></a>
          </div>
        </main></div>
      </div></body></html>`;
    const layoutManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: ["assets/diagram.png"],
      slides: [
        {
          id: "cover",
          title: "Nested Heading",
          text: "Untouched Subtitle",
          alt: [],
        },
      ],
    };

    const initialLayout = parseSlideCanvas(layoutManifest, layoutHtml, 0);
    const heading = initialLayout?.elements.find((e) => e.tag === "h1");
    const subtitle = initialLayout?.elements.find(
      (e) => e.text === "Untouched Subtitle",
    );
    const linkedImg = initialLayout?.elements.find((e) => e.tag === "img");
    expect(heading?.y).toBe(16);
    expect(subtitle?.y).toBe(46);
    if (!heading || !subtitle || !linkedImg)
      throw new Error("Missing elements");

    const movedHeading = moveCanvasElementInDeck(
      layoutManifest,
      layoutHtml,
      {},
      0,
      heading.id,
      30,
      12,
    );
    expect(movedHeading).not.toBeNull();
    if (!movedHeading) throw new Error("Move heading failed");

    const afterMove = parseSlideCanvas(movedHeading.deck, movedHeading.html, 0);
    const subtitleAfter = afterMove?.elements.find((e) => e.id === subtitle.id);
    // (a) Subtitle stayed at 46% (NEVER shifted up to 16%!)
    expect(subtitleAfter?.y).toBe(46);

    // (b) Untouched sibling <a href="#appendix"><img></a> stayed intact inside its <a>!
    const layoutDoc = new DOMParser().parseFromString(
      movedHeading.html,
      "text/html",
    );
    const anchor = layoutDoc.querySelector<HTMLAnchorElement>(
      'a[href="#appendix"]',
    );
    const imgInAnchor = anchor?.querySelector<HTMLImageElement>(
      'img[src="assets/diagram.png"]',
    );
    expect(anchor).not.toBeNull();
    expect(imgInAnchor).not.toBeNull();
    expect(imgInAnchor?.parentElement).toBe(anchor);

    // Even moving the linked <img> itself keeps it intact inside <a href="#appendix">!
    const movedLinkedImg = moveCanvasElementInDeck(
      movedHeading.deck,
      movedHeading.html,
      {},
      0,
      linkedImg.id,
      58,
      24,
    );
    expect(movedLinkedImg).not.toBeNull();
    const afterImgMoveDoc = new DOMParser().parseFromString(
      movedLinkedImg?.html ?? "",
      "text/html",
    );
    const movedAnchor = afterImgMoveDoc.querySelector<HTMLAnchorElement>(
      'a[href="#appendix"]',
    );
    expect(movedAnchor?.style.left).toBe("58%");
    expect(movedAnchor?.style.top).toBe("24%");
    expect(
      movedAnchor?.querySelector('img[src="assets/diagram.png"]'),
    ).not.toBeNull();

    // (c) Moving middle paragraph preserves Reading mode order (First, Second, Third) after subsequent text edits!
    const orderHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="order" style="background:#0b0d12;color:#f6f3ec">
          <div class="col-left" style="position:relative;width:50%;height:100%">
            <p>First</p>
            <p>Second</p>
            <p>Third</p>
          </div>
        </main></div>
      </div></body></html>`;
    const orderManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "order",
          title: "First",
          text: "Second\nThird",
          alt: [],
        },
      ],
    };

    const parsedOrder = parseSlideCanvas(orderManifest, orderHtml, 0);
    const secondEl = parsedOrder?.elements.find((e) => e.text === "Second");
    if (!secondEl) throw new Error("Missing Second paragraph");

    const movedSecond = moveCanvasElementInDeck(
      orderManifest,
      orderHtml,
      {},
      0,
      secondEl.id,
      25,
      42,
    );
    expect(movedSecond).not.toBeNull();
    if (!movedSecond) throw new Error("Move second failed");

    const editedSecond = updateCanvasElementTextInDeck(
      movedSecond.deck,
      movedSecond.html,
      {},
      0,
      secondEl.id,
      "Second Edited",
    );
    expect(editedSecond).not.toBeNull();
    if (!editedSecond) throw new Error("Edit second failed");

    const slide0 = editedSecond.deck.slides[0];
    expect(slide0?.title).toBe("First");
    expect(slide0?.text).toBe("Second Edited\nThird");
    const reparsedOrder = parseSlideCanvas(
      editedSecond.deck,
      editedSecond.html,
      0,
    );
    expect(reparsedOrder?.elements.map((e) => e.text)).toEqual([
      "First",
      "Second Edited",
      "Third",
    ]);
  });
});

describe("Codex round-5 review regressions (#4249 3 surgical fixes)", () => {
  it("v5 Fix 1: preserves quoted CSS fill:url(\"#warm\") / url('#warm') and unquoted url(#warm) on save while strictly rejecting external, data:/javascript:, mismatched quotes, missing IDs, and mask", () => {
    const cssQuotedSvgHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <svg aria-label="Quoted CSS SVG" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="warm" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#ff6b4a" />
                <stop offset="100%" stop-color="#f6b26b" />
              </linearGradient>
              <clipPath id="clipBox"><rect x="0" y="0" width="90" height="90" /></clipPath>
              <mask id="secretMask"><rect x="0" y="0" width="100" height="100" fill="#ffffff" /></mask>
            </defs>
            <rect class="double-quoted" x="0" y="0" width="50" height="50" style='fill:url("#warm");clip-path:url("#clipBox");mask:url("#secretMask")' />
            <rect class="single-quoted" x="50" y="0" width="50" height="50" style="fill:url('#warm');stroke:url('#missing')" />
            <rect class="unquoted" x="0" y="50" width="50" height="50" style="fill:url(#warm)" fill='url("#warm")' />
            <circle class="bad-quotes" cx="75" cy="75" r="10" style='fill:url("#warm&#39;)' />
            <path class="bad-external" d="M0 0 L10 10" style='fill:url("https://evil.test/g#warm");stroke:url("data:image/svg+xml,<svg/>")' />
            <line class="bad-js" x1="0" y1="0" x2="10" y2="10" style='stroke:url("javascript:alert(1)")' />
          </svg>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Quoted SVG", text: "", alt: [] }],
    };

    const parsed = parseSlideCanvas(manifest, cssQuotedSvgHtml, 0);
    const svgEl = parsed?.elements[0];
    expect(svgEl?.kind).toBe("graphic");
    if (!svgEl) throw new Error("Missing SVG element");
    // Quoted presentation attribute `fill='url("#warm")'` is normalized and scoped in preview AST
    const unquotedPreviewRect = svgEl.graphic?.svgTree?.children.find(
      (c) => c.tag === "rect" && c.attrs.y === "50",
    );
    expect(unquotedPreviewRect?.attrs.fill).toBe(
      `url(#${svgEl.graphic?.svgTree?.idScope}-warm)`,
    );

    const moved = moveCanvasElementInDeck(
      manifest,
      cssQuotedSvgHtml,
      {},
      0,
      svgEl.id,
      12,
      18,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move SVG failed");

    const savedDoc = new DOMParser().parseFromString(moved.html, "text/html");
    const dq = savedDoc.querySelector<SVGElement>("rect.double-quoted");
    const sq = savedDoc.querySelector<SVGElement>("rect.single-quoted");
    const uq = savedDoc.querySelector<SVGElement>("rect.unquoted");
    const badQuotes = savedDoc.querySelector<SVGElement>("circle.bad-quotes");
    const badExt = savedDoc.querySelector<SVGElement>("path.bad-external");
    const badJs = savedDoc.querySelector<SVGElement>("line.bad-js");

    expect(dq?.style.getPropertyValue("fill")).toMatch(
      /^url\(["']?#warm["']?\)$/,
    );
    expect(dq?.style.getPropertyValue("clip-path")).toMatch(
      /^url\(["']?#clipBox["']?\)$/,
    );
    expect(dq?.style.getPropertyValue("mask")).toBe("");

    expect(sq?.style.getPropertyValue("fill")).toMatch(
      /^url\(["']?#warm["']?\)$/,
    );
    expect(sq?.style.getPropertyValue("stroke")).toBe("");

    expect(uq?.style.getPropertyValue("fill")).toMatch(
      /^url\(["']?#warm["']?\)$/,
    );
    expect(uq?.getAttribute("fill")).toBe('url("#warm")');

    expect(badQuotes?.style.getPropertyValue("fill")).toBe("");
    expect(badExt?.style.getPropertyValue("fill")).toBe("");
    expect(badExt?.style.getPropertyValue("stroke")).toBe("");
    expect(badJs?.style.getPropertyValue("stroke")).toBe("");
  });

  it("v5 Fix 2: moving nested heading leaves untouched .copy > p inside .copy, inserts zero-text inert flow spacer preserving 46% Y, leaves <a href='#appendix'><img></a> intact, excludes spacers from canvas items, and preserves Reading mode order with standalone <a> First before nested Second", () => {
    const html = `<!doctype html><html><head><style>.copy > p { color: #ff6b4a; }</style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
          <div class="copy" style="position:relative;width:50%;height:100%">
            <h1>Nested Heading</h1>
            <p>Untouched Subtitle</p>
          </div>
          <div class="col-right" style="position:relative;width:50%;height:100%">
            <a href="#appendix"><img src="assets/diagram.png" alt="Appendix Diagram" /></a>
          </div>
        </main></div>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: ["assets/diagram.png"],
      slides: [
        {
          id: "cover",
          title: "Nested Heading",
          text: "Untouched Subtitle",
          alt: [],
        },
      ],
    };

    const initial = parseSlideCanvas(manifest, html, 0);
    const heading = initial?.elements.find((e) => e.tag === "h1");
    const subtitle = initial?.elements.find(
      (e) => e.text === "Untouched Subtitle",
    );
    expect(subtitle?.y).toBe(46);
    if (!heading || !subtitle) throw new Error("Missing elements");

    const moved = moveCanvasElementInDeck(
      manifest,
      html,
      {},
      0,
      heading.id,
      32,
      14,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move heading failed");

    const movedDoc = new DOMParser().parseFromString(moved.html, "text/html");
    const slideRoot = movedDoc.querySelector('[data-slide-id="cover"]');
    const copyDiv = movedDoc.querySelector(".copy");
    const untouchedP = movedDoc.querySelector<HTMLElement>(".copy > p");
    const spacer = movedDoc.querySelector<HTMLElement>(
      `.copy > h1[data-oa-flow-spacer="${heading.id}"]`,
    );
    const movedH1 = movedDoc.querySelector<HTMLElement>(
      `[data-oa-el-id="${heading.id}"]`,
    );

    // Untouched .copy > p stays inside .copy (never reparented!), <a href="#appendix"><img></a> stays intact
    expect(untouchedP).not.toBeNull();
    expect(untouchedP?.parentElement).toBe(copyDiv);
    expect(
      movedDoc.querySelector(
        '.col-right > a[href="#appendix"] > img[src="assets/diagram.png"]',
      ),
    ).not.toBeNull();

    // Only moved h1 was lifted to slide root, leaving a cloned inert spacer at its exact DOM slot
    expect(movedH1?.parentElement).toBe(slideRoot);
    expect(spacer).not.toBeNull();
    expect(spacer?.getAttribute("aria-hidden")).toBe("true");
    expect(spacer?.hasAttribute("inert")).toBe(true);
    expect(spacer?.hasAttribute("data-oa-el-id")).toBe(false);
    expect(spacer?.style.visibility).toBe("hidden");
    expect(spacer?.style.pointerEvents).toBe("none");
    expect(spacer?.getAttribute("style")).toMatch(/user-select\s*:\s*none/i);
    // Never overrides stylesheet margin/padding/font-size/height/width!
    expect(spacer?.style.margin).toBe("");
    expect(spacer?.style.padding).toBe("");
    expect(spacer?.style.fontSize).toBe("");
    expect(spacer?.style.height).toBe("");
    expect(spacer?.style.width).toBe("");
    expect(spacer?.nextElementSibling).toBe(untouchedP);

    // Reparsing excludes [data-oa-flow-spacer] and all its descendants from editable canvas items AND keeps subtitle at 46% Y!
    const reparsed = parseSlideCanvas(moved.deck, moved.html, 0);
    expect(reparsed?.elements).toHaveLength(3);
    expect(
      reparsed?.elements.filter((e) => e.text === "Nested Heading"),
    ).toHaveLength(1);
    expect(reparsed?.elements.find((e) => e.id === subtitle.id)?.y).toBe(46);

    // Moving a second time reuses the existing spacer (zero duplicate spacers!)
    const movedTwice = moveCanvasElementInDeck(
      moved.deck,
      moved.html,
      {},
      0,
      heading.id,
      40,
      20,
    );
    expect(movedTwice).not.toBeNull();
    const twiceDoc = new DOMParser().parseFromString(
      movedTwice?.html ?? "",
      "text/html",
    );
    expect(twiceDoc.querySelectorAll("[data-oa-flow-spacer]")).toHaveLength(1);

    // Reading mode order with standalone <a> "First" before nested "Second" & "Third"
    const anchorOrderHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="anchor-order" style="background:#0b0d12;color:#f6f3ec">
          <div class="copy" style="position:relative;width:50%;height:100%">
            <a href="#first">First</a>
            <p>Second</p>
            <p>Third</p>
          </div>
        </main></div>
      </div></body></html>`;
    const anchorOrderManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "anchor-order",
          title: "First",
          text: "Second\nThird",
          alt: [],
        },
      ],
    };
    const parsedAnchorOrder = parseSlideCanvas(
      anchorOrderManifest,
      anchorOrderHtml,
      0,
    );
    const secondEl = parsedAnchorOrder?.elements.find(
      (e) => e.text === "Second",
    );
    if (!secondEl) throw new Error("Missing Second paragraph");

    const movedSecond = moveCanvasElementInDeck(
      anchorOrderManifest,
      anchorOrderHtml,
      {},
      0,
      secondEl.id,
      28,
      40,
    );
    expect(movedSecond).not.toBeNull();
    if (!movedSecond) throw new Error("Move second failed");

    const editedSecond = updateCanvasElementTextInDeck(
      movedSecond.deck,
      movedSecond.html,
      {},
      0,
      secondEl.id,
      "Second Edited",
    );
    expect(editedSecond).not.toBeNull();
    expect(editedSecond?.deck.slides[0]?.title).toBe("First");
    expect(editedSecond?.deck.slides[0]?.text).toBe("Second Edited\nThird");

    // Deleting a moved element also removes its inert flow spacer cleanly
    const deletedMoved = deleteCanvasElementInDeck(
      movedSecond.deck,
      movedSecond.html,
      {},
      0,
      secondEl.id,
    );
    const afterDeleteDoc = new DOMParser().parseFromString(
      deletedMoved?.html ?? "",
      "text/html",
    );
    expect(afterDeleteDoc.querySelector("[data-oa-flow-spacer]")).toBeNull();
  });

  it("v5 Fix 3: persists deleted positional IDs on <section data-oa-deleted-ids> across full module reload so deleting #80 then reloading and deleting #79 on an 82-paragraph slide NEVER reuses retired cover-el-80 for #82", async () => {
    const paragraphs = Array.from(
      { length: 82 },
      (_, idx) => `<p>Paragraph ${idx + 1}</p>`,
    ).join("");
    const html82 = `<!doctype html><html><body>
      <div class="deck">
        <section class="slide" data-slide-id="cover">
          ${paragraphs}
        </section>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Dense 82", text: "", alt: [] }],
    };

    const initial = parseSlideCanvas(manifest, html82, 0);
    expect(initial?.elements).toHaveLength(80);
    expect(initial?.elements[79]?.id).toBe("cover-el-80");
    expect(initial?.elements[79]?.text).toBe("Paragraph 80");

    // Step 1: Delete #80 -> Paragraph 81 promoted with non-reused ID; cover-el-80 persisted on <section data-oa-deleted-ids>
    const afterDelete80 = deleteCanvasElementInDeck(
      manifest,
      html82,
      {},
      0,
      "cover-el-80",
    );
    expect(afterDelete80).not.toBeNull();
    if (!afterDelete80) throw new Error("Delete #80 failed");

    const docAfter80 = new DOMParser().parseFromString(
      afterDelete80.html,
      "text/html",
    );
    const sectionAfter80 = docAfter80.querySelector(
      'section[data-slide-id="cover"]',
    );
    expect(sectionAfter80?.getAttribute("data-oa-deleted-ids")).toBe(
      "cover-el-80",
    );

    // Step 2: Simulate full page reload by resetting Vitest module registry (wipes in-memory deletedElementIdsBySlide Map!)
    vi.resetModules();
    const freshCanvasMod = await import("../src/viewer/slides/slideCanvasHtml");

    // Step 3: After reload, delete #79 -> Paragraph 82 enters the 80-element window and MUST NOT reuse retired cover-el-80!
    const afterDelete79 = freshCanvasMod.deleteCanvasElementInDeck(
      afterDelete80.deck,
      afterDelete80.html,
      {},
      0,
      "cover-el-79",
    );
    expect(afterDelete79).not.toBeNull();
    if (!afterDelete79) throw new Error("Delete #79 after reload failed");

    const docAfter79 = new DOMParser().parseFromString(
      afterDelete79.html,
      "text/html",
    );
    const sectionAfter79 = docAfter79.querySelector(
      'section[data-slide-id="cover"]',
    );
    expect(sectionAfter79?.getAttribute("data-oa-deleted-ids")).toBe(
      "cover-el-80,cover-el-79",
    );

    const reparsed = freshCanvasMod.parseSlideCanvas(
      afterDelete79.deck,
      afterDelete79.html,
      0,
    );
    expect(reparsed?.elements).toHaveLength(80);
    const p81 = reparsed?.elements.find((e) => e.text === "Paragraph 81");
    const p82 = reparsed?.elements.find((e) => e.text === "Paragraph 82");
    expect(p81?.id).toBeTruthy();
    expect(p82?.id).toBeTruthy();
    expect(p81?.id).not.toBe("cover-el-80");
    expect(p82?.id).not.toBe("cover-el-80");
    expect(p82?.id).not.toBe("cover-el-79");
    expect(p82?.id).not.toBe(p81?.id);
    expect(reparsed?.elements.some((e) => e.id === "cover-el-80")).toBe(false);
    expect(reparsed?.elements.some((e) => e.id === "cover-el-79")).toBe(false);
  });

  it("v6 Fix 1: only promotes enclosing <a> when moved target is its SOLE meaningful child; moving heading inside shared <a> with sibling <p class='sibling'> lifts ONLY heading, keeps .sibling inside <a>/.copy, and preserves Reading body Sibling\\nThird", () => {
    const sharedAnchorHtml = `<!doctype html><html><body>
      <div class="deck">
        <section class="slide" data-slide-id="shared-anchor" style="background:#0b0d12;color:#f6f3ec">
          <div class="copy" style="position:relative;width:50%;height:100%">
            <a href="#card">
              <h1>Shared Heading</h1>
              <p class="sibling">Sibling</p>
            </a>
            <p>Third</p>
          </div>
        </section>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "shared-anchor",
          title: "Shared Heading",
          text: "Sibling\nThird",
          alt: [],
        },
      ],
    };

    const initial = parseSlideCanvas(manifest, sharedAnchorHtml, 0);
    const heading = initial?.elements.find((e) => e.tag === "h1");
    if (!heading) throw new Error("Missing shared-anchor heading");

    const moved = moveCanvasElementInDeck(
      manifest,
      sharedAnchorHtml,
      {},
      0,
      heading.id,
      36,
      18,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move shared-anchor heading failed");

    const doc = new DOMParser().parseFromString(moved.html, "text/html");
    const slideRoot = doc.querySelector(
      'section[data-slide-id="shared-anchor"]',
    );
    const copy = doc.querySelector(".copy");
    const sharedAnchor = doc.querySelector('.copy > a[href="#card"]');
    const siblingP = doc.querySelector('.copy > a[href="#card"] > p.sibling');
    const spacer = doc.querySelector<HTMLElement>(
      `.copy > a[href="#card"] > h1[data-oa-flow-spacer="${heading.id}"]`,
    );
    const movedH1 = doc.querySelector<HTMLElement>(
      `[data-oa-el-id="${heading.id}"]`,
    );

    // ONLY h1 was lifted to slide root; <a> and <p class="sibling"> stay inside .copy!
    expect(movedH1?.parentElement).toBe(slideRoot);
    expect(sharedAnchor?.parentElement).toBe(copy);
    expect(siblingP).not.toBeNull();
    expect(siblingP?.parentElement).toBe(sharedAnchor);
    expect(spacer).not.toBeNull();
    expect(spacer?.nextElementSibling).toBe(siblingP);

    // Reparsing yields only the 3 real elements (never duplicating cloned spacer text)
    const reparsed = parseSlideCanvas(moved.deck, moved.html, 0);
    expect(reparsed?.elements.map((e) => e.text)).toEqual([
      "Shared Heading",
      "Sibling",
      "Third",
    ]);

    // Editing the moved heading triggers Reading mode sync -> emits moved heading at its original slot, body stays "Sibling\nThird"
    const edited = updateCanvasElementTextInDeck(
      moved.deck,
      moved.html,
      {},
      0,
      heading.id,
      "Shared Heading Edited",
    );
    expect(edited?.deck.slides[0]?.title).toBe("Shared Heading Edited");
    expect(edited?.deck.slides[0]?.text).toBe("Sibling\nThird");

    // Non-whitespace text node sibling inside <a> ALSO prevents promoting <a>
    const textSiblingAnchorHtml = `<!doctype html><html><body>
      <div class="deck">
        <section class="slide" data-slide-id="text-sib" style="background:#0b0d12;color:#f6f3ec">
          <div class="copy">
            <a href="#intro">Prefix text <h1>Anchored Title</h1></a>
          </div>
        </section>
      </div></body></html>`;
    const textSibManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "text-sib", title: "Anchored Title", text: "", alt: [] }],
    };
    const parsedTextSib = parseSlideCanvas(
      textSibManifest,
      textSiblingAnchorHtml,
      0,
    );
    const textSibH1 = parsedTextSib?.elements.find((e) => e.tag === "h1");
    if (!textSibH1) throw new Error("Missing text-sib heading");
    const movedTextSib = moveCanvasElementInDeck(
      textSibManifest,
      textSiblingAnchorHtml,
      {},
      0,
      textSibH1.id,
      24,
      14,
    );
    const textSibDoc = new DOMParser().parseFromString(
      movedTextSib?.html ?? "",
      "text/html",
    );
    const textSibRoot = textSibDoc.querySelector(
      'section[data-slide-id="text-sib"]',
    );
    expect(
      textSibDoc.querySelector(`[data-oa-el-id="${textSibH1.id}"]`)
        ?.parentElement,
    ).toBe(textSibRoot);
    expect(
      textSibDoc.querySelector('.copy > a[href="#intro"]')?.textContent,
    ).toContain("Prefix text");
  });

  it("v6 Fix 2: cloned inert [data-oa-flow-spacer] preserves exact tag/classes/structure without overriding stylesheet layout, strips id/data-oa-el-id/name/tabindex/href/autofocus and disables form controls on clone + descendants, and Reading mode/text extraction/element discovery strictly ignore spacer & descendants", () => {
    const richHtml = `<!doctype html><html><head><style>
      .copy > h1.hero { font-size: 96px; line-height: 117px; margin: 72px 0 18px 0; }
    </style></head><body>
      <div class="deck">
        <section class="slide" data-slide-id="styled" style="width:800px;height:450px;background:#0b0d12;color:#f6f3ec">
          <div class="copy">
            <h1 id="hero-id" class="hero display" name="hero-name" tabindex="0" autofocus onclick="alert(1)">Hero <a id="ref-link" href="https://example.com" name="ref-name" tabindex="2" autofocus onclick="evil()" style="visibility:visible;pointer-events:auto">Ref</a></h1>
            <p>Untouched Subtitle</p>
          </div>
          <div class="gfx-wrap">
            <figure data-oa-el-kind="graphic" id="fig-1" tabindex="0">
              <img id="img-1" src="assets/chart.png" alt="Chart" />
              <button id="btn-1" name="go" tabindex="1" autofocus onclick="boom()">Go</button>
              <input id="inp-1" name="q" tabindex="2" autofocus />
            </figure>
          </div>
        </section>
      </div></body></html>`;
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: ["assets/chart.png"],
      slides: [
        {
          id: "styled",
          title: "Hero Ref",
          text: "Untouched Subtitle",
          alt: ["Chart"],
        },
      ],
    };

    const initial = parseSlideCanvas(manifest, richHtml, 0);
    const hero = initial?.elements.find((e) => e.tag === "h1");
    const figure = initial?.elements.find((e) => e.tag === "figure");
    if (!hero || !figure) throw new Error("Missing hero or figure");

    const movedHero = moveCanvasElementInDeck(
      manifest,
      richHtml,
      {},
      0,
      hero.id,
      30,
      12,
    );
    expect(movedHero).not.toBeNull();
    if (!movedHero) throw new Error("Move hero failed");

    const movedBoth = moveCanvasElementInDeck(
      movedHero.deck,
      movedHero.html,
      {},
      0,
      figure.id,
      55,
      20,
    );
    expect(movedBoth).not.toBeNull();
    if (!movedBoth) throw new Error("Move figure failed");

    const doc = new DOMParser().parseFromString(movedBoth.html, "text/html");
    const h1Spacer = doc.querySelector<HTMLElement>(
      `.copy > h1.hero.display[data-oa-flow-spacer="${hero.id}"]`,
    );
    expect(h1Spacer).not.toBeNull();
    expect(h1Spacer?.getAttribute("aria-hidden")).toBe("true");
    expect(h1Spacer?.hasAttribute("inert")).toBe(true);
    expect(h1Spacer?.hasAttribute("id")).toBe(false);
    expect(h1Spacer?.hasAttribute("data-oa-el-id")).toBe(false);
    expect(h1Spacer?.hasAttribute("name")).toBe(false);
    expect(h1Spacer?.hasAttribute("tabindex")).toBe(false);
    expect(h1Spacer?.hasAttribute("autofocus")).toBe(false);
    expect(h1Spacer?.hasAttribute("onclick")).toBe(false);
    expect(h1Spacer?.style.opacity).toBe("0");
    expect(h1Spacer?.style.getPropertyPriority("opacity")).toBe("important");
    expect(h1Spacer?.style.visibility).toBe("hidden");
    expect(h1Spacer?.style.getPropertyPriority("visibility")).toBe("important");
    expect(h1Spacer?.style.pointerEvents).toBe("none");
    expect(h1Spacer?.style.getPropertyPriority("pointer-events")).toBe(
      "important",
    );
    expect(h1Spacer?.getAttribute("style")).toMatch(
      /user-select\s*:\s*none\s*!important/i,
    );
    // Stylesheet layout properties are NEVER overridden inline!
    expect(h1Spacer?.style.margin).toBe("");
    expect(h1Spacer?.style.padding).toBe("");
    expect(h1Spacer?.style.fontSize).toBe("");
    expect(h1Spacer?.style.height).toBe("");
    expect(h1Spacer?.style.width).toBe("");

    const clonedLink = h1Spacer?.querySelector<HTMLElement>("a");
    expect(clonedLink).not.toBeNull();
    expect(clonedLink?.hasAttribute("id")).toBe(false);
    expect(clonedLink?.hasAttribute("href")).toBe(false);
    expect(clonedLink?.hasAttribute("name")).toBe(false);
    expect(clonedLink?.hasAttribute("tabindex")).toBe(false);
    expect(clonedLink?.hasAttribute("autofocus")).toBe(false);
    expect(clonedLink?.hasAttribute("onclick")).toBe(false);
    expect(clonedLink?.style.visibility).toBe("hidden");
    expect(clonedLink?.style.getPropertyPriority("visibility")).toBe(
      "important",
    );
    expect(clonedLink?.style.pointerEvents).toBe("");

    // Cloned form controls inside figure spacer are disabled and stripped of interactive attrs
    const figSpacer = doc.querySelector<HTMLElement>(
      `.gfx-wrap > figure[data-oa-flow-spacer="${figure.id}"]`,
    );
    expect(figSpacer).not.toBeNull();
    expect(figSpacer?.hasAttribute("inert")).toBe(true);
    expect(figSpacer?.hasAttribute("data-oa-el-kind")).toBe(false);
    const clonedBtn = figSpacer?.querySelector("button");
    const clonedInp = figSpacer?.querySelector("input");
    expect(clonedBtn?.hasAttribute("disabled")).toBe(true);
    expect(clonedBtn?.hasAttribute("id")).toBe(false);
    expect(clonedBtn?.hasAttribute("name")).toBe(false);
    expect(clonedBtn?.hasAttribute("tabindex")).toBe(false);
    expect(clonedBtn?.hasAttribute("autofocus")).toBe(false);
    expect(clonedBtn?.hasAttribute("onclick")).toBe(false);
    expect(clonedInp?.hasAttribute("disabled")).toBe(true);
    expect(clonedInp?.hasAttribute("id")).toBe(false);
    expect(clonedInp?.hasAttribute("name")).toBe(false);
    expect(clonedInp?.hasAttribute("tabindex")).toBe(false);
    expect(clonedInp?.hasAttribute("autofocus")).toBe(false);

    // extractPlainTextWithLineBreaks strictly ignores spacer and descendants (both modes)
    if (!h1Spacer || !clonedLink) throw new Error("Missing spacer nodes");
    expect(extractPlainTextWithLineBreaks(h1Spacer)).toBe("");
    expect(extractPlainTextWithLineBreaks(clonedLink)).toBe("");
    expect(
      extractPlainTextWithLineBreaks(h1Spacer, { fromContentEditable: true }),
    ).toBe("");
    expect(
      extractPlainTextWithLineBreaks(clonedLink, { fromContentEditable: true }),
    ).toBe("");
    const copyEl = doc.querySelector(".copy");
    if (!copyEl) throw new Error("Missing .copy");
    expect(extractPlainTextWithLineBreaks(copyEl).trim()).toBe(
      "Untouched Subtitle",
    );
    expect(
      extractPlainTextWithLineBreaks(copyEl, {
        fromContentEditable: true,
      }).trim(),
    ).toBe("Untouched Subtitle");

    // Reparse & Reading mode sync emit ONLY the real edited heading at its original slot (never duplicated!)
    const edited = updateCanvasElementTextInDeck(
      movedBoth.deck,
      movedBoth.html,
      {},
      0,
      hero.id,
      "Updated Hero",
    );
    expect(edited?.deck.slides[0]?.title).toBe("Updated Hero");
    expect(edited?.deck.slides[0]?.text).toBe("Untouched Subtitle");
    const reparsed = parseSlideCanvas(
      edited?.deck ?? movedBoth.deck,
      edited?.html ?? movedBoth.html,
      0,
    );
    expect(reparsed?.elements).toHaveLength(3);
    expect(
      reparsed?.elements.filter((e) => e.kind === "text").map((e) => e.text),
    ).toEqual(["Updated Hero", "Untouched Subtitle"]);
  });

  it("v7 Fix 1: sole-child wrapper chain up to enclosing <a> preserves <a href='#card'><div><h1>Title</h1></div></a> on move while sibling elements or text anywhere along the chain lift ONLY <h1>", () => {
    const soleChainHtml = `<!doctype html><html><body>
      <div class="deck">
        <section class="slide" data-slide-id="sole-chain" style="background:#0b0d12;color:#f6f3ec">
          <div class="copy">
            <a href="#card"><div><h1>Linked Card Title</h1></div></a>
            <p>After Card</p>
          </div>
        </section>
      </div></body></html>`;
    const soleManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "sole-chain",
          title: "Linked Card Title",
          text: "After Card",
          alt: [],
        },
      ],
    };

    const parsed = parseSlideCanvas(soleManifest, soleChainHtml, 0);
    const h1 = parsed?.elements.find((e) => e.tag === "h1");
    if (!h1) throw new Error("Missing linked heading");

    const moved = moveCanvasElementInDeck(
      soleManifest,
      soleChainHtml,
      {},
      0,
      h1.id,
      18,
      24,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move sole-chain heading failed");

    const doc = new DOMParser().parseFromString(moved.html, "text/html");
    const slideRoot = doc.querySelector('section[data-slide-id="sole-chain"]');
    const movedAnchor = doc.querySelector<HTMLAnchorElement>(
      'section[data-slide-id="sole-chain"] > a[href="#card"]',
    );
    const movedDiv = movedAnchor?.querySelector<HTMLElement>(":scope > div");
    const movedH1 = movedDiv?.querySelector<HTMLElement>(
      `:scope > h1[data-oa-el-id="${h1.id}"]`,
    );
    const spacer = doc.querySelector<HTMLElement>(
      `.copy > a[data-oa-flow-spacer="${h1.id}"]`,
    );

    // Enclosing <a> was lifted to slide root with <div><h1> intact inside!
    expect(movedAnchor?.parentElement).toBe(slideRoot);
    expect(movedAnchor?.style.position).toBe("absolute");
    expect(movedAnchor?.style.left).toBe("18%");
    expect(movedAnchor?.style.top).toBe("24%");
    expect(movedAnchor?.style.display).toBe("block");
    expect(movedDiv?.style.display).toBe("block");
    expect(movedDiv?.style.width).toBe("100%");
    expect(movedDiv?.style.height).toBe("100%");
    expect(movedH1).not.toBeNull();

    // Cloned inert spacer in .copy stripped href and preserves layout slot before <p>After Card</p>
    expect(spacer).not.toBeNull();
    expect(spacer?.hasAttribute("href")).toBe(false);
    expect(spacer?.nextElementSibling?.textContent).toBe("After Card");

    // Reparse picks up moved coordinates from enclosing <a> cleanly
    const reparsed = parseSlideCanvas(moved.deck, moved.html, 0);
    const reparsedH1 = reparsed?.elements.find((e) => e.id === h1.id);
    expect(reparsedH1?.x).toBe(18);
    expect(reparsedH1?.y).toBe(24);

    // Sibling element on <a> outside <div> OR inside <div> OR non-whitespace text in chain MUST NOT promote <a>!
    const blockedCases = [
      {
        name: "sibling on <a> outside <div>",
        inner: `<a href="#card"><div><h1>Title</h1></div><p class="sibling">Sibling</p></a>`,
      },
      {
        name: "sibling inside <div>",
        inner: `<a href="#card"><div><h1>Title</h1><p class="sibling">Sibling</p></div></a>`,
      },
      {
        name: "text sibling on <a>",
        inner: `<a href="#card">Lead <div><h1>Title</h1></div></a>`,
      },
      {
        name: "text sibling inside <div>",
        inner: `<a href="#card"><div>Lead <h1>Title</h1></div></a>`,
      },
    ];
    for (const tc of blockedCases) {
      const caseHtml = `<!doctype html><html><body>
        <div class="deck">
          <section class="slide" data-slide-id="blocked" style="background:#0b0d12;color:#f6f3ec">
            <div class="copy">${tc.inner}</div>
          </section>
        </div></body></html>`;
      const caseManifest: SlidesManifest = {
        schemaVersion: 1,
        assets: [],
        slides: [{ id: "blocked", title: "Title", text: "", alt: [] }],
      };
      const caseH1 = parseSlideCanvas(caseManifest, caseHtml, 0)?.elements.find(
        (e) => e.tag === "h1",
      );
      if (!caseH1) throw new Error(`Missing h1 for ${tc.name}`);
      const caseMoved = moveCanvasElementInDeck(
        caseManifest,
        caseHtml,
        {},
        0,
        caseH1.id,
        28,
        15,
      );
      const caseDoc = new DOMParser().parseFromString(
        caseMoved?.html ?? "",
        "text/html",
      );
      const caseRoot = caseDoc.querySelector(
        'section[data-slide-id="blocked"]',
      );
      const liftedH1 = caseDoc.querySelector(`[data-oa-el-id="${caseH1.id}"]`);
      expect(liftedH1?.parentElement, tc.name).toBe(caseRoot);
      expect(
        caseDoc.querySelector('.copy > a[href="#card"]'),
        tc.name,
      ).not.toBeNull();
    }
  });

  it("v7 Fix 2: spacer ghosting guard stamps opacity: 0 !important, visibility: hidden !important, pointer-events: none !important, user-select: none !important on root AND visibility: hidden !important on every descendant (beating span { visibility: visible })", () => {
    const ghostHtml = `<!doctype html><html><head><style>
      span { visibility: visible; }
    </style></head><body>
      <div class="deck">
        <section class="slide" data-slide-id="ghost" style="background:#0b0d12;color:#f6f3ec">
          <div class="copy">
            <h1>Moved <span class="badge">Inner <em>Highlight</em></span></h1>
            <p>Subtitle</p>
          </div>
        </section>
      </div></body></html>`;
    const ghostManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "ghost",
          title: "Moved Inner Highlight",
          text: "Subtitle",
          alt: [],
        },
      ],
    };

    const h1 = parseSlideCanvas(ghostManifest, ghostHtml, 0)?.elements.find(
      (e) => e.tag === "h1",
    );
    if (!h1) throw new Error("Missing ghost heading");

    const moved = moveCanvasElementInDeck(
      ghostManifest,
      ghostHtml,
      {},
      0,
      h1.id,
      30,
      20,
    );
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("Move ghost heading failed");

    const doc = new DOMParser().parseFromString(moved.html, "text/html");
    const spacer = doc.querySelector<HTMLElement>(
      `.copy > h1[data-oa-flow-spacer="${h1.id}"]`,
    );
    expect(spacer).not.toBeNull();
    expect(spacer?.style.opacity).toBe("0");
    expect(spacer?.style.getPropertyPriority("opacity")).toBe("important");
    expect(spacer?.style.visibility).toBe("hidden");
    expect(spacer?.style.getPropertyPriority("visibility")).toBe("important");
    expect(spacer?.style.pointerEvents).toBe("none");
    expect(spacer?.style.getPropertyPriority("pointer-events")).toBe(
      "important",
    );
    expect(spacer?.getAttribute("style")).toMatch(
      /user-select\s*:\s*none\s*!important/i,
    );

    const spanDesc = spacer?.querySelector<HTMLElement>("span.badge");
    const emDesc = spacer?.querySelector<HTMLElement>("em");
    expect(spanDesc?.style.visibility).toBe("hidden");
    expect(spanDesc?.style.getPropertyPriority("visibility")).toBe("important");
    expect(emDesc?.style.visibility).toBe("hidden");
    expect(emDesc?.style.getPropertyPriority("visibility")).toBe("important");
  });
});

describe("Stylesheet-driven rich HTML/CSS slide decks (#5250)", () => {
  const PITCH_STYLE_DECK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Pitch Deck Repro</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Geist:wght@400;600&display=swap');
  :root { --matte: #eef0f3; --t1: #15181c; --accent: #2350d0; --line: #e0e3e8; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) { --matte: #14171b; --t1: #e9ebee; --accent: #7f9cff; }
  }
  html, body { margin: 0; height: 100%; overflow: hidden; }
  .os-stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: #0b0d0f; }
  .os-frame { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: var(--matte); color: var(--t1); }
  .os-page { position: absolute; inset: 0; }
  .os-page[hidden] { display: none !important; }
  .slide { width: 1920px; height: 1080px; display: flex; flex-direction: column; padding: 56px 80px; }
  .s-cobalt { color: #ffffff; background: linear-gradient(225deg, rgba(140,170,255,0.5) 0%, rgba(140,170,255,0) 46%), radial-gradient(80% 70% at 0% 100%, #15308f 0%, rgba(21,48,143,0) 62%), #2350d0; }
  .deck-top { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(255,255,255,0.16); padding-bottom: 24px; }
  .oa-mark { width: 32px; height: 32px; flex: none; }
  .hero-grid { display: grid; grid-template-columns: 1.05fr 0.95fr; gap: 64px; align-items: center; flex: 1; }
  .tile { background: var(--matte); border: 1px solid var(--line); border-radius: 24px; padding: 36px; box-shadow: 0 18px 42px -14px rgba(21,24,28,0.22); }
  .tier-list li::before { content: "✓"; position: absolute; left: 0; }
</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0">
    <section data-slide-id="title" class="slide s-cobalt">
      <header class="deck-top">
        <div class="brand-lockup"><svg class="oa-mark" viewBox="0 0 32 32" aria-label="Logo"><path d="M4 4h24v24H4z" fill="currentColor"/></svg><span>Open Artifacts</span></div>
        <span>01 / 03</span>
      </header>
      <div class="hero-grid">
        <div><h1>The context layer.</h1><p>Keep every artifact in one workspace.</p></div>
        <div class="tile"><p>Live mock window</p><ul class="tier-list"><li>Governance</li></ul></div>
      </div>
    </section>
  </div>
  <div class="os-page" data-idx="1" hidden>
    <section data-slide-id="bento" class="slide">
      <div class="hero-grid">
        <article class="tile"><h2>Problem</h2><p>Context trapped in chat.</p></article>
        <article class="tile"><h2>Solution</h2><p>Durable artifacts.</p></article>
      </div>
    </section>
  </div>
  <div class="os-page" data-idx="2" hidden>
    <section data-slide-id="closing" class="slide s-cobalt">
      <h1>Thank you</h1>
    </section>
  </div>
</div></div>
<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">3</span></div>
</body>
</html>`;

  const PITCH_MANIFEST: SlidesManifest = {
    schemaVersion: 1,
    assets: [],
    slides: [
      {
        id: "title",
        title: "The context layer.",
        text: "Keep every artifact in one workspace.",
        alt: [],
      },
      {
        id: "bento",
        title: "Problem",
        text: "Context trapped in chat. Durable artifacts.",
        alt: [],
      },
      { id: "closing", title: "Thank you", text: "", alt: [] },
    ],
  };

  it("returns null from parseSlideCanvas on every slide of a rich CSS/grid/gradient/SVG .os-page deck", () => {
    expect(
      parseSlideCanvas(PITCH_MANIFEST, PITCH_STYLE_DECK_HTML, 0),
    ).toBeNull();
    expect(
      parseSlideCanvas(PITCH_MANIFEST, PITCH_STYLE_DECK_HTML, 1),
    ).toBeNull();
    expect(
      parseSlideCanvas(PITCH_MANIFEST, PITCH_STYLE_DECK_HTML, 2),
    ).toBeNull();
    expect(
      addCanvasTextElementInDeck(PITCH_MANIFEST, PITCH_STYLE_DECK_HTML, {}, 0),
    ).toBeNull();
    expect(
      addCanvasShapeElementInDeck(PITCH_MANIFEST, PITCH_STYLE_DECK_HTML, {}, 0),
    ).toBeNull();
  });

  it("keeps the real slide iframe visible and hides visual-only box controls in the editor for rich CSS decks", async () => {
    setupSlidesCanvasMock({
      manualEdit: true,
      access: "owner",
      initialHtml: PITCH_STYLE_DECK_HTML,
      initialManifest: PITCH_MANIFEST,
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Slide mode: Editing" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() =>
      expect(
        document.querySelector("[data-slides-floating-bar]"),
      ).not.toBeNull(),
    );

    // Wait for deck.html fetch to settle in slidesEditor
    await waitFor(() =>
      expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull(),
    );

    // Real iframe stays visible (NOT hidden behind lossy SlidesVisualCanvas)
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();
    const iframe =
      document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.hidden).toBe(false);

    // Visual-only box buttons are hidden; Notes, Source, Ask Agent remain usable
    expect(document.querySelector("[data-slides-add-text]")).toBeNull();
    expect(document.querySelector("[data-slides-add-shape]")).toBeNull();
    expect(document.querySelector("[data-slides-notes-toggle]")).not.toBeNull();
    expect(
      document.querySelector("[data-slides-source-toggle]"),
    ).not.toBeNull();
    expect(document.querySelector("[data-slides-ask-trigger]")).not.toBeNull();

    // Filmstrip navigation still renders all slides
    expect(document.querySelector("[data-slides-filmstrip]")).not.toBeNull();
  });

  it("returns null for mixed decks, inline grid/gradient/table/media/iframe, external stylesheets, non-font @import, and CSS-var starter decks", () => {
    const mixedHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Plain Cover</h1></main></div>
        <div class="os-page" data-idx="1" hidden><main data-slide-id="rich"><table><tr><td>Cell</td></tr></table></main></div>
      </div></body></html>`;
    const twoManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        { id: "cover", title: "Plain Cover", text: "", alt: [] },
        { id: "rich", title: "Table", text: "Cell", alt: [] },
      ],
    };
    expect(parseSlideCanvas(twoManifest, mixedHtml, 0)).toBeNull();
    expect(parseSlideCanvas(twoManifest, mixedHtml, 1)).toBeNull();

    const oneManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Cover", text: "", alt: [] }],
    };

    const inlineGridHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><div style="display:grid;grid-template-columns:1fr 1fr"><h1>A</h1><p>B</p></div></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, inlineGridHtml, 0)).toBeNull();

    const inlineGradientHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:linear-gradient(135deg,#2350d0,#15308f);color:#fff"><h1>Gradient</h1></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, inlineGradientHtml, 0)).toBeNull();

    const embeddedIframeHtml = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Demo</h1><iframe src="https://example.com/embed"></iframe></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, embeddedIframeHtml, 0)).toBeNull();

    const externalCssHtml = `<!doctype html><html><head><link rel="stylesheet" href="https://cdn.example.com/deck.css" /></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>External</h1></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, externalCssHtml, 0)).toBeNull();

    const nonFontImportHtml = `<!doctype html><html><head><style>@import url('https://cdn.example.com/theme.css');</style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Imported</h1></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, nonFontImportHtml, 0)).toBeNull();

    const starterLikeHtml = `<!doctype html><html><head><style>
      :root { --bg: #fff; --fg: #15181c; --muted: #5f6670; }
      main { height: 100%; display: grid; place-items: center; text-align: center; }
      p { color: var(--muted); }
    </style></head><body>
      <main><section data-slide-id="cover"><h1>Untitled slides</h1><p>Add slides or ask an agent.</p></section></main>
    </body></html>`;
    expect(parseSlideCanvas(oneManifest, starterLikeHtml, 0)).toBeNull();
  });

  it("still parses explicit visual-canvas box-geometry slides with positioned elements and shell CSS", () => {
    const nativeBoxHtml = `<!doctype html><html><head><style>
      html, body { margin: 0; height: 100%; }
      .os-page { position: absolute; inset: 0; }
      .os-page[hidden] { display: none; }
    </style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="box" style="background:#0b0d12;color:#f6f3ec;position:relative;width:100%;height:100%">
          <h1 data-oa-el-id="box-title" data-oa-el-kind="text" data-oa-el-label="Title" style="position:absolute;left:8%;top:14%;width:72%;height:20%;color:#f6f3ec">Manual Title</h1>
          <div data-oa-el-id="box-card" data-oa-el-kind="shape" data-oa-el-label="Card" style="position:absolute;left:10%;top:48%;width:32%;height:24%;display:flex;align-items:center;justify-content:center;background:#2350d0;color:#ffffff">Positioned Card</div>
        </main></div>
      </div></body></html>`;
    const boxManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        { id: "box", title: "Manual Title", text: "Positioned Card", alt: [] },
      ],
    };
    const parsed = parseSlideCanvas(boxManifest, nativeBoxHtml, 0);
    expect(parsed).not.toBeNull();
    expect(parsed?.elements).toHaveLength(2);
    expect(parsed?.elements[0]?.id).toBe("box-title");
    expect(parsed?.elements[1]?.id).toBe("box-card");
  });

  it("whitelists #5249 (PR #5251) STARTER_SLIDES_HTML (.os-stage + .os-starter-slide) so + New -> Slides stays editable on visual canvas", () => {
    const starterHtml5249 = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Untitled slides</title>
<style>
  :root {
    color-scheme: light dark;
    --stage-bg: #f3f4f6;
    --bg: #ffffff;
    --fg: #15181c;
    --muted: #5f6670;
    --accent: #ea580c;
    --counter-bg: rgba(21, 24, 28, 0.08);
    --counter-fg: #5f6670;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --stage-bg: #0f1115;
      --bg: #17191d;
      --fg: #e9ebee;
      --muted: #9097a1;
      --accent: #fb923c;
      --counter-bg: rgba(255, 255, 255, 0.12);
      --counter-fg: #b8bfc9;
    }
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --stage-bg: #0f1115;
    --bg: #17191d;
    --fg: #e9ebee;
    --muted: #9097a1;
    --accent: #fb923c;
    --counter-bg: rgba(255, 255, 255, 0.12);
    --counter-fg: #b8bfc9;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--stage-bg); color: var(--fg); overflow: hidden; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  .os-stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
  .os-frame { width: 1920px; height: 1080px; flex-shrink: 0; background: var(--bg); color: var(--fg); transform-origin: center center; overflow: hidden; position: relative; }
  .os-page { position: absolute; inset: 0; }
  .os-page[hidden] { display: none !important; }
  .os-counter { position: fixed; bottom: 12px; left: 50%; transform: translateX(-50%); color: var(--counter-fg); background: var(--counter-bg); padding: 2px 10px; border-radius: 999px; font-size: 12px; z-index: 10; font-variant-numeric: tabular-nums; }
  .os-starter-slide { width: 1920px; height: 1080px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 24px; padding: 96px 120px; text-align: center; background: var(--bg); color: var(--fg); }
  .os-starter-slide h1 { margin: 0; font-size: 88px; line-height: 1.08; font-weight: 650; letter-spacing: -0.025em; }
  .os-starter-slide p { margin: 0; font-size: 34px; line-height: 1.4; color: var(--muted); max-width: 42ch; }
</style>
</head>
<body>
  <div class="os-stage">
    <div class="os-frame" id="os-frame" data-osd-canvas>
      <div class="os-page" data-idx="0">
        <main class="os-starter-slide" data-slide-id="title">
          <h1>Untitled slides</h1>
          <p>Add slides or ask an agent to build your deck.</p>
        </main>
      </div>
    </div>
  </div>
  <div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">1</span></div>
</body>
</html>`;
    const starterManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "title",
          title: "Untitled slides",
          text: "Add slides or ask an agent to build your deck.",
          alt: [],
        },
      ],
    };

    const parsed = parseSlideCanvas(starterManifest, starterHtml5249, 0);
    expect(parsed).not.toBeNull();
    expect(parsed?.elements).toHaveLength(2);
    expect(parsed?.elements[0]?.text).toBe("Untitled slides");
    expect(parsed?.elements[1]?.text).toBe(
      "Add slides or ask an agent to build your deck.",
    );
  });

  it("rejects .os-page-scoped custom CSS, rich .os-page surface rules, @media layout rules, and inline-styled .os-page slides", () => {
    const oneManifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "cover", title: "Cover", text: "", alt: [] }],
    };

    const osPageDescendantGrid = `<!doctype html><html><head><style>
      .os-page .col { display: grid; grid-template-columns: 1fr 1fr; }
    </style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><div class="col"><h1>A</h1><p>B</p></div></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, osPageDescendantGrid, 0)).toBeNull();

    const osPageGradient = `<!doctype html><html><head><style>
      .os-page { background: linear-gradient(135deg, #2350d0, #15308f); }
    </style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Gradient Page</h1></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, osPageGradient, 0)).toBeNull();

    const osPageMediaQueryLayout = `<!doctype html><html><head><style>
      @media (min-width: 1px) {
        .os-page { backdrop-filter: blur(8px); }
      }
    </style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Media Rule</h1></main></div>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, osPageMediaQueryLayout, 0)).toBeNull();

    const inlineStyledPage = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <section class="os-page" data-idx="0" data-slide-id="cover" style="display:grid; grid-template-columns:1fr 1fr; background:linear-gradient(135deg,#2350d0,#15308f)">
          <h1>Inline A</h1><p>Inline B</p>
        </section>
      </div></body></html>`;
    expect(parseSlideCanvas(oneManifest, inlineStyledPage, 0)).toBeNull();

    const inlineStyledPageWrappingMain = `<!doctype html><html><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0" style="display:grid; background:linear-gradient(135deg,#2350d0,#15308f)">
          <main data-slide-id="cover"><h1>Wrapped</h1></main>
        </div>
      </div></body></html>`;
    expect(
      parseSlideCanvas(oneManifest, inlineStyledPageWrappingMain, 0),
    ).toBeNull();

    const customizedStarterGradient = `<!doctype html><html><head><style>
      .os-starter-slide { background: linear-gradient(135deg, #2350d0, #15308f); }
    </style></head><body>
      <div class="os-frame" id="os-frame" data-osd-canvas>
        <div class="os-page" data-idx="0"><main class="os-starter-slide" data-slide-id="cover"><h1>Styled Starter</h1></main></div>
      </div></body></html>`;
    expect(
      parseSlideCanvas(oneManifest, customizedStarterGradient, 0),
    ).toBeNull();
  });
});
