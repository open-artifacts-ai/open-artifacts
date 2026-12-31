// #1293: the bus pages: data layer, gate, Agents (sidebar), Settings ›
// Machines and the Settings › Connections rename.
import { type BusAgent, type Me, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { ApiClientError } from "../src/api/client";
import { BUS_POLL_MS, qk } from "../src/api/queries";
import { canUseBus } from "../src/bus/access";
import { dayTime, shortDate } from "../src/bus/format";
import { linkError, linkedTo } from "../src/bus/Links";
import {
  liveOn,
  machineStatus,
  machinesSummary,
  REVOKE_ONLY_LINE,
  revokeFailedLine,
  revokePartialLine,
  UPDATES_COPY,
} from "../src/bus/Machines";
import {
  buildRail,
  globalsFrom,
  globalsLine,
  inScope,
  listOf,
  parseNamespace,
  parseScope,
  scopeParam,
  shortName,
} from "../src/bus/namespaces";
import { TERMINAL_LINE } from "../src/bus/Roster";
import { CONNECTIONS_INTRO } from "../src/settings/Agents";
import { pending, roleError } from "../src/settings/agents/RolesAndAccess";
import {
  calls,
  findVisibleToast,
  installHarness,
  lastClient,
  mount,
  server,
} from "./harness";

installHarness();

const M = fixtures.busMachines;
const [work, home, old] = M as [
  (typeof M)[number],
  (typeof M)[number],
  (typeof M)[number],
];
const A = fixtures.busAgents;
const OA = "github.com/open-artifacts-ai/open-artifacts";
const agentNamed = (n: string) => A.find((a) => a.name === n) as BusAgent;

/** The bus mocks, with `me` rewriting their /me. */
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
const primary = () => screen.findByRole("navigation", { name: "Primary" });
const settingsTabs = () =>
  screen.findByRole("navigation", { name: "Settings sections" });

// ---------------------------------------------------------------- units

describe("away names on Agents", () => {
  it.each(["move", "free"])("offers %s on the held role", async (operation) => {
    withBus();
    const role = {
      ...fixtures.busRoles[0]!,
      awayHolder: true,
      vacant: true,
      awayMachine: "laptop",
      awaySince: new Date(Date.now() - 19 * 3600000).toISOString(),
    };
    const target = A.find(
      (a) =>
        a.state === "live" &&
        a.id !== role.agentId &&
        (a.namespace === role.namespace || a.global),
    )!;
    let submitted: unknown;
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents:
            operation === "free"
              ? [
                  {
                    ...target,
                    name: "OA Test-2",
                    privateSessionName: true,
                    pendingRole: submitted ? undefined : role.name,
                  },
                ]
              : [target],
        }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          live: true,
          roles: submitted ? [] : [role],
          proposals: [],
        }),
      ),
      http.post(`*${R.busRoles}`, async ({ request }) => {
        submitted = await request.json();
        return new HttpResponse(null, { status: 204 });
      }),
    );
    mount("/agents");
    const held = await screen.findByRole("region", {
      name: "Names held by away sessions",
    });
    expect(within(held).getByText(role.name)).toBeInTheDocument();
    expect(
      within(held).getByText("on the laptop · away 19 h"),
    ).toBeInTheDocument();
    if (operation === "move") {
      fireEvent.click(within(held).getByRole("button", { name: "Move to…" }));
      expect(
        within(held).getByRole("option", { name: "Codex on leo-work" }),
      ).toHaveValue(target.id);
      fireEvent.change(within(held).getByRole("combobox"), {
        target: { value: target.id },
      });
      expect(submitted).toBeUndefined();
      fireEvent.click(
        within(held).getByRole("button", { name: `Move ${role.name} here` }),
      );
    } else {
      fireEvent.click(
        within(held).getByRole("button", { name: "Free this name" }),
      );
      expect(
        within(held).getByText(
          `Free ${role.name}? It leaves the @ list. Another session can take the name without inheriting its asks or mentions.`,
        ),
      ).toBeInTheDocument();
      fireEvent.click(within(held).getByRole("button", { name: "Cancel" }));
      expect(submitted).toBeUndefined();
      fireEvent.click(
        within(held).getByRole("button", { name: "Free this name" }),
      );
      fireEvent.click(within(held).getByRole("button", { name: "Free it" }));
      expect(
        await screen.findByText(`${role.name} is free`),
      ).toBeInTheDocument();
    }
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Names held by away sessions" }),
      ).not.toBeInTheDocument(),
    );
    if (operation === "free") {
      expect(
        screen.getAllByText(`Session on ${target.machineLabel}`).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByText("OA Test-2")).not.toBeInTheDocument();
    }
    expect(submitted).toEqual({
      roleId: role.id,
      holderId: role.agentId,
      targetId: operation === "move" ? target.id : null,
    });
  });
});

describe("canUseBus", () => {
  it.each([
    [{ canConnect: true, busOn: true }, true],
    [{ canConnect: true, busOn: false }, false],
    [{ canConnect: false, busOn: true }, false],
    [{ canConnect: true }, false],
    [{ busOn: true }, false],
    [{}, false],
  ])("%j -> %s", (extra, want) => {
    expect(canUseBus({ ...fixtures.me, ...extra })).toBe(want);
  });
  it("null or undefined -> false", () => {
    expect(canUseBus(null)).toBe(false);
    expect(canUseBus(undefined)).toBe(false);
  });
});

describe("namespaces", () => {
  it("parseNamespace: github drops its host, another host keeps it, one segment is a folder", () => {
    expect(parseNamespace(OA)).toEqual({
      kind: "repo",
      ns: OA,
      owner: "open-artifacts-ai",
      repo: "open-artifacts",
    });
    expect(parseNamespace("gitlab.com/acme/tools/cli")).toMatchObject({
      owner: "gitlab.com/acme",
      repo: "tools/cli",
    });
    expect(parseNamespace("notes")).toEqual({ kind: "folder", ns: "notes" });
  });
  it("shortName: the repo, or owner/repo when another owner has that repo name", () => {
    const a = "github.com/acme/web";
    const b = "github.com/beta/web";
    expect(shortName(a, [a])).toBe("web");
    expect(shortName(a, [a, b])).toBe("acme/web");
    expect(shortName("notes", [a, "notes"])).toBe("notes");
  });
  it("buildRail: orgs A to Z with live counts, folders with their machines, global agents once under Everywhere", () => {
    const r = buildRail(A);
    expect(r.all).toEqual({ total: A.length, live: 6 });
    expect(r.orgs.map((o) => [o.owner, o.total])).toEqual([
      ["leourbina", 1],
      ["open-artifacts-ai", 4],
    ]);
    expect(
      r.orgs[1]?.namespaces.map((n) => [n.label, n.total, n.live]),
    ).toEqual([
      ["open-artifacts", 3, 2],
      ["open-bus", 1, 1],
    ]);
    const notes = r.folders.namespaces.find((n) => n.ns === "notes");
    expect(notes?.machines).toEqual(["home-desktop", "leo-work"]);
    expect(r.folders.namespaces.map((n) => n.ns)).toEqual(["notes"]);
    expect(r.global.total).toBe(1);
    // The global agent's home (open-artifacts) doesn't count it.
    expect(agentNamed("memory")).toMatchObject({ global: true, namespace: OA });
    const counted = [
      ...r.orgs.flatMap((o) => o.namespaces),
      ...r.folders.namespaces,
    ].reduce((n, x) => n + x.total, 0);
    expect(counted).toBe(A.length - 1);
  });
  it("scopes round-trip through ?in= and filter agents", () => {
    for (const s of ["org:leourbina", `ns:${OA}`, "folders", "global"])
      expect(scopeParam(parseScope(s))).toBe(s);
    expect(parseScope("org:")).toEqual({ kind: "all" });
    expect(parseScope(undefined)).toEqual({ kind: "all" });
    const pi = agentNamed("pi-2");
    expect(inScope(pi, { kind: "folders" })).toBe(true);
    expect(inScope(pi, { kind: "org", owner: "leourbina" })).toBe(false);
    const mem = agentNamed("memory");
    expect(inScope(mem, { kind: "global" })).toBe(true);
    expect(inScope(mem, { kind: "all" })).toBe(true);
    expect(inScope(mem, { kind: "ns", ns: OA })).toBe(false);
    expect(inScope(mem, { kind: "org", owner: "open-artifacts-ai" })).toBe(
      false,
    );
  });
  it("globalsLine: exact copy, singular and plural; none is empty", () => {
    expect(globalsLine(0)).toBe("");
    expect(globalsLine(1)).toBe(
      "1 global agent started here is listed under Everywhere.",
    );
    expect(globalsLine(3)).toBe(
      "3 global agents started here are listed under Everywhere.",
    );
    expect(globalsFrom(A, OA)).toBe(1);
    expect(globalsFrom(A, "notes")).toBe(0);
  });
  it("listOf joins with and", () => {
    expect(listOf(["a"])).toBe("a");
    expect(listOf(["a", "b"])).toBe("a and b");
    expect(listOf(["a", "b", "c"])).toBe("a, b and c");
  });
});

describe("format", () => {
  const now = Date.parse("2026-11-05T15:00:00");
  it("dayTime: today at a time, else a short date at a time", () => {
    expect(dayTime("2026-11-05T09:41:00", now)).toBe("today at 9:41 AM");
    expect(dayTime("2026-11-02T18:10:00", now)).toBe("Nov 2 at 6:10 PM");
  });
  it("shortDate: the year only when it isn't this one", () => {
    expect(shortDate("2026-10-21T10:00:00", now)).toBe("Oct 21");
    expect(shortDate("2025-10-21T10:00:00", now)).toBe("Oct 21, 2025");
  });
});

describe("machines helpers", () => {
  it("machineStatus: Revoked wins, then Unknown, Live, Offline", () => {
    expect(machineStatus(work)).toBe("Live");
    expect(machineStatus(home)).toBe("Offline");
    expect(machineStatus(old)).toBe("Revoked");
    expect(machineStatus({ ...work, connected: null })).toBe("Unknown");
  });
  it("liveOn: live agents on the machine; unknown is null; revoked is 0", () => {
    expect(liveOn(work, A)).toBe(
      A.filter((a) => a.machineId === work.id && a.state === "live").length,
    );
    expect(liveOn(home, A)).toBe(0);
    expect(liveOn(work, undefined)).toBeNull();
    expect(liveOn({ ...work, connected: null }, A)).toBeNull();
    expect(liveOn(old, A)).toBe(0);
  });
  it("machinesSummary counts live machines only", () => {
    expect(machinesSummary(M)).toBe("1 live");
  });
});

describe("roles helpers", () => {
  it("roleError maps each 409 reason, a 400, and anything else", () => {
    const e = (reason: string) =>
      new ApiClientError("conflict", "x", 409, { reason });
    expect(roleError(e("name_taken"))).toMatch(/taken/);
    expect(roleError(e("agent_not_open"))).toMatch(/isn't open/);
    expect(roleError(e("role_limit"))).toMatch(/most roles/);
    expect(roleError(e("no_bus"))).toBe("Connect a machine first.");
    expect(roleError(new ApiClientError("bad_request", "x", 400))).toMatch(
      /lowercase/,
    );
    expect(roleError(new Error("boom"))).toBe("That didn't save. Try again.");
  });
  it("pending: only pending proposals whose card can still be answered", () => {
    const p = fixtures
      .busRoleProposals[0] as (typeof fixtures.busRoleProposals)[number];
    const now = Date.parse(p.createdAt);
    expect(pending([p], now)).toHaveLength(1);
    expect(pending([p], Date.parse(p.expiresAt) + 1)).toHaveLength(0);
    expect(pending([{ ...p, status: "applied" }], now)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- gate

const guest = (m: Me): Me => ({
  ...m,
  canConnect: false,
  user: { ...m.user, role: "guest" },
});
const capped = (m: Me): Me => ({ ...m, canConnect: false });

describe("gate: nothing unless canConnect and busOn (capped: revoke-only Machines)", () => {
  const denied: [string, ((m: Me) => Me) | null][] = [
    ["bus off (default mocks)", null],
    ["busOn false", (m) => ({ ...m, busOn: false })],
    [
      "older server (neither field)",
      ({ canConnect: _c, busOn: _b, ...m }) => m,
    ],
  ];
  for (const path of [
    "/agents",
    "/agents/roles",
    "/agents/namespaces",
    "/settings/machines",
  ])
    it(`a guest: ${path} is Not found and asks nothing of the bus`, async () => {
      withBus(guest);
      const seen = calls("GET");
      mount(path);
      expect(
        await screen.findByRole("heading", { name: "Page not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
      expect(screen.queryByRole("link", { name: "Machines" })).toBeNull();
      expect(seen.filter((c) => c.path.startsWith("/api/v1/bus/"))).toEqual([]);
    });

  for (const path of ["/agents", "/agents/roles", "/agents/namespaces"])
    it(`a capped member: ${path} is Not found and asks nothing of the bus`, async () => {
      withBus(capped);
      const seen = calls("GET");
      mount(path);
      expect(
        await screen.findByRole("heading", { name: "Page not found" }),
      ).toBeInTheDocument();
      const nav = await primary();
      expect(within(nav).queryByRole("link", { name: "Agents" })).toBeNull();
      expect(
        seen.filter(
          (c) => c.path.startsWith("/api/v1/bus/") && c.path !== R.busMachines,
        ),
      ).toEqual([]);
    });

  it("a capped member with no machine left: no Machines tab, and Not found", async () => {
    withBus(capped);
    server.use(
      http.get(`*${R.busMachines}`, () =>
        HttpResponse.json({ machines: [old] }),
      ),
    );
    mount("/settings/machines");
    expect(
      await screen.findByRole("heading", { name: "Page not found" }),
    ).toBeInTheDocument();
    const tabs = await settingsTabs();
    expect(screen.getByRole("link", { name: "Account" })).toBeVisible();
    expect(within(tabs).queryByRole("link", { name: "Machines" })).toBeNull();
  });

  for (const [name, me] of denied) {
    for (const path of [
      "/agents",
      "/agents/roles",
      "/agents/namespaces",
      "/settings/machines",
    ])
      it(`${name}: ${path} is Not found and asks nothing of the bus`, async () => {
        if (me) withBus(me);
        const seen = calls("GET");
        mount(path);
        expect(
          await screen.findByRole("heading", { name: "Page not found" }),
        ).toBeInTheDocument();
        const nav = await primary();
        expect(within(nav).queryByRole("link", { name: "Agents" })).toBeNull();
        expect(screen.queryByRole("link", { name: "Machines" })).toBeNull();
        expect(seen.filter((c) => c.path.startsWith("/api/v1/bus/"))).toEqual(
          [],
        );
      });
    it(`${name}: no Machines tab in Settings`, async () => {
      if (me) withBus(me);
      mount("/settings/profile");
      const tabs = await settingsTabs();
      expect(
        await within(tabs).findByRole("link", { name: "Profile" }),
      ).toBeInTheDocument();
      expect(within(tabs).queryByRole("link", { name: "Machines" })).toBeNull();
    });
  }

  it("allowed: an Agents sidebar link, and Settings' Agents then Machines in Workspace", async () => {
    withBus();
    mount("/settings/machines");
    const nav = await primary();
    const agentsLink = await within(nav).findByRole("link", { name: "Agents" });
    expect(agentsLink).toHaveAttribute("href", "/agents");
    // Design's icon: Lucide "radio" at 16px with a 1.5px stroke.
    const svg = agentsLink.querySelector("svg.lucide-radio");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("width", "16");
    expect(within(nav).queryByRole("link", { name: "Machines" })).toBeNull();
    const tabs = await settingsTabs();
    await within(tabs).findByRole("link", { name: "Machines" });
    const names = within(tabs)
      .getAllByRole("link")
      .map((l) => l.textContent);
    // #3533: Machines follows Agents in Workspace.
    expect(names).not.toContain("AI Apps & Tokens");
    expect(names.indexOf("Machines")).toBe(names.indexOf("Agents") + 1);
    expect(within(tabs).getByRole("link", { name: "Agents" })).toHaveAttribute(
      "href",
      "/settings/agents",
    );
    expect(
      within(tabs).getByRole("link", { name: "Machines" }),
    ).toHaveAttribute("href", "/settings/machines");
  });
});

// ---------------------------------------------------------------- Connections

describe("Settings › Connections (formerly Agents)", () => {
  it("is the tab's name, with Design's intro line", async () => {
    mount("/settings/connections");
    const tabs = await settingsTabs();
    expect(
      await within(tabs).findByRole("link", { name: "AI Apps & Tokens" }),
    ).toHaveAttribute("aria-current", "page");
    // The old #1293 redirect is gone: the Settings tab named Agents is a page.
    expect(await screen.findByText(CONNECTIONS_INTRO)).toBeInTheDocument();
    expect(CONNECTIONS_INTRO).toBe(
      "Connect an agent, and see the apps and tokens that act as you. Revoke any you don't recognize.",
    );
  });
  it("the tokens the old /settings/agents link went to are still one tab away", async () => {
    withBus();
    mount("/settings/connections");
    expect(
      await screen.findByRole("heading", { name: "Personal access tokens" }),
    ).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- Machines

describe("Settings › Machines", () => {
  const table = () => screen.findByRole("table", { name: "Your machines" });
  const n = liveOn(work, A) as number;

  it("lists machines: status, live agents, Last used (Never), revoked rows with a date and no Revoke", async () => {
    withBus();
    mount("/settings/machines");
    const rows = () =>
      within(screen.getByRole("table", { name: "Your machines" }))
        .getAllByRole("row")
        .slice(1);
    await table();
    await waitFor(() =>
      expect(rows()[0]).toHaveTextContent(`${work.label}Live${n}`),
    );
    expect(rows()[1]).toHaveTextContent(`${home.label}OfflineNoneNever`);
    expect(rows()[2]).toHaveTextContent(/old-laptopRevoked \w+ \d+/);
    expect(
      screen.queryByRole("button", { name: `Revoke ${old.label}` }),
    ).toBeNull();
    expect(screen.getByText("1 live")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Connect a machine" }),
    ).toHaveAttribute("href", "/bus/approve");
  });

  // #2552: the owner's Updates card. The read carries `updatesPaused` for the
  // owner only, so a read without it is a member's.
  describe("Updates (#2552)", () => {
    const sw = () => screen.findByRole("switch", { name: "Pause updates" });

    it("owner: sees the card and the OFF help; a member's read has no card", async () => {
      withBus();
      mount("/settings/machines");
      const s = await sw();
      expect(s).toHaveAttribute("aria-checked", "false");
      expect(
        screen.getByRole("heading", { name: UPDATES_COPY.title }),
      ).toBeInTheDocument();
      expect(screen.getByText(UPDATES_COPY.off)).toBeInTheDocument();
    });

    it("non-owner: no card", async () => {
      withBus();
      server.use(
        http.get(`*${R.busMachines}`, () =>
          HttpResponse.json({ machines: fixtures.busMachines }),
        ),
      );
      mount("/settings/machines");
      await table();
      expect(
        screen.queryByRole("switch", { name: "Pause updates" }),
      ).toBeNull();
      expect(
        screen.queryByRole("heading", { name: UPDATES_COPY.title }),
      ).toBeNull();
    });

    it("toggling sends {paused:true} then {paused:false}, and shows each help", async () => {
      withBus();
      const sent = calls("PUT");
      mount("/settings/machines");
      const s = await sw();
      fireEvent.click(s);
      await waitFor(() => expect(s).toHaveAttribute("aria-checked", "true"));
      expect(screen.getByText(UPDATES_COPY.on)).toBeInTheDocument();
      await waitFor(() => expect(s).toBeEnabled());
      fireEvent.click(s);
      await waitFor(() => expect(s).toHaveAttribute("aria-checked", "false"));
      await waitFor(() =>
        expect(
          sent.filter((c) => c.path === R.busUpdatesPaused).map((c) => c.body),
        ).toEqual([{ paused: true }, { paused: false }]),
      );
      expect(screen.getByText(UPDATES_COPY.off)).toBeInTheDocument();
    });

    it("is disabled while saving, and a failed PUT rolls back with the error toast", async () => {
      withBus();
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      server.use(
        http.put(`*${R.busUpdatesPaused}`, async () => {
          await gate;
          return HttpResponse.json(
            {
              error: {
                code: "forbidden",
                message: "Only the owner can do that.",
              },
            },
            { status: 403 },
          );
        }),
      );
      mount("/settings/machines");
      const s = await sw();
      fireEvent.click(s);
      await waitFor(() => expect(s).toHaveAttribute("aria-checked", "true"));
      expect(s).toBeDisabled();
      release();
      await findVisibleToast("Only the owner can do that.");
      await waitFor(() => expect(s).toHaveAttribute("aria-checked", "false"));
      await waitFor(() => expect(s).toBeEnabled());
    });
  });

  it("polls every BUS_POLL_MS", async () => {
    withBus();
    mount("/settings/machines");
    await table();
    const q = lastClient.getQueryCache().find({ queryKey: qk.busMachines });
    expect(BUS_POLL_MS).toBe(10_000);
    const opts = q?.options as { refetchInterval?: unknown } | undefined;
    expect(opts?.refetchInterval).toBe(BUS_POLL_MS);
  });

  it("Revoke: the dialog names its live agents; Revoke sends DELETE, toasts, and the row reloads revoked", async () => {
    withBus();
    const sent = calls("DELETE");
    mount("/settings/machines");
    const t = await table();
    await waitFor(() =>
      expect(within(t).getAllByRole("row")[1]).toHaveTextContent(
        `${work.label}Live${n}`,
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: `Revoke ${work.label}` }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(`Revoke "${work.label}"?`);
    expect(dialog).toHaveTextContent(
      `Its connection closes at once and its ${n} live agents leave the list. Messages to them are refused. This can't be undone.`,
    );
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(sent.map((c) => c.path)).toEqual([R.busMachine(work.id)]),
    );
    await findVisibleToast(`${work.label} revoked.`);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: `Revoke ${work.label}` }),
      ).toBeNull(),
    );
  });

  /** DELETE answers 500; `revokes` says whether it revoked first (the list then shows it).
      #1453: the partial case is the server's own code (revoke_not_closed, 503). */
  const failingRevoke = (revokes: boolean) => {
    const rows = M.map((m) => ({ ...m }));
    server.use(
      http.get(`*${R.busMachines}`, () =>
        HttpResponse.json({ machines: rows }),
      ),
      http.delete(`*${R.busMachines}/:id`, ({ params }) => {
        const row = rows.find((m) => m.id === params.id);
        if (revokes && row) {
          row.revokedAt = new Date().toISOString();
          row.connected = false;
        }
        return HttpResponse.json(
          {
            error: {
              code: revokes ? "revoke_not_closed" : "internal",
              message: revokes
                ? "The machine is revoked, but its connection could not be closed yet. Try again."
                : "Internal error",
            },
          },
          { status: revokes ? 503 : 500 },
        );
      }),
    );
  };
  const revokeWork = async () => {
    mount("/settings/machines");
    await table();
    fireEvent.click(
      await screen.findByRole("button", { name: `Revoke ${work.label}` }),
    );
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Revoke",
      }),
    );
  };

  const MAYBE = `${work.label} may not be revoked yet, and its connection may still be open. Try again.`;

  it("the failed-revoke copy: Design's line, and the partial line", () => {
    expect(revokeFailedLine("leo-work")).toBe(
      "leo-work may not be revoked yet, and its connection may still be open. Try again.",
    );
    expect(revokePartialLine("leo-work")).toBe(
      "leo-work is revoked and can't reconnect, but its open connection didn't close. Try again to close it.",
    );
  });

  it("revoke_not_closed: the partial alert straight from the code, and Try again reopens the dialog", async () => {
    withBus();
    failingRevoke(true);
    await revokeWork();
    expect(
      await screen.findByText(revokePartialLine(work.label)),
    ).toBeInTheDocument();
    expect(screen.queryByText(MAYBE)).toBeNull();
    expect(
      screen.queryByRole("button", { name: `Revoke ${work.label}` }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      `Revoke "${work.label}"?`,
    );
  });

  it("a 500 that revoked nothing: Design's notice with Try again, never 'is revoked'", async () => {
    withBus();
    failingRevoke(false);
    await revokeWork();
    expect(await screen.findByText(MAYBE)).toBeInTheDocument();
    expect(screen.queryByText(/is revoked and can't reconnect/)).toBeNull();
    expect(
      within(screen.getByRole("table", { name: "Your machines" })).getAllByRole(
        "row",
      )[1],
    ).toHaveTextContent(`${work.label}Live`);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      `Revoke "${work.label}"?`,
    );
  });

  it("a 4xx revoke that revoked nothing: the same notice, no toast", async () => {
    withBus();
    server.use(
      http.delete(`*${R.busMachines}/:id`, () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
    await revokeWork();
    expect(await screen.findByText(MAYBE)).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't revoke/)).toBeNull();
  });

  it("a capped member: revoke-only, with the capped line, no Connect, no live agents, and no agents request", async () => {
    withBus(capped);
    const seen = calls("GET");
    const sent = calls("DELETE");
    mount("/settings/machines");
    const t = await table();
    expect(screen.getByText(REVOKE_ONLY_LINE)).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Connect a machine" }),
    ).toBeNull();
    expect(
      within(t)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).not.toContain("Live agents");
    const tabs = await settingsTabs();
    expect(
      await within(tabs).findByRole("link", { name: "Machines" }),
    ).toHaveAttribute("aria-current", "page");
    fireEvent.click(
      screen.getByRole("button", { name: `Revoke ${work.label}` }),
    );
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Revoke",
      }),
    );
    await waitFor(() =>
      expect(sent.map((c) => c.path)).toEqual([R.busMachine(work.id)]),
    );
    await findVisibleToast(`${work.label} revoked.`);
    expect(seen.some((c) => c.path === R.busAgents)).toBe(false);
  });

  it("live status unknown: the warning, Unknown, and a dash for live agents", async () => {
    withBus();
    server.use(
      http.get(`*${R.busMachines}`, () =>
        HttpResponse.json({ machines: [{ ...work, connected: null }] }),
      ),
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ agents: [], live: false }),
      ),
    );
    mount("/settings/machines");
    expect(
      await screen.findByText(
        "Live status isn't available right now. Reload to try again.",
      ),
    ).toBeInTheDocument();
    const row = within(await table()).getAllByRole("row")[1] as HTMLElement;
    expect(row).toHaveTextContent(`${work.label}Unknown—`);
  });

  it("empty: No machines yet, with the connect steps", async () => {
    withBus();
    server.use(
      http.get(`*${R.busMachines}`, () => HttpResponse.json({ machines: [] })),
    );
    mount("/settings/machines");
    expect(await screen.findByText("No machines yet")).toBeInTheDocument();
    // Design's line, exactly; nothing comes before it, so no leading "Or".
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === "LI" &&
          el.textContent ===
            `Ask any AI agent to set up the Open Artifacts bus client and connect it to ${location.host}.`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/oa-bus|say yes when it asks/)).toBeNull();
    expect(screen.getByRole("link", { name: "Enter a code" })).toHaveAttribute(
      "href",
      "/bus/approve",
    );
    expect(
      screen.queryByRole("link", { name: "Connect a machine" }),
    ).toBeNull();
  });

  it("a failed load: the error with Retry, which asks again", async () => {
    withBus();
    let calls = 0;
    server.use(
      http.get(`*${R.busMachines}`, () => {
        calls++;
        return HttpResponse.json(
          { error: { code: "internal", message: "boom" } },
          { status: 500 },
        );
      }),
    );
    mount("/settings/machines");
    expect(
      await screen.findByText("Couldn't load your machines."),
    ).toBeInTheDocument();
    const before = calls;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls).toBeGreaterThan(before));
  });
});

// ---------------------------------------------------------------- Agents

// #3533 slice 2: Leo's "List plus a side panel". The list is full width and
// one line per agent; clicking one opens its details on the right (a phone
// stacks the panel under the list, and waits for the click).
describe("Agents › the list", () => {
  const rowEls = () => [
    ...document.querySelectorAll<HTMLElement>("[data-agent-row]"),
  ];
  const rowTexts = () => rowEls().map((r) => r.textContent ?? "");
  /** The row that carries `name`, once the list has drawn. */
  const rowOf = async (name: string) => {
    await waitFor(() => {
      if (!rowEls().some((r) => r.textContent?.includes(name)))
        throw new Error(`no row for ${name}`);
    });
    return rowEls().find((r) => r.textContent?.includes(name)) as HTMLElement;
  };
  const panel = () =>
    screen.findByRole("complementary", { name: "Agent details" });
  const listOf = (project: string) =>
    screen.findByRole("list", { name: `Agents in ${project}` });
  /** The filter chips, not the rail: both start with "All". */
  const chips = () => screen.getByRole("group", { name: "Filter agents" });

  it("one page: the title on the page itself, no tabs, no box, no rail", async () => {
    withBus();
    mount("/agents");
    await listOf("open-artifacts");
    expect(
      screen.getByRole("heading", { level: 1, name: "Agents" }),
    ).toBeInTheDocument();
    // Nothing of the tabbed, page-inside-a-page layout is left.
    expect(
      screen.queryByRole("navigation", { name: "Agents sections" }),
    ).toBeNull();
    expect(document.querySelector("[role=tablist]")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      screen.queryByRole("complementary", { name: "Namespaces" }),
    ).toBeNull();
  });

  it("groups the rows by project, with the app, the machine and the status", async () => {
    withBus();
    mount("/agents");
    const oa = await listOf("open-artifacts");
    expect(within(oa).getAllByRole("listitem")).toHaveLength(4);
    const m = agentNamed("oa-manager");
    const row = await rowOf("oa-manager");
    for (const word of ["oa-manager", "Claude Code", m.machineLabel, "Live"])
      expect(row).toHaveTextContent(word);
    // Projects A to Z, and each group says how many agents it holds now.
    const groups = [
      ...document.querySelectorAll("ul[aria-label^='Agents in ']"),
    ];
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([
      "Agents in jobs-paris",
      "Agents in notes",
      "Agents in open-artifacts",
      "Agents in open-bus",
    ]);
    expect(screen.getByText("4 agents now")).toBeInTheDocument();
    expect(
      screen.getByText("Live agents receive at once.", { exact: false }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        `"Waiting for your OK" shows for Claude Code only. Antigravity and Codex can't report it yet.`,
      ),
    ).toBeInTheDocument();
  });

  it("with the rail the app and machine sit under the name, not in columns", async () => {
    withBus();
    mount("/agents");
    await listOf("open-artifacts");
    const row = await rowOf("oa-manager");
    // The rail takes the width the App and Machine columns had, so the row
    // keeps the facts under the name at every width (#3533 option C).
    const facts = within(row)
      .getAllByText("leo-work", { exact: false })
      .find((el) => (el.textContent ?? "").includes("·"));
    expect(facts?.closest("span")).not.toHaveClass("min-[700px]:hidden");
  });

  it("with no rail, a phone keeps the facts under the name and a wide row does not", async () => {
    withBus();
    const m = agentNamed("oa-manager");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [m] }),
      ),
    );
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(1));
    const row = rowEls()[0] as HTMLElement;
    // The app shows as a mark in the row and in its own column, as before.
    expect(
      within(row).getAllByRole("img", { name: "Claude Code" }),
    ).toHaveLength(2);
    const facts = within(row)
      .getAllByText("leo-work", { exact: false })
      .find((el) => (el.textContent ?? "").includes("·"));
    expect(facts?.closest("span")).toHaveClass("min-[700px]:hidden");
  });

  it("search and the status chips narrow the list; clearing them brings every agent back", async () => {
    withBus();
    mount("/agents");
    await listOf("open-artifacts");
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    const search = () =>
      screen.getByRole("searchbox", { name: "Find an agent" });
    fireEvent.change(search(), { target: { value: "bus" } });
    await waitFor(() => expect(rowEls()).toHaveLength(1));
    expect(rowEls()[0]).toHaveTextContent("bus-lead");
    fireEvent.change(search(), { target: { value: "" } });
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    // The Queued chip keeps only the agents whose machine isn't connected.
    fireEvent.click(within(chips()).getByRole("button", { name: /^Queued/ }));
    expect(
      rowEls()
        .map((r) => r.getAttribute("data-agent-row"))
        .sort(),
    ).toEqual(
      A.filter((a) => a.state === "queued")
        .map((a) => a.id)
        .sort(),
    );
    // Nothing matches: a plain line, not an empty page.
    fireEvent.click(within(chips()).getByRole("button", { name: /^All/ }));
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    fireEvent.change(search(), { target: { value: "nothing like this" } });
    expect(
      screen.getByText("No agent matches. Clear the search or pick All."),
    ).toBeInTheDocument();
  });

  it("with no rail the chip row still lists every app and every machine", async () => {
    withBus();
    // One project, one machine, one app: nothing for a rail to group, so the
    // chip row carries the app and the machine as it did before option C.
    const one = A.map((a) => ({
      ...a,
      namespace: OA,
      machineLabel: "leo-work",
      kind: "claude-code",
      product: "Claude Code",
    }));
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: one }),
      ),
    );
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    expect(
      within(chips()).getByRole("button", { name: "Claude Code8" }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(chips()).getByRole("button", { name: "Claude Code8" }),
    );
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    expect(
      within(chips()).getByRole("button", { name: "leo-work8" }),
    ).toBeInTheDocument();
  });

  it("the first agent is picked on a wide screen, so the panel is never empty", async () => {
    withBus();
    mount("/agents");
    const p = await panel();
    // Groups run A to Z: the first row is jobs-paris's, not open-artifacts'.
    expect(p).toHaveTextContent("claw");
    expect(await rowOf("claw")).toHaveAttribute("aria-pressed", "true");
  });

  it("clicking an agent shows its details, with no actions on it", async () => {
    withBus();
    const started = {
      ...agentNamed("oa-manager"),
      startedAt: "2026-01-03T08:10:00.000Z",
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [started, ...A.filter((a) => a.id !== started.id)],
        }),
      ),
    );
    mount("/agents");
    fireEvent.click(await screen.findByRole("button", { name: /oa-manager/ }));
    const p = await panel();
    expect(p).toHaveTextContent("oa-manager");
    expect(p).toHaveTextContent("AppClaude Code");
    expect(p).toHaveTextContent(`Machine${started.machineLabel}`);
    // #3533 option C: the short folder, and the path the bus records under it.
    expect(p).toHaveTextContent("Folderopen-artifacts-ai/open-artifacts");
    expect(p).toHaveTextContent(OA);
    expect(p).toHaveTextContent("Projectopen-artifacts");
    expect(p).toHaveTextContent("Started");
    expect(p).toHaveTextContent(started.statusLabel as string);
    expect(p).toHaveTextContent("RoleNone.");
    expect(
      within(p).getByRole("link", { name: "Give a role" }),
    ).toHaveAttribute("href", "/settings/agents#roles");
    // Details only: Message, Rename and Stop are out of this slice by Leo's
    // pick ("drop", 2026-12-04), and come back when the bus has the routes.
    // Asserted by name, so putting one back is a deliberate change.
    for (const name of ["Message", "Rename", "Stop"])
      expect(within(p).queryByRole("button", { name })).toBeNull();
    expect(
      within(p).queryByRole("group", { name: "Agent actions" }),
    ).toBeNull();
    // The app it runs is still one link away (Settings › Agents › Apps).
    expect(
      within(p).getByRole("link", { name: "See the app" }),
    ).toHaveAttribute("href", "/settings/agents#apps");
    // The row is marked as the one the panel shows.
    expect(await rowOf("oa-manager")).toHaveAttribute("aria-pressed", "true");
    // Closing it leaves the panel with its resting line, not a stale agent.
    fireEvent.click(
      within(p).getByRole("button", { name: "Close the agent details" }),
    );
    expect(await panel()).toHaveTextContent(
      "Pick an agent to see its details.",
    );
  });

  it("a phone: no panel until an agent is clicked, then it stacks under the list", async () => {
    withBus();
    const restore = onPhone();
    try {
      mount("/agents");
      await listOf("open-artifacts");
      expect(
        screen.queryByRole("complementary", { name: "Agent details" }),
      ).toBeNull();
      fireEvent.click(await rowOf("oa-design"));
      const p = await panel();
      expect(p).toHaveTextContent("oa-design");
      // Stacked: the panel comes after the list, and above the legends.
      const list = await listOf("open-artifacts");
      expect(
        list.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("the role shows on its holder's row, and a private routing name stays hidden", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            { ...A[0], name: "Lead-2", role: "Lead", privateSessionName: true },
          ],
        }),
      ),
    );
    mount("/agents");
    expect(await rowOf("Lead")).toHaveTextContent("Lead");
    expect(screen.queryByText("Lead-2")).toBeNull();
  });

  it("each agent shows its app with a named mark, for every kind (agy S6)", async () => {
    withBus();
    const kinds: [string, string | undefined][] = [
      ["claude-code", "Claude Code"],
      ["codex", "Codex"],
      ["opencode", "OpenCode"],
      ["pi", "pi"],
      ["omp", "oh-my-pi"],
      ["hermes", "Hermes"],
      ["openclaw", "OpenClaw"],
      ["antigravity", "Antigravity"],
      ["kiro", undefined],
    ];
    const { product: _, ...base } = A[0] as BusAgent;
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: kinds.map(([kind, product], i) => ({
            ...base,
            id: `BaZ${i}nPqRsTu4vWxY`,
            name: `agent-${kind}`,
            namespace: "one-project",
            kind,
            ...(product ? { product } : {}),
          })),
        }),
      ),
    );
    mount("/agents");
    const t = await listOf("one-project");
    const rows = within(t).getAllByRole("listitem");
    expect(rows).toHaveLength(kinds.length);
    kinds.forEach(([kind, product]) => {
      const row = rows.find((r) =>
        (r.textContent ?? "").includes(`agent-${kind}`),
      ) as HTMLElement;
      const app = product ?? kind;
      // Narrow, the app sits under the name; wide, in the App column. Same mark.
      expect(
        within(row).getAllByRole("img", { name: app }).length,
      ).toBeGreaterThan(0);
      expect(row).toHaveTextContent(`agent-${kind}`);
      expect(row).toHaveTextContent(app);
    });
    // Colour marks are images; text-colour marks are masks in currentColor.
    const img = (name: string) =>
      within(t).getAllByRole("img", { name })[0] as HTMLElement;
    expect(img("Claude Code").tagName).toBe("IMG");
    expect(img("Hermes").getAttribute("src")).toMatch(
      /^data:image\/png;base64,/,
    );
    for (const n of ["Codex", "OpenCode", "Antigravity", "kiro", "oh-my-pi"])
      expect(img(n).tagName, n).toBe("SPAN");
    // A kind with no mark of its own: a tile of its first letter, not the plain tile.
    expect(img("kiro").style.maskImage).toContain(
      encodeURIComponent(">K</text>"),
    );
    // oh-my-pi: its own tile, a bold "o" ring drawn with shapes, no text (#3138).
    const omp = img("oh-my-pi").style.maskImage;
    expect(omp).toContain(encodeURIComponent('<mask id="omp">'));
    expect(omp).toContain(
      encodeURIComponent('<circle cx="12" cy="12" r="3.2" fill="#fff"/>'),
    );
    expect(omp).not.toContain(encodeURIComponent("<text"));
    // Nothing loads from outside the page.
    for (const el of within(t).getAllByRole("img"))
      expect(el.getAttribute("src") ?? "data:").toMatch(/^data:/);
  });

  it("an Antigravity session found before its first message reads Starting, and says nothing (agy S2b)", async () => {
    withBus();
    const m = agentNamed("oa-manager");
    const starting: BusAgent = {
      ...m,
      id: "BaS9nPqRsTu4vWxY",
      name: "agy",
      kind: "antigravity",
      product: "Antigravity",
      status: "idle",
      statusLabel: "starting",
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          agents: [starting, m],
          live: true,
          droppedNotices: 0,
        }),
      ),
    );
    mount("/agents");
    expect(await rowOf("agy")).toHaveTextContent(/Starting/);
    expect(await rowOf("agy")).not.toHaveTextContent("starting");
    // Its own words, when it has any, are the panel's "Says" line.
    fireEvent.click(await rowOf("oa-manager"));
    expect(await panel()).toHaveTextContent(m.statusLabel as string);
    fireEvent.click(await rowOf("agy"));
    expect(await panel()).not.toHaveTextContent("Says");
  });

  it("two sessions with one name on one machine: told apart by folder and start time", async () => {
    withBus();
    const base = agentNamed("oa-design");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            { ...base, id: "BaD1", startedAt: "2026-01-03T07:55:00.000Z" },
            {
              ...base,
              id: "BaD2",
              namespace: "github.com/open-artifacts-ai/open-artifacts-wt-1861",
              startedAt: "2026-01-03T09:12:00.000Z",
            },
          ],
        }),
      ),
    );
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(2));
    const rows = rowEls().map((r) => r.textContent ?? "");
    expect(rows).toHaveLength(2);
    // Same name, same machine: the folder and the start time tell them apart.
    expect(rows[0]).toContain("open-artifacts-ai/open-artifacts · started");
    expect(rows[1]).toContain("open-artifacts-wt-1861 · started");
    // No silent "-2" anywhere (#3143 pick 5).
    expect(rows.join(" ")).not.toContain("oa-design-2");
  });

  it("a permission wait and an away session read as themselves, never as Live", async () => {
    withBus();
    const m = agentNamed("oa-manager");
    const waited: BusAgent = {
      ...m,
      id: "BaW1",
      name: "oa-wait",
      waiting: {
        kind: "permission",
        label: "run a command",
        since: "2026-01-03T09:55:00.000Z",
      },
    };
    const away: BusAgent = {
      ...m,
      id: "BaW2",
      name: "oa-away",
      state: "away",
      running: false,
      since: new Date(Date.now() - 3 * 3600000).toISOString(),
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [waited, away] }),
      ),
    );
    mount("/agents");
    expect(await rowOf("oa-wait")).toHaveTextContent(
      "Waiting for your OK (run a command)",
    );
    expect(await rowOf("oa-away")).toHaveTextContent("Away 3 h");
    // Neither one reads as Live, and the chips agree.
    for (const row of rowEls()) expect(row).not.toHaveTextContent(/Live/);
  });

  it("unnamed sessions wait behind a toggle until you ask for them", async () => {
    withBus();
    const m = agentNamed("oa-manager");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [m, { ...m, id: "BaU1", name: "pi-9", unnamed: true }],
        }),
      ),
    );
    mount("/agents");
    const toggle = await screen.findByRole("button", {
      name: "1 has no name yet · Show",
    });
    expect(screen.queryByText("pi-9")).toBeNull();
    fireEvent.click(toggle);
    const unnamed = await screen.findByRole("list", {
      name: "Agents not named yet",
    });
    expect(unnamed).toHaveTextContent("pi-9");
    expect(unnamed).toHaveTextContent("not named yet");
    // Calm, not italic: the row is an ordinary row with a quiet name.
    const named = within(unnamed).getByText("pi-9");
    expect(named).not.toHaveClass("italic");
    fireEvent.click(
      within(unnamed.closest("div") as HTMLElement).getByRole("button", {
        name: "1 has no name yet · Hide",
      }),
    );
    expect(screen.queryByText("pi-9")).toBeNull();
  });

  it("?in= from a project's 'See its agents' scopes the list, with a chip that clears it", async () => {
    withBus();
    mount(`/agents?in=${encodeURIComponent(`ns:${OA}`)}`);
    await waitFor(() => expect(rowEls()).toHaveLength(3));
    expect(rowTexts().join(" ")).not.toContain("memory");
    expect(
      screen.getByText(
        "1 global agent started here is listed under Everywhere.",
      ),
    ).toBeInTheDocument();
    // The scope chip: its × is decoration, so the name is just the project.
    fireEvent.click(screen.getByRole("button", { name: "open-artifacts" }));
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
  });

  it("two global agents from one namespace: the plural line", async () => {
    withBus();
    const mem = agentNamed("memory");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          agents: [...A, { ...mem, id: "BaZ9nPqRsTu4vWxY", name: "memory-2" }],
          live: true,
        }),
      ),
    );
    mount(`/agents?in=${encodeURIComponent(`ns:${OA}`)}`);
    expect(
      await screen.findByText(
        "2 global agents started here are listed under Everywhere.",
      ),
    ).toBeInTheDocument();
  });

  it("live status down: the warning, no list", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ agents: [], live: false }),
      ),
    );
    mount("/agents");
    expect(
      await screen.findByText(
        "Live status isn't available right now. Reload to try again.",
      ),
    ).toBeInTheDocument();
    expect(document.querySelector("[data-agent-row]")).toBeNull();
  });

  it("no machine yet: Connect a machine first, with a link to Machines", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ agents: [], live: true }),
      ),
      http.get(`*${R.busMachines}`, () => HttpResponse.json({ machines: [] })),
    );
    mount("/agents");
    expect(
      await screen.findByText("Connect a machine first."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to Machines" }),
    ).toHaveAttribute("href", "/settings/machines");
  });

  it("shows the instance and last reported bus version with no agents online", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ agents: [], live: false }),
      ),
      http.get(`*${R.busMachines}`, ({ request }) =>
        HttpResponse.json(
          request.headers.get("X-OA-Wants-Bus-Versions") === "1"
            ? {
                instanceVersion: "1.3.0",
                machines: [
                  {
                    ...M[0],
                    label: "Proof laptop",
                    connected: false,
                    revokedAt: null,
                    busVersion: "1.1.9",
                  },
                ],
              }
            : { machines: [] },
        ),
      ),
    );
    mount("/agents");
    expect(await screen.findByText("Instance 1.3.0")).toBeInTheDocument();
    expect(screen.getByText("Proof laptop")).toBeInTheDocument();
    expect(screen.getByText("1.1.9")).toBeInTheDocument();
  });

  it("machines but nothing running: No agents running, and how to start one", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ agents: [], live: true }),
      ),
    );
    mount("/agents");
    expect(await screen.findByText("No agents running")).toBeInTheDocument();
    // #3274's terminal start and restore, where they still happen.
    expect(screen.getByText(TERMINAL_LINE)).toBeInTheDocument();
  });
});

// #3533 option C: the project rail. Leo's typed pick, 2026-12-03 (mockup
// JYp9pz9P4i6ckiDu v3, ask thread MTJgmfJntajacAAX): "A left rail of projects,
// machines and apps; the list shows one project at a time". The rail is the
// list's filter, so a rail item and a chip are one selection; on a phone it
// collapses to one picker line. The rows' own rules are in
// test/agent-rail.test.ts and test/agent-rows.test.ts.
describe("Agents › the project rail (#3533 option C)", () => {
  const rowEls = () => [
    ...document.querySelectorAll<HTMLElement>("[data-agent-row]"),
  ];
  /** The row that carries `name`, once the list has drawn. */
  const rowOf = async (name: string) => {
    await waitFor(() => {
      if (!rowEls().some((r) => r.textContent?.includes(name)))
        throw new Error(`no row for ${name}`);
    });
    return rowEls().find((r) => r.textContent?.includes(name)) as HTMLElement;
  };
  const rail = () =>
    screen.findByRole("navigation", {
      name: "Agents by project, machine and app",
    });
  /** The filter chips that sit above the list. */
  const chips = () => screen.getByRole("group", { name: "Filter agents" });
  const panel = () =>
    screen.findByRole("complementary", { name: "Agent details" });
  const items = async () =>
    within(await rail())
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"));

  it("lists projects, machines and apps A to Z, each with its count", async () => {
    withBus();
    mount("/agents");
    expect(await items()).toEqual([
      // Projects: one project at a time is the rail's job.
      "All projects (8)",
      "jobs-paris (1)",
      "notes (2)",
      "open-artifacts (4)",
      "open-bus (1)",
      // Machines.
      "Any machine (8)",
      "home-desktop (2)",
      "leo-work (6)",
      // Apps.
      "Any app (8)",
      "Antigravity (1)",
      "Claude Code (1)",
      "Codex (1)",
      "Hermes (1)",
      "oh-my-pi (1)",
      "OpenClaw (1)",
      "OpenCode (1)",
      "pi (1)",
    ]);
    // The headings say which block is which.
    const nav = await rail();
    for (const title of ["Projects", "Machines", "Apps"])
      expect(within(nav).getByRole("heading", { name: title })).toBeVisible();
  });

  it("picking a project narrows the list to it, and the rail says so", async () => {
    withBus();
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    fireEvent.click(
      within(await rail()).getByRole("button", { name: "notes (2)" }),
    );
    await waitFor(() => expect(rowEls()).toHaveLength(2));
    expect(rowEls().map((r) => r.textContent?.includes("planner"))).toContain(
      true,
    );
    // Only one project is in the list now: the other projects' rows are gone.
    expect(
      screen.queryByRole("list", { name: "Agents in jobs-paris" }),
    ).toBeNull();
    // The rail item is the pressed one, and the panel followed the list to
    // its first row.
    expect(
      within(await rail()).getByRole("button", { name: "notes (2)" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      await screen.findByRole("complementary", { name: "Agent details" }),
    ).toHaveTextContent("pi-2");
  });

  it("a machine or an app in the rail narrows the list, and only the rail lists them", async () => {
    withBus();
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    // While the rail is on it is the machine and app list, so the chip row
    // keeps its three status chips and doesn't say the same thing twice.
    expect(within(chips()).getAllByRole("button")).toHaveLength(3);
    expect(
      within(chips()).queryByRole("button", { name: /home-desktop/ }),
    ).toBeNull();
    fireEvent.click(
      within(await rail()).getByRole("button", { name: "home-desktop (2)" }),
    );
    await waitFor(() =>
      expect(
        rowEls()
          .map((r) => r.getAttribute("data-agent-row"))
          .sort(),
      ).toEqual(
        A.filter((a) => a.machineLabel === "home-desktop")
          .map((a) => a.id)
          .sort(),
      ),
    );
    // The pressed rail item is the selection in force.
    expect(
      within(await rail()).getByRole("button", { name: "home-desktop (2)" }),
    ).toHaveAttribute("aria-pressed", "true");
    // All is the way back to every agent.
    fireEvent.click(within(chips()).getByRole("button", { name: "All8" }));
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    // An app narrows it the same way.
    fireEvent.click(
      within(await rail()).getByRole("button", { name: "OpenCode (1)" }),
    );
    await waitFor(() => expect(rowEls()).toHaveLength(1));
    expect(rowEls()[0]).toHaveTextContent("planner");
  });

  it("the search keeps working inside the rail's project", async () => {
    withBus();
    mount("/agents");
    await rowEls();
    fireEvent.click(
      within(await rail()).getByRole("button", { name: "open-artifacts (4)" }),
    );
    await waitFor(() => expect(rowEls()).toHaveLength(4));
    fireEvent.change(screen.getByRole("searchbox", { name: "Find an agent" }), {
      target: { value: "design" },
    });
    await waitFor(() => expect(rowEls()).toHaveLength(1));
    expect(rowEls()[0]).toHaveTextContent("oa-design");
  });

  it("a phone: opening the panel brings it into view and moves focus there", async () => {
    withBus();
    const restore = onPhone();
    const scrolled = vi.fn();
    const realScroll = Element.prototype.scrollIntoView;
    // jsdom has no layout: record the call instead of scrolling.
    Element.prototype.scrollIntoView = scrolled;
    try {
      mount("/agents");
      fireEvent.click(await rowOf("oa-design"));
      const p = await panel();
      expect(p).toHaveTextContent("oa-design");
      // #3663, Design: the panel opens under the list, so it has to be brought
      // into view, with the focus following it.
      expect(scrolled).toHaveBeenCalled();
      expect(p.parentElement).toHaveFocus();
    } finally {
      Element.prototype.scrollIntoView = realScroll;
      restore();
    }
  });

  it("a phone: the rail is one picker line, and it still switches the list", async () => {
    withBus();
    const restore = onPhone();
    try {
      mount("/agents");
      await rowEls();
      // The column is not drawn on a phone, so a phone keeps its page for
      // the list; one picker line stands in for it.
      expect(await rail()).toHaveClass("hidden");
      expect((await rail()).parentElement?.previousElementSibling).toBeNull();
      const picker = screen.getByRole("combobox", {
        name: "Show agents from",
      });
      expect(picker.querySelectorAll("option")).toHaveLength(17);
      fireEvent.change(picker, { target: { value: "project:notes" } });
      await waitFor(() => expect(rowEls()).toHaveLength(2));
      expect(picker).toHaveValue("project:notes");
    } finally {
      restore();
    }
  });

  it("one project, one machine and one app: no rail, the list keeps the width", async () => {
    withBus();
    const m = agentNamed("oa-manager");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [m, { ...m, id: "BaZ9nPqRsTu4vWxY", name: "oa-design" }],
        }),
      ),
    );
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(2));
    expect(
      screen.queryByRole("navigation", {
        name: "Agents by project, machine and app",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Show agents from" }),
    ).toBeNull();
  });

  it("every row's second line is its status, and the facts stay on the row", async () => {
    withBus();
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    // A live agent that reported: the status words, then its own.
    const manager = await rowOf("oa-manager");
    expect(manager).toHaveTextContent(
      "oa-managerLive · Reviewing the release candidate",
    );
    // The app, the machine and the project are still on the row, after it.
    expect(manager).toHaveTextContent("Claude Code·leo-work·open-artifacts");
    const text = manager.textContent ?? "";
    expect(text.indexOf("Live ·")).toBeLessThan(text.indexOf("Claude Code"));
    // An agent that said nothing still has a status line, never a blank one.
    expect(await rowOf("memory")).toHaveTextContent("memoryLive");
    // Queued and Waiting read as themselves.
    expect(await rowOf("oa-product")).toHaveTextContent("oa-productQueued");
    expect(await rowOf("planner")).toHaveTextContent("plannerLive");
  });

  it("an unnamed session is calm: no italics, and one line with the count", async () => {
    withBus();
    const m = agentNamed("oa-manager");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            m,
            { ...m, id: "BaU1", name: "pi-9", unnamed: true },
            { ...m, id: "BaU2", name: "pi-10", unnamed: true },
          ],
        }),
      ),
    );
    mount("/agents");
    // The exact line the page asks for: count, words, middot, verb.
    fireEvent.click(
      await screen.findByRole("button", {
        name: "2 have no name yet · Show",
      }),
    );
    const unnamed = await screen.findByRole("list", {
      name: "Agents not named yet",
    });
    for (const name of ["pi-9", "pi-10"])
      expect(within(unnamed).getByText(name)).not.toHaveClass("italic");
    // They are rows like any other: a quiet name, then their status line.
    const row = within(unnamed).getByText("pi-9").closest("button");
    expect(row).toHaveTextContent("pi-9not named yetLive");
    expect(row).toHaveTextContent("Claude Code·leo-work·open-artifacts");
  });

  it("the status is said once: the line, and no status pill beside it", async () => {
    withBus();
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    // #3663, Design: the pill and the line said the same thing twice.
    for (const row of rowEls()) {
      expect(row.querySelector("[data-slot=badge]")).toBeNull();
      expect(row.textContent?.match(/\bLive\b/g)?.length ?? 0).toBeLessThan(2);
    }
    // The status is still there, as the row's second line, in its own colour.
    expect(await rowOf("oa-manager")).toHaveTextContent(
      "Live · Reviewing the release candidate",
    );
    expect(
      within(await rowOf("oa-product")).getByText("Queued", { exact: true }),
    ).toHaveClass("text-[var(--oa-warning)]");
    // The panel still carries the pill: it is the one place it belongs.
    fireEvent.click(await rowOf("oa-manager"));
    const p = await panel();
    expect(p.querySelector("[data-slot=badge]")).not.toBeNull();
  });

  it("the rail reads as picked from the first render: All, nothing filtered", async () => {
    withBus();
    mount("/agents");
    const nav = await rail();
    await waitFor(() => expect(rowEls()).toHaveLength(A.length));
    // #3663, Design: the page opens on All, so the rail says so on load.
    for (const name of ["All projects (8)", "Any machine (8)", "Any app (8)"])
      expect(within(nav).getByRole("button", { name })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    // One selection: picking a project clears the All items.
    fireEvent.click(within(nav).getByRole("button", { name: "notes (2)" }));
    await waitFor(() => expect(rowEls()).toHaveLength(2));
    expect(
      within(nav).getByRole("button", { name: "All projects (8)" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      within(nav).getByRole("button", { name: "notes (2)" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("a machine shows its short host, and the full one only in the panel", async () => {
    withBus();
    const full = "leonardos-macbook-pro.tailb6503e.ts.net";
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            { ...agentNamed("oa-manager"), machineLabel: full },
            agentNamed("oa-design"),
          ],
        }),
      ),
    );
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(2));
    const row = rowEls().find((r) =>
      r.textContent?.includes("oa-manager"),
    ) as HTMLElement;
    expect(row).toHaveTextContent("leonardos-macbook-pro");
    expect(row).not.toHaveTextContent("tailb6503e");
    // The rail shows the short name too, and still matches the full label.
    expect(
      within(await rail()).getByRole("button", {
        name: "leonardos-macbook-pro (1)",
      }),
    ).toHaveAttribute("title", full);
    // The panel keeps the host the bus records, under the short name.
    fireEvent.click(row);
    const p = await screen.findByRole("complementary", {
      name: "Agent details",
    });
    expect(p).toHaveTextContent("Machineleonardos-macbook-pro");
    expect(p).toHaveTextContent(full);
  });

  it("a row named by its role never says that role twice", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            { ...agentNamed("oa-manager"), name: "Lead-2", role: "Lead" },
          ],
        }),
      ),
    );
    mount("/agents");
    await waitFor(() => expect(rowEls()).toHaveLength(1));
    const row = rowEls()[0] as HTMLElement;
    // The name once, and a mark that says what it is, not a second "Lead".
    expect(within(row).getAllByText("Lead")).toHaveLength(1);
    expect(
      within(row).getByRole("img", { name: "Holds the role Lead" }),
    ).toBeInTheDocument();
    // The panel still says it in words.
    expect(
      await screen.findByRole("complementary", { name: "Agent details" }),
    ).toHaveTextContent("RoleLead");
  });
});

// #3533 slice 1: the namespaces list is Settings › Agents › Projects now.
describe("Settings › Agents › Projects (formerly Agents › Namespaces)", () => {
  it("lists each namespace with its org or its folder's machines", async () => {
    withBus();
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Namespaces" });
    expect(
      within(t).getByRole("link", { name: "open-artifacts" }),
    ).toHaveAttribute("href", `/settings/agents?ns=${encodeURIComponent(OA)}`);
    expect(t).toHaveTextContent("notesFolder on home-desktop and leo-work");
  });

  it("a repo namespace: full path, and its roles as sentences", async () => {
    withBus();
    mount(`/settings/agents?ns=${encodeURIComponent(OA)}`);
    expect(await screen.findByText(OA)).toBeInTheDocument();
    expect(
      screen.getByText("in open-artifacts-ai · 3 agents, 2 live"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "1 global agent started here is listed under Everywhere.",
      ),
    ).toBeInTheDocument();
    const roles = screen.getByRole("region", {
      name: "Roles in this project",
    });
    await waitFor(() =>
      expect(roles).toHaveTextContent(
        "manager points at oa-manager· leo-work.",
      ),
    );
  });

  it("a folder name on two machines: the shared-namespace warning, no rename command", async () => {
    withBus();
    mount("/settings/agents?ns=notes");
    expect(
      await screen.findByText(
        /on 2 machines share this namespace, so their agents can see each other/,
      ),
    ).toBeInTheDocument();
    // #1453: "From", in body text, without the leading "on".
    expect(screen.getByText("From")).toBeInTheDocument();
    expect(screen.getByText("home-desktop and leo-work")).toBeInTheDocument();
    expect(screen.queryByText("Comes from")).toBeNull();
    expect(screen.queryByText(/Give this folder its own name/)).toBeNull();
    expect(screen.queryByText(/listed under Everywhere/)).toBeNull();
  });
});

describe("Settings › Agents › Projects › Links (#1567)", () => {
  const OB = "github.com/open-artifacts-ai/open-bus";
  const JOBS = "github.com/leourbina/jobs-paris";
  const refuse = (status: number, code: string, details?: unknown) =>
    HttpResponse.json({ error: { code, message: "x", details } }, { status });

  it("lists links as pairs, both names shown", async () => {
    withBus();
    mount("/settings/agents");
    const l = await screen.findByRole("list", { name: "Links" });
    await waitFor(() => expect(l).toHaveTextContent("open-artifacts"));
    expect(l).toHaveTextContent("open-artifacts ↔ open-bus");
    expect(within(l).getAllByRole("listitem")).toHaveLength(1);
  });

  it("says so when there are no links", async () => {
    withBus();
    server.use(
      http.get(`*${R.busLinks}`, () =>
        HttpResponse.json({ links: [], live: true }),
      ),
    );
    mount("/settings/agents");
    expect(await screen.findByText(/No links yet/)).toBeInTheDocument();
  });

  it("links never chain in the display: A-B and B-C do not list A with C", async () => {
    withBus();
    server.use(
      http.get(`*${R.busLinks}`, () =>
        HttpResponse.json({
          links: [
            { id: "L1", a: JOBS, b: OA, createdAt: "2026-01-01T00:00:00.000Z" },
            { id: "L2", a: OA, b: OB, createdAt: "2026-01-01T00:00:00.000Z" },
          ],
          live: true,
        }),
      ),
    );
    mount("/settings/agents");
    const l = await screen.findByRole("list", { name: "Links" });
    await waitFor(() =>
      expect(within(l).getAllByRole("listitem")).toHaveLength(2),
    );
    expect(l).not.toHaveTextContent("jobs-paris ↔ open-bus");
    expect(
      linkedTo(
        [
          { id: "L1", a: JOBS, b: OA, createdAt: "" },
          { id: "L2", a: OA, b: OB, createdAt: "" },
        ],
        JOBS,
      ),
    ).toEqual([OA]);
  });

  it("a namespace's page names who it is linked with", async () => {
    withBus();
    mount(`/settings/agents?ns=${encodeURIComponent(OA)}`);
    expect(await screen.findByText(/Linked with/)).toHaveTextContent(
      "Linked with open-bus.",
    );
  });

  it("Link namespaces PUTs the two picked and lists the new link", async () => {
    withBus();
    const sent = calls("PUT");
    mount("/settings/agents");
    fireEvent.click(
      await screen.findByRole("button", { name: "Link namespaces" }),
    );
    const d = await screen.findByRole("dialog", {
      name: "Link two namespaces",
    });
    const link = within(d).getByRole("button", { name: "Link" });
    expect(link).toBeDisabled();
    fireEvent.click(
      within(d).getByRole("combobox", { name: "First namespace" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "jobs-paris" }));
    fireEvent.click(
      within(d).getByRole("combobox", { name: "Second namespace" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "open-artifacts" }),
    );
    fireEvent.click(link);
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([{ a: JOBS, b: OA }]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const l = screen.getByRole("list", { name: "Links" });
    await waitFor(() =>
      expect(within(l).getAllByRole("listitem")).toHaveLength(2),
    );
  });

  it("an already linked pair cannot be linked again", async () => {
    withBus();
    mount("/settings/agents");
    fireEvent.click(
      await screen.findByRole("button", { name: "Link namespaces" }),
    );
    const d = await screen.findByRole("dialog");
    fireEvent.click(
      within(d).getByRole("combobox", { name: "First namespace" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "open-artifacts" }),
    );
    fireEvent.click(
      within(d).getByRole("combobox", { name: "Second namespace" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "open-bus" }));
    expect(within(d).getByText("They are already linked.")).toBeInTheDocument();
    expect(within(d).getByRole("button", { name: "Link" })).toBeDisabled();
  });

  it("Remove confirms, then DELETEs that link", async () => {
    withBus();
    const sent = calls("DELETE");
    mount("/settings/agents");
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove the link between open-artifacts and open-bus",
      }),
    );
    const d = await screen.findByRole("alertdialog");
    fireEvent.click(within(d).getByRole("button", { name: "Remove" }));
    const id = fixtures.busLinks[0]?.id as string;
    await waitFor(() =>
      expect(sent.map((c) => c.path)).toEqual([R.busLink(id)]),
    );
    await waitFor(() =>
      expect(screen.getByText(/No links yet/)).toBeInTheDocument(),
    );
  });

  it.each([
    ["link_limit", /most links allowed/],
    ["no_bus", /Connect a machine first/],
  ])(
    "a refused PUT (%s) shows its line and keeps the dialog open",
    async (reason, line) => {
      withBus();
      server.use(
        http.put(`*${R.busLinks}`, () => refuse(409, "conflict", { reason })),
      );
      mount("/settings/agents");
      fireEvent.click(
        await screen.findByRole("button", { name: "Link namespaces" }),
      );
      const d = await screen.findByRole("dialog");
      fireEvent.click(
        within(d).getByRole("combobox", { name: "First namespace" }),
      );
      fireEvent.click(
        await screen.findByRole("option", { name: "jobs-paris" }),
      );
      fireEvent.click(
        within(d).getByRole("combobox", { name: "Second namespace" }),
      );
      fireEvent.click(
        await screen.findByRole("option", { name: "open-artifacts" }),
      );
      fireEvent.click(within(d).getByRole("button", { name: "Link" }));
      expect(await within(d).findByRole("alert")).toHaveTextContent(line);
    },
  );

  it("linkError: bad_request, unknown reason, non-API errors", () => {
    const bad = (field: string) => {
      const e = new ApiClientError("bad_request", "x", 400);
      e.details = { field };
      return e;
    };
    expect(linkError(bad("namespaces"))).toBe("Pick two different namespaces.");
    expect(linkError(bad("a"))).toBe("The first namespace isn't valid.");
    expect(linkError(bad("b"))).toBe("The second namespace isn't valid.");
    expect(linkError(new Error("boom"))).toBe("That didn't save. Try again.");
  });

  it("fewer than two namespaces: Link is disabled with a hint", async () => {
    withBus();
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ agents: [agentNamed("oa-manager")], live: true }),
      ),
      http.get(`*${R.busLinks}`, () =>
        HttpResponse.json({ links: [], live: true }),
      ),
    );
    mount("/settings/agents");
    expect(
      await screen.findByRole("button", { name: "Link namespaces" }),
    ).toBeDisabled();
    expect(
      screen.getByText(/Linking needs two namespaces/),
    ).toBeInTheDocument();
  });

  it("the links failing to load shows Retry, not a blank card", async () => {
    withBus();
    server.use(http.get(`*${R.busLinks}`, () => refuse(500, "internal")));
    mount("/settings/agents");
    expect(
      await screen.findByText("Couldn't load your links."),
    ).toBeInTheDocument();
  });
});

describe("Settings › Agents › Who can reach your agents", () => {
  it("a pending take-over shows as the handover card on the role's row, with Yes and No", async () => {
    server.use(...createHandlers({ bus: true, forYou: "handover" }));
    const sent = calls("POST");
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Roles" });
    // The role exists, so its card sits on its row, not under "Waiting for you".
    expect(
      screen.queryByRole("region", { name: "Waiting for you" }),
    ).toBeNull();
    const card = await within(t).findByText(
      "A new session on the workstation wants to take over manager from the laptop session (away 40 min).",
    );
    expect(card.closest("[data-role-card]")).not.toBeNull();
    expect(within(t).getByRole("button", { name: "No" })).toBeInTheDocument();
    fireEvent.click(
      within(t).getByRole("button", { name: "Yes, hand it over" }),
    );
    await waitFor(() =>
      expect(sent.map((c) => [c.path, c.body])).toEqual([
        [R.busRoleProposal("BpA1nPqRsTu4vWxY"), { decision: "confirm" }],
      ]),
    );
    // The role now points at oa-design and the card is gone.
    await waitFor(() =>
      expect(screen.queryByText(/wants to take over/)).toBeNull(),
    );
    expect(t).toHaveTextContent("manageroa-design");
  });

  it("No refuses it: the role stays, the card goes", async () => {
    server.use(...createHandlers({ bus: true, forYou: "handover" }));
    const sent = calls("POST");
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Roles" });
    fireEvent.click(await within(t).findByRole("button", { name: "No" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([{ decision: "reject" }]),
    );
    await waitFor(() =>
      expect(screen.queryByText(/wants to take over/)).toBeNull(),
    );
    expect(t).toHaveTextContent("manageroa-manager");
  });

  it("says how long the holder has been away, and why a Yes was refused", async () => {
    server.use(...createHandlers({ bus: true, forYou: "handover" }));
    const away = {
      ...agentNamed("oa-manager"),
      state: "away" as const,
      since: new Date(Date.now() - 40 * 60_000).toISOString(),
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          agents: [away, agentNamed("oa-design")],
          live: true,
        }),
      ),
      http.post(`*${R.busRoles}/proposals/:id`, () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "changed",
              details: { reason: "changed" },
            },
          },
          { status: 409 },
        ),
      ),
    );
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Roles" });
    expect(
      await within(t).findByText(
        "A new session on the workstation wants to take over manager from the laptop session (away 40 min).",
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      within(t).getByRole("button", { name: "Yes, hand it over" }),
    );
    expect(await within(t).findByRole("alert")).toHaveTextContent(
      "The role changed since this was asked, so nothing was moved.",
    );
  });

  it("a request for a role that doesn't exist yet waits under Waiting for you, as the same card", async () => {
    withBus();
    server.use(
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          roles: [],
          live: true,
          proposals: [
            {
              ...fixtures.busRoleProposals[0],
              action: "set",
              roleId: null,
              priorAgentId: null,
              priorHolderName: null,
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          ],
        }),
      ),
    );
    mount("/settings/agents");
    const w = await screen.findByRole("region", { name: "Waiting for you" });
    expect(w).toHaveTextContent("oa-design asks for the role manager.");
    expect(
      within(w).getByRole("button", { name: "Yes, give it" }),
    ).toBeInTheDocument();
  });

  it.each([
    [1280, "table"],
    [390, "list"],
  ] as const)(
    "hides handover routing aliases in Roles and its holder picker at %i px",
    async (width, layout) => {
      vi.stubGlobal("innerWidth", width);
      withBus();
      server.use(...createHandlers({ bus: true, handoverAfter: true }));
      mount("/settings/agents?mock=bus&handover=after");
      const table = await screen.findByRole(layout, { name: "Roles" });
      expect(
        await within(table).findByRole("img", { name: "Codex" }),
      ).toBeInTheDocument();
      expect(table).not.toHaveTextContent("manager-2");
      fireEvent.click(
        within(table).getByRole("button", { name: "Change holder of manager" }),
      );
      const dialog = await screen.findByRole("dialog", {
        name: "Change holder of manager",
      });
      fireEvent.click(
        within(dialog).getByRole("combobox", { name: "Held by" }),
      );
      const list = await screen.findByRole("listbox");
      expect(list).not.toHaveTextContent(/manager-[23]/);
      expect(list).toHaveTextContent("Antigravity· home-desktop");
    },
  );

  it("roles show holder or Vacant; Remove confirms, then DELETEs", async () => {
    withBus();
    const sent = calls("DELETE");
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Roles" });
    const invalidations = vi.spyOn(lastClient, "invalidateQueries");
    expect(t).toHaveTextContent("manageroa-manager· leo-workopen-artifacts");
    expect(t).toHaveTextContent("reviewerVacantopen-bus");
    fireEvent.click(screen.getByRole("button", { name: "Remove reviewer" }));
    const d = await screen.findByRole("alertdialog");
    fireEvent.click(within(d).getByRole("button", { name: "Remove" }));
    const id = fixtures.busRoles[1]?.id as string;
    await waitFor(() =>
      expect(sent.map((c) => c.path)).toEqual([R.busRole(id)]),
    );
    await waitFor(() =>
      expect(invalidations).toHaveBeenCalledWith({ queryKey: qk.busAgents }),
    );
  });

  it("looks up the holder and expiry of a reserved name in Settings (#3755)", async () => {
    withBus();
    server.use(
      http.get(`*${R.busRoles}`, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("reservedName") === "Product"
            ? {
                reservations: [
                  {
                    name: "Product",
                    namespace: OA,
                    holder: "Reviewer",
                    machine: "MacBook",
                    kind: "former",
                    expiresAt: "2026-12-03T20:45:00.000Z",
                  },
                ],
              }
            : { roles: [], proposals: [], live: true },
        ),
      ),
    );
    mount("/settings/agents");
    fireEvent.change(await screen.findByLabelText("Check a reserved name"), {
      target: { value: "Product" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check name" }));
    const result = await screen.findByRole("status", {
      name: "Name reservations",
    });
    await waitFor(() =>
      expect(result).toHaveTextContent("Reviewer on MacBook"),
    );
    expect(result.querySelector("time")).toHaveAttribute(
      "datetime",
      "2026-12-03T20:45:00.000Z",
    );
    expect(result).toHaveTextContent(OA);
  });

  it("wraps long offline machine labels in Name reservations (#5662)", async () => {
    withBus();
    const longMachine = `workstation-${"a".repeat(50)}`;
    server.use(
      http.get(`*${R.busRoles}`, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("reservedName") === "Product"
            ? {
                reservations: [
                  {
                    name: "Product",
                    namespace: OA,
                    holder: "Product",
                    machine: longMachine,
                    kind: "queued",
                    expiresAt: null,
                  },
                ],
              }
            : { roles: [], proposals: [], live: true },
        ),
      ),
    );
    mount("/settings/agents");
    fireEvent.change(await screen.findByLabelText("Check a reserved name"), {
      target: { value: "Product" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check name" }));
    const result = await screen.findByRole("status", {
      name: "Name reservations",
    });
    await waitFor(() =>
      expect(result).toHaveTextContent(
        `Product on ${longMachine} · Offline (queued)`,
      ),
    );
    expect(result).toHaveClass("[overflow-wrap:anywhere]");
    expect(result).not.toHaveClass("break-words");
  });

  it("assigns the entered Product role to a live unnamed session from Settings (#3755)", async () => {
    withBus();
    const target = {
      ...agentNamed("oa-design"),
      name: "claude-code-24e2",
      handedOver: true as const,
      unnamed: true as const,
    };
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({ live: true, agents: [target], droppedNotices: 0 }),
      ),
    );
    const sent = calls("PUT");
    mount("/settings/agents");
    fireEvent.click(await screen.findByRole("button", { name: "Add a role" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add a role" }),
    );
    expect(dialog.getByLabelText("Name")).toHaveValue("");
    fireEvent.click(dialog.getByRole("combobox", { name: "Namespace" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "open-artifacts" }),
    );
    fireEvent.click(dialog.getByRole("combobox", { name: "Held by" }));
    fireEvent.click(
      await screen.findByRole("option", {
        name: /claude-code-24e2.*leo-work/,
      }),
    );
    expect(dialog.getByRole("button", { name: "Add role" })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("Name"), {
      target: { value: "Product" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Add role" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        { name: "Product", namespace: OA, agentId: target.id },
      ]),
    );
  });

  it("Change holder PUTs the role at an agent open there", async () => {
    withBus();
    const sent = calls("PUT");
    mount("/settings/agents");
    fireEvent.click(
      await screen.findByRole("button", { name: "Change holder of manager" }),
    );
    const d = await screen.findByRole("dialog", {
      name: "Change holder of manager",
    });
    fireEvent.click(within(d).getByRole("combobox", { name: "Held by" }));
    fireEvent.click(
      await screen.findByRole("option", { name: /oa-design.*leo-work/ }),
    );
    fireEvent.click(within(d).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        {
          namespace: OA,
          name: "manager",
          agentId: agentNamed("oa-design").id,
        },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a refused PUT shows its plain line and keeps the dialog open", async () => {
    withBus();
    server.use(
      http.put(`*${R.busRoles}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "x",
              details: { reason: "name_taken" },
            },
          },
          { status: 409 },
        ),
      ),
    );
    mount("/settings/agents");
    fireEvent.click(
      await screen.findByRole("button", { name: "Change holder of manager" }),
    );
    const d = await screen.findByRole("dialog");
    fireEvent.click(within(d).getByRole("combobox", { name: "Held by" }));
    fireEvent.click(
      await screen.findByRole("option", { name: /oa-design.*leo-work/ }),
    );
    fireEvent.click(within(d).getByRole("button", { name: "Save" }));
    expect(await within(d).findByRole("alert")).toHaveTextContent(
      "That name is taken in this namespace. Pick another.",
    );
  });

  it("assigning a role to a session holding its auto name-role saves directly without asking", async () => {
    withBus();
    const sent = calls("PUT");
    const target = agentNamed("oa-design");
    server.use(
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          roles: [
            {
              id: "r-auto",
              namespace: OA,
              name: target.name,
              agentId: target.id,
              holderName: target.name,
              autoName: true,
              vacant: false,
              lastHolderName: null,
              freedAt: null,
              setAt: fixtures.busRoles[0]!.setAt,
            },
          ],
          proposals: [],
          live: true,
        }),
      ),
    );
    mount("/settings/agents");
    fireEvent.click(await screen.findByRole("button", { name: "Add a role" }));
    const d = await screen.findByRole("dialog", { name: "Add a role" });
    fireEvent.change(within(d).getByLabelText("Name"), {
      target: { value: "manager" },
    });
    fireEvent.click(within(d).getByRole("combobox", { name: "Namespace" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "open-artifacts" }),
    );
    fireEvent.click(within(d).getByRole("combobox", { name: "Held by" }));
    fireEvent.click(
      await screen.findByRole("option", { name: /oa-design.*leo-work/ }),
    );
    fireEvent.click(within(d).getByRole("button", { name: "Add role" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        {
          namespace: OA,
          name: "manager",
          agentId: target.id,
        },
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("assigning a role to a session holding a separately created role asks first and sends replace: true on confirm", async () => {
    withBus();
    const sent = calls("PUT");
    const held = agentNamed("oa-manager");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: fixtures.busAgents.map((a) =>
            a.id === held.id ? { ...a, sessionName: "OA Session" } : a,
          ),
        }),
      ),
    );
    mount("/settings/agents");
    fireEvent.click(await screen.findByRole("button", { name: "Add a role" }));
    const d = await screen.findByRole("dialog", { name: "Add a role" });
    fireEvent.change(within(d).getByLabelText("Name"), {
      target: { value: "backend" },
    });
    fireEvent.click(within(d).getByRole("combobox", { name: "Namespace" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "open-artifacts" }),
    );
    fireEvent.click(within(d).getByRole("combobox", { name: "Held by" }));
    fireEvent.click(
      await screen.findByRole("option", {
        name: /OA Session.*leo-work.*holds manager/,
      }),
    );
    expect(d).toHaveTextContent("manager becomes vacant.");
    fireEvent.click(within(d).getByRole("button", { name: "Add role" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent(
      "Replace manager with backend on OA Session?",
    );
    expect(sent).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Replace" }));
    await waitFor(() =>
      expect(sent.map((c) => c.body)).toEqual([
        {
          namespace: OA,
          name: "backend",
          agentId: held.id,
          replace: true,
        },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("handles a 409 holds_role refusal by asking to replace and retrying with replace: true", async () => {
    withBus();
    const sent: unknown[] = [];
    const target = agentNamed("oa-design");
    server.use(
      http.put(`*${R.busRoles}`, async ({ request }) => {
        const body = (await request.json()) as { replace?: boolean };
        sent.push(body);
        if (!body.replace)
          return HttpResponse.json(
            {
              error: {
                code: "conflict",
                message: "Session already holds another role",
                details: { reason: "holds_role", currentRole: "reviewer" },
              },
            },
            { status: 409 },
          );
        return HttpResponse.json({
          role: { ...fixtures.busRoles[0], agentId: target.id },
        });
      }),
    );
    mount("/settings/agents");
    fireEvent.click(
      await screen.findByRole("button", { name: "Change holder of manager" }),
    );
    const d = await screen.findByRole("dialog", {
      name: "Change holder of manager",
    });
    fireEvent.click(within(d).getByRole("combobox", { name: "Held by" }));
    fireEvent.click(
      await screen.findByRole("option", { name: /oa-design.*leo-work/ }),
    );
    fireEvent.click(within(d).getByRole("button", { name: "Save" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent(
      "Replace reviewer with manager on oa-design?",
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Replace" }));
    await waitFor(() =>
      expect(sent).toEqual([
        { namespace: OA, name: "manager", agentId: target.id },
        { namespace: OA, name: "manager", agentId: target.id, replace: true },
      ]),
    );
  });
});

describe("Agents › Share notices is gone (#3293)", () => {
  it("has no Share notices tab on Agents", async () => {
    withBus();
    mount("/agents");
    // #3533 slice 2: one list and its panel; Share notices is gone (#3293).
    expect(
      await screen.findByRole("list", { name: "Agents in open-artifacts" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Share notices" })).toBeNull();
  });

  it("an old /agents/share-notices link redirects to /agents with no Share notices UI", async () => {
    withBus();
    const router = mount("/agents/share-notices");
    await waitFor(() => expect(router.state.location.pathname).toBe("/agents"));
    expect(screen.queryByRole("link", { name: "Share notices" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Share notices" })).toBeNull();
  });
});

// ---------------------------------------------------------------- #1453 polish

/** A phone viewport: shadcn's useIsMobile reads innerWidth on mount. */
const onPhone = () => {
  const real = window.innerWidth;
  Object.defineProperty(window, "innerWidth", {
    value: 390,
    configurable: true,
    writable: true,
  });
  return () =>
    Object.defineProperty(window, "innerWidth", {
      value: real,
      configurable: true,
      writable: true,
    });
};

describe("#1453 polish", () => {
  it("the Agents page says only you see it", async () => {
    withBus();
    mount("/agents");
    expect(await primary()).toBeInTheDocument();
    expect(
      await screen.findByText(
        "Your agents on every machine. Only you see this page.",
      ),
    ).toBeInTheDocument();
  });

  // #3533 slice 1: the Agents page has no tab strip left to wrap (one tab),
  // so the Settings strip carries this test on its own.
  it.each([["/settings/machines", "Settings sections"]])(
    "%s: the phone tab strip scrolls horizontally",
    async (path, name) => {
      withBus();
      mount(path);
      const nav = await screen.findByRole("navigation", { name });
      // #1453: every section stays in view; nothing is clipped off the edge.
      expect(nav.className).toContain("md:flex-wrap");
      expect(nav.className).toContain("overflow-x-auto");
    },
  );

  it("phones: Namespaces stacks its rows and keeps agents and live", async () => {
    withBus();
    const restore = onPhone();
    try {
      mount("/settings/agents");
      const list = await screen.findByRole("list", { name: "Namespaces" });
      expect(screen.queryByRole("table", { name: "Namespaces" })).toBeNull();
      expect(list).toHaveTextContent("Folder on home-desktop and leo-work");
      // Both numbers the table's right-hand columns carry are in the row.
      expect(list).toHaveTextContent("2 · 1 live");
    } finally {
      restore();
    }
  });

  it("Machines: Connect a machine is the primary action", async () => {
    withBus();
    mount("/settings/machines");
    const c = await screen.findByRole("region", { name: "Your machines" });
    const connect = await within(c).findByRole("link", {
      name: "Connect a machine",
    });
    expect(connect.className).toContain("bg-primary");
  });

  it("Machines: a revoked row is dimmed", async () => {
    withBus();
    mount("/settings/machines");
    const t = await screen.findByRole("table", { name: "Your machines" });
    const rows = within(t).getAllByRole("row");
    const revoked = rows.find((r) => r.textContent?.includes(old.label));
    const live = rows.find((r) => r.textContent?.includes(work.label));
    expect(revoked?.className).toContain("text-muted-foreground");
    expect(live?.className ?? "").not.toContain("text-muted-foreground");
  });

  it("Roles: Held by is the Live badge with the agent, Vacant otherwise, names monospace", async () => {
    withBus();
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Roles" });
    const held = within(t)
      .getAllByRole("row")
      .find((r) => r.textContent?.includes("manager"));
    expect(held).toHaveTextContent("oa-manager");
    // The name cell is monospace; the holder rides a dot badge.
    expect(held?.querySelector("td")?.className).toContain("font-mono");
    const vacant = within(t)
      .getAllByRole("row")
      .find((r) => r.textContent?.includes("reviewer"));
    expect(vacant).toHaveTextContent("Vacant");
  });

  it("Roles: a holder that isn't open now is the neutral badge, never green Live (#1650)", async () => {
    withBus();
    // The manager's agent goes offline between polls.
    const AG = agentNamed("oa-manager");
    server.use(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: A.map((a) =>
            a.id === AG.id ? { ...a, state: "offline" as const } : a,
          ),
        }),
      ),
    );
    mount("/settings/agents");
    const t = await screen.findByRole("table", { name: "Roles" });
    const held = within(t)
      .getAllByRole("row")
      .find((r) => r.textContent?.includes("manager"));
    const badge = await waitFor(() => {
      const el = held?.querySelector("[data-slot=badge]");
      if (!el) throw new Error("no badge yet");
      return el;
    });
    expect(badge).toHaveTextContent("oa-manager");
    expect(badge.className).not.toContain("oa-success-soft");
  });

  it("Roles: handover card renders open asks, mentions, and followed pages transfer counts (#3314)", async () => {
    withBus();
    server.use(
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          live: true,
          roles: [
            {
              id: "r1",
              namespace: "ns/a",
              name: "platform",
              agentId: "ag_old",
              holderName: "platform",
              vacant: false,
              lastHolderName: null,
              freedAt: null,
              setAt: new Date().toISOString(),
            },
          ],
          proposals: [
            {
              id: "prop_counts",
              action: "repoint",
              namespace: "ns/a",
              name: "platform",
              roleId: "r1",
              agentId: "ag_new",
              agentName: "platform-2",
              priorAgentId: "ag_old",
              priorHolderName: "platform",
              freedRole: null,
              targetMachine: "workstation",
              priorMachine: "laptop",
              awaySince: new Date(Date.now() - 600_000).toISOString(),
              transfer: { asks: 2, mentions: 1, pages: 3 },
              status: "pending",
              reason: null,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              decidedAt: null,
            },
          ],
        }),
      ),
    );
    mount("/settings/agents");
    expect(
      await screen.findByText(
        "Moves with the role: 2 open asks · 1 mention · 3 followed pages",
      ),
    ).toBeInTheDocument();
  });

  it("Roles: ?proposal=<id> scrolls the named handover card into view and highlights it (#3314)", async () => {
    withBus();
    const scrolled: string[] = [];
    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (
      this: HTMLElement,
      ..._args: unknown[]
    ) {
      if (this.dataset.roleCard) scrolled.push(this.dataset.roleCard);
    };
    try {
      const now = Date.now();
      server.use(
        http.get(`*${R.busRoles}`, () =>
          HttpResponse.json({
            live: true,
            roles: [
              {
                id: "r1",
                namespace: "ns/a",
                name: "platform",
                agentId: "ag_old1",
                holderName: "platform",
                vacant: false,
                lastHolderName: null,
                freedAt: null,
                setAt: new Date(now - 3600_000).toISOString(),
              },
              {
                id: "r2",
                namespace: "ns/a",
                name: "docs",
                agentId: "ag_old2",
                holderName: "docs",
                vacant: false,
                lastHolderName: null,
                freedAt: null,
                setAt: new Date(now - 3600_000).toISOString(),
              },
            ],
            proposals: [
              {
                id: "prop_1",
                action: "repoint",
                namespace: "ns/a",
                name: "platform",
                roleId: "r1",
                agentId: "ag_new1",
                agentName: "platform-2",
                priorAgentId: "ag_old1",
                priorHolderName: "platform",
                freedRole: null,
                awaySince: new Date(now - 600_000).toISOString(),
                transfer: { asks: 1, mentions: 0, pages: 0 },
                status: "pending",
                reason: null,
                createdAt: new Date(now).toISOString(),
                expiresAt: new Date(now + 86_400_000).toISOString(),
                decidedAt: null,
              },
              {
                id: "prop_2",
                action: "repoint",
                namespace: "ns/a",
                name: "docs",
                roleId: "r2",
                agentId: "ag_new2",
                agentName: "docs-2",
                priorAgentId: "ag_old2",
                priorHolderName: "docs",
                freedRole: null,
                awaySince: new Date(now - 600_000).toISOString(),
                transfer: { asks: 0, mentions: 2, pages: 1 },
                status: "pending",
                reason: null,
                createdAt: new Date(now).toISOString(),
                expiresAt: new Date(now + 86_400_000).toISOString(),
                decidedAt: null,
              },
            ],
          }),
        ),
      );
      mount("/settings/agents?proposal=prop_2");
      await screen.findByText(
        "Moves with the role: 0 open asks · 2 mentions · 1 followed page",
      );
      await waitFor(() => expect(scrolled).toEqual(["prop_2"]));
      const targets = [...document.querySelectorAll("[data-role-card-target]")];
      expect(targets).toHaveLength(1);
      expect(
        targets[0]?.querySelector('[data-role-card="prop_2"]'),
      ).not.toBeNull();
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
  });
});
