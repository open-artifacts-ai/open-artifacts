import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  DESKTOP_STARTER_PROMPT,
  OnboardingConnectView,
} from "../../src/renderer/components/OnboardingConnectView.tsx";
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
});
