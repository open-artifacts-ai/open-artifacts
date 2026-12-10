import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  type FolderDetail,
  MCP_PATH,
  MEMORY_MCP_PATH,
  type OAuthClient,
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
import { MemoryAlwaysOnAskCard } from "../src/folders/MemoryAlwaysOnAskCard";
import { isAlwaysOnMemoryAsk } from "../src/viewer/comments/asks";
import { installHarness, mount, seen, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

const BASE_CLIENT = fixtures.oauthClients[0] as OAuthClient;
const BASE_ARTIFACT = fixtures.artifacts[0] as ArtifactSummary;

const MAIN_CLIENT: OAuthClient = {
  ...BASE_CLIENT,
  grantId: "g-claude-main",
  clientName: "Claude Code",
  label: "Work MacBook",
  versionsPublished: 142,
  resource: MCP_PATH,
};

const MEMORY_CLIENT: OAuthClient = {
  ...BASE_CLIENT,
  grantId: "g-claude-mem",
  clientName: "Claude Code",
  label: "Work MacBook",
  versionsPublished: 0,
  resource: MEMORY_MCP_PATH,
};

const CODEX_MEMORY_CLIENT: OAuthClient = {
  ...BASE_CLIENT,
  grantId: "g-codex-mem",
  clientName: "Codex",
  label: "CI Workstation",
  lastUsedAt: undefined,
  versionsPublished: 0,
  resource: MEMORY_MCP_PATH,
};

const MEMORY_ROOT_ID = "FldMemRoot000001";
const MEMORY_PROJ_ID = "FldMemProj000001";

function makeSealedRoot(overrides: Partial<FolderDetail> = {}): FolderDetail {
  return {
    id: MEMORY_ROOT_ID,
    spaceId: fixtures.me.user.id,
    parentId: null,
    name: "Memory",
    kind: "sealed",
    depth: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    deletedAt: null,
    access: "owner",
    breadcrumb: [{ id: MEMORY_ROOT_ID, name: "Memory", parentId: null }],
    can: {
      rename: false,
      move: false,
      share: false,
      trash: false,
      createFolder: false,
      createPage: false,
    },
    memory: {
      scope: "global",
      alwaysOnCount: 4,
      alwaysOnChars: 920,
      alwaysOnLimit: 1500,
      itemCount: 14,
      itemLimit: 100,
      bytes: 6349,
      bytesLimit: 25600,
      subfolders: {
        [MEMORY_PROJ_ID]: {
          itemCount: 28,
          itemLimit: 100,
          bytes: 11674,
          bytesLimit: 25600,
          projectKey: "github.com/open-artifacts-ai/open-artifacts",
        },
      },
    },
    ...overrides,
  };
}

function makeSealedProject(
  overrides: Partial<FolderDetail> = {},
): FolderDetail {
  return {
    id: MEMORY_PROJ_ID,
    spaceId: fixtures.me.user.id,
    parentId: MEMORY_ROOT_ID,
    name: "open-artifacts",
    kind: "sealed",
    depth: 2,
    createdAt: "2026-12-02T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    deletedAt: null,
    access: "owner",
    breadcrumb: [
      { id: MEMORY_ROOT_ID, name: "Memory", parentId: null },
      {
        id: MEMORY_PROJ_ID,
        name: "open-artifacts",
        parentId: MEMORY_ROOT_ID,
      },
    ],
    can: {
      rename: false,
      move: false,
      share: false,
      trash: false,
      createFolder: false,
      createPage: false,
    },
    memory: {
      scope: "project",
      alwaysOnCount: 0,
      alwaysOnChars: 0,
      alwaysOnLimit: 1500,
      itemCount: 28,
      itemLimit: 100,
      bytes: 11674,
      bytesLimit: 25600,
      projectKey: "github.com/open-artifacts-ai/open-artifacts",
    },
    ...overrides,
  };
}

function setFlags(flags: Partial<typeof DEFAULT_RUNTIME_FLAGS>) {
  const handlers = createHandlers({
    flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags },
  });
  server.use(...handlers);
}

describe("Shared Memory UI (#3846): Settings > Connections Main vs Memory badges", () => {
  it("when memory.enabled=false, renders zero Main/Memory badges or filter controls", async () => {
    setFlags({ "memory.enabled": false });
    server.use(
      http.get("*/api/v1/oauth-clients", () =>
        HttpResponse.json([MAIN_CLIENT, MEMORY_CLIENT]),
      ),
    );
    mount("/settings/connections");
    await screen.findByRole("heading", { name: "Connected apps" });
    await screen.findAllByText("Work MacBook");
    expect(document.querySelector("[data-connection-badge]")).toBeNull();
    expect(document.querySelector("[data-conn-filter-group]")).toBeNull();
    expect(document.querySelector("[data-memory-revoke-note]")).toBeNull();
  });

  it("when memory.enabled=true, renders Main and Memory badges, endpoint paths, filter controls, hides workspace-only controls on Memory rows, and customizes revoke copy", async () => {
    setFlags({ "memory.enabled": true });
    server.use(
      http.get("*/api/v1/oauth-clients", () =>
        HttpResponse.json([MAIN_CLIENT, MEMORY_CLIENT, CODEX_MEMORY_CLIENT]),
      ),
    );
    mount("/settings/connections");
    await screen.findByRole("heading", { name: "Connected apps" });

    // Badges rendered from resource
    const mainBadges = await waitFor(() => {
      const els = document.querySelectorAll('[data-connection-badge="main"]');
      expect(els.length).toBe(1);
      return els;
    });
    const memBadges = document.querySelectorAll(
      '[data-connection-badge="memory"]',
    );
    expect(mainBadges[0]?.textContent).toContain("Main");
    expect(memBadges.length).toBe(2);
    expect(memBadges[0]?.textContent).toContain("Memory");

    // Memory rows omit GitHub repo reads toggle; Main row keeps it
    expect(
      screen.getByRole("switch", {
        name: /GitHub repo reads for Work MacBook/,
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("switch", {
        name: /GitHub repo reads for CI Workstation/,
      }),
    ).toBeNull();

    // Usage copy distinguishes memory grants
    expect(
      screen.getAllByText(/Personal memory only \(no workspace publish\)/),
    ).toHaveLength(2);
    expect(screen.getByText(/Revoking a/i)).toBeInTheDocument();

    // Filter tabs work
    fireEvent.click(screen.getByRole("button", { name: "Memory (2)" }));
    expect(document.querySelectorAll('[data-conn-scope="main"]')).toHaveLength(
      0,
    );
    expect(
      document.querySelectorAll('[data-conn-scope="memory"]'),
    ).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Main (1)" }));
    expect(document.querySelectorAll('[data-conn-scope="main"]')).toHaveLength(
      1,
    );
    expect(
      document.querySelectorAll('[data-conn-scope="memory"]'),
    ).toHaveLength(0);

    // Open revoke dialog for Memory grant and verify tailored copy
    fireEvent.click(screen.getByRole("button", { name: "Memory (2)" }));
    const moreBtn = screen.getByRole("button", {
      name: "More for CI Workstation",
    });
    fireEvent.pointerDown(moreBtn, { button: 0, pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).queryByText("View published versions"),
    ).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Revoke…" }));
    expect(
      await screen.findByRole("heading", { name: "Revoke Codex (Memory)?" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Your Main workspace connection stays active/),
    ).toBeInTheDocument();
  });
});

describe("Shared Memory UI (#3846): Sealed Library > Memory folder & locked Share", () => {
  const memoryPage: ArtifactSummary = {
    ...BASE_ARTIFACT,
    id: "MemArt0000000001",
    title: "Writing style: no em dashes, terse replies",
    description: "Short plain replies with no em dashes",
    visibility: "private",
    currentVersion: 3,
    folderSealed: true,
    can: {
      edit: false,
      delete: true,
      share: false,
      setVisibility: false,
      transfer: false,
      move: false,
      comment: false,
      dataWrite: false,
    },
  };

  it("when memory.enabled=false, sealed folder renders legacy FolderView with no Memory meter or locked Share button", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": false });
    const root = makeSealedRoot({ memory: undefined });
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json(root),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [memoryPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Memory" });
    expect(document.querySelector("[data-memory-folder]")).toBeNull();
    expect(document.querySelector("[data-memory-always-on-meter]")).toBeNull();
    expect(document.querySelector("[data-memory-share-btn]")).toBeNull();
  });

  it("when memory.enabled=true, renders sealed Memory folder banner, 1,500-char always-on meter, project subfolders, and interactive locked Share popover", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const root = makeSealedRoot();
    const projFolder = makeSealedProject();
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [root], nextCursor: null }),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json(root),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({
          folders: [projFolder],
          items: [memoryPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Memory" });
    expect(
      screen.getByText("Private to you, never shared"),
    ).toBeInTheDocument();
    expect(screen.getByText("Always-on rules")).toBeInTheDocument();
    expect(screen.getByText("920 / 1,500 chars")).toBeInTheDocument();
    expect(
      screen.getByText("4 rules loaded at every session start"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("14 / 100 items · 6.2 / 25 KB"),
    ).toBeInTheDocument();

    // Project subfolder row with Sealed badge, mono key, and counts
    const projList = await screen.findByRole("list", {
      name: "Project memory folders",
    });
    expect(within(projList).getByText("open-artifacts")).toBeInTheDocument();
    expect(within(projList).getByText("Sealed")).toBeInTheDocument();
    expect(
      within(projList).getByText("github.com/open-artifacts-ai/open-artifacts"),
    ).toBeInTheDocument();
    expect(
      within(projList).getByText("28 items · 11.4 KB"),
    ).toBeInTheDocument();

    // Global memories list
    expect(
      screen.getByText("Writing style: no em dashes, terse replies"),
    ).toBeInTheDocument();

    // Locked Share popover opens and closes with zero invite controls
    expect(
      screen.queryByRole("dialog", { name: "Memory sharing locked" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    const pop = await screen.findByRole("dialog", {
      name: "Memory sharing locked",
    });
    expect(
      within(pop).getByText(/sealed to your account/i),
    ).toBeInTheDocument();
    expect(within(pop).queryByRole("textbox")).toBeNull();
    fireEvent.click(within(pop).getByRole("button", { name: "Close" }));
    expect(
      screen.queryByRole("dialog", { name: "Memory sharing locked" }),
    ).toBeNull();

    // Sidebar rail shows lock icon for sealed folder
    await waitFor(() => {
      expect(document.querySelector("[data-memory-rail-lock]")).not.toBeNull();
    });
  });

  it("renders project scope meter, scope-full cap warning, and first-run empty state", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const fullProject = makeSealedProject({
      memory: {
        scope: "project",
        alwaysOnCount: 0,
        alwaysOnChars: 0,
        alwaysOnLimit: 1500,
        itemCount: 100,
        itemLimit: 100,
        bytes: 25190,
        bytesLimit: 25600,
        projectKey: "github.com/open-artifacts-ai/open-artifacts",
      },
    });
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}`, () =>
        HttpResponse.json(fullProject),
      ),
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [memoryPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    expect(screen.getByText("Project scope capacity")).toBeInTheDocument();
    expect(
      screen.getByText("Project rules win on conflict with global rules"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Scope full: 100 \/ 100 items/),
    ).toBeInTheDocument();

    // First-run empty root state
    const emptyRoot = makeSealedRoot({
      memory: {
        scope: "global",
        alwaysOnCount: 0,
        alwaysOnChars: 0,
        alwaysOnLimit: 1500,
        itemCount: 0,
        itemLimit: 100,
        bytes: 0,
        bytesLimit: 25600,
        subfolders: {},
      },
    });
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json(emptyRoot),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    await screen.findByText("No memories yet");
    expect(screen.getByText("/memory/mcp")).toBeInTheDocument();
  });

  it("sealed memory page Share panel renders locked notice with zero invite controls when memory.enabled=true", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const sealedArtifact: ArtifactSummary = {
      ...BASE_ARTIFACT,
      title: "Writing style: no em dashes, terse replies",
      visibility: "private",
      folderSealed: true,
      can: {
        edit: false,
        delete: true,
        share: false,
        setVisibility: false,
        transfer: false,
        move: false,
        comment: false,
        dataWrite: false,
      },
    };
    server.use(
      http.get(`*/api/v1/artifacts/${BASE_ARTIFACT.id}`, () =>
        HttpResponse.json(sealedArtifact),
      ),
    );
    mount(`${viewerPath(BASE_ARTIFACT.id)}?panel=open&tab=share`);
    await screen.findByText("Private to you, never shared");
    expect(
      screen.getByText(/cannot be shared with teammates/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Email" })).toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "General access" }),
    ).toBeNull();
    expect(
      seen.filter((u) => u.pathname === R.shares(BASE_ARTIFACT.id)),
    ).toEqual([]);
  });
});

describe("Shared Memory UI (#3846): Tap-confirm always-on Ask card", () => {
  it("commits with 1 click (no Decide button), styles unselected Recommended neutrally, supports Change, and rolls back on error", async () => {
    const onPick = vi.fn().mockResolvedValue(undefined);
    render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Always verify Playwright screenshots at 1280px and 390px in light and dark before publishing."
        ruleChars={98}
        currentAlwaysOnChars={920}
        onPick={onPick}
      />,
    );

    expect(
      screen.getByText("Add this rule to your Always-on global memory?"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Decide$/i })).toBeNull();

    const alwaysBtn = screen.getByRole("button", { name: /Add to Always-on/i });
    expect(alwaysBtn).not.toHaveClass("picked");
    expect(within(alwaysBtn).getByText("Recommended")).toHaveClass(
      "oa-mem-badge-rec",
    );

    // 1-click optimistic pick
    fireEvent.click(alwaysBtn);
    await waitFor(() => expect(onPick).toHaveBeenCalledWith("always"));
    expect(alwaysBtn).toHaveClass("picked");
    expect(within(alwaysBtn).getByText(/You decided/)).toBeInTheDocument();
    expect(
      screen.getByText("Decided just now. Claude Code was told."),
    ).toBeInTheDocument();

    // Change clears pick
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(null));
    expect(alwaysBtn).not.toHaveClass("picked");

    // Failed pick rolls back cleanly with visible alert
    onPick.mockRejectedValueOnce(new Error("Server refused"));
    fireEvent.click(alwaysBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Server refused",
    );
    expect(alwaysBtn).not.toHaveClass("picked");
  });

  it("blocks Add to Always-on cleanly when adding rule would exceed 1,500 chars", () => {
    render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Very long rule that pushes over the 1,500-char cap."
        ruleChars={98}
        currentAlwaysOnChars={1460}
      />,
    );
    const alwaysBtn = screen.getByRole("button", { name: /Add to Always-on/i });
    expect(alwaysBtn).toBeDisabled();
    expect(
      screen.getByText(/Exceeds the 1,500-char limit by 58 chars/),
    ).toBeInTheDocument();
    const regularBtn = screen.getByRole("button", {
      name: /^Save as regular memory/i,
    });
    expect(regularBtn).not.toBeDisabled();
  });

  it("isAlwaysOnMemoryAsk detects always-on memory proposal asks without matching regular asks", () => {
    expect(
      isAlwaysOnMemoryAsk({
        question: "Add this rule to your Always-on global memory?",
        options: [
          { id: "a", label: "Add to Always-on" },
          { id: "b", label: "Save as regular memory" },
        ],
        to: [],
        closed: false,
      }),
    ).toBe(true);
    expect(
      isAlwaysOnMemoryAsk({
        question: "Ship this PR now?",
        options: [
          { id: "a", label: "Ship it" },
          { id: "b", label: "Hold" },
        ],
        to: [],
        closed: false,
      }),
    ).toBe(false);
  });
});
