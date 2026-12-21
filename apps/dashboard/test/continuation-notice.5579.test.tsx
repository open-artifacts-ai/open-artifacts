import { type InboxSearchItem, newId, parseInboxQuery, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { inboxSearchKeys } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import {
  ContinuationNotice,
  visibleResults,
} from "../src/inbox/ContinuationNotice";
import { installHarness, lastClient, mount, server } from "./harness";

installHarness();

function setup(mode: string) {
  const recipientId = newId();
  const me = structuredClone(fixtures.me);
  me.user.id = recipientId;
  me.instance.hosted = mode !== "self";
  me.canConnect = mode !== "restricted";
  me.inbox = { needsYou: 0, unreadUpdates: 1 };
  me.flags["agents.hosted_ai"] = mode !== "off";
  me.flags["ai.member_credits"] = mode !== "legacy";
  const item: InboxSearchItem = {
    id: newId(),
    level: "update",
    kind: "reply",
    scope: "updates",
    readAt: null,
    href: "/a/AbC1234EfG567890",
    artifact: { id: "AbC1234EfG567890", title: "Release notes" },
    actor: { kind: "agent", hosted: true, name: "Assistant", me: true },
    text: "Your answer was saved. Assistant couldn’t continue.",
    createdAt: "2026-12-21T14:18:00.000Z",
    folder: null,
    project: null,
    snoozed: false,
    agentState: null,
    agentHarness: null,
    liveBucket: "live",
    assistantLimit: {
      source: "answer",
      recipientId: mode === "other" ? newId() : recipientId,
      reason: mode === "missing" ? undefined : "reserved",
    },
  };
  const normal = {
    ...item,
    id: newId(),
    assistantLimit: undefined,
    text: "Another reply",
  };
  const items = mode === "mixed" ? [item, normal] : [item];
  const reads = vi.fn(() => HttpResponse.error());
  server.use(
    http.get(`*${R.me}`, () => HttpResponse.json(me)),
    http.get(`*${R.meInbox}`, () =>
      HttpResponse.json({
        needsYou: [],
        later: [],
        updates: [item],
        cursor: null,
        counts: me.inbox,
      }),
    ),
    http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
    http.get(`*${R.inboxSearch}`, ({ request }) =>
      HttpResponse.json({
        parsed: parseInboxQuery(""),
        pageSize: 25,
        page: 1,
        scope: "updates",
        group: new URL(request.url).searchParams.get("group") ?? "date",
        total: items.length,
        hasMore: false,
        items,
        groups: [
          {
            key: "one",
            artifact: item.artifact,
            folder: null,
            count: items.length,
            totalInGroup: items.length,
            latestAt: item.createdAt,
            items,
          },
        ],
      }),
    ),
    http.get("*/api/v1/billing/ai-credits", reads),
    http.get("*/api/v1/me/ai-credits", reads),
  );
  return { item, me, reads };
}
it.each(["Inbox", "For You"])(
  "shows the recorded outcome in %s without reading current balances and clears on account change",
  async (surface) => {
    const { item, me, reads } = setup("on");
    const bell = surface === "For You";
    mount(bell ? "/" : "/inbox?scope=updates&group=page");
    if (bell)
      fireEvent.click(await screen.findByRole("button", { name: /^For you/ }));
    await screen.findByText(
      "Other work had reserved credits needed for this request.",
    );
    expect(screen.getByText(item.text)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Check current credits →" }),
    ).toHaveAttribute("href", "/settings/agents");
    lastClient.setQueryData(qk.me, {
      ...me,
      user: { ...me.user, id: newId() },
    });
    await waitFor(() => expect(screen.queryByText("Only you")).toBeNull());
    expect(screen.queryByText(item.text)).toBeNull();
    expect(reads).not.toHaveBeenCalled();
  },
);
it.each(["other", "self", "restricted", "legacy", "off", "missing"])(
  "keeps historical details private for %s",
  async (mode) => {
    const { item, reads } = setup(mode);
    mount("/");
    fireEvent.click(await screen.findByRole("button", { name: /^For you/ }));
    const panel = await screen.findByRole("dialog", { name: "For you" });
    if (mode === "missing") await within(panel).findByText(item.text);
    else await within(panel).findByText("You're all caught up.");
    expect(within(panel).queryByText("Only you")).toBeNull();
    expect(reads).not.toHaveBeenCalled();
  },
);

it.each(["date", "page"])(
  "preserves ordinary replies, totals and selection in %s after flag loss",
  async (group) => {
    const { item, me } = setup("mixed");
    mount(`/inbox?scope=updates&group=${group}`);
    if (group === "page")
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Release notes",
          expanded: false,
        }),
      );
    await screen.findByText("Only you");
    const box = screen.getByRole("checkbox", { name: `Select ${item.text}` });
    fireEvent.click(box);
    expect(box).toBeChecked();
    lastClient.setQueryData(qk.me, {
      ...me,
      flags: { ...me.flags, "ai.member_credits": false },
    });
    await waitFor(() => expect(screen.queryByText("Only you")).toBeNull());
    expect(screen.getByText("Another reply")).toBeTruthy();
    expect(screen.queryByText(/1 of 2 items|2 results|1 selected/)).toBeNull();
    expect(screen.getByText("1 result")).toBeTruthy();
    lastClient.setQueryData(qk.me, me);
    if (group === "page") {
      const toggle = await screen.findByRole("button", {
        name: "Release notes",
      });
      if (toggle.getAttribute("aria-expanded") === "false")
        fireEvent.click(toggle);
    }
    expect(
      await screen.findByRole("checkbox", { name: `Select ${item.text}` }),
    ).not.toBeChecked();
  },
);
it("keeps off-page results and split counts when removing a single visible update", () => {
  const { item } = setup("on");
  const result = visibleResults(
    {
      parsed: parseInboxQuery(""),
      pageSize: 1,
      page: 1,
      scope: "updates",
      group: "page",
      total: 3,
      hasMore: true,
      items: [item],
      splitLiveAway: {
        enabled: true,
        liveCount: 2,
        awayCount: 1,
        staleDays: 7,
      },
      groups: [
        {
          key: "one",
          artifact: item.artifact,
          folder: null,
          count: 1,
          totalInGroup: 1,
          latestAt: item.createdAt,
          items: [item],
        },
      ],
    },
    null,
  );
  expect(result).toMatchObject({
    items: [],
    groups: [],
    total: 2,
    hasMore: true,
    splitLiveAway: { liveCount: 1, awayCount: 1 },
  });
});
it.each([
  ["partial", "Some credits were available, but not enough for this request."],
  ["reserved", "Other work had reserved credits needed for this request."],
  ["empty", "You had no Assistant credits left for this request."],
  ["workspace", "The workspace spending limit prevented this request."],
  [
    "prepaid",
    "You had no monthly allowance or available prepaid credits at the time.",
  ],
] as const)(
  "keeps the %s watch notice after a plan change",
  async (reason, message) => {
    const { item, me } = setup("watch");
    me.auth = { readOnly: true, cap: "plan", method: "test", expiresAt: null };
    item.assistantLimit = { recipientId: me.user.id, source: "watch", reason };
    item.text =
      "Assistant couldn’t run for this event. Your watch settings stayed the same.";
    mount("/inbox?scope=updates");
    await screen.findByText(message);
    expect(screen.getByText(item.text)).toBeTruthy();
  },
);
it("opens settings and closes For You", async () => {
  setup("on");
  mount("/");
  fireEvent.click(await screen.findByRole("button", { name: /^For you/ }));
  fireEvent.click(
    await screen.findByRole("link", { name: "Check current credits →" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "For you" })).toBeNull(),
  );
});
it("removes a cached private search result after access loss", async () => {
  const { item } = setup("on");
  mount("/inbox?scope=updates");
  await screen.findByText("Only you");
  server.use(
    http.get(
      `*${R.inboxSearch}`,
      () => new HttpResponse(null, { status: 403 }),
    ),
  );
  await lastClient.invalidateQueries({ queryKey: inboxSearchKeys.lists() });
  await waitFor(() => expect(screen.queryByText("Only you")).toBeNull());
  expect(screen.queryByText(item.text)).toBeNull();
});
it("keeps the plain outcome in search when a reason is missing", async () => {
  const { item } = setup("missing");
  mount("/inbox?scope=updates");
  await screen.findByText(item.text);
  expect(screen.queryByText("Only you")).toBeNull();
});
it("never guesses an unknown historical reason", () => {
  const detail = {
    recipientId: newId(),
    source: "watch" as const,
    reason: "constructor" as never,
  };
  expect(
    render(<ContinuationNotice detail={detail} />).container,
  ).toBeEmptyDOMElement();
});
