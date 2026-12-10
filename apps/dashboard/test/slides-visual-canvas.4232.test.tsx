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
  isAllowedCanvasColor,
  moveCanvasElementInDeck,
  parseSlideCanvas,
  resizeCanvasElementInDeck,
  SLIDE_CANVAS_COLORS,
  sanitizeImageSrc,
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
      anchor: { kind: string; slideId?: string };
    }> = [];
    const mock = setupSlidesCanvasMock({
      manualEdit: true,
      access: "owner",
      onComment: (body) =>
        postedComments.push(
          body as { body: string; anchor: { kind: string; slideId?: string } },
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

    // Select Title box -> open Ask Agent (Cmd+J) -> chip shows "Element: Title box" with stable slideId="cover"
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
