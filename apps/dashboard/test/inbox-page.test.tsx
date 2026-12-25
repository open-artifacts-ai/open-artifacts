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

describe("Inbox navigation & routing (#3017)", () => {
  it("orders sidebar primary nav as Library, Inbox (with combined count), Agents, with no Decisions link (#3534, #4358)", async () => {
    const data = sampleInbox();
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...structuredClone(fixtures.me),
          canConnect: true,
          busOn: true,
          inbox: data.counts,
        }),
      ),
      http.get(`*${R.meInbox}`, () => HttpResponse.json(data)),
    );
    mount("/");
    await screen.findByRole("link", { name: /Inbox/ });
    const primary = screen.getByRole("navigation", { name: "Primary" });
    const links = within(primary).getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(links[0]).toHaveAttribute("href", "/");
    expect(links[0]).toHaveTextContent("Library");
    expect(links[1]).toHaveAttribute("href", "/inbox");
    expect(links[1]).toHaveTextContent("Inbox");
    expect(links[1]).toHaveTextContent("3");
    // #4358: Decisions folded into Inbox (no dedicated rail link).
    expect(links[2]).toHaveAttribute("href", "/agents");
    expect(links[2]).toHaveTextContent("Agents");
    expect(links[3]).toHaveAttribute("href", "/memory");
    expect(links[3]).toHaveTextContent("Memory");
    expect(
      within(primary).queryByRole("link", { name: /Decisions/ }),
    ).toBeNull();
  });

  it("bell panel ends with Open Inbox and navigates to /inbox", async () => {
    withInbox();
    const router = mount("/");
    const bell = await screen.findByRole("button", {
      name: /For you, 3 inbox items/,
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
