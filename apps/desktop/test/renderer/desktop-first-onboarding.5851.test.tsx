import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import {
  DESKTOP_STARTER_PROMPT,
  OnboardingConnectView,
} from "../../src/renderer/components/OnboardingConnectView.tsx";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

const sampleConnectors: ConnectorItemState[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    configPath: null,
    detected: true,
    status: "installed",
  },
  {
    id: "codex",
    displayName: "Codex",
    configPath: null,
    detected: true,
    status: "installed",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    configPath: null,
    detected: true,
    status: "installed",
  },
];

describe("OnboardingConnectView Desktop-first flow (#5851)", () => {
  it("fails closed to the existing Variation A v4 screen when desktopFirst is off", () => {
    render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    expect(
      document.querySelector("[data-desktop-first-onboarding]"),
    ).toBeNull();
    expect(screen.queryByText("1 Connect AI apps")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Open Workspace →" }),
    ).toBeVisible();
  });

  it("renders the 3-step Desktop first-run flow when desktopFirst is on", () => {
    const onConnect = vi.fn();
    const onOpenMemoryImport = vi.fn();
    const onCopyStarterPrompt = vi.fn();
    const onOpenWorkspace = vi.fn();

    const { container } = render(
      <OnboardingConnectView
        desktopFirst
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
        onConnect={onConnect}
        onOpenMemoryImport={onOpenMemoryImport}
        onCopyStarterPrompt={onCopyStarterPrompt}
        onOpenWorkspace={onOpenWorkspace}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    // Step 1: Connect your AI apps
    expect(screen.getByText("1 Connect AI apps")).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(screen.getByText("2 Import memories")).toBeVisible();
    expect(screen.getByText("3 First page")).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Connect your AI apps" }),
    ).toBeVisible();
    expect(screen.getByText("We found these on this computer.")).toBeVisible();
    expect(screen.getByText("Claude Code")).toBeVisible();
    expect(screen.getByText("Codex")).toBeVisible();
    expect(screen.getByText("Cursor")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Connect Claude Code" }),
    );
    expect(onConnect).toHaveBeenCalledWith("claude-code", undefined);

    // Advance to Step 2: Import memories
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText("2 Import memories")).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(
      screen.getByRole("heading", {
        name: "Bring what your agents should know",
      }),
    ).toBeVisible();
    expect(
      screen.getByText("Optional. Nothing is sent until you review it."),
    ).toBeVisible();
    expect(
      screen.getByText("Import memories from conversations"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Choose apps, preview what leaves this computer, then approve each one.",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    expect(onOpenMemoryImport).toHaveBeenCalledTimes(1);

    // Advance to Step 3: First page
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(screen.getByText("3 First page")).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(
      screen.getByRole("heading", { name: "Make your first page" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Your connected agent publishes a private starter page.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Starter page")).toBeVisible();
    expect(screen.getByText("Waiting for your agent…")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(onCopyStarterPrompt).toHaveBeenCalledWith(DESKTOP_STARTER_PROMPT);
    expect(screen.getByText("Prompt copied")).toBeVisible();

    // Back button returns to Step 2, and Open workspace completes.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(
      screen.getByRole("heading", {
        name: "Bring what your agents should know",
      }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
    expect(onOpenWorkspace).toHaveBeenCalledTimes(1);

    // Zero em dashes in user-facing copy.
    expect(container.textContent).not.toContain("—");
  });

  it("wires Step 2 Scan to native memory-bootstrap (#5884) when contextBootstrapEnabled is on and disables cleanly when off", () => {
    const onImportMemories = vi.fn();
    const { rerender } = render(
      <OnboardingConnectView
        desktopFirst
        initialStep="memories"
        contextBootstrapEnabled
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
        onConnect={vi.fn()}
        onImportMemories={onImportMemories}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    const scanEnabled = screen.getByRole("button", { name: "Scan" });
    expect(scanEnabled).not.toBeDisabled();
    fireEvent.click(scanEnabled);
    expect(onImportMemories).toHaveBeenCalledTimes(1);

    rerender(
      <OnboardingConnectView
        desktopFirst
        initialStep="memories"
        contextBootstrapEnabled={false}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
        onConnect={vi.fn()}
        onImportMemories={onImportMemories}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Scan" })).toBeDisabled();
    expect(
      screen.getByText("Memory import is not enabled on this workspace yet."),
    ).toBeVisible();
  });

  afterEach(() => {
    delete (window as unknown as { oaDesktop?: ChromeDesktopApi }).oaDesktop;
  });

  it("lands DesktopApp on the 3-step onboarding screen when main pushes screen: onboarding after handoff", async () => {
    let signedIn = false;
    let stateListener: ((payload: unknown) => void) | undefined;
    const bridge: ChromeDesktopApi = {
      app: {
        status: vi.fn(async () => ({
          localSyncEnabled: false,
          desktopFirstOnboarding: signedIn,
          contextBootstrapEnabled: signedIn,
          busStatus: { state: "running" },
          offline: false,
          liveAgentCount: 0,
          liveAgents: [],
        })),
        checkUpdates: vi.fn(async () => ({})),
        restartToUpdate: vi.fn(async () => ({})),
        setViewVisible: vi.fn(async () => ({})),
      },
      auth: {
        status: vi.fn(async () => ({
          signedIn,
          instanceOrigin: "https://hq.open-artifacts.app",
          userEmail: signedIn ? "ada@example.com" : undefined,
        })),
        startSignIn: vi.fn(async () => ({ ok: true })),
        signOut: vi.fn(async () => ({ ok: true })),
      },
      connectors: {
        detect: vi.fn(async () => ({
          connectors: sampleConnectors,
          mcpUrl: "https://hq.open-artifacts.app/mcp",
        })),
        connect: vi.fn(async () => ({ ok: true })),
        updateAll: vi.fn(async () => ({ ok: true })),
      },
      tabs: {
        list: vi.fn(async () => ({
          homeTab: {
            id: "home",
            url: "https://hq.open-artifacts.app/",
            title: "Home",
            zone: "server",
            pinned: true,
            dirty: false,
          },
          visibleTabs: [],
          overflowTabs: [],
          activeTabId: "home",
          dirtyTabIds: [],
        })),
        open: vi.fn(async () => ({ ok: true })),
        close: vi.fn(async () => ({ ok: true })),
        activate: vi.fn(async () => ({ ok: true })),
      },
      folders: {
        list: vi.fn(async () => []),
        pickAndAdd: vi.fn(async () => null),
        remove: vi.fn(async () => ({})),
      },
      events: {
        onQuitGuard: () => () => {},
        onStateChanged: (listener) => {
          stateListener = listener;
          return () => {
            stateListener = undefined;
          };
        },
      },
    };
    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(stateListener).toBeDefined());

    signedIn = true;
    stateListener?.({
      screen: "onboarding",
      desktopFirstOnboarding: true,
      contextBootstrapEnabled: true,
    });

    await waitFor(() =>
      expect(
        document.querySelector("[data-desktop-first-onboarding]"),
      ).not.toBeNull(),
    );
    expect(
      screen.getByRole("heading", { name: "Connect your AI apps" }),
    ).toBeVisible();
  });

  it("keeps P37 cold-launch pending workspace link on workspace instead of overwriting with onboarding after interactive sign-in", async () => {
    let signedIn = false;
    let stateListener: ((payload: unknown) => void) | undefined;
    const bridge: ChromeDesktopApi = {
      app: {
        status: vi.fn(async () => ({
          localSyncEnabled: false,
          desktopFirstOnboarding: false,
          contextBootstrapEnabled: false,
          busStatus: { state: "running" },
          offline: false,
          liveAgentCount: 0,
          liveAgents: [],
        })),
        checkUpdates: vi.fn(async () => ({})),
        restartToUpdate: vi.fn(async () => ({})),
        setViewVisible: vi.fn(async () => ({})),
      },
      auth: {
        status: vi.fn(async () => ({
          signedIn,
          instanceOrigin: "https://workspace.test",
          userEmail: signedIn ? "ada@example.com" : undefined,
        })),
        startSignIn: vi.fn(async () => {
          signedIn = true;
          // Simulate completeSignIn() opening a cold-launch pending workspace deep link
          // before startSignIn resolves (P37).
          stateListener?.({ screen: "workspace" });
          return { ok: true, instanceOrigin: "https://workspace.test" };
        }),
        signOut: vi.fn(async () => ({ ok: true })),
      },
      connectors: {
        detect: vi.fn(async () => ({
          connectors: sampleConnectors,
          mcpUrl: "https://workspace.test/mcp",
        })),
        connect: vi.fn(async () => ({ ok: true })),
        updateAll: vi.fn(async () => ({ ok: true })),
      },
      tabs: {
        list: vi.fn(async () => ({
          homeTab: {
            id: "home",
            url: "https://workspace.test/",
            title: "Home",
            zone: "server",
            pinned: true,
            dirty: false,
          },
          visibleTabs: [
            {
              id: "t1",
              url: "https://workspace.test/inbox?filter=mine#first",
              title: "Inbox",
              zone: "server",
              pinned: false,
              dirty: false,
            },
          ],
          overflowTabs: [],
          activeTabId: "t1",
          dirtyTabIds: [],
        })),
        open: vi.fn(async () => ({ ok: true })),
        close: vi.fn(async () => ({ ok: true })),
        activate: vi.fn(async () => ({ ok: true })),
      },
      folders: {
        list: vi.fn(async () => []),
        pickAndAdd: vi.fn(async () => null),
        remove: vi.fn(async () => ({})),
      },
      events: {
        onQuitGuard: () => () => {},
        onStateChanged: (listener) => {
          stateListener = listener;
          return () => {
            stateListener = undefined;
          };
        },
      },
    };

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(stateListener).toBeDefined());

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Continue in browser" }),
      ).toBeEnabled(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );

    await waitFor(() =>
      expect(document.querySelector(".oa-tab-home")).not.toBeNull(),
    );
    expect(document.querySelector(".oa-onboard-box")).toBeNull();
    expect(
      document.querySelector("[data-desktop-first-onboarding]"),
    ).toBeNull();
  });
});
