import {
  DEFAULT_RUNTIME_FLAGS,
  type PresenterNotes,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlidesEditInput,
  type SlidesManifest,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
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
import {
  addSlideToDeck,
  deleteSlideFromDeck,
  duplicateSlideInDeck,
  reorderSlideInDeck,
} from "../src/viewer/slides/slideDeckHtml";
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
  canEdit?: boolean;
  canComment?: boolean;
  initialManifest?: SlidesManifest;
  initialNotes?: PresenterNotes;
  onSave?: (body: SlidesEditInput) => Response | undefined;
  onComment?: (body: unknown) => void;
}) {
  const slidesEnabled = opts.slidesEnabled ?? true;
  const manualEdit = opts.manualEdit ?? true;
  const access = opts.access ?? "owner";
  const canEdit = opts.canEdit ?? (access === "owner" || access === "editor");
  const canComment =
    opts.canComment ??
    (access === "owner" || access === "editor" || access === "commenter");

  let currentVersion = 1;
  let currentHtml = SAMPLE_DECK_HTML;
  let currentManifest = structuredClone(
    opts.initialManifest ?? SAMPLE_MANIFEST,
  );
  let currentNotes: PresenterNotes = {
    ...(opts.initialNotes ?? { cover: "Open calmly on the prism graphic." }),
  };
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
    http.get(`*${R.versions(SLIDE_DECK_ID)}`, () => {
      const list = [];
      for (let v = currentVersion; v >= 1; v -= 1) {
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
              size: JSON.stringify(currentManifest).length,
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
      () => HttpResponse.json({ notes: currentNotes }),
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
      const custom = opts.onSave?.(body);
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
      anchor: { kind: "note" },
      body: "@Design [Slide 1: The Invisible Architecture of Color.] Tighten this headline",
    });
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
});
