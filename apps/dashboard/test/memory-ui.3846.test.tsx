import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type ArtifactSummary,
  type CommentThread,
  DEFAULT_RUNTIME_FLAGS,
  type FolderDetail,
  MCP_PATH,
  MEMORY_LIMITS,
  MEMORY_MCP_PATH,
  type Me,
  type OAuthClient,
  R,
  viewerPath,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { MemoryAlwaysOnAskCard } from "../src/folders/MemoryAlwaysOnAskCard";
import {
  isAlwaysOnMemoryAsk,
  resolveAlwaysOnProposalOptionIds,
} from "../src/viewer/comments/asks";
import { installHarness, lastClient, mount, seen, server } from "./harness";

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
      alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
      itemCount: 14,
      itemLimit: 100,
      bytes: 6349,
      bytesLimit: MEMORY_LIMITS.globalBytes,
      subfolders: {
        [MEMORY_PROJ_ID]: {
          itemCount: 28,
          itemLimit: 100,
          bytes: 11674,
          bytesLimit: MEMORY_LIMITS.globalBytes,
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
      alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
      itemCount: 28,
      itemLimit: 100,
      bytes: 11674,
      bytesLimit: MEMORY_LIMITS.globalBytes,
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
  it("when memory.enabled=false, hides memory grants and renders zero Main/Memory badges or filter controls", async () => {
    setFlags({ "memory.enabled": false });
    server.use(
      http.get("*/api/v1/oauth-clients", () =>
        HttpResponse.json([MAIN_CLIENT, CODEX_MEMORY_CLIENT]),
      ),
    );
    mount("/settings/connections");
    await screen.findByRole("heading", { name: "Connected apps" });
    await screen.findByText("Work MacBook");
    // Memory grant must not render as a workspace connection with GitHub controls
    expect(screen.queryByText("CI Workstation")).toBeNull();
    expect(
      screen.queryByRole("switch", {
        name: /GitHub repo reads for CI Workstation/,
      }),
    ).toBeNull();
    expect(document.querySelector("[data-connection-badge]")).toBeNull();
    expect(document.querySelector("[data-conn-filter-group]")).toBeNull();
    expect(document.querySelector("[data-memory-revoke-note]")).toBeNull();
  });

  it("when memory.enabled=true, renders Main and Memory badges, endpoint paths, filter controls, hides workspace-only controls on Memory rows, and shows inline revoke confirmation banner inside Connected apps", async () => {
    setFlags({ "memory.enabled": true });
    let revokedGrantId: string | null = null;
    server.use(
      http.get("*/api/v1/oauth-clients", () =>
        HttpResponse.json(
          [MAIN_CLIENT, MEMORY_CLIENT, CODEX_MEMORY_CLIENT].filter(
            (g) => g.grantId !== revokedGrantId,
          ),
        ),
      ),
      http.delete("*/api/v1/oauth-clients/:grantId", ({ params }) => {
        revokedGrantId = String(params.grantId);
        return new HttpResponse(null, { status: 204 });
      }),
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

    // Open inline revoke confirmation banner for Memory grant inside Connected apps (NO modal!)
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

    expect(screen.queryByRole("alertdialog")).toBeNull();
    const banner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        "[data-conn-revoke-banner]",
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(
      within(banner).getByText("Revoke Codex (Memory)?"),
    ).toBeInTheDocument();
    expect(
      within(banner).getByText(
        /Codex will stop reading or saving your memory\. Your Main workspace connection stays active\./,
      ),
    ).toBeInTheDocument();

    // Cancel dismisses banner without revoking
    fireEvent.click(within(banner).getByRole("button", { name: "Cancel" }));
    expect(document.querySelector("[data-conn-revoke-banner]")).toBeNull();
    expect(revokedGrantId).toBeNull();

    // Re-open and press Escape -> dismisses inline banner without revoking
    fireEvent.pointerDown(moreBtn, { button: 0, pointerType: "mouse" });
    const menuEsc = await screen.findByRole("menu");
    fireEvent.click(within(menuEsc).getByRole("menuitem", { name: "Revoke…" }));
    await waitFor(() =>
      expect(
        document.querySelector("[data-conn-revoke-banner]"),
      ).not.toBeNull(),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("[data-conn-revoke-banner]")).toBeNull();
    expect(revokedGrantId).toBeNull();

    // Re-open and confirm Revoke deletes the grant and clears banner
    fireEvent.pointerDown(moreBtn, { button: 0, pointerType: "mouse" });
    const menu2 = await screen.findByRole("menu");
    fireEvent.click(within(menu2).getByRole("menuitem", { name: "Revoke…" }));
    const banner2 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        "[data-conn-revoke-banner]",
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(within(banner2).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revokedGrantId).toBe("g-codex-mem"));
    expect(document.querySelector("[data-conn-revoke-banner]")).toBeNull();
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
    alwaysOn: true,
    chars: 240,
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

  const memoryPageViaMeta: ArtifactSummary = {
    ...BASE_ARTIFACT,
    id: "MemArt0000000002",
    title: "Standing rules: clean up git worktrees",
    description: null,
    visibility: "private",
    currentVersion: 2,
    folderSealed: true,
    can: memoryPage.can,
  };

  const regularMemoryPage: ArtifactSummary = {
    ...BASE_ARTIFACT,
    id: "MemArt0000000003",
    title: "Local Mac environment & shell aliases",
    description: "1.4 KB",
    visibility: "private",
    currentVersion: 2,
    folderSealed: true,
    alwaysOn: false,
    chars: 1420,
    can: memoryPage.can,
  };

  it.each([makeSealedRoot(), makeSealedProject()])(
    "connects an agent from populated $name, then opens Memory setup without filtering grants (#4845)",
    async (folder) => {
      // jsdom does not implement the native dialog methods.
      HTMLDialogElement.prototype.showModal ??= function () {
        this.open = true;
      };
      HTMLDialogElement.prototype.close ??= function () {
        this.open = false;
      };
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      setFlags({ "memory.enabled": true, "folders.enabled": true });
      server.use(
        http.get(`*${R.folders}`, () =>
          HttpResponse.json({ items: [makeSealedRoot()], nextCursor: null }),
        ),
        http.get(`*${R.folder(folder.id)}`, () => HttpResponse.json(folder)),
        http.get(`*${R.folderChildren(folder.id)}`, () =>
          HttpResponse.json({
            folders: [],
            items: [memoryPage],
            nextCursor: null,
          }),
        ),
        http.get(`*${R.oauthClients}`, () =>
          HttpResponse.json([MAIN_CLIENT, MEMORY_CLIENT]),
        ),
      );
      mount(folder.parentId ? `/f/${folder.id}` : "/memory");
      await screen.findByText(memoryPage.title);
      fireEvent.click(screen.getByRole("button", { name: "Connect agent" }));
      const dialog = within(
        screen.getByRole("dialog", { name: "Connect an agent to Memory" }),
      );
      expect(
        dialog.queryByRole("radiogroup", { name: "MCP server" }),
      ).toBeNull();
      expect(dialog.getByRole("radio", { name: "OAuth" })).toBeChecked();
      const url = fixtures.me.instance.appUrl + MEMORY_MCP_PATH;
      expect(dialog.getByLabelText("Memory MCP URL")).toHaveValue(url);
      fireEvent.click(dialog.getByRole("button", { name: "Copy URL" }));
      expect(await dialog.findByText("Copied")).toBeVisible();
      expect(writeText).toHaveBeenLastCalledWith(url);
      fireEvent.mouseDown(dialog.getByRole("tab", { name: "Codex CLI" }));
      expect(dialog.queryByText("Copied")).toBeNull();
      expect(dialog.getByText("load_memory")).toBeVisible();
      fireEvent.click(dialog.getByRole("button", { name: "Copy setup" }));
      expect(await dialog.findByText("Copied")).toBeVisible();
      expect(writeText).toHaveBeenLastCalledWith(
        `codex mcp add open-artifacts-memory --url ${url}`,
      );
      fireEvent.click(dialog.getByRole("link", { name: /Manage connections/ }));
      expect(
        await screen.findByRole("radio", { name: "Memory (/memory/mcp)" }),
      ).toBeChecked();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        await screen.findByRole("button", { name: "All (2)" }),
      ).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByLabelText("Memory MCP URL")).toHaveValue(url);
    },
  );

  it("when memory.enabled=false, FolderView hides a loaded/cached sealed memory folder behind Folder not found instead of rendering cached sealed contents", async () => {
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
    await screen.findByText("Folder not found");
    expect(
      screen.queryByRole("heading", { level: 1, name: "Memory" }),
    ).toBeNull();
    expect(screen.queryByText(memoryPage.title)).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect agent" })).toBeNull();
    expect(document.querySelector("[data-folder-view]")).toBeNull();
    expect(document.querySelector("[data-memory-folder]")).toBeNull();
    expect(document.querySelector("[data-memory-always-on-meter]")).toBeNull();
    expect(document.querySelector("[data-memory-share-btn]")).toBeNull();
  });

  it("when memory.enabled=false, filters cached sealed subfolders out of FolderView and FolderTree", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": false });
    const normalParentId = "FldNormPar000001";
    const normalChildId = "FldNormChd000001";
    const normalParent: FolderDetail = {
      ...makeSealedRoot({ memory: undefined }),
      id: normalParentId,
      name: "Workspaces",
      kind: "normal",
      breadcrumb: [{ id: normalParentId, name: "Workspaces", parentId: null }],
    };
    const normalChild: FolderDetail = {
      ...makeSealedProject({ memory: undefined }),
      id: normalChildId,
      parentId: normalParentId,
      name: "Design Specs",
      kind: "normal",
      breadcrumb: [
        { id: normalParentId, name: "Workspaces", parentId: null },
        {
          id: normalChildId,
          name: "Design Specs",
          parentId: normalParentId,
        },
      ],
    };
    const cachedSealedRoot = makeSealedRoot({ memory: undefined });
    const cachedSealedChild = makeSealedProject({
      parentId: normalParentId,
      memory: undefined,
    });

    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({
          items: [normalParent, cachedSealedRoot],
          nextCursor: null,
        }),
      ),
      http.get(`*/api/v1/folders/${normalParentId}`, () =>
        HttpResponse.json(normalParent),
      ),
      http.get(`*/api/v1/folders/${normalParentId}/children`, () =>
        HttpResponse.json({
          folders: [normalChild, cachedSealedChild],
          items: [],
          nextCursor: null,
        }),
      ),
    );

    mount(`/f/${normalParentId}`);
    await screen.findByRole("heading", { level: 1, name: "Workspaces" });
    await screen.findByText("Design Specs");

    // Expand normal parent in sidebar rail to check cached children in FolderTree too
    const expandBtn = await screen.findByRole("button", {
      name: "Expand Workspaces",
    });
    fireEvent.click(expandBtn);
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-rail-item="${normalChildId}"]`),
      ).not.toBeNull();
    });

    // Neither top-level nor child sealed folders should render names or links in FolderView or FolderTree
    expect(screen.queryByText("Memory")).toBeNull();
    expect(screen.queryByText("open-artifacts")).toBeNull();
    expect(
      document.querySelector(`[data-folder-rail-item="${MEMORY_ROOT_ID}"]`),
    ).toBeNull();
    expect(
      document.querySelector(`[data-folder-rail-item="${MEMORY_PROJ_ID}"]`),
    ).toBeNull();
    expect(document.querySelector(`a[href="/f/${MEMORY_ROOT_ID}"]`)).toBeNull();
    expect(document.querySelector(`a[href="/f/${MEMORY_PROJ_ID}"]`)).toBeNull();
  });

  it("when memory.enabled=true, renders sealed Memory folder banner, 100,000-char always-on meter, Always-on blue badges + char counts, project subfolders, and no Share button", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const baseRoot = makeSealedRoot();
    const root = makeSealedRoot({
      memory: baseRoot.memory
        ? {
            ...baseRoot.memory,
            items: {
              [memoryPageViaMeta.id]: { alwaysOn: true, chars: 310 },
            },
          }
        : undefined,
    });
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
          items: [memoryPage, memoryPageViaMeta, regularMemoryPage],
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
    expect(screen.getByText("920 / 100,000 chars")).toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", { name: "Always-on memory characters" }),
    ).toHaveAttribute("aria-valuemax", String(MEMORY_LIMITS.alwaysOnChars));
    expect(
      screen.getByText("4 rules loaded at every session start"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("14 / 100 items · 6.2 / 256 KB"),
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

    // Global memories list: Always-on blue badge + per-rule char counts on always-on rows only
    const row1 = document.querySelector<HTMLElement>(
      `[data-memory-item="${memoryPage.id}"]`,
    ) as HTMLElement;
    expect(
      within(row1).getByText("Writing style: no em dashes, terse replies"),
    ).toBeInTheDocument();
    expect(within(row1).getByText("Always-on")).toHaveClass(
      "oa-mem-badge",
      "oa-mem-badge-memory",
    );
    expect(within(row1).getByText(/240 chars ·/)).toBeInTheDocument();

    const row2 = document.querySelector<HTMLElement>(
      `[data-memory-item="${memoryPageViaMeta.id}"]`,
    ) as HTMLElement;
    expect(within(row2).getByText("Always-on")).toHaveClass(
      "oa-mem-badge-memory",
    );
    expect(within(row2).getByText(/310 chars ·/)).toBeInTheDocument();

    const row3 = document.querySelector<HTMLElement>(
      `[data-memory-item="${regularMemoryPage.id}"]`,
    ) as HTMLElement;
    expect(within(row3).queryByText("Always-on")).toBeNull();
    expect(within(row3).queryByText(/1,420 chars/)).toBeNull();

    // Memory is private and never shareable: the header has no Share
    // button and no locked Share popover, only the private badge.
    const header = document.querySelector<HTMLElement>(
      "[data-memory-folder] [data-folder-header]",
    ) as HTMLElement;
    expect(header).not.toBeNull();
    expect(within(header).queryByRole("button", { name: /share/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
    expect(document.querySelector("[data-memory-share-btn]")).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Memory sharing locked" }),
    ).toBeNull();
    expect(
      within(header).getByText("Private to you, never shared"),
    ).toBeInTheDocument();

    // #4374+#4384: sealed Memory folder is now filtered out of the sidebar tree
    // (Memory is promoted to Primary nav with a Sparkles icon, no lock icon).
    expect(document.querySelector("[data-memory-rail-lock]")).toBeNull();
    expect(
      document.querySelector(`[data-folder-rail-item="${MEMORY_ROOT_ID}"]`),
    ).toBeNull();
  });

  it("renders the project scope meter and scope-full cap warning", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const fullProject = makeSealedProject({
      memory: {
        scope: "project",
        alwaysOnCount: 0,
        alwaysOnChars: 0,
        alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
        itemCount: 100,
        itemLimit: 100,
        bytes: 25190,
        bytesLimit: MEMORY_LIMITS.globalBytes,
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
  });

  it("limits the empty folder's setup instructions to users who can connect", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const emptyRoot = makeSealedRoot({
      memory: {
        scope: "global",
        alwaysOnCount: 0,
        alwaysOnChars: 0,
        alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
        itemCount: 0,
        itemLimit: 100,
        bytes: 0,
        bytesLimit: MEMORY_LIMITS.globalBytes,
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
    expect(screen.getByText("Connect agent")).toBeVisible();

    // A revoke-only account keeps its sealed folder without setup copy.
    act(() => {
      lastClient.setQueryData<Me>(
        qk.me,
        (me) =>
          me && {
            ...me,
            auth: {
              method: "google",
              readOnly: true,
              cap: "restricted",
              expiresAt: null,
            },
          },
      );
    });
    await waitFor(() => expect(screen.queryByText("/memory/mcp")).toBeNull());
    expect(screen.queryByText("Connect agent")).toBeNull();
    expect(screen.getByText("No memories yet")).toBeVisible();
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
    expect(
      await screen.findByText("Decided just now. Claude Code was told."),
    ).toBeInTheDocument();
    expect(alwaysBtn).toHaveClass("picked");
    expect(within(alwaysBtn).getByText(/You decided/)).toBeInTheDocument();

    // Change clears pick
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(null));
    await waitFor(() => expect(alwaysBtn).not.toHaveClass("picked"));

    // Failed pick rolls back cleanly with visible alert
    onPick.mockRejectedValueOnce(new Error("Server refused"));
    fireEvent.click(alwaysBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Server refused",
    );
    expect(alwaysBtn).not.toHaveClass("picked");
  });

  it("shows pending status while answer request is in flight and only shows agent-told copy after resolution", async () => {
    let resolvePick!: () => void;
    let rejectSecondPick!: (err: Error) => void;
    const onPick = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolvePick = res;
          }),
      )
      .mockImplementationOnce(() => Promise.resolve())
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectSecondPick = rej;
          }),
      );

    render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Prefer concise diffs."
        ruleChars={21}
        currentAlwaysOnChars={400}
        onPick={onPick}
      />,
    );

    const alwaysBtn = screen.getByRole("button", { name: /Add to Always-on/i });
    fireEvent.click(alwaysBtn);

    // While pending: MUST show pending status and MUST NOT claim agent was told
    expect(
      await screen.findByText("Sending your decision..."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/was told/i)).toBeNull();
    expect(screen.queryByText(/^Decided /i)).toBeNull();
    expect(alwaysBtn).toBeDisabled();

    // Resolve request -> now confirmed copy appears and pending status clears
    resolvePick();
    expect(
      await screen.findByText("Decided just now. Claude Code was told."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Sending your decision...")).toBeNull();

    // Clear pick and verify rejected request never claims agent was told
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await screen.findByText("One click confirms. No standalone Decide button.");

    fireEvent.click(alwaysBtn);
    expect(
      await screen.findByText("Sending your decision..."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/was told/i)).toBeNull();

    rejectSecondPick(new Error("Network offline"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Network offline",
    );
    expect(screen.queryByText(/was told/i)).toBeNull();
    expect(screen.queryByText("Sending your decision...")).toBeNull();
  });

  it("resolveAlwaysOnProposalOptionIds never maps two choices to the same option ID when optional fields are omitted", () => {
    // Explicit always maps to index 1 ("opt-b") while regular is omitted:
    // regular MUST NOT fall back to ask.options[1] ("opt-b") and collide!
    const partialOverlap = resolveAlwaysOnProposalOptionIds({
      options: [{ id: "opt-a" }, { id: "opt-b" }, { id: "opt-c" }],
      memoryProposal: {
        options: { always: "opt-b" },
      },
    });
    expect(partialOverlap.always).toBe("opt-b");
    expect(partialOverlap.regular).toBeUndefined();
    expect(partialOverlap.discard).toBe("opt-c");
    const nonEmptyOverlap = Object.values(partialOverlap).filter(Boolean);
    expect(new Set(nonEmptyOverlap).size).toBe(nonEmptyOverlap.length);

    // Canonical id "always" placed at index 1 with no explicit mapping:
    // regular MUST NOT fall back to index 1 ("always")!
    const canonicalAtWrongIndex = resolveAlwaysOnProposalOptionIds({
      options: [{ id: "custom-0" }, { id: "always" }, { id: "custom-2" }],
      memoryProposal: {},
    });
    expect(canonicalAtWrongIndex.always).toBe("always");
    expect(canonicalAtWrongIndex.regular).toBeUndefined();
    expect(canonicalAtWrongIndex.discard).toBe("custom-2");
    const nonEmptyCanonical = Object.values(canonicalAtWrongIndex).filter(
      Boolean,
    );
    expect(new Set(nonEmptyCanonical).size).toBe(nonEmptyCanonical.length);

    // Duplicate explicit mapping never assigns the same id twice
    const dupExplicit = resolveAlwaysOnProposalOptionIds({
      options: [{ id: "opt-a" }, { id: "opt-b" }],
      memoryProposal: {
        options: { always: "opt-a", regular: "opt-a" },
      },
    });
    expect(dupExplicit.always).toBe("opt-a");
    expect(dupExplicit.regular).toBeUndefined();
    expect(dupExplicit.discard).toBeUndefined();
  });

  it("blocks Add to Always-on cleanly when adding rule would exceed the 100,000-char limit", () => {
    const MAX = MEMORY_LIMITS.alwaysOnChars;
    expect(MAX).toBe(100_000);
    render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Very long rule that pushes over the always-on cap."
        ruleChars={98}
        currentAlwaysOnChars={MAX - 40}
      />,
    );
    const alwaysBtn = screen.getByRole("button", { name: /Add to Always-on/i });
    expect(alwaysBtn).toBeDisabled();
    // 99,960 + 1 newline separator + 98 = 100,059 -> exceeds 100,000 by 59 chars.
    expect(
      screen.getByText(/Exceeds the 100,000-char limit by 59 chars/),
    ).toBeInTheDocument();
    const regularBtn = screen.getByRole("button", {
      name: /^Save as regular memory/i,
    });
    expect(regularBtn).not.toBeDisabled();
  });

  it("Codex v6 Finding 6: projected always-on char total includes the +1 newline separator iff currentAlwaysOnChars > 0", () => {
    const MAX = MEMORY_LIMITS.alwaysOnChars;
    // When currentAlwaysOnChars === 0, no newline separator is added: 0 + 100,000 = 100,000 (fits).
    const first = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="First always-on rule."
        ruleChars={MAX}
        currentAlwaysOnChars={0}
      />,
    );
    expect(
      within(first.container).getByRole("button", {
        name: /Add to Always-on/i,
      }),
    ).not.toBeDisabled();
    expect(
      within(first.container).getByText(/0 → 100,000 \/ 100,000 chars/),
    ).toBeInTheDocument();
    first.unmount();

    // When currentAlwaysOnChars > 0, joining rules with "\n" adds +1 char:
    // 80,000 + 1 + 20,000 = 100,001 -> exceeds 100,000 by 1 char (blocked!).
    const boundaryOver = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Boundary over by 1."
        ruleChars={20_000}
        currentAlwaysOnChars={80_000}
      />,
    );
    expect(
      within(boundaryOver.container).getByRole("button", {
        name: /Add to Always-on/i,
      }),
    ).toBeDisabled();
    expect(
      within(boundaryOver.container).getByText(
        /Exceeds the 100,000-char limit by 1 chars/,
      ),
    ).toBeInTheDocument();
    expect(
      within(boundaryOver.container).getByText(
        /80,000 → 100,001 \/ 100,000 chars/,
      ),
    ).toBeInTheDocument();
    boundaryOver.unmount();

    // 80,000 + 1 + 19,999 = 100,000 -> fits exact limit (enabled!).
    const boundaryFit = render(
      <MemoryAlwaysOnAskCard
        agentName="Claude Code"
        ruleText="Boundary exact fit."
        ruleChars={19_999}
        currentAlwaysOnChars={80_000}
      />,
    );
    expect(
      within(boundaryFit.container).getByRole("button", {
        name: /Add to Always-on/i,
      }),
    ).not.toBeDisabled();
    expect(
      within(boundaryFit.container).getByText(
        /80,000 → 100,000 \/ 100,000 chars/,
      ),
    ).toBeInTheDocument();
    boundaryFit.unmount();
  });

  it("isAlwaysOnMemoryAsk matches strictly on structured memoryProposal.kind and never mislabels free-text asks", () => {
    // Unrelated ask whose free text happens to mention "always-on" and "memory" -> MUST NOT match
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
    ).toBe(false);

    // Structured memory proposal -> matches
    expect(
      isAlwaysOnMemoryAsk({
        question: "Add this rule to your Always-on global memory?",
        memoryProposal: {
          kind: "always_on_memory",
          ruleText: "Keep replies brief.",
          ruleChars: 19,
          currentAlwaysOnChars: 920,
        },
        options: [
          { id: "always", label: "Add to Always-on" },
          { id: "regular", label: "Save as regular memory" },
          { id: "discard", label: "Don't save" },
        ],
        to: [],
        closed: false,
      }),
    ).toBe(true);
  });

  it("real AskBlock renderer mounts MemoryAlwaysOnAskCard for structured memory proposals and never mislabels unrelated asks", async () => {
    setFlags({ "memory.enabled": true });
    let answeredOptionId: string | null = null;
    const baseAuthor = {
      kind: "agent" as const,
      id: "g:claude",
      name: "Claude Code",
      product: "Claude Code",
      me: false,
    };
    const meTarget = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: fixtures.me.user.name ?? "Leo",
      me: true,
    };

    const structuredThread: CommentThread = {
      id: "ThrMemProp000001",
      version: 1,
      anchor: { kind: "note" },
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      comments: [
        {
          id: "CmtMemProp000001",
          author: baseAuthor,
          body: "",
          createdAt: "2026-12-10T00:00:00.000Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: {
            question: "Add this rule to your Always-on global memory?",
            memoryProposal: {
              kind: "always_on_memory",
              ruleText:
                "Always verify Playwright screenshots at 1280px and 390px in light and dark before publishing.",
              ruleChars: 98,
              currentAlwaysOnChars: 920,
              options: {
                always: "opt-always",
                regular: "opt-regular",
                discard: "opt-discard",
              },
            },
            options: [
              { id: "opt-always", label: "Add to Always-on" },
              { id: "opt-regular", label: "Save as regular memory" },
              { id: "opt-discard", label: "Don't save" },
            ],
            recommended: {
              optionId: "opt-always",
              why: "Applies to every session.",
            },
            to: [meTarget],
            decider: meTarget,
            role: "decide",
            closed: false,
          },
        },
      ],
    };

    const unrelatedThread: CommentThread = {
      id: "ThrRegular000001",
      version: 1,
      anchor: { kind: "note" },
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-10T00:01:00.000Z",
      comments: [
        {
          id: "CmtRegular000001",
          author: baseAuthor,
          body: "",
          createdAt: "2026-12-10T00:01:00.000Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: {
            question: "Should always-on cache memory stay enabled for workers?",
            options: [
              { id: "a", label: "Add to Always-on cache" },
              { id: "b", label: "Keep on-demand" },
            ],
            to: [meTarget],
            decider: meTarget,
            role: "decide",
            closed: false,
          },
        },
      ],
    };

    const firstComment = structuredThread.comments[0];
    if (!firstComment?.ask) {
      throw new Error("structuredThread must have an ask comment");
    }
    const baseStructuredAsk = firstComment.ask;
    const answeredUrl = `*${R.commentAnswer(BASE_ARTIFACT.id, structuredThread.id, firstComment.id)}`;

    server.use(
      http.get(`*/api/v1/artifacts/${BASE_ARTIFACT.id}/comments`, () =>
        HttpResponse.json({
          threads: [structuredThread, unrelatedThread],
          open: 2,
          truncated: false,
        }),
      ),
      http.post(answeredUrl, async ({ request }) => {
        const body = (await request.json()) as { optionId?: string };
        answeredOptionId = body.optionId ?? null;
        return HttpResponse.json({
          ...firstComment,
          ask: {
            ...baseStructuredAsk,
            answer: {
              optionId: answeredOptionId ?? undefined,
              by: meTarget,
              at: "2026-12-10T00:02:00.000Z",
              typed: true,
              yes: true,
            },
          },
        });
      }),
    );

    mount(`${viewerPath(BASE_ARTIFACT.id)}?panel=open&tab=comments`);

    // Exactly ONE structured memory proposal card renders (not the unrelated ask!)
    const memCard = await waitFor(() => {
      const cards = document.querySelectorAll("[data-memory-always-on-ask]");
      expect(cards).toHaveLength(1);
      return cards[0] as HTMLElement;
    });
    expect(
      within(memCard).getByText(/Global memory · \+98 chars/),
    ).toBeInTheDocument();
    expect(within(memCard).getByText("Personal memory")).toBeInTheDocument();

    // Unrelated ask discussing "always-on cache memory" renders normally without Personal memory label
    expect(
      screen.getByText(
        "Should always-on cache memory stay enabled for workers?",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Personal memory")).toHaveLength(1);

    // 1-click pick on the wired MemoryAlwaysOnAskCard sends the mapped optionId to the server
    fireEvent.click(
      within(memCard).getByRole("button", { name: /Add to Always-on/i }),
    );
    await waitFor(() => expect(answeredOptionId).toBe("opt-always"));
  });
});

describe("Shared Memory UI (#3846): Revoke button WCAG AA contrast tokens", () => {
  const relativeLuminance = (hex: string): number => {
    const clean = hex.trim().replace(/^#/, "");
    const channels = [0, 2, 4].map((i) => {
      const v = Number.parseInt(clean.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    const [r = 0, g = 0, b = 0] = channels;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };

  const contrastRatio = (fg: string, bg: string): number => {
    const l1 = relativeLuminance(fg);
    const l2 = relativeLuminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  it("maintains >= 4.5:1 text and >= 3:1 border WCAG contrast for .oa-mem-btn-danger in light and dark (normal + hover)", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/folders/memoryUi.css"),
      "utf8",
    );
    const tokensCss = readFileSync(
      resolve(__dirname, "../../../packages/ui/src/tokens/tokens.css"),
      "utf8",
    );

    const btnRule = css.match(/\.oa-mem-btn-danger\s*\{[^}]*\}/)?.[0] ?? "";
    const hoverRule =
      css.match(
        /\.oa-mem-btn-danger:hover:not\(:disabled\)\s*\{[^}]*\}/,
      )?.[0] ?? "";
    expect(btnRule).toContain("background: var(--oa-danger-soft)");
    expect(btnRule).toContain("color: var(--oa-danger)");
    expect(btnRule).toContain("border-color: var(--oa-danger)");
    expect(hoverRule).toContain("color: var(--oa-danger)");
    expect(hoverRule).toContain("border-color: var(--oa-danger)");
    expect(css).not.toContain("--oa-mem-danger-");

    const pickToken = (block: string, name: string): string => {
      const m = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`));
      expect(m, `missing token ${name}`).not.toBeNull();
      return (m as RegExpMatchArray)[1] as string;
    };

    const lightBlock = tokensCss.match(/:root\s*\{[^}]*\}/)?.[0] ?? "";
    const darkMediaBlock =
      tokensCss.match(
        /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{[^}]*\}/,
      )?.[0] ?? "";
    const darkAttrBlock =
      tokensCss.match(/:root\[data-theme="dark"\]\s*\{[^}]*\}/)?.[0] ?? "";

    for (const block of [lightBlock, darkMediaBlock, darkAttrBlock]) {
      const fg = pickToken(block, "--oa-danger");
      const bg = pickToken(block, "--oa-danger-soft");
      const surface = pickToken(block, "--oa-surface");
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg, surface)).toBeGreaterThanOrEqual(3);
    }
  });
});
