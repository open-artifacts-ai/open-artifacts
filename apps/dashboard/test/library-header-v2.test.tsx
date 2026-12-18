import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type ArtifactSummary,
  type BusAgent,
  type BusRole,
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import {
  buildUnifiedAgentCatalog,
  filterAgentCatalog,
  isMultiMemberWorkspace,
} from "../src/library/agentCatalog";
import {
  arts,
  findVisibleToast,
  installHarness,
  intersect,
  lastClient,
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

    for (const tier of ["team", "business", "trial"] as const) {
      const hostedPlan: Me = {
        ...fixtures.me,
        instance: {
          ...fixtures.me.instance,
          hosted: true,
          tier,
        },
      };
      // Zero teammates -> NOT multi-member even on Team/Business/Trial plans.
      expect(isMultiMemberWorkspace(hostedPlan, 0)).toBe(false);
      expect(isMultiMemberWorkspace(hostedPlan, undefined)).toBe(false);
      // Actual teammate(s) -> multi-member.
      expect(isMultiMemberWorkspace(hostedPlan, 1)).toBe(true);
    }
  });

  it("drops stale bus live entries when busAgentsError or busRolesError is true", () => {
    const catalog = buildUnifiedAgentCatalog({
      busAgents: sampleBusAgents,
      busRoles: [
        ...sampleBusRoles,
        {
          id: "role-live",
          namespace: "open-artifacts",
          name: "LiveRole",
          agentId: "ag-design",
          holderName: "agy-design-1",
          holderLinked: true,
          vacant: false,
          lastHolderName: null,
          freedAt: null,
          setAt: "2026-12-09T06:00:00Z",
        },
      ],
      busAgentsError: true,
      publishers: [{ name: "Design", version: "1.0", linked: true }],
      artifactCounts: new Map([["Design", 2]]),
    });
    // Live bus rows are excluded; Design falls back to historical (never live).
    expect(catalog.some((e) => e.state === "live")).toBe(false);
    expect(catalog.find((e) => e.displayName === "Design")?.state).toBe(
      "historical",
    );
    expect(catalog.find((e) => e.displayName === "LiveRole")).toBeUndefined();
    expect(catalog.find((e) => e.displayName === "OA Code")).toBeUndefined();

    const bothErrored = buildUnifiedAgentCatalog({
      busAgents: sampleBusAgents,
      busRoles: sampleBusRoles,
      busAgentsError: true,
      busRolesError: true,
      publishers: [],
    });
    expect(bothErrored).toEqual([]);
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

describe("Library header v2 flag OFF (kill-switch, fail closed)", () => {
  it("preserves legacy Library header, stacked filters, and fires zero v2 queries", async () => {
    withHeaderV2({ "library.header_v2": false });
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

    // Legacy drag overlay keeps the exact original SVG icon path when flag is off.
    act(() => {
      const e = new Event("dragenter", { bubbles: true, cancelable: true });
      Object.defineProperty(e, "dataTransfer", {
        value: { types: ["Files"] },
      });
      window.dispatchEvent(e);
    });
    const overlayPath = document.querySelector(".up-drop .up-icon svg path");
    expect(overlayPath?.getAttribute("d")).toBe(
      "M8 11V2.5M4.5 6 8 2.5 11.5 6M2.5 10v3.5h11V10",
    );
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

    // Header actions: New folder, single ↑ Upload button, shared + New menu trigger.
    expect(
      await screen.findByRole("button", { name: "New folder" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Upload files or folder" }),
    ).toBeVisible();
    expect(
      document.querySelector('[data-create-artifact-trigger="header"]'),
    ).toBeVisible();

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

    // #4391: Zero extra pill row below toolbar — no chip strip in DOM, no count badge initially.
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

  it("hides Team tab on hosted Team/Trial plans with 0 teammates and when visiting /team on solo", async () => {
    mountHosted(
      "/team",
      { tier: "team" },
      (m) => ({
        ...m,
        flags: { ...m.flags, "library.header_v2": true },
      }),
      [http.get(`*${R.meTeammates}`, () => HttpResponse.json({ members: [] }))],
    );

    const tablist = await screen.findByRole("tablist", {
      name: "Library scope",
    });
    expect(within(tablist).getByRole("tab", { name: "All" })).toBeVisible();
    expect(within(tablist).queryByRole("tab", { name: "Team" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");
    expect(within(pop).queryByRole("button", { name: "Team" })).toBeNull();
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
    expect(
      await within(tablist).findByRole("tab", { name: "Team" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");
    expect(within(pop).getByRole("button", { name: "Team" })).toBeVisible();
  });

  it("keeps keyboard focus on the selected scope through route changes", async () => {
    withHeaderV2();
    server.use(
      http.get(`*${R.meTeammates}`, () =>
        HttpResponse.json({
          members: [{ id: "u-2", name: "Bob Builder", initials: "BB" }],
        }),
      ),
    );
    mount("/");
    await screen.findByRole("tab", { name: "Team" });
    const active = () => screen.getByRole("tab", { selected: true });
    expect(active()).not.toHaveFocus();
    act(() => active().focus());
    for (const [key, name] of [
      ["End", "Team"],
      ["Home", "All"],
      ["ArrowRight", "Mine"],
      ["ArrowLeft", "All"],
    ]) {
      fireEvent.keyDown(active(), { key });
      await waitFor(() => {
        expect(active()).toHaveAccessibleName(name);
        expect(active()).toHaveFocus();
      });
    }
  });

  it("syncs Filter popover selections to URL & active pills inside popover (#4391 zero-row)", async () => {
    withHeaderV2();
    const router = mount("/");
    const firstTitle = arts[0]?.title ?? "";
    await screen.findByRole("link", { name: firstTitle });

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");

    // Pick HTML format + Only me visibility + Needs my answer toggle.
    fireEvent.click(within(pop).getByRole("button", { name: "HTML" }));
    fireEvent.click(within(pop).getByRole("button", { name: "Only me" }));
    fireEvent.click(
      within(pop).getByRole("button", { name: /Needs my answer/ }),
    );

    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        format: "html",
        audience: "only_me",
        asks: "for_me",
      });
    });

    // Badge shows 3 active filters on the Filter button.
    expect(document.querySelector("[data-filter-count]")?.textContent).toBe(
      "3",
    );

    // #4391: Zero extra pill row below toolbar — no [data-active-filter-chips] in the DOM.
    expect(document.querySelector("[data-active-filter-chips]")).toBeNull();

    // Active pills render INSIDE the popover with individual remove buttons.
    const pills = pop.querySelector("[data-popover-active-filters]");
    expect(pills).not.toBeNull();
    expect(pills).toHaveTextContent("Format: HTML");
    expect(pills).toHaveTextContent("Visibility: Only me");
    expect(pills).toHaveTextContent("Needs my answer");

    // Popover header shows "Filters (3)" and "Clear all" button.
    const head = pop.querySelector("[data-filter-popover-head]");
    expect(head).not.toBeNull();
    expect(head).toHaveTextContent("Filters (3)");
    const clearAll = within(pop).getByRole("button", { name: "Clear all" });
    expect(clearAll).not.toBeDisabled();

    // Remove individual pill inside popover -> URL updates immediately.
    fireEvent.click(
      within(pop).getByRole("button", { name: "Remove Format: HTML" }),
    );
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("format");
      expect(document.querySelector("[data-filter-count]")?.textContent).toBe(
        "2",
      );
    });

    // Clear all inside popover removes remaining filters and badge.
    fireEvent.click(clearAll);
    await waitFor(() => {
      expect(document.querySelector("[data-filter-count]")).toBeNull();
      expect(router.state.location.search).not.toHaveProperty("audience");
      expect(router.state.location.search).not.toHaveProperty("asks");
    });

    // Popover header "Clear all" is disabled when no filters active.
    const clearAllAfter = pop.querySelector("[data-clear-all]");
    expect(clearAllAfter).toHaveAttribute("disabled");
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

    // Selecting an agent syncs ?agent= to URL and renders active pill inside popover.
    fireEvent.click(within(pop).getByRole("button", { name: /OA Code/ }));
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({ agent: "OA Code" });
    });
    const agentPills = pop.querySelector("[data-popover-active-filters]");
    expect(agentPills).toHaveTextContent("Agent: OA Code");

    // Searching with zero matches shows clean empty message.
    fireEvent.change(search, { target: { value: "zzznomatch" } });
    expect(within(pop).getByText("No matching agents")).toBeVisible();
  });

  it("shows inline error + Retry on initial bus agent error instead of 'No matching agents'", async () => {
    let failBus = true;
    withHeaderV2({}, { canConnect: true, busOn: true }, [
      http.get(`*${R.artifacts}`, () => page([], null)),
      http.get(`*${R.busAgents}`, () => {
        if (failBus) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({
          agents: sampleBusAgents,
          live: true,
          droppedNotices: 0,
        });
      }),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ roles: [], proposals: [], live: true }),
      ),
    ]);

    mount("/");
    await screen.findByRole("tablist", { name: "Library scope" });

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");

    const err = await within(pop).findByRole("alert");
    expect(err).toHaveTextContent("Couldn't load live agents.");
    expect(within(pop).queryByText("No matching agents")).toBeNull();

    // Retry recovers and displays live bus agents.
    failBus = false;
    fireEvent.click(within(err).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(within(pop).queryByRole("alert")).toBeNull();
      expect(within(pop).getByText("Design")).toBeVisible();
    });
  });

  it("drops stale live agents and shows error + Retry when a bus refresh fails", async () => {
    let failBus = false;
    withHeaderV2({}, { canConnect: true, busOn: true }, [
      http.get(`*${R.artifacts}`, () => page([], null)),
      http.get(`*${R.busAgents}`, () => {
        if (failBus) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({
          agents: sampleBusAgents,
          live: true,
          droppedNotices: 0,
        });
      }),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ roles: [], proposals: [], live: true }),
      ),
    ]);

    mount("/");
    await screen.findByRole("tablist", { name: "Library scope" });

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");

    // Initial load shows live Design agent.
    await waitFor(() => {
      expect(within(pop).getByText("Design")).toBeVisible();
      expect(within(pop).getByText(/· live/)).toBeVisible();
    });

    // Simulate a failed bus refresh (background poll/refetch).
    failBus = true;
    await act(async () => {
      await lastClient.refetchQueries({ queryKey: qk.busAgents });
    });

    const err = await within(pop).findByRole("alert");
    expect(err).toHaveTextContent("Couldn't load live agents.");
    // Stale live agent must NOT remain shown as live.
    expect(within(pop).queryByText("Design")).toBeNull();
    expect(within(pop).queryByText(/· live/)).toBeNull();

    // Retry restores live agents.
    failBus = false;
    fireEvent.click(within(err).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(within(pop).queryByRole("alert")).toBeNull();
      expect(within(pop).getByText("Design")).toBeVisible();
    });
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

  it("shows inline error banner with no unhandled rejection when dropped folder read rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: PromiseRejectionEvent) => {
      e.preventDefault();
      unhandled.push(e.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandled);
    try {
      withHeaderV2();
      mount("/");

      const uploadBtn = await screen.findByRole("button", {
        name: "Upload files or folder",
      });
      fireEvent.click(uploadBtn);

      const dropzone = await screen.findByRole("button", {
        name: /Drop files or a folder here/,
      });

      const failingDirEntry = {
        isFile: false,
        isDirectory: true,
        name: "blocked-folder",
        fullPath: "/blocked-folder",
        createReader: () => ({
          readEntries: (
            _cb: (entries: unknown[]) => void,
            errCb: (err: unknown) => void,
          ) => {
            errCb(new DOMException("Permission denied", "NotReadableError"));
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
              webkitGetAsEntry: () => failingDirEntry,
              getAsFile: () => null,
            },
          ],
        },
      });

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Could not read that folder. Try Choose folder instead.",
      );
      // Reading state cleared and popover remains open for retry / Choose folder.
      expect(dropzone).not.toHaveAttribute("aria-busy");
      expect(
        screen.getByRole("button", { name: "Choose folder" }),
      ).toBeVisible();
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
    }
  });

  it("surfaces folder-read error toast visibly when upload popover is closed before rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: PromiseRejectionEvent) => {
      e.preventDefault();
      unhandled.push(e.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandled);
    try {
      withHeaderV2();
      mount("/");

      const uploadBtn = await screen.findByRole("button", {
        name: "Upload files or folder",
      });
      fireEvent.click(uploadBtn);

      const dropzone = await screen.findByRole("button", {
        name: /Drop files or a folder here/,
      });

      let rejectRead: ((err: unknown) => void) | undefined;
      const deferredDirEntry = {
        isFile: false,
        isDirectory: true,
        name: "slow-blocked-folder",
        fullPath: "/slow-blocked-folder",
        createReader: () => ({
          readEntries: (
            _cb: (entries: unknown[]) => void,
            errCb: (err: unknown) => void,
          ) => {
            rejectRead = errCb;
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
              webkitGetAsEntry: () => deferredDirEntry,
              getAsFile: () => null,
            },
          ],
        },
      });

      await waitFor(() => {
        expect(dropzone).toHaveAttribute("aria-busy", "true");
        expect(rejectRead).toBeDefined();
      });

      // Close the popover while the folder read is still pending.
      fireEvent.click(
        screen.getByRole("button", { name: "Close upload dialog" }),
      );
      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: /Reading dropped files/ }),
        ).toBeNull();
      });

      // Now reject the pending folder read: error must surface visibly via toast.
      act(() => {
        rejectRead?.(new DOMException("Permission denied", "NotReadableError"));
      });

      const toastAlert = await findVisibleToast(
        "Could not read that folder. Try Choose folder instead.",
      );
      expect(toastAlert).toBeVisible();
      expect(toastAlert.closest("[role='alert']")).not.toBeNull();
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
    }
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

  it("passes sort to GET /api/v1/artifacts and paginates server-ordered pages cleanly", async () => {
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
        title: "Beta Spec",
        createdAt: "2026-12-05T10:00:00Z",
        updatedAt: "2026-12-07T10:00:00Z",
      },
      {
        ...base0,
        id: "Ab3dEfGhJk4mNpQ3",
        title: "Alpha Spec",
        createdAt: "2026-12-08T10:00:00Z",
        updatedAt: "2026-12-02T10:00:00Z",
      },
    ];
    const seenSorts: Array<string | null> = [];
    withHeaderV2({}, {}, [
      http.get(`*${R.artifacts}`, ({ request }) => {
        const u = new URL(request.url);
        const sort = u.searchParams.get("sort");
        const cursor = u.searchParams.get("cursor");
        seenSorts.push(sort);
        const ordered = [...custom];
        if (sort === "title") {
          ordered.sort((a, b) => a.title.localeCompare(b.title));
        } else if (sort === "created") {
          ordered.sort(
            (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
          );
        }
        if (!cursor) return page(ordered.slice(0, 2), "p2");
        return page(ordered.slice(2), null);
      }),
    ]);

    const router = mount("/?sort=title");
    await screen.findByRole("link", { name: "Alpha Spec" });

    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Alpha Spec", "Beta Spec"]);
    expect(screen.getByRole("button", { name: /Sort: Title/ })).toBeVisible();
    expect(router.state.location.search).toMatchObject({ sort: "title" });

    // Load page 2 via sentinel -> appends Zeta Spec without reordering page 1.
    intersect();
    await screen.findByRole("link", { name: "Zeta Spec" });
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Alpha Spec", "Beta Spec", "Zeta Spec"]);
    expect(seenSorts.filter(Boolean)).toEqual(["title", "title"]);
  });

  it("#4252: places Select inline in toolbar beside Filter with zero orphaned row below Folders and runs active selection mode", async () => {
    withHeaderV2({ "folders.enabled": true }, {}, [
      http.get(`*${R.folders}`, () =>
        HttpResponse.json({
          items: [
            {
              id: "FldTop0000000001",
              spaceId: fixtures.me.user.id,
              parentId: null,
              name: "Open Artifacts",
              kind: "normal",
              depth: 1,
              createdAt: "2026-12-09T08:00:00Z",
              updatedAt: "2026-12-09T09:00:00Z",
              deletedAt: null,
            },
          ],
          nextCursor: null,
        }),
      ),
    ]);

    const router = mount("/");
    const firstTitle = arts[0]?.title ?? "";
    await screen.findByRole("link", { name: firstTitle });
    // The same folder can already be visible in the sidebar tree.
    const tabpanel = screen.getByRole("tabpanel");
    await within(tabpanel).findByRole("link", { name: "Open Artifacts" });

    // Exactly one Select button exists, sitting inline inside the v2 toolbar beside Filter.
    const toolbar = document.querySelector(
      "[data-library-toolbar-v2]",
    ) as HTMLElement;
    expect(toolbar).toBeTruthy();
    const allSelectBtns = screen.getAllByRole("button", { name: "Select" });
    expect(allSelectBtns).toHaveLength(1);
    const selectBtn = within(toolbar).getByRole("button", { name: "Select" });
    const filterBtn = toolbar.querySelector(
      "[data-library-filter-trigger]",
    ) as HTMLElement;
    expect(filterBtn).toBeTruthy();
    expect(
      selectBtn.compareDocumentPosition(filterBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(selectBtn).toHaveAttribute("aria-pressed", "false");

    // Zero Selection actions bar at rest, and zero Select button inside the tabpanel below Folders.
    expect(
      screen.queryByRole("group", { name: "Selection actions" }),
    ).toBeNull();
    expect(
      within(tabpanel).queryByRole("button", { name: "Select" }),
    ).toBeNull();

    // Clicking Select switches toolbar trigger to Done and shows Library selection bar with Move / Archive / Delete / Cancel.
    fireEvent.click(selectBtn);
    const doneBtn = within(toolbar).getByRole("button", { name: "Done" });
    expect(doneBtn).toHaveAttribute("aria-pressed", "true");
    expect(doneBtn.className).toContain("libv2-btn-accent-soft");

    const bar = screen.getByRole("group", { name: "Selection actions" });
    expect(bar.className).toContain("libv2-lib-sel-bar");
    expect(within(bar).getByText("0 selected")).toBeVisible();
    const moveBtn = within(bar).getByRole("button", { name: "Move" });
    const archiveBtn = within(bar).getByRole("button", { name: "Archive" });
    const deleteBtn = within(bar).getByRole("button", { name: "Delete" });
    const cancelBtn = within(bar).getByRole("button", { name: "Cancel" });
    expect(moveBtn).toBeDisabled();
    expect(archiveBtn).toBeDisabled();
    expect(deleteBtn).toBeDisabled();
    expect(deleteBtn.className).toContain("libv2-btn-danger-outline");

    // Clicking a card title while selecting toggles selection once without navigating away.
    const firstCard = document.querySelector(".lib-card") as HTMLElement;
    fireEvent.click(within(firstCard).getByRole("link"));
    expect(router.state.location.pathname).toBe("/");
    expect(within(bar).getByText("1 selected")).toBeVisible();
    expect(firstCard).toHaveAttribute("data-selected", "true");
    expect(moveBtn).toBeEnabled();
    expect(archiveBtn).toBeEnabled();
    expect(deleteBtn).toBeEnabled();

    // Clicking Cancel exits selection mode and reverts toolbar button to Select.
    fireEvent.click(cancelBtn);
    expect(
      screen.queryByRole("group", { name: "Selection actions" }),
    ).toBeNull();
    expect(
      within(toolbar).getByRole("button", { name: "Select" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Re-entering Select starts fresh at 0 selected, and Done exits cleanly.
    fireEvent.click(within(toolbar).getByRole("button", { name: "Select" }));
    expect(screen.getByText("0 selected")).toBeVisible();
    fireEvent.click(within(toolbar).getByRole("button", { name: "Done" }));
    expect(
      screen.queryByRole("group", { name: "Selection actions" }),
    ).toBeNull();
    expect(
      within(toolbar).getByRole("button", { name: "Select" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("#4252: hides inline Select when Library is empty", async () => {
    withHeaderV2({}, {}, [http.get(`*${R.artifacts}`, () => page([], null))]);
    mount("/");
    await screen.findByText("No artifacts yet");
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("#4252: hides inline Select when all artifacts are read-only", async () => {
    const base = arts[0];
    if (!base) throw new Error("Missing artifact fixture");
    const readOnlyArt: ArtifactSummary = {
      ...base,
      id: "Ro12345678901234",
      title: "Read-only Team Spec",
      access: "viewer",
      owner: { id: "u_other", name: "Other Owner", email: "other@example.com" },
    };
    withHeaderV2({}, {}, [
      http.get(`*${R.artifacts}`, () => page([readOnlyArt], null)),
    ]);
    mount("/");
    await screen.findByRole("link", { name: "Read-only Team Spec" });
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
  });

  it("#4252: exits active selection mode cleanly when a filter changes", async () => {
    const base = arts[0];
    if (!base) throw new Error("Missing artifact fixture");
    withHeaderV2();
    mount("/");
    await screen.findByRole("link", { name: base.title });
    const toolbar = document.querySelector(
      "[data-library-toolbar-v2]",
    ) as HTMLElement;
    fireEvent.click(within(toolbar).getByRole("button", { name: "Select" }));
    expect(
      screen.getByRole("group", { name: "Selection actions" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const pop = await screen.findByLabelText("Filter Library");
    fireEvent.click(within(pop).getByRole("button", { name: "HTML" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Selection actions" }),
      ).toBeNull();
    });
  });

  it("#4252 P1: context-menu archiving a selected card drops count to 0 and disables bulk Delete", async () => {
    const first = arts[0];
    const second = arts[1];
    if (!first || !second) throw new Error("Missing artifact fixtures");
    let live: ArtifactSummary[] = [first, second];
    const archivedIds: string[] = [];

    withHeaderV2({ "library.dnd_context_menu": true }, {}, [
      http.get(`*${R.artifacts}`, () => page(live, null)),
      http.patch("*/api/v1/artifacts/:id", async ({ params, request }) => {
        const body = (await request.json()) as { archived?: boolean };
        if (body.archived && typeof params.id === "string") {
          archivedIds.push(params.id);
          live = live.filter((a) => a.id !== params.id);
        }
        return HttpResponse.json({ ok: true });
      }),
    ]);

    mount("/");
    await screen.findByRole("link", { name: first.title });
    await screen.findByRole("link", { name: second.title });

    const toolbar = document.querySelector(
      "[data-library-toolbar-v2]",
    ) as HTMLElement;
    fireEvent.click(within(toolbar).getByRole("button", { name: "Select" }));

    const bar = screen.getByRole("group", { name: "Selection actions" });
    const firstCard = document.querySelector(
      `[data-artifact-id="${first.id}"]`,
    ) as HTMLElement;
    fireEvent.click(within(firstCard).getByRole("checkbox"));
    expect(within(bar).getByText("1 selected")).toBeVisible();
    const deleteBtn = within(bar).getByRole("button", { name: "Delete" });
    const archiveBtn = within(bar).getByRole("button", { name: "Archive" });
    expect(deleteBtn).toBeEnabled();
    expect(archiveBtn).toBeEnabled();

    // Right-click the selected card and click Archive from its context menu.
    fireEvent.contextMenu(firstCard, { clientX: 120, clientY: 160 });
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));

    await waitFor(() => {
      expect(archivedIds).toEqual([first.id]);
      expect(
        document.querySelector(`[data-artifact-id="${first.id}"]`),
      ).toBeNull();
      expect(within(bar).getByText("0 selected")).toBeVisible();
      expect(deleteBtn).toBeDisabled();
      expect(archiveBtn).toBeDisabled();
    });

    // Archiving the last remaining manageable card exits selection mode and hides Select.
    const secondCard = document.querySelector(
      `[data-artifact-id="${second.id}"]`,
    ) as HTMLElement;
    fireEvent.click(within(secondCard).getByRole("checkbox"));
    expect(within(bar).getByText("1 selected")).toBeVisible();
    fireEvent.contextMenu(secondCard, { clientX: 120, clientY: 160 });
    const secondMenu = await screen.findByRole("menu");
    fireEvent.click(
      within(secondMenu).getByRole("menuitem", { name: "Archive" }),
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Selection actions" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    });
  });

  it("#4252 P2: renders 16px inline checkbox before format icon and title with Selected cue when checked", async () => {
    const first = arts[0];
    if (!first) throw new Error("Missing artifact fixture");
    withHeaderV2();
    mount("/");
    await screen.findByRole("link", { name: first.title });

    const toolbar = document.querySelector(
      "[data-library-toolbar-v2]",
    ) as HTMLElement;
    fireEvent.click(within(toolbar).getByRole("button", { name: "Select" }));

    const firstCard = document.querySelector(
      `[data-artifact-id="${first.id}"]`,
    ) as HTMLElement;
    // No top-right thumbnail overlay wrapper while selecting.
    expect(firstCard.querySelector(".absolute.top-2.right-2")).toBeNull();

    // Checkbox sits inline inside [data-card-title-row] BEFORE the format icon and title heading
    // on desktop (> 600px), wrapped in a mobile-trailing control slot (<= 600px order-last ml-auto).
    const titleRow = firstCard.querySelector(
      "[data-card-title-row]",
    ) as HTMLElement;
    expect(titleRow).toBeTruthy();
    const selectControl = titleRow.querySelector(
      "[data-card-select-control]",
    ) as HTMLElement;
    expect(selectControl).toBeTruthy();
    expect(selectControl.className).toContain("max-[600px]:order-last");
    expect(selectControl.className).toContain("max-[600px]:ml-auto");
    const checkbox = within(selectControl).getByRole("checkbox");
    expect(checkbox.className).toBe("libv2-sel-chk");
    const formatIcon = titleRow.querySelector("svg") as SVGElement;
    expect(formatIcon).toBeTruthy();
    const heading = within(titleRow).getByRole("heading", { level: 3 });
    expect(heading).toHaveTextContent(first.title);
    expect(
      checkbox.compareDocumentPosition(formatIcon) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      formatIcon.compareDocumentPosition(heading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Selected cue renders underneath only while the card is checked.
    expect(firstCard.querySelector("[data-card-selected-cue]")).toBeNull();
    fireEvent.click(checkbox);
    const cue = firstCard.querySelector(
      "[data-card-selected-cue]",
    ) as HTMLElement;
    expect(cue).toBeTruthy();
    expect(cue).toHaveTextContent("Selected");
    expect(
      titleRow.compareDocumentPosition(cue) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Unchecking removes the Selected cue cleanly.
    fireEvent.click(checkbox);
    expect(firstCard.querySelector("[data-card-selected-cue]")).toBeNull();

    // #4252 P2: card & title enforce strict desktop truncate containment + <= 600px 2-line clamp.
    expect(firstCard.className).toContain("min-w-0");
    expect(heading.className).toContain("min-w-0");
    expect(heading.className).toContain("flex-1");
    expect(heading.className).toContain("overflow-hidden");
    const titleLink = within(heading).getByRole("link");
    expect(titleLink.className).toContain("min-w-0");
    expect(titleLink.className).toContain("truncate");
    expect(titleLink.className).toContain("[overflow-wrap:anywhere]");
    expect(titleLink.className).toContain("max-[600px]:whitespace-normal");
    expect(titleLink.className).toContain("max-[600px]:line-clamp-2");
  });

  it("#4252 P2: List view places 16px selection checkbox, format icon, and title in one 7px-gap top row above agent subtitle", async () => {
    const base = arts[0];
    if (!base) throw new Error("Missing artifact fixture");
    const withAgent: ArtifactSummary = {
      ...base,
      lastAgent: { name: "Claude Code", version: "2.0" },
    };
    withHeaderV2({}, {}, [
      http.get(`*${R.artifacts}`, () => page([withAgent], null)),
    ]);
    mount("/?view=list");
    await screen.findByRole("link", { name: withAgent.title });

    const toolbar = document.querySelector(
      "[data-library-toolbar-v2]",
    ) as HTMLElement;
    fireEvent.click(within(toolbar).getByRole("button", { name: "Select" }));

    const firstRow = document.querySelector(
      `article.lib-row[data-artifact-id="${withAgent.id}"]`,
    ) as HTMLElement;
    expect(firstRow).toBeTruthy();

    const titleCell = firstRow.querySelector(
      "[data-row-title-cell]",
    ) as HTMLElement;
    expect(titleCell).toBeTruthy();
    expect(within(firstRow).getAllByRole("checkbox")).toHaveLength(1);
    const titleLine = titleCell.querySelector(
      "[data-row-title-line]",
    ) as HTMLElement;
    expect(titleLine).toBeTruthy();
    expect(titleLine.className).toContain("items-center");
    expect(titleLine.className).toContain("gap-[7px]");
    expect(titleLine.className).toContain("min-w-0");

    const checkbox = within(titleLine).getByRole("checkbox");
    expect(checkbox.className).toBe("libv2-sel-chk");
    const formatIcon = titleLine.querySelector("svg") as SVGElement;
    expect(formatIcon).toBeTruthy();
    const titleLink = within(titleLine).getByRole("link", {
      name: withAgent.title,
    });
    expect(titleLink.className).toContain("min-w-0");
    expect(titleLink.className).toContain("truncate");
    expect(
      checkbox.compareDocumentPosition(formatIcon) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      formatIcon.compareDocumentPosition(titleLink) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const subtitleLine = titleCell.querySelector(
      "[data-row-subtitle-line]",
    ) as HTMLElement;
    expect(subtitleLine).toBeTruthy();
    expect(subtitleLine).toHaveTextContent("Claude Code");
    expect(titleLine.contains(subtitleLine)).toBe(false);
    expect(
      titleLine.compareDocumentPosition(subtitleLine) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("#4252 P3: scopes full var(--oa-danger) Delete border to root Library and desktop Done font-weight 500 vs <=640px 600", () => {
    const css = readFileSync(
      path.resolve(import.meta.dirname, "../src/library/libraryHeaderV2.css"),
      "utf8",
    );
    // FolderView / base .libv2-btn-danger-outline keeps PR-base / DoR v7:606 color-mix border.
    const baseDanger = css.match(
      /(?:^|\n)\.libv2-btn-danger-outline\s*\{([^}]+)\}/,
    );
    expect(baseDanger).not.toBeNull();
    expect(baseDanger?.[1]).toContain(
      "border-color: color-mix(in srgb, var(--oa-danger) 40%, var(--oa-border));",
    );
    // Root Library selection bar scopes full var(--oa-danger) border.
    const libDanger = css.match(
      /\.libv2-lib-sel-bar\s+\.libv2-btn-danger-outline\s*\{([^}]+)\}/,
    );
    expect(libDanger).not.toBeNull();
    expect(libDanger?.[1]).toContain("border-color: var(--oa-danger);");

    // Desktop Done button uses font-weight: 500 (#s-hero), while <= 640px mobile Done uses 600.
    const desktopDone = css.match(/(?:^|\n)\.libv2-select-done\s*\{([^}]+)\}/);
    expect(desktopDone).not.toBeNull();
    expect(desktopDone?.[1]).toContain("font-weight: 500;");
    const mobile640 = css.match(
      /@media\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(mobile640).not.toBeNull();
    expect(mobile640?.[1]).toMatch(
      /\.libv2-select-done\s*\{[^}]*font-weight:\s*600;/,
    );
  });
});
