import type { DesktopSidebarState, WorkspaceBridge } from "@oa/desktop-core";
import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, expect, it, vi } from "vitest";
import { installHarness, mount, mountHosted, server } from "./harness";

installHarness();
afterEach(() => {
  delete window.oaDesktop;
});

const landing = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!landing) throw new Error("Missing Landing page fixture");

function setup(app = true, sync = true, route = "/", topNavV2 = false) {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        canConnect: true,
        busOn: true,
        flags: {
          ...fixtures.me.flags,
          "viewer.top_nav_v2": topNavV2,
          "desktop.app": app,
          "desktop.local_sync": sync,
        },
      }),
    ),
  );
  mount(route);
}

const state: DesktopSidebarState = {
  liveAgentCount: 3,
  connectedAppCount: 1,
  folders: [
    {
      id: "a",
      name: "Board",
      status: "synced",
      syncedCount: 14,
      syncedArtifactIds: [landing.id],
    },
    {
      id: "b",
      name: "Finance & Annual Budget Models 2026",
      status: "paused",
      syncedCount: 0,
    },
    { id: "c", name: "Contracts", status: "error", syncedCount: 0 },
    { id: "d", name: "Specs", status: "offline", syncedCount: 0 },
  ],
};
function makeBridge() {
  let send: (next: DesktopSidebarState) => void = () => {};
  const bridge: WorkspaceBridge = {
    isDesktop: true,
    openTab: vi.fn(async () => {}),
    openAgentsPanel: vi.fn(async () => {}),
    openDesktopSettings: vi.fn(async () => {}),
    openSyncedFolders: vi.fn(async () => {}),
    pickAndAddFolder: vi.fn(async () => {}),
    getDesktopSidebarState: async () => state,
    subscribeDesktopSidebarState: (cb) => {
      send = cb;
      return vi.fn();
    },
  };
  return { bridge, update: (next: DesktopSidebarState) => send(next) };
}

it.each([true, false])(
  "retains web navigation without a bridge or with desktop.app off (web %s)",
  async (web) => {
    if (!web) window.oaDesktop = makeBridge().bridge;
    setup(web);
    expect(await screen.findByRole("link", { name: "Agents" })).toHaveAttribute(
      "href",
      "/agents",
    );
    expect(screen.queryByText("Sync a folder")).toBeNull();
    await screen.findAllByText("Landing page");
    expect(screen.queryByText("Synced")).toBeNull();
  },
);
it("keeps the workspace controls live and reserves only blank space for native settings", async () => {
  const { bridge } = makeBridge();
  const report = vi.fn(
    async (
      _rect: Parameters<NonNullable<WorkspaceBridge["reportSettingsSlot"]>>[0],
    ) => {},
  );
  window.oaDesktop = { ...bridge, reportSettingsSlot: report };
  setup(true, true, "/settings/profile");
  await screen.findByRole("navigation", { name: "Settings sections" });
  await screen.findByRole("button", { name: "Desktop" });
  const search = await screen.findByLabelText(/^Search (artifacts|in )/);
  const event = new CustomEvent("oa-settings", {
    cancelable: true,
    detail: "desktop",
  });
  act(() => {
    window.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(
    await screen.findByRole("button", { name: "Desktop" }),
  ).toHaveAttribute("aria-current", "page");
  expect(screen.getByLabelText(/^Search (artifacts|in )/)).toBe(search);
  expect(screen.getByRole("link", { name: "Agents" })).toBeVisible();
  expect(
    screen.queryByRole("navigation", { name: "Desktop sections" }),
  ).toBeNull();
  expect(report).toHaveBeenCalledWith({
    x: expect.any(Number),
    y: expect.any(Number),
    width: expect.any(Number),
    height: expect.any(Number),
  });
  // Clicking sidebar Settings while on Desktop returns to Account and closes the slot.
  fireEvent.click(screen.getByRole("link", { name: "Settings" }));
  await screen.findByRole("navigation", { name: "Settings sections" });
  expect(screen.getByRole("link", { name: "Account" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(report).toHaveBeenLastCalledWith(null);
  fireEvent.click(screen.getByRole("button", { name: "Desktop" }));
  expect(bridge.openDesktopSettings).toHaveBeenCalledOnce();
  act(() => {
    window.dispatchEvent(
      new CustomEvent("oa-settings", { cancelable: true, detail: "desktop" }),
    );
  });
  expect(
    await screen.findByRole("button", { name: "Desktop" }),
  ).toHaveAttribute("aria-current", "page");
  fireEvent.click(screen.getByRole("link", { name: "Account" }));
  await screen.findByRole("navigation", { name: "Settings sections" });
  expect(report).toHaveBeenLastCalledWith(null);
});

it("leaves the standalone frame to older desktops without a native slot", async () => {
  window.oaDesktop = makeBridge().bridge;
  setup();
  await screen.findByRole("link", { name: "Settings" });
  const event = new CustomEvent("oa-settings", {
    cancelable: true,
    detail: "desktop",
  });
  act(() => {
    window.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(false);
  expect(
    screen.queryByRole("navigation", { name: "Settings groups" }),
  ).toBeNull();
});

it("opens Account directly when clicking Settings in Desktop in hosted mode", async () => {
  const { bridge } = makeBridge();
  window.oaDesktop = bridge;
  mountHosted("/", undefined, (me) => ({
    ...me,
    flags: { ...me.flags, "desktop.app": true },
  }));
  fireEvent.click(await screen.findByRole("link", { name: "Settings" }));
  expect(bridge.openDesktopSettings).not.toHaveBeenCalled();
  expect(await screen.findByRole("link", { name: "Account" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(screen.getByRole("link", { name: "Profile" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  fireEvent.click(screen.getByRole("button", { name: "Desktop" }));
  expect(bridge.openDesktopSettings).toHaveBeenCalledOnce();
});

it("opens Members directly when Settings needs attention in Desktop", async () => {
  const { bridge } = makeBridge();
  window.oaDesktop = bridge;
  mountHosted("/", { unhealthy: true }, (me) => ({
    ...me,
    flags: { ...me.flags, "desktop.app": true },
  }));
  const link = await screen.findByRole("link", { name: /Settings.*attention/ });
  fireEvent.click(link);
  expect(bridge.openDesktopSettings).not.toHaveBeenCalled();
  const sections = await screen.findByRole("navigation", {
    name: "Settings sections",
  });
  expect(
    within(sections).getByRole("link", { name: /^Members\b/ }),
  ).toHaveAttribute("aria-current", "page");
});

it("returns a capped member with no active machines to Profile", async () => {
  window.oaDesktop = makeBridge().bridge;
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        user: { ...fixtures.me.user, role: "member" },
        flags: { ...fixtures.me.flags, "desktop.app": true },
        canConnect: false,
        busOn: true,
      }),
    ),
    http.get(`*${R.busMachines}`, () => HttpResponse.json({ machines: [] })),
  );
  mount("/");
  await screen.findAllByText("Landing page");
  act(() => {
    window.dispatchEvent(new CustomEvent("oa-settings", { detail: "members" }));
  });
  expect(await screen.findByRole("link", { name: "Profile" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(screen.queryByRole("link", { name: "Machines" })).toBeNull();
});

it("offers Agents alone with local sync off", async () => {
  window.oaDesktop = makeBridge().bridge;
  setup(true, false);
  await screen.findByRole("link", { name: "Agents" });
  expect(screen.queryByText("Synced Folders")).toBeNull();
  expect(screen.queryByText("Sync a folder")).toBeNull();
  await screen.findAllByText("Landing page");
  expect(screen.queryByText("Synced")).toBeNull();
});
it("handles delayed sign-in, every folder state, panel actions and live updates", async () => {
  setup();
  await screen.findByRole("link", { name: "Agents" });
  const { bridge, update } = makeBridge();
  window.oaDesktop = bridge;
  act(() => {
    window.dispatchEvent(new Event("oa-desktop-ready"));
  });
  const folders = await screen.findByRole("button", { name: "Synced Folders" });
  expect(folders.closest("nav")).toHaveAttribute("aria-label", "My Artifacts");
  expect(screen.queryByText("Desktop Settings")).toBeNull();
  expect(screen.queryByText("Sync a folder")).toBeNull();
  fireEvent.click(folders);
  for (const chip of ["14", "Paused", "Error", "Offline"])
    expect(screen.getByText(chip)).toBeVisible();
  fireEvent.click(screen.getByTitle(state.folders[1].name));
  expect(bridge.openSyncedFolders).toHaveBeenCalledWith("b");
  fireEvent.click(screen.getByText("Manage folders"));
  expect(bridge.openSyncedFolders).toHaveBeenLastCalledWith(undefined);
  act(() => update({ ...state, folders: [], liveAgentCount: 0 }));
  expect(screen.queryByTitle(state.folders[1].name)).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "Agents" }));
  const connect = await screen.findByRole("button", {
    name: "Connect AI apps",
  });
  expect(bridge.openAgentsPanel).not.toHaveBeenCalled();
  fireEvent.click(connect);
  expect(bridge.openAgentsPanel).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("link", { name: "Settings" }));
  expect(bridge.openDesktopSettings).not.toHaveBeenCalled();
  const desktop = await screen.findByRole("button", { name: "Desktop" });
  expect(screen.getByRole("link", { name: "Account" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(screen.getByRole("link", { name: "Profile" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  fireEvent.click(desktop);
  expect(bridge.openDesktopSettings).toHaveBeenCalledOnce();
});

const statuses = [
  ["synced", "Synced"],
  ["paused", "Paused"],
  ["error", "Error"],
  ["offline", "Offline"],
] as const;

it("shows only verified items in grid and list and opens the folder in every state", async () => {
  const { bridge, update } = makeBridge();
  window.oaDesktop = bridge;
  setup();
  await screen.findByText("Synced");
  for (const name of ["Grid view", "List view"]) {
    fireEvent.click(await screen.findByLabelText(name));
    for (const [status, label] of statuses) {
      const folder = {
        ...state.folders[0],
        status,
        syncExplanation: "Safe status details",
      };
      act(() => update({ ...state, folders: [folder] }));
      const pill = screen.getByRole("button", {
        name: `${label} · Open Board in Synced Folders`,
      });
      expect(pill.closest("[data-artifact-id]")).toHaveTextContent(
        "Landing page",
      );
      expect(pill).toHaveAttribute("title", "Board · Safe status details");
      expect(document.querySelectorAll(".oa-synced-pill")).toHaveLength(1);
      fireEvent.click(pill);
      expect(bridge.openSyncedFolders).toHaveBeenLastCalledWith("a");
    }
  }
  for (const folders of [
    [{ ...state.folders[0], status: "syncing" as const }],
    [{ ...state.folders[0], syncedArtifactIds: undefined }],
    [
      {
        ...state.folders[0],
        name: "Landing page",
        syncedArtifactIds: ["other"],
      },
    ],
    [],
  ]) {
    act(() => update({ ...state, folders }));
    expect(document.querySelector(".oa-synced-pill")).toBeNull();
  }
});

it.each([true, false])(
  "shows a live Doc link in the active viewer header (Top Nav v2 %s)",
  async (topNavV2) => {
    const { bridge, update } = makeBridge();
    window.oaDesktop = bridge;
    const id = state.folders[0].syncedArtifactIds?.[0];
    if (!id) throw new Error("Expected a synced artifact");
    server.use(
      http.get(`*/api/v1/artifacts/${id}`, () =>
        HttpResponse.json({ ...landing, format: "doc" }),
      ),
      http.get(`*/api/v1/artifacts/${id}/versions`, () =>
        HttpResponse.json(
          (fixtures.versions[id] ?? []).map((v) => ({ ...v, format: "doc" })),
        ),
      ),
    );
    setup(true, true, viewerPath(id), topNavV2);
    const pill = await screen.findByRole("button", {
      name: "Synced to disk · Open Board in Synced Folders",
    });
    expect(
      pill.closest(topNavV2 ? "[data-topnav-bar2]" : ".oa-vt"),
    ).not.toBeNull();
    for (const [status, label] of statuses) {
      act(() =>
        update({ ...state, folders: [{ ...state.folders[0], status }] }),
      );
      expect(pill).toHaveTextContent(
        status === "synced" ? "Synced to disk" : label,
      );
      fireEvent.click(pill);
      expect(bridge.openSyncedFolders).toHaveBeenLastCalledWith("a");
    }
    act(() => update({ ...state, folders: [] }));
    expect(pill).not.toBeInTheDocument();
  },
);
