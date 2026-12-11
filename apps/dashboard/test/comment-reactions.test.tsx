// #3999 Slice 2A: dashboard comment reaction quick bar, pills, tooltips,
// optimistic toggle, and read-only/anonymous hiding.
import type { Comment, CommentList, CommentReaction } from "@oa/shared";
import { R } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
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

function Harness({ canReact }: { canReact: boolean }) {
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

    // Click 👍 again: must NOT be deadlocked in inFlightRef; second 👍 toggle must fire.
    fireEvent.click(thumbsBtn);
    await waitFor(() => expect(posted).toEqual(["👍", "👀", "👍"]));
  });
});
