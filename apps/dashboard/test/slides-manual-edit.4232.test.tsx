import {
  DEFAULT_RUNTIME_FLAGS,
  PROTOCOL_INLINE_EDIT,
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
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http, ws } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client";
import { PresenterConsole } from "../src/viewer/PresenterConsole";
import { connectSlidesPresenterChannel } from "../src/viewer/slides";
import {
  addSlideToDeck,
  canMutateDeckHtml,
  deleteSlideFromDeck,
  duplicateSlideInDeck,
  extractSlideMiniStyles,
  reorderSlideInDeck,
} from "../src/viewer/slides/slideDeckHtml";
import { useSlidesEditor } from "../src/viewer/slides/useSlidesEditor";
import { events, installHarness, mount, server } from "./harness";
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
  signedUrls?: boolean;
  onSave?: (
    body: SlidesEditInput,
  ) => Response | Promise<Response | undefined> | undefined;
  onComment?: (body: unknown) => void;
}) {
  const manualEdit = opts.manualEdit ?? true;
  const access = opts.access ?? "owner";
  const role = opts.role ?? fixtures.me.user.role;
  const canEdit = opts.canEdit ?? (access === "owner" || access === "editor");
  const canComment =
    opts.canComment ??
    (access === "owner" || access === "editor" || access === "commenter");

  let currentVersion = opts.currentVersion ?? 1;
  // The shared socket announces v2. Keep it on this deck's HTTP version
  // so a late hello cannot disable editing during a drag or save.
  const defaultVersion = events.currentVersion;
  events.currentVersion = (id) =>
    id === SLIDE_DECK_ID ? currentVersion : defaultVersion?.(id);
  let currentHtml = opts.initialHtml ?? SAMPLE_DECK_HTML;
  let currentManifest = structuredClone(
    opts.initialManifest ?? SAMPLE_MANIFEST,
  );
  let currentNotes: PresenterNotes = {
    ...(opts.initialNotes ?? { cover: "Open calmly on the prism graphic." }),
  };
  const savedPayloads: SlidesEditInput[] = [];
  let contentUrlSeq = 0;
  const mintedContentUrls: string[] = [];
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
      contentUrlSeq += 1;
      const url = opts.signedUrls
        ? `https://content.example/p/${SLIDE_DECK_ID}/v${v}/__view?sig=tok-${contentUrlSeq}`
        : `https://content.example/p/${SLIDE_DECK_ID}/v${v}/__view`;
      mintedContentUrls.push(url);
      return HttpResponse.json({
        url,
        expiresAt: opts.signedUrls
          ? new Date(Date.now() + 900_000).toISOString()
          : null,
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
    mintedContentUrls,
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
    expect(styles.oklch?.color).toBe("#111827");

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
    expect(styles2.cover?.color).toBe("#111827");
    expect(styles2.trap).toBeUndefined();
    expect(styles2.oklch).toBeUndefined();
  });

  it("selects WCAG >= 4.5:1 dark ink (#111827) for linear-gradient(white, snow) and #999, supports standard CSS named colors, and falls back when contrast < 4.5:1", () => {
    const wcagLum = (r: number, g: number, b: number) => {
      const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const wcagContrast = (l1: number, l2: number) =>
      (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

    const contrastSlides: SlidesManifest["slides"] = [
      { id: "grad-light", title: "Light Gradient", text: "", alt: [] },
      { id: "mid-gray", title: "Medium Gray", text: "", alt: [] },
      { id: "named-dark", title: "Named Dark", text: "", alt: [] },
      { id: "named-light", title: "Named Light", text: "", alt: [] },
      { id: "split-grad", title: "Dark To Light", text: "", alt: [] },
      { id: "unparseable", title: "Unknown Stop", text: "", alt: [] },
    ];
    const html = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="grad-light" style="background: linear-gradient(white, snow)"><h1>Light</h1></section>
      <section class="slide" data-slide-id="mid-gray" style="background: #999"><h1>Gray</h1></section>
      <section class="slide" data-slide-id="named-dark" style="background: rebeccapurple"><h1>Purple</h1></section>
      <section class="slide" data-slide-id="named-light" style="background: papayawhip"><h1>Light Named</h1></section>
      <section class="slide" data-slide-id="split-grad" style="background: linear-gradient(135deg, #000000 0%, #ffffff 100%)"><h1>Split</h1></section>
      <section class="slide" data-slide-id="unparseable" style="background: linear-gradient(notacolor, #ffffff)"><h1>Bad</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(contrastSlides, html);

    // linear-gradient(white, snow) -> dark ink #111827 (> 16:1 WCAG contrast)
    expect(styles["grad-light"]?.background).toBe(
      "linear-gradient(white, snow)",
    );
    expect(styles["grad-light"]?.color).toBe("#111827");
    const darkInkLum = wcagLum(17, 24, 39);
    expect(wcagContrast(wcagLum(255, 250, 250), darkInkLum)).toBeGreaterThan(
      16,
    );

    // #999 (L ~= 0.318) -> dark ink #111827 (~6.23:1 >= 4.5:1) instead of light ink (~2.59:1)
    expect(styles["mid-gray"]?.background).toBe("#999");
    expect(styles["mid-gray"]?.color).toBe("#111827");
    expect(
      wcagContrast(wcagLum(153, 153, 153), darkInkLum),
    ).toBeGreaterThanOrEqual(4.5);

    // Standard CSS named colors: rebeccapurple (dark) -> light ink, papayawhip (light) -> dark ink
    expect(styles["named-dark"]?.background).toBe("rebeccapurple");
    expect(styles["named-dark"]?.color).toBe("#f3f4f6");
    expect(styles["named-light"]?.background).toBe("papayawhip");
    expect(styles["named-light"]?.color).toBe("#111827");

    // Gradient spanning dark+light stops (no single ink achieves >= 4.5:1) -> clean fallback
    expect(styles["split-grad"]).toBeUndefined();
    // Unparseable stop color -> clean fallback
    expect(styles.unparseable).toBeUndefined();
  });

  it("strictly rejects multi-layer backgrounds, url()/image-set()/extra tokens, and oversized or deeply-nested CSS var() chains cleanly to default fallback", () => {
    const slides: SlidesManifest["slides"] = [
      { id: "multi-url", title: "Multi URL", text: "", alt: [] },
      { id: "multi-grad", title: "Multi Grad", text: "", alt: [] },
      { id: "trailing-tok", title: "Trailing Token", text: "", alt: [] },
      { id: "image-set", title: "Image Set", text: "", alt: [] },
      { id: "oversized", title: "Oversized", text: "", alt: [] },
      { id: "deep-var", title: "Deep Var", text: "", alt: [] },
      { id: "bomb-var", title: "Bomb Var", text: "", alt: [] },
      { id: "valid-var", title: "Valid Var", text: "", alt: [] },
    ];
    const oversizedBg = `linear-gradient(${"#111111, ".repeat(60)}#222222)`;
    expect(oversizedBg.length).toBeGreaterThan(400);

    const html = `<!doctype html><html><head><style>
      :root {
        --d1: var(--d2); --d2: var(--d3); --d3: var(--d4); --d4: var(--d5);
        --d5: var(--d6); --d6: var(--d7); --d7: var(--d8); --d8: var(--d9);
        --d9: var(--d10); --d10: #0f172a;
        --b1: var(--b2) var(--b2);
        --b2: var(--b3) var(--b3);
        --b3: var(--b4) var(--b4);
        --b4: var(--b5) var(--b5);
        --b5: #111111;
        --ok-outer: var(--ok-inner);
        --ok-inner: radial-gradient(circle at top left, #0f172a 0%, #1e293b 100%);
      }
    </style></head><body><div class="deck">
      <section class="slide" data-slide-id="multi-url" style="background: linear-gradient(#111, #222), url(https://evil.test/x)"><h1>1</h1></section>
      <section class="slide" data-slide-id="multi-grad" style="background: linear-gradient(#111, #222), linear-gradient(#333, #444)"><h1>2</h1></section>
      <section class="slide" data-slide-id="trailing-tok" style="background: linear-gradient(#111, #222) no-repeat"><h1>3</h1></section>
      <section class="slide" data-slide-id="image-set" style="background: image-set('evil.png' 1x)"><h1>4</h1></section>
      <section class="slide" data-slide-id="oversized" style="background: ${oversizedBg}"><h1>5</h1></section>
      <section class="slide" data-slide-id="deep-var" style="background: var(--d1)"><h1>6</h1></section>
      <section class="slide" data-slide-id="bomb-var" style="background: var(--b1)"><h1>7</h1></section>
      <section class="slide" data-slide-id="valid-var" style="background: var(--ok-outer)"><h1>8</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(slides, html);
    expect(styles["multi-url"]).toBeUndefined();
    expect(styles["multi-grad"]).toBeUndefined();
    expect(styles["trailing-tok"]).toBeUndefined();
    expect(styles["image-set"]).toBeUndefined();
    expect(styles.oversized).toBeUndefined();
    expect(styles["deep-var"]).toBeUndefined();
    expect(styles["bomb-var"]).toBeUndefined();
    expect(styles["valid-var"]?.background).toBe(
      "radial-gradient(circle at top left, #0f172a 0%, #1e293b 100%)",
    );
    expect(styles["valid-var"]?.color).toBe("#f3f4f6");
  });

  it("alpha-composites translucent ink over background stops before WCAG contrast check", () => {
    const slides: SlidesManifest["slides"] = [
      { id: "translucent-fail-light", title: "Fail Light", text: "", alt: [] },
      { id: "translucent-fail-dark", title: "Fail Dark", text: "", alt: [] },
      { id: "translucent-pass", title: "Pass Light", text: "", alt: [] },
      { id: "translucent-grad-fail", title: "Fail Grad", text: "", alt: [] },
    ];
    const html = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="translucent-fail-light" style="background: white; color: rgba(102,102,102,0.85)"><h1>1</h1></section>
      <section class="slide" data-slide-id="translucent-fail-dark" style="background: #0b0d12; color: rgba(135,135,135,0.85)"><h1>2</h1></section>
      <section class="slide" data-slide-id="translucent-pass" style="background: white; color: rgba(0,0,0,0.85)"><h1>3</h1></section>
      <section class="slide" data-slide-id="translucent-grad-fail" style="background: linear-gradient(white, #e5e5e5); color: rgba(102,102,102,0.85)"><h1>4</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(slides, html);

    // rgba(102,102,102,0.85) composited over white is rgb(124.95,124.95,124.95) -> ~4.12:1 < 4.5:1 -> fallback #111827
    expect(styles["translucent-fail-light"]?.background).toBe("white");
    expect(styles["translucent-fail-light"]?.color).toBe("#111827");

    // rgba(135,135,135,0.85) composited over #0b0d12 -> ~4.13:1 < 4.5:1 -> fallback #f3f4f6
    expect(styles["translucent-fail-dark"]?.background).toBe("#0b0d12");
    expect(styles["translucent-fail-dark"]?.color).toBe("#f3f4f6");

    // rgba(0,0,0,0.85) composited over white -> ~15.1:1 >= 4.5:1 -> accepted
    expect(styles["translucent-pass"]?.background).toBe("white");
    expect(styles["translucent-pass"]?.color).toBe("rgba(0,0,0,0.85)");

    // rgba(102,102,102,0.85) composited over gradient stops -> fails worst stop -> fallback #111827
    expect(styles["translucent-grad-fail"]?.background).toBe(
      "linear-gradient(white, #e5e5e5)",
    );
    expect(styles["translucent-grad-fail"]?.color).toBe("#111827");
  });

  it("enforces strict rgb() channel units, radial-gradient() shape/radii grammar, and CSS.supports defense-in-depth", () => {
    const slides: SlidesManifest["slides"] = [
      { id: "bad-rgb-mix", title: "Bad RGB Mix", text: "", alt: [] },
      { id: "bad-rgba-mix", title: "Bad RGBA Mix", text: "", alt: [] },
      { id: "bad-radial-circle2", title: "Bad Circle 2", text: "", alt: [] },
      { id: "bad-radial-circle-pct", title: "Bad Circle %", text: "", alt: [] },
      { id: "bad-radial-ellipse1", title: "Bad Ellipse 1", text: "", alt: [] },
      { id: "ok-rgb-pct", title: "Valid RGB %", text: "", alt: [] },
      { id: "ok-radial-circle1", title: "Valid Circle 1", text: "", alt: [] },
      { id: "ok-radial-ellipse2", title: "Valid Ellipse 2", text: "", alt: [] },
    ];
    const html = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="bad-rgb-mix" style="background: rgb(100%,255,100%)"><h1>1</h1></section>
      <section class="slide" data-slide-id="bad-rgba-mix" style="background: rgba(255, 50%, 0, 0.95)"><h1>2</h1></section>
      <section class="slide" data-slide-id="bad-radial-circle2" style="background: radial-gradient(circle 10px 20px, white, snow)"><h1>3</h1></section>
      <section class="slide" data-slide-id="bad-radial-circle-pct" style="background: radial-gradient(circle 50%, white, snow)"><h1>4</h1></section>
      <section class="slide" data-slide-id="bad-radial-ellipse1" style="background: radial-gradient(ellipse 10px, white, snow)"><h1>5</h1></section>
      <section class="slide" data-slide-id="ok-rgb-pct" style="background: rgb(100%, 100%, 100%)"><h1>6</h1></section>
      <section class="slide" data-slide-id="ok-radial-circle1" style="background: radial-gradient(circle 10px, #0f172a, #1e293b)"><h1>7</h1></section>
      <section class="slide" data-slide-id="ok-radial-ellipse2" style="background: radial-gradient(ellipse 10px 20px, #0f172a, #1e293b)"><h1>8</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(slides, html);
    // Invalid RGB channel mixes and invalid radial-gradient geometries reject to default dark fallback + light ink
    expect(styles["bad-rgb-mix"]).toBeUndefined();
    expect(styles["bad-rgba-mix"]).toBeUndefined();
    expect(styles["bad-radial-circle2"]).toBeUndefined();
    expect(styles["bad-radial-circle-pct"]).toBeUndefined();
    expect(styles["bad-radial-ellipse1"]).toBeUndefined();
    // Valid forms pass with appropriate contrasting ink
    expect(styles["ok-rgb-pct"]?.background).toBe("rgb(100%, 100%, 100%)");
    expect(styles["ok-rgb-pct"]?.color).toBe("#111827");
    expect(styles["ok-radial-circle1"]?.background).toBe(
      "radial-gradient(circle 10px, #0f172a, #1e293b)",
    );
    expect(styles["ok-radial-circle1"]?.color).toBe("#f3f4f6");
    expect(styles["ok-radial-ellipse2"]?.background).toBe(
      "radial-gradient(ellipse 10px 20px, #0f172a, #1e293b)",
    );
    expect(styles["ok-radial-ellipse2"]?.color).toBe("#f3f4f6");

    // Defense-in-depth: CSS.supports('background', candidate) returning false rejects the background
    const supportsSpy = vi.fn(
      (prop: string, value: string) =>
        prop === "background" && value !== "rgb(100%, 100%, 100%)",
    );
    vi.stubGlobal("CSS", { supports: supportsSpy });
    const guarded = extractSlideMiniStyles(slides, html);
    expect(guarded["ok-rgb-pct"]).toBeUndefined();
    expect(guarded["ok-radial-circle1"]?.background).toBe(
      "radial-gradient(circle 10px, #0f172a, #1e293b)",
    );
    expect(supportsSpy).toHaveBeenCalledWith(
      "background",
      "rgb(100%, 100%, 100%)",
    );
  });

  it("enforces pre-append 400-char bound during var() expansion on literal prefix and suffix appends", () => {
    const slides: SlidesManifest["slides"] = [
      { id: "suffix-overflow", title: "Suffix Overflow", text: "", alt: [] },
      { id: "prefix-overflow", title: "Prefix Overflow", text: "", alt: [] },
      { id: "within-bound", title: "Within Bound", text: "", alt: [] },
    ];

    // --head expands to 198 chars of valid stops; literal suffix adds 222 chars -> total > 400 while raw <= 400
    const headVal =
      "rgb(15, 23, 42) 1%, rgb(15, 23, 42) 2%, rgb(15, 23, 42) 3%, rgb(15, 23, 42) 4%, rgb(15, 23, 42) 5%, rgb(15, 23, 42) 6%, rgb(15, 23, 42) 7%, rgb(15, 23, 42) 8%, rgb(15, 23, 42) 9%, rgb(15, 23, 42) 10%";
    const suffixStops =
      ", rgb(30, 41, 59) 20%, rgb(30, 41, 59) 30%, rgb(30, 41, 59) 40%, rgb(30, 41, 59) 50%, rgb(30, 41, 59) 60%, rgb(30, 41, 59) 70%, rgb(30, 41, 59) 80%, rgb(30, 41, 59) 90%, rgb(30, 41, 59) 95%, rgb(30, 41, 59) 100%";
    const suffixRaw = `linear-gradient(135deg, var(--head)${suffixStops})`;
    const suffixExpandedLen =
      `linear-gradient(135deg, ${headVal}${suffixStops})`.length;
    expect(suffixRaw.length).toBeLessThanOrEqual(400);
    expect(suffixExpandedLen).toBeGreaterThan(400);

    // Literal prefix between var(--head) and var(--tail) pushes out.length + prefixLen > 400 BEFORE var(--tail)
    const middleStops =
      ", rgb(30, 41, 59) 20%, rgb(30, 41, 59) 30%, rgb(30, 41, 59) 40%, rgb(30, 41, 59) 50%, rgb(30, 41, 59) 60%, rgb(30, 41, 59) 70%, rgb(30, 41, 59) 80%, rgb(30, 41, 59) 90%, rgb(30, 41, 59) 95%, rgb(30, 41, 59) 98%, ";
    const prefixRaw = `linear-gradient(135deg, var(--head)${middleStops}var(--tail))`;
    expect(prefixRaw.length).toBeLessThanOrEqual(400);
    expect(
      `linear-gradient(135deg, ${headVal}${middleStops}`.length,
    ).toBeGreaterThan(400);

    // Valid expansion right under 400 chars succeeds
    const validRaw =
      "linear-gradient(135deg, var(--head), rgb(30, 41, 59) 50%, var(--tail))";
    expect(
      `linear-gradient(135deg, ${headVal}, rgb(30, 41, 59) 50%, #1e293b)`
        .length,
    ).toBeLessThanOrEqual(400);

    const html = `<!doctype html><html><head><style>
      :root {
        --head: ${headVal};
        --tail: #1e293b;
      }
    </style></head><body><div class="deck">
      <section class="slide" data-slide-id="suffix-overflow" style="background: ${suffixRaw}"><h1>1</h1></section>
      <section class="slide" data-slide-id="prefix-overflow" style="background: ${prefixRaw}"><h1>2</h1></section>
      <section class="slide" data-slide-id="within-bound" style="background: ${validRaw}"><h1>3</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(slides, html);
    expect(styles["suffix-overflow"]).toBeUndefined();
    expect(styles["prefix-overflow"]).toBeUndefined();
    expect(styles["within-bound"]?.background).toBe(
      `linear-gradient(135deg, ${headVal}, rgb(30, 41, 59) 50%, #1e293b)`,
    );
    expect(styles["within-bound"]?.color).toBe("#f3f4f6");
  });

  it("composites translucent background stops over both light (#ffffff) and dark (#1c1f23) filmstrip surfaces before ink contrast checks", () => {
    const slides: SlidesManifest["slides"] = [
      {
        id: "translucent-bg-reject-ink",
        title: "Reject Ink",
        text: "",
        alt: [],
      },
      {
        id: "translucent-bg-grad",
        title: "Reject Grad Ink",
        text: "",
        alt: [],
      },
      {
        id: "translucent-bg-keep-ink",
        title: "Keep Strong Ink",
        text: "",
        alt: [],
      },
    ];
    const html = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="translucent-bg-reject-ink" style="background: rgba(255,255,255,0.85); color: rgba(90,90,90,0.85)"><h1>1</h1></section>
      <section class="slide" data-slide-id="translucent-bg-grad" style="background: linear-gradient(rgba(255,255,255,0.85), rgba(248,250,252,0.85)); color: rgba(90,90,90,0.85)"><h1>2</h1></section>
      <section class="slide" data-slide-id="translucent-bg-keep-ink" style="background: rgba(255,255,255,0.85); color: rgba(0,0,0,0.85)"><h1>3</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(slides, html);

    // rgba(90,90,90,0.85) over rgba(255,255,255,0.85) composited on #1c1f23 drops below 4.5:1 -> rejects extracted ink and selects #111827
    expect(styles["translucent-bg-reject-ink"]?.background).toBe(
      "rgba(255,255,255,0.85)",
    );
    expect(styles["translucent-bg-reject-ink"]?.color).toBe("#111827");

    expect(styles["translucent-bg-grad"]?.background).toBe(
      "linear-gradient(rgba(255,255,255,0.85), rgba(248,250,252,0.85))",
    );
    expect(styles["translucent-bg-grad"]?.color).toBe("#111827");

    // Strong dark ink rgba(0,0,0,0.85) stays >= 4.5:1 across both light and dark surface composites
    expect(styles["translucent-bg-keep-ink"]?.background).toBe(
      "rgba(255,255,255,0.85)",
    );
    expect(styles["translucent-bg-keep-ink"]?.color).toBe("rgba(0,0,0,0.85)");
  });

  it("strictly rejects invalid radial-gradient at-position axis combinations even when globalThis.CSS is undefined", () => {
    vi.stubGlobal("CSS", undefined);

    const slides: SlidesManifest["slides"] = [
      { id: "bad-left-left", title: "Left Left", text: "", alt: [] },
      { id: "bad-left-right", title: "Left Right", text: "", alt: [] },
      { id: "bad-top-top", title: "Top Top", text: "", alt: [] },
      { id: "bad-top-bottom", title: "Top Bottom", text: "", alt: [] },
      { id: "bad-four-same-axis", title: "Four Same Axis", text: "", alt: [] },
      { id: "ok-top-left", title: "Top Left", text: "", alt: [] },
      { id: "ok-four-val", title: "Four Val", text: "", alt: [] },
    ];
    const html = `<!doctype html><html><body><div class="deck">
      <section class="slide" data-slide-id="bad-left-left" style="background: radial-gradient(circle at left left, white, snow)"><h1>1</h1></section>
      <section class="slide" data-slide-id="bad-left-right" style="background: radial-gradient(circle at left right, white, snow)"><h1>2</h1></section>
      <section class="slide" data-slide-id="bad-top-top" style="background: radial-gradient(circle at top top, white, snow)"><h1>3</h1></section>
      <section class="slide" data-slide-id="bad-top-bottom" style="background: radial-gradient(circle at top bottom, white, snow)"><h1>4</h1></section>
      <section class="slide" data-slide-id="bad-four-same-axis" style="background: radial-gradient(circle at left 10px right 20px, white, snow)"><h1>5</h1></section>
      <section class="slide" data-slide-id="ok-top-left" style="background: radial-gradient(circle at top left, #0f172a, #1e293b)"><h1>6</h1></section>
      <section class="slide" data-slide-id="ok-four-val" style="background: radial-gradient(circle at left 10px top 20px, #0f172a, #1e293b)"><h1>7</h1></section>
    </div></body></html>`;

    const styles = extractSlideMiniStyles(slides, html);

    expect(styles["bad-left-left"]).toBeUndefined();
    expect(styles["bad-left-right"]).toBeUndefined();
    expect(styles["bad-top-top"]).toBeUndefined();
    expect(styles["bad-top-bottom"]).toBeUndefined();
    expect(styles["bad-four-same-axis"]).toBeUndefined();
    expect(styles["ok-top-left"]?.background).toBe(
      "radial-gradient(circle at top left, #0f172a, #1e293b)",
    );
    expect(styles["ok-top-left"]?.color).toBe("#f3f4f6");
    expect(styles["ok-four-val"]?.background).toBe(
      "radial-gradient(circle at left 10px top 20px, #0f172a, #1e293b)",
    );
    expect(styles["ok-four-val"]?.color).toBe("#f3f4f6");
  });
});

describe("Slides manual editing UI (#4232 slice 1)", () => {
  it("fails closed with zero edit chrome when slides.manual_edit is false", async () => {
    setupSlidesMock({
      manualEdit: false,
      access: "owner",
    });
    mount(`/a/${SLIDE_DECK_ID}`);

    await screen.findAllByRole(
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
    await screen.findAllByRole(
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

    const filmstrip = document.querySelector("[data-slides-filmstrip]");
    const first = screen
      .getByRole("button", { name: /^Select slide 1 ·/ })
      .closest("li");
    if (!first) throw new Error("Missing first slide");
    fireEvent.dragStart(first, { dataTransfer: { setData: vi.fn() } });
    expect(filmstrip).toHaveAttribute("data-dragging");
    fireEvent.dragEnd(first);
    expect(filmstrip).not.toHaveAttribute("data-dragging");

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
        within(presenterMount.container).getByText(
          "Speaker notes (editor only)",
        ),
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
      ).toHaveAccessibleName("Select slide 1 · HSL Trap"),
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

    await screen.findByRole(
      "button",
      { name: "Go live" },
      { timeout: FIRST_LOAD_MS },
    );
    // No edit chrome on historical /v/1
    expect(document.querySelector("[data-doc-mode]")).toBeNull();
    expect(document.querySelector("[data-slides-filmstrip]")).toBeNull();
    expect(document.querySelector("[data-slides-floating-bar]")).toBeNull();
    expect(mock.requestedVersions.html).toEqual([]);
    expect(mock.requestedVersions.notes).toEqual([]);

    // Viewer Reading Mode MUST show v1's manifest, NEVER v2's!
    cleanup();
    setupSlidesMock({
      access: "viewer",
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

    // With artifacts.inline_edit always on, non-canvas decks auto-enter
    // inline editing and flush the iframe before structural mutations.
    const iframe = await waitFor(() => {
      const el = document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    const nonce = /#oa=([\w-]{22})$/.exec(iframe.src)?.[1];
    const fakeWin = {
      postMessage(msg: unknown) {
        if (
          msg &&
          typeof msg === "object" &&
          (msg as { type?: string }).type === "inlineEdit.flush"
        ) {
          queueMicrotask(() =>
            window.dispatchEvent(
              new MessageEvent("message", {
                origin: "null",
                source: fakeWin as unknown as MessageEventSource,
                data: {
                  oa: 1,
                  nonce,
                  type: "inlineEdit.flushed",
                  requestId: (msg as { requestId: string }).requestId,
                  hasError: false,
                },
              }),
            ),
          );
        }
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: fakeWin,
    });
    fireEvent.load(iframe);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "null",
        source: fakeWin as unknown as MessageEventSource,
        data: {
          oa: 1,
          nonce,
          type: "hello",
          protocol: PROTOCOL_INLINE_EDIT,
          kind: "slides",
        },
      }),
    );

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

    // The save request can precede the v2 frame swap. Report the four slides
    // only from the saved frame, using the nonce assigned to that load.
    const { frameLoad } = await import("../src/viewer/frame");
    const { iframe, nonce } = await waitFor(
      () => {
        const frame =
          document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
        const load = frame && frameLoad(frame);
        if (!frame?.contentWindow || !load || !frame.src.includes("/v2/__view"))
          throw Error("Waiting for the saved deck frame");
        return { iframe: frame, nonce: load.nonce };
      },
      { timeout: FIRST_LOAD_MS },
    );
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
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

    // Opening the console before the player finishes loading must
    // request the live state on load without changing the slide.
    if (!iframe.contentWindow) throw Error("Missing deck");
    const post = vi.spyOn(iframe.contentWindow, "postMessage");
    fireEvent.load(iframe);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "slides.state", nonce }),
      "*",
    );
    post.mockRestore();

    // 3b. Shell only broadcasts `{ type: "version", version: 2, contentRev }` when Presenter reports an older version or rev,
    // NEVER on repeated `{ type: "ready", version: 2 }` heartbeats!
    received.length = 0;
    act(() => {
      presenter.send({ type: "ready", version: 1 });
    });
    expect(received).toContainEqual({
      type: "version",
      version: 2,
      contentRev: 0,
    });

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
      expect(scoped.getByText("Speaker notes (editor only)")).toBeVisible(),
    );

    expect(scoped.queryByText("End of presentation")).not.toBeInTheDocument();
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
    expect(scoped.getByText(/Slide 1 \/ 3/)).toBeVisible();
    const curPreview = scoped.getByTitle(
      "Current slide preview",
    ) as HTMLIFrameElement;
    await waitFor(() => {
      expect(curPreview.src).toContain("/v1/__view");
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
      expect(latestCur.src).toContain("/v2/__view");
    });
    expect(await scoped.findByText("Version 2 New Slide")).toBeVisible();
    expect(scoped.getByText(/Slide 3 \/ 4/)).toBeVisible();
    expect(
      scoped.queryByText(/slide information does not match its player/i),
    ).toBeNull();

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
      ).toHaveAccessibleName("Select slide 1 · HSL Trap"),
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
    await waitFor(() => {
      expect(curPreview.src).toContain("/v2/__view");
    });

    const { frameLoad } = await import("../src/viewer/frame");
    const curNonceBefore = frameLoad(curPreview)?.nonce;
    expect(curNonceBefore).toBeTruthy();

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

    audience.close();
    presenterMount.unmount();
  });

  it("refreshes Presenter Console once on a second coalesced reorder saving at the same version 2 (contentRev), then triggers 0 extra fetches on repeated heartbeats", async () => {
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

    // Two distinct coalesced slide orders that both live at version 2!
    const [slide0, slide1, slide2] = SAMPLE_MANIFEST.slides;
    if (!slide0 || !slide1 || !slide2) {
      throw new Error("Missing sample slides");
    }
    const v2Reorder1Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [slide1, slide0, slide2],
    };
    const v2Reorder2Manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [slide2, slide1, slide0],
    };

    const manifestsByVersion: Record<number, SlidesManifest> = {
      1: SAMPLE_MANIFEST,
      2: v2Reorder1Manifest,
    };
    const notesByVersion: Record<number, PresenterNotes> = {
      1: { cover: "V1 initial note" },
      2: {
        trap: "V2 reorder #1 note",
        oklch: "V2 reorder #2 coalesced note",
      },
    };
    const mock = setupSlidesMock({
      access: "owner",
      currentVersion: 1,
      manifestsByVersion,
      notesByVersion,
      signedUrls: true,
    });

    const token = "f".repeat(24);
    let audienceLiveVer = 1;
    let audienceLiveRev = 0;
    const readyHeartbeats: Array<{
      version: number | undefined;
      contentRev: number | undefined;
    }> = [];
    const versionBroadcasts: Array<{
      version: number;
      contentRev: number | undefined;
    }> = [];

    const audience = connectSlidesPresenterChannel(
      SLIDE_DECK_ID,
      1,
      token,
      "audience",
      (sig) => {
        if (sig.type === "ready") {
          readyHeartbeats.push({
            version: sig.version,
            contentRev: sig.contentRev,
          });
          const knownVer = sig.version ?? 1;
          const knownRev = sig.contentRev ?? 0;
          if (audienceLiveVer !== knownVer || audienceLiveRev !== knownRev) {
            versionBroadcasts.push({
              version: audienceLiveVer,
              contentRev: audienceLiveRev,
            });
            audience.send({
              type: "version",
              version: audienceLiveVer,
              contentRev: audienceLiveRev,
            });
          }
          audience.send({
            type: "state",
            state: { index: 0, count: 3, step: 0, steps: 0 },
            blank: null,
            version: audienceLiveVer,
            contentRev: audienceLiveRev,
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
    expect(await scoped.findByText("V1 initial note")).toBeVisible();

    // Save #1 (reorder #1): v1 -> v2, contentRev = 1
    audienceLiveVer = 2;
    audienceLiveRev = 1;
    act(() => {
      audience.send({ type: "version", version: 2, contentRev: 1 });
      audience.send({
        type: "state",
        state: { index: 0, count: 3, step: 0, steps: 0 },
        blank: null,
        version: 2,
        contentRev: 1,
      });
    });

    expect(await scoped.findByText("V2 reorder #1 note")).toBeVisible();
    expect(
      await scoped.findByText("The Invisible Architecture of Color."),
    ).toBeVisible();
    const stripHash = (u: string) => u.split("#")[0] ?? u;
    const curPreview1 = (await scoped.findByTitle(
      "Current slide preview",
    )) as HTMLIFrameElement;
    await waitFor(() => {
      expect(curPreview1.src).toContain("/v2/__view?sig=");
    });
    const signedUrlAfterSave1 = stripHash(curPreview1.src);
    expect(signedUrlAfterSave1).not.toContain("rev=");

    const { frameLoad } = await import("../src/viewer/frame");
    const curLoad1 = frameLoad(curPreview1);
    const curNonceAfterSave1 = curLoad1?.nonce;
    expect(curNonceAfterSave1).toBeTruthy();
    // Freeze the signed URL in useContentUrl via PreviewFrame's onReady -> content.onLoad()
    act(() => {
      fireEvent.load(curPreview1);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: curPreview1.contentWindow,
          origin: "null",
          data: {
            type: "oa:slides:state",
            nonce: curNonceAfterSave1,
            index: 0,
            count: 3,
            step: 0,
            steps: 0,
          },
        }),
      );
    });
    const manifestV2AfterSave1 = mock.requestedVersions.manifest.filter(
      (v) => v === 2,
    ).length;
    const notesV2AfterSave1 = mock.requestedVersions.notes.filter(
      (v) => v === 2,
    ).length;
    const contentUrlV2AfterSave1 = mock.requestedVersions.contentUrl.filter(
      (v) => v === 2,
    ).length;

    // Save #2 (coalesced reorder #2): stays at version === 2, increments contentRev -> 2!
    manifestsByVersion[2] = v2Reorder2Manifest;
    audienceLiveRev = 2;
    act(() => {
      audience.send({ type: "version", version: 2, contentRev: 2 });
      audience.send({
        type: "state",
        state: { index: 0, count: 3, step: 0, steps: 0 },
        blank: null,
        version: 2,
        contentRev: 2,
      });
    });

    // Presenter MUST mint a fresh signed URL from useContentUrl (never reusing the earlier/expired URL or appending ?rev=),
    // and refresh manifest, notes, and preview iframe ONCE for the coalesced save!
    expect(
      await scoped.findByText("V2 reorder #2 coalesced note"),
    ).toBeVisible();
    expect(await scoped.findByText("HSL Trap")).toBeVisible();
    let curPreview2!: HTMLIFrameElement;
    await waitFor(() => {
      curPreview2 = scoped.getByTitle(
        "Current slide preview",
      ) as HTMLIFrameElement;
      expect(curPreview2.src).toContain("/v2/__view?sig=");
      expect(stripHash(curPreview2.src)).not.toBe(signedUrlAfterSave1);
    });
    expect(curPreview2.src).not.toContain("rev=");
    expect(curPreview2).not.toBe(curPreview1);
    expect(mock.requestedVersions.manifest.filter((v) => v === 2).length).toBe(
      manifestV2AfterSave1 + 1,
    );
    expect(mock.requestedVersions.notes.filter((v) => v === 2).length).toBe(
      notesV2AfterSave1 + 1,
    );
    expect(
      mock.requestedVersions.contentUrl.filter((v) => v === 2).length,
    ).toBe(contentUrlV2AfterSave1 + 1);
    const curNonceAfterSave2 = frameLoad(curPreview2)?.nonce;
    expect(curNonceAfterSave2).toBeTruthy();
    expect(curNonceAfterSave2).not.toBe(curNonceAfterSave1);

    // Record counters after coalesced save #2 settled
    const manifestV2AfterSave2 = mock.requestedVersions.manifest.filter(
      (v) => v === 2,
    ).length;
    const notesV2AfterSave2 = mock.requestedVersions.notes.filter(
      (v) => v === 2,
    ).length;
    const contentUrlV2AfterSave2 = mock.requestedVersions.contentUrl.filter(
      (v) => v === 2,
    ).length;
    const heartbeatsBefore = readyHeartbeats.length;
    const versionBroadcastsBefore = versionBroadcasts.length;

    // Advance 5 seconds of repeated Presenter ready heartbeats at the SAME (version=2, contentRev=2)
    // + inject duplicate same-rev version messages -> strictly 0 extra fetches or iframe reloads!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      audience.send({ type: "version", version: 2, contentRev: 2 });
      audience.send({ type: "version", version: 2, contentRev: 2 });
    });

    const settledHeartbeats = readyHeartbeats
      .slice(heartbeatsBefore)
      .filter((h) => h.version === 2 && h.contentRev === 2);
    expect(settledHeartbeats.length).toBeGreaterThanOrEqual(4);
    expect(versionBroadcasts.length).toBe(versionBroadcastsBefore);
    expect(mock.requestedVersions.manifest.filter((v) => v === 2).length).toBe(
      manifestV2AfterSave2,
    );
    expect(mock.requestedVersions.notes.filter((v) => v === 2).length).toBe(
      notesV2AfterSave2,
    );
    expect(
      mock.requestedVersions.contentUrl.filter((v) => v === 2).length,
    ).toBe(contentUrlV2AfterSave2);
    expect(frameLoad(curPreview2)?.nonce).toBe(curNonceAfterSave2);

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

async function reportFirstSlide(selector: string) {
  const { frameLoad } = await import("../src/viewer/frame");
  const iframe = await waitFor(() => {
    const el = document.querySelector<HTMLIFrameElement>(selector);
    if (!el || !frameLoad(el)) throw Error("Waiting for slides");
    return el;
  });
  fireEvent.load(iframe);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        origin: "null",
        data: {
          oa: 1,
          type: "slides.state",
          protocol: 1,
          nonce: frameLoad(iframe)?.nonce,
          index: 0,
          count: 3,
          step: 0,
          steps: 0,
        },
      }),
    );
  });
}

describe("Live presentation gates (#5256)", () => {
  it.each(["viewer", "owner"] as const)("checks %s", async (access) => {
    setupSlidesMock({ access, manualEdit: false });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findAllByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );
    await reportFirstSlide("iframe.oa-vframe");
    fireEvent.click(await screen.findByRole("button", { name: "Present" }));
    await screen.findByText("Exit presentation");
    expect(!!screen.queryByText(/Go live/)).toBe(access === "owner");
    expect(document.querySelector(".live-banner,.live-stage")).toBeNull();
  });
});

describe("Live session lifecycle (#5272)", () => {
  afterEach(() => vi.restoreAllMocks());
  const initial = {
    active: true,
    sessionId: "live",
    version: 1,
    index: 0,
    step: 0,
    blank: false,
    presenterName: "Ada",
    viewerCount: 3,
    updatedAt: 10,
    startedAt: 10,
  };
  it("keeps the editor workspace out of an owner's live audience tab", async () => {
    setupSlidesMock({ access: "owner", manualEdit: true });
    mount(`/a/${SLIDE_DECK_ID}?live=1`);
    await screen.findByTitle("Live slides", {}, { timeout: FIRST_LOAD_MS });
    expect(
      document.querySelector(
        ".oa-viewer,.oa-slides-workspace,.oa-slide-controls,.oa-vframe,[data-slides-filmstrip],[data-slides-floating-bar],[data-slides-notes-drawer],[data-inline-edit-banner]",
      ),
    ).toBeNull();
  });
  it("keeps the controller and heartbeat after Escape and stops on End live", async () => {
    setupSlidesMock({ access: "owner", manualEdit: false });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findAllByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );
    await reportFirstSlide("iframe.oa-vframe");
    fireEvent.click(await screen.findByRole("button", { name: "Present" }));
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: initial });
    const start = await screen.findByText(/Go live/);
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(start);
    });
    const session = screen.getByLabelText("Live · 3 watching");
    fireEvent.click(session);
    expect(screen.getByLabelText("End live")).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(session).toHaveAttribute("aria-expanded", "false");
    expect(session).toHaveFocus();
    expect(document.querySelector("[data-presenting]")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(session);
    expect(document.querySelector("[data-presenting],.live-banner")).toBeNull();
    expect(screen.getByLabelText("Copy live link")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect(send.mock.calls.at(-1)?.[2]).toEqual({
      action: "heartbeat",
      sessionId: "live",
      expectedVersion: 1,
    });
    send.mockResolvedValueOnce({ presentation: null });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("End live"));
    });
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({ action: "end" });
    expect(screen.queryByLabelText("End live")).toBeNull();
  });
  it("dismisses the open Live menu on Safari/WebKit native fullscreenchange without leaving presentation", async () => {
    setupSlidesMock({ access: "owner", manualEdit: false });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findAllByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );
    await reportFirstSlide("iframe.oa-vframe");
    fireEvent.click(await screen.findByRole("button", { name: "Present" }));
    vi.spyOn(api, "send").mockResolvedValue({ presentation: initial });
    const start = await screen.findByText(/Go live/);
    await act(async () => {
      fireEvent.click(start);
    });
    const session = screen.getByLabelText("Live · 3 watching");
    fireEvent.click(session);
    expect(session).toHaveAttribute("aria-expanded", "true");
    // Simulate Safari/WebKit exiting native fullscreen on Escape without firing DOM keydown.
    await act(async () => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(session).toHaveAttribute("aria-expanded", "false");
    expect(session).toHaveFocus();
    expect(document.querySelector("[data-presenting]")).toBeTruthy();
    // Next Escape (with menu already closed) exits presentation cleanly.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("[data-presenting]")).toBeNull();
  });
  it("receives counts, takeover and end through the console's own events socket", async () => {
    setupSlidesMock({ access: "owner" });
    const closed = vi.fn();
    const link = ws.link(`*/api/v1/artifacts/${SLIDE_DECK_ID}/events`);
    server.use(
      link.addEventListener("connection", ({ client }) => {
        client.addEventListener("close", closed);
        client.send(JSON.stringify({ type: "hello", version: 1 }));
        client.send(
          JSON.stringify({ type: "live_presentation", presentation: initial }),
        );
      }),
    );
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={qc}>
        <PresenterConsole
          id={SLIDE_DECK_ID}
          version={1}
          session={"x".repeat(24)}
        />
      </QueryClientProvider>,
    );
    await screen.findByText(
      "Live · 3 watching",
      {},
      { timeout: FIRST_LOAD_MS },
    );
    expect(view.container.querySelector(".pr-dock,details,summary")).toBeNull();
    expect(screen.getByText("Speaker notes (editor only)")).toBeVisible();
    await reportFirstSlide('iframe[title="Current slide preview"]');
    const take = screen.getByText("Take control here");
    await waitFor(() => expect(take).toBeEnabled());
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: { ...initial, version: 2 } });
    fireEvent.click(take);
    await waitFor(() =>
      expect(screen.getByLabelText("End live")).toBeEnabled(),
    );
    function emit(version: number, active = true) {
      link.broadcast(
        JSON.stringify({
          type: "live_presentation",
          presentation: { ...initial, viewerCount: 9, version, active },
        }),
      );
    }
    emit(2);
    await screen.findByText("Live · 9 watching");
    expect(screen.getByLabelText("End live")).toBeEnabled();
    emit(3);
    await screen.findByText("Take control here");
    expect(screen.queryByLabelText("End live")).toBeNull();
    emit(4, false);
    await screen.findByText(/Go live/);
    expect(send).toHaveBeenCalledTimes(1);
    view.unmount();
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  });
  it("waits for inline-edit flush before starting a live broadcast when clicking Go live directly", async () => {
    setupSlidesMock({
      access: "owner",
      manualEdit: true,
      initialHtml:
        "<!doctype html><html><body><div class='custom-deck'>Custom</div></body></html>",
    });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findAllByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );

    const iframe = await waitFor(() => {
      const el = document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    const nonce = /#oa=([\w-]{22})$/.exec(iframe.src)?.[1];
    const pendingFlushes: string[] = [];
    const fakeWin = {
      postMessage(msg: unknown) {
        if (
          msg &&
          typeof msg === "object" &&
          (msg as { type?: string }).type === "inlineEdit.flush"
        ) {
          pendingFlushes.push((msg as { requestId: string }).requestId);
        }
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: fakeWin,
    });
    const ackFlush = () => {
      for (const requestId of pendingFlushes.splice(0)) {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "null",
            source: fakeWin as unknown as MessageEventSource,
            data: {
              oa: 1,
              nonce,
              type: "inlineEdit.flushed",
              requestId,
              hasError: false,
            },
          }),
        );
      }
    };

    // Handshake with PROTOCOL_INLINE_EDIT so slidesInlineEdit activates,
    // and report slide 1 so Go live is enabled.
    fireEvent.load(iframe);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "null",
        source: fakeWin as unknown as MessageEventSource,
        data: {
          oa: 1,
          nonce,
          type: "hello",
          protocol: PROTOCOL_INLINE_EDIT,
          kind: "slides",
        },
      }),
    );
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeWin as unknown as MessageEventSource,
          data: {
            oa: 1,
            nonce,
            type: "slides.state",
            protocol: 1,
            index: 0,
            count: 3,
            step: 0,
            steps: 0,
          },
        }),
      );
    });

    const goLive = await screen.findByRole("button", { name: "Go live" });
    await waitFor(() => expect(goLive).toBeEnabled());

    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: initial });

    // Click "Go live" directly from editing mode (without clicking Present first).
    fireEvent.click(goLive);

    // Inline-edit flush must be requested first, and POST /presentation must NOT
    // fire until the iframe acknowledges the flush (otherwise broadcast.mine flips
    // effectiveSlideMode to "viewing" and bridge.ts drops inlineEdit.flushed).
    await waitFor(() => expect(pendingFlushes.length).toBeGreaterThan(0));
    expect(send).not.toHaveBeenCalled();

    await act(async () => {
      ackFlush();
    });

    await waitFor(() =>
      expect(document.querySelector("[data-presenting]")).toBeTruthy(),
    );
    expect(send).toHaveBeenCalledWith(
      "POST",
      R.presentation(SLIDE_DECK_ID),
      { action: "start", index: 0, step: 0, blank: false },
      expect.anything(),
    );
    expect(screen.getByLabelText("Live · 3 watching")).toBeEnabled();
    expect(
      screen.queryByText("Couldn't save your last edit. Keep typing or retry."),
    ).toBeNull();
  });
  it("queues Go live behind an in-flight Present inline-edit flush instead of racing", async () => {
    setupSlidesMock({
      access: "owner",
      manualEdit: true,
      initialHtml:
        "<!doctype html><html><body><div class='custom-deck'>Custom</div></body></html>",
    });
    mount(`/a/${SLIDE_DECK_ID}`);
    await screen.findAllByRole(
      "heading",
      { name: "The Invisible Architecture of Color" },
      { timeout: FIRST_LOAD_MS },
    );

    const iframe = await waitFor(() => {
      const el = document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    const nonce = /#oa=([\w-]{22})$/.exec(iframe.src)?.[1];
    const pendingFlushes: string[] = [];
    const fakeWin = {
      postMessage(msg: unknown) {
        if (
          msg &&
          typeof msg === "object" &&
          (msg as { type?: string }).type === "inlineEdit.flush"
        ) {
          pendingFlushes.push((msg as { requestId: string }).requestId);
        }
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: fakeWin,
    });
    fireEvent.load(iframe);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "null",
        source: fakeWin as unknown as MessageEventSource,
        data: {
          oa: 1,
          nonce,
          type: "hello",
          protocol: PROTOCOL_INLINE_EDIT,
          kind: "slides",
        },
      }),
    );
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeWin as unknown as MessageEventSource,
          data: {
            oa: 1,
            nonce,
            type: "slides.state",
            protocol: 1,
            index: 0,
            count: 3,
            step: 0,
            steps: 0,
          },
        }),
      );
    });

    const present = await screen.findByRole("button", { name: "Present" });
    const goLive = await screen.findByRole("button", { name: "Go live" });
    await waitFor(() => expect(goLive).toBeEnabled());

    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: initial });

    // Click Present, then immediately click Go live before inlineEdit.flushed arrives.
    fireEvent.click(present);
    await waitFor(() => expect(pendingFlushes.length).toBeGreaterThan(0));
    fireEvent.click(goLive);
    expect(send).not.toHaveBeenCalled();

    await act(async () => {
      for (const requestId of pendingFlushes.splice(0)) {
        window.dispatchEvent(
          new MessageEvent("message", {
            origin: "null",
            source: fakeWin as unknown as MessageEventSource,
            data: {
              oa: 1,
              nonce,
              type: "inlineEdit.flushed",
              requestId,
              hasError: false,
            },
          }),
        );
      }
    });

    await waitFor(() =>
      expect(document.querySelector("[data-presenting]")).toBeTruthy(),
    );
    expect(send).toHaveBeenCalledWith(
      "POST",
      R.presentation(SLIDE_DECK_ID),
      { action: "start", index: 0, step: 0, blank: false },
      expect.anything(),
    );
    expect(screen.getByLabelText("Live · 3 watching")).toBeEnabled();
    expect(
      screen.queryByText("Couldn't save your last edit. Keep typing or retry."),
    ).toBeNull();
  });
});
