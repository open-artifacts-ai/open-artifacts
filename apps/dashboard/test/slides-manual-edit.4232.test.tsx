import {
  DEFAULT_RUNTIME_FLAGS,
  type PresenterNotes,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresenterConsole } from "../src/viewer/PresenterConsole";
import { connectSlidesPresenterChannel } from "../src/viewer/slides";
import { SlidesFilmstrip } from "../src/viewer/slides/SlidesFilmstrip";
import {
  addSlideToDeck,
  canMutateDeckHtml,
  deleteSlideFromDeck,
  duplicateSlideInDeck,
  extractSlideMiniStyles,
  reorderSlideInDeck,
} from "../src/viewer/slides/slideDeckHtml";
import { useSlidesEditor } from "../src/viewer/slides/useSlidesEditor";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const SLIDE_DECK_ID = (() => {
  const first = fixtures.artifacts[0];
  if (!first) throw new Error("Missing artifact fixture");
  return first.id;
})();

const SAMPLE_DECK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Color Deck</title>
<style>.os-page { position: absolute; inset: 0; } .os-page[hidden] { display: none; }</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
<div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>The Invisible Architecture of Color.</h1></main></div>
<div class="os-page" data-idx="1" hidden><main data-slide-id="trap"><h1>RGB &amp; HSL lie to your eyes.</h1></main></div>
<div class="os-page" data-idx="2" hidden><main data-slide-id="oklch"><h1>Enter OKLCH.</h1></main></div>
</div></div>
<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">3</span></div>
<script>window.__deckMarker = "preserved";</script>
</body>
</html>`;

const SAMPLE_MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: ["assets/geist.woff2"],
  slides: [
    {
      id: "cover",
      title: "The Invisible Architecture of Color.",
      text: "Optics and color systems",
      alt: [],
    },
    {
      id: "trap",
      title: "HSL Trap",
      text: "RGB and HSL lie to your eyes",
      alt: [],
    },
    {
      id: "oklch",
      title: "Enter OKLCH.",
      text: "Perceptually uniform lightness",
      alt: [],
    },
  ],
};

function setupSlidesMock(opts: {
  slidesEnabled?: boolean;
  manualEdit?: boolean;
  access?: "owner" | "editor" | "commenter" | "viewer";
  role?: "owner" | "admin" | "member" | "guest";
  canEdit?: boolean;
  canComment?: boolean;
  currentVersion?: number;
  initialManifest?: SlidesManifest;
  manifestsByVersion?: Record<number, SlidesManifest>;
  initialHtml?: string;
  initialNotes?: PresenterNotes;
  notesByVersion?: Record<number, PresenterNotes>;
  notesFail?: boolean;
  onSave?: (
    body: SlidesEditInput,
  ) => Response | Promise<Response | undefined> | undefined;
  onComment?: (body: unknown) => void;
}) {
  const slidesEnabled = opts.slidesEnabled ?? true;
  const manualEdit = opts.manualEdit ?? true;
  const access = opts.access ?? "owner";
  const role = opts.role ?? fixtures.me.user.role;
  const canEdit = opts.canEdit ?? (access === "owner" || access === "editor");
  const canComment =
    opts.canComment ??
    (access === "owner" || access === "editor" || access === "commenter");

  let currentVersion = opts.currentVersion ?? 1;
  let currentHtml = opts.initialHtml ?? SAMPLE_DECK_HTML;
  let currentManifest = structuredClone(
    opts.initialManifest ?? SAMPLE_MANIFEST,
  );
  let currentNotes: PresenterNotes = {
    ...(opts.initialNotes ?? { cover: "Open calmly on the prism graphic." }),
  };
  const savedPayloads: SlidesEditInput[] = [];
  const requestedVersions = {
    manifest: [] as number[],
    html: [] as number[],
    notes: [] as number[],
    contentUrl: [] as number[],
  };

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
        user: { ...fixtures.me.user, role },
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
    http.get(`*${R.versions(SLIDE_DECK_ID)}`, () => {
      const list = [];
      for (let v = currentVersion; v >= 1; v -= 1) {
        const man = opts.manifestsByVersion?.[v] ?? currentManifest;
        list.push({
          version: v,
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
              size: JSON.stringify(man).length,
              contentType: "application/json; charset=utf-8",
            },
            {
              path: "assets/geist.woff2",
              size: 1024,
              contentType: "font/woff2",
            },
          ],
        });
      }
      return HttpResponse.json(list);
    }),
    http.get(`*${R.contentUrl(SLIDE_DECK_ID)}`, ({ request }) => {
      const search = new URL(request.url).searchParams;
      const vParam = search.get("v") ?? search.get("version");
      const v = vParam ? Number(vParam) : currentVersion;
      requestedVersions.contentUrl.push(v);
      return HttpResponse.json({
        url: `https://content.example/p/${SLIDE_DECK_ID}/v${v}/__view`,
        expiresAt: null,
        version: v,
      });
    }),
    http.get(
      `*/api/v1/artifacts/${SLIDE_DECK_ID}/versions/:v/files/slides.json`,
      ({ params }) => {
        const v = Number(params.v);
        requestedVersions.manifest.push(v);
        const man = opts.manifestsByVersion?.[v] ?? currentManifest;
        return HttpResponse.json(man);
      },
    ),
    http.get(
      `*/api/v1/artifacts/${SLIDE_DECK_ID}/versions/:v/files/deck.html`,
      ({ params }) => {
        requestedVersions.html.push(Number(params.v));
        return new HttpResponse(currentHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    ),
    http.get(
      `*/api/v1/artifacts/${SLIDE_DECK_ID}/versions/:v/presenter-notes`,
      ({ params }) => {
        const v = Number(params.v);
        requestedVersions.notes.push(v);
        if (opts.notesFail) {
          return HttpResponse.json(
            { error: { code: "internal", message: "Notes unavailable" } },
            { status: 500 },
          );
        }
        const notesForVer = opts.notesByVersion?.[v] ?? currentNotes;
        return HttpResponse.json({ notes: notesForVer });
      },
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
        anchor: { kind: string };
      };
      opts.onComment?.(body);
      return HttpResponse.json(
        {
          id: "thr-slide-ask-1",
          artifactId: SLIDE_DECK_ID,
          status: "open",
          anchor: body.anchor,
          createdAt: "2026-12-10T01:00:00.000Z",
          comments: [
            {
              id: "cmt-slide-ask-1",
              body: body.body,
              createdAt: "2026-12-10T01:00:00.000Z",
              editedAt: null,
              author: {
                id: fixtures.me.user.id,
                name: fixtures.me.user.name,
                me: true,
              },
              mentions: [
                { key: "ns:design", name: "Design", delivery: "sent" },
              ],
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
      if (body.presenterNotes) {
        currentNotes = { ...body.presenterNotes };
      }
      return HttpResponse.json(
        {
          id: SLIDE_DECK_ID,
          version: currentVersion,
          previousVersion: body.expectedVersion,
          coalesced,
          editSessionId: body.editSessionId,
          contentHash: "a".repeat(64),
          updatedFiles: (body.files ?? []).map((f) => f.path),
          fileDigests: {},
          presenterNotes: currentNotes,
          url: `http://app.localhost/a/${SLIDE_DECK_ID}`,
        },
        { status: coalesced ? 200 : 201 },
      );
    }),
  );

  return {
    savedPayloads,
    requestedVersions,
    getNotes: () => currentNotes,
    getManifest: () => currentManifest,
    getHtml: () => currentHtml,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("slideDeckHtml pure mutations (#4232 slice 1)", () => {
  it("adds, duplicates, reorders, and deletes slides while keeping deck.html, slides.json, styles/scripts, and notes in sync", () => {
    const baseNotes: PresenterNotes = {
      cover: "Cover talking points",
      trap: "Trap talking points",
    };

    // 1. Add slide
    const added = addSlideToDeck(SAMPLE_MANIFEST, SAMPLE_DECK_HTML, baseNotes);
    expect(added).not.toBeNull();
    if (!added) throw new Error("addSlideToDeck returned null");
    expect(added.deck.slides).toHaveLength(4);
    expect(added.deck.assets).toEqual(["assets/geist.woff2"]);
    expect(added.html).toContain('window.__deckMarker = "preserved";');
    expect(added.html).toContain('<span id="os-total">4</span>');
    expect(added.html).toContain('data-idx="3"');
    expect(added.html).toContain(`data-slide-id="${added.slideId}"`);

    // 2. Duplicate slide 0 (cover) -> clones HTML + manifest + speaker note
    const dup = duplicateSlideInDeck(added.deck, added.html, added.notes, 0);
    expect(dup).not.toBeNull();
    if (!dup) throw new Error("duplicateSlideInDeck returned null");
    expect(dup.deck.slides).toHaveLength(5);
    expect(dup.deck.slides[1]?.id).toBe("cover-copy");
    expect(dup.notes["cover-copy"]).toBe("Cover talking points");
    expect(dup.html).toContain('data-slide-id="cover-copy"');
    expect(dup.html).toContain('<span id="os-total">5</span>');

    // 3. Reorder slide 1 -> 0
    const reordered = reorderSlideInDeck(dup.deck, dup.html, dup.notes, 1, 0);
    expect(reordered).not.toBeNull();
    if (!reordered) throw new Error("reorderSlideInDeck returned null");
    expect(reordered.deck.slides[0]?.id).toBe("cover-copy");
    expect(reordered.deck.slides[1]?.id).toBe("cover");
    const parsedReordered = new DOMParser().parseFromString(
      reordered.html,
      "text/html",
    );
    const pages = Array.from(parsedReordered.querySelectorAll(".os-page"));
    expect(pages.map((p) => p.getAttribute("data-idx"))).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(
      pages[0]?.querySelector("[data-slide-id]")?.getAttribute("data-slide-id"),
    ).toBe("cover-copy");

    // 4. Delete slide 0 -> removes from HTML + manifest + prunes its speaker note
    const deleted = deleteSlideFromDeck(
      reordered.deck,
      reordered.html,
      reordered.notes,
      0,
    );
    expect(deleted).not.toBeNull();
    if (!deleted) throw new Error("deleteSlideFromDeck returned null");
    expect(deleted.deck.slides).toHaveLength(4);
    expect(deleted.notes["cover-copy"]).toBeUndefined();
    expect(deleted.notes.cover).toBe("Cover talking points");
    expect(deleted.html).toContain('<span id="os-total">4</span>');

    // 5. Delete guard when only 1 slide remains
    const singleDeck: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [{ id: "only", title: "Only Slide", text: "", alt: [] }],
    };
    expect(deleteSlideFromDeck(singleDeck, SAMPLE_DECK_HTML, {}, 0)).toBeNull();
  });

  it("fails closed (returns null without desync) on unrecognized or mismatched deck.html layouts", () => {
    const customHtml =
      "<!doctype html><html><body><div class='custom-canvas'></div></body></html>";
    expect(addSlideToDeck(SAMPLE_MANIFEST, customHtml, {})).toBeNull();
    expect(duplicateSlideInDeck(SAMPLE_MANIFEST, customHtml, {}, 0)).toBeNull();
    expect(
      reorderSlideInDeck(SAMPLE_MANIFEST, customHtml, {}, 0, 1),
    ).toBeNull();
    expect(deleteSlideFromDeck(SAMPLE_MANIFEST, customHtml, {}, 0)).toBeNull();

    // Mismatched node count (2 HTML slides vs 3 manifest slides) also fails closed
    const mismatchedHtml = `<!doctype html><html><body><div id="os-frame">
      <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Cover</h1></main></div>
      <div class="os-page" data-idx="1" hidden><main data-slide-id="trap"><h1>Trap</h1></main></div>
    </div></body></html>`;
    expect(addSlideToDeck(SAMPLE_MANIFEST, mismatchedHtml, {})).toBeNull();
    expect(
      reorderSlideInDeck(SAMPLE_MANIFEST, mismatchedHtml, {}, 0, 1),
    ).toBeNull();

    // Generic bare <main> > <section> elements without explicit slide markers MUST fail closed
    const bareMainSectionsHtml = `<!doctype html><html><body><main>
      <section><h1>Section 1</h1></section>
      <section><h1>Section 2</h1></section>
      <section><h1>Section 3</h1></section>
    </main></body></html>`;
    expect(canMutateDeckHtml(SAMPLE_MANIFEST, bareMainSectionsHtml)).toBe(
      false,
    );
    expect(
      addSlideToDeck(SAMPLE_MANIFEST, bareMainSectionsHtml, {}),
    ).toBeNull();
    expect(
      duplicateSlideInDeck(SAMPLE_MANIFEST, bareMainSectionsHtml, {}, 0),
    ).toBeNull();
    expect(
      reorderSlideInDeck(SAMPLE_MANIFEST, bareMainSectionsHtml, {}, 0, 1),
    ).toBeNull();
    expect(
      deleteSlideFromDeck(SAMPLE_MANIFEST, bareMainSectionsHtml, {}, 0),
    ).toBeNull();

    // Explicit slide IDs that do NOT match slides.json 1:1 MUST fail closed
    const mismatchedIdHtml = `<!doctype html><html><body><div id="os-frame" class="os-frame" data-osd-canvas>
      <div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Cover</h1></main></div>
      <div class="os-page" data-idx="1" hidden><main data-slide-id="trap"><h1>Trap</h1></main></div>
      <div class="os-page" data-idx="2" hidden><main data-slide-id="unknown-id"><h1>Other</h1></main></div>
    </div></body></html>`;
    expect(canMutateDeckHtml(SAMPLE_MANIFEST, mismatchedIdHtml)).toBe(false);
    expect(
      deleteSlideFromDeck(SAMPLE_MANIFEST, mismatchedIdHtml, {}, 0),
    ).toBeNull();
  });

  it("fails closed when explicit slide IDs are in a different DOM order than slides.json, and preserves matching .slide + attribute selectors on Add", () => {
    // Reversed explicit data-slide-id order MUST fail closed cleanly (no desynced mutation)
    const reversedDataSlideHtml = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="oklch"><h1>OKLCH</h1></section>
      <section class="slide" data-slide-id="trap"><h1>HSL Trap</h1></section>
      <section class="slide" data-slide-id="cover"><h1>Cover</h1></section>
    </div></body></html>`;

    expect(canMutateDeckHtml(SAMPLE_MANIFEST, reversedDataSlideHtml)).toBe(
      false,
    );
    expect(
      addSlideToDeck(SAMPLE_MANIFEST, reversedDataSlideHtml, {}),
    ).toBeNull();
    expect(
      duplicateSlideInDeck(SAMPLE_MANIFEST, reversedDataSlideHtml, {}, 0),
    ).toBeNull();
    expect(
      reorderSlideInDeck(SAMPLE_MANIFEST, reversedDataSlideHtml, {}, 0, 2),
    ).toBeNull();
    expect(
      deleteSlideFromDeck(SAMPLE_MANIFEST, reversedDataSlideHtml, {}, 0),
    ).toBeNull();

    // Reversed explicit id="..." order MUST also fail closed cleanly
    const reversedIdAttrHtml = `<!doctype html><html><body><div class="deck">
      <section class="slide" id="oklch"><h1>OKLCH</h1></section>
      <section class="slide" id="trap"><h1>HSL Trap</h1></section>
      <section class="slide" id="cover"><h1>Cover</h1></section>
    </div></body></html>`;
    expect(canMutateDeckHtml(SAMPLE_MANIFEST, reversedIdAttrHtml)).toBe(false);
    expect(
      reorderSlideInDeck(SAMPLE_MANIFEST, reversedIdAttrHtml, {}, 0, 2),
    ).toBeNull();

    // Aligned 3-slide `.slide[data-slide-id]` deck -> Add MUST produce 4 `.slide` elements matching 4 manifest entries!
    const alignedClassDataIdHtml = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="cover"><h1>Cover</h1></section>
      <section class="slide" data-slide-id="trap"><h1>HSL Trap</h1></section>
      <section class="slide" data-slide-id="oklch"><h1>OKLCH</h1></section>
    </div></body></html>`;
    expect(canMutateDeckHtml(SAMPLE_MANIFEST, alignedClassDataIdHtml)).toBe(
      true,
    );
    const addedDataId = addSlideToDeck(
      SAMPLE_MANIFEST,
      alignedClassDataIdHtml,
      {},
    );
    expect(addedDataId).not.toBeNull();
    if (!addedDataId) throw new Error("addSlideToDeck returned null");
    expect(addedDataId.deck.slides).toHaveLength(4);
    const addedDoc = new DOMParser().parseFromString(
      addedDataId.html,
      "text/html",
    );
    const slideNodes = Array.from(addedDoc.querySelectorAll(".slide"));
    expect(slideNodes).toHaveLength(4);
    expect(
      Array.from(addedDoc.querySelectorAll(".slide[data-slide-id]")).map((el) =>
        el.getAttribute("data-slide-id"),
      ),
    ).toEqual(addedDataId.deck.slides.map((s) => s.id));
    expect(canMutateDeckHtml(addedDataId.deck, addedDataId.html)).toBe(true);

    // Aligned `.slide[id]` and `[data-slide]` decks also preserve exact class + attribute on Add
    const alignedClassIdHtml = `<!doctype html><html><body><div class="deck">
      <section class="slide" id="cover"><h1>Cover</h1></section>
      <section class="slide" id="trap"><h1>HSL Trap</h1></section>
      <section class="slide" id="oklch"><h1>OKLCH</h1></section>
    </div></body></html>`;
    const addedClassId = addSlideToDeck(
      SAMPLE_MANIFEST,
      alignedClassIdHtml,
      {},
    );
    expect(addedClassId).not.toBeNull();
    const addedClassIdDoc = new DOMParser().parseFromString(
      addedClassId?.html ?? "",
      "text/html",
    );
    expect(addedClassIdDoc.querySelectorAll(".slide[id]")).toHaveLength(4);

    const alignedDataSlideHtml = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide data-slide-id="cover"><h1>Cover</h1></section>
      <section class="slide" data-slide data-slide-id="trap"><h1>HSL Trap</h1></section>
      <section class="slide" data-slide data-slide-id="oklch"><h1>OKLCH</h1></section>
    </div></body></html>`;
    const addedDataSlide = addSlideToDeck(
      SAMPLE_MANIFEST,
      alignedDataSlideHtml,
      {},
    );
    expect(addedDataSlide).not.toBeNull();
    const addedDataSlideDoc = new DOMParser().parseFromString(
      addedDataSlide?.html ?? "",
      "text/html",
    );
    expect(
      addedDataSlideDoc.querySelectorAll(".slide[data-slide][data-slide-id]"),
    ).toHaveLength(4);
  });

  it("extracts per-slide miniature backgrounds from inline style, data-bg, and CSS rules with contrasting text colors and safe fallback", () => {
    const styledHtml = `<!doctype html><html><head><style>
      .os-page:nth-child(2) main { background: linear-gradient(135deg, #0f2636 0%, #1b435c 100%); }
      [data-slide-id="oklch"] { background-color: #f6f3ec; }
    </style></head><body><div class="os-frame" id="os-frame" data-osd-canvas>
      <div class="os-page" data-idx="0"><main data-slide-id="cover" style="background:#0b0d12;color:#f6f3ec"><h1>Cover</h1></main></div>
      <div class="os-page" data-idx="1" hidden><main data-slide-id="trap"><h1>HSL Trap</h1></main></div>
      <div class="os-page" data-idx="2" hidden><main data-slide-id="oklch"><h1>Enter OKLCH.</h1></main></div>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(SAMPLE_MANIFEST.slides, styledHtml);
    expect(styles.cover?.background).toBe("#0b0d12");
    expect(styles.cover?.color).toBe("#f6f3ec");
    expect(styles.trap?.background).toBe(
      "linear-gradient(135deg, #0f2636 0%, #1b435c 100%)",
    );
    expect(styles.trap?.color).toBe("#f3f4f6");
    // Light slide background (#f6f3ec) automatically gets contrasting dark ink!
    expect(styles.oklch?.background).toBe("#f6f3ec");
    expect(styles.oklch?.color).toBe("#111418");

    // data-bg attribute + unsafe url(...) rejection + clean fallback when none declared
    const dataBgAndUnsafeHtml = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="cover" data-bg="#f5efe6"><h1>Cover</h1></section>
      <section class="slide" data-slide-id="trap" style="background:url(https://evil.example/track.png)"><h1>Trap</h1></section>
      <section class="slide" data-slide-id="oklch"><h1>OKLCH</h1></section>
    </div></body></html>`;
    const styles2 = extractSlideMiniStyles(
      SAMPLE_MANIFEST.slides,
      dataBgAndUnsafeHtml,
    );
    expect(styles2.cover?.background).toBe("#f5efe6");
    expect(styles2.cover?.color).toBe("#111418");
    expect(styles2.trap).toBeUndefined();
    expect(styles2.oklch).toBeUndefined();

    // Filmstrip component renders distinct per-slide miniature backgrounds & contrasting colors
    const { container, unmount } = render(
      <SlidesFilmstrip
        slides={SAMPLE_MANIFEST.slides}
        deckHtml={styledHtml}
        currentIndex={0}
        canMutate={true}
        onSelect={() => {}}
        onAdd={() => {}}
        onDuplicate={() => {}}
        onReorder={() => {}}
        onDelete={() => {}}
      />,
    );
    const minis = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".oa-slides-film-mini"),
    );
    expect(minis).toHaveLength(3);
    expect(minis[0]?.style.background).toContain("rgb(11, 13, 18)");
    expect(minis[0]?.style.color).toBe("rgb(246, 243, 236)");
    expect(minis[1]?.style.background).toContain("linear-gradient");
    expect(minis[2]?.style.background).toContain("rgb(246, 243, 236)");
    expect(minis[2]?.style.color).toBe("rgb(17, 20, 24)");
    unmount();
  });
});

describe("Slides manual editing UI (#4232 slice 1)", () => {
  it("fails closed with zero edit chrome when slides.manual_edit is false", async () => {
    setupSlidesMock({
      slidesEnabled: true,
      manualEdit: false,
      access: "owner",
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );

    expect(document.querySelector("[data-doc-mode]")).toBeNull();
    expect(document.querySelector("[data-slides-filmstrip]")).toBeNull();
    expect(document.querySelector("[data-slides-floating-bar]")).toBeNull();
    expect(document.querySelector("[data-slides-notes-drawer]")).toBeNull();
    expect(document.querySelector("[data-inline-edit-banner]")).toBeNull();
  });

  it("role-gates viewer: read-only with no switcher or edit chrome", async () => {
    setupSlidesMock({ access: "viewer", canEdit: false, canComment: false });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-doc-mode]")).toBeNull();
    expect(document.querySelector("[data-slides-filmstrip]")).toBeNull();
    expect(document.querySelector("[data-slides-floating-bar]")).toBeNull();
  });

  it("role-gates commenter: Suggesting/Viewing pill, read-only filmstrip, Ask Agent only", async () => {
    setupSlidesMock({ access: "commenter", canEdit: false, canComment: true });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findByRole(
      "button",
      { name: "Slide mode: Suggesting" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() =>
      expect(document.querySelector("[data-slides-filmstrip]")).not.toBeNull(),
    );
    expect(document.querySelector("[data-slides-add-btn]")).toBeNull();
    expect(document.querySelector("[data-slides-notes-toggle]")).toBeNull();
    expect(document.querySelector("[data-slides-source-toggle]")).toBeNull();
    expect(document.querySelector("[data-slides-ask-trigger]")).not.toBeNull();
  });

  it("supports filmstrip add, duplicate, reorder, delete, and silent auto-save without Saving/Saved status text", async () => {
    const mock = setupSlidesMock({ access: "owner" });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("3");
    expect(document.querySelector("[data-inline-edit-banner]")).toBeNull();

    // Wait for deck.html to finish loading so mutations are enabled
    await waitFor(() => expect(addBtn).not.toBeDisabled());

    // Add slide
    fireEvent.click(addBtn);
    await waitFor(() =>
      expect(mock.savedPayloads.length).toBeGreaterThanOrEqual(1),
    );
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("4");
    expect(mock.getManifest().slides).toHaveLength(4);
    expect(mock.getHtml()).toContain('<span id="os-total">4</span>');

    // Silent auto-save (#4139): zero "Saving..." or "Saved" text anywhere
    expect(screen.queryByText(/saving/i)).toBeNull();
    expect(screen.queryByText(/\bsaved\b/i)).toBeNull();

    // Duplicate slide 1
    fireEvent.click(screen.getByRole("button", { name: "Duplicate slide 1" }));
    await waitFor(() => expect(mock.getManifest().slides).toHaveLength(5));

    // Reorder slide 2 up
    fireEvent.click(screen.getByRole("button", { name: "Move slide 2 up" }));
    await waitFor(() =>
      expect(mock.getManifest().slides[0]?.id).toBe("cover-copy"),
    );

    // Delete slide 1
    fireEvent.click(screen.getByRole("button", { name: "Delete slide 1" }));
    await waitFor(() => expect(mock.getManifest().slides).toHaveLength(4));
  });

  it("edits Speaker Notes silently and syncs live with Presenter Console over BroadcastChannel", async () => {
    class FakeChannel {
      static all: FakeChannel[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;
      closed = false;
      constructor(readonly name: string) {
        FakeChannel.all.push(this);
      }
      postMessage(data: unknown) {
        for (const peer of FakeChannel.all) {
          if (!peer.closed && peer !== this && peer.name === this.name) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);

    const mock = setupSlidesMock({ access: "owner" });
    mount(`/a/${SLIDE_DECK_ID}`);

    const notesBtn = await screen.findByRole(
      "button",
      { name: "Notes" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-slides-notes-drawer]")).toBeNull();

    fireEvent.click(notesBtn);
    const textarea = await screen.findByLabelText("Speaker notes for slide 1");
    expect(textarea).toHaveValue("Open calmly on the prism graphic.");

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(textarea, {
      target: { value: "Live-updated talking points for cover slide." },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    vi.useRealTimers();

    await waitFor(() =>
      expect(mock.getNotes().cover).toBe(
        "Live-updated talking points for cover slide.",
      ),
    );
    expect(screen.queryByText(/saving/i)).toBeNull();
    expect(screen.queryByText(/\bsaved\b/i)).toBeNull();

    // Verify PresenterConsole picks up live `notes` messages over BroadcastChannel.
    const token = "c".repeat(24);
    const audience = connectSlidesPresenterChannel(
      SLIDE_DECK_ID,
      2,
      token,
      "audience",
      () => {},
    );
    const presenterQc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const presenterMount = render(
      <QueryClientProvider client={presenterQc}>
        <PresenterConsole id={SLIDE_DECK_ID} version={2} session={token} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(
        within(presenterMount.container).getByText("SPEAKER NOTES"),
      ).toBeVisible(),
    );
    act(() => {
      audience.send({
        type: "state",
        state: { index: 0, count: 3, step: 0, steps: 0 },
        blank: null,
      });
      audience.send({
        type: "notes",
        notes: { cover: "Pushed directly to Presenter Console!" },
      });
    });
    expect(
      await within(presenterMount.container).findByText(
        "Pushed directly to Presenter Console!",
      ),
    ).toBeVisible();
    audience.close();
    presenterMount.unmount();
  });

  it("surfaces error and 409 conflict alerts cleanly on save failure", async () => {
    setupSlidesMock({
      access: "owner",
      onSave: () =>
        HttpResponse.json(
          {
            error: {
              code: "version_conflict",
              message: "Version 4 is current.",
              details: { currentVersion: 4, expectedVersion: 1 },
            },
          },
          { status: 409 },
        ),
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    fireEvent.click(addBtn);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Version 4 was published/i);
    expect(screen.getByRole("button", { name: "Keep mine" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reload latest" })).toBeVisible();
  });

  it("opens anchored Ask Agent composer via Cmd+J and posts a slide-anchored comment mentioning the agent", async () => {
    const posted: unknown[] = [];
    setupSlidesMock({
      access: "owner",
      onComment: (b) => posted.push(b),
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: /Ask Agent/i },
      { timeout: FIRST_LOAD_MS },
    );

    // Trigger Cmd+J shortcut
    fireEvent.keyDown(window, { key: "j", metaKey: true });

    const composer = await screen.findByRole("region", { name: "Ask Agent" });
    expect(composer).toHaveTextContent(
      "Slide 1: The Invisible Architecture of Color.",
    );
    await within(composer).findByRole("button", {
      name: "Target agent: Design",
    });

    const input = within(composer).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Tighten this headline" } });
    fireEvent.click(within(composer).getByRole("button", { name: /Send/i }));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      anchor: { kind: "note", slideId: "cover" },
      body: "@Design [slide:cover · The Invisible Architecture of Color.] Tighten this headline",
    });
  });

  it("anchors Ask Agent to stable slide.id across slide reorders", async () => {
    const posted: Array<{
      anchor: { kind: string; slideId?: string };
      body: string;
    }> = [];
    setupSlidesMock({
      access: "owner",
      onComment: (b) =>
        posted.push(
          b as { anchor: { kind: string; slideId?: string }; body: string },
        ),
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());

    // Move slide 2 ("trap") up to index 0 -> now slide 1 is "trap", slide 2 is "cover".
    fireEvent.click(screen.getByRole("button", { name: "Move slide 2 up" }));
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /Select slide/i })[0],
      ).toHaveTextContent("HSL Trap"),
    );

    // Select slide 1 ("trap") and post an Ask Agent comment.
    fireEvent.click(
      screen.getAllByRole("button", {
        name: /Select slide/i,
      })[0] as HTMLElement,
    );
    fireEvent.keyDown(window, { key: "j", metaKey: true });
    const composer = await screen.findByRole("region", { name: "Ask Agent" });
    fireEvent.change(within(composer).getByRole("textbox"), {
      target: { value: "Make this chart clearer" },
    });
    fireEvent.click(within(composer).getByRole("button", { name: /Send/i }));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.anchor).toEqual({ kind: "note", slideId: "trap" });
    expect(posted[0]?.body).toContain("[slide:trap");
    expect(posted[0]?.body).not.toContain("[Slide 1:");
  });

  it("never erases server-side speaker notes on slide add when presenterNotes fetch failed", async () => {
    const mock = setupSlidesMock({
      access: "owner",
      notesFail: true,
      initialNotes: { cover: "Pre-existing note that MUST survive." },
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());

    fireEvent.click(addBtn);
    await waitFor(() => expect(mock.savedPayloads).toHaveLength(1));

    // Request MUST omit presenterNotes so server preserves existing notes!
    expect(mock.savedPayloads[0]?.presenterNotes).toBeUndefined();
    expect(mock.getNotes()).toEqual({
      cover: "Pre-existing note that MUST survive.",
    });
  });

  it("preserves historical /v/1 manifest in Reading Mode and disables editor chrome when v2 is current", async () => {
    const v1Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "v1-only",
          title: "Historical V1 Slide",
          text: "V1 historical slide copy",
          alt: [],
        },
      ],
    };
    const v2Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "v2-only",
          title: "Latest V2 Slide",
          text: "V2 latest slide copy",
          alt: [],
        },
      ],
    };
    const mock = setupSlidesMock({
      access: "owner",
      currentVersion: 2,
      initialManifest: v2Manifest,
      manifestsByVersion: { 1: v1Manifest, 2: v2Manifest },
    });
    mount(`/a/${SLIDE_DECK_ID}/v/1`);

    const readBtn = await screen.findByRole(
      "button",
      { name: "Read slide text" },
      { timeout: FIRST_LOAD_MS },
    );
    // No edit chrome on historical /v/1
    expect(document.querySelector("[data-doc-mode]")).toBeNull();
    expect(document.querySelector("[data-slides-filmstrip]")).toBeNull();
    expect(document.querySelector("[data-slides-floating-bar]")).toBeNull();
    expect(mock.requestedVersions.html).toEqual([]);
    expect(mock.requestedVersions.notes).toEqual([]);

    // Reading Mode MUST show v1's manifest, NEVER v2's!
    fireEvent.click(readBtn);
    expect(await screen.findByText("Historical V1 Slide")).toBeVisible();
    expect(screen.getByText("V1 historical slide copy")).toBeVisible();
    expect(screen.queryByText("Latest V2 Slide")).toBeNull();
  });

  it("fails closed with an explicit Source escape hatch error on unrecognized HTML without saving or desyncing", async () => {
    const mock = setupSlidesMock({
      access: "owner",
      initialHtml:
        "<!doctype html><html><body><div class='custom-deck'>Custom</div></body></html>",
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());

    fireEvent.click(addBtn);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/custom HTML layout/i);
    expect(
      within(alert).getByRole("button", { name: "Open Source" }),
    ).toBeVisible();
    expect(mock.savedPayloads).toHaveLength(0);
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("3");
  });

  it("shows Suggesting/Viewing mode pill for explicit guest commenters and stays read-only for guest viewers", async () => {
    setupSlidesMock({
      access: "commenter",
      role: "guest",
      canEdit: false,
      canComment: true,
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findByRole(
      "button",
      { name: "Slide mode: Suggesting" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() =>
      expect(document.querySelector("[data-slides-filmstrip]")).not.toBeNull(),
    );
    expect(document.querySelector("[data-slides-ask-trigger]")).not.toBeNull();
    expect(document.querySelector("[data-slides-add-btn]")).toBeNull();
  });

  it("keeps Presenter Console BroadcastChannel synced across autosave version bumps (v1 -> v2)", async () => {
    class FakeChannel {
      static all: FakeChannel[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;
      closed = false;
      constructor(readonly name: string) {
        FakeChannel.all.push(this);
      }
      postMessage(data: unknown) {
        for (const peer of FakeChannel.all) {
          if (!peer.closed && peer !== this && peer.name === this.name) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);

    let openedUrl = "";
    const openSpy = vi.spyOn(window, "open").mockImplementation((u) => {
      openedUrl = String(u ?? "");
      return { focus: vi.fn() } as unknown as Window;
    });

    const mock = setupSlidesMock({ access: "owner" });
    mount(`/a/${SLIDE_DECK_ID}`);

    // 1. Add a slide so autosave bumps version v1 -> v2 (while URL stays /a/:id).
    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    fireEvent.click(addBtn);
    await waitFor(() => expect(mock.savedPayloads).toHaveLength(1));

    // Simulate iframe reporting slide state (4 slides after add) so Present button appears.
    const iframe = document.querySelector(
      "iframe.oa-vframe",
    ) as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    const { frameLoad } = await import("../src/viewer/frame");
    await waitFor(() =>
      expect(frameLoad(iframe as HTMLIFrameElement)).not.toBeNull(),
    );
    const nonce = frameLoad(iframe as HTMLIFrameElement)?.nonce;
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe?.contentWindow ?? null,
          data: {
            oa: 1,
            type: "slides.state",
            protocol: 1,
            nonce,
            index: 0,
            count: 4,
            step: 0,
            steps: 0,
          },
        }),
      );
    });

    // 2. Click Present, then click Presenter view -> opens v2 presenter URL & matches channel!
    const presentBtn = await screen.findByRole("button", { name: "Present" });
    fireEvent.click(presentBtn);
    const presenterBtn = await screen.findByRole("button", {
      name: "Presenter view",
    });
    fireEvent.click(presenterBtn);

    expect(openSpy).toHaveBeenCalledTimes(1);
    const parsedUrl = new URL(openedUrl);
    const verMatch = parsedUrl.pathname.match(/\/v\/(\d+)\/presenter$/);
    const presenterVer = Number(verMatch?.[1]);
    const token = new URLSearchParams(parsedUrl.hash.slice(1)).get("session");
    expect(presenterVer).toBe(2);
    expect(token).toBeTruthy();

    // 3. Connect Presenter Console on that exact version & token and verify live sync!
    const received: unknown[] = [];
    const presenter = connectSlidesPresenterChannel(
      SLIDE_DECK_ID,
      presenterVer,
      token as string,
      "presenter",
      (sig) => received.push(sig),
    );
    act(() => {
      presenter.send({ type: "ready" });
    });
    await waitFor(() =>
      expect(received).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "state",
            state: { index: 0, count: 4, step: 0, steps: 0 },
          }),
          expect.objectContaining({
            type: "notes",
            notes: { cover: "Open calmly on the prism graphic." },
          }),
        ]),
      ),
    );

    // 3b. Shell only broadcasts `{ type: "version", version: 2 }` when Presenter reports an older version,
    // NEVER on repeated `{ type: "ready", version: 2 }` heartbeats!
    received.length = 0;
    act(() => {
      presenter.send({ type: "ready", version: 1 });
    });
    expect(received).toContainEqual({ type: "version", version: 2 });

    received.length = 0;
    act(() => {
      presenter.send({ type: "ready", version: 2 });
      presenter.send({ type: "ready", version: 2 });
      presenter.send({ type: "ready", version: 2 });
    });
    expect(
      received.filter((m) => (m as { type?: string }).type === "version"),
    ).toEqual([]);

    // 4. Blanking command from Presenter Console reaches audience viewer cleanly!
    act(() => {
      presenter.send({ type: "blank", color: "black" });
    });
    await waitFor(() =>
      expect(
        document.querySelector('.oa-slide-blank[data-color="black"]'),
      ).not.toBeNull(),
    );

    presenter.close();
    openSpy.mockRestore();
  });

  it("opens raw Source escape hatch from the floating bottom bar", async () => {
    setupSlidesMock({ access: "owner" });
    mount(`/a/${SLIDE_DECK_ID}`);

    const sourceBtn = await screen.findByRole(
      "button",
      { name: "Source" },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(sourceBtn);

    expect(
      await screen.findByRole("button", { name: "Back to slides" }),
    ).toBeVisible();
  });

  it("reloads Presenter Console manifest, notes, and preview iframe URLs on broadcast version bump (v1 -> v2)", async () => {
    class FakeChannel {
      static all: FakeChannel[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;
      closed = false;
      constructor(readonly name: string) {
        FakeChannel.all.push(this);
      }
      postMessage(data: unknown) {
        for (const peer of FakeChannel.all) {
          if (!peer.closed && peer !== this && peer.name === this.name) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);

    const v2Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: ["assets/geist.woff2"],
      slides: [
        ...SAMPLE_MANIFEST.slides,
        {
          id: "slide-4",
          title: "Version 2 New Slide",
          text: "Added while presenting",
          alt: [],
        },
      ],
    };
    const mock = setupSlidesMock({
      access: "owner",
      currentVersion: 1,
      manifestsByVersion: { 1: SAMPLE_MANIFEST, 2: v2Manifest },
      notesByVersion: {
        1: { cover: "V1 presenter note" },
        2: { cover: "V2 updated presenter note" },
      },
    });

    const token = "d".repeat(24);
    const audience = connectSlidesPresenterChannel(
      SLIDE_DECK_ID,
      1,
      token,
      "audience",
      () => {},
    );
    const presenterQc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const presenterMount = render(
      <QueryClientProvider client={presenterQc}>
        <PresenterConsole id={SLIDE_DECK_ID} version={1} session={token} />
      </QueryClientProvider>,
    );

    const scoped = within(presenterMount.container);
    await waitFor(() =>
      expect(scoped.getByText("SPEAKER NOTES")).toBeVisible(),
    );

    // Audience connects at v1 (3 slides)
    act(() => {
      audience.send({
        type: "state",
        state: { index: 0, count: 3, step: 0, steps: 0 },
        blank: null,
        version: 1,
      });
    });

    expect(await scoped.findByText("V1 presenter note")).toBeVisible();
    expect(scoped.getByText("1 / 3")).toBeVisible();
    const curPreview = scoped.getByTitle(
      "Current slide preview",
    ) as HTMLIFrameElement;
    const nextPreview = scoped.getByTitle(
      "Next slide preview",
    ) as HTMLIFrameElement;
    await waitFor(() => {
      expect(curPreview.src).toContain("/v1/__view");
      expect(nextPreview.src).toContain("/v1/__view");
    });

    // Audience autosaves v1 -> v2 (4 slides) and broadcasts version bump + new state!
    act(() => {
      audience.send({ type: "version", version: 2 });
      audience.send({
        type: "state",
        state: { index: 2, count: 4, step: 0, steps: 0 },
        blank: null,
        version: 2,
      });
    });

    await waitFor(() => {
      expect(mock.requestedVersions.manifest).toContain(2);
      expect(mock.requestedVersions.notes).toContain(2);
      const latestCur = scoped.getByTitle(
        "Current slide preview",
      ) as HTMLIFrameElement;
      const latestNext = scoped.getByTitle(
        "Next slide preview",
      ) as HTMLIFrameElement;
      expect(latestCur.src).toContain("/v2/__view");
      expect(latestNext.src).toContain("/v2/__view");
    });
    expect(await scoped.findByText("Version 2 New Slide")).toBeVisible();
    expect(scoped.getByText("3 / 4")).toBeVisible();
    expect(
      scoped.queryByText(/slide information does not match its player/i),
    ).toBeNull();
    expect(scoped.getByRole("link", { name: "Open deck" })).toHaveAttribute(
      "href",
      expect.stringContaining("/v/2"),
    );

    // Navigate back to slide 0 on v2 and confirm v2's speaker note loaded cleanly
    act(() => {
      audience.send({
        type: "state",
        state: { index: 0, count: 4, step: 0, steps: 0 },
        blank: null,
        version: 2,
      });
    });
    expect(await scoped.findByText("V2 updated presenter note")).toBeVisible();

    audience.close();
    presenterMount.unmount();
  });

  it("freezes the Ask Agent slide anchor on composer open even if slides are reordered before Send", async () => {
    const posted: Array<{
      anchor: { kind: string; slideId?: string };
      body: string;
    }> = [];
    setupSlidesMock({
      access: "owner",
      onComment: (b) =>
        posted.push(
          b as { anchor: { kind: string; slideId?: string }; body: string },
        ),
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());

    // Open Ask Agent while Slide 1 ("cover") is selected
    fireEvent.keyDown(window, { key: "j", metaKey: true });
    const composer = await screen.findByRole("region", { name: "Ask Agent" });
    const anchorChip = composer.querySelector("[data-slides-ask-anchor]");
    expect(anchorChip).toHaveTextContent(
      "Slide 1: The Invisible Architecture of Color.",
    );
    expect(anchorChip).toHaveAttribute("data-slides-ask-slide-id", "cover");

    fireEvent.change(within(composer).getByRole("textbox"), {
      target: { value: "Keep this pinned to cover" },
    });

    // Reorder slide 2 ("trap") up to index 0 BEFORE submitting!
    fireEvent.click(screen.getByRole("button", { name: "Move slide 2 up" }));
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /Select slide/i })[0],
      ).toHaveTextContent("HSL Trap"),
    );

    // Anchor chip MUST remain pinned to "cover"
    expect(anchorChip).toHaveTextContent(
      "Slide 1: The Invisible Architecture of Color.",
    );
    expect(anchorChip).toHaveAttribute("data-slides-ask-slide-id", "cover");

    // Submit and verify the posted comment uses the pinned "cover" anchor!
    fireEvent.click(within(composer).getByRole("button", { name: /Send/i }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.anchor).toEqual({ kind: "note", slideId: "cover" });
    expect(posted[0]?.body).toContain(
      "[slide:cover · The Invisible Architecture of Color.] Keep this pinned to cover",
    );
  });

  it("persists all 6 slides reliably across 3 rapid overlapping Add clicks without stale save overwrite", async () => {
    const releaseQueue: Array<() => void> = [];
    const mock = setupSlidesMock({
      access: "owner",
      onSave: async () => {
        await new Promise<void>((resolve) => {
          releaseQueue.push(resolve);
        });
        return undefined;
      },
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    const addBtn = await screen.findByRole(
      "button",
      { name: "Add slide" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("3");

    // Click #1 (3 -> 4 slides): starts save #1 in flight
    fireEvent.click(addBtn);
    await waitFor(() => expect(releaseQueue).toHaveLength(1));
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("4");

    // Click #2 (4 -> 5 slides) while save #1 is STILL in flight
    fireEvent.click(addBtn);
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("5");

    // Release save #1 (which only persisted 4 slides) -> MUST NOT overwrite 5-slide local state!
    act(() => {
      releaseQueue.shift()?.();
    });

    // Wait for save #2 to start in flight, then click #3 (5 -> 6 slides) while save #2 is in flight!
    await waitFor(() => expect(releaseQueue).toHaveLength(1));
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("5");

    fireEvent.click(addBtn);
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("6");

    // Drain remaining saves deterministically
    act(() => {
      releaseQueue.shift()?.();
    });
    await waitFor(() => expect(releaseQueue).toHaveLength(1));
    act(() => {
      releaseQueue.shift()?.();
    });

    // All 6 slides MUST be persisted cleanly in both manifest and deck.html!
    await waitFor(() => expect(mock.getManifest().slides).toHaveLength(6));
    expect(
      document.querySelector("[data-slides-film-count]"),
    ).toHaveTextContent("6");
    expect(new Set(mock.getManifest().slides.map((s) => s.id)).size).toBe(6);
    expect(mock.getHtml()).toContain('<span id="os-total">6</span>');
    const finalDoc = new DOMParser().parseFromString(
      mock.getHtml(),
      "text/html",
    );
    expect(finalDoc.querySelectorAll(".os-page")).toHaveLength(6);
  });

  it("ignores duplicate v2 version broadcasts and repeated 1s Presenter ready heartbeats with 0 extra manifest, notes, or preview fetches", async () => {
    class FakeChannel {
      static all: FakeChannel[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;
      closed = false;
      constructor(readonly name: string) {
        FakeChannel.all.push(this);
      }
      postMessage(data: unknown) {
        for (const peer of FakeChannel.all) {
          if (!peer.closed && peer !== this && peer.name === this.name) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);

    const v2Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        ...SAMPLE_MANIFEST.slides,
        {
          id: "slide-4",
          title: "Version 2 New Slide",
          text: "Added while presenting",
          alt: [],
        },
      ],
    };
    const mock = setupSlidesMock({
      access: "owner",
      currentVersion: 1,
      manifestsByVersion: { 1: SAMPLE_MANIFEST, 2: v2Manifest },
      notesByVersion: {
        1: { cover: "V1 note" },
        2: { cover: "V2 note" },
      },
    });

    const token = "e".repeat(24);
    let audienceLiveVer = 1;
    const readyVersionsReceived: Array<number | undefined> = [];
    const versionBroadcastsSent: number[] = [];
    const audience = connectSlidesPresenterChannel(
      SLIDE_DECK_ID,
      1,
      token,
      "audience",
      (sig) => {
        if (sig.type === "ready") {
          readyVersionsReceived.push(sig.version);
          const presenterKnownVer = sig.version ?? 1;
          if (audienceLiveVer !== presenterKnownVer) {
            versionBroadcastsSent.push(audienceLiveVer);
            audience.send({ type: "version", version: audienceLiveVer });
          }
          audience.send({
            type: "state",
            state: {
              index: 0,
              count: audienceLiveVer === 2 ? 4 : 3,
              step: 0,
              steps: 0,
            },
            blank: null,
            version: audienceLiveVer,
          });
        }
      },
    );

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const presenterQc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const presenterMount = render(
      <QueryClientProvider client={presenterQc}>
        <PresenterConsole id={SLIDE_DECK_ID} version={1} session={token} />
      </QueryClientProvider>,
    );
    const scoped = within(presenterMount.container);
    expect(await scoped.findByText("V1 note")).toBeVisible();

    // Bump audience from v1 -> v2 once and wait for v2 manifest, notes, and preview iframes to settle
    audienceLiveVer = 2;
    act(() => {
      audience.send({ type: "version", version: 2 });
      audience.send({
        type: "state",
        state: { index: 0, count: 4, step: 0, steps: 0 },
        blank: null,
        version: 2,
      });
    });

    expect(await scoped.findByText("V2 note")).toBeVisible();
    const curPreview = (await scoped.findByTitle(
      "Current slide preview",
    )) as HTMLIFrameElement;
    const nextPreview = (await scoped.findByTitle(
      "Next slide preview",
    )) as HTMLIFrameElement;
    await waitFor(() => {
      expect(curPreview.src).toContain("/v2/__view");
      expect(nextPreview.src).toContain("/v2/__view");
    });

    const { frameLoad } = await import("../src/viewer/frame");
    const curNonceBefore = frameLoad(curPreview)?.nonce;
    const nextNonceBefore = frameLoad(nextPreview)?.nonce;
    expect(curNonceBefore).toBeTruthy();
    expect(nextNonceBefore).toBeTruthy();

    const manifestV2Before = mock.requestedVersions.manifest.filter(
      (v) => v === 2,
    ).length;
    const notesV2Before = mock.requestedVersions.notes.filter(
      (v) => v === 2,
    ).length;
    const contentUrlV2Before = mock.requestedVersions.contentUrl.filter(
      (v) => v === 2,
    ).length;
    const readyCountBefore = readyVersionsReceived.length;
    const versionSentBefore = versionBroadcastsSent.length;

    // Advance 5 full seconds of Presenter ready heartbeats + also inject duplicate v2 version broadcasts!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      audience.send({ type: "version", version: 2 });
      audience.send({ type: "version", version: 2 });
    });

    // Heartbeats fired at v2, audience sent ZERO redundant version broadcasts, and ZERO extra fetches/reloads occurred!
    const v2Heartbeats = readyVersionsReceived
      .slice(readyCountBefore)
      .filter((v) => v === 2);
    expect(v2Heartbeats.length).toBeGreaterThanOrEqual(4);
    expect(versionBroadcastsSent.length).toBe(versionSentBefore);
    expect(mock.requestedVersions.manifest.filter((v) => v === 2).length).toBe(
      manifestV2Before,
    );
    expect(mock.requestedVersions.notes.filter((v) => v === 2).length).toBe(
      notesV2Before,
    );
    expect(
      mock.requestedVersions.contentUrl.filter((v) => v === 2).length,
    ).toBe(contentUrlV2Before);
    expect(frameLoad(curPreview)?.nonce).toBe(curNonceBefore);
    expect(frameLoad(nextPreview)?.nonce).toBe(nextNonceBefore);

    audience.close();
    presenterMount.unmount();
  });

  it("preserves a saved Source deck.html title when slides.json is edited while the deck.html save is in flight, followed by filmstrip Add", async () => {
    const releaseQueue: Array<() => void> = [];
    const mock = setupSlidesMock({
      access: "owner",
      onSave: async () => {
        await new Promise<void>((resolve) => {
          releaseQueue.push(resolve);
        });
        return undefined;
      },
    });

    let editorApi: ReturnType<typeof useSlidesEditor> | null = null;
    function EditorHarness() {
      const api = useSlidesEditor({
        artifactId: SLIDE_DECK_ID,
        version: 1,
        currentVersion: 1,
        entry: "deck.html",
        files: [
          {
            path: "deck.html",
            size: SAMPLE_DECK_HTML.length,
            contentType: "text/html; charset=utf-8",
          },
          {
            path: SLIDES_MANIFEST_PATH,
            size: JSON.stringify(SAMPLE_MANIFEST).length,
            contentType: "application/json; charset=utf-8",
          },
        ],
        enabled: true,
        canEdit: true,
        sourceMode: true,
      });
      editorApi = api;
      return null;
    }

    const { unmount } = render(<EditorHarness />);
    await waitFor(() => {
      expect(editorApi?.canMutateDeck).toBe(true);
      expect(editorApi?.source.loadedByPath.get("deck.html")?.status).toBe(
        "ready",
      );
      expect(
        editorApi?.source.loadedByPath.get(SLIDES_MANIFEST_PATH)?.status,
      ).toBe("ready");
    });

    // 1. Source edit to deck.html changing Slide 1 title, and start save #1 in flight
    const editedHtml = SAMPLE_DECK_HTML.replace(
      "The Invisible Architecture of Color.",
      "Saved Source HTML Title",
    );
    let flushDone: Promise<boolean> | undefined;
    act(() => {
      editorApi?.source.onFileChange("deck.html", editedHtml);
      flushDone = editorApi?.flush();
    });
    await waitFor(() => expect(releaseQueue).toHaveLength(1));

    // 2. While deck.html save #1 is STILL in flight, edit slides.json in Source
    const editedManifest: SlidesManifest = {
      ...SAMPLE_MANIFEST,
      slides: SAMPLE_MANIFEST.slides.map((s, i) =>
        i === 0 ? { ...s, title: "Updated Manifest Title" } : s,
      ),
    };
    act(() => {
      editorApi?.source.onFileChange(
        SLIDES_MANIFEST_PATH,
        `${JSON.stringify(editedManifest, null, 2)}\n`,
      );
    });

    // 3. Complete save #1 (deck.html) -> MUST still reconcile deckHtmlRef even though slides.json changed!
    act(() => {
      releaseQueue.shift()?.();
    });
    await waitFor(() => expect(releaseQueue).toHaveLength(1));
    // Complete save #2 (slides.json)
    await act(async () => {
      releaseQueue.shift()?.();
      await flushDone;
    });

    await waitFor(() => {
      expect(editorApi?.deckHtml).toContain("Saved Source HTML Title");
      expect(editorApi?.deck?.slides[0]?.title).toBe("Updated Manifest Title");
    });

    // 4. Return to filmstrip and click Add -> MUST preserve the saved Source HTML title!
    act(() => {
      expect(editorApi?.addSlide()).toBe(3);
    });
    await waitFor(() => expect(releaseQueue).toHaveLength(1));
    act(() => {
      releaseQueue.shift()?.();
    });
    await waitFor(() => expect(mock.getManifest().slides).toHaveLength(4));

    expect(mock.getHtml()).toContain("Saved Source HTML Title");
    expect(mock.getHtml()).not.toContain(
      "The Invisible Architecture of Color.",
    );
    expect(mock.getManifest().slides[0]?.title).toBe("Updated Manifest Title");
    unmount();
  });
});
