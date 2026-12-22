import {
  anchorInputSchema,
  COMMENT_STATUS_CHANGED_HEADER,
  type CommentThread,
  DEFAULT_RUNTIME_FLAGS,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlideEdit,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSlideCanvas } from "../src/viewer/slides/slideCanvasHtml";
import {
  applySlideEditToDeck,
  buildSlideEdit,
  previewDeckWithSuggestions,
  slideSuggestionsFromThreads,
  toSlideRailSuggestion,
} from "../src/viewer/slides/slideSuggestions";
import { events, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const DECK_ID = (() => {
  const first = fixtures.artifacts[0];
  if (!first) throw new Error("Missing artifact fixture");
  return first.id;
})();
const ME = fixtures.me.user;

const DECK_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Color Deck</title></head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
  <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec">
    <h1>Architecture of Color</h1>
    <p style="color:#b7bdc6">Perceptually uniform color systems.</p>
  </main></div>
  <div class="os-page" data-idx="1" hidden><main data-slide-id="trap" style="background:#0f2636;color:#f4efe6">
    <h1>HSL Trap</h1>
    <div style="background:#2350d0;color:#ffffff">Blue Swatch</div>
  </main></div>
</div></div>
</body>
</html>`;

const MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: [],
  slides: [
    {
      id: "cover",
      title: "Architecture of Color",
      text: "Perceptually uniform color systems.",
      alt: [],
    },
    { id: "trap", title: "HSL Trap", text: "Blue Swatch", alt: [] },
  ],
};

const parseWith = (d: SlidesManifest, h: string, i: number) =>
  parseSlideCanvas(d, h, i);

function titleOf(deck: SlidesManifest, html: string) {
  const el = parseSlideCanvas(deck, html, 0)?.elements[0];
  if (!el) throw new Error("Missing title element");
  return el;
}

function suggestionThread(
  id: string,
  edit: SlideEdit,
  opts: {
    elementId: string;
    slideId?: string;
    authorId?: string;
    authorName?: string;
    status?: "open" | "resolved";
  },
): CommentThread {
  const authorId = opts.authorId ?? "u-design";
  return {
    id,
    anchor: {
      kind: "note",
      suggestionId: `ss-${id}`,
      slideId: opts.slideId ?? "cover",
      elementId: opts.elementId,
      slideEdit: edit,
    },
    version: 1,
    status: opts.status ?? "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    comments: [
      {
        id: `${id}-c1`,
        body: "Suggested edit on Slide 1",
        author: {
          kind: "user",
          id: authorId,
          name: opts.authorName ?? "Design",
          me: authorId === ME.id,
        },
        createdAt: "2026-12-10T01:00:00.000Z",
        editedAt: null,
        typed: true,
        can: { edit: false, delete: false },
      },
    ],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("slideEdit anchor schema (#4232 Slice 3)", () => {
  it("accepts a tracked slide edit on a note anchor and refuses malformed ones", () => {
    const ok = anchorInputSchema.safeParse({
      kind: "note",
      suggestionId: "ss-1",
      slideId: "cover",
      elementId: "cover-el-1",
      slideEdit: { op: "text", label: "Title box", before: "A", after: "B" },
    });
    expect(ok.success).toBe(true);
    for (const slideEdit of [
      { op: "color", label: "x", before: null, after: "red" },
      { op: "box", label: "x", before: { x: 0, y: 0, w: 1, h: 1 } },
      { op: "text", label: "x", before: "a", after: "b", html: "<b>" },
      { op: "move", label: "x" },
    ]) {
      expect(
        anchorInputSchema.safeParse({
          kind: "note",
          suggestionId: "ss-1",
          slideId: "cover",
          elementId: "cover-el-1",
          slideEdit,
        }).success,
      ).toBe(false);
    }
  });
});

describe("slideSuggestions pure helpers (#4232 Slice 3)", () => {
  it("builds edits against the real element and returns null when nothing changes", () => {
    const el = titleOf(MANIFEST, DECK_HTML);
    expect(buildSlideEdit(el, { op: "text", text: el.text })).toBeNull();
    expect(
      buildSlideEdit(el, {
        op: "box",
        box: { x: el.x, y: el.y, w: el.w, h: el.h },
      }),
    ).toBeNull();
    expect(
      buildSlideEdit(el, { op: "text", text: "The Invisible Architecture" }),
    ).toEqual({
      op: "text",
      label: el.label,
      before: "Architecture of Color",
      after: "The Invisible Architecture",
    });
    expect(buildSlideEdit(el, { op: "color", color: "#FF6B4A" })).toMatchObject(
      {
        op: "color",
        after: "#ff6b4a",
      },
    );
    expect(buildSlideEdit(el, { op: "color", color: "url(x)" })).toBeNull();
    expect(buildSlideEdit(el, { op: "delete" })).toMatchObject({
      op: "delete",
      before: "Architecture of Color",
    });
  });

  it("applies text, box, color and delete edits; a stale text edit refuses to apply", () => {
    const el = titleOf(MANIFEST, DECK_HTML);
    const parse = (i: number) => parseWith(MANIFEST, DECK_HTML, i);
    const text = applySlideEditToDeck(
      MANIFEST,
      DECK_HTML,
      {},
      {
        slideId: "cover",
        elementId: el.id,
        edit: { op: "text", label: el.label, before: el.text, after: "New" },
      },
      parse,
    );
    expect(text.ok).toBe(true);
    if (!text.ok) throw new Error("text failed");
    expect(text.result.html).toContain("New");
    expect(text.result.deck.slides[0]?.title).toBe("New");

    const stale = applySlideEditToDeck(
      MANIFEST,
      DECK_HTML,
      {},
      {
        slideId: "cover",
        elementId: el.id,
        edit: { op: "text", label: el.label, before: "Old", after: "New" },
      },
      parse,
    );
    expect(stale).toEqual({ ok: false, reason: "changed" });

    const box = applySlideEditToDeck(
      MANIFEST,
      DECK_HTML,
      {},
      {
        slideId: "cover",
        elementId: el.id,
        edit: {
          op: "box",
          label: el.label,
          before: { x: el.x, y: el.y, w: el.w, h: el.h },
          after: { x: 20, y: 30, w: 40, h: 20 },
        },
      },
      parse,
    );
    if (!box.ok) throw new Error("box failed");
    const moved = parseSlideCanvas(box.result.deck, box.result.html, 0);
    expect(moved?.elements.find((e) => e.id === el.id)).toMatchObject({
      x: 20,
      y: 30,
      w: 40,
      h: 20,
    });

    const del = applySlideEditToDeck(
      MANIFEST,
      DECK_HTML,
      {},
      {
        slideId: "cover",
        elementId: el.id,
        edit: { op: "delete", label: el.label, before: el.text },
      },
      parse,
    );
    if (!del.ok) throw new Error("delete failed");
    expect(del.result.html).not.toContain("Architecture of Color");

    const missing = applySlideEditToDeck(
      MANIFEST,
      DECK_HTML,
      {},
      {
        slideId: "nope",
        elementId: el.id,
        edit: { op: "delete", label: el.label, before: "" },
      },
      parse,
    );
    expect(missing).toEqual({ ok: false, reason: "missing" });
  });

  it("derives open suggestions from threads, previews them in order, and maps rail cards in the DoR copy", () => {
    const el = titleOf(MANIFEST, DECK_HTML);
    const threads = [
      suggestionThread(
        "t1",
        {
          op: "text",
          label: "Title box",
          before: "Architecture of Color",
          after: "The Invisible Architecture of Color.",
        },
        { elementId: el.id },
      ),
      suggestionThread(
        "t2",
        { op: "delete", label: "Subtitle", before: "x" },
        { elementId: el.id, status: "resolved" },
      ),
      {
        ...suggestionThread(
          "t3",
          { op: "delete", label: "x", before: "" },
          { elementId: el.id },
        ),
        anchor: { kind: "note" as const, slideId: "cover" },
      },
    ];
    const list = slideSuggestionsFromThreads(threads);
    expect(list.map((s) => s.threadId)).toEqual(["t1"]);
    const first = list[0];
    if (!first) throw new Error("missing");

    const preview = previewDeckWithSuggestions(
      MANIFEST,
      DECK_HTML,
      list,
      parseWith,
    );
    expect(preview.html).toContain("The Invisible Architecture of Color.");

    const card = toSlideRailSuggestion(first, 1);
    expect(card.slide.context).toBe("Slide 1 · Title box");
    expect(card.kind).toBe("replace");
    expect(card.deletedText).toBe("Architecture of Color");
    expect(card.insertedText).toBe("The Invisible Architecture of Color.");
    expect(card.slide.rootCommentId).toBe("t1-c1");
  });
});

function desktop() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === "(min-width: 960px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

function setupDeck(opts: {
  manualEdit?: boolean;
  permalinks?: boolean;
  access?: "owner" | "commenter";
  threads?: CommentThread[];
  onComment?: (body: {
    body: string;
    anchor: Record<string, unknown>;
    notifyPageAgent?: boolean;
  }) => void;
  onStatus?: (thread: string, status: string) => void;
}) {
  const access = opts.access ?? "owner";
  const canEdit = access === "owner";
  let version = 1;
  let html = DECK_HTML;
  let manifest = structuredClone(MANIFEST);
  const saves: SlidesEditInput[] = [];
  const threads = [...(opts.threads ?? [])];
  desktop();
  // The shared fixture is at v2. This deck starts at v1, so a late v2
  // WebSocket hello would disable editing and hide the suggestion replies.
  const currentVersion = events.currentVersion;
  events.currentVersion = (id) =>
    id === DECK_ID ? version : currentVersion?.(id);

  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "slides.enabled": true,
          "comments.permalinks": opts.permalinks ?? false,
          [SLIDES_MANUAL_EDIT_FLAG]: opts.manualEdit ?? true,
        },
      }),
    ),
    http.get(`*${R.artifact(DECK_ID)}`, () =>
      HttpResponse.json({
        ...fixtures.artifacts[0],
        id: DECK_ID,
        title: "Color Deck",
        format: "slides",
        currentVersion: version,
        access: canEdit ? "owner" : "viewer",
        ...(canEdit ? {} : { shareRole: "commenter" }),
        comments: true,
        can: {
          edit: canEdit,
          delete: canEdit,
          share: canEdit,
          setVisibility: canEdit,
          transfer: canEdit,
          move: canEdit,
          comment: true,
          dataWrite: canEdit,
        },
      }),
    ),
    http.get(`*${R.versions(DECK_ID)}`, () =>
      HttpResponse.json([
        {
          version,
          entry: "deck.html",
          format: "slides",
          language: null,
          message: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          createdBy: ME,
          agent: null,
          contentHash: null,
          textIndexed: true,
          files: [
            {
              path: "deck.html",
              size: html.length,
              contentType: "text/html; charset=utf-8",
            },
            {
              path: SLIDES_MANIFEST_PATH,
              size: 10,
              contentType: "application/json; charset=utf-8",
            },
          ],
        },
      ]),
    ),
    http.get(`*${R.contentUrl(DECK_ID)}`, () =>
      HttpResponse.json({
        url: `https://content.example/p/${DECK_ID}/v${version}/__view`,
        expiresAt: null,
        version,
      }),
    ),
    http.get(
      `*/api/v1/artifacts/${DECK_ID}/versions/:v/files/slides.json`,
      () => HttpResponse.json(manifest),
    ),
    http.get(
      `*/api/v1/artifacts/${DECK_ID}/versions/:v/files/deck.html`,
      () =>
        new HttpResponse(html, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    ),
    http.get(`*/api/v1/artifacts/${DECK_ID}/versions/:v/presenter-notes`, () =>
      HttpResponse.json({ notes: {} }),
    ),
    http.get(`*${R.artifactAgents(DECK_ID)}`, () => HttpResponse.json([])),
    http.get(`*${R.comments(DECK_ID)}`, () =>
      HttpResponse.json({
        threads,
        open: threads.filter((t) => t.status === "open").length,
        truncated: false,
      }),
    ),
    http.post(`*${R.comments(DECK_ID)}`, async ({ request }) => {
      const body = (await request.json()) as {
        body: string;
        anchor: Record<string, unknown>;
        notifyPageAgent?: boolean;
      };
      opts.onComment?.(body);
      const t: CommentThread = {
        id: `thr-${threads.length + 1}`,
        anchor: body.anchor as CommentThread["anchor"],
        version,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: "2026-12-10T02:00:00.000Z",
        comments: [
          {
            id: `cmt-${threads.length + 1}`,
            body: body.body,
            author: {
              kind: "user",
              id: ME.id,
              name: ME.name ?? "Me",
              me: true,
            },
            createdAt: "2026-12-10T02:00:00.000Z",
            editedAt: null,
            typed: true,
            can: { edit: true, delete: true },
          },
        ],
      };
      threads.push(t);
      return HttpResponse.json(t, { status: 201 });
    }),
    http.patch(`*/api/v1/artifacts/${DECK_ID}/comments/:thread`, async (c) => {
      const { status } = (await c.request.json()) as {
        status: "open" | "resolved";
      };
      const id = String(c.params.thread);
      opts.onStatus?.(id, status);
      const i = threads.findIndex((t) => t.id === id);
      const cur = threads[i];
      if (!cur) return HttpResponse.json({}, { status: 404 });
      const next = { ...cur, status };
      threads[i] = next;
      return HttpResponse.json(next, {
        headers: { [COMMENT_STATUS_CHANGED_HEADER]: "1" },
      });
    }),
    http.post(`*${R.slidesEdit(DECK_ID)}`, async ({ request }) => {
      const body = (await request.json()) as SlidesEditInput;
      saves.push(body);
      version += 1;
      for (const f of body.files ?? []) {
        if (f.path === "deck.html") html = f.content;
        if (f.path === SLIDES_MANIFEST_PATH) {
          manifest = JSON.parse(f.content) as SlidesManifest;
        }
      }
      return HttpResponse.json(
        {
          id: DECK_ID,
          version,
          previousVersion: body.expectedVersion,
          coalesced: false,
          editSessionId: body.editSessionId,
          contentHash: "b".repeat(64),
          updatedFiles: (body.files ?? []).map((f) => f.path),
          fileDigests: {},
          presenterNotes: {},
          url: `http://app.localhost/a/${DECK_ID}`,
        },
        { status: 201 },
      );
    }),
  );
  return { saves, threads, getHtml: () => html };
}

async function openRail() {
  const b = await screen.findByRole(
    "button",
    { name: /^Comments/ },
    { timeout: FIRST_LOAD_MS },
  );
  if (!screen.queryByRole("complementary", { name: "Comments" })) {
    fireEvent.click(b);
  }
  return screen.findByRole(
    "complementary",
    { name: "Comments" },
    { timeout: FIRST_LOAD_MS },
  );
}

const TITLE_ID = titleOf(MANIFEST, DECK_HTML).id;
const TEXT_EDIT: SlideEdit = {
  op: "text",
  label: "Title box",
  before: "Architecture of Color",
  after: "The Invisible Architecture of Color.",
};

describe("Viewer Slice 3: Suggesting mode + Comments rail parity (#4232)", () => {
  it("links a slide suggestion and its replies to their individual comment IDs", async () => {
    const t = suggestionThread("t1", TEXT_EDIT, { elementId: TITLE_ID });
    const [root] = t.comments;
    if (!root) throw Error("Missing slide suggestion");
    t.comments.push({
      ...root,
      id: "r2",
      body: "Keep the second line. Thanks @Pia Ortiz.",
      people: [
        {
          kind: "user",
          id: "pia-id",
          name: "Pia Ortiz",
          handle: "pia",
          me: false,
        },
      ],
    });
    setupDeck({ threads: [t], permalinks: true });
    const base = `/a/${DECK_ID}?thread=t1&comment=`;
    const router = mount(`${base}r2`);
    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).toBeInTheDocument(),
      { timeout: FIRST_LOAD_MS },
    );
    const card = () =>
      document.querySelector<HTMLElement>("[data-slide-suggestion]");
    await waitFor(() =>
      expect(
        card()?.querySelector('[data-comment-target][data-comment-id="r2"]'),
      ).toHaveFocus(),
    );
    const reply = card()?.querySelector('[data-comment-id="r2"]');
    expect(reply).toHaveTextContent("Keep the second line. Thanks @pia.");
    expect(reply?.querySelector("[data-mention-chip]")).toBeNull();
    const links = Array.from(
      card()?.querySelectorAll<HTMLAnchorElement>(
        "a[data-comment-permalink]",
      ) ?? [],
    );
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("href", base + root.id);
    expect(links[1]).toHaveAttribute("href", `${base}r2`);
    const [stamp] = links;
    if (!stamp) throw Error("Missing suggestion timestamp");
    fireEvent.click(stamp);
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ comment: root.id }),
    );
    await waitFor(() =>
      expect(card()?.querySelector("[data-comment-target]")).toHaveAttribute(
        "data-comment-id",
        root.id,
      ),
    );
    expect(
      card()?.querySelector("[data-comment-target]"),
    ).not.toHaveTextContent("Keep the second line.");
  });

  it("flag OFF: a thread carrying slideEdit renders no suggestion card and no canvas", async () => {
    setupDeck({
      manualEdit: false,
      threads: [suggestionThread("t1", TEXT_EDIT, { elementId: TITLE_ID })],
    });
    mount(`/a/${DECK_ID}`);
    const rail = await openRail();
    await waitFor(() =>
      expect(rail.textContent).toContain("Suggested edit on Slide 1"),
    );
    expect(document.querySelector("[data-slide-suggestion]")).toBeNull();
    expect(document.querySelector("[data-slides-visual-canvas]")).toBeNull();
  });

  it("commenter in Suggesting: green canvas, Color and Delete only, and a delete posts a tracked suggestion without saving the deck", async () => {
    const posted: Array<{
      body: string;
      anchor: Record<string, unknown>;
      notifyPageAgent?: boolean;
    }> = [];
    const mock = setupDeck({
      access: "commenter",
      onComment: (b) => posted.push(b),
    });
    mount(`/a/${DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Slide mode: Suggesting" },
      { timeout: FIRST_LOAD_MS },
    );
    const canvas = await waitFor(
      () => {
        const c = document.querySelector("[data-slides-visual-canvas]");
        expect(c).not.toBeNull();
        return c as HTMLElement;
      },
      { timeout: FIRST_LOAD_MS },
    );
    expect(canvas).toHaveAttribute("data-slides-suggesting");
    expect(canvas.className).toContain("canvas-suggesting");
    expect(document.querySelector("[data-slides-cycle-color]")).not.toBeNull();
    expect(document.querySelector("[data-slides-delete-el]")).not.toBeNull();
    expect(document.querySelector("[data-slides-add-text]")).toBeNull();
    expect(document.querySelector("[data-slides-add-shape]")).toBeNull();
    expect(document.querySelector("[data-slides-notes-toggle]")).toBeNull();

    const title = document.querySelector<HTMLElement>(
      `[data-canvas-el="${TITLE_ID}"]`,
    );
    if (!title) throw new Error("Missing title");
    fireEvent.pointerDown(title, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window);
    fireEvent.keyDown(window, { key: "Delete" });

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.anchor).toMatchObject({
      kind: "note",
      slideId: "cover",
      elementId: TITLE_ID,
      slideEdit: {
        op: "delete",
        label: "Title box",
        before: "Architecture of Color",
      },
    });
    expect(String(posted[0]?.anchor.suggestionId)).toMatch(/^ss-[0-9a-f]+$/);
    expect(posted[0]?.body).toContain("Suggested edit on Slide 1");
    expect(posted[0]?.notifyPageAgent).toBe(false);
    expect(mock.saves).toHaveLength(0);

    // The commenter's own card offers Withdraw, never Accept / Reject.
    const rail = await openRail();
    const card = await within(rail).findByText(/Slide 1 · Title box:/, {
      selector: "button.oa-sug-summary strong",
    });
    const li = card.closest("li");
    expect(li?.querySelector("[data-withdraw]")).not.toBeNull();
    expect(li?.querySelector("[data-accept]")).toBeNull();
  });

  it("owner: Accept applies the edit as a new version and resolves the thread; Undo restores it and reopens", async () => {
    const statuses: Array<[string, string]> = [];
    const mock = setupDeck({
      threads: [suggestionThread("t1", TEXT_EDIT, { elementId: TITLE_ID })],
      onStatus: (t, s) => statuses.push([t, s]),
    });
    mount(`/a/${DECK_ID}`);
    const rail = await openRail();
    const accept = await within(rail).findByRole(
      "button",
      { name: "Accept" },
      { timeout: FIRST_LOAD_MS },
    );
    const card = accept.closest("li");
    expect(card).toHaveAttribute("data-slide-suggestion", "text");
    expect(card?.textContent).toContain("Slide 1 · Title box:");
    expect(card?.querySelector(".oa-sug-del")?.textContent).toBe(
      "Architecture of Color",
    );
    expect(card?.querySelector(".oa-sug-ins")?.textContent).toBe(
      "The Invisible Architecture of Color.",
    );
    // The root summary is the card, not a reply.
    expect(card?.textContent).not.toContain("Suggested edit on Slide 1");

    // Wait for the deck to load before accepting.
    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(accept);
    await waitFor(() =>
      expect(mock.getHtml()).toContain("The Invisible Architecture of Color."),
    );
    await waitFor(() => expect(statuses).toContainEqual(["t1", "resolved"]));

    fireEvent.click(
      await within(rail).findByRole("button", { name: /^Show resolved/ }),
    );
    const undo = await within(rail).findByRole("button", { name: "Undo" });
    fireEvent.click(undo);
    await waitFor(() =>
      expect(mock.getHtml()).not.toContain("The Invisible Architecture"),
    );
    await waitFor(() => expect(statuses).toContainEqual(["t1", "open"]));
  });

  it("owner: Reject resolves the thread and never saves the deck", async () => {
    const statuses: Array<[string, string]> = [];
    const mock = setupDeck({
      threads: [suggestionThread("t1", TEXT_EDIT, { elementId: TITLE_ID })],
      onStatus: (t, s) => statuses.push([t, s]),
    });
    mount(`/a/${DECK_ID}`);
    const rail = await openRail();
    const reject = await within(rail).findByRole(
      "button",
      { name: "Reject" },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(reject);
    await waitFor(() => expect(statuses).toContainEqual(["t1", "resolved"]));
    expect(mock.saves).toHaveLength(0);
    fireEvent.click(
      await within(rail).findByRole("button", { name: /^Show resolved/ }),
    );
    expect(await within(rail).findByText("Rejected")).toBeInTheDocument();
  });

  it("owner: a stale text suggestion refuses to apply and says why", async () => {
    const mock = setupDeck({
      threads: [
        suggestionThread(
          "t1",
          { ...TEXT_EDIT, before: "Something else" },
          { elementId: TITLE_ID },
        ),
      ],
    });
    mount(`/a/${DECK_ID}`);
    const rail = await openRail();
    await waitFor(
      () =>
        expect(
          document.querySelector("[data-slides-visual-canvas]"),
        ).not.toBeNull(),
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(
      await within(rail).findByRole("button", { name: "Accept" }),
    );
    expect(
      await within(rail).findByText(
        "Can't apply because the slide changed since.",
      ),
    ).toBeInTheDocument();
    expect(mock.saves).toHaveLength(0);
  });
});
