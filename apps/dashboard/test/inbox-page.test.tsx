import { type Inbox, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import { installHarness, lastClient, mount, server } from "./harness";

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

/** This file covers the legacy Inbox page: the kill-switch path with
    inbox.search_v2 off (on, SearchableInbox replaces it; see
    inbox-search-ui.test.tsx). */
const legacyMe = () => {
  const me = structuredClone(fixtures.me);
  return { ...me, flags: { ...me.flags, "inbox.search_v2": false } };
};

const withInbox = (data: Inbox = sampleInbox()) => {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...legacyMe(),
        inbox: data.counts,
      }),
    ),
    http.get(`*${R.meInbox}`, () => HttpResponse.json(data)),
  );
};

describe("Inbox page (#3017)", () => {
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
    expect(links).toHaveLength(3);
    expect(links[0]).toHaveAttribute("href", "/");
    expect(links[0]).toHaveTextContent("Library");
    expect(links[1]).toHaveAttribute("href", "/inbox");
    expect(links[1]).toHaveTextContent("Inbox");
    expect(links[1]).toHaveTextContent("3");
    // #4358: Decisions folded into Inbox; asks.phase2 (GA) adds no rail link.
    expect(links[2]).toHaveAttribute("href", "/agents");
    expect(links[2]).toHaveTextContent("Agents");
    expect(
      within(primary).queryByRole("link", { name: /Decisions/ }),
    ).toBeNull();
  });

  it("renders only Needs you and Updates tabs with no answer buttons", async () => {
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
    expect(within(tabs).getAllByRole("tab")).toHaveLength(2);
    expect(within(tabs).getByRole("tab", { name: /Updates/ })).toBeVisible();
    // No answer buttons on the Inbox; you answer at the ask.
    expect(screen.queryByRole("button", { name: /Answer/i })).toBeNull();
  });

  it("restores only unread updates when Mark all read fails after an Ask answer", async () => {
    const data = sampleInbox();
    withInbox(data);
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`*${R.meInboxReadAll}`, async () => {
        await hold;
        return HttpResponse.json(
          { error: { code: "internal", message: "Read refused" } },
          { status: 500 },
        );
      }),
    );
    mount("/inbox?tab=updates");
    const count = () =>
      document.querySelector("[data-inbox-count]")?.textContent;
    fireEvent.click(
      await screen.findByRole("button", { name: "Mark all read" }),
    );
    try {
      await waitFor(() => expect(count()).toBe("2"));
      data.counts.needsYou = 1;
      data.needsYou = [olderAsk];
      lastClient.setQueryData(qk.me, {
        ...legacyMe(),
        inbox: { needsYou: 1, unreadUpdates: 0 },
      });
      await waitFor(() => expect(count()).toBe("1"));
      server.use(
        http.get(`*${R.me}`, () => new HttpResponse(null, { status: 500 })),
        http.get(
          `*${R.meInbox}`,
          () => new HttpResponse(null, { status: 500 }),
        ),
      );
    } finally {
      release();
    }
    await waitFor(() => expect(count()).toBe("2"));
    expect(lastClient.getQueryData(qk.me)).toMatchObject({
      inbox: { needsYou: 1, unreadUpdates: 1 },
    });
  });

  it("Updates tab shares read state and supports Mark all read", async () => {
    const data = sampleInbox();
    withInbox(data);
    let markedAll = false;
    server.use(
      http.post(`*${R.meInboxReadAll}`, () => {
        data.updates = [{ ...updateItem, readAt: new Date().toISOString() }];
        data.counts.unreadUpdates = 0;
        markedAll = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    mount("/inbox?tab=updates");
    await screen.findByRole("link", { name: /Sam replied: Looks good/ });
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(markedAll).toBe(true));
    await waitFor(() =>
      expect(document.querySelector("[data-unread-dot]")).toBeNull(),
    );
    expect(screen.getByRole("link", { name: updateItem.text })).toBeVisible();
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

  it("renders the full handover card on /inbox Needs you with transfer counts and Yes/No buttons (#3524)", async () => {
    const proposalId = "BpA1nPqRsTu4vWxY";
    const awaySince = new Date(Date.now() - 40 * 60_000).toISOString();
    const roleItem: Inbox["needsYou"][number] = {
      id: `role:${proposalId}`,
      level: "needs_you",
      kind: "role",
      urgency: "approval",
      artifact: null,
      actor: null,
      role: {
        proposalId,
        action: "repoint",
        name: "Proof Lead",
        namespace: "github.com/acme/repo",
        agentName: "codex-2",
        priorHolderName: "Proof Lead",
        targetMachine: "workstation",
        priorMachine: "laptop",
        holder: { state: "away", since: awaySince },
        transfer: { asks: 2, mentions: 1, pages: 3 },
        expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      },
      text: "A new session on the workstation wants to take over Proof Lead from the laptop session (away 40 min).",
      href: "/agents/roles",
      createdAt: "2026-11-29T23:00:00.000Z",
      readAt: null,
    };
    let answered: { id: string; decision: string } | null = null;
    const secondId = "CpB2oQrStUv5wXyZ";
    const secondItem: Inbox["needsYou"][number] = {
      ...roleItem,
      id: `role:${secondId}`,
      role: { ...roleItem.role!, proposalId: secondId, agentName: "codex-3" },
    };
    let inboxData: Inbox = {
      needsYou: [roleItem, secondItem],
      later: [],
      updates: [],
      cursor: null,
      counts: { needsYou: 2, unreadUpdates: 0 },
    };
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...legacyMe(),
          inbox: inboxData.counts,
        }),
      ),
      http.get(`*${R.meInbox}`, () => HttpResponse.json(inboxData)),
      http.post(`*${R.busRoleProposal(proposalId)}`, async ({ request }) => {
        const body = (await request.json()) as { decision: string };
        answered = { id: proposalId, decision: body.decision };
        // Approving one takeover closes the stale sibling card too.
        inboxData = {
          needsYou: [],
          later: [],
          updates: [],
          cursor: null,
          counts: { needsYou: 0, unreadUpdates: 0 },
        };
        return HttpResponse.json({
          proposal: {
            id: proposalId,
            action: "repoint",
            namespace: "github.com/acme/repo",
            name: "Proof Lead",
            roleId: "role_1",
            agentId: "agent_2",
            agentName: "codex-2",
            priorAgentId: "agent_1",
            priorHolderName: "Proof Lead",
            status: "applied",
            reason: null,
            createdAt: "2026-11-29T23:00:00.000Z",
            expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
            decidedAt: new Date().toISOString(),
          },
          role: null,
        });
      }),
    );

    mount("/inbox");
    const transferLines = await screen.findAllByText(/Moves with the role:/);
    expect(transferLines).toHaveLength(2);
    const row = transferLines[0]?.closest(
      `[data-inbox-item="role:${proposalId}"]`,
    ) as HTMLElement;
    expect(row).toBeTruthy();
    expect(row).toHaveTextContent(
      /A new session on the workstation wants to take over Proof Lead from the laptop session \(away 40 min\)\./,
    );
    expect(row).toHaveTextContent(
      "Moves with the role: 2 open asks · 1 mention · 3 followed pages",
    );
    expect(within(row).queryByRole("link")).toBeNull();
    expect(within(row).getByRole("button", { name: "No" })).toBeInTheDocument();
    const yesBtn = within(row).getByRole("button", {
      name: "Yes, hand it over",
    });
    expect(yesBtn).toBeInTheDocument();

    fireEvent.click(yesBtn);
    await waitFor(() =>
      expect(answered).toEqual({ id: proposalId, decision: "confirm" }),
    );
    expect(
      await screen.findByText("Nothing is waiting on you."),
    ).toBeInTheDocument();
  });

  it("clicking No on an /inbox handover card posts reject and removes it (#3524)", async () => {
    const proposalId = "DpC3pRsTuVw6xYzA";
    const roleItem: Inbox["needsYou"][number] = {
      id: `role:${proposalId}`,
      level: "needs_you",
      kind: "role",
      urgency: "approval",
      artifact: null,
      actor: null,
      role: {
        proposalId,
        action: "repoint",
        name: "Proof Lead",
        namespace: "github.com/acme/repo",
        agentName: "codex-2",
        priorHolderName: "Proof Lead",
        targetMachine: "workstation",
        priorMachine: "laptop",
        holder: {
          state: "away",
          since: new Date(Date.now() - 10 * 60_000).toISOString(),
        },
        transfer: { asks: 0, mentions: 0, pages: 0 },
        expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      },
      text: "A new session on the workstation wants to take over Proof Lead from the laptop session (away 10 min).",
      href: "/agents/roles",
      createdAt: "2026-11-29T23:00:00.000Z",
      readAt: null,
    };
    let decision: string | null = null;
    let inboxData: Inbox = {
      needsYou: [roleItem],
      later: [],
      updates: [],
      cursor: null,
      counts: { needsYou: 1, unreadUpdates: 0 },
    };
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...legacyMe(),
          inbox: inboxData.counts,
        }),
      ),
      http.get(`*${R.meInbox}`, () => HttpResponse.json(inboxData)),
      http.post(`*${R.busRoleProposal(proposalId)}`, async ({ request }) => {
        const body = (await request.json()) as { decision: string };
        decision = body.decision;
        inboxData = {
          needsYou: [],
          later: [],
          updates: [],
          cursor: null,
          counts: { needsYou: 0, unreadUpdates: 0 },
        };
        return HttpResponse.json({
          proposal: {
            id: proposalId,
            action: "repoint",
            namespace: "github.com/acme/repo",
            name: "Proof Lead",
            roleId: "role_1",
            agentId: "agent_2",
            agentName: "codex-2",
            priorAgentId: "agent_1",
            priorHolderName: "Proof Lead",
            status: "refused",
            reason: "rejected",
            createdAt: "2026-11-29T23:00:00.000Z",
            expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
            decidedAt: new Date().toISOString(),
          },
          role: null,
        });
      }),
    );

    mount("/inbox");
    const noBtn = await screen.findByRole("button", { name: "No" });
    fireEvent.click(noBtn);
    await waitFor(() => expect(decision).toBe("reject"));
    expect(
      await screen.findByText("Nothing is waiting on you."),
    ).toBeInTheDocument();
  });
});

it("keeps snoozed asks out of the legacy Needs you count", async () => {
  const data = sampleInbox();
  data.needsYou = [olderAsk];
  data.counts.needsYou = 1;
  data.later = [
    {
      ...newerAsk,
      later: {
        until: new Date(Date.now() + 3600000).toISOString(),
        used: true,
      },
    },
  ];
  withInbox(data);
  const me = legacyMe();
  me.flags["asks.phase2"] = false;
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({ ...me, inbox: data.counts }),
    ),
  );
  mount("/inbox?tab=decisions");
  await screen.findByRole("link", { name: olderAsk.text });
  expect(screen.getByRole("tab", { name: /Needs you/ })).toHaveTextContent(
    "Needs you1",
  );
  expect(screen.queryByRole("tab", { name: /Decisions/ })).toBeNull();
});
