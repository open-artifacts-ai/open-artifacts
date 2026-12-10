import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OnboardingConnectView } from "../../src/renderer/components/OnboardingConnectView.tsx";
import { SignInView } from "../../src/renderer/components/SignInView.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

describe("SignInView (Companion DoR v2 #1)", () => {
  it("renders Cloud Sign-In, transitions to Browser Handoff per OS, and validates Self-Hosted URL errors", () => {
    const onStartCloudSignIn = vi.fn();
    const onCancelSignIn = vi.fn();
    const onSubmitCustomOrigin = vi.fn();

    const { rerender } = render(
      <SignInView
        os="mac"
        theme="light"
        mode="default"
        defaultHost="open-artifacts.app"
        onStartCloudSignIn={onStartCloudSignIn}
        onReopenBrowser={onStartCloudSignIn}
        onCancelSignIn={onCancelSignIn}
        onSubmitCustomOrigin={onSubmitCustomOrigin}
      />,
    );

    expect(screen.getByText("Sign in to Open Artifacts")).toBeInTheDocument();
    expect(screen.getByText("open-artifacts.app")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Continue in browser" }),
    );
    expect(onStartCloudSignIn).toHaveBeenCalledTimes(1);

    // Waiting sub-state renders OS browser name (Safari on mac, Microsoft Edge on win).
    rerender(
      <SignInView
        os="mac"
        theme="light"
        mode="waiting"
        defaultHost="open-artifacts.app"
        onStartCloudSignIn={onStartCloudSignIn}
        onReopenBrowser={onStartCloudSignIn}
        onCancelSignIn={onCancelSignIn}
        onSubmitCustomOrigin={onSubmitCustomOrigin}
      />,
    );
    expect(
      screen.getByText("Waiting for sign-in in Safari..."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelSignIn).toHaveBeenCalledTimes(1);

    rerender(
      <SignInView
        os="win"
        theme="dark"
        mode="waiting"
        defaultHost="open-artifacts.app"
        onStartCloudSignIn={onStartCloudSignIn}
        onReopenBrowser={onStartCloudSignIn}
        onCancelSignIn={onCancelSignIn}
        onSubmitCustomOrigin={onSubmitCustomOrigin}
      />,
    );
    expect(
      screen.getByText("Waiting for sign-in in Microsoft Edge..."),
    ).toBeInTheDocument();

    // Self-hosted URL sub-state rejects invalid non-https URL and displays provided server error.
    rerender(
      <SignInView
        os="mac"
        theme="light"
        mode="custom"
        defaultHost="open-artifacts.app"
        initialCustomUrl="http://insecure.example.com"
        serverError="Could not reach an Open Artifacts server at that URL. Check the address or VPN connection and try again."
        onStartCloudSignIn={onStartCloudSignIn}
        onReopenBrowser={onStartCloudSignIn}
        onCancelSignIn={onCancelSignIn}
        onSubmitCustomOrigin={onSubmitCustomOrigin}
      />,
    );
    expect(
      screen.getByText("Connect to a self-hosted server"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Server URL")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(
      screen.getByText(/Could not reach an Open Artifacts server at that URL/),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://artifacts.leourbina.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onSubmitCustomOrigin).toHaveBeenCalledWith(
      "https://artifacts.leourbina.com",
    );

    // Windows caption controls wire handlers when provided and disable cleanly when omitted.
    const onMin = vi.fn();
    const onMax = vi.fn();
    const onClose = vi.fn();
    rerender(
      <SignInView
        os="win"
        theme="light"
        mode="default"
        defaultHost="open-artifacts.app"
        onStartCloudSignIn={onStartCloudSignIn}
        onReopenBrowser={onStartCloudSignIn}
        onCancelSignIn={onCancelSignIn}
        onSubmitCustomOrigin={onSubmitCustomOrigin}
        onWindowMinimize={onMin}
        onWindowMaximize={onMax}
        onWindowClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Minimize window" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize window" }));
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(onMin).toHaveBeenCalledTimes(1);
    expect(onMax).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <SignInView
        os="win"
        theme="light"
        mode="default"
        defaultHost="open-artifacts.app"
        onStartCloudSignIn={onStartCloudSignIn}
        onReopenBrowser={onStartCloudSignIn}
        onCancelSignIn={onCancelSignIn}
        onSubmitCustomOrigin={onSubmitCustomOrigin}
      />,
    );
    expect(screen.getByRole("button", { name: "Close window" })).toBeDisabled();
  });
});

describe("OnboardingConnectView (Primary DoR v6 Screen 2 + Companion DoR v2 #2b)", () => {
  const sampleConnectors: ConnectorItemState[] = [
    {
      id: "claude-desktop",
      displayName: "Claude Desktop & Code",
      subtitle: "CLI + desktop connector",
      configPath:
        "~/Library/Application Support/Claude/claude_desktop_config.json",
      detected: true,
      status: "not_installed",
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      subtitle: "~/.gemini/config/plugins",
      configPath: "~/.gemini/antigravity/mcp_config.json",
      detected: true,
      status: "connected",
    },
    {
      id: "vscode",
      displayName: "VS Code",
      subtitle: "Extension + workspace MCP",
      configPath: "~/Library/Application Support/Code/User/mcp.json",
      detected: true,
      status: "not_installed",
    },
  ];

  it("renders 2-column 1-click connect, triggers connect & folder pick, and renders zero-apps fallback", () => {
    const onConnect = vi.fn();
    const onPickFolder = vi.fn();
    const onOpenWorkspace = vi.fn();
    const onCopyMcpUrl = vi.fn();
    const onRedetect = vi.fn();

    const { rerender } = render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="artifacts.leourbina.com"
        mcpUrl="https://artifacts.leourbina.com/mcp"
        selectedFolderPath="~/Documents/Q4 Board"
        connectors={sampleConnectors}
        onConnect={onConnect}
        onPickFolder={onPickFolder}
        onOpenWorkspace={onOpenWorkspace}
        onCopyMcpUrl={onCopyMcpUrl}
        onRedetect={onRedetect}
      />,
    );

    expect(
      screen.getByText("Connect your AI apps & local folders"),
    ).toBeInTheDocument();
    expect(screen.getByText("3 AI apps detected")).toBeInTheDocument();

    const connectButtons = screen.getAllByRole("button", { name: "Connect" });
    fireEvent.click(connectButtons[0] as HTMLElement);
    expect(onConnect).toHaveBeenCalledWith("claude-desktop");

    fireEvent.click(screen.getByRole("button", { name: "Choose..." }));
    expect(onPickFolder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Open Workspace/ }));
    expect(onOpenWorkspace).toHaveBeenCalledTimes(1);

    // Zero detected AI apps renders Companion DoR v2 #2b fallback.
    rerender(
      <OnboardingConnectView
        os="win"
        theme="dark"
        workspaceHost="artifacts.leourbina.com"
        mcpUrl="https://artifacts.leourbina.com/mcp"
        selectedFolderPath={null}
        connectors={sampleConnectors.map((c) => ({ ...c, detected: false }))}
        onConnect={onConnect}
        onPickFolder={onPickFolder}
        onOpenWorkspace={onOpenWorkspace}
        onCopyMcpUrl={onCopyMcpUrl}
        onRedetect={onRedetect}
      />,
    );

    expect(
      screen.getByText("No desktop AI apps found on this computer"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("https://artifacts.leourbina.com/mcp"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy MCP URL" }));
    expect(onCopyMcpUrl).toHaveBeenCalledWith(
      "https://artifacts.leourbina.com/mcp",
    );
    fireEvent.click(screen.getByRole("button", { name: "Re-detect apps" }));
    expect(onRedetect).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Skip to workspace" }));
    expect(onOpenWorkspace).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Close window" })).toBeDisabled();

    const onCloseWin = vi.fn();
    rerender(
      <OnboardingConnectView
        os="win"
        theme="dark"
        workspaceHost="artifacts.leourbina.com"
        mcpUrl="https://artifacts.leourbina.com/mcp"
        selectedFolderPath={null}
        connectors={sampleConnectors}
        onConnect={onConnect}
        onPickFolder={onPickFolder}
        onOpenWorkspace={onOpenWorkspace}
        onCopyMcpUrl={onCopyMcpUrl}
        onRedetect={onRedetect}
        onWindowClose={onCloseWin}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(onCloseWin).toHaveBeenCalledTimes(1);
  });
});
