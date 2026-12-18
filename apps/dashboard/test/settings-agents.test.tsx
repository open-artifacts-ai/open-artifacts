// #3533 slice 1: Settings › Agents. What the Agents page no longer carries is
// a page under Settings now (mockup tajqieSRhov2WcKy, Screen 2): the apps you
// let in, Projects (formerly Agents › Namespaces) and Roles and access, as
// plain sections with no inner box, plus the old links that still land here.
// The moved actions themselves (roles, links, projects) are covered in
// test/bus.test.tsx, on this page's paths.
import { type BusAgent, type Me, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { LIVE_DOWN } from "../src/bus/ui";
import { agentsLine, appsOf } from "../src/settings/agents/Apps";
import { calls, installHarness, mount, server } from "./harness";

installHarness();

const A = fixtures.busAgents;
const agentNamed = (n: string) => A.find((a) => a.name === n) as BusAgent;
const OA = "github.com/open-artifacts-ai/open-artifacts";

const withBus = (me?: (m: Me) => Me) => {
  server.use(...createHandlers({ bus: true }));
  if (me)
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          me({ ...fixtures.me, canConnect: true, busOn: true } satisfies Me),
        ),
      ),
    );
};
const capped = (m: Me): Me => ({ ...m, canConnect: false });

const section = (name: string) => screen.findByRole("region", { name });

// ---------------------------------------------------------------- units

describe("appsOf", () => {
  it("groups the roster by app: its machines, its agents, A to Z", () => {
    const apps = appsOf(A);
    expect(apps.map((a) => a.name)).toEqual([
      "Antigravity",
      "Claude Code",
      "Codex",
      "Hermes",
      "oh-my-pi",
      "OpenClaw",
      "OpenCode",
      "pi",
    ]);
    expect(apps.find((a) => a.name === "Claude Code")).toMatchObject({
      machines: ["leo-work"],
      agents: ["oa-manager"],
    });
  });

  it("one app on two machines and with two agents lists both", () => {
    const one = agentNamed("oa-manager");
    const apps = appsOf([
      one,
      { ...one, id: "BzZzZzZzZzZzZzZz", name: "pi-9", machineLabel: "home" },
    ]);
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({
      name: "Claude Code",
      machines: ["home", "leo-work"],
      agents: ["oa-manager", "pi-9"],
    });
  });

  it("agentsLine counts and names, and says so when there are none", () => {
    expect(agentsLine([])).toBe("No agents now");
    expect(agentsLine(["pi-2"])).toBe("1 agent now: pi-2");
    expect(agentsLine(["oa-manager", "pi-2"])).toBe(
      "2 agents now: oa-manager and pi-2",
    );
  });
});

// ---------------------------------------------------------------- the page

describe("Settings › Agents", () => {
  it("is a Settings tab, and the page is its three plain sections", async () => {
    withBus();
    mount("/settings/agents");
    const tabs = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      await within(tabs).findByRole("link", { name: "Agents" }),
    ).toHaveAttribute("aria-current", "page");
    expect(await section("Apps you let in")).toBeInTheDocument();
    expect(await section("Projects")).toBeInTheDocument();
    expect(await section("Who can reach your agents")).toBeInTheDocument();
  });

  it("no box inside the page: the sections are not cards", async () => {
    withBus();
    mount("/settings/agents");
    await screen.findByRole("list", { name: "Apps" });
    // The design's point: the page is not a page inside a page.
    expect(document.querySelectorAll("[data-slot=card]")).toHaveLength(0);
  });

  it("a section is an h3 under Settings' own heading", async () => {
    withBus();
    mount("/settings/agents");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
    for (const name of [
      "Apps you let in",
      "Projects",
      "Who can reach your agents",
    ])
      expect(
        await screen.findByRole("heading", { level: 3, name }),
      ).toBeInTheDocument();
  });
});

describe("Settings › Agents › Apps you let in", () => {
  it("lists each app with its mark, machines and agents now", async () => {
    withBus();
    mount("/settings/agents");
    const apps = await screen.findByRole("list", { name: "Apps" });
    const rows = within(apps).getAllByRole("listitem");
    expect(rows).toHaveLength(8);
    const cc = rows.find((r) => r.textContent?.includes("Claude Code"));
    expect(cc).toHaveTextContent("leo-work");
    expect(cc).toHaveTextContent("1 agent now: oa-manager");
    // The mark is the app's own, named for screen readers.
    expect(
      within(cc as HTMLElement).getByRole("img", { name: "Claude Code" }),
    ).toBeInTheDocument();
  });

  it("reads the roster from the same API the Agents page uses", async () => {
    withBus();
    const seen = calls("GET");
    mount("/settings/agents");
    await screen.findByRole("list", { name: "Apps" });
    expect(seen.map((c) => c.path)).toContain(R.busAgents);
  });

  it("nothing running: the empty line", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [] }),
      ),
    );
    mount("/settings/agents");
    expect(
      await screen.findByText(/No apps yet. An app shows up here/),
    ).toBeInTheDocument();
  });

  it("the roster fails: its own error, and Retry asks again", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    );
    const seen = calls("GET");
    mount("/settings/agents");
    expect(
      await screen.findByText("Couldn't load your apps."),
    ).toBeInTheDocument();
    // The other sections still stand on their own.
    expect(await section("Who can reach your agents")).toBeInTheDocument();
    const before = seen.filter((c) => c.path === R.busAgents).length;
    fireEvent.click(
      within(await section("Apps you let in")).getByRole("button", {
        name: "Retry",
      }),
    );
    await waitFor(() =>
      expect(seen.filter((c) => c.path === R.busAgents).length).toBeGreaterThan(
        before,
      ),
    );
  });

  it("live status down: the one line, not a stale list", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: false, agents: [] }),
      ),
    );
    mount("/settings/agents");
    expect(
      (await screen.findAllByText(/Live status isn't available right now/))
        .length,
    ).toBeGreaterThan(0);
  });
});

describe("Settings › Agents › Projects", () => {
  it("lists namespaces, and its rows open one on this page", async () => {
    withBus();
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Namespaces" });
    expect(
      within(t).getByRole("link", { name: "open-artifacts" }),
    ).toHaveAttribute("href", `/settings/agents?ns=${encodeURIComponent(OA)}`);
  });

  it("the old namespace deep link still opens that namespace", async () => {
    withBus();
    mount(`/settings/agents?ns=${encodeURIComponent(OA)}`);
    expect(await screen.findByText(OA)).toBeInTheDocument();
    expect(
      screen.getByText("in open-artifacts-ai · 3 agents, 2 live"),
    ).toBeInTheDocument();
  });

  it("roles' empty state and the namespaces' own are unchanged", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [], proposals: [] }),
      ),
    );
    mount("/settings/agents");
    expect(
      await screen.findByText(
        "Namespaces show up here while an agent is running in one.",
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/No roles yet. A role is a stable name/),
    ).toBeInTheDocument();
  });

  it("offers setup before the first machine connects, without role actions or an outage", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          live: true,
          needsSetup: true,
          roles: [],
          proposals: [],
        }),
      ),
    );
    mount("/settings/agents");
    const setup = await screen.findByRole("link", {
      name: "Set up connection",
    });
    expect(screen.queryByText(LIVE_DOWN)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a role" })).toBeNull();
    fireEvent.click(setup);
    expect(await screen.findByLabelText("Setup prompt")).toHaveValue(
      `Set up Open Artifacts for me: follow ${location.origin}/llms.txt`,
    );
  });

  it("still warns when the roles lookup fails even with a live, empty roster", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [] }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: false, roles: [], proposals: [] }),
      ),
    );
    mount("/settings/agents");
    expect(await screen.findByText(LIVE_DOWN)).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Set up connection" }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- old links

describe("the Agents page's old tabs still land somewhere sensible", () => {
  it("/agents/namespaces lands on Settings › Agents › Projects", async () => {
    withBus();
    const router = mount("/agents/namespaces");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/agents"),
    );
    expect(router.state.location.hash).toBe("projects");
    expect(
      await screen.findByRole("table", { name: "Namespaces" }),
    ).toBeInTheDocument();
  });

  it("/agents/namespaces?ns=… keeps the namespace it opened", async () => {
    withBus();
    const router = mount(`/agents/namespaces?ns=${encodeURIComponent(OA)}`);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/agents"),
    );
    expect(router.state.location.search).toMatchObject({ ns: OA });
    expect(await screen.findByText(OA)).toBeInTheDocument();
  });

  it("/agents/roles lands on Settings › Agents › Who can reach your agents", async () => {
    withBus();
    const router = mount("/agents/roles");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/agents"),
    );
    expect(router.state.location.hash).toBe("roles");
    expect(
      await screen.findByRole("table", { name: "Roles" }),
    ).toBeInTheDocument();
  });

  it("/agents/roles?proposal=… keeps the handover card it names (#3314)", async () => {
    withBus();
    const router = mount("/agents/roles?proposal=prop_2");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/agents"),
    );
    expect(router.state.location.search).toMatchObject({ proposal: "prop_2" });
  });

  it("the Agents page keeps its list, with no strip left to draw", async () => {
    withBus();
    mount("/agents");
    // #3533 slice 2: the page is the list and its details panel; the sections
    // it used to carry are here, in Settings › Agents.
    expect(
      await screen.findByRole("list", { name: "Agents in open-artifacts" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("complementary", { name: "Agent details" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("navigation", { name: "Agents sections" }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Share notices" })).toBeNull();
  });
});

// ---------------------------------------------------------------- gate

describe("Settings › Agents is closed to anyone the bus pages are closed to", () => {
  it("a capped member gets Not found and no bus call, and no Settings tab", async () => {
    withBus(capped);
    const seen = calls("GET");
    mount("/settings/agents");
    expect(
      await screen.findByRole("heading", { name: "Page not found" }),
    ).toBeInTheDocument();
    // Only the Machines lookup the Settings tabs make, as in bus.test.tsx.
    expect(
      seen.filter(
        (c) => c.path.startsWith("/api/v1/bus/") && c.path !== R.busMachines,
      ),
    ).toEqual([]);
    cleanup();
    mount("/settings/profile");
    const tabs = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    await within(tabs).findByRole("link", { name: "Profile" });
    expect(within(tabs).queryByRole("link", { name: "Agents" })).toBeNull();
  });
});
