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

describe("OnboardingConnectView (Edge-States Companion DoR v11)", () => {
  const sampleConnectors: ConnectorItemState[] = [
    {
      id: "claude-desktop",
      displayName: "Claude Desktop & Code",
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

  it("shows three checking rows instead of onboarding switches during detection", () => {
    render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="team.example"
        mcpUrl="https://team.example/mcp"
        connectors={sampleConnectors}
        selectedFolderPath={null}
        localSyncEnabled
        checkingApps
        onConnect={vi.fn()}
        onPickFolder={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
        onUseCustomServer={vi.fn()}
      />,
    );
    expect(
      screen
        .getByRole("status", { name: "Checking apps" })
        .querySelectorAll(".loading"),
    ).toHaveLength(3);
    expect(screen.getByText("Re-detect")).toBeDisabled();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("shows a repair action beside the affected file and keeps P21 setup single-column", () => {
    const onRedetect = vi.fn();
    const onUseCustomServer = vi.fn();
    render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="artifacts.example.com"
        mcpUrl="https://artifacts.example.com/mcp"
        localSyncEnabled={false}
        selectedFolderPath="~/Private"
        connectors={sampleConnectors.map((c) =>
          c.id === "vscode" ? { ...c, status: "config_error" } : c,
        )}
        onConnect={vi.fn()}
        onPickFolder={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={onRedetect}
        onUseCustomServer={onUseCustomServer}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Connect your AI apps" }),
    ).toBeVisible();
    expect(screen.getByText("On this computer")).toBeVisible();
    expect(document.querySelectorAll(".oa-onboard-box")).toHaveLength(1);
    expect(screen.queryByText(/Choose|local folder|Private/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace" }));
    expect(onUseCustomServer).toHaveBeenCalledOnce();
    expect(screen.getByText("Can’t read this app’s settings")).toBeVisible();
    expect(screen.getByText(/Nothing changed/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Review repair" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Re-detect" })).toBeVisible();
    expect(onRedetect).not.toHaveBeenCalled();
  });

  it("renders 2-column 1-click connect, triggers connect & folder pick, and renders zero-apps fallback", () => {
    const onConnect = vi.fn();
    const onPickFolder = vi.fn();
    const onOpenWorkspace = vi.fn();
    const onCopyMcpUrl = vi.fn();
    const onRedetect = vi.fn();

    const { rerender } = render(
      <OnboardingConnectView
        localSyncEnabled
        os="mac"
        theme="light"
        workspaceHost="artifacts.example.com"
        mcpUrl="https://artifacts.example.com/mcp"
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
    expect(screen.getByText("1 of 3 connected")).toBeInTheDocument();

    const connectButtons = screen.getAllByRole("switch", { checked: false });
    fireEvent.click(connectButtons[0] as HTMLElement);
    expect(onConnect).toHaveBeenCalledWith("claude-desktop");

    fireEvent.click(screen.getByRole("button", { name: "Choose..." }));
    expect(onPickFolder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Open Workspace/ }));
    expect(onOpenWorkspace).toHaveBeenCalledTimes(1);

    // Zero detected AI apps renders Companion DoR v2 #2b fallback.
    rerender(
      <OnboardingConnectView
        localSyncEnabled
        os="win"
        theme="dark"
        workspaceHost="artifacts.example.com"
        mcpUrl="https://artifacts.example.com/mcp"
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
      screen.getByText("https://artifacts.example.com/mcp"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/ChatGPT and Gemini with your connection link/),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Copy connection link" }),
    );
    expect(onCopyMcpUrl).toHaveBeenCalledWith(
      "https://artifacts.example.com/mcp",
    );
    fireEvent.click(screen.getByRole("button", { name: "Re-detect apps" }));
    expect(onRedetect).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Skip to workspace" }));
    expect(onOpenWorkspace).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Close window" })).toBeDisabled();

    const onCloseWin = vi.fn();
    rerender(
      <OnboardingConnectView
        localSyncEnabled
        os="win"
        theme="dark"
        workspaceHost="artifacts.example.com"
        mcpUrl="https://artifacts.example.com/mcp"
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

  it("sits in the real window: one seamless bar, no title bar of its own, the 740px card", () => {
    const { container } = renderOnboarding(sampleConnectors);

    expect(container.querySelectorAll(".oa-titlebar")).toHaveLength(1);
    expect(container.querySelector(".oa-titlebar")).toHaveClass("seamless");
    expect(container.querySelector(".oa-titlebar")).not.toHaveTextContent(
      "Welcome to Open Artifacts",
    );
    expect(container.querySelector(".oa-win.onboard")).toBeNull();
    const card = container.querySelector(".oa-solo-card");
    expect(card).toHaveClass("onboard-full");
    expect(card).not.toHaveClass("wide");
    expect(card?.querySelectorAll(".oa-onboard-box")).toHaveLength(2);
    expect(card?.querySelector(".oa-solo-footer")).toHaveTextContent(
      "Import files from this computer",
    );
    expect(screen.getByRole("button", { name: /Open Workspace/ })).toHaveClass(
      "accent",
      "sm",
    );
    // Rows scroll inside the box so the footer stays in the window.
    expect(
      container.querySelectorAll(".oa-ob-rows > [data-setup-row]"),
    ).toHaveLength(3);
  });

  it("words the count pill for every mix of states", () => {
    const cases: Array<[ConnectorItemState["status"][], string, string]> = [
      [["not_installed", "not_installed"], "2 AI apps detected", "acc"],
      [["not_installed"], "1 AI app detected", "acc"],
      [
        ["connected", "not_installed", "update_available"],
        "1 of 3 connected",
        "acc",
      ],
      [["connected", "connected"], "All 2 AI apps connected", "ok"],
      [["connected"], "1 AI app connected", "ok"],
      [["restart_needed", "failed", "connected"], "1 of 3 connected", "acc"],
      [["restart_needed", "connected"], "1 of 2 connected", "acc"],
      [["failed", "failed", "connected"], "1 of 3 connected", "acc"],
    ];
    const ids = ["claude-desktop", "cursor", "vscode"] as const;
    for (const [statuses, text, tone] of cases) {
      const view = renderOnboarding(
        statuses.map((status, i) => app(ids[i] ?? "codex", `App ${i}`, status)),
      );
      const pill = view.container.querySelector(".oa-onboard-head > .oa-pill");
      expect(pill).toHaveTextContent(text);
      expect(pill).toHaveClass(tone);
      view.unmount();
    }
  });

  it("draws the Restart and Failed rows and wires Restart, Retry and Copy config", () => {
    const onConnect = vi.fn();
    const onRestartApp = vi.fn();
    const onCopyManualSnippet = vi.fn();
    const { container } = renderOnboarding(
      [
        app("claude-desktop", "Claude Desktop & Code", "restart_needed", {
          note: "Quit and reopen Claude Desktop to finish setup.",
        }),
        app("cursor", "Cursor", "failed", {
          configPath: "/Users/leo/.cursor/mcp.json",
          note: "Could not write ~/.cursor/mcp.json (read-only).",
          manualSnippet: '{"mcpServers":{}}',
        }),
        app("codex", "Codex / ChatGPT", "connected"),
        app("vscode", "VS Code", "update_available"),
      ],
      { onConnect, onRestartApp, onCopyManualSnippet },
    );

    const rows = container.querySelectorAll("[data-setup-row]");
    expect(rows).toHaveLength(4);

    expect(rows[0]?.querySelector(".sub .sub")).toHaveTextContent(
      "Quit and reopen Claude Desktop & Code to finish setup.",
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Restart Claude Desktop/ }),
    );
    expect(onRestartApp).toHaveBeenCalledWith("claude-desktop");

    expect(rows[1]?.querySelector(".signal.down")).toHaveTextContent(
      "Couldn’t connect",
    );
    const failedNote = rows[1]?.querySelector("[role=alert]");
    expect(failedNote).toHaveTextContent(
      "Could not write ~/.cursor/mcp.json (read-only).",
    );
    expect(failedNote?.querySelector("code")).toHaveTextContent(
      "~/.cursor/mcp.json",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onConnect).toHaveBeenCalledWith("cursor");
    fireEvent.click(screen.getByRole("button", { name: "Copy config" }));
    expect(onCopyManualSnippet).toHaveBeenCalledWith(
      "cursor",
      '{"mcpServers":{}}',
    );

    expect(rows[2]).toHaveTextContent("Connected");
    expect(rows[2]?.querySelector("[role=status]")).toHaveTextContent(
      /^Connected$/,
    );

    expect(rows[3]?.querySelector(".signal")).toHaveTextContent(
      "Update available",
    );
    fireEvent.click(screen.getByRole("button", { name: "Update settings" }));
    expect(onConnect).toHaveBeenCalledWith("vscode");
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

  it("says so when the app could not be restarted for the person", () => {
    const { container } = renderOnboarding([
      app("claude-desktop", "Claude Desktop & Code", "restart_needed", {
        restartFailed: true,
        note: "Couldn't restart automatically. Quit and reopen Claude Desktop to finish connecting.",
      }),
    ]);
    const note = container.querySelector(".sub .sub");
    expect(note).toHaveTextContent(
      "We couldn’t reopen Claude Desktop & Code. Open it yourself, then check again.",
    );
    expect(note).not.toHaveTextContent("Restart needed:");
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("switches workspace and imports from the second column and footer", () => {
    const onUseCustomServer = vi.fn();
    const onImportFiles = vi.fn();
    const view = renderOnboarding(sampleConnectors, {
      onUseCustomServer,
      onImportFiles,
    });
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace" }));
    expect(onUseCustomServer).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Import files from this computer",
      }),
    );
    expect(onImportFiles).toHaveBeenCalledTimes(1);
    view.unmount();

    renderOnboarding(sampleConnectors, { selectedFolderPath: null });
    expect(screen.getByText("No folder selected yet")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Switch workspace" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", {
        name: "Import files from this computer",
      }),
    ).toBeDisabled();
  });
});
