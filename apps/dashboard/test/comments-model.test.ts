import type { CommentThread } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  arrange,
  createGate,
  frameThreads,
  numbering,
} from "../src/viewer/comments/model";
import {
  claimNoteReveal,
  dropPendingActivitySeq,
  isLatestNoteReveal,
  noteSubmitSeq,
  recordNoteSubmitSeq,
  recordPendingActivitySeq,
  resetNoteSubmitSeqs,
  transferNoteSubmitSeq,
} from "../src/viewer/comments/tempId";

const author = { kind: "user", name: "Sam Secret", me: false } as const;
const thread = (
  id: string,
  anchor: CommentThread["anchor"],
  over: Partial<CommentThread> = {},
): CommentThread => ({
  id,
  anchor,
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: `2026-11-05T10:00:0${id.length}Z`,
  comments: [
    {
      id: `c-${id}`,
      body: "private words",
      author,
      createdAt: "2026-11-05T10:00:00Z",
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
    },
  ],
  ...over,
});
const text = {
  kind: "text",
  version: 1,
  exact: "hello",
  prefix: "",
  suffix: "",
} as const;

describe("frameThreads", () => {
  it("carries only ids, anchors and numbers: never comment text or names", () => {
    const out = frameThreads(
      [
        thread("a", text),
        thread("bb", { kind: "note" }),
        thread(
          "c",
          {
            kind: "element",
            path: "#section",
            label: "private label",
            x: 0.5,
            y: 0.5,
            version: 1,
          },
          { createdAt: "2026-11-06T00:00:00Z" },
        ),
      ],
      "a",
    );
    expect(out).toEqual([{ id: "a", anchor: text, n: 1, active: true }]);
    const json = JSON.stringify(out);
    expect(json).not.toContain("private words");
    expect(json).not.toContain("Sam Secret");
  });
  it("omits legacy element-anchored threads from frame messages", () => {
    const anchor = {
      kind: "element",
      path: "#heading",
      label: "heading",
      x: 0.5,
      y: 0.5,
      version: 2,
    } as const;
    const threads = [thread("q", text), thread("one", anchor)];
    expect(frameThreads(threads, null)).toEqual([
      { id: "q", anchor: text, n: 1 },
    ]);
  });
  it("marks resolved threads and skips ids the frame schema would refuse", () => {
    const out = frameThreads(
      [thread("a", text, { status: "resolved" }), thread("bad id!", text)],
      null,
    );
    expect(out).toEqual([{ id: "a", anchor: text, n: 1, resolved: true }]);
  });
  it("numbers by creation order", () => {
    const n = numbering([
      thread("bbb", text, { createdAt: "2026-11-05T10:00:09Z" }),
      thread("a", text, { createdAt: "2026-11-05T10:00:01Z" }),
    ]);
    expect(n.get("a")).toBe(1);
    expect(n.get("bbb")).toBe(2);
  });
});

describe("arrange", () => {
  it("puts notes first, then by position, then unplaced; orphans apart", () => {
    const t = [
      thread("n", { kind: "note" }),
      thread("low", text),
      thread("high", text),
      thread("none", text),
      thread("gone", text),
    ];
    const pos = new Map([
      ["low", { state: "exact" as const, top: 500 }],
      ["high", { state: "exact" as const, top: 10 }],
      ["none", { state: "exact" as const, top: null }],
      ["gone", { state: "orphan" as const, top: null }],
    ]);
    const r = arrange(t, pos);
    expect(r.ordered.map((x) => x.id)).toEqual(["n", "high", "low", "none"]);
    expect(r.orphans.map((x) => x.id)).toEqual(["gone"]);
  });

  it("puts the newest whole-page note first, by its latest activity (#3032)", () => {
    const note = (id: string, at: string, reply?: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      if (!first) return t;
      return {
        ...t,
        comments: [
          { ...first, createdAt: at },
          ...(reply
            ? [{ ...first, id: `c-${id}-reply`, createdAt: reply }]
            : []),
        ],
      };
    };
    const t = [
      note("older", "2026-11-05T10:00:00Z"),
      note("newest", "2026-11-05T12:00:00Z"),
      // An older note someone just replied to is the newest activity.
      note("replied", "2026-11-05T09:00:00Z", "2026-11-05T13:00:00Z"),
      thread("high", text),
    ];
    const pos = new Map([["high", { state: "exact" as const, top: 10 }]]);
    const r = arrange(t, pos);
    expect(r.ordered.map((x) => x.id)).toEqual([
      "replied",
      "newest",
      "older",
      "high",
    ]);
  });

  it("places block-fallback threads in document order, never in orphans (#3999)", () => {
    const t = [
      thread("exact-low", text),
      thread("block-mid", { ...text, blockId: "oa-b-pricing-p-1" }),
      thread("gone", { ...text, blockId: "oa-b-deleted-p-1" }),
    ];
    const pos = new Map([
      ["exact-low", { state: "exact" as const, top: 400 }],
      ["block-mid", { state: "block" as const, top: 150 }],
      ["gone", { state: "orphan" as const, top: null }],
    ]);
    const r = arrange(t, pos);
    expect(r.ordered.map((x) => x.id)).toEqual(["block-mid", "exact-low"]);
    expect(r.orphans.map((x) => x.id)).toEqual(["gone"]);
  });

  it("keeps pending whole-page notes first even under clock skew and sorts fractional ms accurately, while preserving document order for inline and pin threads (#5281)", () => {
    const note = (id: string, at: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      return first ? { ...t, comments: [{ ...first, createdAt: at }] } : t;
    };
    const pin = {
      kind: "pin",
      version: 1,
      x: 0.4,
      y: 0.2,
      contentHash: "h1",
    } as const;
    const t = [
      // Existing note with server timestamp ahead of the client clock (skew).
      note("server-ahead", "2026-12-20T01:55:35.000Z"),
      // Note without ms vs note with fractional ms in the same second.
      note("no-ms", "2026-12-20T01:55:33Z"),
      note("with-ms", "2026-12-20T01:55:33.914Z"),
      // Newly submitted optimistic note whose local clock is behind the server.
      note("tmp-new-note", "2026-12-20T01:55:30.000Z"),
      // Inline text and pin threads that must keep document order.
      thread("pin-low", pin),
      thread("text-top", text),
      thread("pin-mid", pin),
    ];
    const pos = new Map([
      ["pin-low", { state: "pin" as const, top: 600 }],
      ["text-top", { state: "exact" as const, top: 80 }],
      ["pin-mid", { state: "pin" as const, top: 240 }],
    ]);
    const r = arrange(t, pos);
    expect(r.ordered.map((x) => x.id)).toEqual([
      "tmp-new-note",
      "server-ahead",
      "with-ms",
      "no-ms",
      "text-top",
      "pin-mid",
      "pin-low",
    ]);
  });

  afterEach(() => {
    resetNoteSubmitSeqs();
  });

  it("returns 0 for equal parsed instants across Z and .000Z formats (#5281)", () => {
    const note = (id: string, at: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      return first ? { ...t, comments: [{ ...first, createdAt: at }] } : t;
    };
    // Newly confirmed .000Z note prepended ahead of older Z note at same instant:
    // must keep input order instead of letting Z overtake .000Z via localeCompare.
    const r = arrange(
      [
        note("new-ms", "2026-12-20T01:55:00.000Z"),
        note("old-z", "2026-12-20T01:55:00Z"),
      ],
      new Map(),
    );
    expect(r.ordered.map((x) => x.id)).toEqual(["new-ms", "old-z"]);
  });

  it("preserves rapid submission order across out-of-order reconciliation (#5281)", () => {
    const note = (id: string, at: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      return first ? { ...t, comments: [{ ...first, createdAt: at }] } : t;
    };
    recordNoteSubmitSeq("tmp-first");
    recordNoteSubmitSeq("tmp-second");
    // Second submission confirms before the first.
    transferNoteSubmitSeq("tmp-second", "srv-second");

    const r = arrange(
      [
        note("tmp-first", "2026-12-20T01:55:01.000Z"),
        note("srv-second", "2026-12-20T01:55:02.000Z"),
        note("older", "2026-12-20T01:55:10.000Z"),
      ],
      new Map(),
    );
    expect(r.ordered.map((x) => x.id)).toEqual([
      "srv-second",
      "tmp-first",
      "older",
    ]);

    // First completes AFTER Second and receives a LATER server timestamp:
    // final order still stays [srv-second, srv-first, older].
    transferNoteSubmitSeq("tmp-first", "srv-first");
    const rSettled = arrange(
      [
        note("srv-first", "2026-12-20T01:55:25.000Z"),
        note("srv-second", "2026-12-20T01:55:20.000Z"),
        note("older", "2026-12-20T01:55:10.000Z"),
      ],
      new Map(),
    );
    expect(rSettled.ordered.map((x) => x.id)).toEqual([
      "srv-second",
      "srv-first",
      "older",
    ]);
  });

  it("prunes settled note submission sequences while keeping active pending entries and never reusing evicted reveal tokens (#5281)", () => {
    // Active pending entry must survive pruning of >100 settled entries.
    recordNoteSubmitSeq("tmp-active");
    for (let i = 1; i <= 120; i++) {
      recordNoteSubmitSeq(`tmp-${i}`);
      transferNoteSubmitSeq(`tmp-${i}`, `srv-${i}`);
    }
    expect(noteSubmitSeq("tmp-active")).toBe(1);
    expect(noteSubmitSeq("srv-1")).toBeUndefined();
    expect(noteSubmitSeq("srv-120")).toBeDefined();

    // Evicting an artifact after 64 others and reclaiming never reuses token 1.
    const oldToken = claimNoteReveal("art-0");
    for (let i = 1; i <= 70; i++) {
      claimNoteReveal(`art-${i}`);
    }
    const newToken = claimNoteReveal("art-0");
    expect(newToken).toBeGreaterThan(oldToken);
    expect(isLatestNoteReveal("art-0", oldToken)).toBe(false);
    expect(isLatestNoteReveal("art-0", newToken)).toBe(true);
  });

  it("keeps independent settled waves in real activity order: A -> B -> reply on A -> post C stays [C, A, B] and never overtakes newer external notes (#5281)", () => {
    const note = (id: string, at: string, replyAt?: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      if (!first) return t;
      return {
        ...t,
        comments: [
          { ...first, createdAt: at },
          ...(replyAt
            ? [{ ...first, id: `c-${id}-reply`, createdAt: replyAt }]
            : []),
        ],
      };
    };

    // Wave 1: A settled independently
    recordNoteSubmitSeq("tmp-a");
    transferNoteSubmitSeq("tmp-a", "srv-a");
    // Wave 2: B settled independently
    recordNoteSubmitSeq("tmp-b");
    transferNoteSubmitSeq("tmp-b", "srv-b");
    // Wave 3: C settled independently
    recordNoteSubmitSeq("tmp-c");
    transferNoteSubmitSeq("tmp-c", "srv-c");

    const r = arrange(
      [
        note("srv-a", "2026-12-20T01:00:00.000Z", "2026-12-20T01:05:00.000Z"),
        note("srv-b", "2026-12-20T01:01:00.000Z"),
        note("external", "2026-12-20T01:03:00.000Z"),
        note("srv-c", "2026-12-20T01:10:00.000Z"),
      ],
      new Map(),
    );
    expect(r.ordered.map((x) => x.id)).toEqual([
      "srv-c",
      "srv-a",
      "external",
      "srv-b",
    ]);
  });

  it("maintains strict transitivity when an unrelated equal-timestamp thread sits between two overlapping wave notes (#5281)", () => {
    const note = (id: string, at: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      return first ? { ...t, comments: [{ ...first, createdAt: at }] } : t;
    };
    recordNoteSubmitSeq("tmp-1");
    recordNoteSubmitSeq("tmp-2");
    transferNoteSubmitSeq("tmp-2", "srv-2");
    transferNoteSubmitSeq("tmp-1", "srv-1");

    const a = note("srv-1", "2026-12-20T01:55:00.000Z");
    const u = note("unrelated", "2026-12-20T01:55:00.000Z");
    const b = note("srv-2", "2026-12-20T01:55:00.000Z");

    // Regardless of input permutation, order is consistently [srv-2, srv-1, unrelated].
    expect(arrange([a, u, b], new Map()).ordered.map((x) => x.id)).toEqual([
      "srv-2",
      "srv-1",
      "unrelated",
    ]);
    expect(arrange([u, a, b], new Map()).ordered.map((x) => x.id)).toEqual([
      "srv-2",
      "srv-1",
      "unrelated",
    ]);
    expect(arrange([b, u, a], new Map()).ordered.map((x) => x.id)).toEqual([
      "srv-2",
      "srv-1",
      "unrelated",
    ]);
  });

  it("isolates submission waves per artifact, keeps equal-timestamp independent C ahead of overlapping A/B, and stays transitive with malformed timestamps (#5281)", () => {
    const note = (id: string, at: string, replyAt?: string) => {
      const t = thread(id, { kind: "note" }, { createdAt: at });
      const first = t.comments[0];
      if (!first) return t;
      return {
        ...t,
        comments: [
          { ...first, createdAt: at },
          ...(replyAt
            ? [{ ...first, id: `c-${id}-reply`, createdAt: replyAt }]
            : []),
        ],
      };
    };

    // 1. Two-artifact wave isolation: an in-flight POST on art-B must not merge
    // independent submissions on art-A into a single wave.
    recordNoteSubmitSeq("tmp-other", "art-B");
    recordNoteSubmitSeq("tmp-a", "art-A");
    transferNoteSubmitSeq("tmp-a", "srv-a");
    recordNoteSubmitSeq("tmp-b", "art-A");
    transferNoteSubmitSeq("tmp-b", "srv-b");
    recordNoteSubmitSeq("tmp-c", "art-A");
    transferNoteSubmitSeq("tmp-c", "srv-c");

    const isolated = arrange(
      [
        note("srv-a", "2026-12-20T01:00:00.000Z", "2026-12-20T01:05:00.000Z"),
        note("srv-b", "2026-12-20T01:01:00.000Z"),
        note("external", "2026-12-20T01:03:00.000Z"),
        note("srv-c", "2026-12-20T01:10:00.000Z"),
      ],
      new Map(),
    );
    expect(isolated.ordered.map((x) => x.id)).toEqual([
      "srv-c",
      "srv-a",
      "external",
      "srv-b",
    ]);

    // 2. Equal-timestamp independent C submitted after overlapping pair A/B stays [C, B, A].
    resetNoteSubmitSeqs();
    recordNoteSubmitSeq("tmp-1", "art-eq");
    recordNoteSubmitSeq("tmp-2", "art-eq");
    transferNoteSubmitSeq("tmp-2", "srv-2");
    transferNoteSubmitSeq("tmp-1", "srv-1");
    recordNoteSubmitSeq("tmp-3", "art-eq");
    transferNoteSubmitSeq("tmp-3", "srv-3");

    const eq = arrange(
      [
        note("srv-3", "2026-12-20T02:00:00.000Z"),
        note("srv-2", "2026-12-20T02:00:00.000Z"),
        note("srv-1", "2026-12-20T02:00:00.000Z"),
      ],
      new Map(),
    );
    expect(eq.ordered.map((x) => x.id)).toEqual(["srv-3", "srv-2", "srv-1"]);

    // 3. Mixed valid and malformed timestamps remain strictly transitive across permutations.
    resetNoteSubmitSeqs();
    const valid = note("valid", "2026-12-20T01:00:00.000Z");
    const badZ = note("bad-z", "zzz-not-a-date");
    const badA = note("bad-a", "aaa-not-a-date");
    for (const perm of [
      [valid, badZ, badA],
      [badZ, valid, badA],
      [badA, badZ, valid],
      [badA, valid, badZ],
    ]) {
      expect(arrange(perm, new Map()).ordered.map((x) => x.id)).toEqual([
        "valid",
        "bad-z",
        "bad-a",
      ]);
    }
  });

  it("keeps placed threads in page order while sorting notes, unplaced, and orphans newest-activity-first (#6058)", () => {
    const withActivity = (
      id: string,
      anchor: CommentThread["anchor"],
      createdAt: string,
      replyAt?: string,
    ): CommentThread => {
      const t = thread(id, anchor, { createdAt });
      const first = t.comments[0];
      if (!first) return t;
      return {
        ...t,
        comments: [
          { ...first, createdAt },
          ...(replyAt
            ? [{ ...first, id: `c-${id}-reply`, createdAt: replyAt }]
            : []),
        ],
      };
    };
    const drawing = {
      kind: "drawing",
      version: 1,
      strokes: [],
    } as unknown as CommentThread["anchor"];

    const t = [
      // Notes (newest activity first)
      withActivity("n-old", { kind: "note" }, "2026-12-28T10:00:00Z"),
      withActivity(
        "n-replied",
        { kind: "note" },
        "2026-12-28T09:00:00Z",
        "2026-12-28T13:00:00Z",
      ),
      withActivity("n-new", { kind: "note" }, "2026-12-28T12:00:00Z"),
      // Placed (document/page order; tie on same top breaks by creation age)
      withActivity("p-bottom", text, "2026-12-28T14:00:00Z"),
      withActivity("p-tie-later", text, "2026-12-28T11:00:00Z"),
      withActivity("p-tie-earlier", text, "2026-12-28T08:00:00Z"),
      withActivity(
        "p-mid-replied",
        text,
        "2026-12-28T07:00:00Z",
        "2026-12-28T15:00:00Z",
      ),
      // Unplaced (newest activity first; pending optimistic beats clock skew)
      withActivity("u-old", text, "2026-12-28T10:00:00Z"),
      withActivity("u-new", drawing, "2026-12-28T12:00:00Z"),
      withActivity(
        "u-replied",
        text,
        "2026-12-28T09:00:00Z",
        "2026-12-28T13:30:00Z",
      ),
      withActivity("tmp-u-pending", text, "2026-12-28T08:00:00Z"),
      // Orphans (newest activity first)
      withActivity("o-old", text, "2026-12-28T10:00:00Z"),
      withActivity("o-new", text, "2026-12-28T12:00:00Z"),
      withActivity(
        "o-replied",
        text,
        "2026-12-28T08:30:00Z",
        "2026-12-28T14:30:00Z",
      ),
    ];

    const pos = new Map([
      ["p-bottom", { state: "exact" as const, top: 600 }],
      ["p-tie-later", { state: "exact" as const, top: 100 }],
      ["p-tie-earlier", { state: "exact" as const, top: 100 }],
      ["p-mid-replied", { state: "exact" as const, top: 300 }],
      ["o-old", { state: "orphan" as const, top: null }],
      ["o-new", { state: "orphan" as const, top: null }],
      ["o-replied", { state: "orphan" as const, top: null }],
    ]);

    const r = arrange(t, pos);
    expect(r.ordered.map((x) => x.id)).toEqual([
      // notes: newest activity first
      "n-replied",
      "n-new",
      "n-old",
      // placed: strict page order (top asc, tie by creation age)
      "p-tie-earlier",
      "p-tie-later",
      "p-mid-replied",
      "p-bottom",
      // unplaced: pending optimistic first, then newest activity first
      "tmp-u-pending",
      "u-replied",
      "u-new",
      "u-old",
    ]);
    expect(r.orphans.map((x) => x.id)).toEqual(["o-replied", "o-new", "o-old"]);
    // Replies inside an individual thread stay in chronological reading order (oldest to newest).
    const repliedNote = r.ordered.find((x) => x.id === "n-replied");
    expect(repliedNote?.comments.map((c) => c.id)).toEqual([
      "c-n-replied",
      "c-n-replied-reply",
    ]);
  });

  it("prioritizes pending replies ahead of settled threads under client/server clock skew across notes, unplaced, and orphans (#6058)", () => {
    const withReply = (
      id: string,
      anchor: CommentThread["anchor"],
      createdAt: string,
      reply?: { id: string; at: string },
    ): CommentThread => {
      const t = thread(id, anchor, { createdAt });
      const first = t.comments[0];
      if (!first) return t;
      return {
        ...t,
        comments: [
          { ...first, createdAt },
          ...(reply ? [{ ...first, id: reply.id, createdAt: reply.at }] : []),
        ],
      };
    };

    // Client clock (08:00) is hours behind server clock (12:00).
    recordPendingActivitySeq("tmp-note-reply-1");
    recordPendingActivitySeq("tmp-note-reply-2");
    recordPendingActivitySeq("tmp-unplaced-reply");
    recordPendingActivitySeq("tmp-orphan-reply");

    const threads = [
      withReply("n-server-newer", { kind: "note" }, "2026-12-28T12:00:00Z"),
      withReply("n-pending-1", { kind: "note" }, "2026-12-28T09:00:00Z", {
        id: "tmp-note-reply-1",
        at: "2026-12-28T08:00:05Z",
      }),
      withReply("n-pending-2", { kind: "note" }, "2026-12-28T09:00:00Z", {
        id: "tmp-note-reply-2",
        at: "2026-12-28T08:00:01Z",
      }),
      withReply("u-server-newer", text, "2026-12-28T12:00:00Z"),
      withReply("u-pending", text, "2026-12-28T09:00:00Z", {
        id: "tmp-unplaced-reply",
        at: "2026-12-28T08:00:00Z",
      }),
      withReply("o-server-newer", text, "2026-12-28T12:00:00Z"),
      withReply("o-pending", text, "2026-12-28T09:00:00Z", {
        id: "tmp-orphan-reply",
        at: "2026-12-28T08:00:00Z",
      }),
    ];
    const pos = new Map([
      ["o-server-newer", { state: "orphan" as const, top: null }],
      ["o-pending", { state: "orphan" as const, top: null }],
    ]);

    const r = arrange(threads, pos);
    expect(r.ordered.map((x) => x.id)).toEqual([
      // notes: second pending reply > first pending reply > server-newer settled note
      "n-pending-2",
      "n-pending-1",
      "n-server-newer",
      // unplaced: pending reply > server-newer settled unplaced
      "u-pending",
      "u-server-newer",
    ]);
    expect(r.orphans.map((x) => x.id)).toEqual(["o-pending", "o-server-newer"]);

    // Once dropped and settled, normal server timestamps rule.
    dropPendingActivitySeq("tmp-note-reply-1");
    dropPendingActivitySeq("tmp-note-reply-2");
    dropPendingActivitySeq("tmp-unplaced-reply");
    dropPendingActivitySeq("tmp-orphan-reply");
  });
});

describe("createGate", () => {
  it("lets max through per window", () => {
    let now = 0;
    const g = createGate(2, 1000, () => now);
    expect([g(), g(), g()]).toEqual([true, true, false]);
    now = 1001;
    expect(g()).toBe(true);
  });
});
