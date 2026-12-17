import {
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
} from "@oa/shared";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useTrayAnswers, useTrayQueue } from "../src/inbox/InboxTray";
import {
  fullPageHref,
  inboxHref,
  resolveItemHref,
  rowTarget,
  type TrayTarget,
  trayIndex,
  trayQueue,
  trayTarget,
} from "../src/inbox/trayNavigation";

function ask(id: string, href: string): InboxSearchItem {
  return {
    id: `ask:${id}`,
    kind: "ask",
    level: "needs_you",
    scope: "needs_you",
    artifact: { id: "board", title: "Board memo" },
    actor: null,
    text: "Ready?",
    href,
    createdAt: "2026-12-10T12:00:00Z",
    readAt: null,
    folder: null,
    project: null,
    snoozed: false,
    agentState: null,
    agentHarness: null,
    decision: {
      status: "open",
      threadId: "old",
      commentId: id,
      question: "Ready?",
      answer: null,
      decidedByMe: false,
      changed: false,
    },
  };
}

describe("#4788 Inbox review links", () => {
  const one = ask("one", "/a/board?thread=first&comment=one");
  const two = ask("two", "/a/board?thread=second");
  it("uses the resolved href, preserves unrelated filters and drops stale focus when stepping", () => {
    const [a, b, c] = trayQueue([one, two, ask("three", "/a/memo")]);
    const search =
      "?q=type%3Aask+board&scope=all&sort=priority&group=page&page=2&tab=work";
    const open = inboxHref(search, a);
    expect(open).toEqual(`/inbox${search}&open=board&thread=first&comment=one`);
    expect(fullPageHref(a)).toBe(one.href);
    const step = inboxHref(new URL(open, location.origin).search, b);
    expect(step).toBe(`/inbox${search}&open=board&thread=second`);
    expect(fullPageHref(b)).toBe(two.href);
    expect(inboxHref(new URL(step, location.origin).search, c)).toBe(
      `/inbox${search}&open=memo`,
    );
    expect(inboxHref(new URL(open, location.origin).search)).toBe(
      `/inbox${search}`,
    );
  });
  it("keeps the identity of duplicate rows, excludes unrelated destinations and never redirects externally", () => {
    expect(
      trayQueue([one, ask("skip", "/settings"), two]).map((a) => a.row),
    ).toEqual(["ask:one", "ask:two"]);
    const unsafe = ask("three", "//other.example/a/new?thread=bad");
    expect(resolveItemHref(unsafe)).toBe("/a/board");
    expect(rowTarget({ ...unsafe, artifact: null })).toBeNull();
    expect(rowTarget(ask("x", "/a/board/full"))).toBeNull();
  });
  it("restores old thread links when the server starts or stops emitting comment IDs", () => {
    const queue = trayQueue([one, two]);
    const link = { id: "board", thread: "first" };
    expect(trayIndex(queue, link)).toBe(0);
    expect(
      trayIndex(queue, { ...link, thread: "second", comment: "two" }),
    ).toBe(1);
    expect(trayIndex(queue, { ...link, comment: "missing" })).toBe(-1);
    const replies = trayQueue([
      one,
      ask("reply", "/a/board?thread=first&comment=reply"),
    ]);
    expect(trayIndex(replies, link)).toBe(-1);
    expect(trayIndex(replies, { ...link, comment: "reply" })).toBe(1);
    expect(trayIndex(replies, link, "ask:reply")).toBe(1);
  });
  it.each([
    "",
    "?open=",
    "?open=..",
    "?open=%2F%2Fhost",
    "?open=board%2Fv%2F4",
    "?thread=aaa",
  ])("ignores malformed links %s", (search) => {
    expect(trayTarget(search)).toBeNull();
  });
  it("retains a pinned revision only for that item", () => {
    const versioned = ask("four", "/a/board/v/4?thread=focus&comment=four");
    const pin = rowTarget(versioned);
    expect(pin?.v).toBe(4);
    if (!pin) throw Error("No versioned target");
    const search = new URL(inboxHref("?tab=updates", pin), location.origin)
      .search;
    expect(trayTarget(search)).toEqual(pin);
    expect(fullPageHref(pin)).toBe(versioned.href);
    expect(inboxHref(search, rowTarget(two) ?? undefined)).not.toContain(
      "openVersion",
    );
    expect(rowTarget(ask("skipped", "/a/memo/v/0"))).toBeNull();
  });
  it("escapes focus parameters exactly once", () => {
    const target = trayTarget("?open=Ab_8-3&thread=t%26x&comment=c%3F%23%2B");
    expect(target).toEqual({ id: "Ab_8-3", thread: "t&x", comment: "c?#+" });
    if (!target) throw Error("No target");
    expect(fullPageHref(target)).toBe(
      "/a/Ab_8-3?thread=t%26x&comment=c%3F%23%2B",
    );
  });
  it("overlays only pending asks, restores on Undo and respects newer sends or read receipts", () => {
    const items = [one, two];
    const page: InboxSearchResponse = {
      items,
      total: 2,
      page: 1,
      pageSize: 25,
      hasMore: false,
      parsed: parseInboxQuery(""),
      group: "page",
      scope: "needs_you",
      sort: "newest",
      groups: [
        {
          key: "board",
          artifact: one.artifact,
          folder: null,
          latestAt: one.createdAt,
          count: 2,
          totalInGroup: 2,
          items,
        },
      ],
    };
    const { result, rerender } = renderHook(
      (p: InboxSearchResponse) => useTrayAnswers(p),
      { initialProps: page },
    );
    const start = (id: string) => {
      let finish!: ReturnType<typeof result.current.stage>;
      act(() => {
        finish = result.current.stage(id);
      });
      return finish;
    };
    const undo = start("one");
    expect(result.current.data).toMatchObject({
      total: 1,
      items: [two],
      groups: [{ items: [two], count: 1 }],
    });
    expect(page.items).toHaveLength(2);
    act(() => undo("undo"));
    expect(result.current.data).toBe(page);
    const previous = start("one");
    const latest = start("one");
    act(() => previous("sent"));
    expect(result.current.data?.items).toEqual([two]);
    const updated = { ...two, readAt: "2026-12-10T12:05:00Z" };
    rerender({ ...page, items: [updated], total: 1 });
    act(() => latest("sent"));
    expect(result.current.data?.items).toEqual([updated]);
  });
});

describe("#4993 live Inbox review queue", () => {
  const one = ask("one", "/a/board?thread=first&comment=one");
  const two = ask("two", "/a/board?thread=second&comment=two");
  const three = ask("three", "/a/memo");
  const first = { id: "board", thread: "first", comment: "one" };

  function open(
    rows: InboxSearchItem[],
    row: string,
    target: TrayTarget = first,
  ) {
    return renderHook((p) => useTrayQueue(p.target, p.row, p.rows, p.ready), {
      initialProps: { rows, row, target, ready: true },
    });
  }

  it("recovers from a ready but empty search and ignores placeholder rows", () => {
    const { result, rerender } = open([], two.id);
    expect(result.current.count).toBe("1 of 1");
    expect(result.current.next).toBeUndefined();
    const view = { row: two.id, target: first };
    rerender({ ...view, rows: [three], ready: false });
    expect(result.current.next).toBeUndefined();
    rerender({ ...view, rows: [one, two, three], ready: true });
    expect(result.current).toMatchObject({
      count: "2 of 3",
      previous: { row: one.id },
      item: { row: two.id },
      next: { row: three.id },
    });
  });

  it("keeps the answered item, appends arrivals once and preserves the next open row", () => {
    const { result, rerender } = open([one, two], one.id);
    const view = { target: first, row: one.id, ready: true };
    rerender({ ...view, rows: [two] });
    expect(result.current.count).toBe("1 of 2");
    expect(result.current.item?.row).toBe(one.id);
    const rows = [three, two, three];
    rerender({ ...view, rows });
    expect(result.current.count).toBe("1 of 3");
    expect(result.current.next?.row).toBe(two.id);
    rerender({ ...view, rows, row: two.id });
    expect(result.current).toMatchObject({
      count: "2 of 3",
      previous: { row: one.id },
      next: { row: three.id },
    });
    rerender({ ...view, rows: [three, one, two], row: two.id });
    expect(result.current.count).toBe("2 of 3");
    expect(result.current.previous?.row).toBe(one.id);
  });

  it("skips vanished neighbors and gets past the old end after a refill", () => {
    const { result, rerender } = open([one, two, three], two.id);
    const view = { target: first, row: two.id, ready: true };
    rerender({ ...view, rows: [one] });
    expect(result.current.count).toBe("2 of 2");
    expect(result.current.previous?.row).toBe(one.id);
    expect(result.current.next).toBeUndefined();
    const refill = ask("new", "/a/new/v/2?thread=t&comment=c");
    rerender({ ...view, rows: [refill, one] });
    expect(result.current.count).toBe("2 of 3");
    expect(result.current.next).toMatchObject({
      row: refill.id,
      id: "new",
      v: 2,
      thread: "t",
      comment: "c",
    });
  });

  it.each(["", "ask:missing"])(
    "steps from a missing row (%s) into the first live result",
    (row) => {
      const { result } = open([ask("skip", "/settings"), two, three], row);
      expect(result.current.count).toBe("1 of 3");
      expect(result.current.previous).toBeUndefined();
      expect(result.current.next?.row).toBe(two.id);
    },
  );

  it("keeps a matched thread-only link pinned as replies arrive or the user follows a timestamp", () => {
    const link = { id: "board", thread: "first" };
    const { result, rerender } = open([one, two], "", link);
    const reply = ask("reply", "/a/board?thread=first&comment=reply");
    rerender({
      rows: [reply, two],
      target: { ...link, comment: "reply" },
      ready: true,
      row: "",
    });
    expect(result.current).toMatchObject({
      count: "1 of 3",
      item: { row: one.id },
      next: { row: two.id },
    });
  });
});
