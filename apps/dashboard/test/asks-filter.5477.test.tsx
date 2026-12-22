import type { CommentList, CommentThread } from "@oa/shared";
import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  VIEWER_TOP_NAV_V2_FLAG,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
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
import { asksForMe, openAsks } from "../src/viewer/comments/asks";
import { CommentsBody } from "../src/viewer/comments/CommentsBody";
import { arrange } from "../src/viewer/comments/model";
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

installHarness();
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

function desktopViewport() {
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

function makeAskThread({
  id,
  question,
  status = "open",
  answered = false,
  toMe = true,
  suggestionId,
  createdAt = "2026-12-20T01:00:00.000Z",
}: {
  id: string;
  question: string;
  status?: "open" | "resolved";
  answered?: boolean;
  toMe?: boolean;
  suggestionId?: string;
  createdAt?: string;
}): CommentThread {
  const me = {
    kind: "user" as const,
    id: fixtures.me.user.id,
    name: fixtures.me.displayName ?? "Leo",
    me: true,
  };
  return {
    id,
    anchor: suggestionId ? { kind: "note", suggestionId } : { kind: "note" },
    version: 1,
    status,
    resolvedBy: status === "resolved" ? me : null,
    resolvedAt: status === "resolved" ? createdAt : null,
    createdAt,
    comments: [
      {
        id: `c-${id}`,
        body: question,
        author: {
          kind: "agent",
          id: "ag-1",
          name: "Builder",
          me: false,
        },
        createdAt,
        editedAt: null,
        typed: false,
        can: { edit: false, delete: false },
        ask: {
          question,
          options: [
            { id: "a", label: "Yes" },
            { id: "b", label: "Hold" },
          ],
          to: [
            toMe
              ? me
              : {
                  kind: "user",
                  id: "u-other",
                  name: "Sam",
                  me: false,
                },
          ],
          closed: false,
          ...(answered
            ? {
                answer: {
                  optionId: "a",
                  by: me,
                  at: "2026-12-20T01:05:00.000Z",
                  typed: true,
                  yes: true,
                },
              }
            : {}),
        },
      },
    ],
  };
}

function makeNoteThread(id: string, body: string): CommentThread {
  return {
    id,
    anchor: { kind: "note" },
    version: 1,
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-20T00:50:00.000Z",
    comments: [
      {
        id: `c-${id}`,
        body,
        author: {
          kind: "user",
          id: fixtures.me.user.id,
          name: "Leo",
          me: true,
        },
        createdAt: "2026-12-20T00:50:00.000Z",
        editedAt: null,
        typed: true,
        can: { edit: true, delete: true },
      },
    ],
  };
}

function renderFlatComments({
  threads,
  initialAsksOnly = false,
  docSuggestions = null,
}: {
  threads: CommentThread[];
  initialAsksOnly?: boolean;
  docSuggestions?: DocSuggestionsContextValue | null;
}) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const listData: CommentList = {
    threads,
    open: threads.filter((t) => t.status === "open").length,
    truncated: false,
  };
  qc.setQueryData(commentsKey(OWNED), listData);

  let revealFn: ((id: string) => void) | null = null;

  function Inner() {
    const q = useThreads(OWNED, true, false);
    const currentThreads = q.data?.threads ?? [];
    const { ordered, orphans } = arrange(currentThreads, new Map());
    const [showResolved, setShowResolved] = useState(false);
    const [asksOnly, setAsksOnly] = useState(initialAsksOnly);
    const [active, setActive] = useState<string | null>(null);
    const [revealed, setRevealed] = useState<{
      id: string | null;
      tick: number;
    }>({ id: null, tick: 0 });
    const reveal = (id: string) => {
      setActive(id);
      setRevealed((r) => ({ id, tick: r.tick + 1 }));
    };
    revealFn = reveal;
    const api: CommentsApi = {
      enabled: true,
      canComment: true,
      canMention: false,
      canShare: false,
      capped: false,
      guest: false,
      outsider: false,
      artifactId: OWNED,
      version: 1,
      pinFormat: null,
      contentHash: null,
      mode: "select",
      pinChosen: false,
      imageAlwaysPin: false,
      setMode: () => {},
      older: false,
      open: currentThreads.filter((t) => t.status === "open").length,
      listedOpen: currentThreads.filter((t) => t.status === "open").length,
      loading: q.isPending,
      error: q.error,
      refetch: () => {},
      threads: currentThreads,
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
      reveal,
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
        flat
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

  const utils = render(
    <QueryClientProvider client={qc}>
      <Inner />
    </QueryClientProvider>,
  );

  return {
    ...utils,
    qc,
    reveal: (id: string) => {
      if (!revealFn) throw new Error("Missing revealFn");
      revealFn(id);
    },
  };
}

describe("Asks filter includes all non-resolved asks (#5477)", () => {
  beforeEach(() => desktopViewport());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("openAsks returns unanswered and selected open asks while asksForMe returns only unanswered asks for the viewer", () => {
    const unanswered = makeAskThread({
      id: "t-open",
      question: "Ship tonight?",
    });
    const selected = makeAskThread({
      id: "t-selected",
      question: "Pick theme?",
      answered: true,
    });
    const forOther = makeAskThread({
      id: "t-other",
      question: "Confirm copy?",
      toMe: false,
    });
    const resolved = makeAskThread({
      id: "t-resolved",
      question: "Old question?",
      status: "resolved",
      answered: true,
    });
    const plain = makeNoteThread("t-note", "General note");
    const all = [unanswered, selected, forOther, resolved, plain];

    expect(openAsks(all)).toEqual(["t-open", "t-selected", "t-other"]);
    expect(asksForMe(all)).toEqual(["t-open"]);
  });

  it("shows unanswered and selected open asks in Asks, moves resolved asks to Resolved, and updates counts", async () => {
    const unanswered = makeAskThread({
      id: "t-open",
      question: "Unanswered ask question",
      createdAt: "2026-12-20T03:00:00.000Z",
    });
    const selected = makeAskThread({
      id: "t-selected",
      question: "Selected open ask question",
      answered: true,
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    const resolved = makeAskThread({
      id: "t-resolved",
      question: "Resolved ask question",
      status: "resolved",
      answered: true,
      createdAt: "2026-12-20T01:00:00.000Z",
    });
    const plain = makeNoteThread("t-note", "Plain comment note");

    const { qc } = renderFlatComments({
      threads: [unanswered, selected, resolved, plain],
    });

    const asksPill = screen.getByRole("button", { name: "Asks (2)" });
    const resolvedPill = screen.getByRole("button", { name: "Resolved (1)" });
    expect(asksPill).toBeVisible();
    expect(resolvedPill).toBeVisible();

    fireEvent.click(asksPill);
    expect(asksPill).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Unanswered ask question")).toBeVisible();
    expect(screen.getByText("Selected open ask question")).toBeVisible();
    expect(screen.queryByText("Resolved ask question")).toBeNull();
    expect(screen.queryByText("Plain comment note")).toBeNull();

    // Resolving the selected ask moves it out of Asks and into Resolved.
    act(() => {
      qc.setQueryData<CommentList>(commentsKey(OWNED), {
        threads: [
          unanswered,
          {
            ...selected,
            status: "resolved",
            resolvedBy: selected.comments[0]?.ask?.answer?.by ?? null,
            resolvedAt: "2026-12-20T01:10:00.000Z",
          },
          resolved,
          plain,
        ],
        open: 2,
        truncated: false,
      });
    });

    expect(
      await screen.findByRole("button", { name: "Asks (1)" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Resolved (2)" })).toBeVisible();
    expect(screen.getByText("Unanswered ask question")).toBeVisible();
    expect(screen.queryByText("Selected open ask question")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Resolved (2)" }));
    expect(screen.getByText("Selected open ask question")).toBeVisible();
    expect(screen.getByText("Resolved ask question")).toBeVisible();
  });

  it("excludes paired suggestion threads from Asks count and list", () => {
    const standaloneAsk = makeAskThread({
      id: "t-standalone",
      question: "Standalone open ask",
    });
    const pairedAsk = makeAskThread({
      id: "t-paired",
      question: "Paired suggestion ask",
      suggestionId: "s-1",
    });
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
          insertedText: "Suggested edit",
          from: 1,
          to: 10,
        },
      ],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: fixtures.me.user.id,
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };

    renderFlatComments({
      threads: [standaloneAsk, pairedAsk],
      initialAsksOnly: true,
      docSuggestions,
    });

    expect(screen.getByRole("button", { name: "Asks (1)" })).toBeVisible();
    expect(screen.getByText("Standalone open ask")).toBeVisible();
    expect(screen.queryByText("Paired suggestion ask")).toBeNull();
  });

  it("shows 'No open asks.' when the Asks filter is empty", () => {
    renderFlatComments({
      threads: [makeNoteThread("t-note", "Just a note")],
      initialAsksOnly: true,
    });

    expect(screen.getByRole("button", { name: "Asks (0)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText("No open asks.")).toBeVisible();
    expect(screen.queryByText("No asks for you.")).toBeNull();
  });

  it("keeps Asks filter active when revealing an open answered/selected ask", () => {
    const selected = makeAskThread({
      id: "t-selected",
      question: "Already picked ask",
      answered: true,
    });

    const { reveal } = renderFlatComments({
      threads: [selected],
      initialAsksOnly: true,
    });

    const asksPill = screen.getByRole("button", { name: "Asks (1)" });
    expect(asksPill).toHaveAttribute("aria-pressed", "true");

    act(() => reveal("t-selected"));

    expect(asksPill).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Already picked ask")).toBeVisible();
  });

  it("keeps top-bar amber pill counting only unanswered asks while Asks filter counts all open asks and preserves deep-link reveal", async () => {
    const unanswered = makeAskThread({
      id: "t-open",
      question: "Waiting on viewer",
      createdAt: "2026-12-20T03:00:00.000Z",
    });
    const selected = makeAskThread({
      id: "t-selected",
      question: "Selected still open",
      answered: true,
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    const resolved = makeAskThread({
      id: "t-resolved",
      question: "Resolved ask",
      status: "resolved",
      answered: true,
      createdAt: "2026-12-20T01:00:00.000Z",
    });

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            [VIEWER_TOP_NAV_V2_FLAG]: true,
          },
        }),
      ),
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [unanswered, selected, resolved],
          open: 2,
          truncated: false,
        }),
      ),
    );

    mount(`${viewerPath(OWNED)}?thread=t-selected`);

    const bar2 = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
        if (!el) throw new Error("Missing [data-topnav-bar2]");
        return el;
      },
      { timeout: FIRST_LOAD_MS },
    );

    // Top-bar amber pill counts ONLY the 1 unanswered ask waiting on the viewer.
    const barPill = await within(bar2).findByRole(
      "button",
      { name: "1 ask for you" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(barPill).toBeVisible();

    // Open the panel via the amber ask pill -> switches to Asks (2) showing both open asks.
    fireEvent.click(barPill);
    const col = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    const asksPill = await within(col).findByRole("button", {
      name: "Asks (2)",
    });
    expect(asksPill).toHaveAttribute("aria-pressed", "true");
    expect(await within(col).findByText("Waiting on viewer")).toBeVisible();
    expect(within(col).getByText("Selected still open")).toBeVisible();
    expect(within(col).queryByText("Resolved ask")).toBeNull();
  });

  it("deep-linking an open selected ask while Asks is active keeps Asks active in Shell", async () => {
    const unanswered = makeAskThread({
      id: "t-open",
      question: "Waiting on viewer",
      createdAt: "2026-12-20T03:00:00.000Z",
    });
    const selected = makeAskThread({
      id: "t-selected",
      question: "Selected still open",
      answered: true,
      createdAt: "2026-12-20T02:00:00.000Z",
    });

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            [VIEWER_TOP_NAV_V2_FLAG]: true,
          },
        }),
      ),
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [unanswered, selected],
          open: 2,
          truncated: false,
        }),
      ),
    );

    const router = mount(viewerPath(OWNED));

    const bar2 = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
        if (!el) throw new Error("Missing [data-topnav-bar2]");
        return el;
      },
      { timeout: FIRST_LOAD_MS },
    );

    // First select the Asks filter via the amber button.
    const barPill = await within(bar2).findByRole(
      "button",
      { name: "1 ask for you" },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(barPill);

    const col = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    const asksPill = await within(col).findByRole("button", {
      name: "Asks (2)",
    });
    expect(asksPill).toHaveAttribute("aria-pressed", "true");

    // Deep-link to the open selected ask thread while keeping the panel open.
    await act(async () => {
      await router.navigate({
        to: ".",
        search: ((prev: Record<string, unknown>) => ({
          ...prev,
          thread: "t-selected",
        })) as never,
      });
    });

    await waitFor(() => {
      expect(
        (router.state.location.search as Record<string, unknown>).thread,
      ).toBeUndefined();
      expect(asksPill).toHaveAttribute("aria-pressed", "true");
    });
    expect(within(col).getByText("Selected still open")).toBeVisible();
  });
});
