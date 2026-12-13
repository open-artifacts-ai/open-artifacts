import type { DesktopSidebarState, WorkspaceBridge } from "@oa/desktop-core";
import { R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { act, fireEvent, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();
afterEach(() => {
  delete window.oaDesktop;
});

function setup(app = true, sync = true) {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        canConnect: true,
        busOn: true,
        flags: {
          ...fixtures.me.flags,
          "desktop.app": app,
          "desktop.local_sync": sync,
        },
      }),
    ),
  );
  mount("/");
}

const state: DesktopSidebarState = {
  liveAgentCount: 3,
  connectedAppCount: 1,
  folders: [
    { id: "a", name: "Board", status: "synced", syncedCount: 14 },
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
  },
);
it("offers Agents alone with local sync off", async () => {
  window.oaDesktop = makeBridge().bridge;
  setup(true, false);
  await screen.findByRole("button", { name: /Agents 3/ });
  expect(screen.queryByText("Sync a folder")).toBeNull();
});
it("handles delayed sign-in, every folder state, panel actions and live updates", async () => {
  setup();
  await screen.findByRole("link", { name: "Agents" });
  const { bridge, update } = makeBridge();
  window.oaDesktop = bridge;
  act(() => {
    window.dispatchEvent(new Event("oa-desktop-ready"));
  });
  fireEvent.click(await screen.findByRole("button", { name: /Agents 3/ }));
  expect(bridge.openAgentsPanel).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Desktop Settings" }));
  expect(bridge.openDesktopSettings).toHaveBeenCalledOnce();
  expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
  expect(screen.getByText("Synced Folders (4)")).toBeVisible();
  for (const chip of ["14", "Paused", "Error", "Offline"])
    expect(screen.getByText(chip)).toBeVisible();
  fireEvent.click(screen.getByTitle(state.folders[1].name));
  expect(bridge.openSyncedFolders).toHaveBeenCalledWith("b");
  fireEvent.click(screen.getByText("Sync a folder"));
  expect(bridge.pickAndAddFolder).toHaveBeenCalledOnce();
  act(() => update({ ...state, folders: [], liveAgentCount: 0 }));
  expect(screen.getByText("Synced Folders (0)")).toBeVisible();
  expect(screen.getByRole("button", { name: /Agents 0/ })).toBeVisible();
});
