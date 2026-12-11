import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { ErrorBoundary } from "../../src/renderer/components/ErrorBoundary.tsx";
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

  it("does not persist failed custom server before sign-in succeeds, shows cloud errors on cloud view, and clears stale errors across modes", async () => {
    const startSignIn = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockRejectedValueOnce(new Error("browser timeout"));

    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({ signedIn: false }),
      },
      connectors: { detect: vi.fn(), connect: vi.fn(), updateAll: vi.fn() },
      folders: { pickAndAdd: vi.fn(), list: vi.fn(), remove: vi.fn() },
      app: {
        status: vi.fn(),
        checkUpdates: vi.fn(),
        restartToUpdate: vi.fn(),
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(bridge.auth.status).toHaveBeenCalled());

    fireEvent.click(
      screen.getByRole("button", { name: "Use a self-hosted server" }),
    );
    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://broken.internal.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => {
      expect(
        screen.getByText(/Could not reach an Open Artifacts server/),
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Back to cloud sign-in" }),
    );
    expect(
      screen.queryByText(/Could not reach an Open Artifacts server/),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignIn).toHaveBeenLastCalledWith("https://open-artifacts.app");
    await waitFor(() => {
      expect(
        screen.getByText(/Could not complete sign-in in your browser/),
      ).toBeInTheDocument();
    });
  });

  it("validates malformed IPC payloads safely, wires folder unlink + Quick Open navigation, blocks Cmd+K under Quit Guard, and catches render errors in ErrorBoundary", async () => {
    const removeFolder = vi.fn().mockResolvedValue({ ok: true });
    const bridge: ChromeDesktopApi = {
      tabs: {
        list: vi.fn().mockResolvedValue({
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
        }),
        open: vi.fn(),
        close: vi.fn(),
        activate: vi.fn(),
      },
      auth: {
        startSignIn: vi.fn(),
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: true,
          instanceOrigin: "https://open-artifacts.app",
        }),
      },
      connectors: {
        detect: vi.fn().mockResolvedValue("not-an-array"),
        connect: vi.fn(),
        updateAll: vi.fn(),
      },
      folders: {
        pickAndAdd: vi.fn(),
        list: vi.fn().mockResolvedValue([
          {
            id: "f_docs",
            name: "Board Packet",
            localPath: "~/Documents/Board",
            syncedCount: 4,
            status: "synced",
            skippedFiles: "bad-field",
          },
        ]),
        remove: removeFolder,
      },
      app: {
        status: vi.fn().mockResolvedValue({
          offline: false,
          liveAgentCount: 1,
          update: { status: "ready", version: "1.4.2" },
        }),
        checkUpdates: vi.fn(),
        restartToUpdate: vi.fn(),
      },
    };

    const { unmount } = render(<DesktopApp bridge={bridge} />);
    await waitFor(() => {
      expect(screen.getByText("Update ready · v1.4.2")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Update ready/ }));
    expect(screen.getByText("Open Artifacts 1.4.2")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByText("Synced Folders")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Synced Folders"));
    expect(screen.getByText("Board Packet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop syncing..." }));
    fireEvent.click(screen.getByRole("button", { name: "Stop syncing" }));
    expect(removeFolder).toHaveBeenCalledWith("f_docs");
    unmount();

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
          dirtyTabIds: ["t1"],
        }}
        quitGuardDirtyTabs={[
          {
            id: "t1",
            url: "https://open-artifacts.app/a/t1",
            title: "Draft Memo",
            zone: "server",
            pinned: false,
            dirty: true,
          },
        ]}
      />,
    );
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(
      screen.queryByRole("dialog", { name: "Quick Open" }),
    ).not.toBeInTheDocument();

    const Boom = () => {
      throw new Error("render boom");
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      );
      expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("syncs Quit Guard on quitGuardDirtyTabs prop updates, renders workspace h1, suppresses active tab highlight on non-workspace panels, and routes interactive sign-in to Onboarding", async () => {
    const dirtyTab = {
      id: "t1",
      url: "https://open-artifacts.app/a/t1",
      title: "Draft Memo",
      zone: "server" as const,
      pinned: false,
      dirty: true,
    };
    const snapshot = {
      homeTab: {
        id: "tab_home",
        url: "https://open-artifacts.app/",
        title: "Home",
        zone: "server" as const,
        pinned: true,
        dirty: false,
      },
      visibleTabs: [dirtyTab],
      overflowTabs: [],
      activeTabId: "t1",
      dirtyTabIds: ["t1"],
    };

    const { rerender, unmount } = render(
      <DesktopShell
        os="mac"
        theme="light"
        screen="workspace"
        tabSnapshot={snapshot}
        quitGuardDirtyTabs={[]}
      />,
    );

    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "Open Artifacts Workspace",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", {
        name: "Finish saving edits before quitting?",
      }),
    ).not.toBeInTheDocument();

    // Updating quitGuardDirtyTabs after mount opens Quit Guard; Cancel closes; a new array re-opens it.
    rerender(
      <DesktopShell
        os="mac"
        theme="light"
        screen="workspace"
        tabSnapshot={snapshot}
        quitGuardDirtyTabs={[dirtyTab]}
      />,
    );
    expect(
      screen.getByRole("dialog", {
        name: "Finish saving edits before quitting?",
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", {
        name: "Finish saving edits before quitting?",
      }),
    ).not.toBeInTheDocument();

    rerender(
      <DesktopShell
        os="mac"
        theme="light"
        screen="workspace"
        tabSnapshot={snapshot}
        quitGuardDirtyTabs={[{ ...dirtyTab }]}
      />,
    );
    expect(
      screen.getByRole("dialog", {
        name: "Finish saving edits before quitting?",
      }),
    ).toBeInTheDocument();

    // Non-workspace panels suppress active artifact tab highlight in Titlebar.
    rerender(
      <DesktopShell
        os="mac"
        theme="light"
        screen="connectors"
        tabSnapshot={snapshot}
        connectors={[]}
      />,
    );
    expect(
      screen.getByText("Draft Memo").closest("button"),
    ).not.toHaveAttribute("aria-current", "page");
    unmount();

    // Interactive sign-in lands on 1-Click Connect Onboarding and transitions to Workspace.
    let signedIn = false;
    const bridge: ChromeDesktopApi = {
      tabs: {
        list: vi.fn().mockResolvedValue(snapshot),
        open: vi.fn(),
        close: vi.fn(),
        activate: vi.fn().mockResolvedValue({ ok: true }),
      },
      auth: {
        startSignIn: vi.fn().mockImplementation(async () => {
          signedIn = true;
          return { ok: true };
        }),
        signOut: vi.fn(),
        status: vi.fn().mockImplementation(async () => ({
          signedIn,
          instanceOrigin: "https://open-artifacts.app",
        })),
      },
      connectors: {
        detect: vi.fn().mockResolvedValue([]),
        connect: vi.fn(),
        updateAll: vi.fn(),
      },
      folders: {
        pickAndAdd: vi.fn(),
        list: vi.fn().mockResolvedValue([]),
        remove: vi.fn(),
      },
      app: {
        status: vi
          .fn()
          .mockResolvedValue({ offline: false, liveAgentCount: 0 }),
        checkUpdates: vi.fn(),
        restartToUpdate: vi.fn(),
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(bridge.auth.status).toHaveBeenCalled());
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    await waitFor(() => {
      expect(
        screen.getByText("No desktop AI apps found on this computer"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Skip to workspace" }));
    expect(screen.getByText("Draft Memo")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByText("1-Click Connect Setup")).toBeInTheDocument();
  });

  it("wires Slice 2b-2 window controls, folder reveal/resume/retry, connector docs, quit guard events, and view visibility", async () => {
    const minimize = vi.fn().mockResolvedValue({ ok: true });
    const reveal = vi.fn().mockResolvedValue({ ok: true });
    const resume = vi.fn().mockResolvedValue({ ok: true });
    const retry = vi.fn().mockResolvedValue({ ok: true });
    const openDocs = vi.fn().mockResolvedValue({ ok: true });
    const submitQuitDecision = vi.fn().mockResolvedValue({ ok: true });
    const setViewVisible = vi.fn().mockResolvedValue({ ok: true });
    const quitGuardListeners: Array<(payload: unknown) => void> = [];

    const bridge: ChromeDesktopApi = {
      tabs: {
        list: vi.fn().mockResolvedValue({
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
        }),
        open: vi.fn(),
        close: vi.fn(),
        activate: vi.fn(),
      },
      auth: {
        startSignIn: vi.fn(),
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: true,
          instanceOrigin: "https://open-artifacts.app",
        }),
      },
      connectors: {
        detect: vi.fn().mockResolvedValue([
          {
            id: "claude-desktop",
            displayName: "Claude Desktop",
            configPath: "~/claude.json",
            detected: true,
            status: "connected",
          },
        ]),
        connect: vi.fn(),
        updateAll: vi.fn(),
        openDocs,
      },
      folders: {
        pickAndAdd: vi.fn(),
        list: vi.fn().mockResolvedValue([
          {
            id: "f_live",
            name: "Live Folder",
            localPath: "~/Documents/Live",
            syncedCount: 2,
            status: "paused",
            skippedFiles: [],
            serverUnreachable: { retryInSeconds: 10, queuedEdits: 1 },
          },
        ]),
        remove: vi.fn(),
        reveal,
        pause: vi.fn(),
        resume,
        retry,
      },
      app: {
        status: vi
          .fn()
          .mockResolvedValue({ offline: false, liveAgentCount: 1 }),
        checkUpdates: vi.fn(),
        restartToUpdate: vi.fn(),
        submitQuitDecision,
        setViewVisible,
      },
      window: {
        minimize,
        maximize: vi.fn().mockResolvedValue({ ok: true }),
        close: vi.fn().mockResolvedValue({ ok: true }),
      },
      events: {
        onQuitGuard: (cb) => {
          quitGuardListeners.push(cb);
          return () => {
            const idx = quitGuardListeners.indexOf(cb);
            if (idx >= 0) quitGuardListeners.splice(idx, 1);
          };
        },
        onStateChanged: () => () => {},
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(setViewVisible).toHaveBeenCalledWith(true));

    fireEvent.click(screen.getByRole("button", { name: "Minimize window" }));
    expect(minimize).toHaveBeenCalledTimes(1);

    // Navigate to Synced Folders via Cmd+K -> hides WebContentsView & wires reveal/resume/retry.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByText("Synced Folders"));
    await waitFor(() => expect(setViewVisible).toHaveBeenCalledWith(false));
    fireEvent.click(screen.getByRole("button", { name: "Reveal in Finder" }));
    fireEvent.click(screen.getByRole("button", { name: "Resume sync" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    expect(reveal).toHaveBeenCalledWith("f_live");
    expect(resume).toHaveBeenCalledWith("f_live");
    expect(retry).toHaveBeenCalledWith("f_live");

    // Push Quit Guard event from main process -> renders dialog & wires Quit anyway IPC.
    for (const cb of quitGuardListeners) {
      cb({
        dirtyTabs: [
          {
            id: "t1",
            url: "https://open-artifacts.app/a/t1",
            title: "Unsaved Memo",
            zone: "server",
            pinned: false,
            dirty: true,
          },
        ],
      });
    }
    await waitFor(() => {
      expect(screen.getByText("Unsaved Memo")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Quit anyway" }));
    expect(submitQuitDecision).toHaveBeenCalledWith("quit-anyway");
  });

  it("hydrates persisted workspaceOrigin from tabs.list().homeTab.url when signed out and passes it to Continue in browser", async () => {
    const startSignIn = vi.fn().mockResolvedValue({ ok: true });
    const bridge: ChromeDesktopApi = {
      tabs: {
        list: vi.fn().mockResolvedValue({
          homeTab: {
            id: "tab_home",
            url: "https://artifacts.leourbina.com/",
            title: "Home",
            zone: "server",
            pinned: true,
            dirty: false,
          },
          visibleTabs: [],
          overflowTabs: [],
          activeTabId: "tab_home",
          dirtyTabIds: [],
        }),
        open: vi.fn(),
        close: vi.fn(),
        activate: vi.fn(),
      },
      auth: {
        startSignIn,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: null,
        }),
      },
      connectors: { detect: vi.fn(), connect: vi.fn(), updateAll: vi.fn() },
      folders: { pickAndAdd: vi.fn(), list: vi.fn(), remove: vi.fn() },
      app: {
        status: vi.fn(),
        checkUpdates: vi.fn(),
        restartToUpdate: vi.fn(),
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => {
      expect(screen.getByText("artifacts.leourbina.com")).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignIn).toHaveBeenCalledWith("https://artifacts.leourbina.com");
  });
});
