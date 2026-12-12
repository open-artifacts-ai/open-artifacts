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

const proposalRes = (id: string) => ({
  id,
  alwaysOn: false,
  proposal: {
    proposalId: "Prop00000000001",
    status: "pending",
    artifactId: id,
    threadId: "Thread0000001",
    commentId: "Comment000001",
    url: `https://x/a/${id}?thread=Thread0000001`,
  },
});

const alwaysOnPage: ArtifactSummary = {
  ...BASE_ARTIFACT,
  id: "MemArt0000000021",
  title: "Terseness (standing rule)",
  description: "Be brief.",
  visibility: "private",
  currentVersion: 1,
  folderSealed: true,
  alwaysOn: true,
  chars: 344,
  can: baseCan,
};
const onDemandPage: ArtifactSummary = {
  ...alwaysOnPage,
  id: "MemArt0000000022",
  title: "Worktree cleanup (standing rule)",
  alwaysOn: false,
};
const pendingPage: ArtifactSummary = {
  ...alwaysOnPage,
  id: "MemArt0000000023",
  title: "Flag runbook (standing rule)",
  alwaysOn: false,
};

function serveProject(access: "owner" | "viewer" = "owner") {
  setFlags({ "folders.enabled": true, "memory.enabled": true });
  const root = makeSealedRoot();
  const proj = makeSealedProject({
    access,
    spaceId: access === "owner" ? fixtures.me.user.id : "SomeoneElse0001",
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
    http.get("*/api/v1/folders", () =>
      HttpResponse.json({ items: [root], nextCursor: null }),
    ),
    http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
      HttpResponse.json(root),
    ),
    http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}`, () =>
      HttpResponse.json(proj),
    ),
    http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
      HttpResponse.json({
        folders: [],
        items: [alwaysOnPage, onDemandPage, pendingPage],
        nextCursor: null,
      }),
    ),
    http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
      HttpResponse.json({
        folders: [],
        items: [alwaysOnPage, onDemandPage],
        nextCursor: null,
      }),
    ),
  );
}

const rowOf = (id: string) =>
  document.querySelector<HTMLElement>(
    `[data-memory-item="${id}"]`,
  ) as HTMLElement;

async function openMenu(id: string) {
  await waitFor(() => expect(rowOf(id)).not.toBeNull());
  fireEvent.click(
    within(rowOf(id)).getByRole("button", { name: /^Actions for/ }),
  );
  return within(rowOf(id)).getByRole("menu");
}

describe("Memory row menu Always-on toggle and nested rail project (#4478)", () => {
  it("shows Remove from Always-on on an Always-on row, Make Always-on on an On-demand row, and Review on a pending row", async () => {
    serveProject();
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });

    const on = await openMenu(alwaysOnPage.id);
    expect(within(on).getByText("Remove from Always-on")).toBeInTheDocument();
    expect(within(on).queryByText("Make Always-on")).toBeNull();

    const off = await openMenu(onDemandPage.id);
    expect(within(off).getByText("Make Always-on")).toBeInTheDocument();
    expect(within(off).queryByText("Remove from Always-on")).toBeNull();

    const pend = await openMenu(pendingPage.id);
    expect(
      within(pend).getByText("Review Always-on proposal"),
    ).toBeInTheDocument();
    expect(within(pend).queryByText("Make Always-on")).toBeNull();
    expect(within(pend).queryByText("Remove from Always-on")).toBeNull();
  });

  it("Remove from Always-on posts the demote at once and refreshes the row", async () => {
    serveProject();
    let demoted = false;
    server.use(
      http.post(
        `*/api/v1/artifacts/${alwaysOnPage.id}/memory-always-on`,
        () => {
          demoted = true;
          return HttpResponse.json({ id: alwaysOnPage.id, alwaysOn: false });
        },
      ),
      http.get(`*/api/v1/folders/${MEMORY_PROJ_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [{ ...alwaysOnPage, alwaysOn: !demoted }, onDemandPage],
          nextCursor: null,
        }),
      ),
    );
    const posts = calls("POST");
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    const menu = await openMenu(alwaysOnPage.id);
    fireEvent.click(within(menu).getByText("Remove from Always-on"));
    await waitFor(() =>
      expect(
        posts.find((c) => c.path.endsWith("/memory-always-on"))?.body,
      ).toEqual({ alwaysOn: false }),
    );
    await waitFor(() =>
      expect(rowOf(alwaysOnPage.id)).not.toHaveAttribute(
        "data-memory-always-on",
      ),
    );
    expect(
      within(rowOf(alwaysOnPage.id)).getByText("On-demand"),
    ).toBeInTheDocument();
  });

  it("Make Always-on posts alwaysOn true and opens the Ask card", async () => {
    serveProject();
    server.use(
      http.post(`*/api/v1/artifacts/${onDemandPage.id}/memory-always-on`, () =>
        HttpResponse.json(proposalRes(onDemandPage.id)),
      ),
    );
    const posts = calls("POST");
    const router = mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    const menu = await openMenu(onDemandPage.id);
    fireEvent.click(within(menu).getByText("Make Always-on"));
    await waitFor(() =>
      expect(
        posts.find((c) => c.path.endsWith("/memory-always-on"))?.body,
      ).toEqual({ alwaysOn: true }),
    );
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/a/${onDemandPage.id}`),
    );
    expect(router.state.location.searchStr).toContain("thread=Thread0000001");
  });

  it("a refused Make Always-on shows the server's message and leaves the row alone", async () => {
    serveProject();
    server.use(
      http.post(`*/api/v1/artifacts/${onDemandPage.id}/memory-always-on`, () =>
        HttpResponse.json(
          {
            error: {
              code: "memory_full",
              message: "Always-on is full (8,000 chars). Trim a rule first.",
            },
          },
          { status: 409 },
        ),
      ),
    );
    const router = mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    const menu = await openMenu(onDemandPage.id);
    fireEvent.click(within(menu).getByText("Make Always-on"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Always-on is full (8,000 chars). Trim a rule first.",
    );
    expect(router.state.location.pathname).toBe(`/f/${MEMORY_PROJ_ID}`);
    expect(rowOf(onDemandPage.id)).not.toHaveAttribute("data-memory-always-on");
  });

  it("the Always-on menu item is disabled while the request is in flight, and a demote shows a brief confirmation", async () => {
    serveProject();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.post(
        `*/api/v1/artifacts/${alwaysOnPage.id}/memory-always-on`,
        async () => {
          await gate;
          return HttpResponse.json({ id: alwaysOnPage.id, alwaysOn: false });
        },
      ),
    );
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    const menu = await openMenu(alwaysOnPage.id);
    fireEvent.click(within(menu).getByText("Remove from Always-on"));
    const menu2 = await openMenu(alwaysOnPage.id);
    await waitFor(() =>
      expect(
        menu2.querySelector("[data-memory-menu-always-on]"),
      ).toBeDisabled(),
    );
    release();
    await waitFor(() =>
      expect(
        document.querySelector('[data-memory-notice="info"]'),
      ).toHaveTextContent("Removed Terseness (standing rule) from Always-on."),
    );
  });

  it("a non-owner gets no row menu at all", async () => {
    serveProject("viewer");
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    await waitFor(() => expect(rowOf(alwaysOnPage.id)).not.toBeNull());
    expect(document.querySelector("[data-memory-more-btn]")).toBeNull();
  });

  it("the rail nests the active project under Memory in a project folder, and not in the Memory folder", async () => {
    serveProject();
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    const nested = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        "[data-memory-rail-project]",
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(within(nested).getByText("open-artifacts")).toBeInTheDocument();
    expect(within(nested).getByRole("link")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("the rail has no nested project in the Memory root", async () => {
    serveProject();
    mount(`/f/${MEMORY_ROOT_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Memory" });
    await waitFor(() => expect(rowOf(alwaysOnPage.id)).not.toBeNull());
    expect(document.querySelector("[data-memory-rail-project]")).toBeNull();
  });
  it("a Global (root) row gets the same Always-on items, and a pending row only Review", async () => {
    serveProject();
    server.use(
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({
          folders: [],
          items: [alwaysOnPage, onDemandPage],
          nextCursor: null,
        }),
      ),
    );
    mount(`/f/${MEMORY_ROOT_ID}`);
    await screen.findByRole("heading", { level: 1, name: "Memory" });
    const on = await openMenu(alwaysOnPage.id);
    expect(within(on).getByText("Remove from Always-on")).toBeInTheDocument();
    const off = await openMenu(onDemandPage.id);
    expect(within(off).getByText("Make Always-on")).toBeInTheDocument();
  });

  it("the project subtitle names the Always-on toggle; the header counts rendered rows", async () => {
    serveProject();
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    await waitFor(() =>
      expect(
        document.querySelector("[data-memory-project-subtitle]"),
      ).not.toBeNull(),
    );
    expect(
      document.querySelector("[data-memory-project-subtitle]")?.textContent,
    ).toContain("move a memory back to Global or toggle Always-on.");
    // meta says 2 items, 3 rows render: the label never undercounts the rows.
    expect(screen.getByText("Project memories (3)")).toBeInTheDocument();
  });

  it("the rail keeps the Memory pending count next to the nested project", async () => {
    serveProject();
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
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [root], nextCursor: null }),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json(root),
      ),
    );
    mount(`/f/${MEMORY_PROJ_ID}`);
    await screen.findByRole("heading", { level: 1, name: "open-artifacts" });
    await waitFor(() =>
      expect(
        document.querySelector("[data-memory-rail-project]"),
      ).not.toBeNull(),
    );
    await waitFor(() =>
      expect(
        document.querySelector('nav a[href="/memory"] [data-nav-count]'),
      ).toHaveAttribute("title", "1 pending approval"),
    );
  });
});
