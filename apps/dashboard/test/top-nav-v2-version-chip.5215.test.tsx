// #5215: TopNavV2 current version chip (vN) in right action cluster (desktop)
// and Row 2 left slot (390px mobile), Design of Record pick `build_in_actions`.
import { DEFAULT_RUNTIME_FLAGS, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { type ComponentProps, createContext, useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { VERSIONS_PANEL_ID } from "../src/viewer/panels/Versions";
import { TopNavV2, UPDATED_CUE_MS } from "../src/viewer/TopNavV2";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const FOUND = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!FOUND) throw new Error("Missing Landing page artifact fixture");
const LANDING = FOUND;

function setViewport(mobile: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: mobile
          ? q === "(max-width: 600px)" || q === "(max-width: 599.98px)"
          : q === "(min-width: 960px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

function mockTopNav(opts: { hosted?: boolean; role?: "owner" | "guest" } = {}) {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        user: {
          ...fixtures.me.user,
          role: opts.role ?? fixtures.me.user.role,
        },
        instance: {
          ...fixtures.me.instance,
          hosted: opts.hosted ?? false,
        },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
        },
      }),
    ),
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
    comments: { open: 3, expanded: false, onClick: () => {} },
    ...props,
  };
  const root = createRootRoute({ component: NavFromContext });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const qc = makeQueryClient();
  const rendered = render(
    <QueryClientProvider client={qc}>
      <NavPropsContext.Provider value={baseProps}>
        <RouterProvider router={router} />
      </NavPropsContext.Provider>
    </QueryClientProvider>,
  );
  return {
    ...rendered,
    rerenderNav(next: Partial<ComponentProps<typeof TopNavV2>>) {
      rendered.rerender(
        <QueryClientProvider client={qc}>
          <NavPropsContext.Provider value={{ ...baseProps, ...next }}>
            <RouterProvider router={router} />
          </NavPropsContext.Provider>
        </QueryClientProvider>,
      );
    },
  };
}

describe("TopNavV2 version chip (#5215, pick build_in_actions)", () => {
  beforeEach(() => setViewport(false));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("places vN chip in desktop right action cluster and toggles Version History with ARIA", async () => {
    mockTopNav({ hosted: false });
    mount(viewerPath(LANDING.id));

    const bar2 = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
        if (!el) throw new Error("Missing Bar 2");
        return el;
      },
      { timeout: FIRST_LOAD_MS },
    );
    const actions = bar2.querySelector<HTMLElement>("[data-topnav-actions]");
    expect(actions).not.toBeNull();
    const chip = within(actions as HTMLElement).getByRole("button", {
      name: `v${LANDING.currentVersion}, the latest version`,
    });
    expect(chip).toHaveAttribute("data-versions-chip", "");
    expect(chip).toHaveClass("vchip");
    expect(chip).not.toHaveClass("older");
    expect(chip).toHaveAttribute("aria-expanded", "false");
    expect(chip).not.toHaveAttribute("aria-controls");

    fireEvent.click(chip);
    await waitFor(() => {
      expect(chip).toHaveAttribute("aria-expanded", "true");
      expect(chip).toHaveAttribute("aria-controls", VERSIONS_PANEL_ID);
    });
    expect(document.getElementById(VERSIONS_PANEL_ID)).not.toBeNull();

    // Clicking again closes Version History.
    fireEvent.click(chip);
    await waitFor(() => {
      expect(chip).toHaveAttribute("aria-expanded", "false");
      expect(chip).not.toHaveAttribute("aria-controls");
    });
  });

  it.each([false, true])(
    "renders older explicit version with amber tint, accessible name, and New version button (hosted=%s)",
    async (hosted) => {
      mockTopNav({ hosted });
      mount(viewerPath(LANDING.id, 1));

      const bar2 = await waitFor(
        () => {
          const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
          if (!el) throw new Error("Missing Bar 2");
          return el;
        },
        { timeout: FIRST_LOAD_MS },
      );
      const actions = bar2.querySelector<HTMLElement>("[data-topnav-actions]");
      expect(actions).not.toBeNull();

      const chip = within(actions as HTMLElement).getByRole("button", {
        name: "Version 1, not the latest",
      });
      expect(chip).toHaveAttribute("data-versions-chip", "");
      expect(chip).toHaveClass("vchip", "older");
      expect(chip.querySelector(".vdot")).not.toBeNull();
      expect(
        within(actions as HTMLElement).getByRole("button", {
          name: "New version",
        }),
      ).toBeInTheDocument();
    },
  );

  it("shows 4s Updated to vN cue on auto-reload (swapped) and clears on expiry or click", async () => {
    vi.useFakeTimers();
    const onClearSwapped = vi.fn();
    const onVersions = vi.fn();

    renderTopNav({
      version: 4,
      swapped: { version: 4, prev: 3 },
      onClearSwapped,
      onVersions,
    });

    await act(async () => {
      await Promise.resolve();
    });

    const chip = screen.getByRole("button", {
      name: "Updated to v4, the latest version",
    });
    expect(chip).toHaveClass("vchip", "updated");
    expect(chip).toHaveTextContent("Updated to v4");
    expect(chip.querySelector(".vdot")).not.toBeNull();

    // Still visible just before 4s.
    await act(async () => {
      vi.advanceTimersByTime(UPDATED_CUE_MS - 1);
    });
    expect(onClearSwapped).not.toHaveBeenCalled();

    // Auto-clears at 4s.
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onClearSwapped).toHaveBeenCalledWith(4);

    // Clicking while updated immediately clears the cue and toggles Version History.
    onClearSwapped.mockClear();
    fireEvent.click(chip);
    expect(onClearSwapped).toHaveBeenCalledWith(4);
    expect(onVersions).toHaveBeenCalledTimes(1);
  });

  it("shows Updated to vN on standalone non-explicit version increment and settles after 4s", async () => {
    vi.useFakeTimers();
    const { rerenderNav } = renderTopNav({
      artifact: { ...LANDING, currentVersion: 3 },
      version: 3,
      explicitVersion: false,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByRole("button", { name: "v3, the latest version" }),
    ).toHaveTextContent("v3");

    rerenderNav({
      artifact: { ...LANDING, currentVersion: 4 },
      version: 4,
      explicitVersion: false,
    });
    await act(async () => {
      await Promise.resolve();
    });

    const updated = screen.getByRole("button", {
      name: "Updated to v4, the latest version",
    });
    expect(updated).toHaveClass("vchip", "updated");

    await act(async () => {
      vi.advanceTimersByTime(UPDATED_CUE_MS);
    });

    const settled = screen.getByRole("button", {
      name: "v4, the latest version",
    });
    expect(settled).toHaveTextContent("v4");
    expect(settled).not.toHaveClass("updated");
  });

  it("does NOT show Updated to vN when navigating back from an explicit older version", async () => {
    vi.useFakeTimers();
    const { rerenderNav } = renderTopNav({
      artifact: { ...LANDING, currentVersion: 4 },
      version: 2,
      explicitVersion: true,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByRole("button", { name: "Version 2, not the latest" }),
    ).toHaveClass("older");

    rerenderNav({
      artifact: { ...LANDING, currentVersion: 4 },
      version: 4,
      explicitVersion: false,
    });
    await act(async () => {
      await Promise.resolve();
    });

    const settled = screen.getByRole("button", {
      name: "v4, the latest version",
    });
    expect(settled).toHaveTextContent("v4");
    expect(settled).not.toHaveClass("updated");
  });

  it("renders a read-only span (no button) for signed-out viewers and guest viewers", async () => {
    const { unmount } = renderTopNav({ authed: false, version: 4 });
    await waitFor(() => {
      const ro = document.querySelector("[data-versions-readonly]");
      expect(ro).not.toBeNull();
      expect(ro?.tagName).toBe("SPAN");
      expect(ro).toHaveTextContent("v4");
    });
    expect(document.querySelector("[data-versions-chip]")).toBeNull();
    unmount();

    renderTopNav({
      authed: true,
      outsider: true,
      version: 4,
      artifact: {
        ...LANDING,
        currentVersion: 4,
        access: "viewer",
        can: {
          edit: false,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
        },
      },
    });
    await waitFor(() => {
      const ro = document.querySelector("[data-versions-readonly]");
      expect(ro).not.toBeNull();
      expect(ro?.tagName).toBe("SPAN");
      expect(ro).toHaveTextContent("v4");
    });
    expect(document.querySelector("[data-versions-chip]")).toBeNull();
  });

  it("renders clickable vN chip for self-hosted guest editors (outsider with can.edit) (#5619)", async () => {
    const onVersions = vi.fn();
    renderTopNav({
      authed: true,
      outsider: true,
      version: 4,
      onVersions,
      artifact: {
        ...LANDING,
        currentVersion: 4,
        access: "editor",
        can: {
          edit: true,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: true,
        },
      },
    });
    const chip = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-versions-chip]");
      if (!el) throw new Error("Missing version chip");
      return el;
    });
    expect(chip.tagName).toBe("BUTTON");
    expect(chip).toHaveTextContent("v4");
    expect(document.querySelector("[data-versions-readonly]")).toBeNull();
    fireEvent.click(chip);
    expect(onVersions).toHaveBeenCalledTimes(1);
  });

  it("places vN chip in right action cluster and openFull before More when embedded in Inbox tray (#6163)", async () => {
    renderTopNav({
      embedded: {
        controls: <span data-testid="tray-controls" />,
        openFull: <span data-testid="tray-open" />,
      },
      version: 4,
    });

    const bar2 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
      if (!el) throw new Error("Missing Bar 2");
      return el;
    });
    const actions = bar2.querySelector<HTMLElement>("[data-topnav-actions]");
    expect(actions).not.toBeNull();
    const chip = actions?.querySelector<HTMLElement>("[data-versions-chip]");
    expect(chip).not.toBeNull();
    expect(chip).toHaveTextContent("v4");
    expect(bar2.querySelectorAll("[data-versions-chip]")).toHaveLength(1);
    const openFull = actions?.querySelector<HTMLElement>(
      '[data-testid="tray-open"]',
    );
    const more = actions?.querySelector<HTMLElement>("[data-viewer-more]");
    expect(openFull).not.toBeNull();
    expect(more).not.toBeNull();
    expect(
      (openFull as HTMLElement).compareDocumentPosition(more as HTMLElement) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("renders vN chip + New version on Row 2 left at 390px mobile without duplicating desktop chip", async () => {
    setViewport(true);
    renderTopNav({
      artifact: { ...LANDING, currentVersion: 4 },
      version: 2,
      explicitVersion: true,
    });

    const mobile = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-mobile]");
      if (!el) throw new Error("Missing mobile bar");
      return el;
    });
    const subLeft = mobile.querySelector<HTMLElement>(".mob-sub-left");
    expect(subLeft).not.toBeNull();
    expect(
      within(subLeft as HTMLElement).getByRole("button", {
        name: "Version 2, not the latest",
      }),
    ).toHaveClass("vchip", "older");
    expect(
      within(subLeft as HTMLElement).getByRole("button", {
        name: "New version",
      }),
    ).toBeInTheDocument();
    // Never duplicated in hidden desktop bar2 while on mobile.
    expect(document.querySelectorAll("[data-versions-chip]")).toHaveLength(1);
  });

  it("keeps Version history in More actions menu alongside the direct version chip", async () => {
    mockTopNav({ hosted: false });
    server.use(
      http.get(`*${R.artifact(LANDING.id)}`, () =>
        HttpResponse.json({
          ...LANDING,
          title:
            "Q1 2027 Enterprise Launch Readiness, Security Audit, and Self-Hosted Deployment Parity Checklist",
        }),
      ),
    );
    mount(viewerPath(LANDING.id));

    const bar2 = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
        if (!el) throw new Error("Missing Bar 2");
        return el;
      },
      { timeout: FIRST_LOAD_MS },
    );
    expect(
      within(bar2).getByRole("button", {
        name: `v${LANDING.currentVersion}, the latest version`,
      }),
    ).toBeInTheDocument();
    fireEvent.keyDown(
      within(bar2).getByRole("button", { name: "More actions" }),
      { key: "Enter" },
    );
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Version history" }),
    ).toBeInTheDocument();
  });
});
