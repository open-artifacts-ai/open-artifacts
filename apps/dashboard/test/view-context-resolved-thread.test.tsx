import type { ArtifactSummary } from "@oa/shared";
import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commentsKey } from "../src/api/comments";
import { makeQueryClient } from "../src/api/queryClient";
import { RedirectProvider } from "../src/auth/redirect";
import { createAppRouter } from "../src/router";
import { CommentsColumn } from "../src/viewer/comments/surfaces";
import {
  type CommentsApi,
  CommentsProvider,
  useCommentsController,
} from "../src/viewer/comments/useComments";
import {
  type DocSuggestionsContextValue,
  DocSuggestionsProvider,
} from "../src/viewer/doc/DocSuggestionsContext";
import { installHarness, lastClient, mount, server } from "./harness";

type Rect = { x: number; y: number; width: number; height: number };
type Opts = {
  iframe: HTMLIFrameElement;
  url: string;
  onHello: () => void;
  onAskSlots?: (
    s: { key: string; rect: Rect; kind?: "reference" | "list" }[],
  ) => void;
};

const opts: Opts[] = [];
const focusComment = vi.fn();

vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: Opts) => {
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
        focusComment,
        setAskSlotSize: vi.fn(),
        scrollAskSlot: vi.fn(() => true),
      };
    },
  };
});

installHarness();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;

const ask = (over: object = {}) => ({
  question: "Ship it Friday?",
  options: [
    { id: "yes", label: "Yes, Friday" },
    { id: "no", label: "Not yet" },
  ],
  to: [{ kind: "user", id: "me", name: "Me", me: true }],
  closed: true,
  answer: {
    optionId: "yes",
    by: { kind: "user", id: "me", name: "Me", me: true },
    at: "2026-11-05T11:00:00Z",
    typed: true,
    yes: true,
  },
  ...over,
});

const slot = (key: string, over: object = {}) => ({
  key,
  home: { artifactId: OWNED, title: "Landing page" },
  threadId: `t-${key}`,
  commentId: `c-${key}`,
  ask: ask(),
  author: { kind: "agent", name: "Atlas", me: false },
  ...over,
});

const mkThread = (
  id: string,
  status: "open" | "resolved",
  body: string,
  withAsk?: object,
) => ({
  id,
  anchor: { kind: "note" as const },
  version: 1,
  status,
  resolvedBy:
    status === "resolved"
      ? { kind: "user" as const, id: "me", name: "Me", me: true }
      : null,
  resolvedAt: status === "resolved" ? "2026-11-05T11:30:00Z" : null,
  createdAt: "2026-11-05T10:00:00Z",
  comments: [
    {
      id: `c-${id}`,
      body,
      author: { kind: "agent" as const, name: "Atlas", me: false },
      createdAt: "2026-11-05T10:00:00Z",
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
      ...(withAsk ? { ask: withAsk } : {}),
    },
  ],
});

const R1: Rect = { x: 20, y: 100, width: 400, height: 10 };

const reportSlots = (
  items: { key: string; rect?: Rect; kind?: "reference" | "list" }[],
) =>
  act(async () => {
    await waitFor(() => expect(opts.length).toBeGreaterThan(0));
    opts.at(-1)?.onHello();
    opts.at(-1)?.onAskSlots?.(
      items.map((item, i) => ({
        ...item,
        rect: item.rect ?? { ...R1, y: 100 + i * 200 },
      })),
    );
  });

const enablePhase2 = () => {
  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags = { ...me.flags, "asks.phase2": true };
      return HttpResponse.json(me);
    }),
  );
};

const viewport = (width: number, reducedMotion = false) => {
  const eval_ = (q: string) =>
    q === "(prefers-reduced-motion: reduce)"
      ? reducedMotion
      : q === "(min-width: 960px)"
        ? width >= 960
        : q === "(max-width: 600px)"
          ? width <= 600
          : q === "(max-width: 599.98px)"
            ? width < 600
            : false;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: eval_(q),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
};

let styleRule: HTMLStyleElement;
let scrollToSpy: ReturnType<typeof vi.fn>;
let origScrollTo: typeof Element.prototype.scrollTo;

beforeEach(() => {
  opts.length = 0;
  focusComment.mockClear();
  // jsdom has no Tailwind; overflow-y-auto makes CommentsColumn / CommentsDialog scrollers.
  styleRule = document.createElement("style");
  styleRule.textContent = ".overflow-y-auto{overflow-y:auto}";
  document.head.append(styleRule);

  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);

  // Give scrollers a 400px viewport and put resolved thread cards below the fold
  // so scrollWithin computes a non-zero scroll target deterministically.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (
        this.getAttribute("aria-label") === "Comments" ||
        this.dataset.slot === "scroll-area-viewport" ||
        (this.classList.contains("overflow-y-auto") &&
          Boolean(this.closest('[role="dialog"][aria-label="Comments"]')))
      ) {
        return new DOMRect(0, 0, 340, 400);
      }
      if (this.dataset.thread === "t-resolved") {
        return new DOMRect(0, 720, 300, 120);
      }
      if (this.dataset.thread === "t-open") {
        return new DOMRect(0, 560, 300, 120);
      }
      if (this.dataset.suggestionCard === "s-resolved") {
        return new DOMRect(0, 680, 300, 120);
      }
      return new DOMRect(0, 0, 300, 100);
    },
  );

  origScrollTo = Element.prototype.scrollTo;
  scrollToSpy = vi.fn();
  Element.prototype.scrollTo =
    scrollToSpy as unknown as typeof Element.prototype.scrollTo;
});

afterEach(() => {
  Element.prototype.scrollTo = origScrollTo;
  styleRule.remove();
  vi.restoreAllMocks();
});

const serveThreadsAndSlots = (slots: unknown[], threads: unknown[]) => {
  const openCount = (threads as { status: string }[]).filter(
    (t) => t.status === "open",
  ).length;
  server.use(
    http.get(`*${R.comments(OWNED)}`, () =>
      HttpResponse.json({
        threads,
        open: openCount,
        truncated: false,
      }),
    ),
    http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
      HttpResponse.json(slots),
    ),
  );
};

describe("individual comment permalinks (#4790)", () => {
  const path = viewerPath(OWNED);
  const enable = (reducedMotion = false) => {
    viewport(1280, reducedMotion);
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...fixtures.me.flags,
            "comments.permalinks": true,
            "viewer.top_nav_v2": true,
          },
        }),
      ),
    );
  };
  const discussion = () => {
    const t = mkThread("topic", "open", "Review the launch schedule");
    const [root] = t.comments;
    if (!root) throw Error("Missing test comment");
    return {
      ...t,
      comments: [
        root,
        ...["first", "middle", "last"].map((id) => ({
          ...root,
          id,
          body: `The ${id} reply`,
        })),
      ],
    };
  };
  const target = () =>
    document.querySelector<HTMLElement>("[data-comment-target]");
  const firstReply = async () => {
    const row = (
      await screen.findByText("The first reply")
    ).closest<HTMLElement>("[data-comment-id]");
    if (!row) throw Error("Missing reply row");
    return row;
  };

  it("expands folded replies, follows timestamp clicks and replays the same link", async () => {
    enable();
    serveThreadsAndSlots([], [discussion()]);
    const router = mount(`${path}?thread=topic&comment=middle`);
    const middle = (await screen.findByText("The middle reply")).closest(
      "[data-comment-id]",
    );
    await waitFor(() => expect(middle).toHaveFocus());
    expect(target()).toBe(middle);
    expect(screen.queryByText(/Show .* earlier replies/)).toBeNull();
    const first = await firstReply();
    const timestamp = within(first).getByRole("link");
    expect(timestamp).toHaveAttribute(
      "href",
      `${path}?thread=topic&comment=first`,
    );
    fireEvent.click(timestamp);
    await waitFor(() => expect(first).toHaveFocus());
    expect(target()).toBe(first);
    expect(middle).not.toHaveAttribute("data-comment-target");
    expect(router.state.location.search).toMatchObject({
      thread: "topic",
      comment: "first",
    });
    timestamp.focus();
    fireEvent.click(timestamp);
    await waitFor(() => expect(first).toHaveFocus());
  });

  it("finds a resolved Ask by comment alone and clears a restrictive filter on navigation", async () => {
    enable();
    serveThreadsAndSlots(
      [],
      [discussion(), mkThread("done", "resolved", "Is it ready?", ask())],
    );
    const router = mount(`${path}?comment=c-done`);
    const resolved = await screen.findByRole("button", {
      name: /^Resolved \(1\)/,
    });
    expect(resolved).toHaveAttribute("aria-pressed", "true");
    await waitFor(() =>
      expect(target()).toHaveAttribute("data-comment-id", "c-done"),
    );
    expect(target()?.querySelector("a")).toHaveAttribute(
      "href",
      `${path}?thread=done&comment=c-done`,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Asks \(/ }));
    await act(() =>
      router.navigate({ href: `${path}?thread=topic&comment=middle` }),
    );
    await waitFor(() =>
      expect(target()).toHaveAttribute("data-comment-id", "middle"),
    );
    expect(screen.getByRole("button", { name: /^All \(/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("scrolls instantly with reduced motion and does not replay a link when clearing a filter", async () => {
    enable(true);
    serveThreadsAndSlots([], [discussion()]);
    mount(`${path}?comment=first`);
    const first = await firstReply();
    await waitFor(() => expect(first).toHaveFocus());
    expect(scrollToSpy).toHaveBeenCalledWith(
      expect.objectContaining({ behavior: "instant" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Resolved \(/ }));
    await waitFor(() => expect(first).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /^All \(/ }));
    expect(await firstReply()).not.toHaveFocus();
    expect(target()).toBeNull();
  });

  it("opens only the specified thread for a missing or mismatched comment", async () => {
    enable();
    serveThreadsAndSlots(
      [],
      [discussion(), mkThread("done", "resolved", "Archived plan")],
    );
    mount(`${path}?thread=done&comment=first`);
    const card = (await screen.findByText("Archived plan")).closest(
      "[data-thread]",
    );
    await waitFor(() => expect(card).toHaveFocus());
    expect(target()).toBeNull();
    expect(screen.queryByText("The first reply")).toBeNull();
  });

  it("waits for a cached thread to refresh before selecting a newly arrived reply", async () => {
    enable();
    const fresh = discussion();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    server.use(
      http.get(`*${R.comments(OWNED)}`, async () => {
        await pending;
        return HttpResponse.json({
          threads: [fresh],
          open: 1,
          truncated: false,
        });
      }),
    );
    mount(`${path}?thread=topic&comment=middle`);
    const key = commentsKey(OWNED);
    lastClient.setQueryData(
      key,
      {
        threads: [{ ...fresh, comments: fresh.comments.slice(0, 1) }],
        open: 1,
        truncated: false,
      },
      { updatedAt: 0 },
    );
    await waitFor(() =>
      expect(lastClient.isFetching({ queryKey: key })).toBe(1),
    );
    expect(target()).toBeNull();
    await act(async () => finish());
    await waitFor(() =>
      expect(target()).toHaveAttribute("data-comment-id", "middle"),
    );
  });

  it("offers a non-author only Copy link and announces success after the clipboard accepts it", async () => {
    enable();
    serveThreadsAndSlots([], [discussion()]);
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("blocked"))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    mount(`${path}?thread=topic&comment=first&panel=open&tab=comments`);
    const first = await firstReply();
    const ui = within(first);
    const actions = ui.getByRole("button", { name: "Comment actions" });
    for (const result of ["Couldn't copy link", "Link copied"]) {
      fireEvent.click(actions);
      expect(ui.queryByRole("button", { name: /^(Edit|Delete)$/ })).toBeNull();
      fireEvent.click(ui.getByRole("button", { name: "Copy link" }));
      expect(writeText).toHaveBeenLastCalledWith(
        `${location.origin}${path}?thread=topic&comment=first`,
      );
      expect(await screen.findByText(result)).toBeVisible();
      if (result !== "Link copied")
        expect(screen.queryByText("Link copied")).toBeNull();
    }
  });

  it("keeps the existing thread-only behavior and menu permissions when off", async () => {
    viewport(1280);
    serveThreadsAndSlots([], [discussion()]);
    mount(`${path}?thread=topic&comment=first`);
    const first = await firstReply();
    expect(first.closest("[data-thread]")).toHaveFocus();
    expect(target()).toBeNull();
    expect(within(first).queryByRole("link")).toBeNull();
    expect(
      within(first).queryByRole("button", { name: "Comment actions" }),
    ).toBeNull();
  });
});

describe("View context in thread & ?thread= jumps for resolved threads", () => {
  it("opens Comments column, expands Resolved, highlights, focuses, and scrolls on same-page View context click and repeated clicks", async () => {
    viewport(1280);
    enablePhase2();
    serveThreadsAndSlots(
      [slot("resolved", { threadId: "t-resolved", commentId: "c-t-resolved" })],
      [
        mkThread("t-open", "open", "Open discussion thread"),
        mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
      ],
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "resolved" }]);

    const askCard = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-ask-slot="resolved"]',
      );
      if (!el) throw new Error("missing ask slot");
      return el;
    });
    const viewContextBtn = within(askCard).getByRole("button", {
      name: "View context in thread",
    });

    // Comments column starts closed.
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).toBeNull();

    // 1st click: opens Comments column, expands Resolved, selects, focuses, and scrolls.
    fireEvent.click(viewContextBtn);

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(column).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });

    // 2nd click after user hides resolved: re-expands Resolved, re-focuses, and scrolls again.
    fireEvent.click(
      within(column).getByRole("button", { name: "Hide resolved" }),
    );
    expect(column.querySelector('[data-thread="t-resolved"]')).toBeNull();
    scrollToSpy.mockClear();

    fireEvent.click(viewContextBtn);
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });

    // 3rd click while already open & visible (after blurring): smooth-scrolls & re-focuses.
    viewContextBtn.focus();
    expect(document.activeElement).toBe(viewContextBtn);
    scrollToSpy.mockClear();

    fireEvent.click(viewContextBtn);
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "smooth",
    });

    // 4th click after closing the Comments column: reopens column and focuses/scrolls.
    fireEvent.click(screen.getByRole("button", { name: "Comments, 1 open" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Comments" }),
      ).toBeNull(),
    );
    scrollToSpy.mockClear();

    fireEvent.click(viewContextBtn);
    const reopened = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = reopened.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });

    // 5th click from the Decisions tab: switches back to Comments and reveals the thread.
    fireEvent.click(within(reopened).getByRole("tab", { name: /Decisions/ }));
    expect(reopened.querySelector('[data-thread="t-resolved"]')).toBeNull();
    scrollToSpy.mockClear();

    fireEvent.click(viewContextBtn);
    await waitFor(() => {
      const threadEl = reopened.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(scrollToSpy).toHaveBeenCalled();

    // Rapid repeated clicks (>5) are never dropped by the iframe bridge rate limit.
    for (let i = 0; i < 6; i++) {
      viewContextBtn.focus();
      scrollToSpy.mockClear();
      fireEvent.click(viewContextBtn);
      await waitFor(() => {
        const threadEl = reopened.querySelector<HTMLElement>(
          '[data-thread="t-resolved"][data-active]',
        );
        expect(document.activeElement).toBe(threadEl);
      });
      expect(scrollToSpy).toHaveBeenCalled();
    }
  });

  it("opens SidePanel (<960px), expands Resolved, focuses, and scrolls ScrollArea viewport on View context click", async () => {
    viewport(800);
    enablePhase2();
    serveThreadsAndSlots(
      [slot("resolved", { threadId: "t-resolved", commentId: "c-t-resolved" })],
      [
        mkThread("t-open", "open", "Open discussion thread"),
        mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
      ],
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "resolved" }]);

    const askCard = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-ask-slot="resolved"]',
      );
      if (!el) throw new Error("missing ask slot");
      return el;
    });

    fireEvent.click(
      within(askCard).getByRole("button", { name: "View context in thread" }),
    );

    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    await waitFor(() => {
      const threadEl = panel.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(panel).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    // ScrollArea viewport is scrolled even on first mount of SidePanel.
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });
  });

  it("opens and expands Resolved for a Phase 1 same-page ask summary click (kill-switch: asks.phase2 off)", async () => {
    viewport(1280);
    // asks.phase2 is GA; the Phase 1 summary card is its kill-switch path.
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
    serveThreadsAndSlots(
      [slot("resolved", { threadId: "t-resolved", commentId: "c-t-resolved" })],
      [
        mkThread("t-open", "open", "Open discussion thread"),
        mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
      ],
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "resolved" }]);

    const askCard = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-ask-slot="resolved"]',
      );
      if (!el) throw new Error("missing ask slot");
      return el;
    });

    fireEvent.click(
      within(askCard).getByRole("button", { name: /Atlas asks/ }),
    );

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });
  });

  it("closes a LiveAskSurface reference popup and focuses the resolved thread without returning focus to the chip", async () => {
    viewport(1280);
    enablePhase2();
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            mkThread("t-open", "open", "Open discussion thread"),
            mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.get(`*${R.askSlots(OWNED)}`, () =>
        HttpResponse.json([
          slot("ref-resolved", {
            threadId: "t-resolved",
            commentId: "c-t-resolved",
          }),
        ]),
      ),
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "ref-resolved", kind: "reference" }]);

    const chip = await screen.findByRole("button", {
      name: /Decided: Yes, Friday/,
    });
    fireEvent.click(chip);

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "View context in thread" }),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
  });

  it("handles initial ?thread=<resolvedId> deep-link and repeated ?thread=<resolvedId> jumps on the same page", async () => {
    viewport(1280);
    serveThreadsAndSlots(
      [],
      [
        mkThread("t-open", "open", "Open discussion thread"),
        mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
      ],
    );

    const router = mount(`${viewerPath(OWNED)}?thread=t-resolved`);

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(column).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );

    // Hide resolved and close the Comments column, then jump to ?thread=t-resolved again.
    fireEvent.click(
      within(column).getByRole("button", { name: "Hide resolved" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Comments, 1 open" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Comments" }),
      ).toBeNull(),
    );
    scrollToSpy.mockClear();

    await act(async () => {
      await router.navigate({
        to: viewerPath(OWNED) as string,
        search: { thread: "t-resolved" } as never,
      });
    });

    const reopened = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = reopened.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(reopened).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );
  });

  it("keeps Resolved collapsed and focuses/scrolls cleanly when clicking View context in thread for an open thread", async () => {
    viewport(1280);
    enablePhase2();
    serveThreadsAndSlots(
      [
        slot("open", {
          threadId: "t-open",
          commentId: "c-t-open",
          ask: ask({ closed: false, answer: undefined }),
        }),
      ],
      [
        mkThread(
          "t-open",
          "open",
          "Ship it Friday?",
          ask({ closed: false, answer: undefined }),
        ),
        mkThread("t-resolved", "resolved", "Already resolved thread"),
      ],
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "open" }]);

    const askCard = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-ask-slot="open"]');
      if (!el) throw new Error("missing ask slot");
      return el;
    });

    fireEvent.click(
      within(askCard).getByRole("button", { name: "View context in thread" }),
    );

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-open"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(column).getByRole("button", { name: "Show resolved (1)" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(column.querySelector('[data-thread="t-resolved"]')).toBeNull();
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 280,
      behavior: "auto",
    });
  });

  it("clears openDecision and reveals the resolved thread when View context is clicked from an open decision thread", async () => {
    viewport(1280);
    enablePhase2();
    serveThreadsAndSlots(
      [slot("resolved", { threadId: "t-resolved", commentId: "c-t-resolved" })],
      [
        mkThread("t-open", "open", "Open discussion thread"),
        mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
      ],
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "resolved" }]);

    const askCard = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-ask-slot="resolved"]',
      );
      if (!el) throw new Error("missing ask slot");
      return el;
    });

    // Open Comments column, go to Decisions, and open a decision in place so openDecision is populated.
    fireEvent.click(screen.getByRole("button", { name: "Comments, 1 open" }));
    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    fireEvent.click(within(column).getByRole("tab", { name: /Decisions/ }));
    const decisionRow = await within(column).findByRole("button", {
      name: "Yes, Friday",
    });
    fireEvent.click(decisionRow);
    await waitFor(() =>
      expect(column.querySelector("[data-decision-thread]")).not.toBeNull(),
    );
    scrollToSpy.mockClear();

    // Jump from the ask slot while openDecision is populated.
    fireEvent.click(
      within(askCard).getByRole("button", { name: "View context in thread" }),
    );

    await waitFor(() => {
      expect(column.querySelector("[data-decision-thread]")).toBeNull();
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(column).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollToSpy).toHaveBeenCalled();

    // Switching back to Decisions confirms openDecision was cleared (shows list, not the old decision thread).
    fireEvent.click(within(column).getByRole("tab", { name: /Decisions/ }));
    expect(column.querySelector("[data-decision-thread]")).toBeNull();
    expect(
      within(column).getByRole("button", { name: "Yes, Friday" }),
    ).toBeInTheDocument();
  });

  it("resets railFilter from suggestions for standalone resolved threads and reveals paired resolved suggestion cards cleanly", async () => {
    viewport(1280);
    const artifact = fixtures.artifacts.find(
      (a) => a.id === OWNED,
    ) as ArtifactSummary;
    const standaloneResolved = mkThread(
      "t-resolved",
      "resolved",
      "Standalone resolved thread",
    );
    const pairedResolved = {
      ...mkThread("t-paired-resolved", "resolved", "Paired suggestion reply"),
      anchor: { kind: "note" as const, suggestionId: "s-resolved" },
    };
    serveThreadsAndSlots(
      [],
      [
        mkThread("t-open", "open", "Open discussion thread"),
        standaloneResolved,
        pairedResolved,
      ],
    );

    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [],
      resolvedSuggestions: [
        {
          suggestion: {
            suggestionId: "s-resolved",
            authorId: "author-1",
            authorName: "Sam",
            authorKind: "user",
            createdAt: "2026-11-05T10:00:00Z",
            kind: "replace",
            deletedText: "old copy",
            insertedText: "new copy",
            from: 1,
            to: 10,
          },
          outcome: "accepted",
          resolvedThreadIds: ["t-paired-resolved"],
        },
      ],
      canEdit: true,
      canComment: true,
      viewerId: "me",
      activeSuggestionKey: null,
      selectSuggestion: () => {},
      accept: () => true,
      reject: () => true,
      undo: () => true,
    };

    let apiRef: CommentsApi | null = null;
    function Harness() {
      const api = useCommentsController({
        artifact,
        version: 1,
        pinned: false,
        authed: true,
        getBridge: () => null,
        openSurface: () => {},
      });
      apiRef = api;
      return (
        <CommentsProvider value={api}>
          <DocSuggestionsProvider value={docSuggestions}>
            <CommentsColumn textFormat />
          </DocSuggestionsProvider>
        </CommentsProvider>
      );
    }

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => expect(apiRef?.threads.length).toBe(3));

    const railTabs = within(column).getByRole("tablist", {
      name: "Filter comments and suggestions",
    });

    // (a) Switch railFilter to "suggestions", hiding standalone threads.
    fireEvent.click(
      within(railTabs).getByRole("tab", { name: /^Suggestions/ }),
    );
    expect(
      within(railTabs).getByRole("tab", { name: /^Suggestions/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(column.querySelector('[data-thread="t-open"]')).toBeNull();
    expect(column.querySelector('[data-thread="t-resolved"]')).toBeNull();
    scrollToSpy.mockClear();

    // Reveal the standalone resolved thread: railFilter resets to "all", Resolved expands, thread focuses & scrolls.
    act(() => {
      apiRef?.openThread?.("t-resolved");
    });

    await waitFor(() => {
      expect(
        within(railTabs).getByRole("tab", { name: /^All/ }),
      ).toHaveAttribute("aria-selected", "true");
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(column).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });

    // Switch railFilter to "comments", hiding paired suggestion cards, then reveal the paired resolved thread.
    fireEvent.click(within(railTabs).getByRole("tab", { name: /^Comments$/ }));
    expect(
      column.querySelector('[data-suggestion-card="s-resolved"]'),
    ).toBeNull();
    scrollToSpy.mockClear();

    act(() => {
      apiRef?.openThread?.("t-paired-resolved");
    });

    await waitFor(() => {
      expect(
        within(railTabs).getByRole("tab", { name: /^All/ }),
      ).toHaveAttribute("aria-selected", "true");
      const sugCard = column.querySelector<HTMLElement>(
        '[data-suggestion-card="s-resolved"][data-active]',
      );
      expect(sugCard).not.toBeNull();
      expect(sugCard?.classList.contains("is-active")).toBe(true);
      expect(document.activeElement).toBe(sugCard);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 400,
      behavior: "auto",
    });

    // Also verify revealing the paired resolved thread while railFilter is "suggestions" focuses and smooth-scrolls it.
    fireEvent.click(
      within(railTabs).getByRole("tab", { name: /^Suggestions/ }),
    );
    const sugTab = within(railTabs).getByRole("tab", { name: /^Suggestions/ });
    sugTab.focus();
    expect(document.activeElement).toBe(sugTab);
    scrollToSpy.mockClear();

    act(() => {
      apiRef?.openThread?.("t-paired-resolved");
    });

    await waitFor(() => {
      const sugCard = column.querySelector<HTMLElement>(
        '[data-suggestion-card="s-resolved"][data-active]',
      );
      expect(sugCard).not.toBeNull();
      expect(document.activeElement).toBe(sugCard);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 400,
      behavior: "smooth",
    });

    // A permalink inside the paired discussion belongs to the individual
    // reply, even when the discussion is drawn by a suggestion card.
    act(() => apiRef?.reveal("t-paired-resolved", "c-t-paired-resolved"));
    await waitFor(() =>
      expect(column.querySelector("[data-comment-target]")).toHaveFocus(),
    );
    expect(document.activeElement).toHaveTextContent("Paired suggestion reply");
  });

  it("does not scroll back to a previously revealed paired resolved suggestion card when clicking Show in page on another thread", async () => {
    viewport(1280);
    const artifact = fixtures.artifacts.find(
      (a) => a.id === OWNED,
    ) as ArtifactSummary;
    const standaloneOpen = mkThread("t-open", "open", "Open discussion thread");
    const standaloneResolved = mkThread(
      "t-resolved",
      "resolved",
      "Standalone resolved thread",
    );
    const pairedResolved = {
      ...mkThread("t-paired-resolved", "resolved", "Paired suggestion reply"),
      anchor: { kind: "note" as const, suggestionId: "s-resolved" },
    };
    serveThreadsAndSlots(
      [],
      [standaloneOpen, standaloneResolved, pairedResolved],
    );

    const docSuggestions: DocSuggestionsContextValue = {
      suggestions: [],
      resolvedSuggestions: [
        {
          suggestion: {
            suggestionId: "s-resolved",
            authorId: "author-1",
            authorName: "Sam",
            authorKind: "user",
            createdAt: "2026-11-05T10:00:00Z",
            kind: "replace",
            deletedText: "old copy",
            insertedText: "new copy",
            from: 1,
            to: 10,
          },
          outcome: "accepted",
          resolvedThreadIds: ["t-paired-resolved"],
        },
      ],
      canEdit: true,
      canComment: true,
      viewerId: "me",
      activeSuggestionKey: null,
      selectSuggestion: () => {},
      accept: () => true,
      reject: () => true,
      undo: () => true,
    };

    let apiRef: CommentsApi | null = null;
    function Harness() {
      const api = useCommentsController({
        artifact,
        version: 1,
        pinned: false,
        authed: true,
        getBridge: () => null,
        openSurface: () => {},
      });
      apiRef = api;
      return (
        <CommentsProvider value={api}>
          <DocSuggestionsProvider value={docSuggestions}>
            <CommentsColumn textFormat />
          </DocSuggestionsProvider>
        </CommentsProvider>
      );
    }

    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => expect(apiRef?.threads.length).toBe(3));
    scrollToSpy.mockClear();

    // Reveal the paired resolved suggestion card (top: 400): hidden until
    // Resolved expands, so it mounts on this reveal and positions immediately.
    expect(
      column.querySelector('[data-suggestion-card="s-resolved"]'),
    ).toBeNull();
    act(() => {
      apiRef?.openThread?.("t-paired-resolved");
    });

    await waitFor(() => {
      const sugCard = column.querySelector<HTMLElement>(
        '[data-suggestion-card="s-resolved"][data-active]',
      );
      expect(sugCard).not.toBeNull();
      expect(document.activeElement).toBe(sugCard);
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 400,
      behavior: "auto",
    });

    // Click Show in page on the open thread (top: 280): must NOT scroll back to s-resolved (top: 400).
    scrollToSpy.mockClear();
    const openThreadEl = column.querySelector<HTMLElement>(
      '[data-thread="t-open"]',
    );
    expect(openThreadEl).not.toBeNull();
    fireEvent.click(
      within(openThreadEl as HTMLElement).getByRole("button", {
        name: /^Show in page:/,
      }),
    );

    await waitFor(() => {
      expect(
        column.querySelector('[data-thread="t-open"][data-active]'),
      ).not.toBeNull();
      expect(
        column.querySelector(
          '[data-suggestion-card="s-resolved"][data-active]',
        ),
      ).toBeNull();
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 280,
      behavior: "auto",
    });

    // Click Show in page on the standalone resolved thread (top: 440): still no stale scroll to s-resolved.
    scrollToSpy.mockClear();
    const resolvedThreadEl = column.querySelector<HTMLElement>(
      '[data-thread="t-resolved"]',
    );
    expect(resolvedThreadEl).not.toBeNull();
    fireEvent.click(
      within(resolvedThreadEl as HTMLElement).getByRole("button", {
        name: /^Show in page:/,
      }),
    );

    await waitFor(() => {
      expect(
        column.querySelector('[data-thread="t-resolved"][data-active]'),
      ).not.toBeNull();
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });

    // Re-revealing the paired resolved suggestion card afterwards still scrolls and focuses it.
    scrollToSpy.mockClear();
    act(() => {
      apiRef?.openThread?.("t-paired-resolved");
    });

    await waitFor(() => {
      const sugCard = column.querySelector<HTMLElement>(
        '[data-suggestion-card="s-resolved"][data-active]',
      );
      expect(sugCard).not.toBeNull();
      expect(document.activeElement).toBe(sugCard);
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 400,
      behavior: "smooth",
    });
  });

  it("waits for an in-flight refresh after stale cached threads before dropping ?thread= and jumps once the target thread arrives", async () => {
    viewport(1280);
    let resolveRefresh!: () => void;
    let refreshStarted = false;
    server.use(
      http.get(`*${R.comments(OWNED)}`, async () => {
        refreshStarted = true;
        await new Promise<void>((r) => {
          resolveRefresh = r;
        });
        return HttpResponse.json({
          threads: [
            mkThread("t-open", "open", "Open discussion thread"),
            mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
          ],
          open: 1,
          truncated: false,
        });
      }),
    );

    const qc = makeQueryClient();
    // Seed stale cached threads omitting t-resolved so isPending is false while isFetching is true on mount.
    qc.setQueryData(
      commentsKey(OWNED),
      {
        threads: [mkThread("t-open", "open", "Stale cached open thread")],
        open: 1,
        truncated: false,
      },
      { updatedAt: 0 },
    );

    const router = createAppRouter(
      createMemoryHistory({
        initialEntries: [`${viewerPath(OWNED)}?thread=t-resolved`],
      }),
    );
    render(
      <QueryClientProvider client={qc}>
        <RedirectProvider value={vi.fn()}>
          <RouterProvider router={router} />
        </RedirectProvider>
      </QueryClientProvider>,
    );

    // Wait until the viewer renders with the stale cache and the background refresh is in flight.
    await screen.findByRole("button", { name: "Comments, 1 open" });
    await waitFor(() => expect(refreshStarted).toBe(true));

    // While the refresh is still in flight, ?thread= must NOT be dropped and Comments must not have given up.
    expect(router.state.location.searchStr).toContain("thread=t-resolved");
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).toBeNull();

    // Finish the refresh returning t-resolved: jump executes cleanly and clears ?thread=.
    await act(async () => {
      resolveRefresh();
    });

    const column = await screen.findByRole("complementary", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = column.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(
      within(column).getByRole("button", { name: "Hide resolved" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );
  });

  it("drops ?thread= once an in-flight refresh settles without finding the target thread", async () => {
    viewport(1280);
    let resolveRefresh!: () => void;
    let refreshStarted = false;
    server.use(
      http.get(`*${R.comments(OWNED)}`, async () => {
        refreshStarted = true;
        await new Promise<void>((r) => {
          resolveRefresh = r;
        });
        return HttpResponse.json({
          threads: [mkThread("t-open", "open", "Open discussion thread")],
          open: 1,
          truncated: false,
        });
      }),
    );

    const qc = makeQueryClient();
    qc.setQueryData(
      commentsKey(OWNED),
      {
        threads: [mkThread("t-open", "open", "Stale cached open thread")],
        open: 1,
        truncated: false,
      },
      { updatedAt: 0 },
    );

    const router = createAppRouter(
      createMemoryHistory({
        initialEntries: [`${viewerPath(OWNED)}?thread=t-missing`],
      }),
    );
    render(
      <QueryClientProvider client={qc}>
        <RedirectProvider value={vi.fn()}>
          <RouterProvider router={router} />
        </RedirectProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("button", { name: "Comments, 1 open" });
    await waitFor(() => expect(refreshStarted).toBe(true));
    expect(router.state.location.searchStr).toContain("thread=t-missing");

    await act(async () => {
      resolveRefresh();
    });

    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("thread="),
    );
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).toBeNull();
  });

  it("at 390px returns focus to the reference chip when pressing Escape from CommentsDialog opened via a reference popup", async () => {
    viewport(390);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
    enablePhase2();
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            mkThread("t-open", "open", "Open discussion thread"),
            mkThread("t-resolved", "resolved", "Ship it Friday?", ask()),
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.get(`*${R.askSlots(OWNED)}`, () =>
        HttpResponse.json([
          slot("ref-resolved", {
            threadId: "t-resolved",
            commentId: "c-t-resolved",
          }),
        ]),
      ),
    );

    mount(viewerPath(OWNED));
    await reportSlots([{ key: "ref-resolved", kind: "reference" }]);

    const chip = await screen.findByRole("button", {
      name: /Decided: Yes, Friday/,
    });
    fireEvent.click(chip);

    const refDialog = await screen.findByRole("dialog");
    const viewContextBtn = within(refDialog).getByRole("button", {
      name: "View context in thread",
    });
    // Simulate keyboard focus on the button inside the closing reference popup.
    viewContextBtn.focus();
    expect(document.activeElement).toBe(viewContextBtn);

    fireEvent.click(viewContextBtn);

    const commentsDialog = await screen.findByRole("dialog", {
      name: "Comments",
    });
    await waitFor(() => {
      const threadEl = commentsDialog.querySelector<HTMLElement>(
        '[data-thread="t-resolved"][data-active]',
      );
      expect(threadEl).not.toBeNull();
      expect(document.activeElement).toBe(threadEl);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 440,
      behavior: "auto",
    });

    // Pressing Escape closes CommentsDialog and returns focus cleanly to the reference chip.
    fireEvent.keyDown(commentsDialog, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Comments" })).toBeNull(),
    );
    expect(document.activeElement).toBe(chip);
  });
});
