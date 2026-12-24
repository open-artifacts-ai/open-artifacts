// A post shows at once and rolls back on error; removing an agent too.
import type {
  AskSlot,
  Comment,
  CommentList,
  CommentThread,
  DecisionsList,
} from "@oa/shared";
import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  configure,
  fireEvent,
  getConfig,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { delay, HttpResponse, http } from "msw";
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
import { askSlotsKey, useAskSlots, useLiveAsks } from "../src/api/askSlots";
import {
  commentsKey,
  overlayPending,
  useAnswerAsk,
  useDeleteComment,
  useReply,
  useSetThreadStatus,
  useThreadAgent,
  useThreads,
} from "../src/api/comments";
import { inboxSearchKeys } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import { decisionsKey, useDecisions } from "../src/decisions/api";
import { inboxKey, inboxUnreadKey } from "../src/foryou/api";
import { isSendingAnswer } from "../src/viewer/comments/askState";
import { lostKey, putLost } from "../src/viewer/comments/lostPosts";
import { installClock, settle } from "./clock";
import { events, installHarness, lastClient, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

const opts: { onCommentSelect: (a: unknown) => void }[] = [];
vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: {
      iframe: HTMLIFrameElement;
      url: string;
      onCommentSelect: (a: unknown) => void;
    }) => {
      loadArtifactFrame(o.iframe, o.url);
      opts.push(o);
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
afterEach(() => vi.restoreAllMocks());

const col = async () => {
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Side panel" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Side panel" });
};

const mine = (id: string, body: string): Comment => ({
  id,
  body,
  author: { kind: "user", id: "u1", name: "Leo", me: true },
  createdAt: "2026-11-12T10:00:00Z",
  editedAt: null,
  typed: true,
  can: { edit: true, delete: true },
});
const note = (id: string, comments: Comment[]): CommentThread => ({
  id,
  anchor: { kind: "note" },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: "2026-11-12T10:00:00Z",
  comments,
});
const list = (threads: CommentThread[]): CommentList => ({
  threads,
  open: threads.length,
  truncated: false,
});

const send = async (c: HTMLElement, text: string) => {
  const box = within(c).getByRole("textbox", {
    name: "Comment on the whole page",
  });
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Comment" }));
  return box;
};

// A clock, not the wall (test/clock.ts).
installClock();

describe("posting shows at once (user request)", () => {
  it("shows the comment and clears the box before the server answers, then swaps in the server comment once", async () => {
    let threads: CommentThread[] = [];
    server.use(
      http.get(`*${R.comments(OWNED)}`, () => HttpResponse.json(list(threads))),
      http.post(`*${R.comments(OWNED)}`, async () => {
        await delay(400);
        const t = note("srv1", [mine("srv1c", "Hello there")]);
        threads = [t];
        return HttpResponse.json(t, { status: 201 });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await send(c, "Hello there");
    // At once: shown and marked sending; the flat shelf keeps the draft until the server answers.
    await waitFor(() => {
      const sending = c.querySelector("[data-comment][data-sending]");
      expect(sending).not.toBeNull();
      expect(sending).toHaveTextContent("Hello there");
    });
    expect(box).toHaveValue("Hello there");
    // Then the server's comment, still exactly one, and the box clears.
    await waitFor(() =>
      expect(c.querySelector("[data-comment='srv1c']")).not.toBeNull(),
    );
    expect(box).toHaveValue("");
    expect(within(c).getAllByText("Hello there")).toHaveLength(1);
    expect(c.querySelector("[data-sending]")).toBeNull();
  });

  it("does not show it twice when a refetch carries the comment before the post answers", async () => {
    const t = note("srv1", [mine("srv1c", "Once only")]);
    let landed = false;
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(list(landed ? [t] : [])),
      ),
      http.post(`*${R.comments(OWNED)}`, async () => {
        landed = true;
        await delay(500);
        return HttpResponse.json(t, { status: 201 });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await send(c, "Once only");
    await within(c).findByText("Once only");
    // A live event's refetch lands while the post is in flight.
    await waitFor(() => expect(events.connections(OWNED)).toBeGreaterThan(0));
    await act(async () => {
      events.emitComments(OWNED, 9);
    });
    // The refetch carried it: still one row while the post is out.
    await waitFor(() =>
      expect(c.querySelector("[data-comment='srv1c']")).not.toBeNull(),
    );
    expect(within(c).getAllByText("Once only")).toHaveLength(1);
    expect(c.querySelector("[data-sending]")).toBeNull();
    // Let the post answer too: still one row, and nothing left pending.
    await settle(650);
    expect(within(c).getAllByText("Once only")).toHaveLength(1);
    await waitFor(() =>
      expect(c.querySelector("[data-comment='srv1c']")).not.toBeNull(),
    );
    expect(within(c).getAllByText("Once only")).toHaveLength(1);
  });

  it("rolls back on an error and puts the text back with the error line", async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(
          list([
            note("t0", [
              {
                ...mine("c0", "Earlier"),
                author: { kind: "guest", name: "Pat", me: false },
              },
            ]),
          ]),
        ),
      ),
      http.post(`*${R.comments(OWNED)}`, async () => {
        await delay(150);
        return HttpResponse.json(
          { error: { code: "rate_limited", message: "x" } },
          { status: 429 },
        );
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await send(c, "keep me");
    await within(c).findByText("Too many comments. Try again in a minute.");
    expect(box).toHaveValue("keep me");
    expect(c.querySelectorAll("[data-comment]")).toHaveLength(1);
  });

  it("comments_off rolls back too", async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(
          list([
            note("t0", [
              {
                ...mine("c0", "Earlier"),
                author: { kind: "guest", name: "Pat", me: false },
              },
            ]),
          ]),
        ),
      ),
      http.post(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(
          { error: { code: "comments_off", message: "x" } },
          { status: 403 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await send(c, "nope");
    await within(c).findByText("Comments are off for this page.");
    expect(box).toHaveValue("nope");
  });

  it("renders a newly submitted whole-page note at the top immediately and after reconciliation, ahead of older notes and inline threads (#5281)", async () => {
    const existingNote: CommentThread = {
      ...note("n-existing", [
        {
          ...mine("c-existing", "Older page note"),
          createdAt: "2099-01-01T00:00:00.000Z",
        },
      ]),
      createdAt: "2099-01-01T00:00:00.000Z",
    };
    const inlineThread: CommentThread = {
      id: "t-inline",
      anchor: {
        kind: "text",
        version: 1,
        exact: "hero headline",
        prefix: "",
        suffix: "",
      },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-11-12T09:00:00Z",
      comments: [mine("c-inline", "Inline comment")],
    };
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    let threads: CommentThread[] = [existingNote, inlineThread];
    server.use(
      http.get(`*${R.comments(OWNED)}`, () => HttpResponse.json(list(threads))),
      http.post(`*${R.comments(OWNED)}`, async () => {
        await postGate;
        const created: CommentThread = {
          ...note("srv-top", [
            {
              ...mine("srv-top-c", "Brand new page note"),
              createdAt: "2099-01-01T00:00:00.000Z",
            },
          ]),
          createdAt: "2099-01-01T00:00:00.000Z",
        };
        threads = [created, existingNote, inlineThread];
        return HttpResponse.json(created, { status: 201 });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Older page note");
    await send(c, "Brand new page note");

    // Immediately on submit (while in flight), the optimistic note is first,
    // even when an existing server note has a future-skewed timestamp.
    await waitFor(() => {
      const sending = c.querySelector("[data-comment][data-sending]");
      expect(sending).not.toBeNull();
      expect(sending).toHaveTextContent("Brand new page note");
    });
    const cardsBefore = [...c.querySelectorAll("[data-thread]")];
    expect(cardsBefore[0]?.textContent).toContain("Brand new page note");
    expect(cardsBefore[1]?.textContent).toContain("Older page note");
    expect(cardsBefore[2]?.textContent).toContain("Inline comment");

    // After server reconciliation (even on an equal timestamp), it stays first
    // with no jump or duplicate.
    await act(async () => {
      releasePost();
    });
    await waitFor(() =>
      expect(c.querySelector("[data-comment='srv-top-c']")).not.toBeNull(),
    );
    const cardsAfter = [...c.querySelectorAll("[data-thread]")];
    expect(cardsAfter.map((el) => el.getAttribute("data-thread"))).toEqual([
      "srv-top",
      "n-existing",
      "t-inline",
    ]);
  });
});

describe("a mention being sent keeps the agent's face (#5687)", () => {
  it("copies the face and the person from the picker's roster", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const face = {
      linked: true,
      product: "Claude Code",
      animal: { id: "fox", color: 2 },
    };
    const base = { online: true, lastActiveAt: null, machine: null };
    qc.setQueryData(
      ["comment-agents", OWNED],
      [
        { ...base, ...face, key: "role:mine", name: "Product", owner: null },
        {
          ...base,
          key: "agent:theirs",
          name: "Bot (Ada)",
          owner: "Ada",
          linked: true,
          appKind: "kiro",
        },
        {
          ...base,
          key: "hosted:assistant",
          name: "Assistant",
          hosted: true,
        },
      ],
    );
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(list([note("t1", [mine("c1", "root")])])),
      ),
      // Never answers: the reply stays in flight.
      http.post(
        `*${R.commentReplies(OWNED, "t1")}`,
        () => new Promise<Response>(() => {}),
      ),
    );
    const { result } = renderHook(
      () => ({ reply: useReply(OWNED), threads: useThreads(OWNED, true) }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.threads.data).toBeDefined());
    act(() =>
      result.current.reply.mutate({
        thread: "t1",
        body: "hi",
        mentions: [
          { key: "role:mine" },
          { key: "agent:theirs" },
          { key: "hosted:assistant" },
        ],
      }),
    );
    await waitFor(() =>
      expect(result.current.threads.data?.threads[0]?.comments).toHaveLength(2),
    );
    expect(
      result.current.threads.data?.threads[0]?.comments[1]?.mentions,
    ).toStrictEqual([
      { key: "role:mine", name: "Product", ...face, delivery: "queued" },
      {
        key: "agent:theirs",
        name: "Bot (Ada)",
        for: "Ada",
        linked: true,
        appKind: "kiro",
        delivery: "queued",
      },
      {
        key: "hosted:assistant",
        name: "Assistant",
        hosted: true,
        delivery: "queued",
      },
    ]);
  });
});

describe("overlayPending", () => {
  const pend = (thread: string | null, body: string, known: string[]) => ({
    tmp: `tmp-${body}`,
    thread,
    comment: {
      ...mine(`tmp-${body}`, body),
      can: { edit: false, delete: false },
    },
    tmpThread:
      thread === null
        ? note(`tmp-t-${body}`, [
            {
              ...mine(`tmp-${body}`, body),
              can: { edit: false, delete: false },
            },
          ])
        : undefined,
    known: new Set(known),
  });
  it("adds a pending reply after the thread's comments", () => {
    const data = list([note("t1", [mine("c1", "root")])]);
    const out = overlayPending(data, [pend("t1", "hi", ["t1", "c1"])]);
    expect(out.threads[0]?.comments.map((c) => c.body)).toEqual(["root", "hi"]);
  });
  it("drops a pending reply once the list carries it, never both", () => {
    const data = list([note("t1", [mine("c1", "root"), mine("c2", "hi")])]);
    const out = overlayPending(data, [pend("t1", "hi", ["t1", "c1"])]);
    expect(out).toBe(data);
  });
  it("two posts with the same words stay two until each is carried", () => {
    const data = list([note("t1", [mine("c1", "root"), mine("c2", "same")])]);
    const out = overlayPending(data, [
      pend("t1", "same", ["t1", "c1"]),
      { ...pend("t1", "same", ["t1", "c1"]), tmp: "tmp-b" },
    ]);
    expect(out.threads[0]?.comments).toHaveLength(3);
  });
  it("a new thread is laid over the list and counted open", () => {
    const out = overlayPending(list([]), [pend(null, "new", [])]);
    expect(out.threads).toHaveLength(1);
    expect(out.open).toBe(1);
  });
  it("prepends rapid pending whole-page notes without collapsing identical bodies (#5281)", () => {
    const existing = note("t-old", [mine("c-old", "older")]);
    const p1 = pend(null, "Same body", ["t-old", "c-old"]);
    const p2 = {
      ...pend(null, "Same body", ["t-old", "c-old"]),
      tmp: "tmp-Same body-2",
      tmpThread: note("tmp-t-Same body-2", [
        {
          ...mine("tmp-Same body-2", "Same body"),
          can: { edit: false, delete: false },
        },
      ]),
    };
    const out = overlayPending(list([existing]), [p1, p2]);
    expect(out.threads.map((t) => t.id)).toEqual([
      "tmp-t-Same body-2",
      "tmp-t-Same body",
      "t-old",
    ]);
    expect(out.open).toBe(3);
  });

  it("does not let an unrelated inline thread with identical body consume a pending page note (#5281)", () => {
    const inlineSameBody: CommentThread = {
      id: "t-inline-same",
      anchor: {
        kind: "text",
        version: 1,
        exact: "hero headline",
        prefix: "",
        suffix: "",
      },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-20T01:55:00.000Z",
      comments: [mine("c-inline-same", "Identical words")],
    };
    const out = overlayPending(list([inlineSameBody]), [
      pend(null, "Identical words", []),
    ]);
    expect(out.threads.map((t) => t.id)).toEqual([
      "tmp-t-Identical words",
      "t-inline-same",
    ]);
    expect(out.open).toBe(2);
  });

  it("distinguishes slide notes, multi-page pins, and element paths in overlayPending (#5281)", () => {
    // 1. Whole-page note vs slide-specific note
    const slideNote: CommentThread = {
      ...note("t-slide", [mine("c-slide", "Same text")]),
      anchor: { kind: "note", slideId: "slide-2" },
    };
    const outSlide = overlayPending(list([slideNote]), [
      pend(null, "Same text", []),
    ]);
    expect(outSlide.threads).toHaveLength(2);

    // 2. Same pin coordinates on different PDF pages
    const pinPage1: CommentThread = {
      ...note("t-pin-p1", [mine("c-pin-p1", "Pin text")]),
      anchor: {
        kind: "pin",
        version: 1,
        page: 1,
        x: 0.5,
        y: 0.5,
        contentHash: "h1",
      },
    };
    const pendingPinPage2 = {
      ...pend(null, "Pin text", []),
      tmpThread: {
        ...note("tmp-pin-p2", [mine("tmp-c-pin-p2", "Pin text")]),
        anchor: {
          kind: "pin" as const,
          version: 1,
          page: 2,
          x: 0.5,
          y: 0.5,
          contentHash: "h1",
        },
      },
    };
    const outPin = overlayPending(list([pinPage1]), [pendingPinPage2]);
    expect(outPin.threads).toHaveLength(2);

    // 3. Different element paths
    const elA: CommentThread = {
      ...note("t-el-a", [mine("c-el-a", "El text")]),
      anchor: {
        kind: "element",
        version: 1,
        path: "#section-a",
        label: "Section A",
        x: 0.5,
        y: 0.5,
      },
    };
    const pendingElB = {
      ...pend(null, "El text", []),
      tmpThread: {
        ...note("tmp-el-b", [mine("tmp-c-el-b", "El text")]),
        anchor: {
          kind: "element" as const,
          version: 1,
          path: "#section-b",
          label: "Section B",
          x: 0.5,
          y: 0.5,
        },
      },
    };
    const outEl = overlayPending(list([elA]), [pendingElB]);
    expect(outEl.threads).toHaveLength(2);

    // 4. Different pin content hashes -> 2 cards
    const pinHashA: CommentThread = {
      ...note("t-pin-ha", [mine("c-pin-ha", "Hash pin")]),
      anchor: {
        kind: "pin",
        version: 1,
        x: 0.3,
        y: 0.4,
        contentHash: "hash-aaa",
      },
    };
    const pendingPinHashB = {
      ...pend(null, "Hash pin", []),
      tmpThread: {
        ...note("tmp-pin-hb", [mine("tmp-c-pin-hb", "Hash pin")]),
        anchor: {
          kind: "pin" as const,
          version: 1,
          x: 0.3,
          y: 0.4,
          contentHash: "hash-bbb",
        },
      },
    };
    expect(
      overlayPending(list([pinHashA]), [pendingPinHashB]).threads,
    ).toHaveLength(2);

    // 5. Same note anchor, different known thread versions -> 2 cards
    const noteV2: CommentThread = {
      ...note("t-note-v2", [mine("c-note-v2", "Versioned note")]),
      version: 2,
    };
    expect(
      overlayPending(list([noteV2]), [pend(null, "Versioned note", [])])
        .threads,
    ).toHaveLength(2);

    // 6 & 7. Equivalent slide edit & nested slide box with reordered properties -> 1 card
    const slideEditServer: CommentThread = {
      ...note("t-se", [mine("c-se", "Slide edit")]),
      anchor: {
        kind: "note",
        suggestionId: "s-1",
        slideId: "sl-1",
        elementId: "el-1",
        slideEdit: {
          op: "box",
          label: "Title",
          before: { x: 1, y: 2, w: 10, h: 20 },
          after: { x: 3, y: 4, w: 10, h: 20 },
        },
      },
    };
    const slideEditPending = {
      ...pend(null, "Slide edit", []),
      tmpThread: {
        ...note("tmp-se", [mine("tmp-c-se", "Slide edit")]),
        anchor: {
          kind: "note" as const,
          suggestionId: "s-1",
          slideId: "sl-1",
          elementId: "el-1",
          slideEdit: {
            after: { h: 20, w: 10, y: 4, x: 3 },
            before: { h: 20, w: 10, y: 2, x: 1 },
            label: "Title",
            op: "box" as const,
          },
        },
      },
    };
    expect(
      overlayPending(list([slideEditServer]), [slideEditPending]).threads,
    ).toHaveLength(1);

    // 8 & 9. Omitted text/pin version where server resolves current version 2 -> 1 card
    const textV2: CommentThread = {
      ...note("t-tv2", [mine("c-tv2", "Text v2")]),
      version: 2,
      anchor: {
        kind: "text",
        version: 2,
        exact: "hello",
        prefix: "",
        suffix: "",
      },
    };
    const pendingTextOmittedV = {
      ...pend(null, "Text v2", []),
      explicitVersion: false,
      tmpThread: {
        ...note("tmp-tv2", [mine("tmp-c-tv2", "Text v2")]),
        version: 1,
        anchor: {
          kind: "text" as const,
          version: 1,
          exact: "hello",
          prefix: "",
          suffix: "",
        },
      },
    };
    expect(
      overlayPending(list([textV2]), [pendingTextOmittedV]).threads,
    ).toHaveLength(1);

    const pinV2: CommentThread = {
      ...note("t-pv2", [mine("c-pv2", "Pin v2")]),
      version: 2,
      anchor: {
        kind: "pin",
        version: 2,
        x: 0.2,
        y: 0.3,
        contentHash: "server-stamped-hash",
      },
    };
    const pendingPinOmittedV = {
      ...pend(null, "Pin v2", []),
      explicitVersion: false,
      tmpThread: {
        ...note("tmp-pv2", [mine("tmp-c-pv2", "Pin v2")]),
        version: 1,
        anchor: {
          kind: "pin" as const,
          version: 1,
          x: 0.2,
          y: 0.3,
          contentHash: "",
        },
      },
    };
    expect(
      overlayPending(list([pinV2]), [pendingPinOmittedV]).threads,
    ).toHaveLength(1);

    // 10. HTML text anchor with server-stripped block hint -> 1 card
    const htmlServerText: CommentThread = {
      ...note("t-html", [mine("c-html", "HTML quote")]),
      anchor: {
        kind: "text",
        version: 1,
        exact: "paragraph",
        prefix: "",
        suffix: "",
      },
    };
    const pendingHtmlWithBlock = {
      ...pend(null, "HTML quote", []),
      tmpThread: {
        ...note("tmp-html", [mine("tmp-c-html", "HTML quote")]),
        anchor: {
          kind: "text" as const,
          version: 1,
          exact: "paragraph",
          prefix: "",
          suffix: "",
          block: { path: "main > p:nth-of-type(2)", line: 12 },
        },
      },
    };
    expect(
      overlayPending(list([htmlServerText]), [pendingHtmlWithBlock]).threads,
    ).toHaveLength(1);
  });
});

describe("picking an option on an ask shows at once", () => {
  const answerPath = `*${R.commentAnswer(OWNED, "t-ask", "c-ask")}`;
  const pick = (optionId: string, by = "me", yes = true) => ({
    optionId,
    by: {
      kind: "user" as const,
      id: by,
      name: by === "me" ? "Me" : "Sam",
      me: by === "me",
    },
    at: "2026-11-12T11:00:00Z",
    typed: true,
    yes,
  });
  const ask = (
    answer?: ReturnType<typeof pick>,
    extra = {},
  ): CommentThread => ({
    ...note("t-ask", [
      {
        ...mine("c-ask", "Which layout?"),
        author: { kind: "agent", id: "u1", name: "OA Product", me: false },
        can: { edit: false, delete: false },
        ask: {
          question: "Which layout?",
          options: [
            { id: "a", label: "List only" },
            { id: "b", label: "Side by side" },
          ],
          to: [{ kind: "user", id: "me", name: "Me", me: true }],
          closed: false,
          ...(answer ? { answer } : {}),
          ...extra,
        },
      },
    ]),
  });
  const serve = (get: () => CommentThread) =>
    server.use(
      http.get(`*${R.comments(OWNED)}`, () => HttpResponse.json(list([get()]))),
    );
  const opt = (c: HTMLElement, id: string) =>
    c.querySelector<HTMLButtonElement>(
      `[data-option="${id}"]`,
    ) as HTMLButtonElement;

  async function pickAndResolve(
    hold: "POST" | "PATCH" = "POST",
    folded = false,
  ) {
    const writes: string[] = [];
    let thread = ask();
    if (folded) {
      thread.comments.unshift(mine("root", "Publication dates"));
      thread.comments.push(
        mine("r1", "Earlier reply"),
        mine("r2", "Last reply"),
      );
    }
    let release!: (failure?: Response) => void;
    const held = new Promise<Response | undefined>((done) => {
      release = done;
    });
    serve(() => thread);
    server.use(
      http.get(`*${R.me}`, () => HttpResponse.json(fixtures.me)),
      http.post(answerPath, async ({ request }) => {
        writes.push("POST");
        const failure = hold === "POST" && writes.length === 1 && (await held);
        if (failure) return failure;
        const { optionId } = (await request.json()) as { optionId: string };
        thread = ask(pick(optionId));
        return HttpResponse.json(thread.comments[0]);
      }),
      http.patch(`*${R.commentThread(OWNED, thread.id)}`, async () => {
        writes.push("PATCH");
        const failure = hold === "PATCH" && writes.length === 2 && (await held);
        if (failure) return failure;
        thread = { ...thread, status: "resolved" };
        return HttpResponse.json(thread);
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    if (folded)
      fireEvent.click(await within(c).findByText("Show 2 earlier replies"));
    await within(c).findByRole("button", { name: /List only/ });
    const resolve = () => within(c).getByRole("button", { name: "Resolve" });
    return { c, resolve, writes, release, saved: () => thread };
  }

  it.each(["grace", "Send now"] as const)(
    "#5014 Resolve waits for the pick (%s) before hiding the thread or sending PATCH",
    async (mode) => {
      const { c, resolve, writes, release, saved } = await pickAndResolve();
      fireEvent.click(opt(c, "a"));
      if (mode === "Send now") fireEvent.click(within(c).getByText("Send now"));
      fireEvent.click(resolve());
      await settle();
      expect(writes).toEqual(["POST"]);
      expect(resolve()).toBeDisabled();
      // A live GET and the original deadline cannot drop or duplicate the pick.
      await act(() =>
        lastClient.invalidateQueries({ queryKey: commentsKey(OWNED) }),
      );
      await settle(5000);
      expect(writes).toEqual(["POST"]);
      release();
      await settle();
      expect(writes).toEqual(["POST", "PATCH"]);
      expect(saved().status).toBe("resolved");
      expect(saved().comments[0]?.ask?.answer?.optionId).toBe("a");
      expect(c.querySelector("[data-thread]")).toBeNull();
    },
  );

  it.each([409, 500, 0] as const)(
    "#5014 #5015 a failed pick cancels Resolve, shows the error and allows retry (status %i)",
    async (status) => {
      const { c, resolve, writes, release, saved } = await pickAndResolve();
      fireEvent.click(opt(c, "a"));
      fireEvent.click(resolve());
      release(
        status ? new HttpResponse(null, { status }) : HttpResponse.error(),
      );
      await settle();
      expect(writes).toEqual(["POST"]);
      expect(saved().status).toBe("open");
      expect(saved().comments[0]?.ask?.answer).toBeUndefined();
      expect(within(c).getByRole("alert")).toHaveTextContent(
        status === 409
          ? "The agent already closed this ask"
          : "Couldn't send your answer. Try again.",
      );
      expect(opt(c, "a")).toBeEnabled();
      expect(opt(c, "a")).not.toHaveAttribute("aria-pressed", "true");
      expect(resolve()).toBeEnabled();
      fireEvent.click(opt(c, "b"));
      fireEvent.click(resolve());
      await settle();
      expect(writes).toEqual(["POST", "POST", "PATCH"]);
      expect(saved().comments[0]?.ask?.answer?.optionId).toBe("b");
    },
  );

  it("#5014 a failed pick in an earlier reply remains visible for retry", async () => {
    const { c, resolve, writes, release } = await pickAndResolve("POST", true);
    fireEvent.click(opt(c, "a"));
    fireEvent.click(resolve());
    await settle();
    release(HttpResponse.error());
    await settle();
    expect(writes).toEqual(["POST"]);
    expect(within(c).getByRole("alert")).toHaveTextContent(
      "Couldn't send your answer.",
    );
    expect(opt(c, "a")).toBeEnabled();
  });

  it("#5014 reports an inline refusal in the resolving thread when the slot is gone", async () => {
    const { c, resolve, writes, release } = await pickAndResolve();
    const slot = renderHook(() => useAnswerAsk(OWNED, { inline: true }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={lastClient}>
          {children}
        </QueryClientProvider>
      ),
    });
    act(() =>
      slot.result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
        waitForServer: true,
      }),
    );
    slot.unmount();
    fireEvent.click(resolve());
    release(HttpResponse.error());
    await settle();
    expect(writes).toEqual(["POST"]);
    expect(within(c).getByRole("alert")).toHaveTextContent(
      "Couldn't send your answer.",
    );
    fireEvent.click(opt(c, "b"));
    fireEvent.click(within(c).getByText("Send now"));
    await settle();
    expect(writes).toEqual(["POST", "POST"]);
    expect(within(c).queryByRole("alert")).toBeNull();
  });

  it("#5014 a refused Resolve restores the thread with the saved answer and an error", async () => {
    const { c, resolve, writes, release } = await pickAndResolve("PATCH");
    fireEvent.click(opt(c, "a"));
    fireEvent.click(resolve());
    await settle();
    expect(writes).toEqual(["POST", "PATCH"]);
    expect(c.querySelector("[data-thread]")).toBeNull();
    release(
      HttpResponse.json(
        { error: { code: "forbidden", message: "Denied" } },
        { status: 403 },
      ),
    );
    await settle();
    expect(within(c).getByRole("alert")).toHaveTextContent(
      "You can't do that on this comment.",
    );
    expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(resolve());
    await settle();
    expect(writes).toEqual(["POST", "PATCH", "PATCH"]);
  });

  it("#5014 Undo followed by Resolve never submits the canceled pick", async () => {
    const { c, resolve, writes } = await pickAndResolve();
    fireEvent.click(opt(c, "a"));
    fireEvent.click(within(c).getByText("Undo send"));
    fireEvent.click(resolve());
    await settle(5000);
    expect(writes).toEqual(["PATCH"]);
  });

  it("shows the pick immediately before the server answers, then reconciles directly from the POST response", async () => {
    let answer: ReturnType<typeof pick> | undefined;
    let resolvePost!: (res: Response) => void;
    let getCount = 0;
    let blockRefetch = false;
    let resolveRefetch!: () => void;
    const refetchGate = new Promise<void>((r) => {
      resolveRefetch = r;
    });
    server.use(
      http.get(`*${R.comments(OWNED)}`, async () => {
        getCount++;
        if (blockRefetch) await refetchGate;
        return HttpResponse.json(list([ask(answer)]));
      }),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /List only/ }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Send now" }));
    // Immediately on click + Send now (before POST resolves): selection is
    // marked with aria-pressed and ul[data-sending] marks save in flight;
    // confirmed decided tag waits for the server under Undo Send (always on).
    await waitFor(() =>
      expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(opt(c, "a").querySelector("[data-decided-tag]")).toBeNull();
    expect(c.querySelector("ul[data-sending]")).not.toBeNull();

    // Block subsequent GET refetches to prove onSuccess reconciles directly from POST.
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"));
    blockRefetch = true;
    const getsBeforeResolve = getCount;
    answer = pick("a");
    const serverComment = ask(answer).comments[0] as Comment;
    await act(async () => {
      resolvePost(HttpResponse.json(serverComment));
    });
    await waitFor(() => expect(c.querySelector("ul[data-sending]")).toBeNull());
    expect(c.querySelectorAll("[data-decided-tag]")).toHaveLength(1);
    expect(opt(c, "a").querySelector("[data-decided-tag]")).toHaveTextContent(
      "✓ You decided",
    );
    expect(getCount).toBeGreaterThanOrEqual(getsBeforeResolve);
    resolveRefetch();
  });

  it("ask card immediately renders decided state on click and reconciles on POST resolve", async () => {
    let answer: ReturnType<typeof pick> | undefined;
    let resolvePost!: (res: Response) => void;
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(list([ask(answer)])),
      ),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /List only/ }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Send now" }));
    // Immediately before POST resolves: selection and in-flight marker show;
    // decided tag waits for server confirmation under Undo Send (always on).
    await waitFor(() =>
      expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(c.querySelector("[data-decided-tag]")).toBeNull();
    expect(c.querySelector("[data-own-words]")).toBeNull();
    expect(c.querySelector("ul[data-sending]")).not.toBeNull();

    await waitFor(() => expect(resolvePost).toBeTypeOf("function"));
    answer = pick("a");
    const serverComment = ask(answer).comments[0] as Comment;
    await act(async () => {
      resolvePost(HttpResponse.json(serverComment));
    });
    await waitFor(() => expect(c.querySelector("ul[data-sending]")).toBeNull());
    expect(c.querySelector("[data-decided-tag]")).toHaveTextContent(
      "✓ You decided",
    );
  });

  it("changing a pick renders immediately and rolls back to prior pick with error on failure", async () => {
    let resolvePost!: (res: Response) => void;
    serve(() => ask(pick("b")));
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await waitFor(() =>
      expect(opt(c, "b").querySelector("[data-decided-tag]")).toHaveTextContent(
        "✓ You decided",
      ),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    fireEvent.click(within(c).getByRole("button", { name: /List only/ }));
    fireEvent.click(within(c).getByRole("button", { name: "Send now" }));
    // While POST is in flight under Undo Send (always on), prior confirmed
    // pick stays until the server confirms or refuses with 409.
    await waitFor(() =>
      expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(c.querySelector("ul[data-sending]")).not.toBeNull();
    // Server refuses with 409: keeps prior confirmed pick B and shows the error.
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 409 }));
    });
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "The agent already closed this ask, so it can't be changed.",
    );
    await waitFor(() =>
      expect(opt(c, "b").querySelector("[data-decided-tag]")).toHaveTextContent(
        "✓ You decided",
      ),
    );
    expect(opt(c, "b")).toHaveAttribute("aria-pressed", "true");
  });

  it("weigh-in pick renders immediately before POST resolves and rolls back cleanly on error", async () => {
    let resolvePost!: (res: Response) => void;
    const decider = {
      kind: "user" as const,
      id: "sam",
      name: "Sam",
      me: false,
    };
    const weighThread = () =>
      ask(undefined, {
        role: "weigh",
        decider,
        to: [{ kind: "user", id: "me", name: "Me", me: true }, decider],
        picks: [],
      });
    serve(weighThread);
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /List only/ }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Send now" }));
    // While POST is in flight under Undo Send (always on), aria-pressed shows
    // the pending choice without prematurely claiming "Your view is in".
    await waitFor(() =>
      expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(within(c).queryByText(/Your view is in/)).toBeNull();
    expect(c.querySelector("ul[data-sending]")).not.toBeNull();

    // Server refuses: rolls back to unweighed state and surfaces error.
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 500 }));
    });
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "Couldn't send your answer. Try again.",
    );
    expect(within(c).queryByText(/Your view is in/)).toBeNull();
    expect(c.querySelector("[data-weigh-names]")).toBeNull();
  });

  it("own-words answer renders green decided box immediately and rolls back on error", async () => {
    let resolvePost!: (res: Response) => void;
    serve(() => ask());
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Something else/ }),
    );
    const ownBox = c.querySelector("[data-own-words-box]") as HTMLElement;
    const box = within(ownBox).getByRole("textbox");
    fireEvent.change(box, { target: { value: "Use hybrid tabs" } });
    fireEvent.click(
      within(ownBox).getByRole("button", { name: "Decide: my own answer" }),
    );

    // Immediately shows the green own-words decided box before POST resolves.
    await waitFor(() =>
      expect(c.querySelector("[data-own-decided]")).not.toBeNull(),
    );
    expect(c.querySelector("[data-own-words-text]")?.textContent).toBe(
      "Use hybrid tabs",
    );

    // Server failure rolls back and reopens the box with the typed words intact.
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 500 }));
    });
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "Couldn't send your answer. Try again.",
    );
    expect(c.querySelector("[data-own-decided]")).toBeNull();
    expect(
      within(c.querySelector("[data-own-words-box]") as HTMLElement).getByRole(
        "textbox",
      ),
    ).toHaveValue("Use hybrid tabs");
  });

  it("rapid pick changes keep the newest pick and never corrupt rollback with stale responses", async () => {
    const pending: Array<(res: Response) => void> = [];
    let currentAnswer: ReturnType<typeof pick> | undefined;
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(list([ask(currentAnswer)])),
      ),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            pending.push(r);
          }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    // Click A (POST #1 in flight)
    fireEvent.click(
      await within(c).findByRole("button", { name: /List only/ }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true");
    expect(opt(c, "a").querySelector("[data-decided-tag]")).toBeNull();

    // POST #1 settles with Option A: confirmed decided tag shows.
    currentAnswer = pick("a");
    const commentA = ask(currentAnswer).comments[0] as Comment;
    await act(async () => {
      pending[0]?.(HttpResponse.json(commentA));
    });
    await waitFor(() =>
      expect(opt(c, "a").querySelector("[data-decided-tag]")).toHaveTextContent(
        "✓ You decided",
      ),
    );

    // Click Change -> B and send (POST #2 in flight).
    fireEvent.click(within(c).getByRole("button", { name: "Change" }));
    fireEvent.click(within(c).getByRole("button", { name: /Side by side/ }));
    fireEvent.click(within(c).getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(opt(c, "b")).toHaveAttribute("aria-pressed", "true");

    // Now POST #2 fails with 500: rolls back to POST #1's confirmed A (not unanswered!).
    await act(async () => {
      pending[1]?.(new HttpResponse(null, { status: 500 }));
    });
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "Couldn't send your answer. Try again.",
    );
    await waitFor(() =>
      expect(opt(c, "a").querySelector("[data-decided-tag]")).toHaveTextContent(
        "✓ You decided",
      ),
    );
    expect(opt(c, "a")).toHaveAttribute("aria-pressed", "true");
  });

  it("patches comments, ask-slots, and decisions caches optimistically, reconciles in onSuccess, and rolls back cleanly", async () => {
    const qc = new QueryClient();
    // Prevent background invalidation from masking direct cache patching & onSuccess reconciliation.
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    const initialThread = ask();
    const initialAsk = initialThread.comments[0]?.ask as NonNullable<
      Comment["ask"]
    >;
    const slotItem: AskSlot = {
      key: "layout",
      home: { artifactId: OWNED, title: "Landing page" },
      threadId: "t-ask",
      commentId: "c-ask",
      ask: initialAsk,
      author: { kind: "agent", id: "u1", name: "OA Product", me: false },
    };
    const decisionsData: DecisionsList = {
      items: [
        {
          id: "ask:c-ask",
          status: "open",
          artifact: { id: OWNED, title: "Landing page" },
          threadId: "t-ask",
          commentId: "c-ask",
          question: "Which layout?",
          answer: null,
          actor: { kind: "agent", id: "u1", name: "OA Product", me: false },
          decidedByMe: false,
          at: "2026-11-12T10:00:00Z",
          href: `/a/${OWNED}?thread=t-ask`,
        },
      ],
    };
    qc.setQueryData(commentsKey(OWNED), list([initialThread]));
    qc.setQueryData(askSlotsKey(OWNED), [slotItem]);
    qc.setQueryData(decisionsKey, decisionsData);

    const pendingPosts: Array<(res: Response) => void> = [];
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            pendingPosts.push(r);
          }),
      ),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });

    // 1. Fire optimistic mutation -> all 3 caches update immediately, yes: false preserved.
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(1));
    const optComment = qc.getQueryData<CommentList>(commentsKey(OWNED))
      ?.threads[0]?.comments[0];
    const optSlot = qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0];
    const optDecision = qc.getQueryData<DecisionsList>(decisionsKey)?.items[0];
    expect(optComment?.ask?.answer?.optionId).toBe("a");
    expect(optComment?.ask?.answer?.yes).toBe(false);
    expect(isSendingAnswer(optComment?.ask?.answer)).toBe(true);
    expect(optSlot?.ask.answer?.optionId).toBe("a");
    expect(optSlot?.ask.answer?.yes).toBe(false);
    expect(optDecision?.status).toBe("decided");
    expect(optDecision?.answer).toBe("List only");
    expect(optDecision?.decidedByMe).toBe(true);

    // 2. Server resolves -> onSuccess reconciles all 3 caches directly without refetching.
    const confirmed = ask(pick("a")).comments[0] as Comment;
    await act(async () => {
      pendingPosts[0]?.(HttpResponse.json(confirmed));
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const settledComment = qc.getQueryData<CommentList>(commentsKey(OWNED))
      ?.threads[0]?.comments[0];
    const settledSlot = qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0];
    const settledDecision =
      qc.getQueryData<DecisionsList>(decisionsKey)?.items[0];
    expect(isSendingAnswer(settledComment?.ask?.answer)).toBe(false);
    expect(settledComment?.ask?.answer?.yes).toBe(true);
    expect(settledComment?.ask?.answer?.at).toBe("2026-11-12T11:00:00Z");
    expect(isSendingAnswer(settledSlot?.ask.answer)).toBe(false);
    expect(settledSlot?.ask.answer?.yes).toBe(true);
    expect(settledDecision?.at).toBe("2026-11-12T11:00:00Z");

    // 3. Subsequent change fails with network error -> all 3 caches roll back to confirmed A.
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "b",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(2));
    expect(
      qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]?.comments[0]
        ?.ask?.answer?.optionId,
    ).toBe("b");
    expect(
      qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0]?.ask.answer?.optionId,
    ).toBe("b");
    expect(qc.getQueryData<DecisionsList>(decisionsKey)?.items[0]?.answer).toBe(
      "Side by side",
    );

    await act(async () => {
      pendingPosts[1]?.(HttpResponse.error());
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(
      qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]?.comments[0]
        ?.ask?.answer?.optionId,
    ).toBe("a");
    expect(
      qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0]?.ask.answer?.optionId,
    ).toBe("a");
    expect(qc.getQueryData<DecisionsList>(decisionsKey)?.items[0]?.answer).toBe(
      "List only",
    );
  });

  it("rolls back to unanswered on an error, shows the error and focuses the option", async () => {
    serve(() => ask());
    server.use(
      http.post(answerPath, async () => {
        await delay(150);
        return new HttpResponse(null, { status: 500 });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    expect(await within(c).findByRole("alert")).toHaveTextContent(
      "Couldn't send your answer. Try again.",
    );
    expect(within(c).queryByText(/You picked/)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(opt(c, "b")));
  });

  it("a 409 shows the answer the server has, not ours", async () => {
    let answer: ReturnType<typeof pick> | undefined;
    serve(() => ask(answer));
    server.use(
      http.post(answerPath, async () => {
        await delay(100);
        answer = pick("a", "sam", false);
        return new HttpResponse(null, { status: 409 });
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Side by side/ }),
    );
    await waitFor(() =>
      expect(opt(c, "a").querySelector("[data-decided-tag]")).toHaveTextContent(
        "✓ Sam decided",
      ),
    );
    expect(opt(c, "b").querySelector("[data-decided-tag]")).toBeNull();
  });

  it("an ask an old server marks confirm: passkey is answered like any other (#2864)", async () => {
    // The schema does not carry `confirm`, so seed the cache directly.
    const qc = new QueryClient();
    qc.setQueryData(
      commentsKey(OWNED),
      list([ask(undefined, { confirm: "passkey" })]),
    );
    server.use(
      http.post(answerPath, async () => {
        await delay(300);
        return HttpResponse.json({});
      }),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    await waitFor(() => expect(result.current.isPending).toBe(true));
    const cached = qc.getQueryData<CommentList>(commentsKey(OWNED));
    expect(cached?.threads[0]?.comments[0]?.ask?.answer?.optionId).toBe("a");
  });

  it("out-of-order settlement (i): click A, click B, B rejects 409, then A resolves OK keeps confirmed A", async () => {
    const qc = new QueryClient();
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    const initialThread = ask(undefined, {
      options: [
        { id: "a", label: "List only" },
        { id: "b", label: "Side by side" },
        { id: "c", label: "Cards" },
      ],
    });
    const initialAsk = initialThread.comments[0]?.ask as NonNullable<
      Comment["ask"]
    >;
    const slotItem: AskSlot = {
      key: "layout",
      home: { artifactId: OWNED, title: "Landing page" },
      threadId: "t-ask",
      commentId: "c-ask",
      ask: initialAsk,
      author: { kind: "agent", id: "u1", name: "OA Product", me: false },
    };
    const decisionsData: DecisionsList = {
      items: [
        {
          id: "ask:c-ask",
          status: "open",
          artifact: { id: OWNED, title: "Landing page" },
          threadId: "t-ask",
          commentId: "c-ask",
          question: "Which layout?",
          answer: null,
          actor: { kind: "agent", id: "u1", name: "OA Product", me: false },
          decidedByMe: false,
          at: "2026-11-12T10:00:00Z",
          href: `/a/${OWNED}?thread=t-ask`,
        },
      ],
    };
    qc.setQueryData(commentsKey(OWNED), list([initialThread]));
    qc.setQueryData(askSlotsKey(OWNED), [slotItem]);
    qc.setQueryData(decisionsKey, decisionsData);

    const pendingPosts: Array<(res: Response) => void> = [];
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            pendingPosts.push(r);
          }),
      ),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });

    // Click A (seq 1), then Click B (seq 2).
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "b",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(2));
    expect(
      qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]?.comments[0]
        ?.ask?.answer?.optionId,
    ).toBe("b");

    // B rejects with 409 while A is still pending.
    await act(async () => {
      pendingPosts[1]?.(new HttpResponse(null, { status: 409 }));
    });
    // Now A resolves OK (GETs blocked) -> A MUST be shown settled in all caches!
    const confirmedA = ask(pick("a")).comments[0] as Comment;
    await act(async () => {
      pendingPosts[0]?.(HttpResponse.json(confirmedA));
    });
    await waitFor(() =>
      expect(
        isSendingAnswer(
          qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
            ?.comments[0]?.ask?.answer,
        ),
      ).toBe(false),
    );
    const commentAfter = qc.getQueryData<CommentList>(commentsKey(OWNED))
      ?.threads[0]?.comments[0];
    const slotAfter = qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0];
    const decisionAfter =
      qc.getQueryData<DecisionsList>(decisionsKey)?.items[0];
    expect(commentAfter?.ask?.answer?.optionId).toBe("a");
    expect(commentAfter?.ask?.answer?.yes).toBe(true);
    expect(slotAfter?.ask.answer?.optionId).toBe("a");
    expect(slotAfter?.ask.answer?.yes).toBe(true);
    expect(decisionAfter?.status).toBe("decided");
    expect(decisionAfter?.answer).toBe("List only");
  });

  it("out-of-order settlement (ii): click A, click B, B resolves OK, click C, C rejects 409 while A still pending preserves confirmed B", async () => {
    const qc = new QueryClient();
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    const initialThread = ask(undefined, {
      options: [
        { id: "a", label: "List only" },
        { id: "b", label: "Side by side" },
        { id: "c", label: "Cards" },
      ],
    });
    const initialAsk = initialThread.comments[0]?.ask as NonNullable<
      Comment["ask"]
    >;
    const slotItem: AskSlot = {
      key: "layout",
      home: { artifactId: OWNED, title: "Landing page" },
      threadId: "t-ask",
      commentId: "c-ask",
      ask: initialAsk,
      author: { kind: "agent", id: "u1", name: "OA Product", me: false },
    };
    const decisionsData: DecisionsList = {
      items: [
        {
          id: "ask:c-ask",
          status: "open",
          artifact: { id: OWNED, title: "Landing page" },
          threadId: "t-ask",
          commentId: "c-ask",
          question: "Which layout?",
          answer: null,
          actor: { kind: "agent", id: "u1", name: "OA Product", me: false },
          decidedByMe: false,
          at: "2026-11-12T10:00:00Z",
          href: `/a/${OWNED}?thread=t-ask`,
        },
      ],
    };
    qc.setQueryData(commentsKey(OWNED), list([initialThread]));
    qc.setQueryData(askSlotsKey(OWNED), [slotItem]);
    qc.setQueryData(decisionsKey, decisionsData);

    const pendingPosts: Array<(res: Response) => void> = [];
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            pendingPosts.push(r);
          }),
      ),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });

    // Click A (seq 1), click B (seq 2).
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "b",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(2));

    // B resolves OK first while A is still pending -> confirmed B settles immediately.
    const confirmedB = ask(pick("b"), {
      options: [
        { id: "a", label: "List only" },
        { id: "b", label: "Side by side" },
        { id: "c", label: "Cards" },
      ],
    }).comments[0] as Comment;
    await act(async () => {
      pendingPosts[1]?.(HttpResponse.json(confirmedB));
    });
    await waitFor(() =>
      expect(
        isSendingAnswer(
          qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
            ?.comments[0]?.ask?.answer,
        ),
      ).toBe(false),
    );
    expect(
      qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]?.comments[0]
        ?.ask?.answer?.optionId,
    ).toBe("b");

    // Click C (seq 3) while A is STILL pending -> optimistic C renders.
    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "c",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(3));
    expect(
      qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]?.comments[0]
        ?.ask?.answer?.optionId,
    ).toBe("c");

    // C rejects with 409 while A is STILL pending -> MUST preserve confirmed B, never roll back past B!
    await act(async () => {
      pendingPosts[2]?.(new HttpResponse(null, { status: 409 }));
    });
    await waitFor(() =>
      expect(
        qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
          ?.comments[0]?.ask?.answer?.optionId,
      ).toBe("b"),
    );
    expect(
      isSendingAnswer(
        qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
          ?.comments[0]?.ask?.answer,
      ),
    ).toBe(false);
    expect(
      qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0]?.ask.answer?.optionId,
    ).toBe("b");
    expect(qc.getQueryData<DecisionsList>(decisionsKey)?.items[0]?.answer).toBe(
      "Side by side",
    );

    // Late A settling afterwards MUST NOT clobber confirmed B either.
    const confirmedA = ask(pick("a")).comments[0] as Comment;
    await act(async () => {
      pendingPosts[0]?.(HttpResponse.json(confirmedA));
    });
    await waitFor(() => expect(qc.invalidateQueries).toHaveBeenCalled());
    expect(
      qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]?.comments[0]
        ?.ask?.answer?.optionId,
    ).toBe("b");
    expect(
      qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0]?.ask.answer?.optionId,
    ).toBe("b");
  });

  it("background GET triggered by ask Y settling never erases pending ask X in comments or live-slot caches", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const makeAskThread = (
      threadId: string,
      commentId: string,
      question: string,
      answer?: ReturnType<typeof pick>,
    ): CommentThread => ({
      ...note(threadId, [
        {
          ...mine(commentId, question),
          author: { kind: "agent", id: "u1", name: "OA Product", me: false },
          can: { edit: false, delete: false },
          ask: {
            question,
            options: [
              { id: "a", label: "Option A" },
              { id: "b", label: "Option B" },
            ],
            to: [
              { kind: "user", id: fixtures.me.user.id, name: "Ada", me: true },
            ],
            closed: false,
            ...(answer ? { answer } : {}),
          },
        },
      ]),
    });
    let yAnswer: ReturnType<typeof pick> | undefined;
    let xAnswer: ReturnType<typeof pick> | undefined;
    let commentsGets = 0;
    let liveSlotsGets = 0;
    let resolvePostX!: (res: Response) => void;
    let resolvePostY!: (res: Response) => void;

    const currentThreads = () => [
      makeAskThread("t-x", "c-x", "Question X?", xAnswer),
      makeAskThread("t-y", "c-y", "Question Y?", yAnswer),
    ];
    const currentSlots = (): AskSlot[] =>
      currentThreads().map((t) => {
        const c = t.comments[0] as Comment;
        return {
          key: t.id,
          home: { artifactId: OWNED, title: "Landing page" },
          threadId: t.id,
          commentId: c.id,
          ask: c.ask as NonNullable<Comment["ask"]>,
          author: c.author,
        };
      });

    server.use(
      http.get(`*${R.comments(OWNED)}`, () => {
        commentsGets++;
        return HttpResponse.json(list(currentThreads()));
      }),
      http.get(`*${R.askSlots(OWNED)}`, () => {
        liveSlotsGets++;
        return HttpResponse.json({
          items: currentSlots(),
          nextOffset: null,
          asOf: "2026-11-12T10:00:00Z",
        });
      }),
      http.post(
        `*${R.commentAnswer(OWNED, "t-x", "c-x")}`,
        () =>
          new Promise<Response>((r) => {
            resolvePostX = r;
          }),
      ),
      http.post(
        `*${R.commentAnswer(OWNED, "t-y", "c-y")}`,
        () =>
          new Promise<Response>((r) => {
            resolvePostY = r;
          }),
      ),
    );

    const seenRef = { current: [] as string[] };
    const marker = {
      key: "live-list",
      kind: "list" as const,
      rect: { x: 0, y: 0, width: 400, height: 200 },
    };
    const { result } = renderHook(
      () => ({
        threads: useThreads(OWNED, true),
        live: useLiveAsks(OWNED, marker, "visit-1", 1, seenRef),
        answer: useAnswerAsk(OWNED),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(result.current.threads.isSuccess).toBe(true);
      expect(result.current.live.isSuccess).toBe(true);
    });
    const commentsGetsInitial = commentsGets;
    const liveGetsInitial = liveSlotsGets;

    // Click ask X (stays pending), then click ask Y.
    act(() => {
      result.current.answer.mutate({
        thread: "t-x",
        comment: "c-x",
        optionId: "a",
      });
    });
    act(() => {
      result.current.answer.mutate({
        thread: "t-y",
        comment: "c-y",
        optionId: "b",
      });
    });
    await waitFor(() => {
      const cx = result.current.threads.data?.threads[0]?.comments[0];
      const sx = result.current.live.data?.pages[0]?.items[0];
      expect(cx?.ask?.answer?.optionId).toBe("a");
      expect(isSendingAnswer(cx?.ask?.answer)).toBe(true);
      expect(sx?.ask.answer?.optionId).toBe("a");
      expect(isSendingAnswer(sx?.ask.answer)).toBe(true);
    });

    // Ask Y settles and triggers background GETs returning server's pre-X data (Y settled, X unanswered!).
    yAnswer = pick("b");
    const serverY = makeAskThread("t-y", "c-y", "Question Y?", yAnswer)
      .comments[0] as Comment;
    await act(async () => {
      resolvePostY(HttpResponse.json(serverY));
    });
    await waitFor(() => {
      expect(commentsGets).toBeGreaterThan(commentsGetsInitial);
      expect(liveSlotsGets).toBeGreaterThan(liveGetsInitial);
    });

    // Ask Y is settled, AND ask X STILL retains its optimistic pending pick in BOTH comments and live-slot caches!
    const cxAfterY = result.current.threads.data?.threads[0]?.comments[0];
    const cyAfterY = result.current.threads.data?.threads[1]?.comments[0];
    const sxAfterY = result.current.live.data?.pages[0]?.items[0];
    const syAfterY = result.current.live.data?.pages[0]?.items[1];
    expect(cyAfterY?.ask?.answer?.optionId).toBe("b");
    expect(isSendingAnswer(cyAfterY?.ask?.answer)).toBe(false);
    expect(syAfterY?.ask.answer?.optionId).toBe("b");
    expect(isSendingAnswer(syAfterY?.ask.answer)).toBe(false);
    expect(cxAfterY?.ask?.answer?.optionId).toBe("a");
    expect(isSendingAnswer(cxAfterY?.ask?.answer)).toBe(true);
    expect(sxAfterY?.ask.answer?.optionId).toBe("a");
    expect(isSendingAnswer(sxAfterY?.ask.answer)).toBe(true);

    // Now X settles -> sending clears and server answer reconciles.
    xAnswer = pick("a");
    const serverX = makeAskThread("t-x", "c-x", "Question X?", xAnswer)
      .comments[0] as Comment;
    await act(async () => {
      resolvePostX(HttpResponse.json(serverX));
    });
    await waitFor(() => {
      expect(
        isSendingAnswer(
          result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer,
        ),
      ).toBe(false);
      expect(
        isSendingAnswer(
          result.current.live.data?.pages[0]?.items[0]?.ask.answer,
        ),
      ).toBe(false);
    });
    expect(
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer?.yes,
    ).toBe(true);
    expect(result.current.live.data?.pages[0]?.items[0]?.ask.answer?.yes).toBe(
      true,
    );
  });

  it("rollback patches only ask fields (preserving concurrent comment edits/reactions) and restores per-cache slot baselines", async () => {
    const qc = new QueryClient();
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    const thread = ask();
    const standardAsk = (thread.comments[0]?.ask ?? {}) as NonNullable<
      Comment["ask"]
    >;
    const liveSlotAsk: NonNullable<Comment["ask"]> = {
      ...standardAsk,
      answer: pick("a"),
    };
    const standardSlot: AskSlot = {
      key: "layout",
      home: { artifactId: OWNED, title: "Landing page" },
      threadId: "t-ask",
      commentId: "c-ask",
      ask: standardAsk,
      author: { kind: "agent", id: "u1", name: "OA Product", me: false },
    };
    const liveSlot: AskSlot = {
      ...standardSlot,
      ask: liveSlotAsk,
    };
    const liveKey = [
      ...askSlotsKey(OWNED),
      "list",
      "v1",
      null,
      null,
      null,
      null,
    ];
    qc.setQueryData(commentsKey(OWNED), list([thread]));
    qc.setQueryData(askSlotsKey(OWNED), [standardSlot]);
    qc.setQueryData(liveKey, {
      pages: [{ items: [liveSlot], olderCount: 1, next: undefined }],
      pageParams: [{ older: 0, newer: 0 }],
    });

    let resolvePost!: (res: Response) => void;
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });

    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "b",
      });
    });
    await waitFor(() =>
      expect(
        qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
          ?.comments[0]?.ask?.answer?.optionId,
      ).toBe("b"),
    );

    // Simulate a concurrent edit + reaction landing on the same comment while the ask POST is in flight.
    qc.setQueryData<CommentList>(commentsKey(OWNED), (cur) =>
      cur
        ? {
            ...cur,
            threads: cur.threads.map((t) => ({
              ...t,
              comments: t.comments.map((c) =>
                c.id === "c-ask"
                  ? {
                      ...c,
                      body: "Edited concurrently",
                      editedAt: "2026-11-12T12:00:00Z",
                      reactions: [
                        {
                          emoji: "👍",
                          count: 1,
                          reactedByMe: true,
                          actors: [{ id: fixtures.me.user.id, name: "Ada" }],
                        },
                      ],
                    }
                  : c,
              ),
            })),
          }
        : cur,
    );

    // Ask POST fails -> rollback MUST preserve body/editedAt/reactions and restore each slot cache's own baseline!
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 500 }));
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    const rolledComment = qc.getQueryData<CommentList>(commentsKey(OWNED))
      ?.threads[0]?.comments[0];
    expect(rolledComment?.ask?.answer).toBeUndefined();
    expect(rolledComment?.body).toBe("Edited concurrently");
    expect(rolledComment?.editedAt).toBe("2026-11-12T12:00:00Z");
    expect(rolledComment?.reactions).toHaveLength(1);
    expect(rolledComment?.reactions?.[0]?.emoji).toBe("👍");

    const rolledStandard = qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0];
    const rolledLive = qc.getQueryData<{ pages: { items: AskSlot[] }[] }>(
      liveKey,
    )?.pages[0]?.items[0];
    expect(rolledStandard?.ask.answer).toBeUndefined();
    expect(rolledLive?.ask.answer?.optionId).toBe("a");
  });

  it("updates Decisions accurately for weigh-ins with Decisions GET blocked", async () => {
    const qc = new QueryClient();
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    qc.setQueryData(qk.me, fixtures.me);
    const me = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: fixtures.me.user.name ?? "Ada",
      me: true,
    };
    const sam = { kind: "user" as const, id: "sam", name: "Sam", me: false };

    const weighAsk: NonNullable<Comment["ask"]> = {
      role: "weigh",
      decider: sam,
      question: "Preferred palette?",
      options: [
        { id: "a", label: "Warm" },
        { id: "b", label: "Cool" },
      ],
      to: [me, sam],
      picks: [],
      closed: false,
    };
    const weighThread: CommentThread = {
      ...note("t-w", [
        {
          ...mine("c-w", "Preferred palette?"),
          author: { kind: "agent", id: "u1", name: "OA Product", me: false },
          can: { edit: false, delete: false },
          ask: weighAsk,
        },
      ]),
    };
    qc.setQueryData(commentsKey(OWNED), list([weighThread]));
    qc.setQueryData<DecisionsList>(decisionsKey, {
      items: [
        {
          id: "ask:c-w",
          status: "open",
          artifact: { id: OWNED, title: "Landing page" },
          threadId: "t-w",
          commentId: "c-w",
          question: "Preferred palette?",
          answer: null,
          actor: { kind: "agent", id: "u1", name: "OA Product", me: false },
          decidedByMe: false,
          at: "2026-11-12T10:00:00Z",
          href: `/a/${OWNED}?thread=t-w`,
        },
      ],
    });

    const pendingWeigh: Array<(res: Response) => void> = [];
    server.use(
      http.post(
        `*${R.commentAnswer(OWNED, "t-w", "c-w")}`,
        () =>
          new Promise<Response>((r) => {
            pendingWeigh.push(r);
          }),
      ),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });

    // Weigh-in removes the open Decisions entry (matching server indexWeighed) and restores it on error.
    act(() => {
      result.current.mutate({
        thread: "t-w",
        comment: "c-w",
        optionId: "a",
      });
    });
    await waitFor(() => expect(pendingWeigh).toHaveLength(1));
    expect(
      qc
        .getQueryData<DecisionsList>(decisionsKey)
        ?.items.find((i) => i.commentId === "c-w"),
    ).toBeUndefined();

    // Error restores the open weigh-in entry back into Decisions.
    await act(async () => {
      pendingWeigh[0]?.(new HttpResponse(null, { status: 500 }));
    });
    await waitFor(() =>
      expect(
        qc
          .getQueryData<DecisionsList>(decisionsKey)
          ?.items.find((i) => i.commentId === "c-w")?.status,
      ).toBe("open"),
    );

    // Succeeding weigh-in removes the open entry cleanly even with Decisions GET blocked.
    act(() => {
      result.current.mutate({
        thread: "t-w",
        comment: "c-w",
        optionId: "a",
      });
    });
    await waitFor(() => expect(pendingWeigh).toHaveLength(2));
    const settledWeigh: Comment = {
      ...(weighThread.comments[0] as Comment),
      ask: {
        ...weighAsk,
        picks: [
          {
            by: me,
            optionId: "a",
            at: "2026-11-12T11:10:00Z",
            typed: true,
          },
        ],
      },
    };
    await act(async () => {
      pendingWeigh[1]?.(HttpResponse.json(settledWeigh));
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(
      qc
        .getQueryData<DecisionsList>(decisionsKey)
        ?.items.find((i) => i.commentId === "c-w"),
    ).toBeUndefined();
  });

  it("attributes optimistic weigh-in picks to the signed-in human user even when addressed through their agent", async () => {
    const qc = new QueryClient();
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    qc.setQueryData(qk.me, fixtures.me);
    const sam = { kind: "user" as const, id: "sam", name: "Sam", me: false };
    const myAgent = {
      kind: "agent" as const,
      id: "ag-claude",
      name: "Claude",
      me: true,
    };
    const agentAddressedThread = ask(undefined, {
      role: "weigh",
      decider: sam,
      to: [myAgent, sam],
      picks: [],
    });
    qc.setQueryData(commentsKey(OWNED), list([agentAddressedThread]));

    let resolvePost!: (res: Response) => void;
    server.use(
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );
    const { result } = renderHook(() => useAnswerAsk(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });

    act(() => {
      result.current.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    await waitFor(() => expect(result.current.isPending).toBe(true));

    const optPick = qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
      ?.comments[0]?.ask?.picks?.[0];
    expect(optPick?.by).toEqual({
      kind: "user",
      id: fixtures.me.user.id,
      name: fixtures.me.user.name ?? fixtures.me.user.email,
      me: true,
    });
    expect(optPick?.by.kind).toBe("user");
    expect(optPick?.by.name).not.toBe("Claude");

    resolvePost(new HttpResponse(null, { status: 500 }));
  });

  it("keeps confirmed B when a stale pre-B background GET resolves while earlier A is still pending", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const pendingPosts: Array<(res: Response) => void> = [];
    const pendingCommentGets: Array<(res: Response) => void> = [];
    const pendingSlotGets: Array<(res: Response) => void> = [];
    let initialLoaded = false;

    const makeSlot = (answer?: ReturnType<typeof pick>): AskSlot => {
      const c = ask(answer).comments[0] as Comment;
      return {
        key: "layout",
        home: { artifactId: OWNED, title: "Landing page" },
        threadId: "t-ask",
        commentId: "c-ask",
        ask: c.ask as NonNullable<Comment["ask"]>,
        author: c.author,
      };
    };

    server.use(
      http.get(`*${R.comments(OWNED)}`, () => {
        if (!initialLoaded) {
          initialLoaded = true;
          return HttpResponse.json(list([ask()]));
        }
        return new Promise<Response>((r) => {
          pendingCommentGets.push(r);
        });
      }),
      http.get(
        `*${R.askSlots(OWNED)}`,
        () =>
          new Promise<Response>((r) => {
            pendingSlotGets.push(r);
          }),
      ),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            pendingPosts.push(r);
          }),
      ),
    );

    const { result, rerender } = renderHook(
      ({ loadSlots }: { loadSlots: boolean }) => ({
        threads: useThreads(OWNED, true),
        slots: useAskSlots(OWNED, loadSlots),
        answer: useAnswerAsk(OWNED),
      }),
      {
        initialProps: { loadSlots: false },
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => expect(result.current.threads.isSuccess).toBe(true));

    // 1. Click A (seq 1), then click B (seq 2). Both POSTs stay in flight.
    act(() => {
      result.current.answer.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    act(() => {
      result.current.answer.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "b",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(2));

    // 2. Start background GETs while A and B are both pending (a cached comments
    //    refetch AND an uncached initial ask-slots load).
    rerender({ loadSlots: true });
    void qc.refetchQueries({ queryKey: commentsKey(OWNED) });
    await waitFor(() => {
      expect(pendingCommentGets).toHaveLength(1);
      expect(pendingSlotGets).toHaveLength(1);
    });

    // 3. B succeeds while A is STILL pending -> confirmed B settles immediately.
    const confirmedB = ask({
      ...pick("b"),
      at: "2026-11-12T11:01:00Z",
    }).comments[0] as Comment;
    await act(async () => {
      pendingPosts[1]?.(HttpResponse.json(confirmedB));
    });
    await waitFor(() => {
      const ans =
        result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer;
      expect(ans?.optionId).toBe("b");
      expect(ans?.yes).toBe(true);
      expect(isSendingAnswer(ans)).toBe(false);
    });

    // 4. Both pre-B background GETs now resolve with stale pre-B data while A is still pending.
    await act(async () => {
      pendingCommentGets[0]?.(HttpResponse.json(list([ask()])));
      pendingSlotGets[0]?.(HttpResponse.json([makeSlot()]));
    });
    await waitFor(() => expect(result.current.slots.isSuccess).toBe(true));

    // Confirmed B MUST stay rendered in both comments and ask-slots caches!
    const commentAfterPreB =
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer;
    const slotAfterPreB = result.current.slots.data?.[0]?.ask.answer;
    expect(commentAfterPreB?.optionId).toBe("b");
    expect(commentAfterPreB?.yes).toBe(true);
    expect(isSendingAnswer(commentAfterPreB)).toBe(false);
    expect(slotAfterPreB?.optionId).toBe("b");
    expect(slotAfterPreB?.yes).toBe(true);
    expect(isSendingAnswer(slotAfterPreB)).toBe(false);

    // 5. Even another background comments GET triggered while A is still pending
    //    returning stale pre-B answer A MUST NOT clobber confirmed B.
    void qc.refetchQueries({ queryKey: commentsKey(OWNED) });
    await waitFor(() => expect(pendingCommentGets).toHaveLength(2));
    await act(async () => {
      pendingCommentGets[1]?.(
        HttpResponse.json(
          list([ask({ ...pick("a"), at: "2026-11-12T11:00:00Z" })]),
        ),
      );
    });
    const commentAfterStaleA =
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer;
    expect(commentAfterStaleA?.optionId).toBe("b");
    expect(commentAfterStaleA?.yes).toBe(true);
    expect(isSendingAnswer(commentAfterStaleA)).toBe(false);

    // 6. Now A settles -> B remains confirmed and post-settlement GETs carry B.
    const staleConfirmedA = ask({
      ...pick("a"),
      at: "2026-11-12T11:00:00Z",
    }).comments[0] as Comment;
    await act(async () => {
      pendingPosts[0]?.(HttpResponse.json(staleConfirmedA));
    });
    await waitFor(() => expect(pendingCommentGets.length).toBeGreaterThan(2));
    await act(async () => {
      for (const r of pendingCommentGets.slice(2)) {
        r(
          HttpResponse.json(
            list([ask({ ...pick("b"), at: "2026-11-12T11:01:00Z" })]),
          ),
        );
      }
      for (const r of pendingSlotGets.slice(1)) {
        r(
          HttpResponse.json([
            makeSlot({ ...pick("b"), at: "2026-11-12T11:01:00Z" }),
          ]),
        );
      }
    });
    expect(
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer
        ?.optionId,
    ).toBe("b");
    expect(result.current.slots.data?.[0]?.ask.answer?.optionId).toBe("b");
  });

  it("preserves both confirmed B and another participant's newer weigh-in when a background GET lands while A is still pending", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const me = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: "Me",
      me: true,
    };
    const sam = { kind: "user" as const, id: "sam", name: "Sam", me: false };
    const pat = { kind: "user" as const, id: "pat", name: "Pat", me: false };
    type PickEntry = NonNullable<NonNullable<Comment["ask"]>["picks"]>[number];

    const makeWeighThread = (picks: PickEntry[]): CommentThread =>
      ask(undefined, {
        role: "weigh",
        decider: sam,
        to: [me, pat, sam],
        picks,
      });
    const makeWeighSlot = (picks: PickEntry[]): AskSlot => {
      const c = makeWeighThread(picks).comments[0] as Comment;
      return {
        key: "layout",
        home: { artifactId: OWNED, title: "Landing page" },
        threadId: "t-ask",
        commentId: "c-ask",
        ask: c.ask as NonNullable<Comment["ask"]>,
        author: c.author,
      };
    };

    const pendingPosts: Array<(res: Response) => void> = [];
    const pendingCommentGets: Array<(res: Response) => void> = [];
    const pendingSlotGets: Array<(res: Response) => void> = [];
    let initialCommentsLoaded = false;
    let initialSlotsLoaded = false;

    server.use(
      http.get(`*${R.comments(OWNED)}`, () => {
        if (!initialCommentsLoaded) {
          initialCommentsLoaded = true;
          return HttpResponse.json(list([makeWeighThread([])]));
        }
        return new Promise<Response>((r) => {
          pendingCommentGets.push(r);
        });
      }),
      http.get(`*${R.askSlots(OWNED)}`, () => {
        if (!initialSlotsLoaded) {
          initialSlotsLoaded = true;
          return HttpResponse.json([makeWeighSlot([])]);
        }
        return new Promise<Response>((r) => {
          pendingSlotGets.push(r);
        });
      }),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            pendingPosts.push(r);
          }),
      ),
    );

    const { result } = renderHook(
      () => ({
        threads: useThreads(OWNED, true),
        slots: useAskSlots(OWNED, true),
        answer: useAnswerAsk(OWNED),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(result.current.threads.isSuccess).toBe(true);
      expect(result.current.slots.isSuccess).toBe(true);
    });

    // 1. Click A (seq 1), then click B (seq 2). Both POSTs remain in flight.
    act(() => {
      result.current.answer.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    act(() => {
      result.current.answer.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "b",
      });
    });
    await waitFor(() => expect(pendingPosts).toHaveLength(2));

    // 2. B succeeds while A is STILL pending -> confirmed B settles immediately.
    const confirmedBPick: PickEntry = {
      by: me,
      optionId: "b",
      at: "2026-11-12T11:01:00Z",
      typed: true,
    };
    const confirmedBComment = makeWeighThread([confirmedBPick])
      .comments[0] as Comment;
    await act(async () => {
      pendingPosts[1]?.(HttpResponse.json(confirmedBComment));
    });
    await waitFor(() => {
      const picks =
        result.current.threads.data?.threads[0]?.comments[0]?.ask?.picks ?? [];
      const myPick = picks.find((p) => p.by.me);
      expect(myPick?.optionId).toBe("b");
      expect(isSendingAnswer(myPick)).toBe(false);
    });

    // 3. Background GET resolves while A is still pending containing confirmed B
    //    (same timestamp as confirmedAsk) PLUS Pat's newer weigh-in.
    const patWeighIn: PickEntry = {
      by: pat,
      optionId: "a",
      at: "2026-11-12T11:02:00Z",
      typed: true,
    };
    const commentsRefetch1 = qc.refetchQueries({
      queryKey: commentsKey(OWNED),
    });
    const slotsRefetch1 = qc.refetchQueries({ queryKey: askSlotsKey(OWNED) });
    await waitFor(() => {
      expect(pendingCommentGets).toHaveLength(1);
      expect(pendingSlotGets).toHaveLength(1);
    });
    await act(async () => {
      pendingCommentGets[0]?.(
        HttpResponse.json(
          list([makeWeighThread([confirmedBPick, patWeighIn])]),
        ),
      );
      pendingSlotGets[0]?.(
        HttpResponse.json([makeWeighSlot([confirmedBPick, patWeighIn])]),
      );
      await Promise.all([commentsRefetch1, slotsRefetch1]);
    });

    // BOTH confirmed B AND Pat's newer weigh-in MUST be preserved in comments & slots!
    await waitFor(() => {
      const commentPicks =
        result.current.threads.data?.threads[0]?.comments[0]?.ask?.picks ?? [];
      const slotPicks = result.current.slots.data?.[0]?.ask.picks ?? [];
      expect(commentPicks.find((p) => p.by.me)).toMatchObject({
        optionId: "b",
        at: "2026-11-12T11:01:00Z",
      });
      expect(commentPicks.find((p) => p.by.id === "pat")).toMatchObject({
        optionId: "a",
        at: "2026-11-12T11:02:00Z",
      });
      expect(slotPicks.find((p) => p.by.me)).toMatchObject({
        optionId: "b",
        at: "2026-11-12T11:01:00Z",
      });
      expect(slotPicks.find((p) => p.by.id === "pat")).toMatchObject({
        optionId: "a",
        at: "2026-11-12T11:02:00Z",
      });
    });

    // 4. Even if a background GET carries a stale pre-B viewer pick A alongside
    //    an even newer weigh-in from Pat, BOTH confirmed B and Pat's pick survive.
    const staleAPick: PickEntry = {
      by: me,
      optionId: "a",
      at: "2026-11-12T11:00:00Z",
      typed: true,
    };
    const newerPatWeighIn: PickEntry = {
      by: pat,
      optionId: "b",
      at: "2026-11-12T11:03:00Z",
      typed: true,
    };
    const commentsRefetch2 = qc.refetchQueries({
      queryKey: commentsKey(OWNED),
    });
    await waitFor(() => expect(pendingCommentGets).toHaveLength(2));
    await act(async () => {
      pendingCommentGets[1]?.(
        HttpResponse.json(
          list([makeWeighThread([staleAPick, newerPatWeighIn])]),
        ),
      );
      await commentsRefetch2;
    });
    await waitFor(() => {
      const mergedPicks =
        result.current.threads.data?.threads[0]?.comments[0]?.ask?.picks ?? [];
      expect(mergedPicks.find((p) => p.by.me)).toMatchObject({
        optionId: "b",
        at: "2026-11-12T11:01:00Z",
      });
      expect(mergedPicks.find((p) => p.by.id === "pat")).toMatchObject({
        optionId: "b",
        at: "2026-11-12T11:03:00Z",
      });
    });

    // Cleanly settle earlier A so no requests remain pending.
    await act(async () => {
      pendingPosts[0]?.(
        HttpResponse.json(makeWeighThread([staleAPick]).comments[0] as Comment),
      );
    });
  });

  it("does not duplicate addToAnswer text when a GET already returns the saved addendum while POST is settling", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const priorAt = "2026-11-12T11:00:00Z";
    const savedAt = "2026-11-12T11:05:00Z";
    const me = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: "Me",
      me: true,
    };
    const makeOwnWordsThread = (
      at: string,
      text: string,
      extraAnswer: Record<string, unknown> = {},
    ): CommentThread => ({
      ...note("t-ask", [
        {
          ...mine("c-ask", "Which layout?"),
          author: { kind: "agent", id: "u1", name: "OA Product", me: false },
          can: { edit: false, delete: false },
          ask: {
            question: "Which layout?",
            options: [
              { id: "a", label: "List only" },
              { id: "b", label: "Side by side" },
            ],
            to: [me],
            closed: false,
            canAddToAnswer: true,
            answer: {
              ownWords: { text },
              by: me,
              at,
              typed: true,
              yes: true,
              ...extraAnswer,
            },
          },
        },
      ]),
    });

    let serverThread = makeOwnWordsThread(priorAt, "Ship it");
    let resolvePost!: (res: Response) => void;
    let getCount = 0;

    server.use(
      http.get(`*${R.comments(OWNED)}`, () => {
        getCount++;
        return HttpResponse.json(list([serverThread]));
      }),
      http.get(`*${R.askSlots(OWNED)}`, () => {
        const c = serverThread.comments[0] as Comment;
        return HttpResponse.json([
          {
            key: "layout",
            home: { artifactId: OWNED, title: "Landing page" },
            threadId: "t-ask",
            commentId: "c-ask",
            ask: c.ask as NonNullable<Comment["ask"]>,
            author: c.author,
          },
        ]);
      }),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );

    const { result } = renderHook(
      () => ({
        threads: useThreads(OWNED, true),
        slots: useAskSlots(OWNED, true),
        answer: useAnswerAsk(OWNED),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(result.current.threads.isSuccess).toBe(true);
      expect(result.current.slots.isSuccess).toBe(true);
    });

    // Submit an addendum while POST stays in flight.
    act(() => {
      result.current.answer.mutate({
        thread: "t-ask",
        comment: "c-ask",
        addToAnswer: priorAt,
        ownWords: { text: "After staging" },
      });
    });
    await waitFor(() =>
      expect(
        result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer
          ?.ownWords?.text,
      ).toBe("Ship it\nAfter staging"),
    );

    // 1. Background GET already carries the server-saved addendum (advanced `at`):
    //    overlay MUST NOT append "After staging" a second time.
    serverThread = makeOwnWordsThread(savedAt, "Ship it\nAfter staging");
    const getsBefore = getCount;
    await act(async () => {
      await qc.refetchQueries({ queryKey: commentsKey(OWNED) });
      await qc.refetchQueries({ queryKey: askSlotsKey(OWNED) });
    });
    expect(getCount).toBeGreaterThan(getsBefore);
    expect(
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer
        ?.ownWords?.text,
    ).toBe("Ship it\nAfter staging");
    expect(result.current.slots.data?.[0]?.ask.answer?.ownWords?.text).toBe(
      "Ship it\nAfter staging",
    );

    // 2. Even if a GET carries the exact saved addendum with a colliding timestamp,
    //    overlay STILL does not duplicate it.
    serverThread = makeOwnWordsThread(priorAt, "Ship it\nAfter staging");
    await act(async () => {
      await qc.refetchQueries({ queryKey: commentsKey(OWNED) });
    });
    expect(
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer
        ?.ownWords?.text,
    ).toBe("Ship it\nAfter staging");

    // 3. POST resolves cleanly with server-saved addendum.
    serverThread = makeOwnWordsThread(savedAt, "Ship it\nAfter staging");
    await act(async () => {
      resolvePost(HttpResponse.json(serverThread.comments[0] as Comment));
    });
    await waitFor(() =>
      expect(
        isSendingAnswer(
          result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer,
        ),
      ).toBe(false),
    );
    expect(
      result.current.threads.data?.threads[0]?.comments[0]?.ask?.answer
        ?.ownWords?.text,
    ).toBe("Ship it\nAfter staging");
  });

  it("rolls back a slot cache loaded mid-POST cleanly (not stuck sending) on 409", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Block post-settlement invalidations so rollback itself must clear `sending`.
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    const initialThread = ask();
    const initialAsk = initialThread.comments[0]?.ask as NonNullable<
      Comment["ask"]
    >;
    const rawSlot: AskSlot = {
      key: "layout",
      home: { artifactId: OWNED, title: "Landing page" },
      threadId: "t-ask",
      commentId: "c-ask",
      ask: initialAsk,
      author: { kind: "agent", id: "u1", name: "OA Product", me: false },
    };
    qc.setQueryData(commentsKey(OWNED), list([initialThread]));

    let resolvePost!: (res: Response) => void;
    let resolveSlotGet!: (res: Response) => void;
    let resolveLiveGet!: (res: Response) => void;
    server.use(
      http.get(
        `*${R.askSlots(OWNED)}`,
        ({ request }) =>
          new Promise<Response>((r) => {
            const url = new URL(request.url);
            if (url.searchParams.get("view") === "list") {
              resolveLiveGet = r;
            } else {
              resolveSlotGet = r;
            }
          }),
      ),
      http.post(
        answerPath,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );

    const seenRef = { current: [] as string[] };
    const marker = {
      key: "live-list",
      kind: "list" as const,
      rect: { x: 0, y: 0, width: 400, height: 200 },
    };

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      ({ loadSlots }: { loadSlots: boolean }) => ({
        slots: useAskSlots(OWNED, loadSlots),
        answer: useAnswerAsk(OWNED),
      }),
      {
        initialProps: { loadSlots: false },
        wrapper,
      },
    );

    // 1. Click A before either slot cache has loaded.
    act(() => {
      result.current.answer.mutate({
        thread: "t-ask",
        comment: "c-ask",
        optionId: "a",
      });
    });
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"));
    expect(qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))).toBeUndefined();

    // 2. Standard and live slot caches first load WHILE the POST is in flight ->
    //    pending overlay applies optimistic A (`sending: true`) and captures raw baseline.
    rerender({ loadSlots: true });
    const liveHook = renderHook(
      () => useLiveAsks(OWNED, marker, "visit-mid", 1, seenRef),
      { wrapper },
    );
    await waitFor(() => {
      expect(resolveSlotGet).toBeTypeOf("function");
      expect(resolveLiveGet).toBeTypeOf("function");
    });
    await act(async () => {
      resolveSlotGet(HttpResponse.json([rawSlot]));
      resolveLiveGet(
        HttpResponse.json({
          items: [rawSlot],
          nextOffset: null,
          asOf: "2026-11-12T10:00:00Z",
        }),
      );
    });
    await waitFor(() => {
      expect(result.current.slots.data?.[0]?.ask.answer?.optionId).toBe("a");
      expect(
        liveHook.result.current.data?.pages[0]?.items[0]?.ask.answer?.optionId,
      ).toBe("a");
    });
    expect(isSendingAnswer(result.current.slots.data?.[0]?.ask.answer)).toBe(
      true,
    );
    expect(
      isSendingAnswer(
        liveHook.result.current.data?.pages[0]?.items[0]?.ask.answer,
      ),
    ).toBe(true);

    // 3. Server refuses with 409 -> BOTH mid-flight slot caches roll back to raw unanswered
    //    baseline with `sending` cleared, without needing a refetch!
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 409 }));
    });
    await waitFor(() => expect(result.current.answer.isError).toBe(true));

    const rolledSlot = qc.getQueryData<AskSlot[]>(askSlotsKey(OWNED))?.[0];
    const rolledLive = liveHook.result.current.data?.pages[0]?.items[0];
    expect(rolledSlot?.ask.answer).toBeUndefined();
    expect(isSendingAnswer(rolledSlot?.ask.answer)).toBe(false);
    expect(rolledLive?.ask.answer).toBeUndefined();
    expect(isSendingAnswer(rolledLive?.ask.answer)).toBe(false);
  });

  it("restores an open weigh-in row when Decisions loads mid-POST and the POST returns 409", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Block post-settlement invalidations so rollback itself must restore the open row.
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    qc.setQueryData(qk.me, fixtures.me);
    const me = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: fixtures.me.user.name ?? "Ada",
      me: true,
    };
    const sam = { kind: "user" as const, id: "sam", name: "Sam", me: false };
    const weighThread: CommentThread = {
      ...note("t-w", [
        {
          ...mine("c-w", "Preferred palette?"),
          author: { kind: "agent", id: "u1", name: "OA Product", me: false },
          can: { edit: false, delete: false },
          ask: {
            role: "weigh",
            decider: sam,
            question: "Preferred palette?",
            options: [
              { id: "a", label: "Warm" },
              { id: "b", label: "Cool" },
            ],
            to: [me, sam],
            picks: [],
            closed: false,
          },
        },
      ]),
    };
    qc.setQueryData(commentsKey(OWNED), list([weighThread]));

    const openWeighRow = {
      id: "ask:c-w",
      status: "open" as const,
      artifact: { id: OWNED, title: "Landing page" },
      threadId: "t-w",
      commentId: "c-w",
      question: "Preferred palette?",
      answer: null,
      actor: {
        kind: "agent" as const,
        id: "u1",
        name: "OA Product",
        me: false,
      },
      decidedByMe: false,
      at: "2026-11-12T10:00:00Z",
      href: `/a/${OWNED}?thread=t-w`,
    };

    let resolvePost!: (res: Response) => void;
    let resolveDecisionsGet!: (res: Response) => void;
    server.use(
      http.get(
        `*${R.meDecisions}`,
        () =>
          new Promise<Response>((r) => {
            resolveDecisionsGet = r;
          }),
      ),
      http.post(
        `*${R.commentAnswer(OWNED, "t-w", "c-w")}`,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );

    const { result, rerender } = renderHook(
      ({ loadDecisions }: { loadDecisions: boolean }) => ({
        decisions: useDecisions(loadDecisions),
        answer: useAnswerAsk(OWNED),
      }),
      {
        initialProps: { loadDecisions: false },
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );

    // 1. Weigh in while Decisions cache is not loaded yet.
    act(() => {
      result.current.answer.mutate({
        thread: "t-w",
        comment: "c-w",
        optionId: "a",
      });
    });
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"));
    expect(qc.getQueryData<DecisionsList>(decisionsKey)).toBeUndefined();

    // 2. Decisions first loads mid-POST -> overlay captures raw open row baseline and hides it.
    rerender({ loadDecisions: true });
    await waitFor(() => expect(resolveDecisionsGet).toBeTypeOf("function"));
    await act(async () => {
      resolveDecisionsGet(HttpResponse.json({ items: [openWeighRow] }));
    });
    await waitFor(() => expect(result.current.decisions.isSuccess).toBe(true));
    expect(
      qc
        .getQueryData<DecisionsList>(decisionsKey)
        ?.items.find((i) => i.commentId === "c-w"),
    ).toBeUndefined();

    // 3. Server refuses with 409 -> rollback immediately restores the open weigh-in row!
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 409 }));
    });
    await waitFor(() => expect(result.current.answer.isError).toBe(true));
    expect(
      qc
        .getQueryData<DecisionsList>(decisionsKey)
        ?.items.find((i) => i.commentId === "c-w"),
    ).toEqual(openWeighRow);
  });
});

describe("a failed post never loses its text", () => {
  const other = () =>
    note("t0", [
      {
        ...mine("c0", "Earlier"),
        author: { kind: "guest", name: "Pat", me: false },
        can: { edit: false, delete: false },
      },
    ]);
  const failPosts = (path: string) =>
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(list([other()])),
      ),
      http.post(path, async () => {
        await delay(400);
        return HttpResponse.json(
          { error: { code: "rate_limited", message: "x" } },
          { status: 429 },
        );
      }),
    );

  it("a reply whose card unmounted comes back, with the error, when the thread's box mounts", async () => {
    failPosts(`*${R.commentReplies(OWNED, "t0")}`);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(await within(c).findByRole("button", { name: "Reply" }));
    const box = within(c).getByRole("textbox", { name: "Reply" });
    fireEvent.change(box, { target: { value: "my careful reply" } });
    fireEvent.click(within(c).getByRole("button", { name: "Reply" }));
    // Close the panel while the post is in flight.
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
    await settle(700);
    const c2 = await col();
    // The thread is still the active one, so its box mounts with the text and the error.
    const back = await within(c2).findByRole("textbox", { name: "Reply" });
    expect(back).toHaveValue("my careful reply");
    expect(
      await within(c2).findByText("Too many comments. Try again in a minute."),
    ).toBeInTheDocument();
  });

  it("a failed reply whose thread is not active shows a Restore line that puts the text in its box", async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(list([other()])),
      ),
    );
    putLost(lostKey.reply(OWNED, "t0"), {
      text: "kept text",
      error: new Error("x"),
    });
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText(/Your reply wasn.t posted/),
    ).toBeInTheDocument();
    fireEvent.click(within(c).getByRole("button", { name: "Restore" }));
    expect(
      await within(c).findByRole("textbox", { name: "Reply" }),
    ).toHaveValue("kept text");
    expect(within(c).queryByText(/Your reply wasn.t posted/)).toBeNull();
  });

  it("a new comment that fails while another draft is open waits behind Restore and never overwrites it", async () => {
    failPosts(`*${R.comments(OWNED)}`);
    const sel = (exact: string) => ({
      kind: "text",
      exact,
      prefix: "",
      suffix: "",
    });
    mount(viewerPath(OWNED));
    const c = await col();
    await act(async () => opts.at(-1)?.onCommentSelect(sel("Landing")));
    const first = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(first, { target: { value: "first draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    // The box closed with the post; start another draft before the error lands.
    await act(async () => opts.at(-1)?.onCommentSelect(sel("Hero")));
    const second = await screen.findByRole("textbox", {
      name: "Add a comment",
    });
    fireEvent.change(second, { target: { value: "second draft" } });
    const line = await within(c).findByText(
      /Your comment wasn.t posted/,
      undefined,
      {
        timeout: 3000,
      },
    );
    expect(line).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveValue(
      "second draft",
    );
    expect(within(c).getByRole("button", { name: "Restore" })).toBeDisabled();
    // Done with the second draft: Restore reopens the first with its text and error.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await within(c).findByRole("button", { name: "Restore" }));
    expect(
      await screen.findByRole("textbox", { name: "Add a comment" }),
    ).toHaveValue("first draft");
    expect(
      await screen.findByText("Too many comments. Try again in a minute."),
    ).toBeInTheDocument();
  });
});

describe("deleting the first comment (#3744)", () => {
  const first = mine("c1", "Original");
  const data = (root: Comment) =>
    list([note("t1", [root, mine("c2", "Reply stays")])]);
  const confirm = async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () => HttpResponse.json(data(first))),
    );
    mount(viewerPath(OWNED));
    const panel = await col();
    const root = (await within(panel).findByText("Original")).closest("li");
    if (!root) throw new Error("Missing first comment");
    const row = within(root);
    fireEvent.click(row.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(row.getByRole("button", { name: "Delete" }));
    return { row, dialog: row.getByRole("alertdialog") };
  };

  it("dismisses an open confirmation when a live update removes Delete", async () => {
    const { row } = await confirm();
    act(() => {
      lastClient.setQueryData(
        commentsKey(OWNED),
        data({ ...first, can: { ...first.can, delete: false } }),
      );
    });
    await waitFor(() => expect(row.queryByRole("alertdialog")).toBeNull());
    expect(row.getByText("Original")).toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "Comment actions" }));
    expect(row.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(row.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("hides Delete and Keep with the placeholder and restores the original and retry controls on refusal", async () => {
    let refuse!: () => void;
    server.use(
      http.delete(`*${R.comment(OWNED, "t1", "c1")}`, async () => {
        await new Promise<void>((resolve) => {
          refuse = resolve;
        });
        return HttpResponse.json(
          { error: { code: "forbidden", message: "Denied" } },
          { status: 403 },
        );
      }),
    );
    const { row, dialog } = await confirm();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(refuse).toBeDefined());
    try {
      await row.findByText("Comment deleted");
      expect(row.queryByRole("alertdialog")).toBeNull();
      expect(row.queryByRole("button", { name: "Delete" })).toBeNull();
      expect(row.queryByRole("button", { name: "Keep" })).toBeNull();
    } finally {
      await act(async () => refuse());
    }
    expect(await row.findByRole("alert")).toHaveTextContent(
      "You can't do that on this comment.",
    );
    expect(row.getByText("Original")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "Delete" })).toBeEnabled();
    expect(row.getByRole("button", { name: "Keep" })).toBeEnabled();
  });
});

describe("two quick optimistic actions do not undo each other", () => {
  it("replaces only my root and restores it on refusal without losing a concurrent reply", async () => {
    const qc = new QueryClient();
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    const key = commentsKey(OWNED);
    const root: Comment = {
      ...mine("c1", "original"),
      editedAt: "2026-11-12T10:01:00Z",
      people: [{ kind: "user", name: "Sam", me: false }],
      mentions: [{ key: "a1", name: "Agent" }],
      pictures: [{ id: "p1", type: "image/png", w: 1, h: 1, bytes: 42 }],
    };
    const reply = mine("c2", "retained");
    const incoming = mine("c3", "new reply");
    qc.setQueryData(key, list([note("t1", [root, reply])]));
    let finish!: (response: Response) => void;
    server.use(
      http.delete(
        `*${R.comment(OWNED, "t1", "c1")}`,
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    const { result } = renderHook(() => useDeleteComment(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    act(() => result.current.mutate({ thread: "t1", comment: "c1" }));
    await waitFor(() => expect(finish).toBeDefined());
    const cached = qc.getQueryData<CommentList>(key);
    if (!cached) throw new Error("Missing comments after deletion");
    expect(cached.open).toBe(1);
    const placeholder = cached.threads[0].comments[0];
    expect(placeholder).toMatchObject({
      id: root.id,
      body: "Comment deleted",
      typed: false,
      editedAt: null,
      can: { edit: false, delete: false },
    });
    expect(placeholder.pictures).toBeUndefined();
    expect(placeholder.people).toBeUndefined();
    expect(placeholder.mentions).toBeUndefined();
    expect(cached.threads[0].comments[1]).toEqual(reply);
    qc.setQueryData(key, list([note("t1", [placeholder, reply, incoming])]));
    await act(async () => finish(new HttpResponse(null, { status: 500 })));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(qc.getQueryData(key)).toEqual(
      list([note("t1", [root, reply, incoming])]),
    );
  });

  it("the first × failing puts back only its agent; the second stays removed", async () => {
    const agent = (key: string) => ({
      key,
      name: key,
      canRemove: true,
    });
    const t: CommentThread = {
      ...note("t1", [mine("c1", "root")]),
      agents: [agent("a1"), agent("a2")],
    };
    const qc = new QueryClient();
    // The settle refetch would hide what this checks.
    qc.invalidateQueries = vi.fn(() => Promise.resolve());
    qc.setQueryData(commentsKey(OWNED), list([t]));
    server.use(
      http.delete(`*${R.commentThreadAgent(OWNED, "t1", "a1")}`, async () => {
        await delay(500);
        return HttpResponse.json(
          { error: { code: "forbidden", message: "x" } },
          { status: 403 },
        );
      }),
      http.delete(`*${R.commentThreadAgent(OWNED, "t1", "a2")}`, async () => {
        await delay(1200);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { result } = renderHook(() => useThreadAgent(OWNED), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    const removed = () =>
      Object.fromEntries(
        (
          qc.getQueryData<CommentList>(commentsKey(OWNED))?.threads[0]
            ?.agents ?? []
        ).map((a) => [a.key, a.removed === true]),
      );
    act(() => {
      result.current.mutate({ thread: "t1", key: "a1", removed: true });
    });
    await waitFor(() => expect(removed().a1).toBe(true));
    act(() => {
      result.current.mutate({ thread: "t1", key: "a2", removed: true });
    });
    await waitFor(() => expect(removed()).toEqual({ a1: true, a2: true }));
    // a1 fails first: it comes back; a2 is still removed.
    await waitFor(() => expect(removed().a1).toBe(false));
    expect(removed().a2).toBe(true);
  });
});

describe("lostPosts", () => {
  it("two failed posts for the same box keep both texts, in order", async () => {
    const { dropLost, putLost: put } = await import(
      "../src/viewer/comments/lostPosts"
    );
    const key = lostKey.reply(OWNED, "t-two");
    put(key, { text: "first reply", error: new Error("a") });
    const err = new Error("b");
    put(key, { text: "second reply", error: err });
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json(
          list([
            note("t-two", [
              {
                ...mine("c9", "Earlier"),
                author: { kind: "guest", name: "Pat", me: false },
                can: { edit: false, delete: false },
              },
            ]),
          ]),
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(await within(c).findByRole("button", { name: "Restore" }));
    expect(
      await within(c).findByRole("textbox", { name: "Reply" }),
    ).toHaveValue("first reply\n\nsecond reply");
    dropLost(key);
  });
});

describe("#5258 resolving a thread optimistically marks its Inbox items Done", () => {
  const mkSearchPage = (
    items: Record<string, unknown>[],
    scope = "updates",
  ) => ({
    items,
    total: items.length,
    page: 1,
    pageSize: 20,
    hasMore: false,
    scope,
    group: "date",
    sort: "newest",
    parsed: {
      raw: "",
      text: "",
      filters: {
        is: [],
        notIs: [],
        type: [],
        artifact: [],
        project: [],
        folder: [],
        author: [],
        agent: [],
        mentions: [],
        since: null,
        before: null,
      },
    },
  });

  const makeInboxItem = (
    id: string,
    artifactId: string,
    threadId: string | null,
    kind: "reply" | "mention" | "comment" | "share" = "reply",
    readAt: string | null = null,
  ) => ({
    id,
    kind,
    level: "update" as const,
    actor: { kind: "user" as const, name: "Owner" },
    excerpt: `excerpt-${id}`,
    artifact: { id: artifactId, title: "Doc" },
    href: threadId ? `/a/${artifactId}?thread=${threadId}` : `/a/${artifactId}`,
    createdAt: "2026-12-20T00:00:00Z",
    readAt,
    doneAt: null,
  });

  const seedInboxCaches = (qc: QueryClient, artifactId: string) => {
    const t1Unread = makeInboxItem("i-t1-unread", artifactId, "t1", "reply");
    const t1Read = makeInboxItem(
      "i-t1-read",
      artifactId,
      "t1",
      "mention",
      "2026-12-19T12:00:00Z",
    );
    const t2Unread = makeInboxItem("i-t2-unread", artifactId, "t2", "reply");
    const shareUnread = makeInboxItem("i-share", artifactId, null, "share");

    qc.setQueryData(qk.me, {
      user: { id: "u1", email: "leo@x.com", name: "Leo", role: "owner" },
      inbox: { needsYou: 0, unreadUpdates: 3, openDecisions: 0 },
    });
    qc.setQueryData(inboxKey, {
      pageParams: [null],
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [t1Unread, t1Read, t2Unread, shareUnread],
          counts: { needsYou: 0, unreadUpdates: 3 },
          cursor: null,
        },
      ],
    });
    qc.setQueryData(inboxUnreadKey, {
      pageParams: [null],
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [t1Unread, t2Unread, shareUnread],
          counts: { needsYou: 0, unreadUpdates: 3 },
          cursor: null,
        },
      ],
    });
    const searchParams = {
      q: "",
      scope: "updates" as const,
      group: "date" as const,
      page: 1,
    };
    const searchKey = inboxSearchKeys.search(searchParams);
    qc.setQueryData(
      searchKey,
      mkSearchPage([t1Unread, t1Read, t2Unread, shareUnread]),
    );
    qc.setQueryData(
      commentsKey(artifactId),
      list([note("t1", [mine("c1", "hi")]), note("t2", [mine("c2", "yo")])]),
    );
    return { searchKey };
  };

  it("removes only the resolved thread's items, decrements unread badge once per unread item, and invalidates all inbox queries", async () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const { searchKey } = seedInboxCaches(qc, OWNED);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    let releasePatch!: (res: Response) => void;
    server.use(
      http.patch(
        `*${R.commentThread(OWNED, "t1")}`,
        () =>
          new Promise<Response>((resolve) => {
            releasePatch = resolve;
          }),
      ),
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSetThreadStatus(OWNED), { wrapper });

    act(() => {
      result.current.mutate({ thread: "t1", status: "resolved" });
    });

    await waitFor(() => expect(releasePatch).toBeTypeOf("function"));

    // Optimistically removed from inbox, unread inbox, and search list; t2 & share untouched.
    const leg = qc.getQueryData<{
      pages: { updates: { id: string }[]; counts: { unreadUpdates: number } }[];
    }>(inboxKey);
    expect(leg?.pages[0]?.updates.map((x) => x.id)).toEqual([
      "i-t2-unread",
      "i-share",
    ]);
    expect(leg?.pages[0]?.counts.unreadUpdates).toBe(2);

    const unread = qc.getQueryData<{
      pages: { updates: { id: string }[]; counts: { unreadUpdates: number } }[];
    }>(inboxUnreadKey);
    expect(unread?.pages[0]?.updates.map((x) => x.id)).toEqual([
      "i-t2-unread",
      "i-share",
    ]);
    expect(unread?.pages[0]?.counts.unreadUpdates).toBe(2);

    const search = qc.getQueryData<{
      items: { id: string }[];
      total: number;
    }>(searchKey);
    expect(search?.items.map((x) => x.id)).toEqual(["i-t2-unread", "i-share"]);
    expect(search?.total).toBe(2);

    // Only the 1 unread item on t1 (not the already-read mention, not duplicated across caches) decrements qk.me.
    expect(
      qc.getQueryData<{ inbox: { unreadUpdates: number } }>(qk.me)?.inbox
        .unreadUpdates,
    ).toBe(2);

    act(() => {
      releasePatch(
        HttpResponse.json({
          ...note("t1", [mine("c1", "hi")]),
          status: "resolved",
        }),
      );
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const keys = invalidateSpy.mock.calls.map(([arg]) =>
      JSON.stringify(arg?.queryKey),
    );
    expect(keys).toContain(JSON.stringify(inboxKey));
    expect(keys).toContain(JSON.stringify(inboxSearchKeys.lists()));
    expect(keys).toContain(JSON.stringify(inboxSearchKeys.allFacets()));
    expect(keys).toContain(JSON.stringify(qk.me));
  });

  it("rolls back optimistic Inbox Done state cleanly when the resolve PATCH fails", async () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const { searchKey } = seedInboxCaches(qc, OWNED);
    let releasePatch!: (res: Response) => void;
    server.use(
      http.patch(
        `*${R.commentThread(OWNED, "t1")}`,
        () =>
          new Promise<Response>((resolve) => {
            releasePatch = resolve;
          }),
      ),
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSetThreadStatus(OWNED), { wrapper });

    act(() => {
      result.current.mutate({ thread: "t1", status: "resolved" });
    });

    await waitFor(() => expect(releasePatch).toBeTypeOf("function"));
    expect(
      qc.getQueryData<{ inbox: { unreadUpdates: number } }>(qk.me)?.inbox
        .unreadUpdates,
    ).toBe(2);

    act(() => {
      releasePatch(new HttpResponse(null, { status: 500 }));
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(
      qc
        .getQueryData<{ pages: { updates: { id: string }[] }[] }>(inboxKey)
        ?.pages[0]?.updates.map((x) => x.id),
    ).toEqual(["i-t1-unread", "i-t1-read", "i-t2-unread", "i-share"]);
    expect(
      qc
        .getQueryData<{ items: { id: string }[] }>(searchKey)
        ?.items.map((x) => x.id),
    ).toEqual(["i-t1-unread", "i-t1-read", "i-t2-unread", "i-share"]);
    expect(
      qc.getQueryData<{ inbox: { unreadUpdates: number } }>(qk.me)?.inbox
        .unreadUpdates,
    ).toBe(3);
  });

  it("does not optimistically clear Inbox items on reopen or guest resolve", async () => {
    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    seedInboxCaches(qc, OWNED);
    server.use(
      http.patch(`*${R.commentThread(OWNED, "t1")}`, () =>
        HttpResponse.json({
          ...note("t1", [mine("c1", "hi")]),
          status: "open",
        }),
      ),
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const reopenHook = renderHook(() => useSetThreadStatus(OWNED), { wrapper });
    act(() => {
      reopenHook.result.current.mutate({ thread: "t1", status: "open" });
    });
    expect(
      qc
        .getQueryData<{ pages: { updates: { id: string }[] }[] }>(inboxKey)
        ?.pages[0]?.updates.map((x) => x.id),
    ).toEqual(["i-t1-unread", "i-t1-read", "i-t2-unread", "i-share"]);
    await waitFor(() => expect(reopenHook.result.current.isSuccess).toBe(true));

    const guestHook = renderHook(() => useSetThreadStatus(OWNED, true), {
      wrapper,
    });
    act(() => {
      guestHook.result.current.mutate({ thread: "t1", status: "resolved" });
    });
    expect(
      qc
        .getQueryData<{ pages: { updates: { id: string }[] }[] }>(inboxKey)
        ?.pages[0]?.updates.map((x) => x.id),
    ).toEqual(["i-t1-unread", "i-t1-read", "i-t2-unread", "i-share"]);
    await waitFor(() => expect(guestHook.result.current.isSuccess).toBe(true));
  });
});
