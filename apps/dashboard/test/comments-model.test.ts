import type { CommentThread } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  arrange,
  createGate,
  frameThreads,
  numbering,
} from "../src/viewer/comments/model";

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
  it("sends a numbered element from its version onward, without a badge or comment", () => {
    const anchor = {
      kind: "element",
      path: "#heading",
      label: "heading",
      x: 0.5,
      y: 0.5,
      version: 2,
    } as const;
    const threads = [thread("one", anchor)];
    const badge = () => ({
      initials: "SS",
      label: "Sam Secret",
    });
    expect(frameThreads(threads, null, null, badge, undefined, 1)).toEqual([]);
    expect(frameThreads(threads, null, null, badge, undefined, 3)).toEqual([
      { id: "one", anchor, n: 1, earlierVersion: true },
    ]);
    expect(frameThreads(threads, null, null, badge, undefined, 2)).toEqual([
      { id: "one", anchor, n: 1 },
    ]);
  });
  it("numbers only HTML element pins, even when a text thread was created first", () => {
    const threads = [
      thread("q", text),
      thread("n", { kind: "note" }),
      thread("pin", {
        kind: "element",
        version: 1,
        path: "#section",
        label: "section",
        x: 0.5,
        y: 0.5,
      }),
    ];
    expect(
      frameThreads(threads, null, null, undefined, undefined, 1).map((t) => [
        t.id,
        t.n,
      ]),
    ).toEqual([
      ["q", undefined],
      ["pin", 1],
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
