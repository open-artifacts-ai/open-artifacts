import { type InboxSearchItem, newId, parseInboxQuery, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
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
    http.get(`*${R.inboxSearch}`, () =>
      HttpResponse.json({
        parsed: parseInboxQuery(""),
        pageSize: 25,
        page: 1,
        scope: "updates",
        group: "page",
        total: 1,
        hasMore: false,
        items: [item],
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
