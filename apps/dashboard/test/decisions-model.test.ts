import type { Comment, CommentAuthor, CommentThread } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { needsMe } from "../src/viewer/comments/askState";
import { decisionsOf, weighIns } from "../src/viewer/comments/decisionsModel";

const person = (id: string, name: string, me = false): CommentAuthor => ({
  kind: "user",
  id,
  name,
  me,
});

const me = person("me", "Ada", true);
const maya = person("maya", "Maya Chen");
const sam = person("sam", "Sam Rivera");
const priya = person("priya", "Priya Nair");

const makeThread = (
  id: string,
  ask: Partial<NonNullable<Comment["ask"]>>,
  over: Partial<CommentThread> = {},
): CommentThread => ({
  id: `t-${id}`,
  anchor: { kind: "note" },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: "2026-11-05T10:00:00Z",
  comments: [
    {
      id: `c-${id}`,
      body: ask.question ?? "Question?",
      author: maya,
      createdAt: "2026-11-05T10:00:00Z",
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
      ask: {
        question: "Question?",
        options: [
          { id: "a", label: "Option A" },
          { id: "b", label: "Option B" },
        ],
        to: [me, maya],
        closed: false,
        picks: [],
        ...ask,
      },
    } as Comment,
  ],
  ...over,
});

describe("a stored sign-off waits on no one (#4510)", () => {
  const open = makeThread("so", {
    shape: "signoff",
    signoffState: "waiting",
    canSignOff: true,
    to: [me, maya],
  });
  it("is not Needs you and is not a Decisions row, so the tab count matches its rows", () => {
    const ask = open.comments[0]?.ask as NonNullable<Comment["ask"]>;
    expect(needsMe(ask)).toBe(false);
    const rows = decisionsOf([open, makeThread("plain", { to: [me, maya] })]);
    expect(rows.map((d) => d.id)).toEqual(["c-plain"]);
  });
});

describe("decisionsModel (#3799, #3802)", () => {
  it("sorts waiting-on-me first, then other open asks, then decided rows newest first", () => {
    const decidedOld = makeThread("decided-old", {
      decider: maya,
      closed: true,
      answer: {
        optionId: "a",
        by: maya,
        at: "2026-11-05T08:00:00Z",
        typed: true,
        yes: false,
      },
    });
    const decidedNew = makeThread("decided-new", {
      decider: maya,
      closed: true,
      answer: {
        optionId: "b",
        by: maya,
        at: "2026-11-05T13:00:00Z",
        typed: true,
        yes: false,
      },
    });
    const openOther = makeThread("open-other", {
      decider: maya,
      role: undefined,
      to: [maya, sam],
    });
    const splitSignoff = makeThread("split", {
      shape: "signoff",
      signoffState: "split",
      to: [maya, sam, priya],
      picks: [
        {
          by: maya,
          optionId: "ready",
          at: "2026-11-05T11:00:00Z",
          typed: true,
        },
        {
          by: priya,
          optionId: "not_yet",
          at: "2026-11-05T11:30:00Z",
          typed: true,
        },
      ],
    });
    const waitingMe = makeThread("waiting-me", {
      decider: me,
      role: "decide",
      handoffs: [{ from: maya, to: me, at: "2026-11-05T09:00:00Z" }],
    });

    const out = decisionsOf([
      decidedOld,
      openOther,
      decidedNew,
      splitSignoff,
      waitingMe,
    ]);
    // #4510: the stored sign-off is not listed.
    expect(out.map((d) => [d.id, d.kind])).toEqual([
      ["c-waiting-me", "waiting"],
      ["c-open-other", "waiting"],
      ["c-decided-new", "decision"],
      ["c-decided-old", "decision"],
    ]);
  });

  it("sorts decider-owned waiting-on-you asks ahead of weigh-in asks even when weigh-in is newer", () => {
    const weighInNewer = makeThread("weigh-newer", {
      decider: sam,
      role: "weigh",
      to: [me, sam],
      picks: [],
    });
    weighInNewer.comments[0].createdAt = "2026-11-05T15:00:00Z";
    const deciderOlder = makeThread("decide-older", {
      decider: me,
      role: "decide",
      to: [me, sam],
      picks: [],
    });
    deciderOlder.comments[0].createdAt = "2026-11-05T09:00:00Z";
    const openOther = makeThread("open-other", {
      decider: maya,
      role: undefined,
      to: [maya, sam],
    });
    openOther.comments[0].createdAt = "2026-11-05T16:00:00Z";

    const out = decisionsOf([openOther, weighInNewer, deciderOlder]);
    expect(out.map((d) => d.id)).toEqual([
      "c-decide-older",
      "c-weigh-newer",
      "c-open-other",
    ]);
  });

  it("excludes withdrawn, stored sign-offs (#4510), replaced-unanswered, and resolved-unanswered asks while keeping resolved decisions", () => {
    const withdrawn = makeThread("withdrawn", {
      withdrawn: { at: "2026-11-05T11:00:00Z" },
    });
    const withdrawnSplit = makeThread("withdrawn-split", {
      shape: "signoff",
      signoffState: "split",
      withdrawn: { at: "2026-11-05T11:30:00Z" },
      to: [maya, priya],
      picks: [
        {
          by: maya,
          optionId: "ready",
          at: "2026-11-05T11:00:00Z",
          typed: true,
        },
        {
          by: priya,
          optionId: "not_yet",
          at: "2026-11-05T11:10:00Z",
          typed: true,
        },
      ],
    });
    const replacedOpen = makeThread("replaced-open", { replacedBy: "c-next" });
    const resolvedOpen = makeThread(
      "resolved-open",
      {},
      { status: "resolved" },
    );
    const resolvedDecided = makeThread(
      "resolved-decided",
      {
        decider: maya,
        closed: true,
        answer: {
          optionId: "a",
          by: maya,
          at: "2026-11-05T12:00:00Z",
          typed: true,
          yes: false,
        },
      },
      { status: "resolved" },
    );

    const out = decisionsOf([
      withdrawn,
      withdrawnSplit,
      replacedOpen,
      resolvedOpen,
      resolvedDecided,
    ]);
    expect(out.map((d) => d.id)).toEqual(["c-resolved-decided"]);
  });

  it("counts weigh-ins excluding the decider and tracks differing picks", () => {
    const t = makeThread("w", {
      decider: maya,
      closed: true,
      answer: {
        optionId: "b",
        by: maya,
        at: "2026-11-05T12:00:00Z",
        typed: true,
        yes: false,
      },
      picks: [
        { by: sam, optionId: "b", at: "2026-11-05T11:00:00Z", typed: true },
        { by: priya, optionId: "a", at: "2026-11-05T11:10:00Z", typed: true },
        { by: maya, optionId: "b", at: "2026-11-05T12:00:00Z", typed: true },
      ],
    });
    const [d] = decisionsOf([t]);
    expect(d?.kind).toBe("decision");
    if (d?.kind === "decision") {
      expect(weighIns(d)).toEqual({ n: 2, differed: 1 });
    }
  });
});
