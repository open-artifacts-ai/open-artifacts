// #3933 PR 2: Consolidated Agents view (Sessions, Roles, Projects), Quonfig
// flag gating (`agents.consolidated_view`), /settings/agents redirect, cleared
// roles banner, holder picker replacement warning, and @ mention picker order.
import {
  type ArtifactAgent,
  type BusAgent,
  type BusRole,
  type BusRoleProposal,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { MentionMenu, roleStatus } from "../src/viewer/comments/asks";
import { installHarness, mount, server } from "./harness";

installHarness();

const OA = "github.com/open-artifacts-ai/open-artifacts";
const A = fixtures.busAgents;

const withBus = (consolidated: boolean) => {
  server.use(
    ...createHandlers({
      bus: true,
      flags: { "agents.consolidated_view": consolidated },
    }),
  );
};

describe("agents.consolidated_view: false (default production)", () => {
  it("keeps Settings > Agents in Settings nav and renders /settings/agents without redirect", async () => {
    withBus(false);
    const router = mount("/settings/agents");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(nav).findByRole("link", { name: "Agents" }),
    ).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Connections" })).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Machines" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/settings/agents");
  });

  it("keeps top-level /agents on the existing page without consolidated sub-tabs", async () => {
    withBus(false);
    mount("/agents");
    await screen.findByRole("heading", { name: "Agents" });
    expect(
      screen.queryByRole("navigation", { name: "Agents sections" }),
    ).toBeNull();
  });
});

describe("agents.consolidated_view: true (consolidated Agents view)", () => {
  it("removes Settings > Agents from Settings nav while keeping Connections and Machines", async () => {
    withBus(true);
    mount("/settings/connections");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(nav).findByRole("link", { name: "Connections" }),
    ).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Machines" })).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: "Agents" })).toBeNull();
  });

  it("redirects /settings/agents?proposal=<id> to /agents/roles?proposal=<id> and highlights the proposal card", async () => {
    withBus(true);
    const liveSession = A.find((a) => a.state === "live") as BusAgent;
    const proposal: BusRoleProposal = {
      id: "prop_2",
      action: "set",
      namespace: OA,
      name: "Reviewer",
      roleId: "BrPropTarget1234",
      agentId: liveSession.id,
      agentName: liveSession.name,
      priorAgentId: null,
      priorHolderName: null,
      freedRole: null,
      status: "pending",
      reason: null,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      decidedAt: null,
    };
    server.use(
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          live: true,
          roles: fixtures.busRoles,
          proposals: [proposal],
        }),
      ),
    );

    const router = mount("/settings/agents?proposal=prop_2");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/agents/roles");
      expect(router.state.location.searchStr).toBe("?proposal=prop_2");
    });
    const targetCard = await screen.findByText(/asks for the role Reviewer/i);
    expect(targetCard).toBeTruthy();
    const highlighted = document.querySelector("[data-role-card-target]");
    expect(highlighted).not.toBeNull();
    expect(
      highlighted?.querySelector('[data-role-card="prop_2"]'),
    ).not.toBeNull();
  });

  it("defaults /agents to Sessions with Roles and Projects sub-tabs, and Projects renders namespaces", async () => {
    withBus(true);
    const router = mount("/agents");

    const tabs = await screen.findByRole("navigation", {
      name: "Agents sections",
    });
    const sessionsTab = within(tabs).getByRole("link", { name: "Sessions" });
    const rolesTab = within(tabs).getByRole("link", { name: "Roles" });
    const projectsTab = within(tabs).getByRole("link", { name: "Projects" });
    expect(sessionsTab.getAttribute("aria-current")).toBe("page");
    expect(rolesTab.getAttribute("aria-current")).toBeNull();
    expect(projectsTab.getAttribute("aria-current")).toBeNull();

    // Navigate to Projects sub-tab
    fireEvent.click(projectsTab);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/agents/projects");
    });
    expect(
      within(await screen.findByRole("navigation", { name: "Agents sections" }))
        .getByRole("link", { name: "Projects" })
        .getAttribute("aria-current"),
    ).toBe("page");
    const links = await screen.findAllByRole("link", {
      name: "open-artifacts",
    });
    expect(links.length).toBeGreaterThan(0);
    expect(links[0]?.getAttribute("href")).toContain("/agents/projects?ns=");
  });

  it("Roles tab renders live/away/vacant statuses, Move/Assign/Free/+ Add role, and warns when moving onto a session holding another role", async () => {
    withBus(true);
    const liveAgents = A.filter(
      (a) => a.state === "live" && a.namespace === OA,
    );
    const [holder1, holder2] = liveAgents as [BusAgent, BusAgent];
    const awayAgent = A.find((a) => a.state === "away") ?? {
      ...holder1,
      id: "BaAway0000000001",
      name: "away-session",
      state: "away" as const,
    };

    const rolesFixture: BusRole[] = [
      {
        id: "BrLive0000000001",
        namespace: OA,
        name: "Manager",
        agentId: holder1.id,
        holderName: holder1.name,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: "2026-12-05T07:00:00.000Z",
      },
      {
        id: "BrLive0000000002",
        namespace: OA,
        name: "Reviewer",
        agentId: holder2.id,
        holderName: holder2.name,
        vacant: false,
        lastHolderName: null,
        freedAt: null,
        setAt: "2026-12-05T07:00:00.000Z",
      },
      {
        id: "BrAway0000000003",
        namespace: OA,
        name: "Product",
        agentId: awayAgent.id,
        holderName: awayAgent.name,
        vacant: false,
        awayHolder: true,
        awaySince: new Date(Date.now() - 2 * 3600_000).toISOString(),
        lastHolderName: null,
        freedAt: null,
        setAt: "2026-12-05T05:00:00.000Z",
      },
      {
        id: "BrVac00000000004",
        namespace: OA,
        name: "Design",
        agentId: null,
        holderName: null,
        vacant: true,
        lastHolderName: "OA Design W",
        freedAt: "2026-12-02T10:00:00.000Z",
        setAt: "2026-12-02T10:00:00.000Z",
      },
    ];

    const putPayloads: unknown[] = [];
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [holder1, holder2, awayAgent],
        }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: rolesFixture, proposals: [] }),
      ),
      http.put(`*${R.busRoles}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        putPayloads.push(body);
        return HttpResponse.json({
          role: {
            id: "BrUpdated0000001",
            namespace: body.namespace,
            name: body.name,
            agentId: body.agentId,
            holderName: holder2.name,
            vacant: body.agentId === null,
            lastHolderName: null,
            freedAt: null,
            setAt: "2026-12-05T08:00:00.000Z",
          },
        });
      }),
    );

    mount("/agents/roles");

    const list = await screen.findByRole("list", { name: "Roles list" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);

    // Status dots: live, away, vacant
    expect(list.querySelectorAll('[data-role-status="live"]').length).toBe(2);
    expect(list.querySelectorAll('[data-role-status="away"]').length).toBe(1);
    expect(list.querySelectorAll('[data-role-status="vacant"]').length).toBe(1);

    // Held role has Move & Free; Vacant role has Assign
    const managerRow = rows[0] as HTMLElement;
    expect(
      within(managerRow).getByRole("button", { name: "Move" }),
    ).toBeTruthy();
    expect(
      within(managerRow).getByRole("button", { name: "Free" }),
    ).toBeTruthy();

    const designRow = rows[3] as HTMLElement;
    expect(
      within(designRow).getByRole("button", { name: "Assign" }),
    ).toBeTruthy();
    expect(
      within(designRow).queryByRole("button", { name: "Free" }),
    ).toBeNull();
    expect(
      within(designRow).getByText(/last held by OA Design W/i),
    ).toBeTruthy();

    // + Add role button present
    expect(screen.getByRole("button", { name: "+ Add role" })).toBeTruthy();

    // Open Move on Manager and select holder2 (who already holds Reviewer)
    fireEvent.click(within(managerRow).getByRole("button", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move Manager" });
    const selectBtn = within(dialog).getByRole("combobox", { name: "Held by" });
    fireEvent.click(selectBtn);

    // Picker lists holder2 even though it already holds Reviewer
    const opt2 = await screen.findByRole("option", {
      name: new RegExp(`${holder2.name}.*holds Reviewer`),
    });
    fireEvent.click(opt2);

    // Shows "<OldRole> becomes vacant." warning
    const warning = dialog.querySelector("[data-role-vacates]");
    expect(warning?.textContent).toContain("Reviewer becomes vacant.");

    // Confirm Move sends replace: true
    fireEvent.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => {
      expect(putPayloads).toContainEqual({
        namespace: OA,
        name: "Manager",
        agentId: holder2.id,
        replace: true,
      });
    });

    // Freeing Manager confirms and sends agentId: null
    fireEvent.click(within(managerRow).getByRole("button", { name: "Free" }));
    const freeDialog = await screen.findByRole("alertdialog", {
      name: "Free Manager?",
    });
    fireEvent.click(within(freeDialog).getByRole("button", { name: "Free" }));
    await waitFor(() => {
      expect(putPayloads).toContainEqual({
        namespace: OA,
        name: "Manager",
        agentId: null,
      });
    });
  });

  it("renders the Cleared roles banner and wires Restore and Dismiss to /api/v1/bus/roles/cleared*", async () => {
    withBus(true);
    const restored: string[] = [];
    const dismissed: string[] = [];
    let acked: unknown = null;

    server.use(
      http.get(`*${R.busRolesCleared}`, () =>
        HttpResponse.json({
          live: true,
          acknowledged: acked === true,
          cleared: [
            {
              id: "BcClear000000001",
              namespace: OA,
              name: "old-name-1",
              holderId: "BaA1nPqRsTu4vWxY",
              holderName: "oa-manager",
              clearedAt: "2026-12-04T09:00:00.000Z",
              restoredAt: null,
              dismissedAt: null,
            },
            {
              id: "BcClear000000002",
              namespace: OA,
              name: "old-name-2",
              holderId: null,
              holderName: "oa-old",
              clearedAt: "2026-12-04T09:00:00.000Z",
              restoredAt: null,
              dismissedAt: null,
            },
          ].filter(
            (c) => !restored.includes(c.id) && !dismissed.includes(c.id),
          ),
        }),
      ),
      http.post(`*${R.busRolesClearedAcknowledge}`, async ({ request }) => {
        const b = (await request.json()) as { acknowledged: boolean };
        acked = b.acknowledged;
        return new HttpResponse(null, { status: 204 });
      }),
      http.post(`*${R.busRolesCleared}/:id`, ({ params }) => {
        restored.push(String(params.id));
        return HttpResponse.json({
          role: {
            id: "BrRestored000001",
            namespace: OA,
            name: "old-name-1",
            agentId: null,
            holderName: null,
            vacant: true,
            lastHolderName: "oa-manager",
            freedAt: "2026-12-04T09:00:00.000Z",
            setAt: "2026-12-05T08:00:00.000Z",
          },
        });
      }),
      http.delete(`*${R.busRolesCleared}/:id`, ({ params }) => {
        dismissed.push(String(params.id));
        return new HttpResponse(null, { status: 204 });
      }),
    );

    mount("/agents/roles");

    const banner = await waitFor(() => {
      const el = document.querySelector("[data-cleared-roles]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(banner.textContent).toContain(
      "Cleared 2 roles that came from session names",
    );

    // Restore first cleared role
    const restoreButtons = within(banner).getAllByRole("button", {
      name: "Restore",
    });
    fireEvent.click(restoreButtons[0] as HTMLElement);
    await waitFor(() => {
      expect(restored).toEqual(["BcClear000000001"]);
    });

    // Dismiss all acknowledges the banner
    fireEvent.click(
      within(banner).getByRole("button", { name: "Dismiss all" }),
    );
    await waitFor(() => {
      expect(acked).toBe(true);
      expect(document.querySelector("[data-cleared-roles]")).toBeNull();
    });
  });
});

describe("@ mention picker ordering (#3933)", () => {
  it("lists Roles first (live/away/vacant dot + holder in grey) and unroled Sessions second", () => {
    const liveRole: ArtifactAgent = {
      key: "role:BrLiveRole000001:abcdef0123456789abcdef0123456789",
      name: "Product",
      session: "claude-code-24e2",
      machine: "laptop",
      online: true,
      state: "online",
    };
    const awayRole: ArtifactAgent = {
      key: "role:BrAwayRole000002:abcdef0123456789abcdef0123456789",
      name: "Manager",
      session: "oa-manager",
      machine: "workstation",
      online: false,
      state: "away",
      lastActiveAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    };
    const vacantRole: ArtifactAgent = {
      key: "role:BrVacRole0000003:abcdef0123456789abcdef0123456789",
      name: "Design",
      online: false,
      state: "away",
    };
    const unroledSession: ArtifactAgent = {
      key: "agent:abcdef0123456789abcdef0123456789",
      name: "Implement HTML pin layer",
      online: true,
      state: "online",
      product: "Codex",
      machine: "Workstation",
    };

    expect(roleStatus(liveRole)).toBe("live");
    expect(roleStatus(awayRole)).toBe("away");
    expect(roleStatus(vacantRole)).toBe("vacant");

    const { container } = render(
      <MentionMenu
        id="mention-test"
        matches={[liveRole, awayRole, vacantRole, unroledSession]}
        active={0}
        onPick={vi.fn()}
      />,
    );

    const groups = [...container.querySelectorAll("fieldset")];
    expect(
      groups.map((g) => g.querySelector("legend")?.textContent?.trim()),
    ).toEqual(["Roles", "Sessions"]);

    const rolesGroup = groups[0] as HTMLElement;
    const roleOptions = within(rolesGroup).getAllByRole("option");
    expect(roleOptions).toHaveLength(3);
    expect(roleOptions[0]?.textContent).toContain("Product");
    expect(roleOptions[0]?.textContent).toContain("claude-code-24e2");
    expect(
      roleOptions[0]?.querySelector('[data-role-status="live"]'),
    ).not.toBeNull();

    expect(roleOptions[1]?.textContent).toContain("Manager");
    expect(roleOptions[1]?.textContent).toContain("oa-manager");
    expect(
      roleOptions[1]?.querySelector('[data-role-status="away"]'),
    ).not.toBeNull();

    expect(roleOptions[2]?.textContent).toContain("Design");
    expect(roleOptions[2]?.textContent).toContain(
      "vacant: saved until someone holds it",
    );
    expect(
      roleOptions[2]?.querySelector('[data-role-status="vacant"]'),
    ).not.toBeNull();

    const sessionsGroup = groups[1] as HTMLElement;
    const sessionOptions = within(sessionsGroup).getAllByRole("option");
    expect(sessionOptions).toHaveLength(1);
    expect(sessionOptions[0]?.textContent).toContain(
      "Implement HTML pin layer",
    );
  });
});
