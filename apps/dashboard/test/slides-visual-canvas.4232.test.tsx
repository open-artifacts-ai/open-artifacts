import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { installHarness, mount, server } from "./harness";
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
  slidesEnabled?: boolean;
  manualEdit?: boolean;
  access?: "owner" | "editor" | "commenter" | "viewer";
  initialHtml?: string;
  initialManifest?: SlidesManifest;
  onSave?: (
    body: SlidesEditInput,
  ) => Response | Promise<Response | undefined> | undefined;
  onComment?: (body: unknown) => void;
}) {
  const slidesEnabled = opts.slidesEnabled ?? true;
  const manualEdit = opts.manualEdit ?? true;
  const access = opts.access ?? "owner";
  const canEdit = access === "owner" || access === "editor";
  const canComment =
    access === "owner" || access === "editor" || access === "commenter";

  let currentVersion = 1;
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
          "slides.enabled": slidesEnabled,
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
    expect(container.querySelector("[data-slides-snap-v='on']")).not.toBeNull();
    expect(container.querySelector("[data-slides-snap-h='on']")).not.toBeNull();

    fireEvent.pointerUp(window);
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
      { name: "Read slide text" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();
    expect(document.querySelector("[data-slides-add-text]")).toBeNull();
  });

  it("role-gates commenter: zero visual canvas overlay and zero insert/style tools", async () => {
    setupSlidesCanvasMock({ manualEdit: true, access: "commenter" });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Slide mode: Suggesting" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();
    expect(document.querySelector("[data-slides-add-text]")).toBeNull();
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

    // Enter Reading mode -> visual canvas and tools disappear
    fireEvent.click(screen.getByRole("button", { name: "Read slide text" }));
    await waitFor(() =>
      expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull(),
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();

    // Back to slides -> visual canvas restores
    fireEvent.click(screen.getByRole("button", { name: "Back to slides" }));
    await waitFor(() =>
      expect(
        document.querySelector("[data-slides-visual-canvas]"),
      ).not.toBeNull(),
    );

    // Switch mode pill to Viewing -> visual canvas and tools disappear completely
    const modePill = screen.getByRole("button", {
      name: "Slide mode: Editing",
    });
    fireEvent.pointerDown(modePill, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Viewing/i }));
    await waitFor(() =>
      expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull(),
    );
    expect(document.querySelector("[data-slides-canvas-tools]")).toBeNull();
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
    expect(firstId).toMatch(/^cover-shp-[0-9a-f]{8}$/);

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
    expect(secondId).toMatch(/^cover-shp-[0-9a-f]{8}$/);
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
    // Empty wrapper columns pruned cleanly and document order preserved!
    expect(savedDoc.querySelector(".col-left")).toBeNull();
    expect(savedDoc.querySelector(".col-right")).toBeNull();

    const reparsed = parseSlideCanvas(moved.deck, moved.html, 0);
    expect(reparsed?.elements.map((e) => e.text)).toEqual([
      "Nested Headline",
      "Nested Copy",
      "Right Column",
    ]);
    expect(reparsed?.elements[0]?.x).toBe(40);
    expect(reparsed?.elements[0]?.y).toBe(25);
  });
});
