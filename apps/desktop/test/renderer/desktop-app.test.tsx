import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ChromeDesktopApi,
  createChromeBridge,
} from "../../src/preload/chrome-bridge.ts";
import { ErrorBoundary } from "../../src/renderer/components/ErrorBoundary.tsx";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";
import { DesktopShell } from "../../src/renderer/DesktopShell.tsx";
import type { SyncedFolderState } from "../../src/renderer/types.ts";

describe("DesktopApp production entry & DesktopShell keyboard shortcuts", () => {
  beforeEach(() => {
    const platform = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("MacIntel");
    return () => platform.mockRestore();
  });
  it("starts cleanly on Sign-In with an empty Workspace address input when no bridge is present", () => {
    render(<DesktopApp />);
    expect(screen.getByText("Welcome to Open Artifacts")).toBeVisible();
    fireEvent.click(screen.getByText("Sign in"));
    const input = screen.getByLabelText(/Workspace name or website/i);
    expect(input).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Continue in browser" }),
    ).toBeDisabled();
    expect(screen.queryByText(/Q4 Board/)).not.toBeInTheDocument();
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

  it("streams update progress and requests a guarded restart from the existing popover", async () => {
    let guard!: (state: unknown) => void;
    let push!: (state: unknown) => void;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "auth:status")
        return { signedIn: true, instanceOrigin: "https://team.example" };
      if (channel === "app:status")
        return { update: { status: "idle", automatic: true } };
      if (channel === "folders:list") return [];
      return null;
    });
    const bridge = createChromeBridge(invoke, (channel, listener) => {
      if (channel === "app:quit-guard") guard = listener;
      if (channel === "app:state-changed") push = listener;
      return () => {};
    });
    render(<DesktopApp bridge={bridge} />);
    await screen.findByText("Open Artifacts Workspace");
    await act(async () =>
      push({
        update: {
          status: "downloading",
          version: "1.2.3",
          percent: 42,
          automatic: true,
        },
      }),
    );
    fireEvent.click(screen.getByText("Downloading 1.2.3 · 42%"));
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "42",
    );
    await act(async () =>
      push({ update: { status: "ready", version: "1.2.3", automatic: true } }),
    );
    fireEvent.click(screen.getByText("Restart to update"));
    expect(invoke).toHaveBeenCalledWith("app:restart-to-update", {});
    await act(async () =>
      guard({
        reason: "update",
        dirtyTabs: [
          {
            id: "d",
            title: "Dirty",
            url: "https://team.example/a/d",
            dirty: true,
          },
        ],
      }),
    );
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.queryByText("Restart to update")).toBeNull();
    expect(screen.getByText("Update ready · v1.2.3")).toBeVisible();
  });

  it("keeps the title bar and folder in sync through the first scan and rescan", async () => {
    let push!: (payload: unknown) => void;
    const scanning: SyncedFolderState = {
      id: "field-notes",
      name: "Field notes",
      localPath: "~/Documents/Field notes",
      status: "syncing",
      syncedCount: 0,
      skippedFiles: [],
    };
    let finishList!: (folders: SyncedFolderState[]) => void;
    const firstList = new Promise<SyncedFolderState[]>((resolve) => {
      finishList = resolve;
    });
    let folders: SyncedFolderState[] | Promise<SyncedFolderState[]> = [];
    const bridge = createChromeBridge(
      async (channel) => {
        if (channel === "auth:status")
          return { signedIn: true, instanceOrigin: "https://team.example" };
        if (channel === "app:status")
          return {
            busStatus: { state: "running", hubConnected: true },
            localSyncEnabled: true,
            liveAgentCount: 2,
          };
        if (channel === "folders:pick-and-add")
          return { canceled: false, folder: scanning };
        if (channel === "folders:list") return folders;
        return null;
      },
      (channel, listener) => {
        if (channel === "app:state-changed") push = listener;
        return () => {};
      },
    );
    render(<DesktopApp bridge={bridge} />);
    await screen.findByText("Open Artifacts Workspace");
    // The picker can return before the first folders:list reply.
    folders = firstList;
    await act(async () => push({ command: "pick-folder" }));
    expect(screen.queryByText("No synced folder linked yet")).toBeNull();
    const panel = within(
      screen.getByLabelText("Field notes local folder sync"),
    );
    const update = async (next: SyncedFolderState) => {
      folders = [next];
      await act(async () => push({}));
    };
    const expectScanning = () => {
      expect(screen.getByTitle("Desktop helper")).toHaveTextContent(
        "2 agents live · Syncing",
      );
      expect(panel.getByText("Syncing")).toBeVisible();
      expect(screen.queryByText("Synced")).toBeNull();
      expect(panel.queryByText("This synced folder is empty")).toBeNull();
    };

    expectScanning();
    const populated: SyncedFolderState = {
      ...scanning,
      status: "synced",
      syncedCount: 1,
      artifacts: [
        {
          artifactId: "route",
          relPath: "Route.md",
          format: "doc",
          state: "synced",
          version: 1,
          syncedAt: Date.now(),
        },
      ],
    };
    await update(populated);
    expect(screen.getByTitle("Desktop helper")).toHaveTextContent("Synced");
    expect(panel.getByText("Synced")).toBeVisible();
    const card = panel.getByRole("button", { name: /Route\.md/ });
    // Older refreshes can finish after the engine has already reported success.
    await act(async () => finishList([scanning]));
    expect(card).toBeVisible();
    expect(panel.getByText("Synced")).toBeVisible();
    await update({ ...populated, status: "syncing" });
    expectScanning();
    expect(card).toBeVisible();
    await update(populated);
    expect(card).toBeVisible();
    expect(panel.getByText("Synced")).toBeVisible();
  });

  it("holds disconnect pending until detection finishes and keeps the helper accessible", async () => {
    let push!: (payload: unknown) => void;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const disconnect = vi.fn();
    const rescan = vi.fn();
    const settings = vi.fn();
    const bridge = createChromeBridge(
      async (channel, payload) => {
        if (channel === "auth:status")
          return { signedIn: true, instanceOrigin: "https://team.example" };
        if (channel === "connectors:disconnect") {
          disconnect();
          return { ok: true };
        }
        if (channel === "connectors:detect") {
          const removed = disconnect.mock.calls.length > 0;
          if (removed) {
            rescan();
            await pending;
          }
          return [
            {
              id: "cursor",
              displayName: "Cursor",
              detected: true,
              status: removed ? "installed" : "connected",
              localVerified: !removed,
            },
          ];
        }
        if (channel === "app:settings") settings(payload);
        return null;
      },
      (channel, listener) => {
        if (channel === "app:state-changed") push = listener;
        return () => {};
      },
    );
    render(<DesktopApp bridge={bridge} />);
    await act(async () => push({ screen: "connectors" }));
    const toggle = await screen.findByRole("switch", { name: "Toggle Cursor" });
    fireEvent.click(toggle);
    expect(settings).not.toHaveBeenCalledWith({ action: "return" });
    expect(disconnect).toHaveBeenCalledOnce();
    await waitFor(() => expect(rescan).toHaveBeenCalled());
    expect(toggle).toBeDisabled();
    expect(screen.getByText("Removing this workspace…")).toBeVisible();
    await act(async () => finish());
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeEnabled();

    const sections = screen.getByRole("navigation", {
      name: "Desktop sections",
    });
    expect(
      within(sections).getByRole("button", { name: "AI apps" }),
    ).toHaveAttribute("aria-pressed", "true");
    for (let n = 0; n < 2; n++) {
      fireEvent.click(screen.getByTitle("Desktop helper"));
      const dialog = screen.getByRole("dialog", { name: "Desktop helper" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Advanced" }));
      expect(screen.getByRole("heading", { name: "Advanced" })).toBeVisible();
      expect(
        within(sections).getByRole("button", { name: "Advanced" }),
      ).toHaveAttribute("aria-pressed", "true");
      expect(
        within(sections).getByRole("button", { name: "AI apps" }),
      ).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(
        within(sections).getByRole("button", { name: "AI apps" }),
      );
      expect(
        within(sections).getByRole("button", { name: "AI apps" }),
      ).toHaveAttribute("aria-pressed", "true");
    }
  });

  it("keeps live switches during an explicit scan, including failure", async () => {
    let push!: (payload: unknown) => void;
    let reject!: () => void;
    const pending = new Promise<void>((_, fail) => {
      reject = () => fail(new Error("offline"));
    });
    const bridge = createChromeBridge(
      async (channel, payload) => {
        if (channel === "auth:status")
          return { signedIn: true, instanceOrigin: "https://team.example" };
        if (channel === "connectors:detect") {
          if ((payload as { refresh?: boolean }).refresh) await pending;
          return [
            {
              id: "cursor",
              displayName: "Cursor",
              detected: true,
              status: "installed",
            },
          ];
        }
        return null;
      },
      (channel, handler) => {
        if (channel === "app:state-changed") push = handler;
        return () => {};
      },
    );
    render(<DesktopApp bridge={bridge} />);
    await act(async () => push({ screen: "connectors" }));
    fireEvent.click(await screen.findByText("Re-check"));
    expect(screen.getByRole("switch")).toBeEnabled();
    expect(screen.getByText("Re-check")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () => reject());
    expect(
      await screen.findByRole("switch", { name: "Toggle Cursor" }),
    ).toBeEnabled();
  });

  it.each([
    ["MacIntel", "⌘1-9"],
    ["Win32", "Ctrl+1-9"],
    ["Linux x86_64", "Ctrl+1-9"],
  ])("lists the Switch Tab shortcut on %s", async (platform, shortcut) => {
    const os = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    try {
      let push!: (payload: unknown) => void;
      const bridge = createChromeBridge(
        async (channel) =>
          channel === "auth:status"
            ? { signedIn: true, instanceOrigin: "https://team.example" }
            : null,
        (channel, handler) => {
          if (channel === "app:state-changed") push = handler;
          return () => {};
        },
      );
      render(<DesktopApp bridge={bridge} />);
      await screen.findByText("Open Artifacts Workspace");
      await act(async () => push({ command: "commands" }));
      const dialog = screen.getByRole("dialog", { name: "Keyboard Shortcuts" });
      const row = within(dialog).getByText("Switch Tab");
      expect(within(row).getByText(shortcut)).toBeVisible();
    } finally {
      os.mockRestore();
    }
  });

  it("uses the Settings picker immediately for the native folder command, respecting active dialogs", async () => {
    let push!: (payload: unknown) => void;
    const pick = vi.fn(async () => ({ canceled: true }));
    const bridge = createChromeBridge(
      async (channel) => {
        if (channel === "auth:status")
          return { signedIn: true, instanceOrigin: "https://team.example" };
        if (channel === "app:status") return { localSyncEnabled: true };
        if (channel === "folders:pick-and-add") return pick();
        return null;
      },
      (channel, handler) => {
        if (channel === "app:state-changed") push = handler;
        return () => {};
      },
    );
    render(<DesktopApp bridge={bridge} />);
    await screen.findByText("Open Artifacts Workspace");
    const command = { command: "pick-folder" };
    await act(async () => {
      push(command);
      expect(pick).toHaveBeenCalledOnce();
      push({ importState: { stage: "picker", rows: [], folders: [] } });
      push(command);
      push({ importState: null });
    });
    expect(pick).toHaveBeenCalledOnce();
    await act(async () => push({ screen: "folder" }));
    fireEvent.click(await screen.findByText("Choose folder"));
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
    await act(async () => push(command));
    expect(pick).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["paused", "Resume sync", "folders:resume"],
    ["error", "Locate folder", "folders:locate"],
    ["synced", "Pause sync", "folders:pause"],
  ])(
    "expands %s folder details in place and runs its native action",
    async (status, label, channelName) => {
      let push!: (payload: unknown) => void;
      const invoke = vi.fn();
      const bridge = createChromeBridge(
        async (channel, payload) => {
          if (channel === "auth:status")
            return { signedIn: true, instanceOrigin: "https://team.example" };
          if (channel === "app:status") return { localSyncEnabled: true };
          if (channel === "folders:list")
            return [
              {
                id: "folder1",
                name: "Team",
                localPath: "/Documents/Team",
                status,
                errorMessage:
                  status === "error"
                    ? "Folder unavailable on this computer"
                    : undefined,
              },
            ];
          invoke(channel, payload);
          return null;
        },
        (channel, handler) => {
          if (channel === "app:state-changed") push = handler;
          return () => {};
        },
      );
      render(<DesktopApp bridge={bridge} />);
      await act(async () => push({ screen: "folder" }));
      const details = await screen.findByText("Details");
      fireEvent.click(details);
      expect(details).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.getByText(
          status === "synced"
            ? "All changes saved."
            : "You can still read saved copies.",
        ),
      ).toBeVisible();
      await act(async () => fireEvent.click(screen.getByText(label)));
      expect(invoke).toHaveBeenCalledWith(channelName, { folderId: "folder1" });
      fireEvent.click(details);
      expect(screen.queryByText(label)).toBeNull();
    },
  );

  it("rechecks an unreachable workspace without restarting the helper", async () => {
    const settings = vi.fn();
    const bridge = createChromeBridge(
      async (channel, payload) => {
        if (channel === "auth:status")
          return {
            signedIn: true,
            instanceOrigin: "https://team.example",
            issue: "unreachable",
          };
        if (channel === "app:status")
          return { offline: false, busStatus: { state: "error" } };
        if (channel === "app:settings") settings(payload);
        return null;
      },
      () => () => {},
    );
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(await screen.findByTitle("Desktop helper"));
    fireEvent.click(screen.getByRole("button", { name: "Recheck" }));
    await waitFor(() =>
      expect(settings).toHaveBeenCalledWith({ action: "recheck" }),
    );
    expect(settings).not.toHaveBeenCalledWith({ action: "restart" });
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])(
    "uses only the platform shortcut on %s",
    async (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const mac = platform === "MacIntel";
      const modifier = mac ? { metaKey: true } : { ctrlKey: true };

      render(
        <DesktopShell
          os={mac ? "mac" : "win"}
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
      for (const extra of [
        mac
          ? { metaKey: false, ctrlKey: true }
          : { ctrlKey: false, metaKey: true },
        { metaKey: true, ctrlKey: true },
        { altKey: true },
        { shiftKey: true },
        { isComposing: true },
      ]) {
        expect(
          fireEvent.keyDown(window, { key: "k", ...modifier, ...extra }),
        ).toBe(true);
        expect(screen.queryByRole("dialog", { name: "Quick Open" })).toBeNull();
      }
      expect(fireEvent.keyDown(window, { key: "K", ...modifier })).toBe(false);
      expect(
        screen.getByRole("dialog", { name: "Quick Open" }),
      ).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.queryByRole("dialog", { name: "Quick Open" }),
      ).not.toBeInTheDocument();
    },
  );

  it.each(["signin", "onboarding"])(
    "keeps setup through a pre-reply state push and ignores Quick Open on %s",
    async (shortcutScreen) => {
      let finishSignIn!: () => void;
      const reply = new Promise<void>((resolve) => {
        finishSignIn = resolve;
      });
      let pushState!: (payload: unknown) => void;
      let signedIn = false;
      let localSyncEnabled = false;
      let finishScan!: () => void;
      const scan = new Promise<void>((resolve) => {
        finishScan = resolve;
      });
      const bridge = createChromeBridge(
        async (channel) => {
          switch (channel) {
            case "auth:status":
              return { signedIn, instanceOrigin: "https://team.example.com" };
            case "auth:start-sign-in":
              signedIn = true;
              pushState({});
              await reply;
              return { ok: true };
            case "app:status":
              return { localSyncEnabled };
            case "connectors:detect":
              await scan;
              return [{ id: "cursor", displayName: "Cursor", detected: true }];
            default:
              return null;
          }
        },
        (channel, listener) => {
          if (channel === "app:state-changed") pushState = listener;
          return () => {};
        },
      );
      render(<DesktopApp bridge={bridge} />);
      await screen.findByDisplayValue("team.example.com");
      if (shortcutScreen === "signin") {
        fireEvent.keyDown(window, { key: "k", metaKey: true });
      }
      // Flush the push to completion while main still holds the IPC reply.
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Continue in browser" }),
        );
      });
      expect(screen.getByText("Finish signing in")).toBeVisible();
      await act(async () => finishSignIn());
      // The flag resolves after app:status but before the first connector scan.
      localSyncEnabled = true;
      await act(async () => pushState({}));
      await act(async () => finishScan());
      expect(
        screen.getByRole("heading", {
          name: "Connect your AI apps",
        }),
      ).toBeInTheDocument();
      if (shortcutScreen === "onboarding") {
        fireEvent.keyDown(window, { key: "k", metaKey: true });
      }
      fireEvent.click(screen.getByRole("button", { name: /Open Workspace/ }));
      expect(screen.queryByRole("dialog", { name: "Quick Open" })).toBeNull();
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(screen.getByRole("dialog", { name: "Quick Open" })).toBeVisible();
    },
  );

  it("distinguishes an unreachable workspace, Cancel, timeout and browser denial and ignores stale attempts", async () => {
    let rejectPending!: (err: Error) => void;
    const cancelSignIn = vi.fn().mockResolvedValue({ ok: true });
    const startSignIn = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network request timed out"))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPending = reject;
          }),
      )
      .mockResolvedValueOnce({ ok: false, reason: "timeout" })
      .mockResolvedValueOnce({ ok: false, reason: "denied" })
      .mockResolvedValueOnce({ ok: false, reason: "expired" });

    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        cancelSignIn,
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
    fireEvent.click(screen.getByText("Sign in"));
    const input = screen.getByLabelText(/Workspace name or website/i);
    fireEvent.change(input, {
      target: { value: "https://artifacts.internal.local" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://artifacts.internal.local",
    );

    await waitFor(() => {
      expect(
        screen.getByText(/We couldn’t reach this workspace/),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();

    // Typing a hosted slug clears the error banner immediately and resolves to https://acme.open-artifacts.app.
    fireEvent.change(screen.getByLabelText(/Workspace name or website/i), {
      target: { value: "acme" },
    });
    expect(
      screen.queryByText(/We couldn’t reach this workspace/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("You’ll sign in at acme.open-artifacts.app."),
    ).toBeInTheDocument();

    // Click Continue -> enters waiting -> click Cancel -> enters cancelled and ignores stale rejection.
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(screen.getByText(/Finish signing in/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancelSignIn).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Sign-in cancelled")).toBeVisible();

    // Rejecting the cancelled first IPC promise must NOT overwrite the cancelled state with an error banner.
    rejectPending(new Error("ECONNREFUSED"));
    await Promise.resolve();
    expect(screen.getByText("Sign-in cancelled")).toBeVisible();
    expect(
      screen.queryByText(/We couldn’t reach this workspace/),
    ).not.toBeInTheDocument();

    // Retry returns to the saved name before the next browser attempt.
    fireEvent.click(screen.getByText("Try again"));
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://acme.open-artifacts.app",
    );
    expect(await screen.findByText("Sign-in timed out")).toBeVisible();
    expect(screen.getByText(/Start a new sign-in/)).toBeVisible();
    fireEvent.click(screen.getByText("Try again"));
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://acme.open-artifacts.app",
    );
    expect(await screen.findByText("Connection declined")).toBeVisible();
    expect(
      screen.getByText(/declined the connection in your browser/),
    ).toBeVisible();
    fireEvent.click(screen.getByText("Try again"));
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://acme.open-artifacts.app",
    );
    expect(await screen.findByText("This link has expired")).toBeVisible();
    fireEvent.click(screen.getByText("Sign in again"));
    expect(screen.getByRole("textbox")).toHaveValue("acme");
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
    expect(screen.getByText("Board Packet")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Board Packet"));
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
    fireEvent.click(screen.getByText("Sign in"));
    fireEvent.change(screen.getByLabelText(/Workspace name or website/i), {
      target: { value: "acme" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(bridge.auth.startSignIn).toHaveBeenCalledWith(
      "https://acme.open-artifacts.app",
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

  it("shows what a Connect click did (restart needed, failed), restarts the app on click, and falls back to asking the person", async () => {
    let signedIn = false;
    // What detection can see: only whether each config has the entry.
    const configured = new Set<string>();
    const detect = vi.fn().mockImplementation(async () => [
      {
        id: "claude-desktop",
        displayName: "Claude Desktop",
        configPath:
          "/Users/leo/Library/Application Support/Claude/claude_desktop_config.json",
        detected: true,
        status: configured.has("claude-desktop")
          ? "restart_needed"
          : "installed",
      },
      {
        id: "cursor",
        displayName: "Cursor",
        configPath: "/Users/leo/.cursor/mcp.json",
        detected: true,
        status: configured.has("cursor") ? "connected" : "installed",
      },
    ]);
    const connect = vi.fn().mockImplementation(async (id: string) => {
      if (id === "claude-desktop") {
        configured.add(id);
        return { ok: true, id, status: "restart_needed", changed: true };
      }
      return {
        ok: false,
        id,
        status: "failed",
        configPath: "/Users/leo/.cursor/mcp.json",
        error: "EACCES: permission denied, open '/Users/leo/.cursor/mcp.json'",
        manualSnippet: '{"mcpServers":{"open-artifacts":{}}}',
      };
    });
    const restartApp = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        id: "claude-desktop",
        reason: "quit_timeout",
      })
      .mockResolvedValueOnce({ ok: true, id: "claude-desktop" });
    const copyConnector = vi.fn().mockResolvedValue(undefined);

    const bridge: ChromeDesktopApi = {
      tabs: {
        list: vi.fn().mockResolvedValue(null),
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
        detect,
        connect,
        copy: copyConnector,
        updateAll: vi.fn(),
        restartApp,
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

    const { container, unmount } = render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(bridge.auth.status).toHaveBeenCalled());
    fireEvent.click(screen.getByText("Sign in"));
    fireEvent.change(screen.getByLabelText(/Workspace name or website/i), {
      target: { value: "acme" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    await waitFor(() =>
      expect(screen.getByText("2 AI apps detected")).toBeInTheDocument(),
    );
    // Onboarding fills the window: no card with its own title bar.
    expect(container.querySelector("main")).toHaveClass("oa-solo-main");
    expect(container.querySelectorAll(".oa-titlebar")).toHaveLength(1);

    // Claude Desktop connects but needs a restart to load the tools.
    fireEvent.click(
      screen.getAllByRole("switch", { checked: false })[0] as HTMLElement,
    );
    await waitFor(() =>
      expect(screen.getByText("Reopen Claude")).toBeInTheDocument(),
    );
    expect(connect).toHaveBeenCalledWith("claude-desktop");
    expect(screen.getByText(/Claude Desktop is open/)).toBeVisible();
    expect(screen.getByText("2 AI apps detected")).toBeVisible();

    fireEvent.click(screen.getByRole("switch", { name: "Toggle Cursor" }));
    await screen.findByRole("alert");
    expect(container.querySelector("[role=alert]")).toHaveTextContent(
      "Could not write ~/.cursor/mcp.json (read-only).",
    );
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(copyConnector).not.toHaveBeenCalled();

    // First Restart click: the app would not quit, so the row asks the person.
    fireEvent.click(screen.getByRole("button", { name: "Reopen Claude" }));
    await waitFor(() =>
      expect(container.querySelector(".oa-row-bar.ok")).toHaveTextContent(
        "Quit and reopen Claude Desktop to finish connecting.",
      ),
    );
    expect(restartApp).toHaveBeenCalledWith("claude-desktop");

    // A manual restart still needs a verified receipt.
    fireEvent.click(screen.getByRole("button", { name: "Re-check" }));
    expect(screen.queryByText("Connected")).toBeNull();
    unmount();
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
    fireEvent.click(screen.getByText("Live Folder"));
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

  it("hydrates saved workspaceOrigin from auth.status() when signed out and passes it to Continue in browser", async () => {
    const startSignIn = vi.fn().mockResolvedValue({ ok: true });
    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: "https://artifacts.example.com",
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
      expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
        "artifacts.example.com",
      );
    });
    expect(
      screen.getByText("You’ll sign in at artifacts.example.com."),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignIn).toHaveBeenCalledWith("https://artifacts.example.com");
  });

  it("pre-fills hosted slug from saved *.open-artifacts.app origin when signed out", async () => {
    const startSignIn = vi.fn().mockResolvedValue({ ok: true });
    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: "https://acme.open-artifacts.app",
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
      expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
        "acme",
      );
    });
    expect(
      screen.getByText("You’ll sign in at acme.open-artifacts.app."),
    ).toBeInTheDocument();
  });

  it("reopens the active signup handoff without restarting startSignIn, and retries directly to the provisioned workspace after a post-signup error", async () => {
    let resolveSignup!: (value: unknown) => void;
    const reopenBrowser = vi.fn().mockResolvedValue({ ok: true });
    const startSignIn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSignup = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true });
    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        reopenBrowser,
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

    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://signup.open-artifacts.app",
    );
    expect(
      screen.getByText("Finish setup in your browser"),
    ).toBeInTheDocument();

    // Clicking Reopen browser invokes reopenBrowser without calling startSignIn again.
    fireEvent.click(screen.getByRole("button", { name: "Reopen browser" }));
    expect(reopenBrowser).toHaveBeenCalledTimes(1);
    expect(startSignIn).toHaveBeenCalledTimes(1);

    // Post-signup failure with a known workspace origin surfaces the error and retries sign-in directly to that workspace.
    resolveSignup({
      ok: false,
      reason: "error",
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    await waitFor(() => {
      expect(
        screen.getByText(
          /Your workspace was created, but we couldn’t finish signing in/,
        ),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Setup paused")).toBeNull();
    expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
      "acme",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(startSignIn).toHaveBeenCalledTimes(2);
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://acme.open-artifacts.app",
    );
  });

  it("never fires the reopen fallback after the waiting attempt settles or cancels, and falls back only while still waiting", async () => {
    let resolveFirstStart!: (value: unknown) => void;
    let resolveFirstReopen!: (value: unknown) => void;
    let resolveSecondStart!: (value: unknown) => void;
    let resolveSecondReopen!: (value: unknown) => void;
    let resolveThirdReopen!: (value: unknown) => void;

    const startSignIn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstStart = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondStart = resolve;
          }),
      )
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(() => {}));
    const reopenBrowser = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstReopen = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondReopen = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveThirdReopen = resolve;
          }),
      );
    const cancelSignIn = vi.fn().mockResolvedValue({ ok: true });

    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        reopenBrowser,
        cancelSignIn,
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

    // 1) Attempt settles (fails) before reopenBrowser resolves { ok: false }: must NOT restart startSignIn.
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Reopen browser" }));
    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(reopenBrowser).toHaveBeenCalledTimes(1);

    resolveFirstStart({ ok: false, reason: "error" });
    await waitFor(() => {
      expect(screen.getByText("Couldn’t finish setup")).toBeInTheDocument();
    });
    resolveFirstReopen({ ok: false });
    await Promise.resolve();
    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Couldn’t finish setup")).toBeInTheDocument();

    // 2) User cancels before reopenBrowser resolves { ok: false }: must NOT restart startSignIn.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(startSignIn).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Reopen browser" }));
    expect(reopenBrowser).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Setup paused")).toBeInTheDocument();

    resolveSecondReopen({ ok: false });
    resolveSecondStart({ ok: false, reason: "cancelled" });
    await Promise.resolve();
    expect(startSignIn).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Setup paused")).toBeInTheDocument();

    // 3) Attempt is STILL waiting when reopenBrowser resolves { ok: false }: DOES fall back to startSignIn.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(startSignIn).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Reopen browser" }));
    expect(reopenBrowser).toHaveBeenCalledTimes(3);

    resolveThirdReopen({ ok: false });
    await waitFor(() => {
      expect(startSignIn).toHaveBeenCalledTimes(4);
    });
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://signup.open-artifacts.app",
    );
  });

  it("keeps the post-signup workspace slug when background refreshState runs with an older saved workspace", async () => {
    let resolveSignup!: (value: unknown) => void;
    const stateListeners: Array<(payload: unknown) => void> = [];
    const startSignIn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSignup = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true });
    const status = vi.fn().mockResolvedValue({
      signedIn: false,
      instanceOrigin: "https://oldcorp.open-artifacts.app",
    });

    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        reopenBrowser: vi.fn().mockResolvedValue({ ok: true }),
        signOut: vi.fn(),
        status,
      },
      connectors: { detect: vi.fn(), connect: vi.fn(), updateAll: vi.fn() },
      folders: { pickAndAdd: vi.fn(), list: vi.fn(), remove: vi.fn() },
      app: {
        status: vi.fn(),
        checkUpdates: vi.fn(),
        restartToUpdate: vi.fn(),
      },
      events: {
        onQuitGuard: () => () => {},
        onStateChanged: (listener) => {
          stateListeners.push(listener);
          return () => {};
        },
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => {
      expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
        "oldcorp",
      );
    });

    // Switch back to welcome, start workspace creation, and simulate post-signup error for "acme".
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://signup.open-artifacts.app",
    );

    resolveSignup({
      ok: false,
      reason: "error",
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    await waitFor(() => {
      expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
        "acme",
      );
    });

    // A background state-changed refresh returning the older saved origin must NOT overwrite "acme".
    const callsBefore = status.mock.calls.length;
    for (const listener of stateListeners) listener({});
    await waitFor(() => {
      expect(status.mock.calls.length).toBeGreaterThan(callsBefore);
    });
    expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
      "acme",
    );

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(startSignIn).toHaveBeenLastCalledWith(
      "https://acme.open-artifacts.app",
    );
  });

  it("hydrates liveAgents, updates on state-changed push, opens /agents tab, and reuses existing /agents tab (#5236)", async () => {
    const stateListeners: Array<(payload: unknown) => void> = [];
    const open = vi.fn().mockResolvedValue({ ok: true });
    const activate = vi.fn().mockResolvedValue({ ok: true });
    const initialSnapshot = {
      homeTab: {
        id: "tab_home",
        url: "https://hq.open-artifacts.app/",
        title: "Home",
        zone: "server",
        pinned: true,
        dirty: false,
      },
      visibleTabs: [
        {
          id: "t1",
          url: "https://hq.open-artifacts.app/a/spec",
          title: "Spec",
          zone: "server",
          pinned: false,
          dirty: false,
        },
      ],
      overflowTabs: [],
      activeTabId: "t1",
      dirtyTabIds: [],
    };
    const listTabs = vi.fn().mockResolvedValue(initialSnapshot);

    const bridge: ChromeDesktopApi = {
      tabs: {
        list: listTabs,
        open,
        close: vi.fn().mockResolvedValue({ ok: true }),
        activate,
      },
      auth: {
        startSignIn: vi.fn().mockResolvedValue({ ok: true }),
        signOut: vi.fn().mockResolvedValue({ ok: true }),
        status: vi.fn().mockResolvedValue({
          signedIn: true,
          instanceOrigin: "https://hq.open-artifacts.app",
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
        status: vi.fn().mockResolvedValue({
          offline: false,
          busStatus: { state: "running", hubConnected: true },
          liveAgentCount: 2,
          liveAgents: [
            {
              id: "a1",
              name: "Manager",
              product: "Claude Code",
              namespace: "open-artifacts",
              state: "idle",
            },
            {
              id: "a2",
              name: "Design",
              product: "Antigravity",
              namespace: "open-artifacts",
              state: "idle",
            },
          ],
        }),
        checkUpdates: vi.fn().mockResolvedValue({ status: "idle" }),
        restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      },
      events: {
        onQuitGuard: () => () => {},
        onStateChanged: (listener) => {
          stateListeners.push(listener);
          return () => {};
        },
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => {
      expect(screen.getByTitle("Desktop helper")).toHaveTextContent(
        "2 agents live · Synced",
      );
    });

    fireEvent.click(screen.getByTitle("Desktop helper"));
    let dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog).toHaveTextContent("Design");
    expect(dialog).toHaveTextContent("Manager");

    // Live push flips Manager to working without count changing.
    act(() => {
      for (const listener of stateListeners) {
        listener({
          liveAgentCount: 2,
          liveAgents: [
            {
              id: "a1",
              name: "Manager",
              product: "Claude Code",
              namespace: "open-artifacts",
              state: "working",
            },
            {
              id: "a2",
              name: "Design",
              product: "Antigravity",
              namespace: "open-artifacts",
              state: "idle",
            },
          ],
        });
      }
    });
    dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    const firstRow = dialog.querySelector(".oa-hp-agent-row");
    expect(firstRow?.querySelector(".oa-hp-ar-name")).toHaveTextContent(
      "Manager",
    );
    expect(firstRow?.querySelector(".oa-hp-ar-state")).toHaveTextContent(
      "working",
    );

    // Clicking "View all agents" opens /agents when no /agents tab exists.
    fireEvent.click(screen.getByRole("button", { name: /View all agents/ }));
    expect(open).toHaveBeenCalledWith("https://hq.open-artifacts.app/agents");
    expect(screen.queryByRole("dialog", { name: "Desktop helper" })).toBeNull();

    // When /agents tab is already open, clicking reuses it instead of opening a duplicate.
    listTabs.mockResolvedValue({
      ...initialSnapshot,
      visibleTabs: [
        ...initialSnapshot.visibleTabs,
        {
          id: "tab_agents",
          url: "https://hq.open-artifacts.app/agents",
          title: "Agents",
          zone: "server",
          pinned: false,
          dirty: false,
        },
      ],
      activeTabId: "t1",
    });
    act(() => {
      for (const listener of stateListeners) {
        listener({
          tabs: {
            ...initialSnapshot,
            visibleTabs: [
              ...initialSnapshot.visibleTabs,
              {
                id: "tab_agents",
                url: "https://hq.open-artifacts.app/agents",
                title: "Agents",
                zone: "server",
                pinned: false,
                dirty: false,
              },
            ],
            activeTabId: "t1",
          },
        });
      }
    });
    fireEvent.click(screen.getByTitle("Desktop helper"));
    fireEvent.click(screen.getByRole("button", { name: /View all agents/ }));
    expect(activate).toHaveBeenCalledWith("tab_agents");
    expect(open).toHaveBeenCalledTimes(1);

    // Partial/legacy payload changing liveAgentCount without liveAgents clears stale rows.
    act(() => {
      for (const listener of stateListeners) {
        listener({ liveAgentCount: 1 });
      }
    });
    expect(screen.getByTitle("Desktop helper")).toHaveTextContent(
      "1 agent live · Synced",
    );
    fireEvent.click(screen.getByTitle("Desktop helper"));
    dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog).toHaveTextContent("1 live");
    expect(dialog).not.toHaveTextContent("Manager");
    expect(dialog).not.toHaveTextContent("Design");
    expect(dialog).toHaveTextContent(
      "1 live agent connected. Open Agents to view details.",
    );
  });

  it("uses staging signupOrigin from auth.status() and ignores arbitrary untrusted signupOrigin values", async () => {
    const startSignIn = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: "cancelled" });
    const bridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: null,
          signupOrigin: "https://signup.open-artifacts-staging.app",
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

    const first = render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(bridge.auth.status).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(startSignIn).toHaveBeenCalledWith(
      "https://signup.open-artifacts-staging.app",
    );
    first.unmount();

    const startSignInUntrusted = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: "cancelled" });
    const untrustedBridge: ChromeDesktopApi = {
      ...bridge,
      auth: {
        startSignIn: startSignInUntrusted,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: null,
          signupOrigin: "https://evil.example",
        }),
      },
    };

    render(<DesktopApp bridge={untrustedBridge} />);
    await waitFor(() => expect(untrustedBridge.auth.status).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(startSignInUntrusted).toHaveBeenCalledWith(
      "https://signup.open-artifacts.app",
    );
  });

  it("resolves bare workspace slugs to .open-artifacts-staging.app when auth.status() advertises staging and stays on prod otherwise (#6102)", async () => {
    const startSignInStaging = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: "cancelled" });
    const stagingBridge: ChromeDesktopApi = {
      tabs: { list: vi.fn(), open: vi.fn(), close: vi.fn(), activate: vi.fn() },
      auth: {
        startSignIn: startSignInStaging,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: null,
          signupOrigin: "https://signup.open-artifacts-staging.app",
          hostedBaseDomain: "open-artifacts-staging.app",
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

    const stagingRender = render(<DesktopApp bridge={stagingBridge} />);
    await waitFor(() => expect(stagingBridge.auth.status).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.change(screen.getByLabelText("Workspace name or website"), {
      target: { value: "m2-walk" },
    });
    expect(
      screen.getByText("You’ll sign in at m2-walk.open-artifacts-staging.app."),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignInStaging).toHaveBeenCalledWith(
      "https://m2-walk.open-artifacts-staging.app",
    );
    stagingRender.unmount();

    const savedStagingRender = render(
      <DesktopApp
        bridge={{
          ...stagingBridge,
          auth: {
            ...stagingBridge.auth,
            status: vi.fn().mockResolvedValue({
              signedIn: false,
              instanceOrigin: "https://m2-walk.open-artifacts-staging.app",
              signupOrigin: "https://signup.open-artifacts-staging.app",
              hostedBaseDomain: "open-artifacts-staging.app",
            }),
          },
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Workspace name or website")).toHaveValue(
        "m2-walk",
      ),
    );
    expect(
      screen.getByText("You’ll sign in at m2-walk.open-artifacts-staging.app."),
    ).toBeInTheDocument();
    savedStagingRender.unmount();

    const startSignInUntrusted = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: "cancelled" });
    const untrustedBridge: ChromeDesktopApi = {
      ...stagingBridge,
      auth: {
        startSignIn: startSignInUntrusted,
        signOut: vi.fn(),
        status: vi.fn().mockResolvedValue({
          signedIn: false,
          instanceOrigin: null,
          signupOrigin: "https://signup.open-artifacts-staging.app",
          hostedBaseDomain: "evil.example",
        }),
      },
    };
    const untrustedRender = render(<DesktopApp bridge={untrustedBridge} />);
    await waitFor(() => expect(untrustedBridge.auth.status).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.change(screen.getByLabelText("Workspace name or website"), {
      target: { value: "m2-walk" },
    });
    expect(
      screen.getByText("You’ll sign in at m2-walk.open-artifacts.app."),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(startSignInUntrusted).toHaveBeenCalledWith(
      "https://m2-walk.open-artifacts.app",
    );
    untrustedRender.unmount();
  });
});
