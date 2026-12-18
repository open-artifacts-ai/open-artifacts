// #3999 Slice 2A: dashboard comment reaction quick bar, pills, tooltips,
// optimistic toggle, and read-only/anonymous hiding.
import type { Comment, CommentList, CommentReaction } from "@oa/shared";
import { R } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commentsKey,
  useThreads,
  useToggleReaction,
} from "../src/api/comments";
import {
  QUICK_REACTION_EMOJIS,
  ReactionPills,
  ReactionQuickBar,
  reactionTooltip,
} from "../src/viewer/comments/CommentReactions";
import { installHarness, server } from "./harness";

installHarness();

const ARTIFACT_ID = "Ar9Kd3mXc7KpR4tW";
const THREAD_ID = "Th9Kd3mXc7KpR4tW";
const COMMENT_ID = "Cm9Kd3mXc7KpR4tW";

function baseComment(reactions?: CommentReaction[]): Comment {
  return {
    id: COMMENT_ID,
    body: "Looks good to me",
    author: { kind: "user", id: "u1", name: "Alice", me: true },
    createdAt: "2026-12-06T10:00:00Z",
    editedAt: null,
    typed: true,
    can: { edit: true, delete: true },
    ...(reactions?.length ? { reactions } : {}),
  };
}

function Harness({ canReact, cards }: { canReact: boolean; cards?: boolean }) {
  const { data } = useThreads(ARTIFACT_ID, true, !canReact);
  const toggle = useToggleReaction(ARTIFACT_ID, !canReact);
  const thread = data?.threads[0];
  const comment = thread?.comments[0];
  if (!thread || !comment) return null;
  return (
    <div className="group/comment" data-comment={comment.id}>
      {canReact && (
        <ReactionQuickBar
          reactions={comment.reactions}
          onToggle={(emoji) =>
            toggle.mutate({ thread: thread.id, comment: comment.id, emoji })
          }
        />
      )}
      <p>{comment.body}</p>
      <ReactionPills
        cards={cards}
        viewerId="u1"
        reactions={comment.reactions}
        canReact={canReact}
        onToggle={(emoji) =>
          toggle.mutate({ thread: thread.id, comment: comment.id, emoji })
        }
      />
    </div>
  );
}

function wrap(qc: QueryClient, children: ReactNode) {
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe("CommentReactions UI (#3999 Slice 2A)", () => {
  it("renders quick-reaction hover bar and optimistically toggles pills & counts", async () => {
    let currentReactions: CommentReaction[] = [];
    const posted: string[] = [];

    server.use(
      http.get(`*${R.comments(ARTIFACT_ID)}`, () => {
        const list: CommentList = {
          threads: [
            {
              id: THREAD_ID,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-06T10:00:00Z",
              comments: [baseComment(currentReactions)],
            },
          ],
          open: 1,
          truncated: false,
        };
        return HttpResponse.json(list);
      }),
      http.post(
        `*${R.commentReactions(ARTIFACT_ID, THREAD_ID, COMMENT_ID)}`,
        async ({ request }) => {
          const { emoji } = (await request.json()) as {
            emoji: CommentReaction["emoji"];
          };
          posted.push(emoji);
          const hit = currentReactions.find((r) => r.emoji === emoji);
          const reacted = !hit?.reactedByMe;
          if (!reacted) {
            currentReactions = currentReactions.filter(
              (r) => r.emoji !== emoji,
            );
          } else {
            currentReactions = [
              ...currentReactions,
              {
                emoji,
                count: 1,
                reactedByMe: true,
                actors: [{ id: "u1", name: "Alice" }],
              },
            ];
          }
          return HttpResponse.json({
            threadId: THREAD_ID,
            commentId: COMMENT_ID,
            emoji,
            reacted,
            ...(currentReactions.length ? { reactions: currentReactions } : {}),
          });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(wrap(qc, <Harness canReact={true} />));

    // Quick-reaction bar shows all 4 quick emojis; no pills rendered initially.
    const quickBar = await screen.findByRole("group", {
      name: "Quick reactions",
    });
    for (const emoji of QUICK_REACTION_EMOJIS) {
      expect(
        screen.getByRole("button", { name: `React with ${emoji}` }),
      ).toBeTruthy();
    }
    expect(quickBar).toBeTruthy();
    expect(document.querySelector("[data-reaction-pills]")).toBeNull();

    // Clicking 👍 adds the pill optimistically and syncs with the server.
    fireEvent.click(screen.getByRole("button", { name: "React with 👍" }));
    await waitFor(() => {
      const pill = screen.getByRole("button", {
        name: /👍 1, reacted by/,
      });
      expect(pill.textContent).toContain("1");
      expect(pill.getAttribute("aria-pressed")).toBe("true");
    });
    await waitFor(() => expect(posted).toEqual(["👍"]));

    // Clicking the pill toggles it back off and removes the pills container.
    fireEvent.click(
      screen.getByRole("button", {
        name: /👍 1, reacted by/,
      }),
    );
    await waitFor(() => {
      expect(document.querySelector("[data-reaction-pills]")).toBeNull();
    });
    await waitFor(() => expect(posted).toEqual(["👍", "👍"]));
  });

  it("shows accessible tooltip names including overflow count", () => {
    const r: CommentReaction = {
      emoji: "🎉",
      count: 4,
      reactedByMe: false,
      actors: [
        { id: "u:1", name: "Alice" },
        { id: "u:2", name: "Bob" },
      ],
    };
    expect(reactionTooltip(r)).toBe("Alice, Bob and 2 others");

    const onToggle = vi.fn();
    render(
      <ReactionPills reactions={[r]} canReact={true} onToggle={onToggle} />,
    );
    const btn = screen.getByRole("button", {
      name: "🎉 4, reacted by Alice, Bob and 2 others",
    });
    expect(btn.getAttribute("title")).toBe("Alice, Bob and 2 others");
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalledWith("🎉");
  });

  it("hides toggle buttons for anonymous/read-only viewers while displaying existing counts", () => {
    const reactions: CommentReaction[] = [
      {
        emoji: "👀",
        count: 3,
        reactedByMe: false,
        actors: [
          { id: "u:1", name: "Alice" },
          { id: "u:2", name: "Bob" },
          { id: "u:3", name: "Carol" },
        ],
      },
    ];
    const onToggle = vi.fn();
    render(
      <ReactionPills
        reactions={reactions}
        canReact={false}
        onToggle={onToggle}
      />,
    );

    // No button role when read-only/anonymous
    expect(screen.queryByRole("button")).toBeNull();
    const pill = screen.getByLabelText("👀 3, reacted by Alice, Bob, Carol");
    expect(pill.tagName).toBe("SPAN");
    expect(pill.textContent).toContain("3");
    expect(pill.getAttribute("title")).toBe("Alice, Bob, Carol");
  });

  it("omits ReactionPills container completely when reactions is empty", () => {
    const qc = new QueryClient();
    qc.setQueryData<CommentList>(commentsKey(ARTIFACT_ID), {
      threads: [],
      open: 0,
      truncated: false,
    });
    const { container } = render(
      <ReactionPills reactions={[]} canReact={true} onToggle={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("deduplicates rapid double-clicks on the same (commentId, emoji) while in flight", async () => {
    let resolvePost!: () => void;
    let postCount = 0;
    server.use(
      http.get(`*${R.comments(ARTIFACT_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: THREAD_ID,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-06T10:00:00Z",
              comments: [baseComment([])],
            },
          ],
          open: 1,
          truncated: false,
        } satisfies CommentList),
      ),
      http.post(
        `*${R.commentReactions(ARTIFACT_ID, THREAD_ID, COMMENT_ID)}`,
        async () => {
          postCount++;
          await new Promise<void>((r) => {
            resolvePost = r;
          });
          return HttpResponse.json({
            threadId: THREAD_ID,
            commentId: COMMENT_ID,
            emoji: "👍",
            reacted: true,
            reactions: [
              {
                emoji: "👍",
                count: 1,
                reactedByMe: true,
                actors: [{ id: "u1", name: "Alice" }],
              },
            ],
          });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(wrap(qc, <Harness canReact={true} />));

    const btn = await screen.findByRole("button", { name: "React with 👍" });
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);

    await waitFor(() => expect(postCount).toBe(1));
    resolvePost();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /👍 1/ })).toBeTruthy();
    });
    expect(postCount).toBe(1);
  });

  it("surgically rolls back only the failed emoji without clobbering concurrent reactions on other emojis", async () => {
    let failThumbs!: () => void;
    let resolveEyes!: () => void;
    let resolveRefetch!: () => void;
    let getCount = 0;
    server.use(
      http.get(`*${R.comments(ARTIFACT_ID)}`, async () => {
        getCount++;
        if (getCount > 1) {
          await new Promise<void>((r) => {
            resolveRefetch = r;
          });
        }
        return HttpResponse.json({
          threads: [
            {
              id: THREAD_ID,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-06T10:00:00Z",
              comments: [baseComment([])],
            },
          ],
          open: 1,
          truncated: false,
        } satisfies CommentList);
      }),
      http.post(
        `*${R.commentReactions(ARTIFACT_ID, THREAD_ID, COMMENT_ID)}`,
        async ({ request }) => {
          const { emoji } = (await request.json()) as {
            emoji: CommentReaction["emoji"];
          };
          if (emoji === "👍") {
            await new Promise<void>((r) => {
              failThumbs = r;
            });
            return HttpResponse.json(
              { error: "server_error", message: "boom" },
              { status: 500 },
            );
          }
          await new Promise<void>((r) => {
            resolveEyes = r;
          });
          return HttpResponse.json({
            threadId: THREAD_ID,
            commentId: COMMENT_ID,
            emoji: "👀",
            reacted: true,
            reactions: [
              {
                emoji: "👀",
                count: 1,
                reactedByMe: true,
                actors: [{ id: "u1", name: "Alice" }],
              },
            ],
          });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(wrap(qc, <Harness canReact={true} />));

    const thumbsBtn = await screen.findByRole("button", {
      name: "React with 👍",
    });
    const eyesBtn = screen.getByRole("button", { name: "React with 👀" });
    fireEvent.click(thumbsBtn);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /👍 1/ })).toBeTruthy(),
    );
    fireEvent.click(eyesBtn);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /👀 1/ })).toBeTruthy(),
    );

    // Fail 👍 while 👀 is still in flight: 👍 rolls back, 👀 stays!
    failThumbs();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /👍 1/ })).toBeNull();
    });
    expect(screen.getByRole("button", { name: /👀 1/ })).toBeTruthy();

    resolveEyes();
    resolveRefetch?.();
  });

  it("removes only the current user by id when another user shares the same display name", async () => {
    let resolvePost!: () => void;
    const initial: CommentReaction[] = [
      {
        emoji: "👍",
        count: 2,
        reactedByMe: true,
        actors: [
          { id: "u1", name: "Alice" },
          { id: "u2", name: "Alice" },
        ],
      },
    ];
    server.use(
      http.get(`*${R.comments(ARTIFACT_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: THREAD_ID,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-06T10:00:00Z",
              comments: [baseComment(initial)],
            },
          ],
          open: 1,
          truncated: false,
        } satisfies CommentList),
      ),
      http.post(
        `*${R.commentReactions(ARTIFACT_ID, THREAD_ID, COMMENT_ID)}`,
        async () => {
          await new Promise<void>((r) => {
            resolvePost = r;
          });
          return HttpResponse.json({
            threadId: THREAD_ID,
            commentId: COMMENT_ID,
            emoji: "👍",
            reacted: false,
            reactions: [
              {
                emoji: "👍",
                count: 1,
                reactedByMe: false,
                actors: [{ id: "u2", name: "Alice" }],
              },
            ],
          });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(["me"], {
      user: {
        id: "u1",
        name: "Alice",
        email: "alice1@x.com",
        role: "member",
      },
    });
    render(wrap(qc, <Harness canReact={true} />));

    const pill = await screen.findByRole("button", {
      name: "👍 2, reacted by Alice, Alice",
    });
    fireEvent.click(pill);

    // Optimistic update removes only u1, preserving u2 ("Alice")!
    await waitFor(() => {
      const updated = screen.getByRole("button", {
        name: "👍 1, reacted by Alice",
      });
      expect(updated.getAttribute("aria-pressed")).toBe("false");
    });
    resolvePost();
  });

  it("releases in-flight lock for the first emoji when another emoji is toggled concurrently", async () => {
    let resolveFirstThumbs!: () => void;
    let resolveEyes!: () => void;
    const posted: string[] = [];
    let currentReactions: CommentReaction[] = [];

    server.use(
      http.get(`*${R.comments(ARTIFACT_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: THREAD_ID,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-06T10:00:00Z",
              comments: [baseComment(currentReactions)],
            },
          ],
          open: 1,
          truncated: false,
        } satisfies CommentList),
      ),
      http.post(
        `*${R.commentReactions(ARTIFACT_ID, THREAD_ID, COMMENT_ID)}`,
        async ({ request }) => {
          const { emoji } = (await request.json()) as {
            emoji: CommentReaction["emoji"];
          };
          posted.push(emoji);
          if (emoji === "👍" && posted.filter((e) => e === "👍").length === 1) {
            await new Promise<void>((r) => {
              resolveFirstThumbs = r;
            });
          } else if (emoji === "👀") {
            await new Promise<void>((r) => {
              resolveEyes = r;
            });
          }
          const hit = currentReactions.find((r) => r.emoji === emoji);
          const reacted = !hit?.reactedByMe;
          currentReactions = reacted
            ? [
                ...currentReactions,
                {
                  emoji,
                  count: 1,
                  reactedByMe: true,
                  actors: [{ id: "u1", name: "Alice" }],
                },
              ]
            : currentReactions.filter((r) => r.emoji !== emoji);
          return HttpResponse.json({
            threadId: THREAD_ID,
            commentId: COMMENT_ID,
            emoji,
            reacted,
            ...(currentReactions.length ? { reactions: currentReactions } : {}),
          });
        },
      ),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(wrap(qc, <Harness canReact={true} />));

    const thumbsBtn = await screen.findByRole("button", {
      name: "React with 👍",
    });
    const eyesBtn = screen.getByRole("button", { name: "React with 👀" });

    // Click 👍, then click 👀 while 👍 is still in flight.
    fireEvent.click(thumbsBtn);
    await waitFor(() => expect(posted).toEqual(["👍"]));
    fireEvent.click(eyesBtn);
    await waitFor(() => expect(posted).toEqual(["👍", "👀"]));

    // Resolve both in-flight requests.
    resolveFirstThumbs();
    resolveEyes();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /👍 1/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /👀 1/ })).toBeTruthy();
    });

    // Both requests have settled, so a new 👍 must go through.
    fireEvent.click(thumbsBtn);
    await waitFor(() => expect(posted).toEqual(["👍", "👀", "👍"]));
  });
});

describe("Who reacted (#4994)", () => {
  const product = { id: "agent:one", name: "Product" };
  const eyes: CommentReaction = {
    emoji: "👀",
    count: 1,
    actors: [product],
    reactedByMe: false,
  };
  const mouse = { pointerType: "mouse" };
  const touch = { pointerType: "touch", clientX: 18, clientY: 22 };
  const tooltip = () => screen.queryByRole("tooltip");
  const button = () => {
    const pill = screen.getByRole("button", { name: /^👀,/ });
    vi.spyOn(pill, "getBoundingClientRect").mockReturnValue(
      new DOMRect(30, 80, 40, 17),
    );
    return pill;
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses only permitted names, prioritizes a verified viewer, and updates in place", () => {
    const props = {
      cards: true,
      canReact: true,
      viewerId: "u1",
      onToggle: vi.fn(),
    };
    const { rerender } = render(
      <ReactionPills {...props} reactions={[eyes]} />,
    );
    const pill = button();
    expect(pill).not.toHaveAttribute("title");
    expect(pill).toHaveAccessibleName("👀, 1, Product");
    expect(tooltip()).toBeNull();
    fireEvent.pointerEnter(pill, mouse);
    expect(tooltip()).toHaveTextContent("Productreacted with eyes");
    const actors = [
      { id: "u2", name: "Mira" },
      product,
      { id: "agent:two", name: "Design" },
      { id: "u1", name: "Mira" },
    ];
    const update = (patch: Partial<CommentReaction>) =>
      rerender(
        <ReactionPills {...props} reactions={[{ ...eyes, ...patch }]} />,
      );
    update({ actors, count: 4, reactedByMe: true });
    expect(pill).toHaveAccessibleName("👀, 4, You, Mira, Product, and 1 other");
    expect(pill).toHaveAttribute("aria-pressed", "true");
    expect(tooltip()).toHaveTextContent("You, Mira, Product, and 1 other");
    update({ actors: actors.slice(0, 3), count: 24, reactedByMe: true });
    expect(tooltip()).toHaveTextContent("Mira, Product, Design, and 21 others");
    expect(tooltip()).not.toHaveTextContent("You");
    update({ actors: [{ id: "hidden", name: " " }], count: 2 });
    expect(tooltip()).toHaveTextContent("2 reactionseyes");
    expect(tooltip()).not.toHaveTextContent(/hidden|reacted with/);
    update({ actors: [] });
    expect(tooltip()).toHaveTextContent("1 reactioneyes");
    expect(props.onToggle).not.toHaveBeenCalled();
  });

  it("allows crossing the gap and dismisses on leave, blur and Escape without closing the panel", () => {
    vi.useFakeTimers();
    const onToggle = vi.fn();
    const key = vi.fn();
    render(
      <div role="dialog" aria-label="Comments" onKeyDown={key}>
        <ReactionPills cards canReact reactions={[eyes]} onToggle={onToggle} />
      </div>,
    );
    const pill = button();
    fireEvent.pointerEnter(pill, mouse);
    const card = screen.getByRole("tooltip");
    expect(screen.getByRole("dialog")).not.toContainElement(card);
    fireEvent.pointerLeave(pill, mouse);
    act(() => vi.advanceTimersByTime(139));
    fireEvent.pointerEnter(card, mouse);
    act(() => vi.advanceTimersByTime(200));
    expect(tooltip()).toBe(card);
    fireEvent.pointerLeave(card, mouse);
    act(() => vi.advanceTimersByTime(140));
    expect(tooltip()).toBeNull();
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => pill.focus());
    expect(tooltip()).toBeInTheDocument();
    fireEvent.pointerLeave(pill, mouse);
    act(() => vi.advanceTimersByTime(140));
    expect(tooltip()).toBeInTheDocument();
    fireEvent.keyDown(pill, { key: "Escape" });
    expect(tooltip()).toBeNull();
    expect(pill).toHaveFocus();
    expect(key).not.toHaveBeenCalled();
    act(() => pill.blur());
    act(() => pill.focus());
    act(() => pill.blur());
    expect(tooltip()).toBeNull();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("holds for 400ms, consumes only that click, and leaves tap and keyboard activation intact", () => {
    vi.useFakeTimers();
    const onToggle = vi.fn();
    render(
      <ReactionPills cards canReact reactions={[eyes]} onToggle={onToggle} />,
    );
    const pill = button();
    fireEvent.pointerDown(pill, touch);
    act(() => vi.advanceTimersByTime(399));
    expect(tooltip()).toBeNull();
    fireEvent.pointerMove(pill, { ...touch, clientX: 26 });
    act(() => vi.advanceTimersByTime(1));
    expect(tooltip()).toBeInTheDocument();
    expect(fireEvent.contextMenu(pill)).toBe(false);
    fireEvent.pointerUp(pill, touch);
    fireEvent.click(pill, { detail: 1 });
    expect(tooltip()).toBeInTheDocument();
    expect(onToggle).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body, touch);
    expect(tooltip()).toBeNull();
    fireEvent.pointerDown(pill, touch);
    fireEvent.pointerUp(pill, touch);
    fireEvent.click(pill, { detail: 1 });
    expect(onToggle).toHaveBeenCalledExactlyOnceWith("👀");
    expect(tooltip()).toBeNull();
    fireEvent.pointerDown(pill, touch);
    act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerUp(pill, touch);
    fireEvent.click(pill, { detail: 0 });
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it("cancels inspection and suppresses stray clicks on scroll, cancellation or motion past 8px", () => {
    vi.useFakeTimers();
    const onToggle = vi.fn();
    render(
      <ReactionPills cards canReact reactions={[eyes]} onToggle={onToggle} />,
    );
    const pill = button();
    for (const cancel of [
      () => fireEvent.scroll(document.body),
      () => fireEvent.pointerCancel(pill, touch),
      () => fireEvent.pointerMove(pill, { ...touch, clientX: 27 }),
    ]) {
      fireEvent.pointerDown(pill, touch);
      cancel();
      act(() => vi.advanceTimersByTime(400));
      fireEvent.pointerUp(pill, touch);
      fireEvent.click(pill, { detail: 1 });
      expect(tooltip()).toBeNull();
      expect(onToggle).not.toHaveBeenCalled();
    }
  });

  it("makes read-only pills focusable without offering a toggle or unmasking the viewer", () => {
    const onToggle = vi.fn();
    const masked = {
      ...eyes,
      actors: [
        { id: "agent:opaque", name: "Agent" },
        { id: "u:opaque", name: "Member" },
      ],
      count: 2,
    };
    render(
      <ReactionPills
        cards
        canReact={false}
        reactions={[masked]}
        onToggle={onToggle}
      />,
    );
    const pill = button();
    expect(pill).not.toHaveAttribute("aria-pressed");
    expect(pill).toHaveAccessibleName("👀, 2, Agent and Member");
    fireEvent.click(pill);
    expect(tooltip()).toHaveTextContent("Agent and Member");
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus nearby when a reaction reaches zero", async () => {
    const row = (reactions: CommentReaction[]) => (
      <div data-comment={COMMENT_ID}>
        <button type="button" aria-label="Comment actions" />
        <ReactionPills
          cards
          canReact
          reactions={reactions}
          onToggle={vi.fn()}
        />
      </div>
    );
    const thumbs = { ...eyes, emoji: "👍" as const };
    const { rerender } = render(row([eyes, thumbs]));
    const pill = button();
    act(() => pill.focus());
    rerender(row([thumbs]));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^👍,/ })).toHaveFocus(),
    );
    rerender(row([]));
    await waitFor(() =>
      expect(screen.getByLabelText("Comment actions")).toHaveFocus(),
    );
    expect(tooltip()).toBeNull();
  });

  it("clamps to the rail, flips above, tracks scroll, and closes when the pill scrolls away", () => {
    const { container } = render(
      <div style={{ overflowY: "auto" }}>
        <ReactionPills cards canReact reactions={[eyes]} onToggle={vi.fn()} />
      </div>,
    );
    const rail = container.firstElementChild as HTMLElement;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(
      new DOMRect(80, 60, 260, 320),
    );
    const pill = button();
    const position = vi.spyOn(pill, "getBoundingClientRect");
    position.mockReturnValue(new DOMRect(288, 339, 40, 17));
    fireEvent.pointerEnter(pill, mouse);
    const pop = screen.getByRole("tooltip");
    Object.defineProperties(pop, {
      scrollHeight: { value: 56 },
      offsetHeight: { value: 58 },
      offsetWidth: { value: 167 },
    });
    fireEvent.resize(window);
    expect(pop).toHaveStyle({ left: "161px", top: "275px", maxWidth: "236px" });
    position.mockReturnValue(new DOMRect(86, 108, 40, 17));
    fireEvent.scroll(rail);
    expect(pop).toHaveStyle({ left: "92px", top: "131px" });
    position.mockReturnValue(new DOMRect(86, 30, 40, 17));
    fireEvent.scroll(rail);
    expect(tooltip()).toBeNull();
  });

  it("keeps live names through a failed write and reconciles the POST before any refetch", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(["me"], { user: { id: "u1", name: "Mira" } });
    const list = (reaction: CommentReaction): CommentList => ({
      threads: [
        {
          id: THREAD_ID,
          anchor: { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-06T10:00:00Z",
          comments: [baseComment([reaction])],
        },
      ],
      open: 1,
      truncated: false,
    });
    let current = list(eyes);
    const writes: ((response: Response) => void)[] = [];
    let blockReads = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`*${R.comments(ARTIFACT_ID)}`, async () => {
        if (blockReads) await gate;
        return HttpResponse.json(current);
      }),
      http.post(
        `*${R.commentReactions(ARTIFACT_ID, THREAD_ID, COMMENT_ID)}`,
        () =>
          new Promise<Response>((resolve) => {
            writes.push(resolve);
          }),
      ),
    );
    render(wrap(qc, <Harness canReact cards />));
    await screen.findByRole("button", { name: /^👀,/ });
    const pill = button();
    fireEvent.pointerEnter(pill, mouse);
    fireEvent.click(pill);
    await waitFor(() => expect(writes).toHaveLength(1));
    await waitFor(() => expect(tooltip()).toHaveTextContent("You and Product"));
    const live = {
      ...eyes,
      actors: [product, { id: "u2", name: "Sam" }],
      count: 2,
    };
    current = list(live);
    await qc.refetchQueries({ queryKey: commentsKey(ARTIFACT_ID) });
    await waitFor(() =>
      expect(tooltip()).toHaveTextContent("You, Product, and Sam"),
    );
    expect(pill).toHaveAttribute("aria-pressed", "true");
    writes[0](HttpResponse.error());
    await waitFor(() =>
      expect(pill).toHaveAccessibleName("👀, 2, Product and Sam"),
    );
    expect(tooltip()).toHaveTextContent("Product and Sam");
    expect(pill).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(pill);
    await waitFor(() => expect(writes).toHaveLength(2));
    blockReads = true;
    const confirmed = {
      ...eyes,
      count: 2,
      reactedByMe: true,
      actors: [
        { id: "u1", name: "Mira" },
        { id: "u3", name: "Renamed" },
      ],
    };
    current = list(confirmed);
    writes[1](
      HttpResponse.json({
        threadId: THREAD_ID,
        commentId: COMMENT_ID,
        emoji: "👀",
        reacted: true,
        reactions: [confirmed],
      }),
    );
    try {
      await waitFor(() =>
        expect(pill).toHaveAccessibleName("👀, 2, You and Renamed"),
      );
      expect(tooltip()).toHaveTextContent("You and Renamed");
      expect(tooltip()).not.toHaveTextContent("Sam");
    } finally {
      release();
    }
  });
});
