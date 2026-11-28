import { type Inbox, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const olderAsk = {
  id: "ask:c_old",
  level: "needs_you" as const,
  kind: "ask" as const,
  urgency: "plain" as const,
  artifact: { id: "a_plan", title: "Release plan" },
  actor: {
    kind: "agent" as const,
    name: "OA Platform L",
    for: "Leo",
    me: false,
  },
  text: "OA Platform L asks: Ship 0.263.0 tonight?",
  href: "/a/a_plan?thread=t_old",
  createdAt: "2026-11-26T10:00:00.000Z",
  readAt: null,
};

const newerAsk = {
  id: "ask:c_new",
  level: "needs_you" as const,
  kind: "ask" as const,
  urgency: "approval" as const,
  artifact: { id: "a_nav", title: "Sidebar nav" },
  actor: {
    kind: "user" as const,
    id: "u_sam",
    name: "Sam",
    me: false,
  },
  text: "Sam asks: Pick option B?",
  href: "/a/a_nav?thread=t_new",
  createdAt: "2026-11-26T12:00:00.000Z",
  readAt: null,
};

const updateItem = {
  id: "u_1",
  level: "update" as const,
  kind: "reply" as const,
  artifact: { id: "a_nav", title: "Sidebar nav" },
  actor: { kind: "user" as const, id: "u_sam", name: "Sam", me: false },
  text: "Sam replied: Looks good",
  href: "/a/a_nav?thread=t_upd",
  createdAt: "2026-11-26T12:05:00.000Z",
  readAt: null,
};

const sampleInbox = (): Inbox => ({
  needsYou: [olderAsk, newerAsk],
  later: [],
  updates: [updateItem],
  cursor: null,
  counts: { needsYou: 2, unreadUpdates: 1 },
});

const withInbox = (data: Inbox = sampleInbox()) => {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...structuredClone(fixtures.me),
        inbox: data.counts,
      }),
    ),
    http.get(`*${R.meInbox}`, () => HttpResponse.json(data)),
  );
};

describe("Inbox page (#3017)", () => {
  it("shows Inbox at the top of the sidebar with the Needs you count", async () => {
    withInbox();
    mount("/");
    await screen.findByRole("link", { name: /Inbox/ });
    const primary = screen.getByRole("navigation", { name: "Primary" });
    const links = within(primary).getAllByRole("link");
    expect(links[0]).toHaveAttribute("href", "/inbox");
    expect(links[0]).toHaveTextContent("Inbox");
    expect(links[0]).toHaveTextContent("2");
  });

  it("renders Needs you, Updates, and Decisions tabs with no answer buttons", async () => {
    withInbox();
    mount("/inbox");
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    const tabs = screen.getByRole("tablist", { name: "Inbox views" });
    expect(
      within(tabs).getByRole("tab", { name: /Needs you/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      await screen.findByRole("link", { name: olderAsk.text }),
    ).toHaveAttribute("href", olderAsk.href);
    // No answer buttons on the Inbox; you answer at the ask.
    expect(screen.queryByRole("button", { name: /Answer/i })).toBeNull();
  });

  it("Decisions tab defaults to Waiting on me, newest first, with title, question, asker (and for whom), and age", async () => {
    withInbox();
    mount("/inbox?tab=decisions");
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    expect(
      await screen.findByRole("button", { name: "Waiting on me" }),
    ).toHaveAttribute("aria-pressed", "true");
    const list = await screen.findByRole("list", {
      name: "Open asks waiting on you",
    });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    // Newest first: newerAsk before olderAsk.
    expect(rows[0]).toHaveTextContent("Pick option B?");
    expect(rows[0]).toHaveTextContent("Sidebar nav");
    expect(rows[0]).toHaveTextContent("Sam");
    expect(within(rows[0] as HTMLElement).getByRole("link")).toHaveAttribute(
      "href",
      newerAsk.href,
    );
    expect(rows[1]).toHaveTextContent("Ship 0.263.0 tonight?");
    expect(rows[1]).toHaveTextContent("Release plan");
    expect(rows[1]).toHaveTextContent("OA Platform L for Leo");
    expect(within(rows[1] as HTMLElement).getByRole("link")).toHaveAttribute(
      "href",
      olderAsk.href,
    );
  });

  it("Updates tab shares read state and supports Mark all read", async () => {
    withInbox();
    let markedAll = false;
    server.use(
      http.post(`*${R.meInboxReadAll}`, () => {
        markedAll = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    mount("/inbox?tab=updates");
    await screen.findByRole("link", { name: /Sam replied: Looks good/ });
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(markedAll).toBe(true));
  });

  it("bell panel ends with Open Inbox and navigates to /inbox", async () => {
    withInbox();
    const router = mount("/");
    const bell = await screen.findByRole("button", {
      name: /For you, 2 need you/,
    });
    fireEvent.click(bell);
    const link = await screen.findByRole("link", { name: "Open Inbox" });
    expect(link).toHaveAttribute("href", "/inbox");
    fireEvent.click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  });

  it("guests at /inbox are redirected to /shared", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.user.role = "guest";
        return HttpResponse.json(me);
      }),
    );
    const router = mount("/inbox");
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
  });
});
