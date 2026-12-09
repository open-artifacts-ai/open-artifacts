import {
  type ArtifactSummary,
  type BusAgent,
  type BusRole,
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
  buildUnifiedAgentCatalog,
  filterAgentCatalog,
  isMultiMemberWorkspace,
} from "../src/library/agentCatalog";
import {
  arts,
  installHarness,
  mount,
  mountHosted,
  page,
  seen,
  server,
} from "./harness";

installHarness();

const withHeaderV2 = (
  extraFlags: Partial<typeof DEFAULT_RUNTIME_FLAGS> = {},
  mePatch: Partial<Me> = {},
  extraHandlers: Parameters<typeof server.use> = [],
) => {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        ...mePatch,
        instance: {
          ...fixtures.me.instance,
          docs: "on",
          ...mePatch.instance,
        },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "library.header_v2": true,
          ...extraFlags,
        },
      }),
    ),
    http.get(`*${R.meTeammates}`, () => HttpResponse.json({ members: [] })),
    ...extraHandlers,
  );
};

const sampleBusAgents: BusAgent[] = [
  {
    id: "ag-design",
    namespace: "open-artifacts",
    name: "agy-design-1",
    role: "Design",
    kind: "antigravity",
    product: "Antigravity",
    linked: true,
    animal: { id: "rabbit", color: 2 },
    machineId: "m-1",
    machineLabel: "leo-mbp.local",
    global: false,
    state: "live",
    running: true,
    since: "2026-12-09T08:00:00Z",
    updatedAt: "2026-12-09T09:00:00Z",
  },
  {
    id: "ag-code",
    namespace: "open-artifacts",
    name: "codex-3",
    role: "OA Code",
    kind: "codex",
    product: "Codex",
    linked: true,
    animal: { id: "owl", color: 4 },
    machineId: "m-1",
    machineLabel: "leo-mbp.local",
    global: false,
    state: "away",
    running: false,
    since: "2026-12-09T07:00:00Z",
    updatedAt: "2026-12-09T07:30:00Z",
  },
];

const sampleBusRoles: BusRole[] = [
  {
    id: "role-product",
    namespace: "open-artifacts",
    name: "Product",
    agentId: null,
    holderName: "claude-prod",
    awayHolder: true,
    awayKind: "claude-code",
    awayMachine: "mac-studio.local",
    holderLinked: true,
    vacant: false,
    lastHolderName: null,
    freedAt: null,
    setAt: "2026-12-09T06:00:00Z",
  },
];

describe("agentCatalog pure helpers (#4163)", () => {
  it("detects solo vs multi-member workspaces accurately (Q2)", () => {
    const selfHostedMe: Me = { ...fixtures.me };
    expect(isMultiMemberWorkspace(selfHostedMe, 0)).toBe(false);
    expect(isMultiMemberWorkspace(selfHostedMe, 2)).toBe(true);

    const hostedSolo: Me = {
      ...fixtures.me,
      instance: {
        ...fixtures.me.instance,
        hosted: true,
        tier: null,
        billing: {
          tier: "solo",
          status: "active",
          trialEndsAt: null,
          graceUntil: null,
          readOnly: false,
        },
      },
    };
    expect(isMultiMemberWorkspace(hostedSolo, 3)).toBe(false);

    const hostedTeam: Me = {
      ...fixtures.me,
      instance: {
        ...fixtures.me.instance,
        hosted: true,
        tier: "team",
      },
    };
    expect(isMultiMemberWorkspace(hostedTeam, 0)).toBe(true);
  });

  it("unifies live bus agents, away bus roles, and historical publishers with search", () => {
    const catalog = buildUnifiedAgentCatalog({
      busAgents: sampleBusAgents,
      busRoles: sampleBusRoles,
      publishers: [
        { name: "Design", version: "1.0", linked: true },
        { name: "Claude Code", version: "2.0" },
        { name: "A member's agent", version: null, masked: true },
      ],
      artifactCounts: new Map([
        ["Design", 4],
        ["Claude Code", 2],
      ]),
    });

    // Masked publishers are excluded; Design is deduplicated and keeps live state + count 4.
    expect(catalog.map((e) => e.displayName)).toEqual([
      "Design",
      "OA Code",
      "Product",
      "Claude Code",
    ]);
    const design = catalog.find((e) => e.displayName === "Design");
    expect(design?.artifactCount).toBe(4);
    expect(design?.sessionName).toBe("agy-design-1");
    expect(design?.harnessLabel).toBe("Antigravity");

    const oaCode = catalog.find((e) => e.displayName === "OA Code");
    expect(oaCode?.sessionName).toBe("codex-3");
    expect(oaCode?.harnessLabel).toBe("Codex");

    const claude = catalog.find((e) => e.displayName === "Claude Code");
    expect(claude?.product).toBe("Claude Code");
    expect(claude?.state).toBe("historical");

    // Search filters by role, session name, and harness.
    expect(
      filterAgentCatalog(catalog, "codex-3").map((e) => e.displayName),
    ).toEqual(["OA Code"]);
    expect(
      filterAgentCatalog(catalog, "antigravity").map((e) => e.displayName),
    ).toEqual(["Design"]);
    expect(filterAgentCatalog(catalog, "nonexistent")).toEqual([]);
  });
});

describe("Library header v2 flag OFF (fail closed)", () => {
  it("preserves legacy Library header, stacked filters, and fires zero v2 queries", async () => {
    mount("/");
    // Wait for /me to resolve (legacy Who can see & tabs mount after /me loads).
    expect(
      await screen.findByRole("radiogroup", { name: "Who can see" }),
    ).toBeVisible();
    expect(screen.getByRole("group", { name: "Waiting on" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Upload files" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Upload folder" })).toBeVisible();
    // Legacy shows all 4 tabs unconditionally.
    expect(screen.getByRole("tab", { name: "Team" })).toBeVisible();
    // Zero v2 toolbar or extra bus/teammates requests.
    expect(document.querySelector("[data-library-toolbar-v2]")).toBeNull();
    expect(seen.some((u) => u.pathname === R.meTeammates)).toBe(false);
    expect(seen.some((u) => u.pathname === R.busAgents)).toBe(false);
  });
});

describe("Library header v2 flag ON (#4163)", () => {
  it("renders compact 1-row toolbar, hides legacy filter bars, and hides Team on solo workspaces", async () => {
    withHeaderV2({ "folders.enabled": true });
    mount("/");

    const tablist = await screen.findByRole("tablist", {
      name: "Library scope",
    });
    expect(document.querySelector("[data-library-toolbar-v2]")).not.toBeNull();

    // Header actions: New folder, single ↑ Upload button, New doc.
    expect(
      await screen.findByRole("button", { name: "New folder" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Upload files or folder" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /New doc/ })).toBeVisible();

    // Legacy controls are removed from default view.
    expect(
      screen.queryByRole("radiogroup", { name: "Who can see" }),
    ).toBeNull();
    expect(screen.queryByRole("group", { name: "Waiting on" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload folder" })).toBeNull();

    // Solo workspace (0 teammates): 3 scope tabs, NO Team tab.
    expect(within(tablist).getByRole("tab", { name: "All" })).toBeVisible();
    expect(within(tablist).getByRole("tab", { name: "Mine" })).toBeVisible();
    expect(
      within(tablist).getByRole("tab", { name: "Shared with me" }),
    ).toBeVisible();
    expect(within(tablist).queryByRole("tab", { name: "Team" })).toBeNull();

    // No active filter chips or count badge initially.
    expect(document.querySelector("[data-active-filter-chips]")).toBeNull();
    expect(document.querySelector("[data-filter-count]")).toBeNull();

    // Open Filter popover: Team visibility chip is hidden on solo workspace.
    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");
    expect(within(pop).queryByRole("button", { name: "Team" })).toBeNull();
    expect(within(pop).getByRole("button", { name: "Only me" })).toBeVisible();
    expect(within(pop).getByRole("button", { name: "Shared" })).toBeVisible();
    expect(within(pop).getByRole("button", { name: "Public" })).toBeVisible();
  });

  it("shows Team tab and Team visibility chip on multi-member workspaces", async () => {
    mountHosted(
      "/",
      { tier: "team" },
      (m) => ({
        ...m,
        flags: { ...m.flags, "library.header_v2": true },
      }),
      [
        http.get(`*${R.meTeammates}`, () =>
          HttpResponse.json({
            members: [{ id: "u-2", name: "Bob Builder", initials: "BB" }],
          }),
        ),
      ],
    );

    const tablist = await screen.findByRole("tablist", {
      name: "Library scope",
    });
    expect(within(tablist).getByRole("tab", { name: "Team" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");
    expect(within(pop).getByRole("button", { name: "Team" })).toBeVisible();
  });

  it("syncs Filter popover selections (Format, Visibility, Needs your answer) to URL & active chips", async () => {
    withHeaderV2();
    const router = mount("/");
    const firstTitle = arts[0]?.title ?? "";
    await screen.findByRole("link", { name: firstTitle });

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");

    // Pick HTML format + Only me visibility + Needs your answer toggle.
    fireEvent.click(within(pop).getByRole("button", { name: "HTML" }));
    fireEvent.click(within(pop).getByRole("button", { name: "Only me" }));
    fireEvent.click(within(pop).getByLabelText(/Needs your answer/));

    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        format: "html",
        audience: "only_me",
        filter: "needs_answer",
      });
    });

    // Badge shows 3 active filters; chip strip renders all 3 removable chips + Clear all.
    expect(document.querySelector("[data-filter-count]")?.textContent).toBe(
      "3",
    );
    const strip = screen.getByRole("region", { name: "Active filters" });
    expect(strip).toHaveTextContent("Format: HTML");
    expect(strip).toHaveTextContent("Visibility: Only me");
    expect(strip).toHaveTextContent("Needs your answer");

    // Remove individual chip -> URL updates immediately.
    fireEvent.click(
      within(strip).getByRole("button", { name: "Remove Format: HTML" }),
    );
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("format");
      expect(document.querySelector("[data-filter-count]")?.textContent).toBe(
        "2",
      );
    });

    // Clear all removes remaining chips and badge.
    fireEvent.click(within(strip).getByRole("button", { name: "Clear all" }));
    await waitFor(() => {
      expect(document.querySelector("[data-active-filter-chips]")).toBeNull();
      expect(document.querySelector("[data-filter-count]")).toBeNull();
      expect(router.state.location.search).not.toHaveProperty("audience");
      expect(router.state.location.search).not.toHaveProperty("filter");
    });
  });

  it("renders unified Agent picker with harness logos, role/session names, and live search", async () => {
    withHeaderV2({}, { canConnect: true, busOn: true }, [
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          agents: sampleBusAgents,
          live: true,
          droppedNotices: 0,
        }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({
          roles: sampleBusRoles,
          proposals: [],
          live: true,
        }),
      ),
    ]);

    const router = mount("/");
    const firstTitle = arts[0]?.title ?? "";
    await screen.findByRole("link", { name: firstTitle });

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");

    await waitFor(() => {
      expect(within(pop).getByText("Design")).toBeVisible();
      expect(within(pop).getByText("OA Code")).toBeVisible();
      expect(within(pop).getByText(/codex-3/)).toBeVisible();
      expect(within(pop).getByText("Product")).toBeVisible();
      expect(
        pop.querySelector("[data-agent-option='Claude Code']"),
      ).toBeVisible();
    });

    // Harness logos render inside the unified catalog.
    expect(
      pop.querySelectorAll("[data-app-mark]").length,
    ).toBeGreaterThanOrEqual(3);

    // Live search filters by harness name.
    const search = within(pop).getByRole("textbox", { name: "Search agents" });
    fireEvent.change(search, { target: { value: "Codex" } });
    expect(within(pop).getByText("OA Code")).toBeVisible();
    expect(within(pop).queryByText("Design")).toBeNull();

    // Selecting an agent syncs ?agent= to URL and renders active chip.
    fireEvent.click(within(pop).getByRole("button", { name: /OA Code/ }));
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({ agent: "OA Code" });
    });
    expect(
      screen.getByRole("region", { name: "Active filters" }),
    ).toHaveTextContent("Agent: OA Code");

    // Searching with zero matches shows clean empty message.
    fireEvent.change(search, { target: { value: "zzznomatch" } });
    expect(within(pop).getByText("No matching agents")).toBeVisible();
  });

  it("opens compact ↑ Upload dropzone popover and handles file & folder drag-and-drop", async () => {
    withHeaderV2();
    mount("/");

    const uploadBtn = await screen.findByRole("button", {
      name: "Upload files or folder",
    });
    fireEvent.click(uploadBtn);

    const dropzone = await screen.findByRole("button", {
      name: /Drop files or a folder here/,
    });
    expect(dropzone).toBeVisible();
    expect(screen.getByRole("button", { name: "Choose files" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Choose folder" })).toBeVisible();

    // Simulate dropping a folder via DataTransferItem.webkitGetAsEntry().
    const nestedFile = new File(["<h1>Hi</h1>"], "index.html", {
      type: "text/html",
    });
    const fakeFileEntry = {
      isFile: true,
      isDirectory: false,
      name: "index.html",
      fullPath: "/demo-site/index.html",
      file: (cb: (f: File) => void) => cb(nestedFile),
    };
    let readDone = false;
    const fakeDirEntry = {
      isFile: false,
      isDirectory: true,
      name: "demo-site",
      fullPath: "/demo-site",
      createReader: () => ({
        readEntries: (cb: (entries: unknown[]) => void) => {
          if (readDone) return cb([]);
          readDone = true;
          cb([fakeFileEntry]);
        },
      }),
    };

    fireEvent.drop(dropzone, {
      dataTransfer: {
        types: ["Files"],
        files: [],
        items: [
          {
            kind: "file",
            webkitGetAsEntry: () => fakeDirEntry,
            getAsFile: () => null,
          },
        ],
      },
    });

    // UploadDialog opens with the collected folder entry ready to upload.
    expect(await screen.findByDisplayValue("demo-site")).toBeVisible();
  });

  it("renders Empty filter match with Clear filters and Error state with Try again", async () => {
    let fail = true;
    withHeaderV2({}, {}, [
      http.get(`*${R.artifacts}`, () => {
        if (fail) return new HttpResponse(null, { status: 503 });
        return page([], null);
      }),
    ]);

    const router = mount("/?format=pdf");
    // Error state preserves URL filter param and recovers on Try again.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load Library");
    expect(router.state.location.search).toMatchObject({ format: "pdf" });

    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    // Empty filter match renders Clear filters button.
    expect(
      await screen.findByText("No artifacts match these filters"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("format");
    });
  });

  it("sorts artifacts when Sort dropdown changes and restores URL filter/sort state", async () => {
    const base0 = arts[0];
    const base1 = arts[1];
    if (!base0 || !base1) throw new Error("Missing artifact fixtures");
    const custom: ArtifactSummary[] = [
      {
        ...base0,
        id: "Ab3dEfGhJk4mNpQ1",
        title: "Zeta Spec",
        createdAt: "2026-12-01T10:00:00Z",
        updatedAt: "2026-12-09T10:00:00Z",
      },
      {
        ...base1,
        id: "Ab3dEfGhJk4mNpQ2",
        title: "Alpha Spec",
        createdAt: "2026-12-08T10:00:00Z",
        updatedAt: "2026-12-08T10:00:00Z",
      },
    ];
    withHeaderV2({}, {}, [
      http.get(`*${R.artifacts}`, () => page(custom, null)),
    ]);

    const router = mount("/?sort=title");
    await screen.findByRole("link", { name: "Alpha Spec" });

    const titles = screen
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent);
    expect(titles).toEqual(["Alpha Spec", "Zeta Spec"]);
    expect(screen.getByRole("button", { name: /Sort: Title/ })).toBeVisible();
    expect(router.state.location.search).toMatchObject({ sort: "title" });
  });
});
