// #6163: Inbox tray (embedded) TopNavV2 right-cluster ordering matches normal
// artifact view 1:1 per Design ruling (#6163#issuecomment-8245041458):
// Edit | 🔗 | vN | [asks] | [comments] | 📎 | ✉️ | ⤢ (Open full page) | ⋯
import {
  DEFAULT_RUNTIME_FLAGS,
  INBOX_SLIDE_OVER_TRAY_FLAG,
  KNOWLEDGE_GRAPH_FLAG,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { type ComponentProps, createContext, useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { TopNavV2 } from "../src/viewer/TopNavV2";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const FOUND = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!FOUND) throw new Error("Missing Landing page artifact fixture");
const LANDING = FOUND;

function setDesktopViewport() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === "(min-width: 960px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

const NavPropsContext = createContext<ComponentProps<typeof TopNavV2> | null>(
  null,
);

function NavFromContext() {
  const props = useContext(NavPropsContext);
  if (!props) throw new Error("Missing NavPropsContext");
  return <TopNavV2 {...props} />;
}

function renderTopNav(props: Partial<ComponentProps<typeof TopNavV2>> = {}) {
  const baseProps: ComponentProps<typeof TopNavV2> = {
    artifact: { ...LANDING, currentVersion: 4 },
    version: 4,
    explicitVersion: false,
    authed: true,
    onShare: () => {},
    onPrint: () => {},
    versionsOpen: false,
    onVersions: () => {},
    inlineEdit: { active: false, onToggle: () => {} },
    connections: { open: false, onClick: () => {} },
    asks: { count: 1, onClick: () => {} },
    comments: { open: 2, expanded: false, onClick: () => {} },
    onAttachments: () => {},
    ...props,
  };
  const root = createRootRoute({ component: NavFromContext });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const qc = makeQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <NavPropsContext.Provider value={baseProps}>
        <RouterProvider router={router} />
      </NavPropsContext.Provider>
    </QueryClientProvider>,
  );
}

function actionSlots(actions: HTMLElement): string[] {
  return Array.from(actions.children).map((el) => {
    if (el.classList.contains("vsep")) return "sep";
    if (el.getAttribute("aria-label") === "Edit artifact") return "edit";
    if (el.hasAttribute("data-connections-btn")) return "connections";
    if (el.hasAttribute("data-versions-chip")) return "version";
    if (el.hasAttribute("data-versions-readonly")) return "version-ro";
    if (el.hasAttribute("data-asks-for-you")) return "asks";
    if (el.hasAttribute("data-oa-keep-selection")) return "comments";
    if (el.getAttribute("title") === "Files") return "files";
    if (el.hasAttribute("data-share-trigger")) return "share";
    if (
      el.getAttribute("aria-label") === "Open full screen" ||
      el.getAttribute("aria-label") === "Open full page"
    )
      return "expand";
    if (el.hasAttribute("data-viewer-more")) return "more";
    if (el.textContent === "New version") return "new-version";
    return `other:${el.tagName}:${el.getAttribute("aria-label") ?? el.textContent}`;
  });
}

describe("TopNavV2 right-cluster ordering parity (#6163)", () => {
  beforeEach(() => setDesktopViewport());
  afterEach(() => vi.restoreAllMocks());

  const EXPECTED_ORDER = [
    "edit",
    "connections",
    "version",
    "sep",
    "asks",
    "comments",
    "files",
    "share",
    "expand",
    "more",
  ];

  it("renders identical right-cluster control order in normal view and embedded Inbox tray", async () => {
    const normal = renderTopNav();
    const normalBar = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
      if (!el) throw new Error("Missing normal Bar 2");
      return el;
    });
    const normalActions = normalBar.querySelector<HTMLElement>(
      "[data-topnav-actions]",
    );
    expect(normalActions).not.toBeNull();
    expect(actionSlots(normalActions as HTMLElement)).toEqual(EXPECTED_ORDER);
    normal.unmount();

    renderTopNav({
      embedded: {
        controls: <div data-testid="tray-controls">Close</div>,
        openFull: (
          <a
            className="vbtn icon oa-tray-full"
            aria-label="Open full page"
            title="Open full page"
            href={`/a/${LANDING.id}`}
          >
            Open
          </a>
        ),
      },
    });
    const trayBar = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
      if (!el) throw new Error("Missing embedded Bar 2");
      return el;
    });
    const trayActions = trayBar.querySelector<HTMLElement>(
      "[data-topnav-actions]",
    );
    expect(trayActions).not.toBeNull();
    expect(actionSlots(trayActions as HTMLElement)).toEqual(EXPECTED_ORDER);

    // Version chip must NOT be rendered on the left beside the title.
    const titleContainer = trayBar
      .querySelector<HTMLElement>("h1")
      ?.closest("div.flex-1");
    expect(titleContainer).not.toBeNull();
    expect(titleContainer?.querySelector("[data-versions-chip]")).toBeNull();
    expect(trayBar.querySelectorAll("[data-versions-chip]")).toHaveLength(1);
    expect(
      trayBar.querySelector('[data-testid="tray-controls"]'),
    ).not.toBeNull();
  });

  it("keeps New version + older vN chip before divider and More trailing in embedded mode", async () => {
    renderTopNav({
      version: 2,
      explicitVersion: true,
      embedded: {
        controls: <div data-testid="tray-controls">Close</div>,
        openFull: (
          <a
            className="vbtn icon oa-tray-full"
            aria-label="Open full page"
            href={`/a/${LANDING.id}/v/2`}
          >
            Open
          </a>
        ),
      },
    });
    const trayBar = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
      if (!el) throw new Error("Missing embedded Bar 2");
      return el;
    });
    const actions = trayBar.querySelector<HTMLElement>("[data-topnav-actions]");
    expect(actionSlots(actions as HTMLElement)).toEqual([
      "edit",
      "new-version",
      "connections",
      "version",
      "sep",
      "asks",
      "comments",
      "files",
      "share",
      "expand",
      "more",
    ]);
  });

  it.each([
    { hosted: false, knowledgeGraph: true },
    { hosted: true, knowledgeGraph: true },
    { hosted: false, knowledgeGraph: false },
  ])(
    "wires InboxTray Shell TopNavV2 with matching order and live Connections toggle (hosted=$hosted, knowledgeGraph=$knowledgeGraph)",
    async ({ hosted, knowledgeGraph }) => {
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            instance: { ...fixtures.me.instance, hosted },
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              [INBOX_SLIDE_OVER_TRAY_FLAG]: true,
              [KNOWLEDGE_GRAPH_FLAG]: knowledgeGraph,
            },
          }),
        ),
        http.get(`*${R.inboxSearch}`, () =>
          HttpResponse.json({
            items: [],
            total: 0,
            page: 1,
            pageSize: 25,
            hasMore: false,
            parsed: {
              raw: "",
              text: [],
              types: [],
              states: [],
              mentions: [],
              folders: [],
              authors: [],
            },
            group: "none",
            scope: "needs_you",
            sort: "newest",
          }),
        ),
        http.get(`*/api/v1/artifacts/${LANDING.id}/backlinks`, () =>
          HttpResponse.json({
            artifactId: LANDING.id,
            backlinks: [],
            nextCursor: null,
          }),
        ),
        http.get(`*/api/v1/artifacts/${LANDING.id}/entities`, () =>
          HttpResponse.json({
            artifactId: LANDING.id,
            entities: [],
            suggestions: [],
          }),
        ),
      );

      mount(`/inbox?open=${LANDING.id}`);

      const tray = await waitFor(
        () => {
          const el = document.querySelector<HTMLElement>("[data-inbox-tray]");
          if (!el?.querySelector("[data-topnav-actions]"))
            throw new Error("Waiting for Inbox tray TopNavV2");
          return el;
        },
        { timeout: FIRST_LOAD_MS },
      );

      const bar2 = tray.querySelector<HTMLElement>("[data-topnav-bar2]");
      const actions = tray.querySelector<HTMLElement>("[data-topnav-actions]");
      expect(bar2).not.toBeNull();
      expect(actions).not.toBeNull();

      // Version chip is in right actions, never beside the title.
      expect(actions?.querySelector("[data-versions-chip]")).not.toBeNull();
      expect(bar2?.querySelector(".flex-1 [data-versions-chip]")).toBeNull();

      const slots = actionSlots(actions as HTMLElement);
      expect(slots.at(-2)).toBe("expand");
      expect(slots.at(-1)).toBe("more");

      const versionIdx = slots.indexOf("version");
      const sepIdx = slots.indexOf("sep");
      expect(versionIdx).toBeGreaterThanOrEqual(0);
      expect(sepIdx).toBe(versionIdx + 1);

      if (knowledgeGraph) {
        const connIdx = slots.indexOf("connections");
        expect(connIdx).toBe(versionIdx - 1);
        const connBtn = actions?.querySelector<HTMLButtonElement>(
          "[data-connections-btn]",
        );
        expect(connBtn).not.toBeNull();
        fireEvent.click(connBtn as HTMLButtonElement);
        await waitFor(() => {
          expect(tray.querySelector("[data-connections-panel]")).not.toBeNull();
        });
      } else {
        expect(slots).not.toContain("connections");
      }
    },
  );
});
