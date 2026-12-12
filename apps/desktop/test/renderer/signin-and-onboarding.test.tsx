import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OnboardingConnectView } from "../../src/renderer/components/OnboardingConnectView.tsx";
import { SignInView } from "../../src/renderer/components/SignInView.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

describe("SignInView (Companion DoR v4 #1 — Multi-Tenant Workspace Address)", () => {
  it("resolves hosted slugs and custom domains live, submits on click and Enter, and renders Sign up footer", () => {
    const onStartSignIn = vi.fn();
    const onReopenBrowser = vi.fn();
    const onCancelSignIn = vi.fn();

    render(
      <SignInView
        os="mac"
        theme="light"
        mode="input"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );

    expect(screen.getByText("Sign in to Open Artifacts")).toBeInTheDocument();
    expect(screen.getByText(/continue in Safari/)).toBeInTheDocument();
    const input = screen.getByLabelText(/Workspace address/i);
    const submitBtn = screen.getByRole("button", {
      name: "Continue in browser",
    });

    // Empty state disables submit and shows neutral helper text.
    expect(submitBtn).toBeDisabled();
    expect(screen.getByText(/Type a hosted slug like/)).toBeInTheDocument();

    // Sign up footer link points to signup.open-artifacts.app.
    const signupLink = screen.getByRole("link", { name: "Sign up" });
    expect(signupLink).toHaveAttribute(
      "href",
      "https://signup.open-artifacts.app",
    );
    expect(signupLink).toHaveAttribute("target", "_blank");

    // Hosted slug resolves live to https://hq.open-artifacts.app + Hosted workspace badge.
    fireEvent.change(input, { target: { value: "hq" } });
    expect(
      screen.getByText("https://hq.open-artifacts.app"),
    ).toBeInTheDocument();
    expect(screen.getByText("Hosted workspace")).toBeInTheDocument();
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);
    expect(onStartSignIn).toHaveBeenCalledWith("https://hq.open-artifacts.app");

    // Custom domain resolves live and submits via Enter / form submit.
    fireEvent.change(input, { target: { value: "artifacts.leourbina.com" } });
    expect(
      screen.getByText("https://artifacts.leourbina.com"),
    ).toBeInTheDocument();
    expect(screen.getByText("Custom domain")).toBeInTheDocument();
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(onStartSignIn).toHaveBeenLastCalledWith(
      "https://artifacts.leourbina.com",
    );

    // Invalid HTTP scheme sets aria-invalid, displays inline error, and disables button.
    fireEvent.change(input, {
      target: { value: "http://insecure.example.com" },
    });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByText("Workspace address must use HTTPS."),
    ).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();
  });

  it("renders Browser Handoff per OS with host chip, Unreachable Error, Cancelled banner, and Windows caption controls", () => {
    const onStartSignIn = vi.fn();
    const onReopenBrowser = vi.fn();
    const onCancelSignIn = vi.fn();
    const onModeChange = vi.fn();
    const onClearError = vi.fn();

    const { rerender } = render(
      <SignInView
        os="mac"
        theme="light"
        mode="waiting"
        initialWorkspaceInput="hq"
        waitingOrigin="https://hq.open-artifacts.app"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );

    expect(
      screen.getByText("Waiting for sign-in in Safari..."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("https://hq.open-artifacts.app"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Sign up" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reopen browser" }));
    expect(onReopenBrowser).toHaveBeenCalledWith(
      "https://hq.open-artifacts.app",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelSignIn).toHaveBeenCalledTimes(1);

    rerender(
      <SignInView
        os="win"
        theme="dark"
        mode="waiting"
        initialWorkspaceInput="artifacts.leourbina.com"
        waitingOrigin="https://artifacts.leourbina.com"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );
    expect(
      screen.getByText("Waiting for sign-in in Microsoft Edge..."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("https://artifacts.leourbina.com"),
    ).toBeInTheDocument();

    // Unreachable Error state hides resolve row, marks input invalid, shows error banner + Try again CTA.
    rerender(
      <SignInView
        os="mac"
        theme="light"
        mode="error"
        workspaceInput="https://artifacts.internal.local"
        waitingOrigin="https://artifacts.internal.local"
        onModeChange={onModeChange}
        onClearError={onClearError}
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );
    const errInput = screen.getByLabelText(/Workspace address/i);
    expect(errInput).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByText(/Could not reach an Open Artifacts workspace at/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again in browser" }),
    ).toBeEnabled();

    // Typing clears error mode immediately.
    fireEvent.change(errInput, { target: { value: "hq" } });
    expect(onModeChange).toHaveBeenCalledWith("input");
    expect(onClearError).toHaveBeenCalledTimes(1);

    // Cancelled state shows info status banner + Continue in browser.
    rerender(
      <SignInView
        os="mac"
        theme="light"
        mode="cancelled"
        workspaceInput="hq"
        onModeChange={onModeChange}
        onClearError={onClearError}
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      /Browser sign-in was cancelled or timed out/,
    );
    expect(
      screen.getByRole("button", { name: "Continue in browser" }),
    ).toBeEnabled();

    // Windows caption controls wire handlers when provided and disable cleanly when omitted.
    const onMin = vi.fn();
    const onMax = vi.fn();
    const onClose = vi.fn();
    rerender(
      <SignInView
        os="win"
        theme="light"
        mode="input"
        workspaceInput="hq"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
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
        mode="input"
        workspaceInput="hq"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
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
