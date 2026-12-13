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
  it("orders sidebar primary nav as Library, Inbox (with Needs you count), Agents, with no Decisions link (#3534, #4358)", async () => {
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
    expect(links[1]).toHaveTextContent("2");
    // #4358: Decisions folded into Inbox; asks.phase2 (GA) adds no rail link.
    expect(links[2]).toHaveAttribute("href", "/agents");
    expect(links[2]).toHaveTextContent("Agents");
    expect(
      within(primary).queryByRole("link", { name: /Decisions/ }),
    ).toBeNull();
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
    server.use(
      http.get(`*${R.me}`, () => {
        const me = legacyMe();
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json({ ...me, inbox: sampleInbox().counts });
      }),
    );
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

  it("with asks.phase2 on, the legacy Decisions tab holds the full decision history that /decisions used to show (#4358)", async () => {
    withInbox();
    server.use(
      http.get(`*${R.meDecisions}`, () =>
        HttpResponse.json({
          items: [
            {
              id: "dec:a_arch:c_changed",
              status: "decided",
              artifact: { id: "a_arch", title: "Architecture RFC" },
              threadId: "t_changed",
              commentId: "c_changed",
              question: "Which queue backend should we use?",
              answer: "Cloudflare Queues",
              actor: { kind: "user", id: "u_me", name: "Leo", me: true },
              decidedByMe: true,
              was: {
                optionId: "do",
                label: "Durable Object alarm",
                at: "2026-12-05T10:00:00.000Z",
              },
              at: "2026-12-06T12:00:00.000Z",
              href: "/a/a_arch?thread=t_changed",
            },
          ],
        }),
      ),
    );
    mount("/inbox?tab=decisions");
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    // Embedded: no second "Decisions" page heading.
    expect(screen.queryByRole("heading", { name: "Decisions" })).toBeNull();
    const list = await screen.findByRole("list", { name: "Decisions" });
    const row = within(list).getByRole("listitem");
    expect(row).toHaveTextContent("✓ Cloudflare Queues");
    expect(row).toHaveTextContent("Was: Durable Object alarm");
    expect(screen.getByRole("button", { name: /Changed/ })).toBeVisible();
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

it("keeps snoozed asks out of the legacy Decisions badge and Waiting on me", async () => {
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
  const list = await screen.findByRole("list", {
    name: "Open asks waiting on you",
  });
  expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  expect(list).toHaveTextContent("Ship 0.263.0 tonight?");
  expect(screen.getByRole("tab", { name: /Decisions/ })).toHaveTextContent(
    "Decisions1",
  );
});
