// #4812 Slice 1 (DoR A5ZTAxjtCUSB6zHg v5) + Slice 2 (DoR 1PGhwMPwMxXAaP1u v2).
// Behind dashboard.sticky_top_bar; off, every surface keeps today's chrome.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { arts, installHarness, lastClient, mount, server } from "./harness";

installHarness();

const FOLDER = "FldQ4Launch00001";
const SEALED_MEMORY_ID = "FldMemorySealed1";

function setup({
  on = true,
  hosted = false,
  flags: extraFlags = {},
  seedMemory = false,
  seedAgents = false,
}: {
  on?: boolean;
  hosted?: boolean;
  flags?: Record<string, boolean>;
  seedMemory?: boolean;
  seedAgents?: boolean;
} = {}) {
  const base = createHandlers({
    hosted,
    bus: seedAgents,
    seedFolders: true,
    flags: { "dashboard.sticky_top_bar": on, ...extraFlags },
  });
  const handlers = [
    http.get(`*${R.folder(FOLDER)}`, async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res) return undefined;
      return HttpResponse.json({
        ...((await res.json()) as object),
        name: "Customer research",
        breadcrumb: [
          { id: "FldDesignSpecs02", name: "Launch", parentId: null },
          {
            id: "FldResearch00003",
            name: "Q4 rollout",
            parentId: "FldDesignSpecs02",
          },
          {
            id: FOLDER,
            name: "Customer research",
            parentId: "FldResearch00003",
          },
        ],
      });
    }),
  ];
  if (seedMemory) {
    handlers.push(
      http.get(`*${R.folders}`, async ({ request }) => {
        const res = await getResponse(base, request);
        if (!res) return undefined;
        const body = (await res.json()) as {
          items: Record<string, unknown>[];
          nextCursor: string | null;
        };
        return HttpResponse.json({
          ...body,
          items: [
            ...body.items,
            {
              id: SEALED_MEMORY_ID,
              name: "Memory",
              parentId: null,
              kind: "sealed",
              depth: 0,
              spaceId: "usr_demo",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-26T00:00:00.000Z",
              deletedAt: null,
            },
          ],
        });
      }),
      http.get(`*${R.folder(SEALED_MEMORY_ID)}`, () =>
        HttpResponse.json({
          id: SEALED_MEMORY_ID,
          name: "Memory",
          parentId: null,
          kind: "sealed",
          depth: 0,
          access: "owner",
          spaceId: "usr_demo",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-26T00:00:00.000Z",
          deletedAt: null,
          breadcrumb: [
            { id: SEALED_MEMORY_ID, name: "Memory", parentId: null },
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
            scope: "global",
            alwaysOnCount: 4,
            alwaysOnChars: 7420,
            alwaysOnOtherChars: 0,
            alwaysOnLimit: 12000,
            itemCount: 7,
            itemLimit: 500,
            bytes: 14840,
            bytesLimit: 524288,
          },
        }),
      ),
      http.get(`*${R.folderChildren(SEALED_MEMORY_ID)}`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
    );
  }
  if (seedAgents) {
    const now = new Date().toISOString();
    handlers.push(
      http.get(`*${R.busAgents}`, () =>
        HttpResponse.json({
          live: true,
          agents: [
            {
              id: "ag_1",
              name: "Design reviewer",
              role: "Design reviewer",
              namespace: "open-artifacts-ai/open-artifacts",
              machineId: "m_1",
              machineLabel: "Leo-Workstation",
              kind: "claude-code",
              product: "Claude Code",
              state: "live",
              running: true,
              since: null,
              global: false,
              linked: true,
              startedAt: now,
              updatedAt: now,
            },
            {
              id: "ag_2",
              name: "Build assistant",
              role: "Build assistant",
              namespace: "open-artifacts-ai/open-artifacts",
              machineId: "m_1",
              machineLabel: "Leo-Workstation",
              kind: "claude-code",
              product: "Claude Code",
              state: "live",
              running: true,
              since: null,
              global: false,
              linked: true,
              startedAt: now,
              updatedAt: now,
            },
            {
              id: "ag_3",
              name: "Release watcher",
              role: "Release watcher",
              namespace: "open-artifacts-ai/open-artifacts",
              machineId: "m_2",
              machineLabel: "Build-Server-01",
              kind: "claude-code",
              product: "Claude Code",
              state: "away",
              running: false,
              since: now,
              global: false,
              linked: true,
              startedAt: now,
              updatedAt: now,
            },
          ],
        }),
      ),
      http.get(`*${R.busRoles}`, () =>
        HttpResponse.json({ live: true, roles: [], proposals: [] }),
      ),
      http.get(`*${R.busMachines}`, () =>
        HttpResponse.json({
          machines: [
            {
              id: "m_1",
              label: "Leo-Workstation",
              revokedAt: null,
              busVersion: "0.1.0",
            },
          ],
        }),
      ),
    );
  }
  server.use(...handlers, ...base);
}

const header = () => {
  const el = document.querySelector<HTMLElement>(".oa-shell-header");
  if (!el) throw new Error("no shell header");
  return el;
};
const bar = () => document.querySelector<HTMLElement>(".oa-sticky-slot");
const subbar = () => document.querySelector<HTMLElement>(".oa-sticky-subbar");
const inBar = () => {
  const el = bar();
  if (!el) throw new Error("no sticky slot");
  return within(el);
};
const inSubbar = () => {
  const el = subbar();
  if (!el) throw new Error("no sticky subbar");
  return within(el);
};
/** The desktop scroller is #oa-main; the phone page scrolls the window. */
const scrollTo = (y: number) => {
  const main = document.getElementById("oa-main") as HTMLElement;
  act(() => {
    main.scrollTop = y;
    fireEvent.scroll(main);
  });
};
const viewport = (width: number) => {
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    return {
      matches: max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    };
  });
};
const ready = () =>
  waitFor(() =>
    expect(
      document.querySelector("[data-library-select-trigger]"),
    ).not.toBeNull(),
  );

const folderReady = () =>
  screen.findByRole("heading", { name: "Customer research" });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { oaDesktop?: unknown }).oaDesktop;
});

describe.each([false, true])("flag off · hosted=%s", (hosted) => {
  it.each(["/", `/f/${FOLDER}`, "/inbox", "/archived", "/trash", "/agents"])(
    "leaves %s chrome alone",
    async (path) => {
      setup({ on: false, hosted, seedAgents: path === "/agents" });
      mount(path);
      await screen.findByRole("searchbox");
      scrollTo(600);
      expect(bar()).toBeNull();
      expect(subbar()).toBeNull();
      expect(document.querySelector(".oa-sticky-search")).toBeNull();
      expect(header().hasAttribute("data-sticky")).toBe(false);
      // The search box is still the header's own child, as today.
      expect(
        header().querySelector("[data-library-search]")?.parentElement
          ?.parentElement,
      ).toBe(header());
    },
  );

  it("leaves Memory and Desktop chrome alone when flag is off", async () => {
    (window as { oaDesktop?: unknown }).oaDesktop = { isDesktop: true };
    setup({ on: false, hosted, seedMemory: true });
    mount("/memory");
    await screen.findByRole("heading", { name: "Memory" });
    scrollTo(600);
    expect(bar()).toBeNull();
    expect(header().hasAttribute("data-sticky")).toBe(false);
  });
});

describe.each([false, true])("flag on · hosted=%s", (hosted) => {
  it("is today's header at the top, and morphs once scrolled", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    expect(header().getAttribute("data-sticky")).toBe("top");
    expect(bar()?.childElementCount).toBe(0);
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Library")).toBeVisible();
    for (const name of ["Search", "Select", /^Sort:/, "Grid view", /^New/])
      expect(inBar().getByRole("button", { name })).toBeInTheDocument();
    expect(inBar().getByRole("button", { name: /Filter/ })).toBeInTheDocument();
    scrollTo(0);
    expect(header().getAttribute("data-sticky")).toBe("top");
    expect(bar()?.childElementCount).toBe(0);
  });

  it("holds its state through jitter inside the 24px deadband", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    const at = (y: number, mode: string) => {
      scrollTo(y);
      expect(header().getAttribute("data-sticky"), `at ${y}`).toBe(mode);
    };
    at(150, "top");
    at(151, "bar");
    at(149, "bar");
    at(127, "bar");
    at(126, "top");
    at(149, "top");
    at(151, "bar");
  });

  it("opens search from the button and closes it on Escape", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "Search" }));
    const box = screen.getByRole("searchbox");
    expect(header().getAttribute("data-sticky")).toBe("search");
    expect(box).toHaveFocus();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByRole("button", { name: "Search" })).toHaveFocus();
  });

  it("leaves no copy behind when there is no button to close onto", async () => {
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: () => ({ finished: Promise.resolve() }),
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 30),
    );
    try {
      setup({ hosted });
      mount("/");
      await ready();
      scrollTo(400);
      await act(async () => {});
      fireEvent.click(inBar().getByRole("button", { name: "Search" }));
      const real = Element.prototype.querySelector;
      vi.spyOn(header(), "querySelector").mockImplementation(function (
        this: Element,
        selector: string,
      ) {
        return selector === ".oa-sticky-search-btn"
          ? null
          : real.call(this, selector);
      });
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
      });
      expect(document.querySelector(".oa-sticky-ghost")).toBeNull();
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  });

  it("closes search when focus leaves it", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "Search" }));
    act(() => screen.getByRole("searchbox").blur());
    expect(header().getAttribute("data-sticky")).toBe("bar");
  });

  it('opens search with "/" while scrolled', async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(header().getAttribute("data-sticky")).toBe("search");
    expect(screen.getByRole("searchbox")).toHaveFocus();
  });

  it("switches view from the bar", async () => {
    setup({ hosted });
    const router = mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "List view" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ view: "list" }),
    );
  });

  it("moves the selection bar into the top bar", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "Select" }));
    const pick = await screen.findAllByRole("checkbox");
    fireEvent.click(pick[0] as HTMLElement);
    const actions = await within(header()).findByRole("group", {
      name: "Selection actions",
    });
    expect(header().getAttribute("data-sticky")).toBe("selecting");
    expect(
      document.querySelectorAll("[data-library-selection-bar]"),
    ).toHaveLength(1);
    fireEvent.click(within(actions).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(header().getAttribute("data-sticky")).toBe("bar"),
    );
  });

  it("shows inline filter chips on desktop and removes them without scrolling up", async () => {
    viewport(1280);
    setup({ hosted });
    const router = mount("/?format=markdown&audience=only_me");
    await screen.findByRole("heading", { name: "Library" });
    scrollTo(400);
    expect(bar()?.querySelector('[data-sticky-chips="inline"]')).not.toBeNull();
    expect(subbar()?.childElementCount).toBe(0);
    expect(inBar().getByText("Format: Markdown")).toBeVisible();
    expect(inBar().getByText("Visibility: Only me")).toBeVisible();
    fireEvent.click(
      inBar().getByRole("button", { name: "Remove Format: Markdown" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).not.toHaveProperty("format"),
    );
    expect(inBar().queryByText("Format: Markdown")).toBeNull();
    expect(inBar().getByText("Visibility: Only me")).toBeVisible();
  });

  it("shows a scrollable chip strip with Clear on mobile (390px) and clears all", async () => {
    viewport(390);
    setup({ hosted });
    const router = mount("/?format=markdown&audience=only_me");
    await screen.findByRole("heading", { name: "Library" });
    scrollTo(400);
    expect(bar()?.querySelector('[data-sticky-chips="inline"]')).toBeNull();
    expect(
      subbar()?.querySelector('[data-sticky-chips="strip"]'),
    ).not.toBeNull();
    expect(subbar()?.getAttribute("data-sticky-subbar")).toBe("bar");
    expect(inSubbar().getByText("Format: Markdown")).toBeVisible();
    expect(inSubbar().getByText("Visibility: Only me")).toBeVisible();
    fireEvent.click(inSubbar().getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("format");
      expect(router.state.location.search).not.toHaveProperty("audience");
    });
    expect(subbar()?.childElementCount).toBe(0);
  });

  it("shows inline filter chips on desktop folder and chip strip on mobile folder", async () => {
    viewport(1280);
    setup({ hosted });
    mount(`/f/${FOLDER}?format=doc`);
    await folderReady();
    scrollTo(400);
    expect(inBar().getByText("Format: Doc")).toBeVisible();
    expect(subbar()?.childElementCount).toBe(0);

    cleanup();
    viewport(390);
    mount(`/f/${FOLDER}?format=doc`);
    await folderReady();
    scrollTo(400);
    expect(inSubbar().getByText("Format: Doc")).toBeVisible();
    expect(inSubbar().getByRole("button", { name: "Clear" })).toBeVisible();
  });

  it("truncates a deep folder to the parent and the folder", async () => {
    setup({ hosted });
    mount(`/f/${FOLDER}`);
    await folderReady();
    scrollTo(400);
    const nav = inBar().getByRole("navigation", { name: "Folder path" });
    const root = within(nav).getByRole("link", { name: "My Artifacts" });
    expect(root).toHaveTextContent("…");
    expect(root).toHaveAttribute("title", "My Artifacts");
    expect(root).toHaveAttribute("href", "/");
    expect(within(nav).getByText("Q4 rollout")).toBeInTheDocument();
    expect(within(nav).getByText("Customer research")).toBeInTheDocument();
    expect(within(nav).queryByText("Launch")).toBeNull();
    expect(inBar().getByRole("button", { name: /^New/ })).toBeInTheDocument();
  });

  it("drops the parent with its arrow when the path does not fit", async () => {
    // jsdom lays nothing out: the folder name reads as cut while the parent shows.
    const cut = () =>
      document.querySelector(".oa-sticky-path")?.textContent?.includes("Q4")
        ? 200
        : 100;
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
      cut,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
    setup({ hosted });
    mount(`/f/${FOLDER}`);
    await folderReady();
    scrollTo(400);
    const nav = inBar().getByRole("navigation", { name: "Folder path" });
    expect(nav).toHaveTextContent(/^…Customer research$/);
    expect(nav.querySelectorAll("svg")).toHaveLength(1);
  });

  it("uses the phone set up to 1100px", async () => {
    viewport(1100);
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    expect(inBar().queryByRole("button", { name: "Select" })).toBeNull();
    expect(inBar().getByRole("button", { name: /Filter/ })).toBeInTheDocument();
  });

  it("shows the phone set: folder name, search, filter and New", async () => {
    viewport(390);
    setup({ hosted });
    mount(`/f/${FOLDER}`);
    await folderReady();
    scrollTo(400);
    expect(inBar().getByText("Customer research")).toBeVisible();
    expect(inBar().queryByRole("navigation")).toBeNull();
    expect(inBar().getByRole("button", { name: "Search" })).toBeInTheDocument();
    expect(inBar().getByRole("button", { name: /Filter/ })).toBeInTheDocument();
    expect(inBar().getByRole("button", { name: /^New/ })).toBeInTheDocument();
    for (const name of ["Select", /^Sort:/, "List view"])
      expect(inBar().queryByRole("button", { name })).toBeNull();
  });

  it("morphs Inbox on scroll with group toggle + sort on desktop and sort only on mobile", async () => {
    viewport(1280);
    setup({ hosted });
    const router = mount("/inbox");
    await screen.findByRole("heading", { name: "Inbox" });
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Inbox")).toBeVisible();
    expect(bar()?.querySelector("[data-sticky-inbox-pill]")).not.toBeNull();
    expect(inBar().getByRole("button", { name: "Search" })).toBeInTheDocument();
    const grp = inBar().getByRole("group", { name: "Group by" });
    expect(within(grp).getByRole("button", { name: "Date" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(within(grp).getByRole("button", { name: "Page" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ group: "page" }),
    );
    expect(inBar().getByRole("button", { name: /^Sort:/ })).toBeInTheDocument();

    cleanup();
    viewport(390);
    mount("/inbox");
    await screen.findByRole("heading", { name: "Inbox" });
    scrollTo(400);
    expect(inBar().getByText("Inbox")).toBeVisible();
    expect(inBar().queryByRole("group", { name: "Group by" })).toBeNull();
    expect(inBar().getByRole("button", { name: /^Sort:/ })).toHaveTextContent(
      "Newest",
    );
  });

  it("morphs Archived on scroll with count pill and hosted-only space filter", async () => {
    viewport(1280);
    setup({ hosted });
    mount("/archived");
    await screen.findByRole("heading", { name: "Archived" });
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Archived")).toBeVisible();
    await waitFor(() =>
      expect(
        bar()?.querySelector("[data-sticky-archived-count]"),
      ).not.toBeNull(),
    );
    expect(inBar().getByRole("button", { name: "Search" })).toBeInTheDocument();
    const spaceBtn = bar()?.querySelector("[data-sticky-archived-space]");
    if (hosted) {
      expect(spaceBtn).not.toBeNull();
      expect(spaceBtn).toHaveTextContent("All spaces");
    } else {
      expect(spaceBtn).toBeNull();
    }
  });

  it("morphs Trash on scroll with 30-day retention pill on desktop and folder filter when spaces are on", async () => {
    viewport(1280);
    setup({ hosted });
    mount("/trash");
    await screen.findByRole("heading", { name: "Trash" });
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Trash")).toBeVisible();
    expect(inBar().getByText("30-day retention")).toBeVisible();
    expect(inBar().getByRole("button", { name: "Search" })).toBeInTheDocument();
    const folderBtn = bar()?.querySelector("[data-sticky-trash-folder]");
    if (hosted) {
      expect(folderBtn).not.toBeNull();
      expect(folderBtn).toHaveTextContent("All folders");
    } else {
      expect(folderBtn).toBeNull();
    }

    cleanup();
    viewport(390);
    mount("/trash");
    await screen.findByRole("heading", { name: "Trash" });
    scrollTo(400);
    expect(inBar().getByText("Trash")).toBeVisible();
    expect(inBar().queryByText("30-day retention")).toBeNull();
    const mobFolderBtn = bar()?.querySelector("[data-sticky-trash-folder]");
    if (hosted) {
      expect(mobFolderBtn).toHaveTextContent("Folders");
    }
  });

  it("morphs Agents on scroll with live pill and desktop All | Live status toggle", async () => {
    viewport(1280);
    setup({ hosted, seedAgents: true });
    mount("/agents");
    await screen.findByRole("heading", { name: "Agents" });
    await screen.findByText("Design reviewer");
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Agents")).toBeVisible();
    expect(inBar().getByText("2 live")).toBeVisible();
    const statusGroup = inBar().getByRole("group", { name: "Status filter" });
    fireEvent.click(within(statusGroup).getByRole("button", { name: "Live" }));
    expect(
      within(statusGroup).getByRole("button", { name: "Live" }),
    ).toHaveAttribute("aria-pressed", "true");

    cleanup();
    viewport(390);
    mount("/agents");
    await screen.findByRole("heading", { name: "Agents" });
    await screen.findByText("Design reviewer");
    scrollTo(400);
    expect(inBar().getByText("2 live")).toBeVisible();
    expect(inBar().queryByRole("group", { name: "Status filter" })).toBeNull();
  });

  it("morphs consolidated AgentsTabs view on scroll when agents.consolidated_view is on", async () => {
    viewport(1280);
    setup({
      hosted,
      seedAgents: true,
      flags: { "agents.consolidated_view": true },
    });
    mount("/agents");
    await screen.findByRole("heading", { name: "Agents" });
    await screen.findByText("Design reviewer");
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Agents")).toBeVisible();
    expect(inBar().getByText("2 live")).toBeVisible();
    const statusGroup = inBar().getByRole("group", { name: "Status filter" });
    fireEvent.click(within(statusGroup).getByRole("button", { name: "Live" }));
    await waitFor(() =>
      expect(
        within(statusGroup).getByRole("button", { name: "Live" }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
  });

  it("morphs Memory on scroll with lock, Sealed pill on desktop, and compact budget meter before Search", async () => {
    viewport(1280);
    setup({ hosted, seedMemory: true });
    mount("/memory");
    await screen.findByRole("heading", { name: "Memory" });
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Memory")).toBeVisible();
    expect(inBar().getByText("Sealed")).toBeVisible();
    const budget = bar()?.querySelector("[data-sticky-memory-budget]");
    expect(budget).not.toBeNull();
    expect(budget).toHaveTextContent("7.4k / 12k");
    // Budget sits immediately before the Search icon button in DOM order.
    expect(budget?.parentElement?.nextElementSibling).toBe(
      inBar().getByRole("button", { name: "Search" }),
    );

    cleanup();
    viewport(390);
    mount("/memory");
    await screen.findByRole("heading", { name: "Memory" });
    scrollTo(400);
    expect(inBar().getByText("Memory")).toBeVisible();
    expect(inBar().queryByText("Sealed")).toBeNull();
    expect(
      bar()?.querySelector("[data-sticky-memory-budget]"),
    ).toHaveTextContent("62%");
  });

  it("moves focus to the next surviving chip and then the Filter trigger when removing chips or clicking Clear", async () => {
    viewport(1280);
    setup({ hosted });
    mount("/?format=markdown&audience=only_me");
    await screen.findByRole("heading", { name: "Library" });
    scrollTo(400);
    const firstRm = inBar().getByRole("button", {
      name: "Remove Format: Markdown",
    });
    firstRm.focus();
    expect(document.activeElement).toBe(firstRm);
    fireEvent.click(firstRm);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        inBar().getByRole("button", { name: "Remove Visibility: Only me" }),
      ),
    );
    const secondRm = inBar().getByRole("button", {
      name: "Remove Visibility: Only me",
    });
    fireEvent.click(secondRm);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        inBar().getByRole("button", { name: /Filter/ }),
      ),
    );

    cleanup();
    viewport(390);
    mount("/?format=markdown&audience=only_me");
    await screen.findByRole("heading", { name: "Library" });
    scrollTo(400);
    const clearBtn = inSubbar().getByRole("button", { name: "Clear" });
    clearBtn.focus();
    fireEvent.click(clearBtn);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        inBar().getByRole("button", { name: /Filter/ }),
      ),
    );
  });

  it("cancels queued focus restoration if the user interacts outside before the next animation frame", async () => {
    const queued: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      queued.push(cb);
      return queued.length;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      if (id > 0 && id <= queued.length) queued[id - 1] = () => {};
    });
    viewport(1280);
    setup({ hosted });
    mount("/?format=markdown&audience=only_me");
    await screen.findByRole("heading", { name: "Library" });
    scrollTo(400);

    const firstRm = inBar().getByRole("button", {
      name: "Remove Format: Markdown",
    });
    firstRm.focus();
    fireEvent.click(firstRm);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        inBar().getByRole("button", { name: "Remove Visibility: Only me" }),
      ),
    );

    // Simulate clicking outside onto non-focusable background (focus returns to body)
    // BEFORE the queued restoration rAF runs: rAF must NOT steal focus back to Filter.
    act(() => {
      fireEvent.pointerDown(document.body);
      (document.activeElement as HTMLElement | null)?.blur();
    });
    expect(document.activeElement).toBe(document.body);
    act(() => {
      for (const cb of queued) cb(0);
    });
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps focus inside the filter popover when clicking Clear all", async () => {
    viewport(1280);
    setup({ hosted });
    mount("/?format=markdown&audience=only_me");
    await screen.findByRole("heading", { name: "Library" });
    scrollTo(400);

    fireEvent.click(inBar().getByRole("button", { name: /Filter/ }));
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        "[data-library-filter-popover]",
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const clearAll = within(popover).getByRole("button", { name: "Clear all" });
    clearAll.focus();
    fireEvent.click(clearAll);
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).not.toBe(clearAll);
    });
    expect(popover.contains(document.activeElement)).toBe(true);
  });

  it("drops the parent crumb when inline filter chips crowd a deep folder at 1280px and 1101px", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("oa-sticky-chips")) {
          return document
            .querySelector(".oa-sticky-path")
            ?.textContent?.includes("Q4")
            ? 280
            : 200;
        }
        return 100;
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("oa-sticky-chips") ? 200 : 100;
      },
    );
    for (const width of [1280, 1101]) {
      viewport(width);
      setup({ hosted });
      mount(`/f/${FOLDER}?format=markdown&audience=only_me`);
      await folderReady();
      scrollTo(400);
      const nav = inBar().getByRole("navigation", { name: "Folder path" });
      expect(nav).toHaveTextContent(/^…Customer research$/);
      expect(
        inBar().getByRole("button", { name: "Remove Format: Markdown" }),
      ).toBeInTheDocument();
      expect(
        inBar().getByRole("button", { name: "Remove Visibility: Only me" }),
      ).toBeInTheDocument();
      cleanup();
    }
  });

  it("enables sticky morphing bar cleanly inside the desktop app with no duplicate navigation", async () => {
    (window as { oaDesktop?: unknown }).oaDesktop = { isDesktop: true };
    viewport(1280);
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Library")).toBeVisible();
    expect(inBar().queryByRole("button", { name: "Back" })).toBeNull();
    expect(inBar().queryByRole("button", { name: "Forward" })).toBeNull();
  });
});

it("keeps Archived space switcher reachable when an empty shared space is selected and resets cleanly on live flag-off", async () => {
  viewport(1280);
  let flagOn = true;
  const base = createHandlers({
    hosted: true,
    seedFolders: true,
    flags: { "dashboard.sticky_top_bar": true },
  });
  const archivedItem = {
    ...arts[0],
    id: "ArtArchived00001",
    title: "Archived Q3 notes",
    archivedAt: "2026-12-20T00:00:00.000Z",
  };
  server.use(
    http.get(`*${R.me}`, async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res) return undefined;
      const body = (await res.json()) as {
        flags?: Record<string, boolean>;
        [k: string]: unknown;
      };
      return HttpResponse.json({
        ...body,
        flags: { ...body.flags, "dashboard.sticky_top_bar": flagOn },
      });
    }),
    http.get(`*${R.artifacts}`, ({ request }) => {
      const url = new URL(request.url);
      if (url.searchParams.get("archived") !== "true") return undefined;
      if (url.searchParams.get("spaceId")) {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({ items: [archivedItem], nextCursor: null });
    }),
    ...base,
  );

  mount("/archived");
  await screen.findByText("Archived Q3 notes");
  const topSpaceBar = document.querySelector<HTMLElement>(
    "[data-archived-space-bar]",
  );
  expect(topSpaceBar).not.toBeNull();

  // Select an empty shared space via the top-level picker -> empty state
  // renders and the page cannot scroll, yet the space picker remains visible.
  const trigger = within(topSpaceBar as HTMLElement).getByRole("combobox", {
    name: "Space",
  });
  fireEvent.click(trigger);
  const options = await screen.findAllByRole("option");
  const sharedOption = options.find(
    (o) =>
      o.textContent &&
      o.textContent !== "All spaces" &&
      o.textContent !== "Personal",
  );
  expect(sharedOption).toBeDefined();
  fireEvent.click(sharedOption as HTMLElement);
  await screen.findByText("No archived artifacts.");
  expect(document.querySelector("[data-archived-space-bar]")).not.toBeNull();

  // Switching back to "All spaces" recovers the archived list.
  fireEvent.click(
    within(
      document.querySelector("[data-archived-space-bar]") as HTMLElement,
    ).getByRole("combobox", { name: "Space" }),
  );
  fireEvent.click(await screen.findByRole("option", { name: "All spaces" }));
  await screen.findByText("Archived Q3 notes");

  // Re-select the empty shared space, then flip dashboard.sticky_top_bar OFF live:
  // the space filter must reset cleanly so the user is never trapped in an empty view.
  fireEvent.click(
    within(
      document.querySelector("[data-archived-space-bar]") as HTMLElement,
    ).getByRole("combobox", { name: "Space" }),
  );
  const sharedAgain = (await screen.findAllByRole("option")).find(
    (o) =>
      o.textContent &&
      o.textContent !== "All spaces" &&
      o.textContent !== "Personal",
  );
  fireEvent.click(sharedAgain as HTMLElement);
  await screen.findByText("No archived artifacts.");

  flagOn = false;
  await act(async () => {
    await lastClient.invalidateQueries();
  });
  await screen.findByText("Archived Q3 notes");
  expect(document.querySelector("[data-archived-space-bar]")).toBeNull();
});

it("keeps today's header on settings routes that do not opt in", async () => {
  setup();
  mount("/settings/profile");
  await screen.findByRole("searchbox");
  scrollTo(600);
  await waitFor(() => expect(header().getAttribute("data-sticky")).toBe("top"));
  expect(bar()?.childElementCount).toBe(0);
});
