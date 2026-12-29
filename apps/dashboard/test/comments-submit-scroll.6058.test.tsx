import type { ArtifactSummary, Comment, CommentThread } from "@oa/shared";
import { R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  configure,
  fireEvent,
  getConfig,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useMemo, useRef, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { commentsKey, useCreateThread, useThreads } from "../src/api/comments";
import { CommentsBody, PinBeside } from "../src/viewer/comments/CommentsBody";
import { useLiveReplies } from "../src/viewer/comments/liveReplies";
import {
  arrange,
  type FramePosition,
  type Positions,
} from "../src/viewer/comments/model";
import {
  getSubmitScrollTarget,
  resetNoteSubmitSeqs,
  useNoteSubmitRev,
} from "../src/viewer/comments/tempId";
import {
  type CommentsApi,
  CommentsProvider,
  type Draft,
  useCommentsController,
} from "../src/viewer/comments/useComments";
import {
  type DocSuggestionsContextValue,
  DocSuggestionsProvider,
} from "../src/viewer/doc/DocSuggestionsContext";
import { installHarness, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));

const mine = (id: string, body: string, at: string): Comment => ({
  id,
  body,
  author: { kind: "user", id: "u1", name: "Leo", me: true },
  createdAt: at,
  editedAt: null,
  typed: true,
  can: { edit: true, delete: true },
});

const other = (id: string, body: string, at: string): Comment => ({
  id,
  body,
  author: { kind: "user", id: "u2", name: "Sam", me: false },
  createdAt: at,
  editedAt: null,
  typed: false,
  can: { edit: false, delete: false },
});

const noteThread = (
  id: string,
  body: string,
  at: string,
  extraComments: Comment[] = [],
): CommentThread => ({
  id,
  anchor: { kind: "note" },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: at,
  comments: [mine(`c-${id}`, body, at), ...extraComments],
});

const textThread = (
  id: string,
  exact: string,
  body: string,
  at: string,
  extraComments: Comment[] = [],
): CommentThread => ({
  id,
  anchor: {
    kind: "text",
    version: 1,
    exact,
    prefix: "",
    suffix: "",
  },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: at,
  comments: [mine(`c-${id}`, body, at), ...extraComments],
});

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/**
 * Deterministic geometry stub for a comments scroller:
 * - Header (if present): height `headerH` at top of scroller.
 * - Composer block(s): `composerH` above list cards.
 * - Each `[data-suggestion-card]` and `[data-thread]` sits sequentially in DOM
 *   order, separated by `cardStep` px, with comment rows laid out inside each
 *   card so both thread cards and individual replies have realistic rects.
 */
function installScrollerLayout(
  box: HTMLElement,
  opts: {
    viewportH: number | (() => number);
    headerH?: number;
    outletH?: number;
    composerH?: number;
    cardH?: number;
    rowH?: number;
    gap?: number;
  },
) {
  const {
    viewportH,
    headerH = 0,
    outletH = 0,
    composerH = 120,
    cardH = 100,
    rowH = 40,
    gap = 12,
  } = opts;
  box.style.overflowY = "auto";
  box.scrollTo = ((o: ScrollToOptions) => {
    if (typeof o?.top === "number") box.scrollTop = o.top;
  }) as typeof box.scrollTo;

  const header = box.querySelector<HTMLElement>("[data-comments-header]");
  if (header && headerH > 0) {
    vi.spyOn(header, "offsetHeight", "get").mockReturnValue(headerH);
  }
  const outlet = box.querySelector<HTMLElement>("[data-oa-action-outlet]");
  if (outlet && outletH > 0) {
    vi.spyOn(outlet, "offsetHeight", "get").mockReturnValue(outletH);
  }

  const rect = (top: number, height: number): DOMRect =>
    ({
      top,
      bottom: top + height,
      left: 0,
      right: 340,
      width: 340,
      height,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;

  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this === box) {
        return rect(
          0,
          typeof viewportH === "function" ? viewportH() : viewportH,
        );
      }
      const cards = [
        ...box.querySelectorAll("[data-thread], [data-suggestion-card]"),
      ];
      let y = headerH + composerH;
      for (const card of cards) {
        const rows = [
          ...card.querySelectorAll("[data-comment], [data-comment-id]"),
        ];
        // Deduplicate nodes matching both attributes.
        const uniqueRows = [...new Set(rows)];
        const hasComposer = card.querySelector("[data-oa-composer]") !== null;
        const rowsHeight = uniqueRows.length * (rowH + 8);
        const height = Math.max(
          cardH,
          rowsHeight + (hasComposer ? 56 : 0) + 32,
        );
        if (this === card) return rect(y - box.scrollTop, height);
        const rowIdx = uniqueRows.indexOf(this);
        if (rowIdx >= 0) {
          const rowTop = y + 24 + rowIdx * (rowH + 8);
          return rect(rowTop - box.scrollTop, rowH);
        }
        if (card.contains(this)) {
          const innerTop = y + 24 + rowsHeight;
          return rect(innerTop - box.scrollTop, 40);
        }
        y += height + gap;
      }
      return rect(headerH - box.scrollTop, 40);
    },
  );
}

function expectInView(
  box: HTMLElement,
  el: HTMLElement,
  headerH = 0,
  outletH = 0,
) {
  const b = box.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  expect(r.top).toBeGreaterThanOrEqual(b.top + headerH - 0.5);
  expect(r.bottom).toBeLessThanOrEqual(b.bottom - outletH + 0.5);
}

type HarnessControls = {
  setPositions: (next: Positions) => void;
  setDraft: (next: Draft) => void;
};

function makeHarness({
  artifactId,
  flat = false,
  initialPositions = new Map<string, FramePosition>(),
  initialDraft = null as Draft,
  docSuggestions = null as DocSuggestionsContextValue | null,
}: {
  artifactId: string;
  flat?: boolean;
  initialPositions?: Positions;
  initialDraft?: Draft;
  docSuggestions?: DocSuggestionsContextValue | null;
}) {
  const controls: HarnessControls = {
    setPositions: () => {},
    setDraft: () => {},
  };

  function Inner() {
    const q = useThreads(artifactId, true, false);
    const threads = q.data?.threads ?? [];
    const live = useLiveReplies(artifactId, q.data?.threads, !q.isFetching);
    const [positions, setPositions] = useState<Positions>(initialPositions);
    const [draft, setDraft] = useState<Draft>(initialDraft);
    const [active, setActive] = useState<string | null>(null);
    const [showResolved, setShowResolved] = useState(false);
    const [asksOnly, setAsksOnly] = useState(false);
    const [revealed, setRevealed] = useState<{
      id: string | null;
      tick: number;
    }>({ id: null, tick: 0 });
    controls.setPositions = setPositions;
    controls.setDraft = setDraft;

    const noteOrderRev = useNoteSubmitRev();
    const { ordered, orphans } = useMemo(() => {
      void noteOrderRev;
      return arrange(threads, positions);
    }, [threads, positions, noteOrderRev]);

    const api: CommentsApi = {
      enabled: true,
      canComment: true,
      canMention: false,
      canShare: false,
      capped: false,
      guest: false,
      outsider: false,
      artifactId,
      version: 1,
      pinFormat: null,
      contentHash: null,
      mode: "select",
      pinChosen: false,
      imageAlwaysPin: false,
      setMode: () => {},
      older: false,
      open: threads.filter((t) => t.status === "open").length,
      listedOpen: threads.filter((t) => t.status === "open").length,
      loading: q.isPending,
      error: q.error,
      refetch: () => {},
      threads,
      live,
      ordered,
      orphans,
      positions,
      active,
      select: (id) => setActive(id),
      reveal: (id) => {
        setActive(id);
        setRevealed((r) => ({ id, tick: r.tick + 1 }));
      },
      revealed,
      revealDone: { current: 0 },
      draft,
      pinBeside: null,
      cancelDraft: () => setDraft(null),
      draftSeed: null,
      reopenDraft: () => {},
      setDraftDirty: () => {},
      draftText: { current: "" },
      setDraftText: () => {},
      showResolved,
      setShowResolved,
      view: "comments",
      setView: () => {},
      decisions: [],
      openDecision: null,
      setOpenDecision: () => {},
      guestName: "",
      setGuestName: () => {},
      onSelect: () => {},
      onPositions: () => {},
      onOpen: () => {},
      onPin: () => {},
      onBoardPin: () => {},
      onEscape: () => {},
      hasSelection: false,
      onSelection: () => {},
      commentOnSelection: () => {},
      dropDraft: () => {},
      onAway: () => {},
      resync: () => {},
    };

    const body = (
      <CommentsBody
        heading={!flat}
        flat={flat}
        asksOnly={asksOnly}
        setAsksOnly={setAsksOnly}
      />
    );
    const wrapped = (
      <CommentsProvider value={api}>
        {docSuggestions ? (
          <DocSuggestionsProvider value={docSuggestions}>
            {body}
          </DocSuggestionsProvider>
        ) : (
          body
        )}
      </CommentsProvider>
    );

    return flat ? (
      <div
        data-testid="mobile-sheet"
        style={{
          width: 390,
          height: 320,
          display: "flex",
          flexDirection: "column",
        }}
      >
        {wrapped}
      </div>
    ) : (
      <aside
        aria-label="Comments"
        data-testid="side-panel"
        style={{ overflowY: "auto", height: 320 }}
      >
        {wrapped}
      </aside>
    );
  }

  return { Inner, controls };
}

beforeEach(() => {
  resetNoteSubmitSeqs();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === "(min-width: 960px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
});

afterEach(() => {
  resetNoteSubmitSeqs();
  vi.restoreAllMocks();
});

describe("#6058 scroll submitted comments & threads into view", () => {
  it("scrolls a newly submitted whole-page note into view even when scrolled down or below a short viewport", async () => {
    const artId = "art-note-scroll-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Existing note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Existing note 2", "2026-12-28T10:05:00Z"),
      noteThread("n-3", "Existing note 3", "2026-12-28T10:10:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = noteThread("srv-note-1", body, "2026-12-28T11:00:00Z");
        serverThreads = [created, ...serverThreads];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({ artifactId: artId, flat: false });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Existing note 1");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 220,
      headerH: 44,
      composerH: 140,
      cardH: 100,
    });

    // User scrolled way down past older notes before submitting.
    scroller.scrollTop = 360;
    fireEvent.scroll(scroller);

    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Brand new page note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    // Optimistic card renders at top of notes and immediately scrolls into view.
    await screen.findByText("Brand new page note");
    const tmpCard = container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpCard).not.toBeNull();
    expectInView(scroller, tmpCard, 44);

    // Server settles: real id replaces tmp id and stays cleanly in view.
    await act(async () => {
      postGate.resolve();
    });
    const realCard = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-note-1"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realCard, 44);
  });

  it("recovers scrollTop to 0 when submitting a whole-page note from scrollTop=80 and both composer and card fit (#5281 / #6058)", async () => {
    const artId = "art-note-recover-top-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Seeded note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Seeded note 2", "2026-12-28T10:05:00Z"),
      noteThread("n-3", "Seeded note 3", "2026-12-28T10:10:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = noteThread(
          "srv-note-top",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [created, ...serverThreads];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({ artifactId: artId, flat: false });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Seeded note 1");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 700,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });

    // Scrolled to 80px so the new card would already sit within viewport at scrollTop=80,
    // yet whole-page note submit must still recover scrollTop to 0 (#5281).
    scroller.scrollTop = 80;
    fireEvent.scroll(scroller);

    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Recover to top note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    await screen.findByText("Recover to top note");
    const tmpCard = container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpCard).not.toBeNull();
    expect(scroller.scrollTop).toBe(0);
    expectInView(scroller, tmpCard, 44);

    await act(async () => {
      postGate.resolve();
    });
    const realCard = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-note-top"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expect(scroller.scrollTop).toBe(0);
    expectInView(scroller, realCard, 44);
  });

  it("avoids 80 -> 0 -> 80 scrollTop thrashing on an ultra-short viewport and still reconciles to 0 if the viewport grows before settle (#6058 R4)", async () => {
    const artId = "art-note-short-no-thrash-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Seeded note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Seeded note 2", "2026-12-28T10:05:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = noteThread(
          "srv-short-reconcile",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [created, ...serverThreads];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({ artifactId: artId, flat: false });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Seeded note 1");
    const scroller = screen.getByTestId("side-panel");
    // Ultra-short viewport: header(44) + composer(156) + card(100) = 300px;
    // viewportH = 220px means the first card's bottom sits at 300 -> needs scrollTop = 80.
    let viewportH = 220;
    installScrollerLayout(scroller, {
      viewportH: () => viewportH,
      headerH: 44,
      composerH: 156,
      cardH: 100,
    });

    // Record every scrollTop mutation and scrollTo call during optimistic submit.
    let currentScrollTop = 80;
    const writes: number[] = [];
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (v: number) => {
        writes.push(v);
        currentScrollTop = v;
      },
    });
    const scrollToSpy = vi.fn((o: ScrollToOptions) => {
      if (typeof o?.top === "number") scroller.scrollTop = o.top;
    });
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;
    fireEvent.scroll(scroller);
    writes.length = 0;
    scrollToSpy.mockClear();

    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Ultra-short note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    await screen.findByText("Ultra-short note");
    const tmpCard = container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpCard).not.toBeNull();
    // Exact desired scrollTop is already 80: ZERO 80 -> 0 -> 80 thrash writes!
    expect(writes).toEqual([]);
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(80);
    expectInView(scroller, tmpCard, 44);
    expect(getSubmitScrollTarget(artId)).not.toBeNull();

    // Now the viewport grows before POST settles -> on settlement, submitScroll
    // is still alive and recovers cleanly to scrollTop = 0!
    viewportH = 700;
    await act(async () => {
      postGate.resolve();
    });
    const realCard = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-short-reconcile"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expect(scroller.scrollTop).toBe(0);
    expect(writes.length).toBeGreaterThanOrEqual(1);
    expect(writes.every((v) => v === 0)).toBe(true);
    expectInView(scroller, realCard, 44);
  });

  it("scrolls a newly submitted anchored thread into view optimistically, across server reconciliation, and when frame positions arrive", async () => {
    const artId = "art-anchor-scroll-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Page note above", "2026-12-28T10:00:00Z"),
      textThread("p-1", "First section", "Placed 1", "2026-12-28T09:00:00Z"),
      textThread("p-2", "Second section", "Placed 2", "2026-12-28T09:10:00Z"),
      textThread("p-3", "Third section", "Placed 3", "2026-12-28T09:20:00Z"),
      textThread("p-4", "Fourth section", "Placed 4", "2026-12-28T09:30:00Z"),
    ];
    const initialPositions = new Map<string, FramePosition>([
      ["p-1", { state: "exact", top: 100 }],
      ["p-2", { state: "exact", top: 200 }],
      ["p-3", { state: "exact", top: 300 }],
      ["p-4", { state: "exact", top: 400 }],
    ]);
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-1",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-28T09:45:00Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Tall suggestion card above anchored threads",
          from: 1,
          to: 40,
        },
      ],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "u1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };

    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = textThread(
          "srv-anchor-1",
          "Target quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner, controls } = makeHarness({
      artifactId: artId,
      flat: false,
      initialPositions,
      initialDraft: {
        anchor: {
          kind: "text",
          exact: "Target quote",
          prefix: "",
          suffix: "",
        },
        version: 1,
      },
      docSuggestions,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Placed 4");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 300,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });
    expect(scroller.scrollTop).toBe(0);

    // Submit new anchored thread from NewThread composer.
    const box = screen.getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Anchored comment body" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    // 1. Optimistic card appears in unplaced (below note, suggestion, and 4 placed cards)
    // and is immediately scrolled into view instead of disappearing off the bottom.
    await screen.findByText("Anchored comment body");
    const tmpCard = container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpCard).not.toBeNull();
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expectInView(scroller, tmpCard, 44);

    // 2. Server responds: tmp id swaps to srv-anchor-1, stays in view.
    await act(async () => {
      postGate.resolve();
    });
    const realCard = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-anchor-1"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realCard, 44);
    const scrollBeforePos = scroller.scrollTop;

    // 3. Frame reports position (top: 150) -> moves up into placed between p-1 and p-2.
    // Scroller follows it into its document-order position so it stays visible!
    await act(async () => {
      controls.setPositions(
        new Map([
          ...initialPositions,
          ["srv-anchor-1", { state: "exact", top: 150 }],
        ]),
      );
    });
    const orderedIds = [...container.querySelectorAll("[data-thread]")].map(
      (el) => el.getAttribute("data-thread"),
    );
    expect(orderedIds).toEqual([
      "n-1",
      "p-1",
      "srv-anchor-1",
      "p-2",
      "p-3",
      "p-4",
    ]);
    const movedCard = container.querySelector(
      '[data-thread="srv-anchor-1"]',
    ) as HTMLElement;
    expect(scroller.scrollTop).toBeLessThan(scrollBeforePos);
    expectInView(scroller, movedCard, 44);

    // 4. Subsequent manual user scroll + later position update does NOT yank scroll back.
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await act(async () => {
      controls.setPositions(
        new Map([
          ...initialPositions,
          ["srv-anchor-1", { state: "exact", top: 155 }],
        ]),
      );
    });
    expect(scroller.scrollTop).toBe(0);
  });

  it("scrolls a submitted reply into view when its thread jumps to newest-first and does not fight useKeepScroll or show a New reply pill", async () => {
    const artId = "art-reply-scroll-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-newest", "Newest note", "2026-12-28T10:40:00Z"),
      noteThread("n-3", "Note 3", "2026-12-28T10:30:00Z"),
      noteThread("n-2", "Note 2", "2026-12-28T10:20:00Z"),
      noteThread("n-oldest", "Oldest note", "2026-12-28T10:00:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentReplies(artId, "n-oldest")}`,
        async ({ request }) => {
          const { body } = (await request.json()) as { body: string };
          await postGate.promise;
          const created = mine("c-reply-srv", body, "2026-12-28T12:00:00Z");
          serverThreads = serverThreads.map((t) =>
            t.id === "n-oldest"
              ? { ...t, comments: [...t.comments, created] }
              : t,
          );
          return HttpResponse.json(created, { status: 201 });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({ artifactId: artId, flat: false });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Oldest note");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 260,
      headerH: 44,
      composerH: 120,
      cardH: 110,
      rowH: 40,
    });

    // Scroll down to n-oldest at the bottom of the notes list.
    scroller.scrollTop = 380;
    fireEvent.scroll(scroller);

    const oldestCard = container.querySelector(
      '[data-thread="n-oldest"]',
    ) as HTMLElement;
    fireEvent.click(within(oldestCard).getByRole("button", { name: "Reply" }));
    const replyBox = await within(oldestCard).findByRole("textbox", {
      name: "Reply",
    });
    fireEvent.change(replyBox, { target: { value: "My fresh reply" } });
    fireEvent.click(within(oldestCard).getByRole("button", { name: "Reply" }));

    // n-oldest jumps to the top of notes; scroller follows the new optimistic reply into view!
    await screen.findByText("My fresh reply");
    const idsAfterOptimistic = [
      ...container.querySelectorAll("[data-thread]"),
    ].map((el) => el.getAttribute("data-thread"));
    expect(idsAfterOptimistic[0]).toBe("n-oldest");
    const tmpReply = container.querySelector(
      '[data-comment^="tmp-"]',
    ) as HTMLElement;
    expect(tmpReply).not.toBeNull();
    expectInView(scroller, tmpReply, 44);
    expect(screen.queryByRole("button", { name: "New reply" })).toBeNull();

    // Server settles: real reply stays in view and no false New reply pill appears.
    await act(async () => {
      postGate.resolve();
    });
    const realReply = (await waitFor(() => {
      const el = container.querySelector(
        '[data-comment="c-reply-srv"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realReply, 44);
    expect(screen.queryByRole("button", { name: "New reply" })).toBeNull();
  });

  it("scrolls SuggestionCard replies into view without touching window scroll", async () => {
    const artId = "art-sug-scroll-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Note 2", "2026-12-28T10:05:00Z"),
      noteThread("n-3", "Note 3", "2026-12-28T10:10:00Z"),
    ];
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-bottom",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-28T10:15:00Z",
          kind: "replace",
          deletedText: "old",
          insertedText: "new",
          from: 10,
          to: 13,
        },
      ],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "u1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created: CommentThread = {
          id: "srv-sug-thread",
          anchor: { kind: "note", suggestionId: "s-bottom" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-28T11:00:00Z",
          comments: [mine("c-sug-srv", body, "2026-12-28T11:00:00Z")],
        };
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({
      artifactId: artId,
      flat: false,
      docSuggestions,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Note 1");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 260,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });
    const winScroll = vi.spyOn(window, "scrollTo");

    const input = screen.getByRole("textbox", {
      name: "Reply to Sam's suggestion",
    });
    fireEvent.change(input, { target: { value: "Looks good to me" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await screen.findByText("Looks good to me");
    const tmpReply = container.querySelector(
      '[data-comment-id^="tmp-"]',
    ) as HTMLElement;
    expect(tmpReply).not.toBeNull();
    expectInView(scroller, tmpReply, 44);
    expect(winScroll).not.toHaveBeenCalled();

    await act(async () => {
      postGate.resolve();
    });
    const realReply = (await waitFor(() => {
      const el = container.querySelector(
        '[data-comment-id="c-sug-srv"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realReply, 44);
  });

  it("works in mobile flat sheet layout (390px) for new anchored threads and cancels late position scroll after manual user scroll", async () => {
    const artId = "art-flat-scroll-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Flat note 1", "2026-12-28T10:00:00Z"),
      textThread("p-1", "Intro", "Flat placed 1", "2026-12-28T09:00:00Z"),
      textThread("p-2", "Body", "Flat placed 2", "2026-12-28T09:10:00Z"),
      textThread("p-3", "Outro", "Flat placed 3", "2026-12-28T09:20:00Z"),
    ];
    const initialPositions = new Map<string, FramePosition>([
      ["p-1", { state: "exact", top: 100 }],
      ["p-2", { state: "exact", top: 200 }],
      ["p-3", { state: "exact", top: 300 }],
    ]);
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = textThread(
          "srv-flat-1",
          "Mobile quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner, controls } = makeHarness({
      artifactId: artId,
      flat: true,
      initialPositions,
      initialDraft: {
        anchor: {
          kind: "text",
          exact: "Mobile quote",
          prefix: "",
          suffix: "",
        },
        version: 1,
      },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Flat placed 3");
    const shelfScroller = container.querySelector(
      ".shelf-threads",
    ) as HTMLElement;
    expect(shelfScroller).not.toBeNull();
    installScrollerLayout(shelfScroller, {
      viewportH: 240,
      headerH: 0,
      composerH: 100,
      cardH: 100,
    });

    const box = screen.getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Mobile anchored comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    // Optimistic card scrolls into view inside `.shelf-threads`.
    await screen.findByText("Mobile anchored comment");
    const tmpCard = container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpCard).not.toBeNull();
    expect(shelfScroller.scrollTop).toBeGreaterThan(0);
    expectInView(shelfScroller, tmpCard, 0);

    // Server settles.
    await act(async () => {
      postGate.resolve();
    });
    const realCard = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-flat-1"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(shelfScroller, realCard, 0);

    // User manually scrolls to top BEFORE frame position arrives -> cancels pending follow.
    shelfScroller.scrollTop = 0;
    fireEvent.scroll(shelfScroller);
    await act(async () => {
      controls.setPositions(
        new Map([
          ...initialPositions,
          ["srv-flat-1", { state: "exact", top: 150 }],
        ]),
      );
    });
    expect(shelfScroller.scrollTop).toBe(0);
  });

  it("keeps external live-reply anchor preservation working after a user submit finishes", async () => {
    const artId = "art-keep-scroll-after-submit-6058";
    let serverThreads: CommentThread[] = [
      textThread("p-1", "Top", "Top placed", "2026-12-28T09:00:00Z"),
      textThread("p-2", "Bottom", "Bottom placed", "2026-12-28T09:10:00Z"),
    ];
    const positions = new Map<string, FramePosition>([
      ["p-1", { state: "exact", top: 100 }],
      ["p-2", { state: "exact", top: 200 }],
    ]);
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.commentReplies(artId, "p-2")}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        const created = mine("c-p2-me", body, "2026-12-28T11:00:00Z");
        serverThreads = serverThreads.map((t) =>
          t.id === "p-2" ? { ...t, comments: [...t.comments, created] } : t,
        );
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({
      artifactId: artId,
      flat: false,
      initialPositions: positions,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Bottom placed");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 200,
      headerH: 44,
      composerH: 120,
      // Make p-2 the first visible comment even at the minimum submit scroll.
      // Its predecessor still grows to 176px when the external replies arrive.
      cardH: 152,
      rowH: 40,
    });

    // Reply in p-2 (below the fold) -> scrolls reply into view and settles.
    const p2Card = container.querySelector(
      '[data-thread="p-2"]',
    ) as HTMLElement;
    fireEvent.click(within(p2Card).getByRole("button", { name: "Reply" }));
    const replyBox = await within(p2Card).findByRole("textbox", {
      name: "Reply",
    });
    fireEvent.change(replyBox, { target: { value: "Reply in p-2" } });
    fireEvent.click(within(p2Card).getByRole("button", { name: "Reply" }));

    const settledReply = (await waitFor(() => {
      const el = container.querySelector(
        '[data-comment="c-p2-me"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, settledReply, 44);
    const scrollAfterSettle = scroller.scrollTop;
    expect(scrollAfterSettle).toBeGreaterThan(0);
    const first = container.querySelector(
      '[data-comment="c-p-1"]',
    ) as HTMLElement;
    expect(first.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      scroller.getBoundingClientRect().top,
    );

    // Now another user replies in p-1 ABOVE p-2: useKeepScroll preserves p-2's position!
    serverThreads = serverThreads.map((t) =>
      t.id === "p-1"
        ? {
            ...t,
            comments: [
              ...t.comments,
              other("c-p1-ext-1", "External reply 1", "2026-12-28T11:05:00Z"),
              other("c-p1-ext-2", "External reply 2", "2026-12-28T11:06:00Z"),
            ],
          }
        : t,
    );
    await act(async () => {
      await qc.invalidateQueries({ queryKey: commentsKey(artId) });
    });
    await screen.findByText("External reply 2");
    expect(scroller.scrollTop).toBeGreaterThan(scrollAfterSettle);
    expectInView(scroller, settledReply, 44);
  });

  it("does not let a delayed programmatic scroll event after no-op reconciliation cancel frame position follow (#6058 P1)", async () => {
    const artId = "art-delayed-scroll-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Page note", "2026-12-28T10:00:00Z"),
      textThread("p-1", "Sec 1", "Placed 1", "2026-12-28T09:00:00Z"),
      textThread("p-2", "Sec 2", "Placed 2", "2026-12-28T09:10:00Z"),
      textThread("p-3", "Sec 3", "Placed 3", "2026-12-28T09:20:00Z"),
      textThread("p-4", "Sec 4", "Placed 4", "2026-12-28T09:30:00Z"),
    ];
    const initialPositions = new Map<string, FramePosition>([
      ["p-1", { state: "exact", top: 100 }],
      ["p-2", { state: "exact", top: 200 }],
      ["p-3", { state: "exact", top: 300 }],
      ["p-4", { state: "exact", top: 400 }],
    ]);
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = textThread(
          "srv-delayed-1",
          "Delayed quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner, controls } = makeHarness({
      artifactId: artId,
      flat: false,
      initialPositions,
      initialDraft: {
        anchor: {
          kind: "text",
          exact: "Delayed quote",
          prefix: "",
          suffix: "",
        },
        version: 1,
      },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Placed 4");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 260,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });

    // 1. Submit anchored thread -> optimistic scroll moves scroller down to Y.
    const box = screen.getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Delayed race comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("Delayed race comment");
    const yAfterOptimistic = scroller.scrollTop;
    expect(yAfterOptimistic).toBeGreaterThan(0);

    // 2. Server settles BEFORE browser fires the async scroll event for Y.
    // Reconciliation is a no-op on scrollTop (still at Y).
    await act(async () => {
      postGate.resolve();
    });
    await waitFor(() =>
      expect(
        container.querySelector('[data-thread="srv-delayed-1"]'),
      ).not.toBeNull(),
    );
    expect(scroller.scrollTop).toBe(yAfterOptimistic);

    // 3. Browser NOW delivers the delayed async scroll event for Y!
    // Must be recognized as programmatic, NOT manual user scroll.
    fireEvent.scroll(scroller);

    // 4. Frame onPositions arrives placing srv-delayed-1 near the top (between p-1 and p-2).
    // Scroller MUST still follow it cleanly into view!
    await act(async () => {
      controls.setPositions(
        new Map([
          ...initialPositions,
          ["srv-delayed-1", { state: "exact", top: 150 }],
        ]),
      );
    });
    const movedCard = container.querySelector(
      '[data-thread="srv-delayed-1"]',
    ) as HTMLElement;
    expect(scroller.scrollTop).toBeLessThan(yAfterOptimistic);
    expectInView(scroller, movedCard, 44);
  });

  it("keeps a pending reply at index 0 and scrolled into view when the server clock is ahead of the client clock (#6058 P2)", async () => {
    const artId = "art-clock-skew-reply-6058";
    const postGate = deferred<void>();
    // Server timestamps are far ahead of Date.now() (2035) to simulate client behind server clock.
    let serverThreads: CommentThread[] = [
      noteThread("n-newest", "Server future note", "2035-01-01T10:40:00Z"),
      noteThread("n-2", "Middle future note", "2035-01-01T10:20:00Z"),
      noteThread("n-oldest", "Oldest future note", "2035-01-01T10:00:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentReplies(artId, "n-oldest")}`,
        async ({ request }) => {
          const { body } = (await request.json()) as { body: string };
          await postGate.promise;
          const created = mine("c-skew-srv", body, "2035-01-01T12:00:00Z");
          serverThreads = serverThreads.map((t) =>
            t.id === "n-oldest"
              ? { ...t, comments: [...t.comments, created] }
              : t,
          );
          return HttpResponse.json(created, { status: 201 });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({ artifactId: artId, flat: false });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Oldest future note");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 240,
      headerH: 44,
      composerH: 120,
      cardH: 110,
      rowH: 40,
    });
    scroller.scrollTop = 320;
    fireEvent.scroll(scroller);

    const oldestCard = container.querySelector(
      '[data-thread="n-oldest"]',
    ) as HTMLElement;
    fireEvent.click(within(oldestCard).getByRole("button", { name: "Reply" }));
    const replyBox = await within(oldestCard).findByRole("textbox", {
      name: "Reply",
    });
    fireEvent.change(replyBox, { target: { value: "Clock skewed reply" } });
    fireEvent.click(within(oldestCard).getByRole("button", { name: "Reply" }));

    // Even while client clock << server clock, pending reply MUST sort n-oldest first and scroll it into view!
    await screen.findByText("Clock skewed reply");
    const ids = [...container.querySelectorAll("[data-thread]")].map((el) =>
      el.getAttribute("data-thread"),
    );
    expect(ids[0]).toBe("n-oldest");
    const tmpReply = container.querySelector(
      '[data-comment^="tmp-"]',
    ) as HTMLElement;
    expectInView(scroller, tmpReply, 44);

    await act(async () => {
      postGate.resolve();
    });
    const realReply = (await waitFor(() => {
      const el = container.querySelector(
        '[data-comment="c-skew-srv"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realReply, 44);
  });

  it("clears submit-scroll on navigation unmount so a revisit after late settle does not auto-scroll (#6058 P2)", async () => {
    const baseArtifact = fixtures.artifacts[0] as ArtifactSummary;
    const artId = "art-nav-unmount-6058";
    const artifact: ArtifactSummary = {
      ...baseArtifact,
      id: artId,
      comments: true,
      can: {
        readComments: true,
        comment: true,
        edit: true,
        share: true,
        setVisibility: true,
        delete: true,
        transfer: true,
        move: true,
        dataWrite: true,
      },
    };
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Existing 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Existing 2", "2026-12-28T10:05:00Z"),
      textThread("p-1", "Sec 1", "Placed 1", "2026-12-28T09:00:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = textThread(
          "srv-nav-1",
          "Nav quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    function ControllerView({ openDraft }: { openDraft: boolean }) {
      const api = useCommentsController({
        artifact,
        version: 1,
        pinned: false,
        authed: true,
        getBridge: () => null,
        openSurface: () => {},
      });
      const seeded = useRef(false);
      if (openDraft && !seeded.current && !api.draft) {
        seeded.current = true;
        queueMicrotask(() =>
          api.onSelect({
            kind: "text",
            exact: "Nav quote",
            prefix: "",
            suffix: "",
          }),
        );
      }
      return (
        <CommentsProvider value={api}>
          <aside
            aria-label="Comments"
            data-testid="nav-panel"
            style={{ overflowY: "auto", height: 220 }}
          >
            <CommentsBody />
          </aside>
        </CommentsProvider>
      );
    }

    // Visit 1: submit an anchored comment while POST is in flight, then navigate away (unmount).
    const v1 = render(
      <QueryClientProvider client={qc}>
        <ControllerView openDraft />
      </QueryClientProvider>,
    );
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Left before settle" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("Left before settle");

    // Navigate away while POST is still pending.
    v1.unmount();

    // POST settles while user is away on another page.
    await act(async () => {
      postGate.resolve();
    });
    await waitFor(() =>
      expect(
        qc
          .getQueryData<{ threads: CommentThread[] }>(commentsKey(artId))
          ?.threads.some((t) => t.id === "srv-nav-1"),
      ).toBe(true),
    );

    // Visit 2: return to Artifact A -> scrollTop must stay at 0 (no stale auto-scroll!).
    render(
      <QueryClientProvider client={qc}>
        <ControllerView openDraft={false} />
      </QueryClientProvider>,
    );
    const revisitScroller = await screen.findByTestId("nav-panel");
    installScrollerLayout(revisitScroller, {
      viewportH: 220,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });
    await screen.findByText("Left before settle");
    expect(revisitScroller.scrollTop).toBe(0);
  });

  it("switches hiding filters, scrolls new pin into view, and rolls back on error when submitted from PinBeside (#6058 P2)", async () => {
    const artId = "art-pin-beside-6058";
    const failGate = deferred<void>();
    const okGate = deferred<void>();
    let postNum = 0;
    let serverThreads: CommentThread[] = [
      {
        ...noteThread("n-res", "Resolved note", "2026-12-28T09:00:00Z"),
        status: "resolved",
      },
      noteThread("n-1", "Open note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Open note 2", "2026-12-28T10:05:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.filter((t) => t.status === "open").length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const idx = ++postNum;
        const { body } = (await request.json()) as { body: string };
        if (idx === 1) {
          await failGate.promise;
          return HttpResponse.json(
            { error: { code: "internal_error", message: "Boom" } },
            { status: 500 },
          );
        }
        await okGate.promise;
        const created: CommentThread = {
          id: "srv-pin-beside",
          anchor: {
            kind: "pin",
            version: 1,
            x: 0.4,
            y: 0.5,
            contentHash: "h1",
          },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-28T11:00:00Z",
          comments: [mine("c-pin-beside", body, "2026-12-28T11:00:00Z")],
        };
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const frame = document.createElement("div");
    Object.defineProperty(frame, "clientWidth", { value: 900 });
    Object.defineProperty(frame, "clientHeight", { value: 600 });

    function PinBesideHarness() {
      const q = useThreads(artId, true, false);
      const threads = q.data?.threads ?? [];
      const live = useLiveReplies(artId, q.data?.threads, !q.isFetching);
      const [showResolved, setShowResolved] = useState(false);
      const [asksOnly, setAsksOnly] = useState(false);
      const [draft, setDraft] = useState<Draft>({
        pin: { x: 0.4, y: 0.5 },
      });
      const [draftSeed, setDraftSeed] =
        useState<CommentsApi["draftSeed"]>(null);
      const noteOrderRev = useNoteSubmitRev();
      const { ordered, orphans } = useMemo(() => {
        void noteOrderRev;
        return arrange(threads, new Map());
      }, [threads, noteOrderRev]);
      const api: CommentsApi = {
        enabled: true,
        canComment: true,
        canMention: false,
        canShare: false,
        capped: false,
        guest: false,
        outsider: false,
        artifactId: artId,
        version: 1,
        pinFormat: "image",
        contentHash: "h1",
        mode: "pin",
        pinChosen: false,
        imageAlwaysPin: true,
        setMode: () => {},
        older: false,
        open: threads.filter((t) => t.status === "open").length,
        listedOpen: threads.filter((t) => t.status === "open").length,
        loading: q.isPending,
        error: q.error,
        refetch: () => {},
        threads,
        live,
        ordered,
        orphans,
        positions: new Map(),
        active: null,
        select: () => {},
        reveal: () => {},
        revealed: { id: null, tick: 0 },
        revealDone: { current: 0 },
        draft,
        pinBeside: draft ? { x: 200, y: 200 } : null,
        cancelDraft: () => setDraft(null),
        draftSeed,
        reopenDraft: (d, lost) => {
          setDraft(d);
          setDraftSeed(lost);
        },
        setDraftDirty: () => {},
        draftText: { current: "" },
        setDraftText: () => {},
        showResolved,
        setShowResolved,
        view: "comments",
        setView: () => {},
        decisions: [],
        openDecision: null,
        setOpenDecision: () => {},
        guestName: "",
        setGuestName: () => {},
        onSelect: () => {},
        onPositions: () => {},
        onOpen: () => {},
        onPin: () => {},
        onBoardPin: () => {},
        onEscape: () => {},
        hasSelection: false,
        onSelection: () => {},
        commentOnSelection: () => {},
        dropDraft: () => {},
        onAway: () => {},
        resync: () => {},
      };
      return (
        <CommentsProvider value={api}>
          <PinBeside frame={frame} />
          <div
            style={{
              width: 390,
              height: 240,
              display: "flex",
              flexDirection: "column",
            }}
          >
            <CommentsBody
              heading={false}
              flat
              asksOnly={asksOnly}
              setAsksOnly={setAsksOnly}
            />
          </div>
        </CommentsProvider>
      );
    }

    const { container } = render(
      <QueryClientProvider client={qc}>
        <PinBesideHarness />
      </QueryClientProvider>,
    );
    const resolvedBtn = await screen.findByRole("button", {
      name: /^Resolved/,
    });
    const allBtn = screen.getByRole("button", { name: /^All/ });
    const shelfScroller = container.querySelector(
      ".shelf-threads",
    ) as HTMLElement;
    installScrollerLayout(shelfScroller, {
      viewportH: 200,
      headerH: 0,
      composerH: 100,
      cardH: 100,
    });

    // Switch to Resolved filter, then submit from PinBeside -> switches to All and rolls back on failure.
    fireEvent.click(resolvedBtn);
    expect(resolvedBtn).toHaveAttribute("aria-pressed", "true");
    const beside = container.querySelector("[data-pin-beside]") as HTMLElement;
    const box1 = within(beside).getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box1, { target: { value: "Pin beside comment" } });
    fireEvent.click(within(beside).getByRole("button", { name: "Comment" }));

    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));
    const tmpPin = container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpPin).not.toBeNull();
    expectInView(shelfScroller, tmpPin, 0);

    // First POST fails -> filter rolls back to Resolved and PinBeside reopens with draft.
    await act(async () => {
      failGate.resolve();
    });
    await waitFor(() =>
      expect(resolvedBtn).toHaveAttribute("aria-pressed", "true"),
    );

    // Retry submit from reopened PinBeside -> switches to All, scrolls into view, and settles cleanly.
    const reopenedBeside = await waitFor(() => {
      const el = container.querySelector(
        "[data-pin-beside]",
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    });
    fireEvent.click(
      within(reopenedBeside as HTMLElement).getByRole("button", {
        name: "Comment",
      }),
    );
    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));
    await act(async () => {
      okGate.resolve();
    });
    const realPin = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-pin-beside"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(shelfScroller, realPin, 0);
  });

  it("scrolls subsequent replies on an existing SuggestionCard discussion into view (#6058 P2)", async () => {
    const artId = "art-sug-followup-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Note 2", "2026-12-28T10:05:00Z"),
      {
        id: "t-sug-existing",
        anchor: { kind: "note", suggestionId: "s-existing" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: "2026-12-28T10:15:00Z",
        comments: [
          other(
            "c-sug-first",
            "First suggestion reply",
            "2026-12-28T10:15:00Z",
          ),
        ],
      },
    ];
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-existing",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-28T10:12:00Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Existing suggestion",
          from: 10,
          to: 20,
        },
      ],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "u1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentReplies(artId, "t-sug-existing")}`,
        async ({ request }) => {
          const { body } = (await request.json()) as { body: string };
          await postGate.promise;
          const created = mine("c-sug-second", body, "2026-12-28T11:00:00Z");
          serverThreads = serverThreads.map((t) =>
            t.id === "t-sug-existing"
              ? { ...t, comments: [...t.comments, created] }
              : t,
          );
          return HttpResponse.json(created, { status: 201 });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({
      artifactId: artId,
      flat: false,
      docSuggestions,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("First suggestion reply");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 220,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });

    const input = screen.getByRole("textbox", {
      name: "Reply to Sam's suggestion",
    });
    fireEvent.change(input, { target: { value: "Second suggestion reply" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await screen.findByText("Second suggestion reply");
    const tmpReply = container.querySelector(
      '[data-comment-id^="tmp-"]',
    ) as HTMLElement;
    expect(tmpReply).not.toBeNull();
    expectInView(scroller, tmpReply, 44);

    await act(async () => {
      postGate.resolve();
    });
    const realReply = (await waitFor(() => {
      const el = container.querySelector(
        '[data-comment-id="c-sug-second"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realReply, 44);
  });

  it("scrolls a submitted drawing thread into view optimistically and after settle, and rolls back hiding filters on anchored NewThread failure (#6058 P2)", async () => {
    // Part A: drawing thread submission (unplaced, awaitingPosition=false)
    const drawArtId = "art-drawing-scroll-6058";
    const drawGate = deferred<void>();
    let drawThreads: CommentThread[] = [
      noteThread("n-1", "Note above drawing", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Note 2 above drawing", "2026-12-28T10:05:00Z"),
      noteThread("n-3", "Note 3 above drawing", "2026-12-28T10:10:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(drawArtId)}`, () =>
        HttpResponse.json({
          threads: drawThreads,
          open: drawThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(drawArtId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await drawGate.promise;
        const created: CommentThread = {
          id: "srv-drawing-1",
          anchor: {
            kind: "drawing",
            version: 1,
            contentHash: null,
            strokes: [
              {
                color: "amber",
                width: "medium",
                points: [
                  [0.1, 0.1],
                  [0.2, 0.2],
                ],
              },
            ],
          },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-28T11:00:00Z",
          comments: [mine("c-draw-1", body, "2026-12-28T11:00:00Z")],
        };
        drawThreads = [...drawThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner: DrawInner } = makeHarness({
      artifactId: drawArtId,
      flat: false,
    });
    function DrawTrigger() {
      const create = useCreateThread(drawArtId, false);
      return (
        <button
          type="button"
          onClick={() =>
            void create.mutateAsync({
              anchor: {
                kind: "drawing",
                version: 1,
                strokes: [
                  {
                    color: "amber",
                    width: "medium",
                    points: [
                      [0.1, 0.1],
                      [0.2, 0.2],
                    ],
                  },
                ],
              },
              body: "Drawing annotation",
            })
          }
        >
          Post drawing
        </button>
      );
    }
    const v1 = render(
      <QueryClientProvider client={qc1}>
        <DrawTrigger />
        <DrawInner />
      </QueryClientProvider>,
    );
    await screen.findByText("Note above drawing");
    const scroller = screen.getByTestId("side-panel");
    installScrollerLayout(scroller, {
      viewportH: 220,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });

    fireEvent.click(screen.getByRole("button", { name: "Post drawing" }));
    await screen.findByText("Drawing annotation");
    const tmpDraw = v1.container.querySelector(
      '[data-thread^="tmp-"]',
    ) as HTMLElement;
    expect(tmpDraw).not.toBeNull();
    expectInView(scroller, tmpDraw, 44);

    await act(async () => {
      drawGate.resolve();
    });
    const realDraw = (await waitFor(() => {
      const el = v1.container.querySelector(
        '[data-thread="srv-drawing-1"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(scroller, realDraw, 44);
    v1.unmount();

    // Part B: anchored NewThread filter rollback on error
    const failArtId = "art-anchor-rollback-6058";
    const failGate = deferred<void>();
    server.use(
      http.get(`*${R.comments(failArtId)}`, () =>
        HttpResponse.json({
          threads: [
            {
              ...noteThread("n-res", "Resolved item", "2026-12-28T09:00:00Z"),
              status: "resolved",
            },
          ],
          open: 0,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(failArtId)}`, async () => {
        await failGate.promise;
        return HttpResponse.json(
          { error: { code: "internal_error", message: "Fail" } },
          { status: 500 },
        );
      }),
    );
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner: FailInner } = makeHarness({
      artifactId: failArtId,
      flat: true,
      initialDraft: {
        anchor: {
          kind: "text",
          exact: "Failing quote",
          prefix: "",
          suffix: "",
        },
        version: 1,
      },
    });
    render(
      <QueryClientProvider client={qc2}>
        <FailInner />
      </QueryClientProvider>,
    );
    const resolvedBtn = await screen.findByRole("button", {
      name: /^Resolved/,
    });
    const allBtn = screen.getByRole("button", { name: /^All/ });
    fireEvent.click(resolvedBtn);
    expect(resolvedBtn).toHaveAttribute("aria-pressed", "true");

    const box = screen.getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Anchored fail" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));

    await act(async () => {
      failGate.resolve();
    });
    await waitFor(() =>
      expect(resolvedBtn).toHaveAttribute("aria-pressed", "true"),
    );
  });

  it("clears the floating action-row outlet when scrolling submitted comments into view in the mobile flat sheet (#6058 P2)", async () => {
    const artId = "art-flat-outlet-6058";
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Outlet note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Outlet note 2", "2026-12-28T10:05:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        const created = textThread(
          "srv-outlet-1",
          "Outlet quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarness({
      artifactId: artId,
      flat: true,
      initialDraft: {
        anchor: { kind: "text", exact: "Outlet quote", prefix: "", suffix: "" },
        version: 1,
      },
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Outlet note 1");
    const shelfScroller = container.querySelector(
      ".shelf-threads",
    ) as HTMLElement;
    // Simulate a 56px floating action outlet inside the mobile sheet scroller.
    const outlet = document.createElement("div");
    outlet.dataset.oaActionOutlet = "";
    shelfScroller.appendChild(outlet);
    installScrollerLayout(shelfScroller, {
      viewportH: 240,
      headerH: 0,
      outletH: 56,
      composerH: 100,
      cardH: 100,
    });

    const box = screen.getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Above floating outlet" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    const realCard = (await waitFor(() => {
      const el = container.querySelector(
        '[data-thread="srv-outlet-1"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    // Card's bottom must sit above the 56px outlet (<= 240 - 56 = 184).
    expectInView(shelfScroller, realCard, 0, 56);
  });

  it("ignores stale frame positions reports (with temp ID or pre-submit list) and follows real placement, while settling explicit top:null, orphan, and comments.set omission (#6058 R2 P1)", async () => {
    const baseArtifact = fixtures.artifacts[0] as ArtifactSummary;
    const makeArtifact = (id: string): ArtifactSummary => ({
      ...baseArtifact,
      id,
      comments: true,
      can: {
        readComments: true,
        comment: true,
        edit: true,
        share: true,
        setVisibility: true,
        delete: true,
        transfer: true,
        move: true,
        dataWrite: true,
      },
    });

    // Part A: stale in-flight positions (carrying tmp ID and pre-submit list) must NOT cancel awaitingPosition
    const artId = "art-stale-pos-r2-6058";
    const postGate = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-1", "Page note", "2026-12-28T10:00:00Z"),
      textThread("p-1", "Sec 1", "Placed 1", "2026-12-28T09:00:00Z"),
      textThread("p-2", "Sec 2", "Placed 2", "2026-12-28T09:10:00Z"),
      textThread("p-3", "Sec 3", "Placed 3", "2026-12-28T09:20:00Z"),
      textThread("p-4", "Sec 4", "Placed 4", "2026-12-28T09:30:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        await postGate.promise;
        const created = textThread(
          "srv-stale-pos",
          "Target quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const setCommentsCalls: { id: string }[][] = [];
    const bridge = {
      setCommentsMode: vi.fn(),
      setComments: vi.fn((list: { id: string }[]) => {
        setCommentsCalls.push(list);
      }),
      focusComment: vi.fn(),
      clearSelection: vi.fn(),
    };
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let ctrlApi!: CommentsApi;
    function StalePosHarness() {
      const api = useCommentsController({
        artifact: makeArtifact(artId),
        version: 1,
        pinned: false,
        authed: true,
        getBridge: () => bridge as never,
        openSurface: () => {},
      });
      ctrlApi = api;
      return (
        <CommentsProvider value={api}>
          <aside
            aria-label="Comments"
            data-testid="stale-panel"
            style={{ overflowY: "auto", height: 260 }}
          >
            <CommentsBody />
          </aside>
        </CommentsProvider>
      );
    }

    const v1 = render(
      <QueryClientProvider client={qc}>
        <StalePosHarness />
      </QueryClientProvider>,
    );
    await screen.findByText("Placed 4");
    const scroller = screen.getByTestId("stale-panel");
    installScrollerLayout(scroller, {
      viewportH: 260,
      headerH: 44,
      composerH: 120,
      cardH: 100,
    });
    const basePositions: (FramePosition & { id: string })[] = [
      { id: "p-1", state: "exact", top: 100 },
      { id: "p-2", state: "exact", top: 200 },
      { id: "p-3", state: "exact", top: 300 },
      { id: "p-4", state: "exact", top: 400 },
    ];
    await act(async () => {
      ctrlApi.onPositions(basePositions);
    });

    // Open text draft and submit.
    await act(async () => {
      ctrlApi.onSelect({
        kind: "text",
        exact: "Target quote",
        prefix: "",
        suffix: "",
      });
    });
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Stale positions race" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("Stale positions race");

    // Capture the optimistic temp ID sent in comments.set.
    const tmpId = await waitFor(() => {
      const ids = setCommentsCalls.at(-1)?.map((t) => t.id) ?? [];
      const tmp = ids.find((x) => x.startsWith("tmp-"));
      expect(tmp).toBeDefined();
      return tmp as string;
    });
    const scrollAfterOptimistic = scroller.scrollTop;
    expect(scrollAfterOptimistic).toBeGreaterThan(0);

    // Settle POST -> controller sends newer comments.set carrying srv-stale-pos.
    await act(async () => {
      postGate.resolve();
    });
    await waitFor(() => {
      const ids = setCommentsCalls.at(-1)?.map((t) => t.id) ?? [];
      expect(ids).toContain("srv-stale-pos");
    });

    // Deliver stale positions for the earlier optimistic list (carrying tmpId, omitting srv-stale-pos)
    // AND a stale pre-submit positions report (only basePositions).
    await act(async () => {
      ctrlApi.onPositions([
        ...basePositions,
        { id: tmpId, state: "exact", top: 150 },
      ]);
      ctrlApi.onPositions(basePositions);
    });
    // awaitingPosition MUST still be true!
    expect(getSubmitScrollTarget(artId)?.awaitingPosition).toBe(true);

    // Deliver real placement for srv-stale-pos -> moves between p-1 and p-2 and scrolls into view!
    await act(async () => {
      ctrlApi.onPositions([
        ...basePositions,
        { id: "srv-stale-pos", state: "exact", top: 150 },
      ]);
    });
    const movedCard = v1.container.querySelector(
      '[data-thread="srv-stale-pos"]',
    ) as HTMLElement;
    expect(scroller.scrollTop).toBeLessThan(scrollAfterOptimistic);
    expectInView(scroller, movedCard, 44);
    expect(getSubmitScrollTarget(artId)).toBeNull();
    v1.unmount();

    // Part B: explicit top:null and explicit orphan both settle and clear submitScroll cleanly
    for (const kind of ["top-null", "orphan"] as const) {
      resetNoteSubmitSeqs();
      const id2 = `art-explicit-${kind}-6058`;
      let threads2: CommentThread[] = [
        noteThread("n-1", "Note 1", "2026-12-28T10:00:00Z"),
        textThread("p-1", "Sec 1", "Placed 1", "2026-12-28T09:00:00Z"),
        textThread("p-2", "Sec 2", "Placed 2", "2026-12-28T09:10:00Z"),
      ];
      const srvId = `srv-${kind}`;
      server.use(
        http.get(`*${R.comments(id2)}`, () =>
          HttpResponse.json({
            threads: threads2,
            open: threads2.length,
            truncated: false,
          }),
        ),
        http.post(`*${R.comments(id2)}`, async ({ request }) => {
          const { body } = (await request.json()) as { body: string };
          const created = textThread(
            srvId,
            "Explicit quote",
            body,
            "2026-12-28T11:00:00Z",
          );
          threads2 = [...threads2, created];
          return HttpResponse.json(created, { status: 201 });
        }),
      );
      const qc2 = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      let api2!: CommentsApi;
      function ExplicitHarness() {
        const api = useCommentsController({
          artifact: makeArtifact(id2),
          version: 1,
          pinned: false,
          authed: true,
          getBridge: () => bridge as never,
          openSurface: () => {},
        });
        api2 = api;
        return (
          <CommentsProvider value={api}>
            <aside
              aria-label="Comments"
              data-testid={`panel-${kind}`}
              style={{ overflowY: "auto", height: 220 }}
            >
              <CommentsBody />
            </aside>
          </CommentsProvider>
        );
      }
      const view = render(
        <QueryClientProvider client={qc2}>
          <ExplicitHarness />
        </QueryClientProvider>,
      );
      await screen.findByText("Placed 2");
      const sc2 = screen.getByTestId(`panel-${kind}`);
      installScrollerLayout(sc2, {
        viewportH: 220,
        headerH: 44,
        composerH: 120,
        cardH: 100,
      });
      await act(async () => {
        api2.onPositions([
          { id: "p-1", state: "exact", top: 100 },
          { id: "p-2", state: "exact", top: 200 },
        ]);
        api2.onSelect({
          kind: "text",
          exact: "Explicit quote",
          prefix: "",
          suffix: "",
        });
      });
      const b2 = await screen.findByRole("textbox", { name: "Add a comment" });
      fireEvent.change(b2, { target: { value: `Explicit ${kind}` } });
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));
      await waitFor(() =>
        expect(
          view.container.querySelector(`[data-thread="${srvId}"]`),
        ).not.toBeNull(),
      );
      await act(async () => {
        api2.onPositions([
          { id: "p-1", state: "exact", top: 100 },
          { id: "p-2", state: "exact", top: 200 },
          {
            id: srvId,
            state: kind === "orphan" ? "orphan" : "exact",
            top: null,
          },
        ]);
      });
      const card = view.container.querySelector(
        `[data-thread="${srvId}"]`,
      ) as HTMLElement;
      expectInView(sc2, card, 44);
      expect(getSubmitScrollTarget(id2)).toBeNull();
      view.unmount();
    }

    // Part C: thread genuinely omitted from comments.set (notesOnly) settles awaitingPosition
    resetNoteSubmitSeqs();
    const idOmit = "art-omit-from-set-6058";
    let omitThreads: CommentThread[] = [
      noteThread("n-1", "Note 1", "2026-12-28T10:00:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(idOmit)}`, () =>
        HttpResponse.json({
          threads: omitThreads,
          open: omitThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(idOmit)}`, async ({ request }) => {
        const { body } = (await request.json()) as { body: string };
        const created = textThread(
          "srv-omitted",
          "Omitted quote",
          body,
          "2026-12-28T11:00:00Z",
        );
        omitThreads = [...omitThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );
    const qc3 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    function OmitHarness() {
      const api = useCommentsController({
        artifact: makeArtifact(idOmit),
        version: 1,
        pinned: false,
        authed: true,
        notesOnly: true,
        getBridge: () => bridge as never,
        openSurface: () => {},
      });
      const create = useCreateThread(idOmit, false);
      return (
        <CommentsProvider value={api}>
          <button
            type="button"
            onClick={() =>
              void create.mutateAsync({
                anchor: {
                  kind: "text",
                  version: 1,
                  exact: "Omitted quote",
                  prefix: "",
                  suffix: "",
                },
                body: "Omitted anchored thread",
              })
            }
          >
            Submit omitted
          </button>
        </CommentsProvider>
      );
    }
    const v3 = render(
      <QueryClientProvider client={qc3}>
        <OmitHarness />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Submit omitted" }));
    await waitFor(() =>
      expect(getSubmitScrollTarget(idOmit)?.awaitingPosition).toBe(false),
    );
    v3.unmount();
  });

  it("opens the closed Comments surface when submitting from PinBeside, switches hiding filter on mount, scrolls into view, and rolls back on failure (#6058 R2 P2)", async () => {
    const baseArtifact = fixtures.artifacts[0] as ArtifactSummary;
    const artId = "art-pin-beside-closed-6058";
    const artifact: ArtifactSummary = {
      ...baseArtifact,
      id: artId,
      format: "image",
      comments: true,
      can: {
        readComments: true,
        comment: true,
        edit: true,
        share: true,
        setVisibility: true,
        delete: true,
        transfer: true,
        move: true,
        dataWrite: true,
      },
    };
    const failGate = deferred<void>();
    const okGate = deferred<void>();
    let postNum = 0;
    let serverThreads: CommentThread[] = [
      {
        ...noteThread("n-res", "Resolved prior note", "2026-12-28T09:00:00Z"),
        status: "resolved",
      },
      noteThread("n-1", "Open note 1", "2026-12-28T10:00:00Z"),
      noteThread("n-2", "Open note 2", "2026-12-28T10:05:00Z"),
    ];
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({
          threads: serverThreads,
          open: serverThreads.filter((t) => t.status === "open").length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        const idx = ++postNum;
        const { body } = (await request.json()) as { body: string };
        if (idx === 1) {
          await failGate.promise;
          return HttpResponse.json(
            { error: { code: "internal_error", message: "Boom" } },
            { status: 500 },
          );
        }
        await okGate.promise;
        const created: CommentThread = {
          id: "srv-closed-pin",
          anchor: {
            kind: "pin",
            version: 1,
            x: 0.4,
            y: 0.5,
            contentHash: "h1",
          },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-28T11:00:00Z",
          comments: [mine("c-closed-pin", body, "2026-12-28T11:00:00Z")],
        };
        serverThreads = [...serverThreads, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const frame = document.createElement("div");
    Object.defineProperty(frame, "clientWidth", { value: 900 });
    Object.defineProperty(frame, "clientHeight", { value: 600 });

    const openSurfaceSpy = vi.fn();
    let ctrlApi!: CommentsApi;
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function ClosedPinBesideHarness() {
      const [listOpen, setListOpen] = useState(false);
      const [asksOnly, setAsksOnly] = useState(false);
      const api = useCommentsController({
        artifact,
        version: 1,
        pinned: false,
        authed: true,
        pinFormat: "image",
        contentHash: "h1",
        besideOk: true,
        getBridge: () => null,
        openSurface: () => {
          openSurfaceSpy();
          setListOpen(true);
        },
      });
      ctrlApi = api;
      return (
        <CommentsProvider value={api}>
          <PinBeside frame={frame} />
          {listOpen && (
            <div
              data-testid="opened-comments-surface"
              style={{
                width: 390,
                height: 240,
                display: "flex",
                flexDirection: "column",
              }}
            >
              <CommentsBody
                heading={false}
                flat
                asksOnly={asksOnly}
                setAsksOnly={setAsksOnly}
              />
            </div>
          )}
        </CommentsProvider>
      );
    }

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ClosedPinBesideHarness />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(ctrlApi.threads.length).toBe(3));

    // Persist hiding filter (Resolved) while Comments surface is CLOSED, then place pin.
    await act(async () => {
      ctrlApi.setShowResolved(true);
      ctrlApi.onPin({ x: 0.4, y: 0.5 }, { x: 200, y: 200 });
    });
    expect(openSurfaceSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("opened-comments-surface")).toBeNull();
    const beside = container.querySelector("[data-pin-beside]") as HTMLElement;
    expect(beside).not.toBeNull();

    // Submit from PinBeside while Comments is CLOSED -> opens surface, switches filter to All, shows & scrolls optimistic card.
    const box = within(beside).getByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Pin while closed" } });
    fireEvent.click(within(beside).getByRole("button", { name: "Comment" }));

    expect(openSurfaceSpy).toHaveBeenCalledTimes(1);
    const opened = await screen.findByTestId("opened-comments-surface");
    const shelfScroller = opened.querySelector(".shelf-threads") as HTMLElement;
    installScrollerLayout(shelfScroller, {
      viewportH: 200,
      headerH: 0,
      composerH: 100,
      cardH: 100,
    });
    const allBtn = within(opened).getByRole("button", { name: /^All/ });
    const resolvedBtn = within(opened).getByRole("button", {
      name: /^Resolved/,
    });
    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));
    expect(within(opened).getByText("Pin while closed")).toBeInTheDocument();

    // First POST fails -> rolls back filter to Resolved and reopens draft in the surface with the user's text.
    await act(async () => {
      failGate.resolve();
    });
    await waitFor(() =>
      expect(resolvedBtn).toHaveAttribute("aria-pressed", "true"),
    );
    const retryBox = await within(opened).findByRole("textbox", {
      name: "Add a comment",
    });
    expect(retryBox).toHaveValue("Pin while closed");

    // Retry submit -> switches to All, scrolls optimistic & settled pin card into view!
    fireEvent.click(within(opened).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));
    const tmpPin = opened.querySelector('[data-thread^="tmp-"]') as HTMLElement;
    expect(tmpPin).not.toBeNull();
    expectInView(shelfScroller, tmpPin, 0);

    await act(async () => {
      okGate.resolve();
    });
    const realPin = (await waitFor(() => {
      const el = opened.querySelector(
        '[data-thread="srv-closed-pin"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expectInView(shelfScroller, realPin, 0);
  });
});
