import {
  type Inbox,
  type InboxSearchItem,
  type InboxSearchResponse,
  type Me,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useMarkArtifactUpdatesRead, useMarkRead } from "../src/api/inbox-read";
import { inboxSearchKeys, useInboxBulkTriage } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import { inboxKey, inboxUnreadKey } from "../src/foryou/api";
import { installHarness, server } from "./harness";

installHarness();

function makeUpdate(
  overrides: Partial<InboxSearchItem> & { id: string },
): InboxSearchItem {
  return {
    level: "update",
    kind: "reply",
    artifact: { id: "a_doc", title: "Spec Doc" },
    actor: { kind: "user", id: "u_alice", name: "Alice", me: false },
    text: "Alice replied: hello",
    excerpt: "hello",
    href: "/a/a_doc?thread=t_1",
    createdAt: "2026-12-29T10:00:00.000Z",
    readAt: null,
    scope: "updates",
    folder: null,
    project: null,
    snoozed: false,
    agentState: null,
    agentHarness: null,
    ...overrides,
  };
}

function makeSearchPage(items: InboxSearchItem[], q = ""): InboxSearchResponse {
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 25,
    hasMore: false,
    scope: "updates",
    group: "date",
    sort: "newest",
    parsed: parseInboxQuery(q),
  };
}

function makeMe(hosted: boolean, unreadUpdates: number): Me {
  return {
    id: "u_me",
    email: "me@example.com",
    name: "Me",
    role: "member",
    mode: hosted ? "hosted" : "self_hosted",
    inbox: { needsYou: 1, unreadUpdates, openDecisions: 1 },
  } as unknown as Me;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe.each([
  { label: "self-hosted", hosted: false },
  { label: "hosted (HOSTED=1)", hosted: true },
])("Inbox thread grouping optimistic updates (#6094, $label)", ({ hosted }) => {
  let qc: QueryClient;

  afterEach(() => {
    qc?.clear();
  });

  function setupHarness() {
    qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        mutations: { retry: false },
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    return { qc, wrapper };
  }

  it("bulk mark-read clears older cached thread sibling without touching newer sibling, decrements badge by 1, and rolls back cleanly on error", async () => {
    const { wrapper } = setupHarness();
    const olderSibling = makeUpdate({
      id: "r1",
      excerpt: "Older reply",
      createdAt: "2026-12-29T09:00:00.000Z",
    });
    const clickedRow = makeUpdate({
      id: "r2",
      excerpt: "Clicked reply",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const newerSibling = makeUpdate({
      id: "r3",
      excerpt: "Newer concurrent reply",
      createdAt: "2026-12-29T11:00:00.000Z",
    });
    const otherThread = makeUpdate({
      id: "r_other",
      href: "/a/a_doc?thread=t_2",
      excerpt: "Other thread",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    const searchKey = [...inboxSearchKeys.lists(), "updates-all"];
    const unreadKey = [...inboxSearchKeys.lists(), "updates-unread"];
    qc.setQueryData(searchKey, makeSearchPage([clickedRow, otherThread]));
    qc.setQueryData(
      unreadKey,
      makeSearchPage([clickedRow, otherThread], "is:unread"),
    );
    // Simulate a stale bell cache holding both an older sibling (r1) and a newer sibling (r3).
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [newerSibling, olderSibling, otherThread],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    const gate = deferred();
    server.use(
      http.post(`*${R.inboxBulk}`, async () => {
        await gate.promise;
        return HttpResponse.json({ error: "boom" }, { status: 500 });
      }),
    );

    const { result } = renderHook(() => useInboxBulkTriage(), { wrapper });
    act(() => {
      result.current.mutate({ action: "read", itemIds: ["r2"] });
    });

    // Optimistic state: r2 and olderSibling r1 are cleared, newerSibling r3 stays.
    // Because r3 keeps thread t_1 unread, /me unreadUpdates and is:unread total stay at 2!
    await waitFor(() =>
      expect(
        qc
          .getQueryData<InboxSearchResponse>(searchKey)
          ?.items.find((i) => i.id === "r2")?.readAt,
      ).not.toBeNull(),
    );
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(2);
    expect(
      qc.getQueryData<InboxSearchResponse>(unreadKey)?.items.map((i) => i.id),
    ).toEqual(["r_other"]);
    expect(qc.getQueryData<InboxSearchResponse>(unreadKey)?.total).toBe(2);
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["r3", "r_other"]);

    // Server fails -> rolls back primary r2, olderSibling r1, and keeps unreadUpdates at 2.
    gate.resolve();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(2);
    expect(
      qc
        .getQueryData<InboxSearchResponse>(searchKey)
        ?.items.find((i) => i.id === "r2")?.readAt,
    ).toBeNull();
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["r3", "r1", "r_other"]);
  });

  it("successful bulk read with a surviving newer unread sibling keeps /me badge at 2 and invalidates stale searches to reconcile", async () => {
    const { wrapper } = setupHarness();
    const olderSibling = makeUpdate({
      id: "r1",
      excerpt: "Older reply",
      createdAt: "2026-12-29T09:00:00.000Z",
    });
    const clickedRow = makeUpdate({
      id: "r2",
      excerpt: "Clicked reply",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const newerSibling = makeUpdate({
      id: "r3",
      excerpt: "Newer concurrent reply",
      createdAt: "2026-12-29T11:00:00.000Z",
    });
    const otherThread = makeUpdate({
      id: "r_other",
      href: "/a/a_doc?thread=t_2",
      excerpt: "Other thread",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    const searchKey = [...inboxSearchKeys.lists(), "updates-all-ok"];
    const unreadKey = [...inboxSearchKeys.lists(), "updates-unread-ok"];
    qc.setQueryData(searchKey, makeSearchPage([clickedRow, otherThread]));
    qc.setQueryData(
      unreadKey,
      makeSearchPage([clickedRow, otherThread], "is:unread"),
    );
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [newerSibling, olderSibling, otherThread],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    server.use(
      http.post(`*${R.inboxBulk}`, () =>
        HttpResponse.json({
          ok: true,
          action: "read",
          updated: 1,
          skipped: 0,
          updatedAt: "2026-12-29T10:05:00.000Z",
        }),
      ),
    );

    const { result } = renderHook(() => useInboxBulkTriage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ action: "read", itemIds: ["r2"] });
    });

    // Bell still holds [r3, r_other] (2 unread threads), so /me and unread total MUST stay 2.
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["r3", "r_other"]);
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(2);
    expect(qc.getQueryData<InboxSearchResponse>(unreadKey)?.total).toBe(2);
    // Stale searches and /me were invalidated on settlement so active views reconcile fresh r3.
    expect(qc.getQueryState(searchKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(unreadKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.me)?.isInvalidated).toBe(true);
  });

  it("bulk done reconciles cleanly when server confirms updated=1 for a thread with cross-cache siblings", async () => {
    const { wrapper } = setupHarness();
    const olderSibling = makeUpdate({
      id: "d1",
      createdAt: "2026-12-29T09:00:00.000Z",
    });
    const latestRow = makeUpdate({
      id: "d2",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const other = makeUpdate({
      id: "d_other",
      href: "/a/a_doc?thread=t_other",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    const searchKey = [...inboxSearchKeys.lists(), "updates-done-test"];
    qc.setQueryData(searchKey, makeSearchPage([latestRow, other]));
    qc.setQueryData(inboxKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [olderSibling, other],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    server.use(
      http.post(`*${R.inboxBulk}`, () =>
        HttpResponse.json({
          ok: true,
          action: "done",
          updated: 1,
          skipped: 0,
          updatedAt: "2026-12-29T10:05:00.000Z",
        }),
      ),
    );

    const { result } = renderHook(() => useInboxBulkTriage(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ action: "done", itemIds: ["d2"] });
    });

    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(1);
    expect(
      qc.getQueryData<InboxSearchResponse>(searchKey)?.items.map((i) => i.id),
    ).toEqual(["d_other"]);
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["d_other"]);
  });

  it("viewing a thread marks decision and reply items read up through seenThrough, decrements badge by 1, and preserves newer replies", async () => {
    const { wrapper } = setupHarness();
    const decisionRow = makeUpdate({
      id: "dec_1",
      kind: "decision",
      href: "/a/a_doc?thread=t_dec",
      createdAt: "2026-12-29T09:00:00.000Z",
    });
    const newerReply = makeUpdate({
      id: "rep_new",
      kind: "reply",
      href: "/a/a_doc?thread=t_dec",
      createdAt: "2026-12-29T12:00:00.000Z",
    });
    const shareRow = makeUpdate({
      id: "sh_1",
      kind: "share",
      href: "/a/a_doc",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    const searchKey = [...inboxSearchKeys.lists(), "viewer-thread"];
    qc.setQueryData(searchKey, makeSearchPage([decisionRow, shareRow]));
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [newerReply, decisionRow, shareRow],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    const gate = deferred();
    server.use(
      http.post(`*${R.meInboxRead}`, async () => {
        await gate.promise;
        return HttpResponse.json({ read: 1 });
      }),
    );

    const { result } = renderHook(() => useMarkArtifactUpdatesRead(), {
      wrapper,
    });
    act(() => {
      result.current.mutate({
        artifactId: "a_doc",
        threadId: "t_dec",
        seenThrough: "2026-12-29T10:00:00.000Z",
      });
    });

    await waitFor(() =>
      expect(
        qc
          .getQueryData<InboxSearchResponse>(searchKey)
          ?.items.find((i) => i.id === "dec_1")?.readAt,
      ).not.toBeNull(),
    );
    // Share is untouched; newerReply (> seenThrough) survives in bell cache,
    // so thread t_dec remains unread and /me unreadUpdates stays at 2.
    expect(
      qc
        .getQueryData<InboxSearchResponse>(searchKey)
        ?.items.find((i) => i.id === "sh_1")?.readAt,
    ).toBeNull();
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["rep_new", "sh_1"]);
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(2);

    gate.resolve();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it("viewer thread receipt with seenCommentIds preserves an unseen same-millisecond reply with a higher ID", async () => {
    const { wrapper } = setupHarness();
    const olderRow = makeUpdate({
      id: "tie_r1",
      href: "/a/a_doc?thread=t_tie&comment=c1",
      createdAt: "2026-12-29T09:00:00.000Z",
    });
    const renderedRow = makeUpdate({
      id: "tie_r2",
      href: "/a/a_doc?thread=t_tie&comment=c2",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const unseenSameMs = makeUpdate({
      id: "tie_r3",
      href: "/a/a_doc?thread=t_tie&comment=c3",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const otherRow = makeUpdate({
      id: "tie_other",
      href: "/a/a_doc?thread=t_other&comment=c9",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    const searchKey = [...inboxSearchKeys.lists(), "tie-viewer"];
    qc.setQueryData(searchKey, makeSearchPage([renderedRow, otherRow]));
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [unseenSameMs, renderedRow, olderRow, otherRow],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    server.use(
      http.post(`*${R.meInboxRead}`, () => HttpResponse.json({ read: 2 })),
    );

    const { result } = renderHook(() => useMarkArtifactUpdatesRead(), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync({
        artifactId: "a_doc",
        threads: [
          {
            threadId: "t_tie",
            seenThrough: "2026-12-29T10:00:00.000Z",
            seenCommentIds: ["c2"],
          },
        ],
      });
    });

    // Older r1 and rendered r2 cleared; unseen same-ms r3 (c3) and otherRow survive, badge stays 2.
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["tie_r3", "tie_other"]);
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(2);
  });

  it("viewer thread receipt with seenCommentIds preserves ambiguous equal-ms thread-only URLs (permalinks off) and reconciles on settle", async () => {
    const { wrapper } = setupHarness();
    // With comments.permalinks OFF (default), grouped bell items carry thread-only hrefs
    // without &comment=. An unseen same-ms row (tie_r3) MUST NOT be optimistically evicted.
    const unseenSameMs = makeUpdate({
      id: "tie_r3",
      href: "/a/a_doc?thread=t_tie",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const otherRow = makeUpdate({
      id: "tie_other",
      href: "/a/a_doc?thread=t_other",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    const searchKey = [...inboxSearchKeys.lists(), "tie-viewer-no-permalinks"];
    qc.setQueryData(searchKey, makeSearchPage([unseenSameMs, otherRow]));
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [unseenSameMs, otherRow],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    server.use(
      http.post(`*${R.meInboxRead}`, () => HttpResponse.json({ read: 2 })),
    );

    const { result } = renderHook(() => useMarkArtifactUpdatesRead(), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync({
        artifactId: "a_doc",
        threads: [
          {
            threadId: "t_tie",
            seenThrough: "2026-12-29T10:00:00.000Z",
            seenCommentIds: ["c2"],
          },
        ],
      });
    });

    // Grouped bell keeps [tie_r3, tie_other] and /me badge stays 2 (not 1!),
    // while invalidating caches on settle so read equal-ms rows clear from server truth.
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["tie_r3", "tie_other"]);
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(2);
    expect(qc.getQueryState(inboxUnreadKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(searchKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.me)?.isInvalidated).toBe(true);
  });

  it("viewer thread receipt without seenCommentIds keeps inclusive equal-ms fallback", async () => {
    const { wrapper } = setupHarness();
    const equalRow = makeUpdate({
      id: "legacy_eq",
      href: "/a/a_doc?thread=t_legacy",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const otherRow = makeUpdate({
      id: "legacy_other",
      href: "/a/a_doc?thread=t_other",
      createdAt: "2026-12-29T08:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 2));
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [equalRow, otherRow],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 2 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    server.use(
      http.post(`*${R.meInboxRead}`, () => HttpResponse.json({ read: 1 })),
    );

    const { result } = renderHook(() => useMarkArtifactUpdatesRead(), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync({
        artifactId: "a_doc",
        threadId: "t_legacy",
        seenThrough: "2026-12-29T10:00:00.000Z",
      });
    });

    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["legacy_other"]);
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(1);
  });

  it("useMarkRead optimistically clears thread siblings, decrements badge by 1, and rolls back on failure", async () => {
    const { wrapper } = setupHarness();
    const row = makeUpdate({
      id: "m_latest",
      href: "/a/a_doc?thread=t_9",
      createdAt: "2026-12-29T10:00:00.000Z",
    });
    const oldSib = makeUpdate({
      id: "m_old",
      href: "/a/a_doc?thread=t_9",
      createdAt: "2026-12-29T09:00:00.000Z",
    });

    qc.setQueryData(qk.me, makeMe(hosted, 1));
    qc.setQueryData([...inboxSearchKeys.lists(), "m"], makeSearchPage([row]));
    qc.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [oldSib],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 1 },
        } satisfies Inbox,
      ],
      pageParams: [null],
    });

    const gate = deferred();
    server.use(
      http.post(`*${R.meInboxRead}`, async () => {
        await gate.promise;
        return HttpResponse.json({ error: "fail" }, { status: 500 });
      }),
    );

    const { result } = renderHook(() => useMarkRead(), { wrapper });
    act(() => {
      result.current.mutate(["m_latest"]);
    });

    await waitFor(() =>
      expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(0),
    );
    expect(
      qc.getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)?.pages[0]?.updates,
    ).toEqual([]);

    gate.resolve();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(qc.getQueryData<Me>(qk.me)?.inbox?.unreadUpdates).toBe(1);
    expect(
      qc
        .getQueryData<{ pages: Inbox[] }>(inboxUnreadKey)
        ?.pages[0]?.updates.map((i) => i.id),
    ).toEqual(["m_old"]);
  });
});
