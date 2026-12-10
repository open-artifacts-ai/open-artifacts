import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";
import { DesktopShell } from "../../src/renderer/DesktopShell.tsx";

describe("DesktopApp production entry & DesktopShell keyboard shortcuts", () => {
  it("starts cleanly on Sign-In with zero demo fixtures when no bridge is present", () => {
    render(<DesktopApp />);
    expect(screen.getByText("Sign in to Open Artifacts")).toBeInTheDocument();
    expect(screen.getByText("open-artifacts.app")).toBeInTheDocument();
    expect(screen.queryByText(/Q4 Board/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/artifacts\.leourbina\.com/),
    ).not.toBeInTheDocument();
  });

  it("hydrates authenticated workspace state from ChromeDesktopApi and wires actions", async () => {
    const activate = vi.fn().mockResolvedValue({ ok: true });
    const close = vi.fn().mockResolvedValue({ ok: true });
    const bridge: ChromeDesktopApi = {
      tabs: {
        list: vi.fn().mockResolvedValue({
          homeTab: {
            id: "tab_home",
            url: "https://team.example.com/",
            title: "Home",
            zone: "server",
            pinned: true,
            dirty: false,
          },
          visibleTabs: [
            {
              id: "t1",
              url: "https://team.example.com/a/spec",
              title: "Launch Spec",
              zone: "server",
              pinned: false,
              dirty: false,
            },
          ],
          overflowTabs: [],
          activeTabId: "t1",
          dirtyTabIds: [],
        }),
        open: vi.fn(),
        close,
        activate,
      },
      auth: {
        startSignIn: vi.fn().mockResolvedValue({ ok: true }),
        signOut: vi.fn().mockResolvedValue({ ok: true }),
        status: vi.fn().mockResolvedValue({
          signedIn: true,
          instanceOrigin: "https://team.example.com",
        }),
      },
      connectors: {
        detect: vi.fn().mockResolvedValue([]),
        connect: vi.fn().mockResolvedValue({ ok: true }),
        updateAll: vi.fn().mockResolvedValue({ ok: true }),
      },
      folders: {
        pickAndAdd: vi.fn().mockResolvedValue({ ok: true }),
        list: vi.fn().mockResolvedValue([]),
        remove: vi.fn().mockResolvedValue({ ok: true }),
      },
      app: {
        status: vi
          .fn()
          .mockResolvedValue({ offline: false, liveAgentCount: 2 }),
        checkUpdates: vi.fn().mockResolvedValue({ status: "idle" }),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => {
      expect(screen.getByText("Launch Spec")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Close Launch Spec" }));
    expect(close).toHaveBeenCalledWith("t1");
  });

  it("toggles QuickOpenModal on Cmd+K / Ctrl+K and closes on Escape", () => {
    render(
      <DesktopShell
        os="mac"
        theme="light"
        screen="workspace"
        tabSnapshot={{
          homeTab: {
            id: "tab_home",
            url: "https://open-artifacts.app/",
            title: "Home",
            zone: "server",
            pinned: true,
            dirty: false,
          },
          visibleTabs: [],
          overflowTabs: [],
          activeTabId: "tab_home",
          dirtyTabIds: [],
        }}
        quickOpenItems={[
          { id: "cmd_sync", title: "Sync a local folder...", kind: "action" },
        ]}
      />,
    );

    expect(
      screen.queryByRole("dialog", { name: "Quick Open" }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(
      screen.getByRole("dialog", { name: "Quick Open" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Quick Open" }),
    ).not.toBeInTheDocument();
  });
});
