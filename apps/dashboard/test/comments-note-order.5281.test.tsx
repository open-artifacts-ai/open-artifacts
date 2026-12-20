import type { Comment, CommentList, CommentThread } from "@oa/shared";
import { R, viewerPath } from "@oa/shared";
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
import { resetNoteSubmitSeqs } from "../src/viewer/comments/tempId";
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
          const created = noteThread(
            "srv-first",
            body,
            "2026-12-20T02:00:01.000Z",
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

    // Resolve First SECOND: order stays Second, First, Existing AND First must NOT steal reveal.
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
});
