import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OnboardingConnectView } from "../../src/renderer/components/OnboardingConnectView.tsx";
import { SignInView } from "../../src/renderer/components/SignInView.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

describe("SignInView (first run v1)", () => {
  it("resolves hosted slugs and custom domains live, submits on click and Enter, and returns to welcome", () => {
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

    expect(screen.getByText("Welcome to Open Artifacts")).toBeVisible();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByText("Create workspace"));
    expect(onStartSignIn).toHaveBeenCalledWith(
      "https://signup.open-artifacts.app",
    );
    fireEvent.click(screen.getByText("Sign in"));
    expect(screen.getByText("Sign in to your workspace")).toBeVisible();
    const input = screen.getByLabelText(/Workspace name or website/i);
    const submitBtn = screen.getByRole("button", {
      name: "Continue in browser",
    });

    // Empty state disables submit and shows neutral helper text.
    expect(submitBtn).toBeDisabled();
    expect(screen.getByText(/For example, acme/)).toBeVisible();
    fireEvent.change(input, { target: { value: "acme" } });
    expect(
      screen.getByText("You’ll sign in at acme.open-artifacts.app."),
    ).toBeInTheDocument();

    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);
    expect(onStartSignIn).toHaveBeenCalledWith(
      "https://acme.open-artifacts.app",
    );

    // Custom domain resolves live and submits via Enter / form submit.
    fireEvent.change(input, { target: { value: "artifacts.example.com" } });
    expect(
      screen.getByText("You’ll sign in at artifacts.example.com."),
    ).toBeInTheDocument();

    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(onStartSignIn).toHaveBeenLastCalledWith(
      "https://artifacts.example.com",
    );

    // Invalid HTTP scheme sets aria-invalid, displays inline error, and disables button.
    fireEvent.change(input, {
      target: { value: "http://insecure.example.com" },
    });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByText(
        "Use a workspace name or website, such as acme or docs.acme.com.",
      ),
    ).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();
    fireEvent.click(screen.getByText("Create workspace"));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("reopens signup, cancels with Escape and recovers from an expired link", () => {
    const props = {
      os: "mac",
      theme: "dark",
      waitingOrigin: "https://signup.open-artifacts.app",
      onReopenBrowser: vi.fn(),
      onCancelSignIn: vi.fn(),
      onStartSignIn: vi.fn(),
      onModeChange: vi.fn(),
    } as const;
    const { rerender } = render(<SignInView {...props} mode="waiting" />);
    fireEvent.click(screen.getByText("Reopen browser"));
    expect(props.onReopenBrowser).toHaveBeenCalledWith(props.waitingOrigin);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onCancelSignIn).toHaveBeenCalledOnce();
    rerender(<SignInView {...props} mode="expired" />);
    expect(screen.getByText("This link has expired")).toBeVisible();
    fireEvent.click(screen.getByText("Sign in again"));
    expect(props.onModeChange).toHaveBeenCalledWith("input");
    rerender(<SignInView {...props} mode="input" />);
    expect(screen.getByRole("textbox")).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("Welcome to Open Artifacts")).toBeVisible();

    // Signup errors must not disguise failures as "Setup paused" and must offer Sign in.
    rerender(<SignInView {...props} mode="error" />);
    expect(screen.queryByText("Setup paused")).toBeNull();
    expect(screen.getByText("Couldn’t finish setup")).toBeVisible();
    expect(
      screen.getByText(/couldn’t finish connecting your workspace/i),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(props.onModeChange).toHaveBeenCalledWith("input");
  });

  it("renders neutral Browser Handoff on both platforms with destination, Unreachable Error, Cancelled, and Windows caption controls", () => {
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
        initialWorkspaceInput="acme"
        waitingOrigin="https://acme.open-artifacts.app"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );

    expect(screen.getByText("Finish signing in")).toBeInTheDocument();
    expect(
      screen.getByText(/Sign in to acme.open-artifacts.app/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Sign up" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reopen browser" }));
    expect(onReopenBrowser).toHaveBeenCalledWith(
      "https://acme.open-artifacts.app",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelSignIn).toHaveBeenCalledTimes(1);

    rerender(
      <SignInView
        os="win"
        theme="dark"
        mode="waiting"
        initialWorkspaceInput="artifacts.example.com"
        waitingOrigin="https://artifacts.example.com"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );
    expect(screen.getByText("Finish signing in")).toBeInTheDocument();
    expect(
      screen.getByText(/Sign in to artifacts.example.com/),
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
    const errInput = screen.getByLabelText(/Workspace name or website/i);
    expect(errInput).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByText(/We couldn’t reach this workspace/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();

    // Typing clears error mode immediately.
    fireEvent.change(errInput, { target: { value: "acme" } });
    expect(onModeChange).toHaveBeenCalledWith("input");
    expect(onClearError).toHaveBeenCalledTimes(1);

    // Cancellation keeps a retry path.
    rerender(
      <SignInView
        os="mac"
        theme="light"
        mode="cancelled"
        workspaceInput="acme"
        onModeChange={onModeChange}
        onClearError={onClearError}
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );
    expect(screen.getByText("Sign-in cancelled")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();

    // Windows caption controls wire handlers when provided and disable cleanly when omitted.
    const onMin = vi.fn();
    const onMax = vi.fn();
    const onClose = vi.fn();
    rerender(
      <SignInView
        os="win"
        theme="light"
        mode="input"
        workspaceInput="acme"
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
        workspaceInput="acme"
        onStartSignIn={onStartSignIn}
        onReopenBrowser={onReopenBrowser}
        onCancelSignIn={onCancelSignIn}
      />,
    );
    expect(screen.getByRole("button", { name: "Close window" })).toBeDisabled();
  });
});

describe("OnboardingConnectView (Variation A v4)", () => {
  const sampleConnectors: ConnectorItemState[] = [
    {
      id: "claude-desktop",
      displayName: "Claude Desktop",
      subtitle: "CLI + desktop connector",
      configPath:
        "~/Library/Application Support/Claude/claude_desktop_config.json",
      detected: true,
      status: "installed",
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      subtitle: "~/.gemini/config/plugins",
      configPath: "~/.gemini/antigravity/mcp_config.json",
      detected: true,
      status: "connected",
      localVerified: true,
    },
    {
      id: "vscode",
      displayName: "VS Code",
      subtitle: "Extension + workspace MCP",
      configPath: "~/Library/Application Support/Code/User/mcp.json",
      detected: true,
      status: "installed",
    },
  ];

  function renderOnboarding(
    connectors: ConnectorItemState[],
    over: Partial<Parameters<typeof OnboardingConnectView>[0]> = {},
  ) {
    return render(
      <OnboardingConnectView
        localSyncEnabled
        os="mac"
        theme="light"
        workspaceHost="artifacts.example.com"
        mcpUrl="https://artifacts.example.com/mcp"
        selectedFolderPath="~/Documents/Q4 Board"
        connectors={connectors}
        onConnect={vi.fn()}
        onPickFolder={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
        {...over}
      />,
    );
  }

  const app = (
    id: ConnectorItemState["id"],
    displayName: string,
    status: ConnectorItemState["status"],
    more: Partial<ConnectorItemState> = {},
  ): ConnectorItemState => ({
    id,
    displayName,
    configPath: null,
    detected: true,
    status,
    ...more,
  });

  it("uses a single full-width list, the helper chip and a quiet folder action", () => {
    const onHelper = vi.fn(),
      onPickFolder = vi.fn(),
      onConnect = vi.fn(),
      onOpenWorkspace = vi.fn(),
      onUseCustomServer = vi.fn(),
      onRedetect = vi.fn();
    const { container } = renderOnboarding(sampleConnectors, {
      onHelper,
      onPickFolder,
      onConnect,
      onOpenWorkspace,
      onUseCustomServer,
      onRedetect,
      selectedFolderPath: null,
      busState: "stopped",
    });
    expect(container.querySelectorAll(".oa-titlebar")).toHaveLength(1);
    expect(container.querySelector(".oa-solo-card")).toHaveClass(
      "onboard-full",
    );
    expect(container.querySelectorAll(".oa-onboard-box")).toHaveLength(1);
    expect(container.querySelectorAll(".oa-connector")).toHaveLength(3);
    expect(container.querySelector(".oa-onboard-box")).not.toContainElement(
      container.querySelector(".oa-folder-bar"),
    );
    expect(screen.getByText("1 of 3 connected")).toBeVisible();
    expect(
      screen.getByText("Prove publish & comment delivery in Antigravity"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Helper offline" }));
    fireEvent.click(
      screen.getByRole("switch", { name: "Toggle Claude Desktop" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Choose folder…" }));
    fireEvent.click(screen.getByRole("button", { name: "Re-check" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Workspace →" }));
    expect(onHelper).toHaveBeenCalledOnce();
    expect(onConnect).toHaveBeenCalledWith("claude-desktop");
    expect(onPickFolder).toHaveBeenCalledOnce();
    expect(onOpenWorkspace).toHaveBeenCalledOnce();
    expect(onUseCustomServer).toHaveBeenCalledOnce();
    expect(onRedetect).toHaveBeenCalledOnce();
  });

  it("shows loading only on the initial scan, then the existing zero-app paths", () => {
    const checking = renderOnboarding([], { checkingApps: true });
    expect(
      screen
        .getByRole("status", { name: "Checking apps" })
        .querySelectorAll(".loading"),
    ).toHaveLength(3);
    expect(screen.queryByRole("switch")).toBeNull();
    checking.unmount();
    const onCopyMcpUrl = vi.fn(),
      onOpenWorkspace = vi.fn(),
      onRedetect = vi.fn();
    renderOnboarding([app("chatgpt", "ChatGPT", "remote_only")], {
      onCopyMcpUrl,
      onOpenWorkspace,
      onRedetect,
      localSyncEnabled: false,
    });
    expect(
      screen.getByText("No desktop AI apps found on this computer"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Copy connection link" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Re-detect apps" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip to workspace" }));
    expect(onCopyMcpUrl).toHaveBeenCalledWith(
      "https://artifacts.example.com/mcp",
    );
    expect(onRedetect).toHaveBeenCalledOnce();
    expect(onOpenWorkspace).toHaveBeenCalledOnce();
  });

  it("keeps all switches except the pending row usable and ignores unverified claims", () => {
    const onConnect = vi.fn();
    renderOnboarding(
      [
        app("claude-code", "Claude Code", "checking"),
        app("cursor", "Cursor", "connected"),
        app("codex", "Codex", "settings_added"),
        app("opencode", "OpenCode", "not_installed", { detected: false }),
      ],
      { localSyncEnabled: false, onConnect },
    );
    expect(screen.getByText("3 AI apps detected")).toBeVisible();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByText(/Prove publish/)).toBeNull();
    expect(screen.queryByText(/Sync a local folder/)).toBeNull();
    expect(
      screen.getByText("Setting up").querySelector(".oa-spinner"),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Toggle Claude Code" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Toggle Codex" }));
    expect(onConnect).toHaveBeenCalledWith("codex");
  });

  it("omits a reopen from the count and the targeted prompt until verified", () => {
    const onRestartApp = vi.fn(),
      onConnect = vi.fn().mockResolvedValue(true);
    renderOnboarding(
      [
        app("claude-desktop", "Claude Desktop", "restart_needed", {
          localVerified: true,
        }),
        app("claude-code", "Claude Code", "connected", {
          localVerified: true,
          workspaceHost: "artifacts.leourbina.com",
        }),
      ],
      { onRestartApp, onConnect, workspaceHost: "hq.open-artifacts.app" },
    );
    expect(screen.getByText("1 of 2 connected")).toBeVisible();
    expect(
      screen.getByText(/Also connected to artifacts.leourbina.com/),
    ).toBeVisible();
    expect(screen.getByText(/Local MCP test passed/)).toBeVisible();
    expect(
      screen.getByText(/Prove publish & comment delivery in Claude Code/),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reopen Claude" }));
    expect(onRestartApp).toHaveBeenCalledWith("claude-desktop");
  });

  it("offers a repair for one damaged file without blocking the next app", () => {
    const onConnect = vi.fn();
    renderOnboarding(
      [
        app("cursor", "Cursor", "config_error", {
          configPath: "/Users/test/.cursor/mcp.json",
        }),
        app("codex", "Codex", "installed"),
      ],
      { onConnect },
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Invalid JSON in ~/.cursor/mcp.json. Nothing was changed.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText("/Users/test/.cursor/mcp.json")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back up & fix" }));
    expect(onConnect).toHaveBeenCalledWith("cursor", "review");
    fireEvent.click(screen.getByRole("switch", { name: "Toggle Codex" }));
    expect(onConnect).toHaveBeenCalledWith("codex");
  });

  it("focuses Cancel on repair review, handles Escape, and requires explicit repair", () => {
    const onConnect = vi.fn();
    renderOnboarding([app("codex", "Codex", "confirm")], { onConnect });
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(
      fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), {
        key: "Escape",
      }),
    ).toBe(false);
    expect(onConnect).toHaveBeenCalledWith("codex", "cancel");
    fireEvent.click(screen.getByRole("button", { name: "Back up & fix" }));
    expect(onConnect).toHaveBeenCalledWith("codex", "repair");
  });

  it("keeps the Windows titlebar, hides unsupported Reopen Claude, and guides manual restart", () => {
    const onWindowClose = vi.fn();
    const onRestartApp = vi.fn();
    const onRedetect = vi.fn();
    renderOnboarding(
      [
        app("claude-desktop", "Claude Desktop", "restart_needed", {
          localVerified: true,
          canRestart: false,
        }),
      ],
      { os: "win", onWindowClose, onRestartApp, onRedetect },
    );
    expect(screen.queryByRole("button", { name: "Reopen Claude" })).toBeNull();
    expect(
      screen.getByText(
        /Quit and reopen Claude Desktop so its new tools appear/,
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Prove publish/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(onWindowClose).toHaveBeenCalledOnce();
    expect(onRestartApp).not.toHaveBeenCalled();
  });

  it("keeps the picked folder's name in view: home reads as ~, the middle gives way, the full path is the tooltip", () => {
    const full = "/Users/leo/Library/CloudStorage/Dropbox/Clients/Q4 Board";
    const long = renderOnboarding(sampleConnectors, {
      selectedFolderPath: full,
    });
    const path = long.container.querySelector(".oa-onboard-path");
    expect(path).toHaveAttribute("title", full);
    expect(path).toHaveTextContent(
      "~/Library/CloudStorage/Dropbox/Clients/Q4 Board",
    );
    expect(path?.querySelector(".oa-onboard-path-head")).toHaveTextContent(
      "~/Library/CloudStorage/Dropbox/Clients",
    );
    expect(path?.querySelector(".oa-onboard-path-head")).toHaveClass("long");
    expect(path?.querySelector(".oa-onboard-path-tail")).toHaveTextContent(
      "/Q4 Board",
    );
    long.unmount();

    const win = renderOnboarding(sampleConnectors, {
      selectedFolderPath: "C:\\Users\\Leo\\Documents\\Q4 Board",
    });
    const winPath = win.container.querySelector(".oa-onboard-path");
    expect(winPath).toHaveTextContent("~\\Documents\\Q4 Board");
    expect(winPath?.querySelector(".oa-onboard-path-tail")).toHaveTextContent(
      "\\Q4 Board",
    );
    win.unmount();

    // A folder at the top level has no middle to give way.
    const top = renderOnboarding(sampleConnectors, {
      selectedFolderPath: "/Volumes",
    });
    expect(top.container.querySelector(".oa-onboard-path-head")).toBeNull();
    expect(top.container.querySelector(".oa-onboard-path")).toHaveTextContent(
      "/Volumes",
    );
  });
});
