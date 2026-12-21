// #2512: the bell (Me.inbox) and "For you" (R.meInbox), on the mocks.
import { R } from "@oa/shared";
import { createHandlers, fixtures, MOCK_HELD_ID } from "@oa/shared/mocks";
import { focusManager } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { inboxKey, inboxUnreadKey } from "../src/foryou/api";
import type { List as Inbox, Item as InboxItem } from "../src/foryou/contract";
import {
  calls,
  events,
  findVisibleToast,
  installHarness,
  lastClient,
  mount,
  server,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const LANDING_ID = "Cd5fGhJkLm6nPqRs";

const bell = () =>
  screen.findByRole("button", { name: /^For you/ }, { timeout: FIRST_LOAD_MS });

const forYou = (variant: "mixed" | "calm" | "empty" | "back" | "handover") =>
  server.use(...createHandlers({ events, forYou: variant, bus: true }));

const openPanel = async () => {
  fireEvent.click(await bell());
  const panel = await screen.findByRole("dialog", { name: "For you" });
  await within(panel).findByRole("region", { name: "Needs you" });
  return panel;
};

describe("the bell", () => {
  it("is absent when Me has no inbox, and asks for nothing", async () => {
    const gets = calls("GET");
    mount("/");
    await screen.findByRole(
      "button",
      { name: "Account menu" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(screen.queryByRole("button", { name: /^For you/ })).toBeNull();
    expect(gets.some((c) => c.path.startsWith(R.meInbox))).toBe(false);
  });

  it("counts needs and unread updates, from Me.inbox, before the list loads", async () => {
    const gets = calls("GET");
    forYou("mixed");
    mount("/");
    const b = await bell();
    expect(b).toHaveAccessibleName("For you, 3 inbox items");
    expect(b.querySelector("[data-bell-count]")).toHaveTextContent("3");
    expect(b.querySelector("[data-bell-dot]")).toBeNull();
    expect(gets.some((c) => c.path === R.meInbox)).toBe(false);
  });

  it("shows a number, when only updates are new", async () => {
    forYou("calm");
    mount("/");
    const b = await bell();
    expect(b).toHaveAccessibleName("For you, 1 inbox item");
    expect(b.querySelector("[data-bell-count]")).toHaveTextContent("1");
    expect(b.querySelector("[data-bell-dot]")).toBeNull();
  });

  it("has no number and no dot with nothing at all", async () => {
    forYou("empty");
    mount("/");
    const b = await bell();
    expect(b).toHaveAccessibleName("For you");
    expect(b.querySelector("[data-bell-count], [data-bell-dot]")).toBeNull();
  });

  it("is in the viewer's title bar too", async () => {
    forYou("mixed");
    mount("/a/Cd5fGhJkLm6nPqRs");
    expect(await bell()).toHaveAccessibleName("For you, 3 inbox items");
  });
});

describe("For you", () => {
  it("keeps the server's order and splits Needs you from Updates", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    const needs = within(panel).getByRole("region", { name: "Needs you" });
    const rows = within(needs).getAllByRole("listitem");
    expect(rows.map((r) => r.getAttribute("data-for-you-item"))).toEqual([
      "ask:fyAskComment1",
      `request:${MOCK_HELD_ID}`,
    ]);
    expect(rows[0]).toHaveTextContent("waiting 4 min");
    expect(rows[1]).toHaveTextContent("Sam Rivera wants to ask your agent");
    const ups = within(panel).getByRole("region", { name: "Updates" });
    expect(
      within(ups).getByRole("button", { name: "Mark all read" }),
    ).toBeInTheDocument();
    expect(
      within(ups).getByRole("link", { name: "OA Design replied, unread" }),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("link", { name: "Settings" }),
    ).toHaveAttribute("href", "/settings/notifications");
  });

  it("shows an agent with its tile, as comments do, and a person with initials", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    const reply = panel.querySelector('[data-for-you-item="itm:reply1"]');
    expect(
      reply?.querySelector('[data-avatar="agent"][data-linked="true"]'),
    ).toHaveAttribute("data-animal", "fox");
    const requestRow = panel.querySelector('[data-for-you-item^="request:"]');
    expect(requestRow?.querySelector('[data-avatar="agent"]')).toBeNull();
    expect(requestRow).toHaveTextContent(/^SR/);
    // Already-read updates do not appear in the bell popover's unread Updates list.
    expect(
      panel.querySelector('[data-for-you-item="itm:decided1"]'),
    ).toBeNull();
  });

  it("an opened ask shows the agent's tile before its name, only here", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Ship the landing with the waitlist?",
      }),
    );
    const from = await waitFor(() => {
      const el = panel.querySelector("[data-for-you-ask] [data-ask-from]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const tile = from
      .closest("[data-ask-head]")
      ?.querySelector("[data-avatar]");
    expect(tile).toHaveAttribute("data-avatar", "agent");
    expect(tile).toHaveAttribute("data-animal", "owl");
    expect(from).toHaveTextContent(/^OA Manager asks you · /);
  });

  it("skips items it can't read, so a new kind never blanks the list", async () => {
    const ok: InboxItem = {
      id: "itm:ok",
      level: "update",
      kind: "reply",
      artifact: { id: LANDING_ID, title: "Landing page" },
      actor: null,
      text: "Sam replied",
      href: `/a/${LANDING_ID}`,
      createdAt: new Date().toISOString(),
      readAt: null,
    };
    forYou("mixed");
    server.use(
      http.get(`*${R.meInbox}`, () =>
        HttpResponse.json({
          // A kind from the future and approval rows (machine, v6's proposal): none show.
          needsYou: [
            { ...ok, id: "itm:future", level: "needs_you", kind: "teleport" },
            {
              ...ok,
              id: "itm:machine",
              level: "needs_you",
              kind: "machine",
              artifact: null,
            },
            // Contract v6's approval row: v1 shows none.
            {
              ...ok,
              id: "itm:proposal",
              level: "needs_you",
              kind: "proposal",
              urgency: "approval",
              artifact: null,
              proposal: { id: "p", kind: "role", agentName: "OA Design" },
            },
          ],
          later: [],
          updates: [ok, { ...ok, id: "itm:bad", href: "//evil.example" }],
          cursor: null,
          counts: { needsYou: 2, unreadUpdates: 1 },
        }),
      ),
    );
    mount("/");
    const panel = await openPanel();
    expect(
      [...panel.querySelectorAll("[data-for-you-item]")].map((r) =>
        r.getAttribute("data-for-you-item"),
      ),
    ).toEqual(["itm:ok"]);
    expect(
      within(panel).getByText("Nothing is waiting on you."),
    ).toBeInTheDocument();
  });

  it("never re-sorts what the server sent", async () => {
    const it = (id: string, waitMin: number): InboxItem => ({
      id: `ask:${id}`,
      level: "needs_you",
      kind: "ask",
      urgency: "waiting",
      waitingSince: new Date(Date.now() - waitMin * 60_000).toISOString(),
      artifact: { id: "Cd5fGhJkLm6nPqRs", title: "Landing page" },
      actor: null,
      text: id,
      href: "/a/Cd5fGhJkLm6nPqRs",
      createdAt: new Date().toISOString(),
      readAt: null,
    });
    const body: Inbox = {
      needsYou: [it("short", 1), it("long", 90)],
      later: [],
      updates: [],
      cursor: null,
      counts: { needsYou: 2, unreadUpdates: 0 },
    };
    forYou("mixed");
    server.use(http.get(`*${R.meInbox}`, () => HttpResponse.json(body)));
    mount("/");
    const panel = await openPanel();
    const ids = within(panel)
      .getAllByRole("listitem")
      .map((r) => r.getAttribute("data-for-you-item"));
    expect(ids).toEqual(["ask:short", "ask:long"]);
  });

  it("an update's menu offers Mark as read, Stop following, Mute; Mark as read clears the row and Mark all read", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    const row = panel.querySelector(
      '[data-for-you-item="itm:reply1"]',
    ) as HTMLElement;
    expect(row.querySelector("[data-unread-dot]")).not.toBeNull();
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "More actions" }),
      { button: 0, pointerType: "mouse" },
    );
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((m) => m.textContent),
    ).toEqual(["Mark as read", "Stop following this page", "Mute OA Design"]);
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Mark as read" }),
    );
    await waitFor(() =>
      expect(
        panel.querySelector('[data-for-you-item="itm:reply1"]'),
      ).toBeNull(),
    );
    expect(
      within(panel).queryByRole("button", { name: "Mark all read" }),
    ).toBeNull();
    expect(within(panel).getByText("No updates yet.")).toBeInTheDocument();
  });

  it("a mute keeps the row and says so quietly", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    const row = panel.querySelector(
      '[data-for-you-item="itm:reply1"]',
    ) as HTMLElement;
    const posts = calls("POST");
    const more = within(row).getByRole("button", { name: "More actions" });
    fireEvent.pointerDown(more, { button: 0, pointerType: "mouse" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Mute OA Design" }),
    );
    await findVisibleToast(
      "Muted OA Design. Its asks to you still show in For you.",
    );
    await waitFor(() =>
      expect(posts.find((c) => c.path === R.meInboxMutes)?.body).toEqual({
        kind: "agent",
        id: "agent:design",
      }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole("dialog", { name: "For you" })
          .querySelector('[data-for-you-item="itm:reply1"]'),
      ).not.toBeNull(),
    );
  });

  it("removes the recovery row and its list after a watch loses access", async () => {
    const id = "watch_Sw2dL8t7Bc3Yv4Nr";
    const key = `oa:watch-check:${fixtures.me.user.id}:start:${id}`;
    sessionStorage.setItem(key, id);
    try {
      server.use(
        ...createHandlers({
          events,
          forYou: "empty",
          bus: true,
          flags: {
            "agents.hosted_ai": true,
            "ai.guarded_authoring": true,
            "ai.workspace_reads": true,
            "ai.assistant_watches": true,
            "ai.tool_search": true,
            "asks.system": true,
          },
        }),
        http.get("*" + R.systemAsk(id), () =>
          HttpResponse.json(
            { error: { code: "not_found", message: "Not found" } },
            { status: 404 },
          ),
        ),
      );
      mount("/");
      const panel = await openPanel();
      const region = within(panel).getByRole("region", { name: "Needs you" });
      expect(within(region).getAllByRole("list")).toHaveLength(1);
      expect(within(region).getAllByRole("listitem")).toHaveLength(1);
      fireEvent.click(within(region).getByText("Check status"));
      await within(panel).findByText("You're all caught up.");
      expect(within(panel).queryByRole("listitem")).toBeNull();
      expect(sessionStorage.getItem(key)).toBeNull();
    } finally {
      sessionStorage.removeItem(key);
    }
  });

  it("first time with nothing at all: You're all caught up.", async () => {
    forYou("empty");
    mount("/");
    fireEvent.click(await bell());
    const panel = await screen.findByRole("dialog", { name: "For you" });
    expect(
      await within(panel).findByText("You're all caught up."),
    ).toBeInTheDocument();
    expect(panel).toHaveTextContent(
      "When an agent asks you something or someone replies to you, it shows here.",
    );
  });

  it("nothing needs you: the away summary, and Show them marks it read so it goes", async () => {
    forYou("calm");
    mount("/");
    const panel = await openPanel();
    expect(
      within(panel).getByText("Nothing is waiting on you."),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText(/^6 updates on 3 pages since 22:00/),
    ).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Show them" }));
    await waitFor(() =>
      expect(within(panel).queryByText("While you were away")).toBeNull(),
    );
  });

  it("Updates empty while something needs you: No updates yet., Needs you stays", async () => {
    forYou("back");
    mount("/");
    const panel = await openPanel();
    const updates = within(panel).getByRole("region", { name: "Updates" });
    expect(within(updates).getByText("No updates yet.")).toBeInTheDocument();
    expect(within(panel).queryByText("Nothing is waiting on you.")).toBeNull();
  });

  it("nothing at all: one caught-up state, no group messages", async () => {
    forYou("mixed");
    server.use(
      http.get(`*${R.meInbox}`, () =>
        HttpResponse.json({
          needsYou: [],
          later: [],
          updates: [],
          cursor: null,
          counts: { needsYou: 0, unreadUpdates: 0 },
        }),
      ),
    );
    mount("/");
    fireEvent.click(await bell());
    const panel = await screen.findByRole("dialog", { name: "For you" });
    // Nothing at all is the single "all caught up" state, not two group messages.
    expect(
      await within(panel).findByText("You're all caught up."),
    ).toBeInTheDocument();
    expect(within(panel).queryByText("No updates yet.")).toBeNull();
  });

  it("Updates has rows: no empty message", async () => {
    forYou("calm");
    mount("/");
    const panel = await openPanel();
    const updates = within(panel).getByRole("region", { name: "Updates" });
    expect(within(updates).queryByText("No updates yet.")).toBeNull();
  });

  it("a returned item can be put off again (#4664)", async () => {
    forYou("back");
    mount("/");
    const panel = await openPanel();
    const row = panel.querySelector(
      '[data-for-you-item^="request:"]',
    ) as HTMLElement;
    expect(row).toHaveTextContent("Back from later");
    fireEvent.pointerDown(within(row).getByRole("button", { name: "Later" }), {
      button: 0,
      pointerType: "mouse",
    });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Tomorrow morning" }),
    );
    await waitFor(() =>
      expect(within(panel).queryByText("Back from later")).toBeNull(),
    );
    expect(
      within(panel)
        .getByRole("region", { name: "Needs you" })
        .querySelector('[data-for-you-item^="request:"]'),
    ).toBeNull();
  });
});

describe("staying fresh", () => {
  it("refreshes the counts every minute while visible and on focus, never while hidden", async () => {
    vi.useFakeTimers();
    try {
      const gets = calls("GET");
      forYou("mixed");
      mount("/");
      const b = await bell();
      expect(b).toHaveAccessibleName("For you, 3 inbox items");
      const meGets = () => gets.filter((c) => c.path === R.me).length;
      // The server's counts change: the next refresh shows them.
      let needsYou = 5;
      server.use(
        http.get("*/api/v1/me", () =>
          HttpResponse.json({
            ...fixtures.me,
            inbox: { needsYou, unreadUpdates: 0 },
          }),
        ),
      );
      const n0 = meGets();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      await waitFor(() =>
        expect(b).toHaveAccessibleName("For you, 5 inbox items"),
      );
      expect(meGets()).toBeGreaterThan(n0);

      // Hidden: no polling at all.
      act(() => focusManager.setFocused(false));
      needsYou = 7;
      const n1 = meGets();
      await act(() => vi.advanceTimersByTimeAsync(180_000));
      expect(meGets()).toBe(n1);
      expect(b).toHaveAccessibleName("For you, 5 inbox items");

      // Back in focus: it asks at once.
      act(() => focusManager.setFocused(true));
      await waitFor(() =>
        expect(b).toHaveAccessibleName("For you, 7 inbox items"),
      );
      expect(meGets()).toBe(n1 + 1);
    } finally {
      focusManager.setFocused(undefined);
      vi.useRealTimers();
    }
  });
});

describe("Show more", () => {
  const upd = (id: string): InboxItem => ({
    id,
    level: "update",
    kind: "reply",
    artifact: { id: "De6gHjKmNp7qRsTu", title: "Meeting notes" },
    actor: { kind: "user", name: "Sam Rivera", me: false },
    text: `Reply ${id}`,
    href: "/a/De6gHjKmNp7qRsTu",
    createdAt: new Date().toISOString(),
    readAt: null,
  });
  const page = (updates: InboxItem[], cursor: string | null): Inbox => ({
    needsYou: [],
    later: [],
    updates,
    cursor,
    counts: { needsYou: 0, unreadUpdates: 2 },
  });

  it("loads the next page of Updates while there is a cursor", async () => {
    const gets = calls("GET");
    forYou("empty");
    server.use(
      http.get(`*${R.meInbox}`, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("cursor") === "p2"
            ? page([upd("itm:u2")], null)
            : page([upd("itm:u1")], "p2"),
        ),
      ),
    );
    mount("/");
    const panel = await openPanel();
    const ups = within(panel).getByRole("region", { name: "Updates" });
    expect(
      within(ups)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Reply itm:u1, unread"]);
    fireEvent.click(within(ups).getByRole("button", { name: "Show more" }));
    await within(ups).findByRole("link", { name: "Reply itm:u2, unread" });
    expect(
      gets.some(
        (c) =>
          c.path === R.meInbox &&
          c.search.get("unread") === "1" &&
          c.search.get("cursor") === "p2",
      ),
    ).toBe(true);
    // The last page has no cursor: no more to show.
    expect(within(ups).queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("has no Show more without a cursor", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    expect(
      within(panel).queryByRole("button", { name: "Show more" }),
    ).toBeNull();
  });
});

const LANDING = "Cd5fGhJkLm6nPqRs";

/** The seeded ask with this question on the Landing page: its thread and comment ids. */
async function seeded(question: string) {
  const res = await fetch(
    new URL(`${R.comments(LANDING)}?status=all`, "http://localhost").href,
    { headers: { cookie: "oa_session=test" } },
  );
  const { threads } = (await res.json()) as {
    threads: {
      id: string;
      comments: { id: string; ask?: { question: string } }[];
    }[];
  };
  for (const t of threads)
    for (const c of t.comments)
      if (c.ask?.question === question) return { thread: t.id, comment: c.id };
  throw new Error(`no seeded ask: ${question}`);
}

/**
 * The inbox holds just this ask until a pick reaches the server (the server
 * drops an answered ask). Opens the panel and the card.
 */
async function openAsk(
  question: string,
  level: InboxItem["level"] = "needs_you",
) {
  server.use(
    ...createHandlers({
      events,
      forYou: "mixed",
      commentAsks: true,
      commentDeciders: true,
      commentPasskey: "ok",
    }),
  );
  const ids = await seeded(question);
  let answered = false;
  const other: InboxItem = {
    id: "itm:unread1",
    level: "update",
    kind: "reply",
    artifact: { id: LANDING, title: "Landing page" },
    actor: null,
    text: "Sam replied",
    href: `/a/${LANDING}`,
    createdAt: new Date().toISOString(),
    readAt: null,
  };
  const item: InboxItem = {
    id: `ask:${ids.comment}`,
    level,
    kind: "ask",
    urgency: "plain",
    artifact: { id: LANDING, title: "Landing page" },
    actor: null,
    text: question,
    href: `/a/${LANDING}?thread=${ids.thread}`,
    createdAt: new Date().toISOString(),
    readAt: null,
  };
  server.use(
    http.post("*/api/v1/artifacts/:id/comments/:t/comments/:c/answer", () => {
      answered = true;
      return undefined;
    }),
    http.get(`*${R.meInbox}`, () =>
      HttpResponse.json({
        needsYou: level === "needs_you" && !answered ? [item] : [],
        later: [],
        // One read update keeps the list from being empty after the answer.
        updates: level === "update" ? [item] : [other],
        cursor: null,
        counts: {
          needsYou: level === "needs_you" && !answered ? 1 : 0,
          unreadUpdates: level === "update" ? 1 : 0,
        },
      } satisfies Inbox),
    ),
  );
  mount("/");
  const panel = await openPanel();
  fireEvent.click(
    within(panel).getByRole("button", {
      name: new RegExp(question.replace(/[?]/g, "\\?")),
    }),
  );
  const card = await waitFor(() => {
    const el = panel.querySelector(
      "[data-for-you-ask] [data-ask], [data-for-you-ask] [data-ask-decided]",
    );
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  return { panel, card, ids };
}

describe("an ask opened in the panel", () => {
  it("answers through the page's own route, then returns focus to the list", async () => {
    const posts = calls("POST");
    const { panel, card, ids } = await openAsk("Which layout do we ship?");
    fireEvent.click(within(card).getByRole("button", { name: /Compact hero/ }));
    await waitFor(() =>
      expect(panel.querySelector("[data-for-you-ask]")).toBeNull(),
    );
    expect(posts.map((c) => c.path)).toContain(
      R.commentAnswer(LANDING, ids.thread, ids.comment),
    );
    // The row is gone: focus goes to the next row, never <body>.
    await waitFor(() =>
      expect(document.activeElement).toHaveAccessibleName(
        "Sam replied, unread",
      ),
    );
  });

  it("back to the list focuses the row it came from", async () => {
    const { panel } = await openAsk("Which layout do we ship?");
    fireEvent.click(within(panel).getByRole("button", { name: /^For you$/ }));
    await waitFor(() =>
      expect(document.activeElement).toHaveAccessibleName(
        "Which layout do we ship?",
      ),
    );
  });

  it("a weigh-in shows who decides, and weighing in leaves the list", async () => {
    const posts = calls("POST");
    const { panel, card, ids } = await openAsk(
      "Which pricing table goes on the landing page?",
    );
    expect(card).toHaveTextContent("Maya Chen decides");
    fireEvent.click(within(card).getByRole("button", { name: /two columns/ }));
    // Weighed in: it no longer waits for you, so the card closes and the row goes.
    await waitFor(() =>
      expect(panel.querySelector("[data-for-you-ask]")).toBeNull(),
    );
    expect(posts.map((c) => c.path)).toContain(
      R.commentAnswer(LANDING, ids.thread, ids.comment),
    );
    expect(
      panel.querySelector(`[data-for-you-item="ask:${ids.comment}"]`),
    ).toBeNull();
  });

  it("a pick an old server refuses with passkey_required is a plain error, with no passkey flow (#2864)", async () => {
    const { card, ids } = await openAsk("Ship the changelog?");
    // The shared mock no longer refuses (#2885): stand in for an old server.
    server.use(
      http.post(`*${R.commentAnswer(LANDING, ids.thread, ids.comment)}`, () =>
        HttpResponse.json(
          { error: { code: "passkey_required", message: "x" } },
          { status: 403 },
        ),
      ),
    );
    fireEvent.click(within(card).getByRole("button", { name: /Ship it/ }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Couldn't send your answer. Reload the page and try again.",
    );
    expect(card).not.toHaveTextContent(/Pick again|passkey|terminal/i);
  });

  it("a risky ask shows no passkey line or prompt (#2864)", async () => {
    const { card } = await openAsk("Merge the release PR?");
    expect(card).not.toHaveTextContent(/passkey/i);
    expect(card.querySelector("[data-passkey-hint]")).toBeNull();
  });

  it("a closed ask shows its decision", async () => {
    const { panel } = await openAsk("Which plan card is shown first?");
    // A decided ask stays a card with a Decided footer (#3797).
    expect(
      panel.querySelector("[data-for-you-ask] [data-ask-decided-foot]"),
    ).toHaveTextContent(/^Decided /);
  });

  it("an update-level ask opens its card too", async () => {
    const { card } = await openAsk("Which layout do we ship?", "update");
    expect(card).toHaveTextContent("Which layout do we ship?");
  });

  it("says so when the ask can't be loaded", async () => {
    server.use(...createHandlers({ events, forYou: "mixed" }));
    server.use(
      http.get(`*${R.comments(LANDING)}`, () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
    mount("/");
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Ship the landing with the waitlist?",
      }),
    );
    expect(
      await within(panel).findByText("Couldn't open this ask."),
    ).toBeInTheDocument();
  });

  it("Try again loads the card after a failure", async () => {
    server.use(...createHandlers({ events, forYou: "mixed" }));
    let fail = true;
    server.use(
      http.get(`*${R.comments(LANDING)}`, () =>
        fail
          ? HttpResponse.json(
              { error: { code: "not_found", message: "Not found" } },
              { status: 404 },
            )
          : undefined,
      ),
    );
    mount("/");
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Ship the landing with the waitlist?",
      }),
    );
    await within(panel).findByText("Couldn't open this ask.");
    fail = false;
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(
      await within(panel).findByRole("button", { name: /Yes, ship it/ }),
    ).toBeInTheDocument();
    expect(within(panel).queryByText("Couldn't open this ask.")).toBeNull();
  });
});

describe("failures and announcements", () => {
  it("a list that fails to load offers Try again", async () => {
    forYou("mixed");
    let fail = true;
    server.use(
      http.get(`*${R.meInbox}`, () =>
        fail
          ? HttpResponse.json(
              { error: { code: "bad_request", message: "No" } },
              { status: 400 },
            )
          : undefined,
      ),
    );
    mount("/");
    fireEvent.click(await bell());
    const panel = await screen.findByRole("dialog", { name: "For you" });
    expect(
      await within(panel).findByText("Couldn't load For you."),
    ).toBeInTheDocument();
    fail = false;
    fireEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(
      await within(panel).findByRole("region", { name: "Needs you" }),
    ).toBeInTheDocument();
  });

  it("Undo on the mute toast unmutes", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    const row = panel.querySelector(
      '[data-for-you-item="itm:reply1"]',
    ) as HTMLElement;
    const dels = calls("DELETE");
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "More actions" }),
      {
        button: 0,
        pointerType: "mouse",
      },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Mute OA Design" }),
    );
    await findVisibleToast(
      "Muted OA Design. Its asks to you still show in For you.",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(dels.map((c) => c.path)).toContain(
        R.meInboxMute("agent", "agent:design"),
      ),
    );
  });

  it("an Undo that fails says so", async () => {
    forYou("mixed");
    server.use(
      http.delete("*/api/v1/me/inbox/mutes/:kind/:id", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Something went wrong" } },
          { status: 500 },
        ),
      ),
    );
    mount("/");
    const panel = await openPanel();
    const row = panel.querySelector(
      '[data-for-you-item="itm:reply1"]',
    ) as HTMLElement;
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "More actions" }),
      { button: 0, pointerType: "mouse" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Mute OA Design" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    // The app's error copy: the server's message here.
    await findVisibleToast("Something went wrong");
  });

  it("a Later that fails puts the row back and says so", async () => {
    forYou("mixed");
    server.use(
      http.post("*/api/v1/me/inbox/:id/later", () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
    mount("/");
    const panel = await openPanel();
    const row = () =>
      panel.querySelector('[data-for-you-item^="request:"]') as HTMLElement;
    fireEvent.pointerDown(
      within(row()).getByRole("button", { name: /Later/ }),
      {
        button: 0,
        pointerType: "mouse",
      },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Tomorrow morning" }),
    );
    await findVisibleToast("Not found");
    await waitFor(() => expect(row()).not.toBeNull());
    expect(await bell()).toHaveAccessibleName("For you, 3 inbox items");
  });

  it("Later sends the browser's time zone, and omits it when unknown", async () => {
    const bodies: unknown[] = [];
    const run = async () => {
      forYou("mixed");
      server.use(
        http.post("*/api/v1/me/inbox/:id/later", async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json(
            { error: { code: "not_found", message: "Not found" } },
            { status: 404 },
          );
        }),
      );
      mount("/");
      const panel = await openPanel();
      const row = panel.querySelector(
        '[data-for-you-item^="request:"]',
      ) as HTMLElement;
      fireEvent.pointerDown(
        within(row).getByRole("button", { name: /Later/ }),
        { button: 0, pointerType: "mouse" },
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Tomorrow morning" }),
      );
      await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    };
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockReturnValue({
        timeZone: "Asia/Tokyo",
      } as Intl.ResolvedDateTimeFormatOptions);
    await run();
    expect(bodies[0]).toEqual({ until: "morning", timeZone: "Asia/Tokyo" });
    spy.mockReturnValue({
      timeZone: undefined,
    } as unknown as Intl.ResolvedDateTimeFormatOptions);
    bodies.length = 0;
    cleanup();
    await run();
    spy.mockRestore();
    expect(bodies[0]).toEqual({ until: "morning" });
  });

  it("announces a change in the count, politely", async () => {
    forYou("mixed");
    mount("/");
    const panel = await openPanel();
    const live = document.querySelector("[data-for-you-live]");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live).toHaveTextContent("");
    const row = panel.querySelector(
      '[data-for-you-item^="request:"]',
    ) as HTMLElement;
    fireEvent.pointerDown(within(row).getByRole("button", { name: /Later/ }), {
      button: 0,
      pointerType: "mouse",
    });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Tomorrow morning" }),
    );
    await waitFor(() =>
      expect(live).toHaveTextContent("For you, 2 inbox items"),
    );
  });

  it("preserves a 409 ask refusal alert even when the refresh closes the thread and removes the inbox row", async () => {
    let closedOnServer = false;
    let resolvePost: ((res: Response) => void) | undefined;
    const askRow: InboxItem = {
      id: "ask:c-closed",
      level: "needs_you",
      kind: "ask",
      urgency: "plain",
      artifact: { id: LANDING_ID, title: "Landing page" },
      actor: { kind: "agent", name: "OA Manager", me: false },
      text: "OA Manager asks: Ship the landing with the waitlist?",
      href: `/a/${LANDING_ID}?thread=t-closed`,
      createdAt: "2026-11-12T10:00:00Z",
      readAt: null,
    };
    forYou("mixed");
    server.use(
      http.get(`*${R.meInbox}`, () =>
        HttpResponse.json<Inbox>({
          needsYou: closedOnServer ? [] : [askRow],
          later: [],
          updates: [],
          cursor: null,
          counts: { needsYou: closedOnServer ? 0 : 1, unreadUpdates: 0 },
        }),
      ),
      http.get(`*${R.comments(LANDING_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: "t-closed",
              anchor: { kind: "note" },
              version: 1,
              status: closedOnServer ? "resolved" : "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-11-12T10:00:00Z",
              comments: [
                {
                  id: "c-closed",
                  body: "Ship the landing with the waitlist?",
                  author: { kind: "agent", name: "OA Manager", me: false },
                  createdAt: "2026-11-12T10:00:00Z",
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                  ask: {
                    question: "Ship the landing with the waitlist?",
                    options: [
                      { id: "yes", label: "Yes, ship it" },
                      { id: "no", label: "Hold" },
                    ],
                    to: [
                      {
                        kind: "user",
                        id: fixtures.me.user.id,
                        name: fixtures.me.user.name ?? "Ada",
                        me: true,
                      },
                    ],
                    closed: closedOnServer,
                  },
                },
              ],
            },
          ],
          open: closedOnServer ? 0 : 1,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentAnswer(LANDING_ID, "t-closed", "c-closed")}`,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );

    mount("/");
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "Ship the landing with the waitlist?",
      }),
    );
    const optBtn = await within(panel).findByRole("button", {
      name: /Yes, ship it/,
    });
    fireEvent.click(optBtn);
    await waitFor(() => expect(resolvePost).toBeDefined());

    // Server refuses with 409 AND the thread is now closed + removed from inbox.
    closedOnServer = true;
    await act(async () => {
      resolvePost?.(new HttpResponse(null, { status: 409 }));
    });

    // AskView auto-closes back to the For you panel (now empty), and the refusal alert MUST stay visible!
    await within(panel).findByText("You're all caught up.");
    const alert = within(panel).getByRole("alert");
    expect(alert).toHaveTextContent(
      "The agent already closed this ask, so it can't be changed.",
    );

    // User can dismiss the alert explicitly.
    fireEvent.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(within(panel).queryByRole("alert")).toBeNull();
  });
});

describe("the handover card in For you (#3132)", () => {
  it("shows who wants the role, from whom, and since when, with Yes and No", async () => {
    forYou("handover");
    mount("/");
    const panel = await openPanel();
    const needs = within(panel).getByRole("region", { name: "Needs you" });
    const row = within(needs).getByRole("listitem");
    expect(row.getAttribute("data-for-you-item")).toBe("role:BpA1nPqRsTu4vWxY");
    expect(row).toHaveTextContent(
      "A new session on the workstation wants to take over manager from the laptop session (away 40 min).",
    );
    expect(within(row).getByRole("button", { name: "No" })).toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: "Yes, hand it over" }),
    ).toBeInTheDocument();
  });

  it("Yes calls the route, and the card leaves Needs you and the bell count", async () => {
    forYou("handover");
    const sent = calls("POST");
    mount("/");
    const b = await bell();
    expect(b).toHaveAccessibleName("For you, 1 inbox item");
    const panel = await openPanel();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Yes, hand it over" }),
    );
    await waitFor(() =>
      expect(sent.map((c) => [c.path, c.body])).toEqual([
        [R.busRoleProposal("BpA1nPqRsTu4vWxY"), { decision: "confirm" }],
      ]),
    );
    expect(
      await within(panel).findByText("You're all caught up."),
    ).toBeInTheDocument();
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
  });

  it("No calls the route with reject", async () => {
    forYou("handover");
    const sent = calls("POST");
    mount("/");
    const panel = await openPanel();
    fireEvent.click(within(panel).getByRole("button", { name: "No" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([{ decision: "reject" }]),
    );
  });
});

describe("comment updates clear from bell popover after marking read or viewing", () => {
  // The harness keeps observers idle until signalled. These tests view the
  // thread cards in the open rail; offscreen cards can be withheld explicitly.
  let offscreen: Set<string>;
  beforeEach(() => {
    offscreen = new Set();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          const id = target.getAttribute("data-thread");
          if (id)
            this.callback(
              [
                {
                  target,
                  isIntersecting: !offscreen.has(id),
                } as IntersectionObserverEntry,
              ],
              this as unknown as IntersectionObserver,
            );
        }
        unobserve() {}
        disconnect() {}
      },
    );
  });

  const mkGuestUpdate = (
    id: string,
    threadId: string,
    excerpt: string,
  ): InboxItem => ({
    id,
    level: "update",
    kind: "comment",
    artifact: { id: LANDING_ID, title: "Landing page" },
    actor: { kind: "guest", name: "Guest", me: false },
    text: `Guest commented: ${excerpt}`,
    excerpt,
    href: `/a/${LANDING_ID}?thread=${threadId}`,
    createdAt: "2026-12-09T20:00:00.000Z",
    readAt: null,
  });

  it("clears only shares on a foreground page open with Comments closed", async () => {
    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          inbox: { needsYou: 0, unreadUpdates: 1 },
        }),
      ),
    );
    const posts = calls("POST");
    const reads = () =>
      posts
        .filter((post) => post.path === R.meInboxRead)
        .map((post) => post.body);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      mount(`/a/${LANDING_ID}`);
      await screen.findByRole(
        "button",
        { name: /^Comments/ },
        { timeout: FIRST_LOAD_MS },
      );
      expect(reads()).toEqual([]);
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() =>
        expect(reads()).toEqual([{ artifactId: LANDING_ID }]),
      );
    } finally {
      hidden.mockRestore();
    }
  });

  it("guest comment row clears immediately from bell popover UPDATES on Mark as read and Mark all read", async () => {
    let items: InboxItem[] = [
      mkGuestUpdate("itm:guest1", "th-g1", "Can we tweak the hero?"),
      mkGuestUpdate("itm:guest2", "th-g2", "Looks great on mobile"),
    ];
    const posts = calls("POST");
    const counts = () => ({
      needsYou: 0,
      unreadUpdates: items.filter((x) => x.readAt === null).length,
    });

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({ ...fixtures.me, inbox: counts() }),
      ),
      http.get(`*${R.meInbox}`, ({ request }) => {
        const unreadOnly =
          new URL(request.url).searchParams.get("unread") === "1";
        return HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: unreadOnly ? items.filter((x) => x.readAt === null) : items,
          cursor: null,
          counts: counts(),
        });
      }),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        const body = (await request.json()) as { ids?: string[] };
        const ids = new Set(body.ids ?? []);
        let read = 0;
        items = items.map((x) => {
          if (ids.has(x.id) && x.readAt === null) {
            read += 1;
            return { ...x, readAt: "2026-12-09T20:05:00.000Z" };
          }
          return x;
        });
        return HttpResponse.json({ read });
      }),
      http.post(`*${R.meInboxReadAll}`, () => {
        let read = 0;
        items = items.map((x) => {
          if (x.readAt === null) {
            read += 1;
            return { ...x, readAt: "2026-12-09T20:05:00.000Z" };
          }
          return x;
        });
        return HttpResponse.json({ read });
      }),
    );

    mount("/");
    const b = await bell();
    expect(b).toHaveAccessibleName("For you, 2 inbox items");
    expect(b.querySelector("[data-bell-count]")).not.toBeNull();

    const panel = await openPanel();
    const row1 = panel.querySelector(
      '[data-for-you-item="itm:guest1"]',
    ) as HTMLElement;
    expect(row1).toHaveTextContent("Guest commented: Can we tweak the hero?");
    expect(
      panel.querySelector('[data-for-you-item="itm:guest2"]'),
    ).toHaveTextContent("Guest commented: Looks great on mobile");

    // Mark the first guest comment as read via its row menu -> clears immediately.
    fireEvent.pointerDown(
      within(row1).getByRole("button", { name: "More actions" }),
      { button: 0, pointerType: "mouse" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Mark as read" }),
    );
    await waitFor(() =>
      expect(
        panel.querySelector('[data-for-you-item="itm:guest1"]'),
      ).toBeNull(),
    );
    expect(
      panel.querySelector('[data-for-you-item="itm:guest2"]'),
    ).not.toBeNull();
    expect(posts.some((c) => c.path === R.meInboxRead)).toBe(true);
    // Still one unread guest comment -> bell count stays lit.
    expect(b).toHaveAccessibleName("For you, 1 inbox item");

    // Mark all read -> clears remaining guest comment, shows all-caught-up, clears bell count.
    fireEvent.click(
      within(panel).getByRole("button", { name: "Mark all read" }),
    );
    expect(
      await within(panel).findByText("You're all caught up."),
    ).toBeInTheDocument();
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();
  });

  it("viewing a guest comment thread on the artifact page marks it read and clears the bell badge and popover", async () => {
    const guestThreadId = "th-guest-view";
    let items: InboxItem[] = [
      mkGuestUpdate("itm:guest-view", guestThreadId, "Please check pricing"),
    ];
    const posts = calls("POST");
    const counts = () => ({
      needsYou: 0,
      unreadUpdates: items.filter((x) => x.readAt === null).length,
    });

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({ ...fixtures.me, inbox: counts() }),
      ),
      http.get(`*${R.meInbox}`, ({ request }) => {
        const unreadOnly =
          new URL(request.url).searchParams.get("unread") === "1";
        return HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: unreadOnly ? items.filter((x) => x.readAt === null) : items,
          cursor: null,
          counts: counts(),
        });
      }),
      http.get(`*${R.comments(LANDING_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: guestThreadId,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-09T20:00:00.000Z",
              comments: [
                {
                  id: "c-guest-view",
                  body: "Please check pricing",
                  author: { kind: "guest", name: "Guest", me: false },
                  createdAt: "2026-12-09T20:00:00.000Z",
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        const body = (await request.json()) as {
          artifactId?: string;
          threadIds?: string[];
        };
        let read = 0;
        if (
          body.artifactId === LANDING_ID &&
          body.threadIds?.includes(guestThreadId)
        ) {
          items = items.map((x) => {
            if (x.readAt === null) {
              read += 1;
              return { ...x, readAt: "2026-12-09T20:10:00.000Z" };
            }
            return x;
          });
        }
        return HttpResponse.json({ read });
      }),
    );

    mount(`/a/${LANDING_ID}?thread=${guestThreadId}`);
    // Opening the thread on the artifact page marks the guest comment update read
    // with a seenThrough watermark matching the rendered thread.
    await waitFor(() =>
      expect(
        posts.find(
          (c) =>
            c.path === R.meInboxRead &&
            (c.body as { threadIds?: string[] })?.threadIds !== undefined &&
            (c.body as { artifactId?: string })?.artifactId === LANDING_ID,
        )?.body,
      ).toEqual({
        artifactId: LANDING_ID,
        threadIds: [guestThreadId],
        seenThrough: "2026-12-09T20:00:00.000Z",
      }),
    );

    // Bell badge dot clears and opening the bell popover shows all caught up.
    const b = await bell();
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();
    fireEvent.click(b);
    const panel = await screen.findByRole("dialog", { name: "For you" });
    expect(
      await within(panel).findByText("You're all caught up."),
    ).toBeInTheDocument();
  });

  it("retries marking threads read cleanly when reopening comments after a failed POST", async () => {
    const guestThreadId = "th-retry-post";
    let items: InboxItem[] = [
      mkGuestUpdate("itm:retry-1", guestThreadId, "Retry this update"),
    ];
    let attempts = 0;
    const counts = () => ({
      needsYou: 0,
      unreadUpdates: items.filter((x) => x.readAt === null).length,
    });

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({ ...fixtures.me, inbox: counts() }),
      ),
      http.get(`*${R.meInbox}`, ({ request }) => {
        const unreadOnly =
          new URL(request.url).searchParams.get("unread") === "1";
        return HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: unreadOnly ? items.filter((x) => x.readAt === null) : items,
          cursor: null,
          counts: counts(),
        });
      }),
      http.get(`*${R.comments(LANDING_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: guestThreadId,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-09T20:00:00.000Z",
              comments: [
                {
                  id: "c-retry-1",
                  body: "Retry this update",
                  author: { kind: "guest", name: "Guest", me: false },
                  createdAt: "2026-12-09T20:00:00.000Z",
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        if (!("threadIds" in ((await request.json()) as object)))
          return HttpResponse.json({ read: 0 });
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.json(
            { error: "internal", message: "transient failure" },
            { status: 500 },
          );
        }
        items = items.map((x) => ({
          ...x,
          readAt: "2026-12-09T20:10:00.000Z",
        }));
        return HttpResponse.json({ read: 1 });
      }),
    );

    mount(`/a/${LANDING_ID}?thread=${guestThreadId}`);
    // First POST fails; bell rolls back to showing unread count and does not tight-loop.
    await waitFor(() => expect(attempts).toBe(1));
    const b = await bell();
    await waitFor(() =>
      expect(b).toHaveAccessibleName("For you, 1 inbox item"),
    );
    expect(attempts).toBe(1);

    // Close and reopen the comments rail -> retries cleanly and clears the bell count.
    const toggle = screen.getByRole("button", { name: /^Comments/ });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Comments" }),
      ).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));

    await waitFor(() => expect(attempts).toBe(2));
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();
  });

  it("marks >200 displayed threads read without truncating and prioritizes the target thread first", async () => {
    const total = 260;
    offscreen.add("th-1");
    const targetId = "th-250";
    let items: InboxItem[] = [
      mkGuestUpdate("itm:th-250", targetId, "Comment on thread 250"),
    ];
    const posts = calls("POST");
    const counts = () => ({
      needsYou: 0,
      unreadUpdates: items.filter((x) => x.readAt === null).length,
    });
    const threads = Array.from({ length: total }, (_, i) => {
      const id = `th-${i + 1}`;
      const ts = new Date(
        Date.parse("2026-12-09T20:00:00.000Z") + i * 1_000,
      ).toISOString();
      return {
        id,
        anchor: { kind: "note" as const },
        version: 1,
        status: "open" as const,
        resolvedBy: null,
        resolvedAt: null,
        createdAt: ts,
        comments: [
          {
            id: `c-${i + 1}`,
            body: `Note ${i + 1}`,
            author: { kind: "guest" as const, name: "Guest", me: false },
            createdAt: ts,
            editedAt: null,
            typed: false,
            can: { edit: false, delete: false },
          },
        ],
      };
    });

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({ ...fixtures.me, inbox: counts() }),
      ),
      http.get(`*${R.meInbox}`, ({ request }) => {
        const unreadOnly =
          new URL(request.url).searchParams.get("unread") === "1";
        return HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: unreadOnly ? items.filter((x) => x.readAt === null) : items,
          cursor: null,
          counts: counts(),
        });
      }),
      http.get(`*${R.comments(LANDING_ID)}`, () =>
        HttpResponse.json({
          threads,
          open: total,
          truncated: false,
        }),
      ),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        const body = (await request.json()) as {
          artifactId?: string;
          threadIds?: string[];
        };
        let read = 0;
        if (
          body.artifactId === LANDING_ID &&
          body.threadIds?.includes(targetId)
        ) {
          items = items.map((x) => {
            if (x.readAt === null) {
              read += 1;
              return { ...x, readAt: "2026-12-09T20:10:00.000Z" };
            }
            return x;
          });
        }
        return HttpResponse.json({ read });
      }),
    );

    mount(`/a/${LANDING_ID}?thread=${targetId}`);
    await waitFor(() => {
      const req = posts.find(
        (c) =>
          c.path === R.meInboxRead &&
          (c.body as { threadIds?: string[] })?.threadIds !== undefined &&
          (c.body as { artifactId?: string })?.artifactId === LANDING_ID,
      );
      expect(req).toBeDefined();
      const body = req?.body as {
        artifactId: string;
        threadIds: string[];
        seenThrough: string;
      };
      expect(body.threadIds).toHaveLength(total - 1);
      expect(body.threadIds).not.toContain("th-1");
      expect(body.threadIds[0]).toBe(targetId);
      expect(body.threadIds).toContain("th-260");
      expect(body.seenThrough).toBe(threads[total - 1]?.createdAt);
    });

    const b = await bell();
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();
  });

  it("optimistically decrements the bell badge when marking an older unread item only cached in unreadOnly popover", async () => {
    const olderUnread = mkGuestUpdate(
      "itm:older-unread",
      "th-older",
      "Older unread comment",
    );
    const newerRead: InboxItem = {
      ...mkGuestUpdate("itm:newer-read", "th-newer", "Already read comment"),
      createdAt: "2026-12-09T21:00:00.000Z",
      readAt: "2026-12-09T21:01:00.000Z",
    };
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    let items: InboxItem[] = [newerRead, olderUnread];
    const counts = () => ({
      needsYou: 0,
      unreadUpdates: items.filter((x) => x.readAt === null).length,
    });

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({ ...fixtures.me, inbox: counts() }),
      ),
      http.get(`*${R.meInbox}`, ({ request }) => {
        const unreadOnly =
          new URL(request.url).searchParams.get("unread") === "1";
        return HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: unreadOnly ? [olderUnread] : [newerRead],
          cursor: unreadOnly ? null : "page-2",
          counts: counts(),
        });
      }),
      http.post(`*${R.meInboxRead}`, async () => {
        await new Promise<void>((r) => {
          deferred.resolve = r;
        });
        items = items.map((x) =>
          x.id === olderUnread.id
            ? { ...x, readAt: "2026-12-09T21:05:00.000Z" }
            : x,
        );
        return HttpResponse.json({ read: 1 });
      }),
    );

    mount("/");
    const b = await bell();
    expect(b).toHaveAccessibleName("For you, 1 inbox item");
    expect(b.querySelector("[data-bell-count]")).not.toBeNull();

    // Seed the default full-list cache (`["inbox"]`) first, containing ONLY the
    // newer read page (without `olderUnread`), so `["inbox"]` precedes
    // `["inbox", "unread"]` in TanStack Query's cache map.
    lastClient.setQueryData(inboxKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [newerRead],
          cursor: "page-2",
          counts: { needsYou: 0, unreadUpdates: 1 },
        },
      ],
      pageParams: [null],
    });

    const panel = await openPanel();
    const row = panel.querySelector(
      `[data-for-you-item="${olderUnread.id}"]`,
    ) as HTMLElement;
    expect(row).not.toBeNull();

    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "More actions" }),
      { button: 0, pointerType: "mouse" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Mark as read" }),
    );

    // Before the POST resolves (zero refetch yet), the bell badge MUST
    // already be cleared optimistically!
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();
    expect(deferred.resolve).not.toBeNull();

    // Finish the in-flight POST and confirm settled state stays caught up.
    deferred.resolve?.();
    expect(
      await within(panel).findByText("You're all caught up."),
    ).toBeInTheDocument();
  });

  it("retries cleanly when rail closes and reopens while an earlier POST is still in flight and then fails", async () => {
    const guestThreadId = "th-delayed-race";
    let items: InboxItem[] = [
      mkGuestUpdate("itm:delayed-1", guestThreadId, "Delayed POST race"),
    ];
    let attempts = 0;
    const firstPost: { resolve: (() => void) | null } = { resolve: null };
    const counts = () => ({
      needsYou: 0,
      unreadUpdates: items.filter((x) => x.readAt === null).length,
    });

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({ ...fixtures.me, inbox: counts() }),
      ),
      http.get(`*${R.meInbox}`, ({ request }) => {
        const unreadOnly =
          new URL(request.url).searchParams.get("unread") === "1";
        return HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: unreadOnly ? items.filter((x) => x.readAt === null) : items,
          cursor: null,
          counts: counts(),
        });
      }),
      http.get(`*${R.comments(LANDING_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: guestThreadId,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-09T20:00:00.000Z",
              comments: [
                {
                  id: "c-delayed-1",
                  body: "Delayed POST race",
                  author: { kind: "guest", name: "Guest", me: false },
                  createdAt: "2026-12-09T20:00:00.000Z",
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        if (!("threadIds" in ((await request.json()) as object)))
          return HttpResponse.json({ read: 0 });
        attempts += 1;
        if (attempts === 1) {
          await new Promise<void>((r) => {
            firstPost.resolve = r;
          });
          return HttpResponse.json(
            { error: "internal", message: "delayed failure" },
            { status: 500 },
          );
        }
        items = items.map((x) => ({
          ...x,
          readAt: "2026-12-09T20:10:00.000Z",
        }));
        return HttpResponse.json({ read: 1 });
      }),
    );

    mount(`/a/${LANDING_ID}?thread=${guestThreadId}`);
    // First POST starts and stays in flight while the thread is displayed.
    await screen.findByText(
      "Delayed POST race",
      {},
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(firstPost.resolve).not.toBeNull());
    expect(attempts).toBe(1);

    // Close and reopen the comments rail BEFORE the first POST settles.
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(screen.queryByText("Delayed POST race")).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await screen.findByText("Delayed POST race");
    expect(attempts).toBe(1);

    // Now the earlier POST from the older openSeq fails -> must NOT block the
    // reopened session; it retries cleanly and clears the bell count.
    firstPost.resolve?.();

    await waitFor(() => expect(attempts).toBe(2));
    const b = await bell();
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();
  });

  it("excludes optimistic pending local comments from seenThrough so browser clock never advances the watermark", async () => {
    const threadId = "th-pending-clock";
    const serverTs = "2026-12-09T20:00:00.000Z";
    const replyDeferred: { resolve: (() => void) | null } = { resolve: null };
    const posts = calls("POST");
    let unreadUpdates = 0;

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          inbox: { needsYou: 0, unreadUpdates },
        }),
      ),
      http.get(`*${R.meInbox}`, () =>
        HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: [],
          cursor: null,
          counts: { needsYou: 0, unreadUpdates },
        }),
      ),
      http.get(`*${R.comments(LANDING_ID)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: threadId,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: serverTs,
              comments: [
                {
                  id: "c-server-1",
                  body: "Server comment",
                  author: { kind: "guest", name: "Guest", me: false },
                  createdAt: serverTs,
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.post(`*${R.commentReplies(LANDING_ID, threadId)}`, async () => {
        await new Promise<void>((r) => {
          replyDeferred.resolve = r;
        });
        return HttpResponse.json({
          id: "c-server-2",
          body: "Local optimistic reply",
          author: {
            kind: "user",
            id: fixtures.me.user.id,
            name: fixtures.me.user.name ?? "Ada",
            me: true,
          },
          createdAt: "2026-12-09T20:01:00.000Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
        });
      }),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        if (!("threadIds" in ((await request.json()) as object)))
          return HttpResponse.json({ read: 0 });
        unreadUpdates = 0;
        return HttpResponse.json({ read: 1 });
      }),
    );

    mount(`/a/${LANDING_ID}`);
    const toggle = await screen.findByRole(
      "button",
      { name: /^Comments/ },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(toggle);
    await screen.findByText("Server comment");
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));

    // Submit a reply and hold it in flight so a `tmp-*` pending comment with
    // browser clock `new Date().toISOString()` (far ahead of `serverTs`) is overlaid.
    const replyBox = await screen.findByRole("textbox", { name: "Reply" });
    fireEvent.change(replyBox, { target: { value: "Local optimistic reply" } });
    fireEvent.click(screen.getByRole("button", { name: /^Reply$/ }));
    await waitFor(() => expect(replyDeferred.resolve).not.toBeNull());
    await screen.findByText("Local optimistic reply");

    // Close the rail, simulate a new unread update arriving on the server, and
    // reopen the rail while the local optimistic reply is still pending.
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(screen.queryByText("Server comment")).toBeNull(),
    );
    unreadUpdates = 1;
    lastClient.setQueryData(["me"], {
      ...fixtures.me,
      inbox: { needsYou: 0, unreadUpdates: 1 },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await screen.findByText("Local optimistic reply");

    // seenThrough MUST remain the real server comment timestamp, NOT the pending
    // local reply's browser clock timestamp.
    await waitFor(() =>
      expect(
        posts.find(
          (c) =>
            c.path === R.meInboxRead &&
            (c.body as { threadIds?: string[] })?.threadIds !== undefined &&
            (c.body as { artifactId?: string })?.artifactId === LANDING_ID,
        )?.body,
      ).toEqual({
        artifactId: LANDING_ID,
        threadIds: [threadId],
        seenThrough: serverTs,
      }),
    );

    replyDeferred.resolve?.();
  });

  it("reconciles qk.me and inbox queries when optimistic decrement from stale cache gets read: 0 from server", async () => {
    const staleThreadId = "th-already-read-elsewhere";
    const staleItem = mkGuestUpdate(
      "itm:stale-read-elsewhere",
      staleThreadId,
      "Already read on phone",
    );
    const otherUnread: InboxItem = {
      id: "itm:still-unread-other-page",
      level: "update",
      kind: "comment",
      artifact: { id: "De6gHjKmNp7qRsTu", title: "Meeting notes" },
      actor: { kind: "guest", name: "Guest", me: false },
      text: "Guest commented: Still unread on another page",
      excerpt: "Still unread on another page",
      href: "/a/De6gHjKmNp7qRsTu?thread=th-other",
      createdAt: "2026-12-09T20:05:00.000Z",
      readAt: null,
    };
    const commentsDeferred: { resolve: (() => void) | null } = {
      resolve: null,
    };
    const readDeferred: { resolve: (() => void) | null } = { resolve: null };
    const gets = calls("GET");

    forYou("empty");
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          // Server truly still has 1 unread update (otherUnread on another page).
          inbox: { needsYou: 0, unreadUpdates: 1 },
        }),
      ),
      http.get(`*${R.meInbox}`, () =>
        HttpResponse.json<Inbox>({
          needsYou: [],
          later: [],
          updates: [otherUnread],
          cursor: null,
          counts: { needsYou: 0, unreadUpdates: 1 },
        }),
      ),
      http.get(`*${R.comments(LANDING_ID)}`, async () => {
        await new Promise<void>((r) => {
          commentsDeferred.resolve = r;
        });
        return HttpResponse.json({
          threads: [
            {
              id: staleThreadId,
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-12-09T20:00:00.000Z",
              comments: [
                {
                  id: "c-stale-1",
                  body: "Already read on phone",
                  author: { kind: "guest", name: "Guest", me: false },
                  createdAt: "2026-12-09T20:00:00.000Z",
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        });
      }),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        if (!("threadIds" in ((await request.json()) as object)))
          return HttpResponse.json({ read: 0 });
        await new Promise<void>((r) => {
          readDeferred.resolve = r;
        });
        // Item was already marked read elsewhere -> server returns read: 0.
        return HttpResponse.json({ read: 0 });
      }),
    );

    // Mount the artifact thread while comments are still loading, then seed the
    // stale unread popover cache containing staleItem (already read elsewhere).
    mount(`/a/${LANDING_ID}?thread=${staleThreadId}`);
    const b = await bell();
    expect(b).toHaveAccessibleName("For you, 1 inbox item");
    await waitFor(() => expect(commentsDeferred.resolve).not.toBeNull());
    lastClient.setQueryData(inboxUnreadKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [staleItem],
          cursor: null,
          counts: { needsYou: 0, unreadUpdates: 1 },
        },
      ],
      pageParams: [null],
    });

    // Release comments so Shell triggers useMarkArtifactUpdatesRead, which
    // optimistically decrements qk.me from 1 -> 0 using the stale cache.
    commentsDeferred.resolve?.();
    await waitFor(() => expect(readDeferred.resolve).not.toBeNull());
    await waitFor(() => expect(b).toHaveAccessibleName("For you"));
    expect(b.querySelector("[data-bell-count]")).toBeNull();

    const meGetsBefore = gets.filter((c) => c.path === R.me).length;

    // Server responds { read: 0 }: client MUST invalidate/reconcile qk.me and
    // inbox queries so the bell badge returns to showing the remaining unread update.
    readDeferred.resolve?.();

    await waitFor(() =>
      expect(gets.filter((c) => c.path === R.me).length).toBeGreaterThan(
        meGetsBefore,
      ),
    );
    await waitFor(() =>
      expect(b).toHaveAccessibleName("For you, 1 inbox item"),
    );
    expect(b.querySelector("[data-bell-count]")).not.toBeNull();

    // Opening the bell popover now reflects the reconciled server list (otherUnread).
    fireEvent.click(b);
    const panel = await screen.findByRole("dialog", { name: "For you" });
    expect(
      await within(panel).findByRole("link", {
        name: "Guest commented: Still unread on another page, unread",
      }),
    ).toBeInTheDocument();
  });
});
