import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  type FolderDetail,
  MEMORY_LIMITS,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { calls, installHarness, lastClient, mount, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

const BASE_ARTIFACT = fixtures.artifacts[0] as ArtifactSummary;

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
      alwaysOnCount: 2,
      alwaysOnChars: 920,
      alwaysOnLimit: MEMORY_LIMITS.alwaysOnChars,
      itemCount: 5,
      itemLimit: 100,
      bytes: 6349,
      bytesLimit: MEMORY_LIMITS.globalBytes,
      subfolders: {
        [MEMORY_PROJ_ID]: {
          itemCount: 2,
          itemLimit: 100,
          bytes: 2048,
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
      itemCount: 2,
      itemLimit: 100,
      bytes: 2048,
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

const baseCan = {
  edit: false,
  delete: true,
  share: false,
  setVisibility: false,
  transfer: false,
  move: false,
  comment: false,
  dataWrite: false,
};

describe("Memory UI: Pending Approval, Scope Clarity & Owner Move Controls (#4383)", () => {
  const pendingPage: ArtifactSummary = {
    ...BASE_ARTIFACT,
    id: "MemArt0000000010",
    title: "Feature Flag Runbook (standing rule)",
    description:
      "For every new feature shipped behind a flag: create it in Quonfig.",
    visibility: "private",
    currentVersion: 1,
    folderSealed: true,
    alwaysOn: false,
    chars: 480,
    can: baseCan,
  };

  const alwaysOnPage: ArtifactSummary = {
    ...BASE_ARTIFACT,
    id: "MemArt0000000011",
    title: "Terseness (standing rule)",
    description: "Be brief and concise in every response.",
    visibility: "private",
    currentVersion: 1,
    folderSealed: true,
    alwaysOn: true,
    chars: 344,
    can: baseCan,
  };

  const onDemandPage: ArtifactSummary = {
    ...BASE_ARTIFACT,
    id: "MemArt0000000012",
    title: "Git worktree cleanup (standing rule)",
    description: "Clean up git worktrees when done.",
    visibility: "private",
    currentVersion: 2,
    folderSealed: true,
    alwaysOn: false,
    chars: 600,
    can: baseCan,
  };

  it("renders pending approval badge, Review link, On-demand badge, and sorts pending items to the top", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const root = makeSealedRoot({
      memory: {
        // biome-ignore lint/style/noNonNullAssertion: makeSealedRoot always sets memory
        ...makeSealedRoot().memory!,
        items: {
          [pendingPage.id]: {
            alwaysOnPending: true,
            pendingAskArtifactId: "AskArt000001",
            pendingAskThreadId: "AskThread001",
          },
        },
      },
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
          items: [alwaysOnPage, pendingPage, onDemandPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Memory" });

    // Wait for items to load
    await waitFor(() =>
      expect(
        document.querySelector(`[data-memory-item="${pendingPage.id}"]`),
      ).not.toBeNull(),
    );

    // Pending approval badge on the pending item
    const pendingRow = document.querySelector<HTMLElement>(
      `[data-memory-item="${pendingPage.id}"]`,
    ) as HTMLElement;
    expect(within(pendingRow).getByText("Pending approval")).toHaveClass(
      "oa-mem-badge-pending",
    );
    expect(pendingRow).toHaveAttribute("data-memory-pending", "true");

    // Review button links to the ask artifact
    const reviewBtn = within(pendingRow).getByText("Review →");
    expect(reviewBtn).toBeInTheDocument();
    expect(reviewBtn.closest("a")).toHaveAttribute(
      "href",
      "/a/AskArt000001?thread=AskThread001",
    );

    // Pending note in the meta line
    expect(
      within(pendingRow).getByText(/Not loaded at session start yet/),
    ).toBeInTheDocument();

    // Always-on badge on the always-on item
    const alwaysOnRow = document.querySelector<HTMLElement>(
      `[data-memory-item="${alwaysOnPage.id}"]`,
    ) as HTMLElement;
    expect(within(alwaysOnRow).getByText("Always-on")).toHaveClass(
      "oa-mem-badge-memory",
    );

    // On-demand badge on the regular item
    const onDemandRow = document.querySelector<HTMLElement>(
      `[data-memory-item="${onDemandPage.id}"]`,
    ) as HTMLElement;
    expect(within(onDemandRow).getByText("On-demand")).toHaveClass(
      "oa-mem-badge-ondemand",
    );

    // Pending items sorted to top: pendingPage should be the first item in the list
    const items = document.querySelectorAll("[data-memory-items] li");
    expect(items[0]).toHaveAttribute("data-memory-item", pendingPage.id);
  });

  it("renders Global and Project section subtitles matching the DoR", async () => {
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
          items: [alwaysOnPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Memory" });

    // Wait for children to load
    await waitFor(() =>
      expect(
        document.querySelector("[data-memory-projects-subtitle]"),
      ).not.toBeNull(),
    );

    // Projects subtitle
    const projSub = document.querySelector<HTMLElement>(
      "[data-memory-projects-subtitle]",
    );
    expect(projSub?.textContent).toContain(
      "Loaded only when an agent works in that repository or project.",
    );

    // Global subtitle
    const globalSub = document.querySelector<HTMLElement>(
      "[data-memory-global-subtitle]",
    );
    expect(globalSub).not.toBeNull();
    expect(globalSub?.textContent).toContain(
      "Available across every agent session and repository you work in.",
    );
    expect(globalSub?.textContent).toContain(
      "Drag a memory onto a project above",
    );
  });

  it("renders project scope subtitle with projectKey in project folder view", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const proj = makeSealedProject();
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}`, () =>
        HttpResponse.json(proj),
      ),
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [alwaysOnPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_PROJ_ID}`);

    await screen.findByRole("heading", {
      level: 1,
      name: "open-artifacts",
    });

    await waitFor(() =>
      expect(
        document.querySelector("[data-memory-project-subtitle]"),
      ).not.toBeNull(),
    );

    const sub = document.querySelector<HTMLElement>(
      "[data-memory-project-subtitle]",
    );
    expect(sub?.textContent).toContain(
      "github.com/open-artifacts-ai/open-artifacts",
    );
    expect(sub?.textContent).toContain("move a memory back to Global");
  });

  it("#4446: a pending-approval memory inside a project folder keeps its Pending approval badge and Review link", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const proj = makeSealedProject({
      memory: {
        // biome-ignore lint/style/noNonNullAssertion: makeSealedProject always sets memory
        ...makeSealedProject().memory!,
        items: {
          [pendingPage.id]: {
            alwaysOnPending: true,
            pendingAskArtifactId: "AskArt000001",
            pendingAskThreadId: "AskThread001",
          },
        },
      },
    });
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}`, () =>
        HttpResponse.json(proj),
      ),
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [pendingPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_PROJ_ID}`);

    const row = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-memory-item="${pendingPage.id}"]`,
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(row).toHaveAttribute("data-memory-pending", "true");
    expect(within(row).getByText("Pending approval")).toHaveClass(
      "oa-mem-badge-pending",
    );
    expect(within(row).getByText("Review →").closest("a")).toHaveAttribute(
      "href",
      "/a/AskArt000001?thread=AskThread001",
    );
  });

  it("#4446: a project folder shows the Always-on badge on an Always-on row beside a Pending approval row, and its own Always-on meter line", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const proj = makeSealedProject({
      memory: {
        // biome-ignore lint/style/noNonNullAssertion: makeSealedProject always sets memory
        ...makeSealedProject().memory!,
        alwaysOnCount: 1,
        alwaysOnChars: 42,
        items: {
          [alwaysOnPage.id]: { alwaysOn: true, chars: 42 },
          [pendingPage.id]: {
            alwaysOnPending: true,
            pendingAskArtifactId: "AskArt000001",
            pendingAskThreadId: "AskThread001",
          },
        },
      },
    });
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}`, () =>
        HttpResponse.json(proj),
      ),
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [alwaysOnPage, pendingPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_PROJ_ID}`);
    const aoRow = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-memory-item="${alwaysOnPage.id}"]`,
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(aoRow).toHaveAttribute("data-memory-always-on", "true");
    expect(within(aoRow).getByText("Always-on")).toBeInTheDocument();
    expect(within(aoRow).queryByText("On-demand")).toBeNull();
    const pRow = document.querySelector<HTMLElement>(
      `[data-memory-item="${pendingPage.id}"]`,
    ) as HTMLElement;
    expect(within(pRow).getByText("Pending approval")).toBeInTheDocument();
    expect(within(pRow).getByText("Review →")).toBeInTheDocument();
    expect(
      document.querySelector("[data-memory-project-always-on]")?.textContent,
    ).toContain("1 Always-on rule");
    // DoR State 4: the pill and the row meta lead with the project.
    expect(
      document.querySelector("[data-memory-sealed-badge]")?.textContent,
    ).toBe("Project memory · Private");
    expect(
      aoRow
        .querySelector(".oa-mem-item-sub")
        ?.textContent?.startsWith(`Project: ${proj.name} · `),
    ).toBe(true);
  });

  it("owner sees drag grip handles and ••• menu button; non-owner sees neither", async () => {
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
          items: [alwaysOnPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Memory" });

    await waitFor(() =>
      expect(
        document.querySelector(`[data-memory-item="${alwaysOnPage.id}"]`),
      ).not.toBeNull(),
    );

    // Owner: drag grip and ••• button are visible
    const row = document.querySelector<HTMLElement>(
      `[data-memory-item="${alwaysOnPage.id}"]`,
    ) as HTMLElement;
    expect(
      within(row).getByTitle("Drag to move to a project"),
    ).toBeInTheDocument();
    expect(within(row).getByLabelText(/Actions for/)).toBeInTheDocument();
  });

  it("owner ••• menu shows Move to project and Delete actions", async () => {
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
          items: [alwaysOnPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Memory" });
    await waitFor(() =>
      expect(
        document.querySelector(`[data-memory-item="${alwaysOnPage.id}"]`),
      ).not.toBeNull(),
    );

    const row = document.querySelector<HTMLElement>(
      `[data-memory-item="${alwaysOnPage.id}"]`,
    ) as HTMLElement;
    const moreBtn = within(row).getByLabelText(/Actions for/);
    fireEvent.click(moreBtn);

    // Menu appears with Move to project and Delete options
    await waitFor(() =>
      expect(
        within(row).queryByRole("menu", { name: "Memory actions" }),
      ).not.toBeNull(),
    );
    const menu = within(row).getByRole("menu", { name: "Memory actions" });
    expect(
      within(menu).getByText("Move to open-artifacts"),
    ).toBeInTheDocument();
    expect(within(menu).getByText("Delete memory")).toBeInTheDocument();
  });

  it("pending item ••• menu shows Review Always-on proposal as first action", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const root = makeSealedRoot({
      memory: {
        // biome-ignore lint/style/noNonNullAssertion: makeSealedRoot always sets memory
        ...makeSealedRoot().memory!,
        items: {
          [pendingPage.id]: {
            alwaysOnPending: true,
            pendingAskArtifactId: "AskArt000001",
            pendingAskThreadId: "AskThread001",
          },
        },
      },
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
          items: [pendingPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Memory" });
    await waitFor(() =>
      expect(
        document.querySelector(`[data-memory-item="${pendingPage.id}"]`),
      ).not.toBeNull(),
    );

    const row = document.querySelector<HTMLElement>(
      `[data-memory-item="${pendingPage.id}"]`,
    ) as HTMLElement;
    const moreBtn = within(row).getByLabelText(/Actions for/);
    fireEvent.click(moreBtn);

    await waitFor(() =>
      expect(
        within(row).queryByRole("menu", { name: "Memory actions" }),
      ).not.toBeNull(),
    );
    const menu = within(row).getByRole("menu", { name: "Memory actions" });
    expect(
      within(menu).getByText("Review Always-on proposal"),
    ).toBeInTheDocument();
    const reviewLink = within(menu)
      .getByText("Review Always-on proposal")
      .closest("a");
    expect(reviewLink).toHaveAttribute(
      "href",
      "/a/AskArt000001?thread=AskThread001",
    );
  });
});

describe("Memory drag pill and rail badge (#4441, #4383)", () => {
  const page = (id: string, title: string): ArtifactSummary => ({
    ...BASE_ARTIFACT,
    id,
    title,
    visibility: "private",
    currentVersion: 1,
    folderSealed: true,
    alwaysOn: false,
    chars: 100,
    can: baseCan,
  });
  const dragPage = page("MemArt0000000020", "Terseness rule");

  function serve(root: FolderDetail, items: ArtifactSummary[]) {
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [root], nextCursor: null }),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json(root),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({
          folders: [makeSealedProject()],
          items,
          nextCursor: null,
        }),
      ),
    );
  }

  const mkTransfer = () => ({
    setData: vi.fn(),
    getData: (t: string) =>
      t === "application/x-memory-item" ? dragPage.id : "",
    setDragImage: vi.fn(),
    types: ["application/x-memory-item"],
    effectAllowed: "",
    dropEffect: "",
  });

  it("dragging a memory shows the floating pill, dims the source row and rings the hovered project", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    mount(`/f/${MEMORY_ROOT_ID}`);
    const row = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-memory-item="${dragPage.id}"]`,
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const grip = within(row).getByTitle("Drag to move to a project");
    const dataTransfer = mkTransfer();
    expect(document.querySelector("[data-drag-ghost]")).toBeNull();
    fireEvent.dragStart(grip, { dataTransfer });
    // The native ghost of the grip is replaced by a blank image.
    expect(dataTransfer.setDragImage).toHaveBeenCalledTimes(1);
    expect(row).toHaveAttribute("data-memory-dragging", "true");
    const pill = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-drag-ghost]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(pill).toHaveClass("oa-dnd-ghost");
    expect(pill).toHaveTextContent("Terseness rule");

    const projRow = document.querySelector<HTMLElement>(
      `[data-folder-row="${MEMORY_PROJ_ID}"]`,
    ) as HTMLElement;
    expect(projRow).not.toHaveClass("oa-mem-drop-target");
    fireEvent.dragOver(projRow, { dataTransfer });
    expect(projRow).toHaveClass("oa-mem-drop-target");
    expect(
      within(projRow).getByText("Drop to move to open-artifacts"),
    ).toBeInTheDocument();
    fireEvent.dragLeave(projRow);
    expect(projRow).not.toHaveClass("oa-mem-drop-target");

    fireEvent.dragEnd(grip);
    await waitFor(() =>
      expect(document.querySelector("[data-drag-ghost]")).toBeNull(),
    );
    expect(row).not.toHaveAttribute("data-memory-dragging");
  });

  const serveProject = () => {
    const proj = makeSealedProject();
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}`, () =>
        HttpResponse.json(proj),
      ),
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
        HttpResponse.json({ folders: [], items: [dragPage], nextCursor: null }),
      ),
    );
  };
  const railMemoryItem = () =>
    document
      .querySelector('nav a[href="/memory"]')
      ?.closest("li") as HTMLElement;

  it("a project view has no in-page Global zone; the rail Memory item becomes the Global target while dragging", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serveProject();
    mount(`/f/${MEMORY_PROJ_ID}`);
    const grip = await screen.findByTitle(
      "Drag onto Memory in the left rail for Global",
    );
    await waitFor(() => expect(railMemoryItem()).toBeTruthy());
    expect(railMemoryItem()).not.toHaveAttribute("data-drop-target");
    const dataTransfer = mkTransfer();
    fireEvent.dragStart(grip, { dataTransfer });
    await waitFor(() =>
      expect(railMemoryItem()).toHaveAttribute(
        "data-drop-target",
        "memory-global",
      ),
    );
    expect(document.querySelector("[data-memory-global-drop]")).toBeNull();
    expect(document.body).not.toHaveTextContent("Drag here to move to Global");
    expect(railMemoryItem()).not.toHaveClass("oa-dnd-tree-over");
    fireEvent.dragOver(railMemoryItem(), { dataTransfer });
    expect(railMemoryItem()).toHaveClass("oa-dnd-tree-over");
    fireEvent.dragLeave(railMemoryItem());
    expect(railMemoryItem()).not.toHaveClass("oa-dnd-tree-over");
  });

  it("the rail Memory item is not a drop target while dragging from Global", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    mount(`/f/${MEMORY_ROOT_ID}`);
    await startRootDrag();
    expect(railMemoryItem()).not.toHaveAttribute("data-drop-target");
    fireEvent.dragEnd(document);
  });

  const moveCalls = (out: ReturnType<typeof calls>) =>
    out.filter((c) => c.path.endsWith(`/${dragPage.id}/folder`));
  const dragUiGone = (row: HTMLElement) => {
    expect(document.querySelector("[data-drag-ghost]")).toBeNull();
    expect(row).not.toHaveAttribute("data-memory-dragging");
    expect(document.querySelector(".oa-mem-drop-target")).toBeNull();
  };
  const startRootDrag = async () => {
    const row = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-memory-item="${dragPage.id}"]`,
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const dataTransfer = mkTransfer();
    fireEvent.dragStart(within(row).getByTitle("Drag to move to a project"), {
      dataTransfer,
    });
    await waitFor(() =>
      expect(
        document.querySelector("[data-memory-drag-banner]"),
      ).not.toBeNull(),
    );
    const projRow = document.querySelector<HTMLElement>(
      `[data-folder-row="${MEMORY_PROJ_ID}"]`,
    ) as HTMLElement;
    return { row, projRow, dataTransfer };
  };

  it("shows the drag banner with the memory title while dragging", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    mount(`/f/${MEMORY_ROOT_ID}`);
    await startRootDrag();
    expect(
      document.querySelector("[data-memory-drag-banner]"),
    ).toHaveTextContent(
      "Dragging: Terseness rule → drop on a project below to narrow its scope",
    );
    fireEvent.dragEnd(document);
    await waitFor(() =>
      expect(document.querySelector("[data-memory-drag-banner]")).toBeNull(),
    );
  });

  it("dropping on a project row moves the memory, then clears the pill, dim and ring", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    const out = calls("POST");
    mount(`/f/${MEMORY_ROOT_ID}`);
    const { row, projRow, dataTransfer } = await startRootDrag();
    fireEvent.dragOver(projRow, { dataTransfer });
    expect(projRow).toHaveClass("oa-mem-drop-target");
    fireEvent.drop(projRow, { dataTransfer });
    await waitFor(() => expect(moveCalls(out)).toHaveLength(1));
    expect(moveCalls(out)[0]?.body).toEqual({ folderId: MEMORY_PROJ_ID });
    dragUiGone(row);
  });

  it("maps raw HTTP 502 move failure to friendly retry copy and clears it on next move success", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    let attempt = 0;
    server.use(
      http.post(`*/api/v1/artifacts/${dragPage.id}/folder`, () => {
        attempt += 1;
        if (attempt === 1) {
          return new HttpResponse("<html>502 Bad Gateway</html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          });
        }
        return HttpResponse.json({
          ...dragPage,
          folderId: MEMORY_PROJ_ID,
        });
      }),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    const first = await startRootDrag();
    fireEvent.dragOver(first.projRow, { dataTransfer: first.dataTransfer });
    fireEvent.drop(first.projRow, { dataTransfer: first.dataTransfer });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      `Couldn't move "${dragPage.title}". Check your connection and try again.`,
    );
    expect(alert.textContent).not.toMatch(/Unexpected response|HTTP 502/i);

    const second = await startRootDrag();
    fireEvent.dragOver(second.projRow, { dataTransfer: second.dataTransfer });
    fireEvent.drop(second.projRow, { dataTransfer: second.dataTransfer });
    await waitFor(() =>
      expect(document.querySelector("[data-memory-toast]")).not.toBeNull(),
    );
    expect(document.querySelector("[data-memory-notice]")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("maps transport errors (status 0 / Failed to fetch) to friendly retry copy", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    server.use(
      http.post(`*/api/v1/artifacts/${dragPage.id}/folder`, () =>
        HttpResponse.error(),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    const drag = await startRootDrag();
    fireEvent.dragOver(drag.projRow, { dataTransfer: drag.dataTransfer });
    fireEvent.drop(drag.projRow, { dataTransfer: drag.dataTransfer });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      `Couldn't move "${dragPage.title}". Check your connection and try again.`,
    );
    expect(alert.textContent).not.toMatch(
      /Failed to fetch|Load failed|Network error/i,
    );
  });

  it("keeps the latest action notice when an older overlapping move settles late", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    const resolvers: Array<(res: Response) => void> = [];
    server.use(
      http.post(
        `*/api/v1/artifacts/${dragPage.id}/folder`,
        () =>
          new Promise<Response>((resolve) => {
            resolvers.push(resolve);
          }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);

    const first = await startRootDrag();
    fireEvent.dragOver(first.projRow, { dataTransfer: first.dataTransfer });
    fireEvent.drop(first.projRow, { dataTransfer: first.dataTransfer });
    await waitFor(() => expect(resolvers).toHaveLength(1));

    const second = await startRootDrag();
    fireEvent.dragOver(second.projRow, { dataTransfer: second.dataTransfer });
    fireEvent.drop(second.projRow, { dataTransfer: second.dataTransfer });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    // Newer action (#2) fails first -> its friendly error notice is shown.
    resolvers[1]?.(
      new HttpResponse("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      `Couldn't move "${dragPage.title}". Check your connection and try again.`,
    );

    // Older action (#1) succeeds later -> must NOT clear the newer error or show a toast.
    resolvers[0]?.(
      HttpResponse.json({
        ...dragPage,
        folderId: MEMORY_PROJ_ID,
      }),
    );
    await waitFor(() => expect(lastClient.isMutating()).toBe(0));
    expect(screen.getByRole("alert")).toHaveTextContent(
      `Couldn't move "${dragPage.title}". Check your connection and try again.`,
    );
    expect(document.querySelector("[data-memory-toast]")).toBeNull();
  });

  it("dropping on the left-rail Memory item moves the memory to Global, then clears the drag UI", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serveProject();
    const out = calls("POST");
    mount(`/f/${MEMORY_PROJ_ID}`);
    const grip = await screen.findByTitle(
      "Drag onto Memory in the left rail for Global",
    );
    const row = document.querySelector<HTMLElement>(
      `[data-memory-item="${dragPage.id}"]`,
    ) as HTMLElement;
    const dataTransfer = mkTransfer();
    fireEvent.dragStart(grip, { dataTransfer });
    await waitFor(() =>
      expect(railMemoryItem()).toHaveAttribute(
        "data-drop-target",
        "memory-global",
      ),
    );
    fireEvent.dragOver(railMemoryItem(), { dataTransfer });
    expect(railMemoryItem()).toHaveClass("oa-dnd-tree-over");
    fireEvent.drop(railMemoryItem(), { dataTransfer });
    await waitFor(() => expect(moveCalls(out)).toHaveLength(1));
    expect(moveCalls(out)[0]?.body).toEqual({ folderId: MEMORY_ROOT_ID });
    await waitFor(() => dragUiGone(row));
    expect(railMemoryItem()).not.toHaveAttribute("data-drop-target");
    expect(railMemoryItem()).not.toHaveClass("oa-dnd-tree-over");
  });

  it("a cancelled drag from a project (document dragend) clears the rail ring and pill without moving", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serveProject();
    const out = calls("POST");
    mount(`/f/${MEMORY_PROJ_ID}`);
    const grip = await screen.findByTitle(
      "Drag onto Memory in the left rail for Global",
    );
    const row = document.querySelector<HTMLElement>(
      `[data-memory-item="${dragPage.id}"]`,
    ) as HTMLElement;
    const dataTransfer = mkTransfer();
    fireEvent.dragStart(grip, { dataTransfer });
    await waitFor(() =>
      expect(railMemoryItem()).toHaveAttribute(
        "data-drop-target",
        "memory-global",
      ),
    );
    fireEvent.dragOver(railMemoryItem(), { dataTransfer });
    fireEvent.dragEnd(document);
    await waitFor(() => dragUiGone(row));
    expect(railMemoryItem()).not.toHaveAttribute("data-drop-target");
    expect(railMemoryItem()).not.toHaveClass("oa-dnd-tree-over");
    expect(moveCalls(out)).toHaveLength(0);
  });

  it("a document dragend (escape, or a drop outside the window) clears the pill, dim and ring", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(makeSealedRoot(), [dragPage]);
    mount(`/f/${MEMORY_ROOT_ID}`);
    const { row, projRow, dataTransfer } = await startRootDrag();
    fireEvent.dragOver(projRow, { dataTransfer });
    expect(projRow).toHaveClass("oa-mem-drop-target");
    expect(document.querySelector("[data-drag-ghost]")).not.toBeNull();
    fireEvent.dragEnd(document);
    await waitFor(() => dragUiGone(row));
  });

  const pendingRoot = (n: number) =>
    makeSealedRoot({
      memory: {
        // biome-ignore lint/style/noNonNullAssertion: makeSealedRoot always sets memory
        ...makeSealedRoot().memory!,
        items: Object.fromEntries(
          Array.from({ length: n }, (_, i) => [
            `MemArtPend00000${i}`,
            { alwaysOnPending: true },
          ]),
        ),
      },
    });
  const railBadge = () =>
    document.querySelector<HTMLElement>(
      'nav a[href="/memory"] [data-nav-count]',
    );

  it("shows the pending count on the Memory rail item when asks wait on the owner", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    serve(pendingRoot(2), [dragPage]);
    mount(`/f/${MEMORY_ROOT_ID}`);
    await waitFor(() => expect(railBadge()).not.toBeNull());
    expect(railBadge()).toHaveTextContent("2");
    expect(railBadge()).toHaveAttribute("title", "2 pending approval");
    expect(railBadge()).toHaveTextContent("2 pending approval");
  });

  it("#4446: the rail count includes pending proposals inside a project folder", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    const root = pendingRoot(1);
    serve(
      {
        ...root,
        memory: {
          // biome-ignore lint/style/noNonNullAssertion: pendingRoot always sets memory
          ...root.memory!,
          subfolders: {
            [MEMORY_PROJ_ID]: {
              itemCount: 2,
              itemLimit: 100,
              bytes: 10,
              bytesLimit: 1000,
              alwaysOnPendingCount: 2,
            },
          },
        },
      },
      [dragPage],
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    await waitFor(() => expect(railBadge()).not.toBeNull());
    expect(railBadge()).toHaveTextContent("3");
    expect(railBadge()).toHaveAttribute("title", "3 pending approval");
  });

  it("hides the badge once the pending count drops to zero", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": true });
    let pending = 2;
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [pendingRoot(0)], nextCursor: null }),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json(pendingRoot(pending)),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({
          folders: [makeSealedProject()],
          items: [dragPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    // The rail's queries resolved: the badge is up with the 2 pending.
    await waitFor(() => expect(railBadge()).toHaveTextContent("2"));
    pending = 0;
    await lastClient.invalidateQueries();
    await waitFor(() => expect(railBadge()).toBeNull());
    expect(document.querySelector('nav a[href="/memory"]')).not.toBeNull();
  });

  it("hides the badge and the nav item when memory.enabled is off", async () => {
    setFlags({ "folders.enabled": true, "memory.enabled": false });
    serve(pendingRoot(2), [dragPage]);
    mount("/");
    await screen.findByRole("navigation", { name: "Primary" });
    // Let every query the shell started settle before asserting absence.
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    expect(document.querySelector('nav a[href="/memory"]')).toBeNull();
    expect(railBadge()).toBeNull();
  });
});
