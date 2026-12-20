import type { Comment, CommentList, CommentThread } from "@oa/shared";
import { R, viewerPath } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  getConfig,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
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
import { commentsKey, useThreads } from "../src/api/comments";
import { CommentsBody } from "../src/viewer/comments/CommentsBody";
import { arrange } from "../src/viewer/comments/model";
import {
  resetNoteSubmitSeqs,
  useNoteSubmitRev,
} from "../src/viewer/comments/tempId";
import {
  type CommentsApi,
  CommentsProvider,
} from "../src/viewer/comments/useComments";
import {
  type DocSuggestionsContextValue,
  DocSuggestionsProvider,
} from "../src/viewer/doc/DocSuggestionsContext";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: { iframe: HTMLIFrameElement; url: string }) => {
      loadArtifactFrame(o.iframe, o.url);
      return {
        dispose: () => {},
        requestThumbnail: () => {},
        setTheme: () => {},
        setArtifact: () => {},
        scrollTo: () => {},
        setCommentsMode: vi.fn(),
        setComments: vi.fn(),
        focusComment: vi.fn(),
        commentOnSelection: vi.fn(),
      };
    },
  };
});

installHarness();
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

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

const mine = (id: string, body: string, at: string): Comment => ({
  id,
  body,
  author: { kind: "user", id: "u1", name: "Leo", me: true },
  createdAt: at,
  editedAt: null,
  typed: true,
  can: { edit: true, delete: true },
});

const noteThread = (
  id: string,
  body: string,
  at: string,
  status: "open" | "resolved" = "open",
): CommentThread => ({
  id,
  anchor: { kind: "note" },
  version: 1,
  status,
  resolvedBy: null,
  resolvedAt: null,
  createdAt: at,
  comments: [mine(`c-${id}`, body, at)],
});

const textThread = (id: string, body: string, at: string): CommentThread => ({
  id,
  anchor: {
    kind: "text",
    version: 1,
    exact: "quoted sentence",
    prefix: "",
    suffix: "",
  },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: at,
  comments: [mine(`c-${id}`, body, at)],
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

function makeHarnessCommentsBody({
  artifactId,
  flat = false,
  docSuggestions = null,
}: {
  artifactId: string;
  flat?: boolean;
  docSuggestions?: DocSuggestionsContextValue | null;
}) {
  const revealedIds: string[] = [];
  function Inner() {
    const q = useThreads(artifactId, true, false);
    const threads = q.data?.threads ?? [];
    const noteOrderRev = useNoteSubmitRev();
    void noteOrderRev;
    const { ordered, orphans } = arrange(threads, new Map());
    const [showResolved, setShowResolved] = useState(false);
    const [asksOnly, setAsksOnly] = useState(false);
    const [active, setActive] = useState<string | null>(null);
    const [revealed, setRevealed] = useState<{
      id: string | null;
      tick: number;
    }>({ id: null, tick: 0 });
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
      live: {
        arrived: [],
        kept: new Set(),
        tint: new Set(),
        announce: { text: "", n: 0 },
      },
      ordered,
      orphans,
      positions: new Map(),
      active,
      select: (id) => setActive(id),
      reveal: (id) => {
        revealedIds.push(id);
        setActive(id);
        setRevealed((r) => ({ id, tick: r.tick + 1 }));
      },
      revealed,
      revealDone: { current: 0 },
      draft: null,
      pinBeside: null,
      cancelDraft: () => {},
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
        heading={false}
        flat={flat}
        asksOnly={asksOnly}
        setAsksOnly={setAsksOnly}
      />
    );
    return (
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
  }
  return { Inner, revealedIds };
}

describe("#5281 OA Design ruling & concurrency regressions", () => {
  it("renders whole-page notes newest-first ABOVE suggestion cards while keeping inline threads below suggestions", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const listData: CommentList = {
      threads: [
        noteThread("n-old", "Older page note", "2026-12-20T01:00:00.000Z"),
        noteThread("n-new", "Newer page note", "2026-12-20T02:00:00.000Z"),
        textThread("t-inline", "Inline comment", "2026-12-20T01:30:00.000Z"),
      ],
      open: 3,
      truncated: false,
    };
    qc.setQueryData(commentsKey(OWNED), listData);
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-1",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-20T01:45:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Suggested edit text",
          from: 1,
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
    const { Inner } = makeHarnessCommentsBody({
      artifactId: OWNED,
      docSuggestions,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );

    const noteNew = screen.getByText("Newer page note");
    const noteOld = screen.getByText("Older page note");
    const suggestionsList = within(container).getByRole("list", {
      name: "Suggestions",
    });
    const inlineCard = screen.getByText("Inline comment");

    expect(
      noteNew.compareDocumentPosition(noteOld) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      noteOld.compareDocumentPosition(suggestionsList) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      suggestionsList.compareDocumentPosition(inlineCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("switches immediately from Asks and Resolved filters to All on submit while POST is pending, and rolls back on failure", async () => {
    const artId = "art-filter-5281";
    const firstFail = deferred<void>();
    const secondOk = deferred<void>();
    let postCount = 0;
    const initial: CommentList = {
      threads: [
        noteThread(
          "n-resolved",
          "Resolved page note",
          "2026-12-20T01:00:00.000Z",
          "resolved",
        ),
      ],
      open: 0,
      truncated: false,
    };
    server.use(
      http.get(`*${R.comments(artId)}`, () => HttpResponse.json(initial)),
      http.post(`*${R.comments(artId)}`, async ({ request }) => {
        postCount += 1;
        const body = (await request.json()) as { body: string };
        if (postCount === 1) {
          await firstFail.promise;
          return HttpResponse.json(
            { error: { code: "internal_error", message: "Boom" } },
            { status: 500 },
          );
        }
        await secondOk.promise;
        const created = noteThread(
          "srv-after-filter",
          body.body,
          "2026-12-20T02:00:00.000Z",
        );
        initial.threads = [created, ...initial.threads];
        initial.open = 1;
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarnessCommentsBody({
      artifactId: artId,
      flat: true,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );

    const resolvedBtn = await screen.findByRole("button", {
      name: /^Resolved/,
    });
    const allBtn = screen.getByRole("button", { name: /^All/ });
    const asksBtn = screen.getByRole("button", { name: /^Asks/ });

    // 1. Submit while on Resolved filter: immediately switches to All while pending.
    fireEvent.click(resolvedBtn);
    expect(resolvedBtn).toHaveAttribute("aria-pressed", "true");
    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Submitted from Resolved" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));
    expect(container.querySelector("[data-thread]")?.textContent).toContain(
      "Submitted from Resolved",
    );

    // Failing POST rolls back to Resolved and restores the draft.
    await act(async () => {
      firstFail.resolve();
    });
    await waitFor(() =>
      expect(resolvedBtn).toHaveAttribute("aria-pressed", "true"),
    );
    expect(box).toHaveValue("Submitted from Resolved");

    // 2. Submit while on Asks filter: immediately switches to All while pending and stays All on success.
    fireEvent.click(asksBtn);
    expect(asksBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(allBtn).toHaveAttribute("aria-pressed", "true"));
    expect(container.querySelector("[data-thread]")?.textContent).toContain(
      "Submitted from Resolved",
    );

    await act(async () => {
      secondOk.resolve();
    });
    await waitFor(() =>
      expect(
        container.querySelector('[data-thread="srv-after-filter"]'),
      ).not.toBeNull(),
    );
    expect(allBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("switches immediately from Suggestions rail tab to All on submit while POST is pending, and rolls back on failure", async () => {
    const artId = "art-sug-filter-5281";
    const failReq = deferred<void>();
    server.use(
      http.get(`*${R.comments(artId)}`, () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
      http.post(`*${R.comments(artId)}`, async () => {
        await failReq.promise;
        return HttpResponse.json(
          { error: { code: "internal_error", message: "Boom" } },
          { status: 500 },
        );
      }),
    );
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-only",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-20T01:45:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Only suggestion",
          from: 1,
          to: 15,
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
    const { Inner } = makeHarnessCommentsBody({
      artifactId: artId,
      flat: false,
      docSuggestions,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    const sugTab = await screen.findByRole("tab", { name: /^Suggestions/ });
    const allTab = screen.getByRole("tab", { name: /^All/ });
    fireEvent.click(sugTab);
    expect(sugTab).toHaveAttribute("aria-selected", "true");

    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Note from Suggestions tab" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    await waitFor(() =>
      expect(allTab).toHaveAttribute("aria-selected", "true"),
    );
    expect(container.querySelector("[data-thread]")?.textContent).toContain(
      "Note from Suggestions tab",
    );

    await act(async () => {
      failReq.resolve();
    });
    await waitFor(() =>
      expect(sugTab).toHaveAttribute("aria-selected", "true"),
    );
  });

  it("preserves order and prevents older rapid submission from stealing reveal/focus when responses resolve out of order", async () => {
    const artId = "art-rapid-5281";
    const firstReq = deferred<void>();
    const secondReq = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-old", "Existing note", "2026-12-20T01:00:00.000Z"),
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
        if (body === "First rapid note") {
          await firstReq.promise;
          // Realistic server behavior: First reaches the server AFTER Second
          // and therefore receives a LATER server createdAt timestamp.
          const created = noteThread(
            "srv-first",
            body,
            "2026-12-20T02:00:05.000Z",
          );
          serverThreads = [created, ...serverThreads];
          return HttpResponse.json(created, { status: 201 });
        }
        await secondReq.promise;
        const created = noteThread(
          "srv-second",
          body,
          "2026-12-20T02:00:02.000Z",
        );
        serverThreads = [created, ...serverThreads];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner, revealedIds } = makeHarnessCommentsBody({
      artifactId: artId,
      flat: false,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Existing note");

    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });

    // Submit First (slow)
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "First rapid note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("First rapid note");

    // Wait one macrotask for CommentComposer's instant `once` guard to clear
    await waitFor(() => expect(box).toHaveValue(""));

    // Submit Second (fast) while First is still in flight
    fireEvent.change(box, { target: { value: "Second rapid note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("Second rapid note");

    const cardBodies = () =>
      [...container.querySelectorAll("[data-thread]")].map((el) =>
        el.textContent?.includes("Second rapid note")
          ? "Second"
          : el.textContent?.includes("First rapid note")
            ? "First"
            : "Existing",
      );

    // Both pending: Second, First, Existing
    expect(cardBodies()).toEqual(["Second", "First", "Existing"]);

    // Resolve Second FIRST: Second stays ABOVE pending First and gets revealed.
    await act(async () => {
      secondReq.resolve();
    });
    await waitFor(() =>
      expect(
        container.querySelector('[data-thread="srv-second"]'),
      ).not.toBeNull(),
    );
    expect(cardBodies()).toEqual(["Second", "First", "Existing"]);
    expect(revealedIds).toEqual(["srv-second"]);

    // Resolve First SECOND (with a later server timestamp): order STILL stays
    // Second, First, Existing AND First must NOT steal reveal.
    await act(async () => {
      firstReq.resolve();
    });
    await waitFor(() =>
      expect(
        container.querySelector('[data-thread="srv-first"]'),
      ).not.toBeNull(),
    );
    expect(cardBodies()).toEqual(["Second", "First", "Existing"]);
    expect(revealedIds).toEqual(["srv-second"]);
  });

  it("preserves unsaved edits on both note and inline threads across All -> Comments (legacy) and last-suggestion removal (flat)", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const artId = "art-edit-preserve-5281";
    const listData: CommentList = {
      threads: [
        noteThread("n-edit", "Original note body", "2026-12-20T01:00:00.000Z"),
        textThread(
          "t-edit",
          "Original inline body",
          "2026-12-20T01:10:00.000Z",
        ),
      ],
      open: 2,
      truncated: false,
    };
    qc.setQueryData(commentsKey(artId), listData);
    const suggestion = {
      suggestionId: "s-edit",
      authorId: "u2",
      authorName: "Sam",
      authorKind: "user" as const,
      createdAt: "2026-12-20T01:45:00.000Z",
      kind: "insert" as const,
      deletedText: "",
      insertedText: "Suggested edit text",
      from: 1,
      to: 20,
    };
    const makeSugCtx = (
      sugs: (typeof suggestion)[],
    ): DocSuggestionsContextValue => ({
      suggestions: sugs,
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "u1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    });

    // 1. Legacy: All -> Comments preserves unsaved edits on both cards.
    const legacy = makeHarnessCommentsBody({
      artifactId: artId,
      flat: false,
      docSuggestions: makeSugCtx([suggestion]),
    });
    const view1 = render(
      <QueryClientProvider client={qc}>
        <legacy.Inner />
      </QueryClientProvider>,
    );
    const openEdit = (card: Element, nextText: string) => {
      fireEvent.click(
        within(card as HTMLElement).getByRole("button", {
          name: "Comment actions",
        }),
      );
      fireEvent.click(
        within(card as HTMLElement).getByRole("button", { name: "Edit" }),
      );
      const editBox = within(card as HTMLElement).getByRole("textbox", {
        name: "Edit comment",
      });
      fireEvent.change(editBox, { target: { value: nextText } });
      return editBox;
    };
    const noteCard = view1.container.querySelector('[data-thread="n-edit"]');
    const inlineCard = view1.container.querySelector('[data-thread="t-edit"]');
    expect(noteCard).not.toBeNull();
    expect(inlineCard).not.toBeNull();
    openEdit(noteCard as Element, "Unsaved note edit");
    openEdit(inlineCard as Element, "Unsaved inline edit");

    fireEvent.click(screen.getByRole("tab", { name: /^Comments/ }));
    expect(
      within(
        view1.container.querySelector('[data-thread="n-edit"]') as HTMLElement,
      ).getByRole("textbox", { name: "Edit comment" }),
    ).toHaveValue("Unsaved note edit");
    expect(
      within(
        view1.container.querySelector('[data-thread="t-edit"]') as HTMLElement,
      ).getByRole("textbox", { name: "Edit comment" }),
    ).toHaveValue("Unsaved inline edit");
    view1.unmount();

    // 2. Flat: removing the last suggestion preserves unsaved edits on both cards.
    let setSugs!: (sugs: (typeof suggestion)[]) => void;
    function FlatWrapper() {
      const [sugs, _setSugs] = useState([suggestion]);
      setSugs = _setSugs;
      const flatHarness = useState(() =>
        makeHarnessCommentsBody({ artifactId: artId, flat: true }),
      )[0];
      return (
        <DocSuggestionsProvider value={makeSugCtx(sugs)}>
          <flatHarness.Inner />
        </DocSuggestionsProvider>
      );
    }
    const view2 = render(
      <QueryClientProvider client={qc}>
        <FlatWrapper />
      </QueryClientProvider>,
    );
    openEdit(
      view2.container.querySelector('[data-thread="n-edit"]') as Element,
      "Flat unsaved note",
    );
    openEdit(
      view2.container.querySelector('[data-thread="t-edit"]') as Element,
      "Flat unsaved inline",
    );
    await act(async () => {
      setSugs([]);
    });
    expect(
      within(
        view2.container.querySelector('[data-thread="n-edit"]') as HTMLElement,
      ).getByRole("textbox", { name: "Edit comment" }),
    ).toHaveValue("Flat unsaved note");
    expect(
      within(
        view2.container.querySelector('[data-thread="t-edit"]') as HTMLElement,
      ).getByRole("textbox", { name: "Edit comment" }),
    ).toHaveValue("Flat unsaved inline");
  });

  it("prevents older submission from stealing reveal/focus after CommentsBody unmounts and remounts", async () => {
    const artId = "art-remount-5281";
    const firstReq = deferred<void>();
    const secondReq = deferred<void>();
    let serverThreads: CommentThread[] = [
      noteThread("n-old", "Existing note", "2026-12-20T01:00:00.000Z"),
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
        if (body === "First before close") {
          await firstReq.promise;
          const created = noteThread(
            "srv-remount-1",
            body,
            "2026-12-20T02:00:05.000Z",
          );
          serverThreads = [created, ...serverThreads];
          return HttpResponse.json(created, { status: 201 });
        }
        await secondReq.promise;
        const created = noteThread(
          "srv-remount-2",
          body,
          "2026-12-20T02:00:02.000Z",
        );
        serverThreads = [created, ...serverThreads];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const firstMount = makeHarnessCommentsBody({
      artifactId: artId,
      flat: false,
    });
    const rendered = render(
      <QueryClientProvider client={qc}>
        <firstMount.Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Existing note");
    const box1 = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box1);
    fireEvent.change(box1, { target: { value: "First before close" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("First before close");

    // Unmount and remount CommentsBody while First is still in flight.
    const secondMount = makeHarnessCommentsBody({
      artifactId: artId,
      flat: false,
    });
    rendered.rerender(
      <QueryClientProvider client={qc}>
        <secondMount.Inner />
      </QueryClientProvider>,
    );
    const box2 = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box2);
    fireEvent.change(box2, { target: { value: "Second after reopen" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await screen.findByText("Second after reopen");

    // Complete Second first, then First.
    await act(async () => {
      secondReq.resolve();
    });
    await waitFor(() =>
      expect(
        rendered.container.querySelector('[data-thread="srv-remount-2"]'),
      ).not.toBeNull(),
    );
    expect(secondMount.revealedIds).toEqual(["srv-remount-2"]);

    await act(async () => {
      firstReq.resolve();
    });
    await waitFor(() =>
      expect(
        rendered.container.querySelector('[data-thread="srv-remount-1"]'),
      ).not.toBeNull(),
    );
    // First must not steal reveal on either mount.
    expect(firstMount.revealedIds).toEqual([]);
    expect(secondMount.revealedIds).toEqual(["srv-remount-2"]);
  });

  it("keeps both cards visible during reconciliation of two rapid identical-body page notes", async () => {
    const artId = "art-identical-5281";
    const firstReq = deferred<void>();
    const secondReq = deferred<void>();
    let postNum = 0;
    let serverThreads: CommentThread[] = [
      noteThread("n-old", "Existing note", "2026-12-20T01:00:00.000Z"),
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
        const idx = ++postNum;
        const { body } = (await request.json()) as { body: string };
        if (idx === 1) {
          await firstReq.promise;
          const created = noteThread(
            "srv-same-1",
            body,
            "2026-12-20T02:00:05.000Z",
          );
          serverThreads = [created, ...serverThreads];
          return HttpResponse.json(created, { status: 201 });
        }
        await secondReq.promise;
        const created = noteThread(
          "srv-same-2",
          body,
          "2026-12-20T02:00:02.000Z",
        );
        serverThreads = [created, ...serverThreads];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { Inner } = makeHarnessCommentsBody({
      artifactId: artId,
      flat: false,
    });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <Inner />
      </QueryClientProvider>,
    );
    await screen.findByText("Existing note");
    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });

    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "Same note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(container.querySelectorAll("[data-thread]")).toHaveLength(2),
    );
    await waitFor(() => expect(box).toHaveValue(""));

    fireEvent.change(box, { target: { value: "Same note" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(container.querySelectorAll("[data-thread]")).toHaveLength(3),
    );

    // Confirm Second while First is still pending: STILL 3 cards (no collapse!).
    await act(async () => {
      secondReq.resolve();
    });
    await waitFor(() =>
      expect(
        container.querySelector('[data-thread="srv-same-2"]'),
      ).not.toBeNull(),
    );
    expect(container.querySelectorAll("[data-thread]")).toHaveLength(3);

    // Confirm First: still 3 cards in [Second, First, Existing] order.
    await act(async () => {
      firstReq.resolve();
    });
    await waitFor(() =>
      expect(
        container.querySelector('[data-thread="srv-same-1"]'),
      ).not.toBeNull(),
    );
    expect(
      [...container.querySelectorAll("[data-thread]")].map((el) =>
        el.getAttribute("data-thread"),
      ),
    ).toEqual(["srv-same-2", "srv-same-1", "n-old"]);
  });

  it("respects manual user filter changes on both failure rollback and success reveal, and rolls back when two submissions from Suggestions both fail", async () => {
    // (a) Resolved -> submit -> user picks Asks -> POST fails -> stays on Asks
    // (c) Submit -> user picks Asks -> POST succeeds -> stays on Asks
    const artFlat = "art-manual-flat-5281";
    const failPost = deferred<void>();
    const okPost = deferred<void>();
    let n = 0;
    const flatList: CommentList = {
      threads: [
        noteThread(
          "n-res",
          "Resolved item",
          "2026-12-20T01:00:00.000Z",
          "resolved",
        ),
      ],
      open: 0,
      truncated: false,
    };
    server.use(
      http.get(`*${R.comments(artFlat)}`, () => HttpResponse.json(flatList)),
      http.post(`*${R.comments(artFlat)}`, async ({ request }) => {
        const idx = ++n;
        const { body } = (await request.json()) as { body: string };
        if (idx === 1) {
          await failPost.promise;
          return HttpResponse.json(
            { error: { code: "internal_error", message: "Fail" } },
            { status: 500 },
          );
        }
        await okPost.promise;
        const created = noteThread(
          "srv-manual-ok",
          body,
          "2026-12-20T02:00:00.000Z",
        );
        flatList.threads = [created, ...flatList.threads];
        flatList.open = 1;
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const hFlat = makeHarnessCommentsBody({ artifactId: artFlat, flat: true });
    const vFlat = render(
      <QueryClientProvider client={qc1}>
        <hFlat.Inner />
      </QueryClientProvider>,
    );
    const resolvedBtn = await screen.findByRole("button", {
      name: /^Resolved/,
    });
    const asksBtn = screen.getByRole("button", { name: /^Asks/ });
    const boxFlat = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });

    // (a) Resolved -> submit -> user manually picks Asks -> POST fails -> stays on Asks
    fireEvent.click(resolvedBtn);
    fireEvent.focus(boxFlat);
    fireEvent.change(boxFlat, { target: { value: "Manual filter test" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    fireEvent.click(asksBtn);
    expect(asksBtn).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      failPost.resolve();
    });
    await waitFor(() => expect(boxFlat).toHaveValue("Manual filter test"));
    expect(asksBtn).toHaveAttribute("aria-pressed", "true");

    // (c) Submit -> user manually picks Asks -> POST succeeds -> stays on Asks (no forced reveal)
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    fireEvent.click(asksBtn);
    expect(asksBtn).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      okPost.resolve();
    });
    await waitFor(() => expect(boxFlat).toHaveValue(""));
    expect(asksBtn).toHaveAttribute("aria-pressed", "true");
    expect(hFlat.revealedIds).toEqual([]);
    vFlat.unmount();

    // (b) Suggestions -> submit -> user picks Comments -> POST fails -> stays on Comments
    // (d) Two submissions from Suggestions, both fail -> rolls back cleanly to Suggestions
    const artSug = "art-manual-sug-5281";
    const sugFail1 = deferred<void>();
    const sugFail2 = deferred<void>();
    const sugFail3 = deferred<void>();
    let sugN = 0;
    server.use(
      http.get(`*${R.comments(artSug)}`, () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
      http.post(`*${R.comments(artSug)}`, async () => {
        const idx = ++sugN;
        if (idx === 1) await sugFail1.promise;
        else if (idx === 2) await sugFail2.promise;
        else await sugFail3.promise;
        return HttpResponse.json(
          { error: { code: "internal_error", message: "Fail" } },
          { status: 500 },
        );
      }),
    );
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-manual",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-20T01:45:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Suggestion",
          from: 1,
          to: 10,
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
    const hSug = makeHarnessCommentsBody({
      artifactId: artSug,
      flat: false,
      docSuggestions,
    });
    render(
      <QueryClientProvider client={qc2}>
        <hSug.Inner />
      </QueryClientProvider>,
    );
    const sugTab = await screen.findByRole("tab", { name: /^Suggestions/ });
    const commentsTab = screen.getByRole("tab", { name: /^Comments/ });
    const allTab = screen.getByRole("tab", { name: /^All/ });
    const boxSug = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });

    // (b) Suggestions -> submit -> user picks Comments -> POST fails -> stays on Comments
    fireEvent.click(sugTab);
    fireEvent.focus(boxSug);
    fireEvent.change(boxSug, { target: { value: "Fail to Comments" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(allTab).toHaveAttribute("aria-selected", "true"),
    );
    fireEvent.click(commentsTab);
    expect(commentsTab).toHaveAttribute("aria-selected", "true");
    await act(async () => {
      sugFail1.resolve();
    });
    await waitFor(() => expect(boxSug).toHaveValue("Fail to Comments"));
    expect(commentsTab).toHaveAttribute("aria-selected", "true");

    // (d) Two submissions from Suggestions, both fail -> rolls back cleanly to Suggestions
    fireEvent.click(sugTab);
    expect(sugTab).toHaveAttribute("aria-selected", "true");
    fireEvent.change(boxSug, { target: { value: "Batch fail 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(allTab).toHaveAttribute("aria-selected", "true"),
    );
    await waitFor(() => expect(boxSug).toHaveValue(""));

    fireEvent.change(boxSug, { target: { value: "Batch fail 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(boxSug).toHaveValue(""));

    // First fails while second is still in flight -> stays on All.
    await act(async () => {
      sugFail2.resolve();
    });
    await waitFor(() => expect(boxSug).toHaveValue("Batch fail 1"));
    expect(allTab).toHaveAttribute("aria-selected", "true");

    // Second also fails -> rolls back cleanly to Suggestions.
    await act(async () => {
      sugFail3.resolve();
    });
    await waitFor(() =>
      expect(sugTab).toHaveAttribute("aria-selected", "true"),
    );
  });

  it("recomputes [Second, First, Existing] after pre-POST SSE/query refetches settle for both distinct and identical bodies", async () => {
    for (const [label, body1, body2] of [
      ["distinct", "SSE First", "SSE Second"],
      ["identical", "SSE Same", "SSE Same"],
    ] as const) {
      resetNoteSubmitSeqs();
      const artId = `art-sse-${label}-5281`;
      const post1 = deferred<void>();
      const post2 = deferred<void>();
      let postNum = 0;
      const existing = noteThread(
        "n-existing",
        "Existing note",
        "2026-12-20T01:00:00.000Z",
      );
      const srvSecond = noteThread(
        "srv-sse-2",
        body2,
        "2026-12-20T02:00:02.000Z",
      );
      const srvFirst = noteThread(
        "srv-sse-1",
        body1,
        "2026-12-20T02:00:05.000Z",
      );
      let serverThreads: CommentThread[] = [existing];

      server.use(
        http.get(`*${R.comments(artId)}`, () =>
          HttpResponse.json({
            threads: serverThreads,
            open: serverThreads.length,
            truncated: false,
          }),
        ),
        http.post(`*${R.comments(artId)}`, async () => {
          const idx = ++postNum;
          if (idx === 1) {
            await post1.promise;
            return HttpResponse.json(srvFirst, { status: 201 });
          }
          await post2.promise;
          return HttpResponse.json(srvSecond, { status: 201 });
        }),
      );

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { Inner } = makeHarnessCommentsBody({
        artifactId: artId,
        flat: false,
      });
      const { container, unmount } = render(
        <QueryClientProvider client={qc}>
          <Inner />
        </QueryClientProvider>,
      );
      await screen.findByText("Existing note");
      const box = screen.getByRole("textbox", {
        name: "Comment on the whole page",
      });

      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: body1 } });
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));
      await waitFor(() =>
        expect(container.querySelectorAll("[data-thread]")).toHaveLength(2),
      );
      await waitFor(() => expect(box).toHaveValue(""));

      fireEvent.change(box, { target: { value: body2 } });
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));
      await waitFor(() =>
        expect(container.querySelectorAll("[data-thread]")).toHaveLength(3),
      );

      // Simulate pre-POST SSE/query refetch delivering Second, then both (with First having later timestamp).
      // EVERY intermediate state must keep [Second, First, Existing] with zero jump.
      const cardOrder = () =>
        [...container.querySelectorAll("[data-thread]")].map((el) => {
          const id = el.getAttribute("data-thread") ?? "";
          if (id === "srv-sse-2") return "Second";
          if (id === "srv-sse-1") return "First";
          if (id === "n-existing") return "Existing";
          return el.textContent?.includes(body2) && body1 !== body2
            ? "Second"
            : "Pending";
        });

      serverThreads = [srvSecond, existing];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: commentsKey(artId) });
      });
      await waitFor(() =>
        expect(
          container.querySelector('[data-thread="srv-sse-2"]'),
        ).not.toBeNull(),
      );
      expect(cardOrder()[0]).toBe("Second");
      expect(cardOrder()[2]).toBe("Existing");

      serverThreads = [srvFirst, srvSecond, existing];
      await act(async () => {
        await qc.invalidateQueries({ queryKey: commentsKey(artId) });
      });
      await waitFor(() =>
        expect(
          container.querySelector('[data-thread="srv-sse-1"]'),
        ).not.toBeNull(),
      );
      // Both settled in cache before POSTs return: Second still stays first for distinct bodies!
      if (label === "distinct") {
        expect(
          [...container.querySelectorAll("[data-thread]")].map((el) =>
            el.getAttribute("data-thread"),
          ),
        ).toEqual(["srv-sse-2", "srv-sse-1", "n-existing"]);
      }

      // Settle Second POST first -> still [srv-sse-2, srv-sse-1, n-existing].
      await act(async () => {
        post2.resolve();
      });
      if (label === "distinct") {
        await waitFor(() =>
          expect(
            [...container.querySelectorAll("[data-thread]")].map((el) =>
              el.getAttribute("data-thread"),
            ),
          ).toEqual(["srv-sse-2", "srv-sse-1", "n-existing"]),
        );
      }

      // Settle First POST -> final derived ordering is [srv-sse-2, srv-sse-1, n-existing].
      await act(async () => {
        post1.resolve();
      });
      await waitFor(() =>
        expect(
          [...container.querySelectorAll("[data-thread]")].map((el) =>
            el.getAttribute("data-thread"),
          ),
        ).toEqual(["srv-sse-2", "srv-sse-1", "n-existing"]),
      );
      unmount();
    }
  });

  it("preserves manual filters across CommentsBody remounts and keeps succeeded First visible when overlapping Second fails", async () => {
    // 1. Suggestions -> submit First -> re-select Suggestions -> submit Second (fails) -> First succeeds
    const artSug = "art-overlap-sug-5281";
    const firstOk = deferred<void>();
    const secondFail = deferred<void>();
    let n = 0;
    let sugThreads: CommentThread[] = [];
    server.use(
      http.get(`*${R.comments(artSug)}`, () =>
        HttpResponse.json({
          threads: sugThreads,
          open: sugThreads.length,
          truncated: false,
        }),
      ),
      http.post(`*${R.comments(artSug)}`, async ({ request }) => {
        const idx = ++n;
        const { body } = (await request.json()) as { body: string };
        if (idx === 1) {
          await firstOk.promise;
          const created = noteThread(
            "srv-first-ok",
            body,
            "2026-12-20T02:00:01.000Z",
          );
          sugThreads = [created];
          return HttpResponse.json(created, { status: 201 });
        }
        await secondFail.promise;
        return HttpResponse.json(
          { error: { code: "internal_error", message: "Fail" } },
          { status: 500 },
        );
      }),
    );
    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-overlap",
          authorId: "u2",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-20T01:45:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Overlap suggestion",
          from: 1,
          to: 15,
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
    const hSug = makeHarnessCommentsBody({
      artifactId: artSug,
      flat: false,
      docSuggestions,
    });
    const v1 = render(
      <QueryClientProvider client={qc1}>
        <hSug.Inner />
      </QueryClientProvider>,
    );
    const sugTab = await screen.findByRole("tab", { name: /^Suggestions/ });
    const allTab = screen.getByRole("tab", { name: /^All/ });
    const box1 = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });

    fireEvent.click(sugTab);
    fireEvent.focus(box1);
    fireEvent.change(box1, { target: { value: "First survives" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(allTab).toHaveAttribute("aria-selected", "true"),
    );
    await waitFor(() => expect(box1).toHaveValue(""));

    // User re-selects Suggestions and submits Second.
    fireEvent.click(sugTab);
    fireEvent.change(box1, { target: { value: "Second fails" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(allTab).toHaveAttribute("aria-selected", "true"),
    );

    // Second fails while First is still in flight -> stays on All, then First succeeds and stays visible.
    await act(async () => {
      secondFail.resolve();
    });
    await waitFor(() => expect(box1).toHaveValue("Second fails"));
    expect(allTab).toHaveAttribute("aria-selected", "true");

    await act(async () => {
      firstOk.resolve();
    });
    await waitFor(() =>
      expect(
        v1.container.querySelector('[data-thread="srv-first-ok"]'),
      ).not.toBeNull(),
    );
    expect(allTab).toHaveAttribute("aria-selected", "true");
    v1.unmount();

    // 2. Resolved -> submit -> close/reopen Comments -> user picks Asks -> POST succeeds OR fails -> stays on Asks
    for (const outcome of ["success", "failure"] as const) {
      resetNoteSubmitSeqs();
      const artFlat = `art-remount-filter-${outcome}-5281`;
      const gate = deferred<void>();
      let flatThreads: CommentThread[] = [
        noteThread(
          "n-res",
          "Resolved note",
          "2026-12-20T01:00:00.000Z",
          "resolved",
        ),
      ];
      server.use(
        http.get(`*${R.comments(artFlat)}`, () =>
          HttpResponse.json({
            threads: flatThreads,
            open: flatThreads.filter((t) => t.status === "open").length,
            truncated: false,
          }),
        ),
        http.post(`*${R.comments(artFlat)}`, async ({ request }) => {
          const { body } = (await request.json()) as { body: string };
          await gate.promise;
          if (outcome === "failure") {
            return HttpResponse.json(
              { error: { code: "internal_error", message: "Fail" } },
              { status: 500 },
            );
          }
          const created = noteThread(
            "srv-remount-ok",
            body,
            "2026-12-20T02:00:00.000Z",
          );
          flatThreads = [created, ...flatThreads];
          return HttpResponse.json(created, { status: 201 });
        }),
      );
      const qc2 = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const m1 = makeHarnessCommentsBody({ artifactId: artFlat, flat: true });
      const v2 = render(
        <QueryClientProvider client={qc2}>
          <m1.Inner />
        </QueryClientProvider>,
      );
      const resolvedBtn = await screen.findByRole("button", {
        name: /^Resolved/,
      });
      fireEvent.click(resolvedBtn);
      const box = screen.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: `Remount ${outcome}` } });
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));

      // Remount CommentsBody while POST is in flight, then user manually picks Asks.
      const m2 = makeHarnessCommentsBody({ artifactId: artFlat, flat: true });
      v2.rerender(
        <QueryClientProvider client={qc2}>
          <m2.Inner />
        </QueryClientProvider>,
      );
      const asksBtn = screen.getByRole("button", { name: /^Asks/ });
      fireEvent.click(asksBtn);
      expect(asksBtn).toHaveAttribute("aria-pressed", "true");

      await act(async () => {
        gate.resolve();
      });
      await waitFor(() =>
        expect(asksBtn).toHaveAttribute("aria-pressed", "true"),
      );
      expect(m1.revealedIds).toEqual([]);
      expect(m2.revealedIds).toEqual([]);
      v2.unmount();
    }
  });

  it("mounts viewer cleanly with legacy column", async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            noteThread("n-1", "Legacy existing", "2026-12-20T01:00:00.000Z"),
          ],
          open: 1,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const btn = await screen.findByRole("button", { name: /^Comments/ });
    if (!screen.queryByRole("complementary", { name: "Comments" })) {
      fireEvent.click(btn);
    }
    const col = await screen.findByRole("complementary", { name: "Comments" });
    expect(within(col).getByText("Legacy existing")).toBeTruthy();
  });

  it("preserves Asks filter when closing Comments and clicking top-nav '1 ask for you' shortcut while POST is pending", async () => {
    for (const outcome of ["success", "failure"] as const) {
      resetNoteSubmitSeqs();
      const gate = deferred<void>();
      const askThread: CommentThread = {
        id: "t-ask-shortcut",
        anchor: { kind: "note" },
        version: 1,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: "2026-12-20T01:00:00.000Z",
        comments: [
          {
            id: "c-ask-shortcut",
            body: "Pick an option",
            author: { kind: "agent", id: "a1", name: "OA Product", me: false },
            createdAt: "2026-12-20T01:00:00.000Z",
            editedAt: null,
            typed: false,
            can: { edit: false, delete: false },
            ask: {
              question: "Ship now?",
              closed: false,
              to: [{ kind: "user", id: "u1", name: "Leo", me: true }],
              options: [
                { id: "yes", label: "Yes" },
                { id: "no", label: "No" },
              ],
            },
          },
        ],
      };
      const resolvedNote = noteThread(
        "t-res-shortcut",
        "Resolved prior note",
        "2026-12-20T00:30:00.000Z",
        "resolved",
      );
      let serverThreads: CommentThread[] = [askThread, resolvedNote];
      server.use(
        http.get(`*${R.comments(OWNED)}`, () =>
          HttpResponse.json({
            threads: serverThreads,
            open: serverThreads.filter((t) => t.status === "open").length,
            truncated: false,
          }),
        ),
        http.post(`*${R.comments(OWNED)}`, async ({ request }) => {
          const { body } = (await request.json()) as { body: string };
          await gate.promise;
          if (outcome === "failure") {
            return HttpResponse.json(
              { error: { code: "internal_error", message: "Fail" } },
              { status: 500 },
            );
          }
          const created = noteThread(
            "srv-shortcut-ok",
            body,
            "2026-12-20T02:00:00.000Z",
          );
          serverThreads = [created, ...serverThreads];
          return HttpResponse.json(created, { status: 201 });
        }),
        ...createHandlers({ flags: { "viewer.top_nav_v2": true } }),
      );

      mount(`${viewerPath(OWNED)}?panel=open&tab=comments`);
      const resolvedPill = await screen.findByRole("button", {
        name: /^Resolved/,
      });
      fireEvent.click(resolvedPill);
      const box = screen.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      fireEvent.focus(box);
      fireEvent.change(box, { target: { value: `Shortcut ${outcome}` } });
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));

      // Close panel while POST is pending, then click top-nav "1 ask for you" shortcut.
      fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
      const askShortcut = await screen.findByRole("button", {
        name: /1 ask for you/i,
      });
      fireEvent.click(askShortcut);

      const asksPill = await screen.findByRole("button", { name: /^Asks/ });
      expect(asksPill).toHaveAttribute("aria-pressed", "true");

      await act(async () => {
        gate.resolve();
      });
      await waitFor(() =>
        expect(asksPill).toHaveAttribute("aria-pressed", "true"),
      );
      cleanup();
    }
  });
});
