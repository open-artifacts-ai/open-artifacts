// #3933 PR 2: Consolidated Agents view (Sessions, Roles, Projects), Quonfig
// flag gating (`agents.consolidated_view`), /settings/agents redirect, cleared
// roles banner, holder picker replacement warning, and @ mention picker order.
import {
  type ArtifactAgent,
  type BusAgent,
  type BusRole,
  type BusRoleProposal,
  R,
  viewerPath,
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
import { roleHolderLabel } from "../src/bus/format";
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

it("uses the Roles payload without a roster, and hides private or repeated routing names from older hubs", () => {
  const role = {
    ...fixtures.busRoles[0]!,
    name: "Product",
    holderName: "Product",
    kind: "antigravity",
    product: "Antigravity",
  };
  expect(roleHolderLabel({ ...role, sessionName: "OA Product" })).toBe(
    "OA Product",
  );
  expect(
    roleHolderLabel({ ...role, kind: undefined, awayKind: "antigravity" }),
  ).toBe("Antigravity");
  expect(roleHolderLabel(role)).toBe("Antigravity");
  expect(
    roleHolderLabel({
      ...role,
      privateSessionName: true,
      holderName: "Product-2",
    }),
  ).toBe("Antigravity");
});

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
    expect(
      within(nav).queryByRole("link", { name: "AI Apps & Tokens" }),
    ).toBeNull();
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

async function openRoleMenu(row: HTMLElement, roleName: string) {
  const trigger = within(row).getByRole("button", {
    name: `Manage ${roleName}`,
  });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  return screen.findByRole("menu");
}

function roleItems() {
  const table = document.querySelector(".agents-table .table.roles");
  if (!table) throw new Error("Missing consolidated roles table");
  return [...table.querySelectorAll<HTMLElement>(".item")];
}

describe("agents.consolidated_view: true (consolidated Agents view)", () => {
  it("removes Settings > Agents from Settings nav while keeping Connections and Machines", async () => {
    withBus(true);
    mount("/settings/connections");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(nav).findByRole("link", { name: "AI Apps & Tokens" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Workspace" }));
    await within(nav).findByRole("link", { name: "Machines" });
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

  it("Roles tab renders one consolidated table with app marks, Held by, live/away/vacant statuses, ⋯ Move/Free menu, Assign, single Add role, and warns when moving onto a session holding another role", async () => {
    withBus(true);
    const liveAgents = A.filter(
      (a) => a.state === "live" && a.namespace === OA,
    );
    const [first, second] = liveAgents as [BusAgent, BusAgent];
    const holder1 = { ...first, name: "Manager", sessionName: "OA Manager L" };
    const holder2 = {
      ...second,
      name: "Reviewer",
      sessionName: "OA Reviewer W",
    };
    const awayAgent = A.find((a) => a.state === "away") ?? {
      ...holder1,
      id: "BaAway0000000001",
      name: "away-session",
      sessionName: "OA Away",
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
        // Real production API sets BOTH vacant: true AND awayHolder: true when a holder closes.
        vacant: true,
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

    rolesFixture.splice(1, 0, {
      ...rolesFixture[3]!,
      id: "BrNew00000000005",
      name: "Research",
      namespace: "another-project",
    });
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
            holderName: body.agentId === null ? null : holder2.name,
            vacant: body.agentId === null,
            lastHolderName: body.agentId === null ? holder2.name : null,
            freedAt: body.agentId === null ? "2026-12-05T08:00:00.000Z" : null,
            setAt: "2026-12-05T08:00:00.000Z",
          },
        });
      }),
    );

    mount("/agents/roles");

    await waitFor(() => {
      expect(roleItems()).toHaveLength(5);
    });
    // No duplicate table or duplicate summary, and Requests is hidden when empty
    expect(screen.queryByText("Manage roles and requests")).toBeNull();
    expect(screen.queryByRole("region", { name: "Requests" })).toBeNull();
    // Single Add role button in toolbar
    expect(screen.getAllByRole("button", { name: /Add role/i })).toHaveLength(
      1,
    );

    const rows = roleItems();
    expect(rows[1]?.textContent).toContain("Research");
    expect(rows[1]?.textContent).toContain("another-project");

    // Status dots: live, away, vacant
    const table = document.querySelector(".agents-table .table.roles")!;
    expect(table.querySelectorAll('[data-role-status="live"]').length).toBe(2);
    expect(table.querySelectorAll('[data-role-status="away"]').length).toBe(1);
    expect(table.querySelectorAll('[data-role-status="vacant"]').length).toBe(
      2,
    );

    // Held role shows app mark + Held by <session> and ⋯ menu with Move & Free
    const managerRow = rows[0] as HTMLElement;
    expect(within(managerRow).getByText("Held by OA Manager L")).toBeTruthy();
    expect(within(managerRow).getAllByText("Manager")).toHaveLength(1);
    expect(
      within(managerRow).getByRole("img", { name: holder1.product }),
    ).toBeTruthy();
    expect(within(managerRow).getByText("open-artifacts")).toBeTruthy();
    expect(
      within(managerRow).getByRole("button", { name: "Manage Manager" }),
    ).toBeTruthy();

    // Away role (vacant: true + awayHolder: true) shows holder, away age, ⋯ menu (NOT Vacant / Assign)
    const productRow = rows[3] as HTMLElement;
    expect(
      productRow.querySelector('[data-role-status="away"]'),
    ).not.toBeNull();
    expect(productRow.textContent).toContain(
      `Held by ${awayAgent.sessionName ?? awayAgent.name}`,
    );
    expect(productRow.textContent).toMatch(/away 2\s*h/i);
    expect(productRow.textContent).not.toContain("Vacant");
    expect(
      within(productRow).getByRole("button", { name: "Manage Product" }),
    ).toBeTruthy();
    expect(
      within(productRow).queryByRole("button", { name: "Assign" }),
    ).toBeNull();

    // Vacant role shows No holder, Waiting for a session · last held by ..., Unassigned, and Assign
    const designRow = rows[4] as HTMLElement;
    expect(
      within(designRow).getByRole("button", { name: "Assign" }),
    ).toBeTruthy();
    expect(
      within(designRow).queryByRole("button", { name: "Manage Design" }),
    ).toBeNull();
    expect(within(designRow).getByText("No holder")).toBeTruthy();
    expect(within(designRow).getByText("Unassigned")).toBeTruthy();
    expect(
      within(designRow).getByText(/last held by OA Design W/i),
    ).toBeTruthy();

    // Open ⋯ -> Move on Manager and select holder2 (who already holds Reviewer)
    const moveMenu = await openRoleMenu(managerRow, "Manager");
    fireEvent.click(within(moveMenu).getByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move Manager" });
    const selectBtn = within(dialog).getByRole("combobox", { name: "Held by" });
    fireEvent.click(selectBtn);

    // Picker lists holder2 even though it already holds Reviewer
    const opt2 = await screen.findByRole("option", {
      name: new RegExp(`${holder2.sessionName}.*holds Reviewer`),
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

    // Freeing Manager via ⋯ -> Free confirms and sends agentId: null
    const updatedManagerRow = roleItems()[0] as HTMLElement;
    const freeMenu = await openRoleMenu(updatedManagerRow, "Manager");
    fireEvent.click(within(freeMenu).getByRole("menuitem", { name: "Free" }));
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

  it("shows conditional Requests section only when pending proposals exist and supports optimistic Yes/No with rollback", async () => {
    withBus(true);
    const liveAgents = A.filter(
      (a) => a.state === "live" && a.namespace === OA,
    ) as BusAgent[];
    const [first, second] = liveAgents as [BusAgent, BusAgent];
    const role: BusRole = {
      id: "BrReqRole0000001",
      namespace: OA,
      name: "Manager",
      agentId: first.id,
      holderName: first.name,
      sessionName: "Release lead",
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-14T07:00:00.000Z",
    };
    const proposal: BusRoleProposal = {
      id: "BpReq00000000001",
      action: "repoint",
      namespace: OA,
      name: "Manager",
      roleId: role.id,
      agentId: second.id,
      agentName: "Release backup",
      priorAgentId: first.id,
      priorHolderName: "Release lead",
      targetMachine: "Workstation",
      freedRole: null,
      status: "pending",
      reason: null,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 42 * 60_000).toISOString(),
      decidedAt: null,
    };
    let resolvePost!: (res: Response) => void;
    const postPromise = new Promise<Response>((r) => {
      resolvePost = r;
    });
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [first, second] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [role], proposals: [proposal] }),
      ),
      http.post(`*${R.busRoleProposal(proposal.id)}`, () => postPromise),
    );

    mount("/agents/roles");

    const reqs = await screen.findByRole("region", { name: "Requests" });
    expect(within(reqs).getByText("1")).toBeTruthy();
    expect(within(reqs).getByText(/Workstation · Expires in/)).toBeTruthy();
    const yesBtn = within(reqs).getByRole("button", {
      name: "Yes, hand it over",
    });

    // Clicking Yes optimistically hides the Requests section while POST is in flight
    fireEvent.click(yesBtn);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Requests" })).toBeNull();
    });

    // Server refusal rolls back the Requests section and surfaces the alert
    resolvePost(
      HttpResponse.json(
        {
          error: {
            code: "conflict",
            message: "Role changed",
            details: { reason: "changed" },
          },
        },
        { status: 409 },
      ),
    );
    const rolledBack = await screen.findByRole("region", { name: "Requests" });
    expect(await within(rolledBack).findByRole("alert")).toHaveTextContent(
      /changed since this was asked/i,
    );
  });

  it("strips stale holder metadata on Free/replace, keeps Filter hint accurate, cleans up canonicalized optimistic rows, and scopes rollback to roles", async () => {
    withBus(true);
    const liveAgents = A.filter(
      (a) => a.state === "live" && a.namespace === OA,
    ) as BusAgent[];
    const [first, second] = liveAgents as [BusAgent, BusAgent];
    const oldHolder: BusAgent = {
      ...first,
      name: "old-session",
      sessionName: "Old Session",
      kind: "codex",
      product: "Codex",
      machineLabel: "Studio",
      linked: true,
    };
    const bareTarget: BusAgent = {
      ...second,
      id: "BaBareTarget0001",
      name: "bare-session",
      sessionName: undefined,
      kind: "custom",
      product: undefined,
      machineLabel: "Workstation",
      linked: false,
    };
    const role: BusRole = {
      id: "BrStrip000000001",
      namespace: OA,
      name: "Design",
      agentId: oldHolder.id,
      holderName: oldHolder.name,
      sessionName: oldHolder.sessionName,
      machineLabel: "Studio",
      kind: "codex",
      product: "Codex",
      holderLinked: true,
      privateSessionName: true,
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-10T07:00:00.000Z",
    };
    const proposal: BusRoleProposal = {
      id: "BpKeepGone000001",
      action: "repoint",
      namespace: OA,
      name: "Design",
      roleId: role.id,
      agentId: bareTarget.id,
      agentName: bareTarget.name,
      priorAgentId: oldHolder.id,
      priorHolderName: oldHolder.name,
      freedRole: null,
      status: "pending",
      reason: null,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      decidedAt: null,
    };

    let releaseFree!: (res: Response) => void;
    const freeGate = new Promise<Response>((r) => {
      releaseFree = r;
    });
    let currentRoles: BusRole[] = [role];
    let currentProposals: BusRoleProposal[] = [proposal];

    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [oldHolder, bareTarget] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          live: true,
          roles: currentRoles,
          proposals: currentProposals,
        }),
      ),
      http.post(`*${R.busRoleProposal(proposal.id)}`, () => {
        currentProposals = [];
        return HttpResponse.json({
          proposal: { ...proposal, status: "refused", reason: "rejected" },
          role: null,
        });
      }),
      http.put(`*${R.busRoles}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        if (body.agentId === null) return freeGate;
        // Canonicalized name returned by server when adding a new role
        const created: BusRole = {
          id: "BrCanon000000001",
          namespace: OA,
          name: "ops-lead",
          agentId: String(body.agentId),
          holderName: bareTarget.name,
          machineLabel: bareTarget.machineLabel,
          kind: bareTarget.kind,
          vacant: false,
          lastHolderName: null,
          freedAt: null,
          setAt: "2026-12-12T07:00:00.000Z",
        };
        currentRoles = [role, created];
        return HttpResponse.json({ role: created });
      }),
    );

    mount("/agents/roles");
    await waitFor(() => expect(roleItems()).toHaveLength(1));

    // MINOR #4: Filter popover hint uses status:vacant on Roles tab
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(screen.getByText("status:vacant")).toBeTruthy();
    expect(screen.queryByText("status:queued")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close filters" }));

    // Trigger Free (stays pending until releaseFree)
    const menu = await openRoleMenu(roleItems()[0] as HTMLElement, "Design");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Free" }));
    const freeDialog = await screen.findByRole("alertdialog", {
      name: "Free Design?",
    });
    fireEvent.click(within(freeDialog).getByRole("button", { name: "Free" }));

    // While Free is in flight, row is optimistically vacant and carries no stale app/machine text
    await waitFor(() => {
      const item = roleItems()[0] as HTMLElement;
      expect(item.querySelector('[data-role-status="vacant"]')).not.toBeNull();
      expect(item.textContent).not.toContain("Studio");
      expect(item.textContent).not.toContain("Codex");
    });

    // Concurrently reject the pending Request card so proposals becomes empty
    const reqs = await screen.findByRole("region", {
      name: "Requests",
      hidden: true,
    });
    fireEvent.click(
      within(reqs).getByRole("button", { name: "No", hidden: true }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Requests", hidden: true }),
      ).toBeNull();
    });

    // Now refuse the Free PUT: roles rolls back to Design Live, but answered Request stays gone
    releaseFree(
      HttpResponse.json(
        {
          error: {
            code: "conflict",
            message: "No bus",
            details: { reason: "no_bus" },
          },
        },
        { status: 409 },
      ),
    );
    await waitFor(() => {
      expect(
        roleItems()[0]?.querySelector('[data-role-status="live"]'),
      ).not.toBeNull();
    });
    expect(
      screen.queryByRole("region", { name: "Requests", hidden: true }),
    ).toBeNull();
    fireEvent.click(within(freeDialog).getByRole("button", { name: "Cancel" }));

    // Adding a role whose name the server canonicalizes cleans up the optimistic row (no phantom duplicate)
    fireEvent.click(screen.getByRole("button", { name: "Add role" }));
    const addDialog = await screen.findByRole("dialog", { name: "Add a role" });
    fireEvent.change(within(addDialog).getByLabelText("Name"), {
      target: { value: "Ops Lead" },
    });
    fireEvent.click(
      within(addDialog).getByRole("combobox", { name: "Namespace" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "open-artifacts" }),
    );
    fireEvent.click(
      within(addDialog).getByRole("combobox", { name: "Held by" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: /bare-session/ }),
    );
    fireEvent.click(
      within(addDialog).getByRole("button", { name: "Add role" }),
    );
    await waitFor(() => {
      const names = roleItems().map(
        (el) => el.querySelector(".name")?.textContent,
      );
      expect(names).toEqual(["Design", "ops-lead"]);
    });
  });

  it("ignores stale app: and machine: filters on vacant roles with leftover metadata", async () => {
    withBus(true);
    const staleVacant: BusRole = {
      id: "BrStaleVac000001",
      namespace: OA,
      name: "Ghost",
      agentId: null,
      holderName: null,
      machineLabel: "OldHost",
      kind: "codex",
      product: "Codex",
      vacant: true,
      lastHolderName: null,
      freedAt: "2026-12-01T00:00:00.000Z",
      setAt: "2026-12-01T00:00:00.000Z",
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [staleVacant], proposals: [] }),
      ),
    );
    mount("/agents/roles?q=app:Codex");
    expect(await screen.findByText("No matches")).toBeTruthy();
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

    // Per-item Dismiss calls DELETE /api/v1/bus/roles/cleared/:id
    const dismissButtons = await waitFor(() => {
      const btns = within(banner).getAllByRole("button", { name: "Dismiss" });
      expect(btns).toHaveLength(1);
      return btns;
    });
    fireEvent.click(dismissButtons[0] as HTMLElement);
    await waitFor(() => {
      expect(dismissed).toEqual(["BcClear000000002"]);
    });

    // Banner disappears once all cleared items are handled
    await waitFor(() => {
      expect(document.querySelector("[data-cleared-roles]")).toBeNull();
    });
  });

  it("surfaces inline errors for Restore, Free, Dismiss all, and Cleared-roles GET failure", async () => {
    withBus(true);
    const liveAgent = A.find(
      (a) => a.state === "live" && a.namespace === OA,
    ) as BusAgent;
    const heldRole: BusRole = {
      id: "BrErr00000000001",
      namespace: OA,
      name: "Manager",
      agentId: liveAgent.id,
      holderName: liveAgent.name,
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-05T07:00:00.000Z",
    };

    let clearedShouldFail = true;
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [liveAgent] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [heldRole], proposals: [] }),
      ),
      http.get(`*${R.busRolesCleared}`, () => {
        if (clearedShouldFail) {
          return HttpResponse.json(
            { error: "internal", message: "cleared read failed" },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          live: true,
          acknowledged: false,
          cleared: [
            {
              id: "BcErr00000000001",
              namespace: OA,
              name: "taken-role",
              holderId: null,
              holderName: "oa-old",
              clearedAt: "2026-12-04T09:00:00.000Z",
              restoredAt: null,
              dismissedAt: null,
            },
          ],
        });
      }),
      http.post(`*${R.busRolesCleared}/:id`, () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "Role name already taken",
              details: { reason: "name_taken" },
            },
          },
          { status: 409 },
        ),
      ),
      http.put(`*${R.busRoles}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "Cannot free right now",
              details: { reason: "no_bus" },
            },
          },
          { status: 409 },
        ),
      ),
    );

    mount("/agents/roles");

    // Cleared-roles GET error shows a recoverable LoadError with Retry
    expect(
      await screen.findByText(/Couldn't load cleared roles\./i),
    ).toBeTruthy();
    clearedShouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry|try again/i }));

    const banner = await waitFor(() => {
      const el = document.querySelector("[data-cleared-roles]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // Restore failure surfaces inline error alert
    fireEvent.click(within(banner).getByRole("button", { name: "Restore" }));
    const restoreAlert = await within(banner).findByRole("alert");
    expect(restoreAlert.textContent).toContain("That name is taken");

    // Free failure keeps dialog open, rolls back row, and surfaces inline error alert
    const managerRow = roleItems()[0] as HTMLElement;
    const freeMenu = await openRoleMenu(managerRow, "Manager");
    fireEvent.click(within(freeMenu).getByRole("menuitem", { name: "Free" }));
    const freeDialog = await screen.findByRole("alertdialog", {
      name: "Free Manager?",
    });
    fireEvent.click(within(freeDialog).getByRole("button", { name: "Free" }));
    const freeAlert = await within(freeDialog).findByRole("alert");
    expect(freeAlert.textContent).toContain("Connect a machine first.");
    // Dialog remains open so the user can retry or cancel
    expect(
      screen.getByRole("alertdialog", { name: "Free Manager?" }),
    ).toBeTruthy();
    // Optimistic free rolled back on refusal
    expect(
      roleItems()[0]?.querySelector('[data-role-status="live"]'),
    ).not.toBeNull();
  });

  it("Dismiss all acknowledges the cleared-roles banner", async () => {
    withBus(true);
    let acked: unknown = null;
    server.use(
      http.get(`*${R.busRolesCleared}`, () =>
        HttpResponse.json({
          live: true,
          acknowledged: acked === true,
          cleared: [
            {
              id: "BcAck00000000001",
              namespace: OA,
              name: "old-name-ack",
              holderId: null,
              holderName: "oa-old",
              clearedAt: "2026-12-04T09:00:00.000Z",
              restoredAt: null,
              dismissedAt: null,
            },
          ],
        }),
      ),
      http.post(`*${R.busRolesClearedAcknowledge}`, async ({ request }) => {
        const b = (await request.json()) as { acknowledged: boolean };
        acked = b.acknowledged;
        return new HttpResponse(null, { status: 204 });
      }),
    );

    mount("/agents/roles");
    const banner = await waitFor(() => {
      const el = document.querySelector("[data-cleared-roles]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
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
      vacant: true,
    };
    const cappedAwayRole: ArtifactAgent = {
      key: "role:BrCapAway0000005:abcdef0123456789abcdef0123456789",
      name: "Ops",
      online: false,
      state: "away",
      vacant: false,
    };
    const privateLiveRole: ArtifactAgent = {
      key: "role:BrPrivRole000004:abcdef0123456789abcdef0123456789",
      name: "Security",
      online: true,
      state: "online",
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
    expect(roleStatus(cappedAwayRole)).toBe("away");
    expect(roleStatus(privateLiveRole)).toBe("live");

    const { container } = render(
      <MentionMenu
        id="mention-test"
        matches={[
          liveRole,
          awayRole,
          vacantRole,
          cappedAwayRole,
          privateLiveRole,
          unroledSession,
        ]}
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
    expect(roleOptions).toHaveLength(5);
    expect(roleOptions[0]?.textContent).toContain("Product");
    expect(roleOptions[0]?.textContent).toContain("claude-code-24e2");
    expect(roleOptions[0]?.textContent).toContain("(live)");
    expect(
      roleOptions[0]?.querySelector('[data-role-status="live"]'),
    ).not.toBeNull();

    expect(roleOptions[1]?.textContent).toContain("Manager");
    expect(roleOptions[1]?.textContent).toContain("oa-manager");
    expect(roleOptions[1]?.textContent).toContain("(away)");
    expect(
      roleOptions[1]?.querySelector('[data-role-status="away"]'),
    ).not.toBeNull();

    expect(roleOptions[2]?.textContent).toContain("Design");
    expect(roleOptions[2]?.textContent).toContain(
      "vacant: saved until someone holds it",
    );
    expect(roleOptions[2]?.textContent).toContain("(vacant)");
    expect(
      roleOptions[2]?.querySelector('[data-role-status="vacant"]'),
    ).not.toBeNull();

    // Away role omitted from capped hub list (vacant: false, no session/machine/lastActiveAt) must be away, NOT vacant
    expect(roleOptions[3]?.textContent).toContain("Ops");
    expect(roleOptions[3]?.textContent).toContain("away");
    expect(roleOptions[3]?.textContent).not.toContain("vacant");
    expect(roleOptions[3]?.textContent).toContain("(away)");
    expect(
      roleOptions[3]?.querySelector('[data-role-status="away"]'),
    ).not.toBeNull();

    // Live role with private routing name (session omitted) must NOT appear vacant
    expect(roleOptions[4]?.textContent).toContain("Security");
    expect(roleOptions[4]?.textContent).toContain("active session");
    expect(roleOptions[4]?.textContent).not.toContain("vacant");
    expect(roleOptions[4]?.textContent).toContain("(live)");
    expect(
      roleOptions[4]?.querySelector('[data-role-status="live"]'),
    ).not.toBeNull();
    expect(
      roleOptions[4]?.querySelector('[data-presence="on"]'),
    ).not.toBeNull();

    const sessionsGroup = groups[1] as HTMLElement;
    const sessionOptions = within(sessionsGroup).getAllByRole("option");
    expect(sessionOptions).toHaveLength(1);
    expect(sessionOptions[0]?.textContent).toContain(
      "Implement HTML pin layer",
    );
  });

  it("composer sorts unsorted roster (Roles before Sessions), navigates across groups with ArrowDown, and picks on Enter", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          matches: q === "(min-width: 960px)",
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    const owned = (
      fixtures.artifacts.find((a) => a.title === "Landing page") as {
        id: string;
      }
    ).id;
    // Intentionally unsorted: sessions BEFORE roles
    const unsortedRoster: ArtifactAgent[] = [
      {
        key: "agent:11111111111111111111111111111111",
        name: "Alpha Session",
        online: true,
        state: "online",
        product: "Codex",
        machine: "Workstation",
      },
      {
        key: "role:BrRoleNav0000001:22222222222222222222222222222222",
        name: "Zeta Role",
        session: "claude-code-24e2",
        online: true,
        state: "online",
        machine: "Laptop",
      },
    ];
    server.use(
      http.get(`*${R.artifactAgents(owned)}`, () =>
        HttpResponse.json(unsortedRoster),
      ),
      http.post(`*${R.artifactMentionCandidates(owned)}`, () =>
        HttpResponse.json({ items: [] }),
      ),
      ...createHandlers({ bus: true }),
    );

    mount(viewerPath(owned));
    const toggle = await screen.findByRole("button", { name: /^Comments/ });
    if (!screen.queryByRole("complementary", { name: "Side panel" })) {
      fireEvent.click(toggle);
    }
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    const box = await within(panel).findByRole("textbox");
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "@", selectionStart: 1 } });

    const menu = await screen.findByRole("listbox");
    const groups = [...menu.querySelectorAll("fieldset")];
    expect(
      groups.map((g) => g.querySelector("legend")?.textContent?.trim()),
    ).toEqual(["Roles", "Sessions"]);

    const options = within(menu).getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("@Zeta Role");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(options[1]?.textContent).toContain("@Alpha Session");

    // ArrowDown moves from the last role to the first session
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(options[0]).toHaveAttribute("aria-selected", "false");
    expect(options[1]).toHaveAttribute("aria-selected", "true");

    // Enter selects the session cleanly
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toHaveValue("@Alpha Session ");
  });

  it("Roles tab does not claim Live while agents query is pending or unavailable, then resolves to Away for queued holders", async () => {
    withBus(true);
    const liveAgent = A.find(
      (a) => a.state === "live" && a.namespace === OA,
    ) as BusAgent;
    const queuedAgent: BusAgent = {
      ...liveAgent,
      id: "BaQueued00000001",
      name: "queued-worker",
      state: "queued",
      running: true,
    };
    const heldRole: BusRole = {
      id: "BrHeldPending001",
      namespace: OA,
      name: "Builder",
      agentId: queuedAgent.id,
      holderName: queuedAgent.name,
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-05T07:00:00.000Z",
    };

    let resolveAgents!: (res: Response) => void;
    const pendingAgents = new Promise<Response>((resolve) => {
      resolveAgents = resolve;
    });

    server.use(
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [heldRole], proposals: [] }),
      ),
      http.get(`*${R.busAgents}`, () => pendingAgents),
    );

    mount("/agents/roles");

    const row = await waitFor(() => {
      const items = roleItems();
      expect(items).toHaveLength(1);
      return items[0] as HTMLElement;
    });
    // While /api/v1/bus/agents is pending, must NOT claim Live
    expect(row.querySelector('[data-role-status="live"]')).toBeNull();
    expect(row.querySelector('[data-role-status="checking"]')).not.toBeNull();
    expect(row.textContent).not.toContain("Live");

    // Once agents resolves with the holder queued (disconnected machine), mark Away
    resolveAgents(
      HttpResponse.json({
        live: true,
        agents: [queuedAgent],
      }),
    );

    await waitFor(() => {
      expect(
        roleItems()[0]?.querySelector('[data-role-status="away"]'),
      ).not.toBeNull();
    });
    expect(
      roleItems()[0]?.querySelector('[data-role-status="live"]'),
    ).toBeNull();
  });

  it("Roles tab does not claim Live when agents query returns unavailable", async () => {
    withBus(true);
    const heldRole: BusRole = {
      id: "BrHeldUnavail001",
      namespace: OA,
      name: "Builder",
      agentId: "BaUnknown0000001",
      holderName: "offline-or-live",
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-05T07:00:00.000Z",
    };

    server.use(
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [heldRole], proposals: [] }),
      ),
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: false, agents: [] }),
      ),
    );

    mount("/agents/roles");

    const row = await waitFor(() => {
      const items = roleItems();
      expect(items).toHaveLength(1);
      return items[0] as HTMLElement;
    });
    expect(row.querySelector('[data-role-status="live"]')).toBeNull();
    expect(row.querySelector('[data-role-status="checking"]')).not.toBeNull();
    expect(row.textContent).not.toContain("Live");
  });

  it("HolderDialog disables Move on an away role until an eligible live session is selected", async () => {
    withBus(true);
    const liveAgent = A.find(
      (a) => a.state === "live" && a.namespace === OA,
    ) as BusAgent;
    const closedAwayId = "BaClosedAway0001";
    const awayRole: BusRole = {
      id: "BrAwayMove000001",
      namespace: OA,
      name: "Product",
      agentId: closedAwayId,
      holderName: "closed-product-session",
      vacant: true,
      awayHolder: true,
      awaySince: new Date(Date.now() - 3600_000).toISOString(),
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-05T05:00:00.000Z",
    };

    const putPayloads: unknown[] = [];
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            liveAgent,
            {
              ...liveAgent,
              id: closedAwayId,
              name: "closed-product-session",
              state: "away",
              running: false,
            },
          ],
        }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [awayRole], proposals: [] }),
      ),
      http.put(`*${R.busRoles}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        putPayloads.push(body);
        return HttpResponse.json({
          role: {
            ...awayRole,
            agentId: body.agentId,
            holderName: liveAgent.name,
            vacant: false,
            awayHolder: undefined,
          },
        });
      }),
    );

    mount("/agents/roles");

    const row = await waitFor(() => {
      const items = roleItems();
      expect(items).toHaveLength(1);
      return items[0] as HTMLElement;
    });
    const moveMenu = await openRoleMenu(row, "Product");
    fireEvent.click(within(moveMenu).getByRole("menuitem", { name: "Move" }));

    const dialog = await screen.findByRole("dialog", { name: "Move Product" });
    const submitBtn = within(dialog).getByRole("button", { name: "Move" });
    // Closed away holder ID is not eligible, so Move must start disabled
    expect(submitBtn).toBeDisabled();

    // Selecting an eligible live session enables Move and submits that live session ID
    const selectBtn = within(dialog).getByRole("combobox", { name: "Held by" });
    fireEvent.click(selectBtn);
    const opt = await screen.findByRole("option", {
      name: new RegExp(liveAgent.name),
    });
    fireEvent.click(opt);

    expect(submitBtn).not.toBeDisabled();
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(putPayloads).toEqual([
        {
          namespace: OA,
          name: "Product",
          agentId: liveAgent.id,
        },
      ]);
    });
  });

  it("shows Checking instead of Live when a live agents response omits a held role holder", async () => {
    withBus(true);
    const heldRole: BusRole = {
      id: "BrOmittedHold001",
      namespace: OA,
      name: "OmittedHolderRole",
      agentId: "BaClosedBetween1",
      holderName: "recently-closed-session",
      vacant: false,
      lastHolderName: null,
      freedAt: null,
      setAt: "2026-12-05T05:00:00.000Z",
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [heldRole], proposals: [] }),
      ),
    );

    mount("/agents/roles");

    const row = await waitFor(() => {
      const items = roleItems();
      expect(items).toHaveLength(1);
      return items[0] as HTMLElement;
    });
    expect(row.querySelector('[data-role-status="checking"]')).not.toBeNull();
    expect(within(row).getByText("Checking")).toBeInTheDocument();
    expect(within(row).queryByText("Live")).toBeNull();
  });
});
