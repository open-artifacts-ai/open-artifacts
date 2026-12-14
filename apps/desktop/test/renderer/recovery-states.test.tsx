import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  DesktopTabSummary,
  TabBarSnapshot,
} from "../../src/main/tab-manager.ts";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";
import {
  DesktopShell,
  type DesktopShellProps,
} from "../../src/renderer/DesktopShell.tsx";

// Recovery & Offline, Edge-States Companion DoR v11 #7 (8JEC9LSv77PPVd8a).

const ORIGIN = "https://acme.open-artifacts.app";
const HOST = "acme.open-artifacts.app";
// The main process reports the Home address with its trailing slash.
const HOME_ERROR = { url: `${ORIGIN}/`, code: "ERR_INTERNET_DISCONNECTED" };
const TAB_ERROR = {
  url: `${ORIGIN}/a/q4-board-memo`,
  code: "ERR_CONNECTION_TIMED_OUT",
};

function tab(
  id: string,
  title: string,
  path: string,
  extra: Partial<DesktopTabSummary> = {},
): DesktopTabSummary {
  return {
    id,
    url: `${ORIGIN}${path}`,
    title,
    zone: "server",
    pinned: id === "tab_home",
    dirty: false,
    ...extra,
  };
}

function snapshot(over: Partial<TabBarSnapshot> = {}): TabBarSnapshot {
  return {
    homeTab: tab("tab_home", "Home", "/"),
    visibleTabs: [],
    overflowTabs: [],
    activeTabId: "tab_home",
    dirtyTabIds: [],
    ...over,
  };
}

const HOME_FAILED = snapshot({
  homeTab: tab("tab_home", "Home", "/", {
    loadFailed: true,
    loadError: HOME_ERROR,
  }),
});

const TAB_FAILED = snapshot({
  visibleTabs: [
    tab("t1", "Q4 Board Memo", "/a/q4-board-memo", {
      loadFailed: true,
      loadError: TAB_ERROR,
    }),
    tab("t2", "Q4 Investor Deck", "/a/q4-investor-deck"),
  ],
  activeTabId: "t1",
});

/** A failed tab the main process sent no address or code for. */
const TAB_FAILED_BARE = snapshot({
  visibleTabs: [
    tab("t1", "Q4 Board Memo", "/a/q4-board-memo", { loadFailed: true }),
    tab("t2", "Q4 Investor Deck", "/a/q4-investor-deck"),
  ],
  activeTabId: "t1",
});

/** The labels of the buttons on the recovery card itself (not the title bar). */
function cardButtons(): (string | null)[] {
  const card = document.querySelector<HTMLElement>(".oa-solo-card");
  if (!card) throw new Error("no recovery card");
  return within(card)
    .queryAllByRole("button")
    .map((b) => b.textContent);
}

function renderShell(props: Partial<DesktopShellProps> = {}) {
  return render(
    <DesktopShell
      os="mac"
      theme="light"
      screen="workspace"
      workspaceHost={HOST}
      workspaceOrigin={ORIGIN}
      tabSnapshot={snapshot()}
      {...props}
    />,
  );
}

describe("Launch Offline card", () => {
  it.each([
    ["", "This Doc is empty."],
    [null, "This copy is no longer available."],
  ] as const)(
    "distinguishes a cached body of %j from loading and restores row focus",
    async (body, message) => {
      vi.stubGlobal("oaDesktop", {
        app: {
          cachedDocs: async () => [
            { artifactId: "first", name: "Budget.md", folder: "Finance" },
            { artifactId: "second", name: "Notes.md", folder: "Work" },
          ],
          readCachedDoc: async () => body,
        },
      });
      try {
        renderShell({ workspaceUnreachable: true, tabSnapshot: HOME_FAILED });
        const row = await screen.findByRole("button", { name: /Notes.md/ });
        fireEvent.click(row);
        const reader = screen.getByRole("article", { name: "Notes.md" });
        expect(reader).toHaveFocus();
        expect(reader).toHaveTextContent("Opening…");
        expect(await within(reader).findByText(message)).toBeVisible();
        expect(reader).not.toHaveTextContent("Opening…");
        fireEvent.click(screen.getByRole("button", { name: "Back to Home" }));
        expect(row).toHaveFocus();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("shows the card in the Home tab with every value given, and the Offline pill in the title bar", () => {
    const onRetryAuth = vi.fn();
    const onSwitchWorkspace = vi.fn();
    renderShell({
      workspaceUnreachable: true,
      tabSnapshot: HOME_FAILED,
      workspaceLoadError: HOME_ERROR,
      onRetryAuth,
      onSwitchWorkspace,
    });

    const card = screen.getByRole("region", {
      name: "Couldn't reach your workspace",
    });
    expect(
      within(card).getByRole("heading", {
        name: "Couldn't reach your workspace",
      }),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(
        "Check your internet connection or VPN, then try again. Your signed-in session and local synced folders are preserved.",
      ),
    ).toBeInTheDocument();
    expect(within(card).getByText(HOST)).toHaveClass("oa-pill");
    expect(within(card).getByText(ORIGIN)).toHaveClass("oa-rec-url");
    expect(within(card).getByText(HOME_ERROR.code)).toHaveClass("oa-rec-code");
    expect(
      within(card).getByText(
        "Your signed-in session stays saved locally until you sign out.",
      ),
    ).toBeInTheDocument();
    expect(within(card).queryByRole("status")).not.toBeInTheDocument();

    const banner = screen.getByRole("banner");
    expect(within(banner).getByText("Offline")).toHaveClass("oa-pill", "err");
    expect(within(banner).queryByText("Synced")).not.toBeInTheDocument();
    expect(
      document.querySelector("[data-oa-webview-slot]"),
    ).not.toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "Try again" }));
    expect(onRetryAuth).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(card).getByRole("button", { name: "Switch workspace" }),
    );
    expect(onSwitchWorkspace).toHaveBeenCalledTimes(1);
  });

  it("shows the still-unreachable banner after a failed retry", () => {
    renderShell({ workspaceUnreachable: true, authRetryFailed: true });
    expect(screen.getByRole("status")).toHaveTextContent(
      `Still couldn't reach ${HOST} (checked just now).`,
    );
    expect(screen.getByRole("status")).toHaveClass("oa-banner", "warn");
  });

  it("falls back to the Home tab's own address and code", () => {
    renderShell({ tabSnapshot: HOME_FAILED });
    expect(screen.getByText(ORIGIN)).toHaveClass("oa-rec-url");
    expect(screen.getByText(HOME_ERROR.code)).toHaveClass("oa-rec-code");
  });

  it("draws no button, address or code that it was not given", () => {
    renderShell({ workspaceUnreachable: true });
    const card = screen.getByRole("region", {
      name: "Couldn't reach your workspace",
    });
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    expect(card.querySelector(".oa-rec-detail")).not.toBeInTheDocument();
    expect(card.querySelector(".oa-rec-actions")).not.toBeInTheDocument();
  });

  it("keeps a loaded tab usable while Home is unreachable", () => {
    renderShell({
      workspaceUnreachable: true,
      tabSnapshot: {
        ...HOME_FAILED,
        visibleTabs: [tab("t2", "Q4 Investor Deck", "/a/q4-investor-deck")],
        activeTabId: "t2",
      },
    });
    expect(
      screen.queryByRole("heading", { name: "Couldn't reach your workspace" }),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector("[data-oa-webview-slot]"),
    ).toBeInTheDocument();
    expect(screen.getByText("Offline")).toHaveClass("oa-pill", "err");
  });
});

describe("Tab Failed card", () => {
  it("shows the card for the failed active tab, a red dot on that tab, and wires both actions to it", () => {
    const onRetryTab = vi.fn();
    const onCloseTab = vi.fn();
    renderShell({
      tabSnapshot: TAB_FAILED,
      onRetryTab,
      onCloseTab,
      onSwitchWorkspace: vi.fn(),
    });

    const card = screen.getByRole("region", { name: "This tab couldn't load" });
    expect(
      within(card).getByRole("heading", { name: "This tab couldn't load" }),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(
        "This page stopped responding or hit a network error. Your other open tabs and local edits are unaffected.",
      ),
    ).toBeInTheDocument();
    expect(within(card).getByText("Load failed")).toHaveClass("oa-pill", "err");
    expect(within(card).getByText(TAB_ERROR.url)).toHaveClass("oa-rec-url");
    expect(within(card).getByText(TAB_ERROR.code)).toHaveClass("oa-rec-code");
    expect(
      within(card).getByText("Other open tabs remain active."),
    ).toBeInTheDocument();
    expect(within(card).queryByRole("status")).not.toBeInTheDocument();
    // The design draws two actions on this card and nothing else.
    expect(cardButtons()).toEqual(["Try again", "Close tab"]);

    const strip = screen.getByRole("navigation", { name: "Open tabs" });
    const dots = within(strip).getAllByRole("img", { name: "Load failed" });
    expect(dots).toHaveLength(1);
    expect(dots[0]).toHaveClass("oa-dot", "failed");
    expect(dots[0]?.closest(".oa-tab")).toHaveTextContent("Q4 Board Memo");

    fireEvent.click(within(card).getByRole("button", { name: "Try again" }));
    expect(onRetryTab).toHaveBeenCalledWith("t1");
    fireEvent.click(within(card).getByRole("button", { name: "Close tab" }));
    expect(onCloseTab).toHaveBeenCalledWith("t1");
  });

  it("keeps the active failed tab beside Home even when it came from overflow", () => {
    const failed = tab("late", "Late page", "/a/late", { loadFailed: true });
    renderShell({
      tabSnapshot: snapshot({
        visibleTabs: [tab("other", "Other page", "/a/other")],
        overflowTabs: [failed],
        activeTabId: failed.id,
      }),
    });
    const strip = screen.getByRole("navigation", { name: "Open tabs" });
    expect(
      within(strip)
        .getByRole("img", { name: "Load failed" })
        .closest(".oa-tab.active"),
    ).toHaveTextContent("Late page");
    expect(screen.queryByText("Synced")).not.toBeInTheDocument();
    fireEvent.click(
      within(strip).getByText(/\+1/, { selector: ".oa-more-desktop" }),
    );
    expect(screen.getByText("Other page")).toBeInTheDocument();
  });

  it("shows the still-unreachable banner only for the tab whose retry failed", () => {
    const { rerender } = renderShell({
      tabSnapshot: TAB_FAILED,
      retryFailedTabId: "t1",
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      `Still couldn't reach ${HOST} (checked just now).`,
    );
    rerender(
      <DesktopShell
        os="mac"
        theme="light"
        screen="workspace"
        tabSnapshot={TAB_FAILED}
        retryFailedTabId="t9"
      />,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("draws no button, address or code that it was not given", () => {
    renderShell({ tabSnapshot: TAB_FAILED_BARE });
    const card = screen.getByRole("region", { name: "This tab couldn't load" });
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    expect(card.querySelector(".oa-rec-detail")).not.toBeInTheDocument();
    expect(card.querySelector(".oa-rec-actions")).not.toBeInTheDocument();
  });

  it("leaves the other tabs alone: a loaded active tab shows its page, not the card", () => {
    renderShell({ tabSnapshot: { ...TAB_FAILED, activeTabId: "t2" } });
    expect(
      screen.queryByRole("heading", { name: "This tab couldn't load" }),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector("[data-oa-webview-slot]"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: "Load failed" }),
    ).toBeInTheDocument();
  });
});

describe("Session Expired card", () => {
  it("names the saved workspace, signs in again and switches workspace", () => {
    const onSignInAgain = vi.fn();
    const onSwitchWorkspace = vi.fn();
    renderShell({
      screen: "signin",
      soloRecovery: "expired",
      onSignInAgain,
      onSwitchWorkspace,
    });

    const card = screen.getByRole("region", { name: "Your session expired" });
    expect(
      within(card).getByRole("heading", { name: "Your session expired" }),
    ).toBeInTheDocument();
    expect(within(card).getByText("Session expired")).toHaveClass(
      "oa-pill",
      "warn",
    );
    expect(
      within(card).getByText(/Sign in again in your browser/),
    ).toHaveTextContent(
      `Sign in again in your browser to reconnect to ${HOST}. Your open tabs and local synced folders are preserved.`,
    );
    expect(within(card).getByText(HOST).tagName).toBe("STRONG");
    expect(within(card).getByText(ORIGIN)).toBeInTheDocument();
    expect(within(card).getByText("Hosted workspace")).toHaveClass(
      "oa-resolve-kind",
    );
    expect(within(card).getByText("Open Artifacts")).toHaveClass(
      "oa-solo-title",
    );
    expect(
      screen.queryByLabelText(/Workspace name or website/i),
    ).not.toBeInTheDocument();

    fireEvent.click(
      within(card).getByRole("button", { name: "Sign in again" }),
    );
    expect(onSignInAgain).toHaveBeenCalledTimes(1);
    expect(
      within(card).getByText("Need a different workspace?"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(card).getByRole("button", { name: "Switch workspace" }),
    );
    expect(onSwitchWorkspace).toHaveBeenCalledTimes(1);
  });

  it("reads the same on Windows and names a custom domain as one", () => {
    renderShell({
      os: "win",
      screen: "signin",
      soloRecovery: "expired",
      workspaceOrigin: "https://artifacts.example.com",
    });
    expect(screen.getByText(/Sign in again in your browser/)).toHaveTextContent(
      "Sign in again in your browser to reconnect to artifacts.example.com. Your open tabs and local synced folders are preserved.",
    );
    expect(screen.getByText("Custom domain")).toBeInTheDocument();
  });

  it("draws no button and no footer that it has no handler for", () => {
    renderShell({ screen: "signin", soloRecovery: "expired" });
    const card = screen.getByRole("region", { name: "Your session expired" });
    expect(cardButtons()).toEqual([]);
    expect(
      within(card).queryByText("Need a different workspace?"),
    ).not.toBeInTheDocument();
  });

  it("falls back to Sign In when there is no saved workspace to name", () => {
    renderShell({
      screen: "signin",
      soloRecovery: "expired",
      workspaceOrigin: "",
    });
    expect(screen.getByText("Welcome to Open Artifacts")).toBeVisible();
  });
});

describe("Keychain Unavailable card", () => {
  it("shows the macOS copy with one action", () => {
    const onRetryAuth = vi.fn();
    renderShell({
      screen: "signin",
      soloRecovery: "keychain_unavailable",
      onRetryAuth,
      onSwitchWorkspace: vi.fn(),
    });

    const card = screen.getByRole("region", {
      name: "macOS Keychain is unavailable",
    });
    expect(
      within(card).getByRole("heading", {
        name: "macOS Keychain is unavailable",
      }),
    ).toBeInTheDocument();
    expect(within(card).getByText("Keychain locked or denied")).toHaveClass(
      "oa-pill",
      "err",
    );
    expect(
      within(card).getByText(
        "Open Artifacts stores your sign-in token in macOS Keychain. Unlock your login keychain or allow access in Keychain Access, then try again.",
      ),
    ).toBeInTheDocument();
    const steps = within(card).getAllByRole("listitem");
    expect(steps).toHaveLength(2);
    expect(steps[0]).toHaveTextContent(
      "Open Keychain Access and unlock your login keychain.",
    );
    expect(steps[1]).toHaveTextContent(
      "Confirm Open Artifacts is allowed to read its saved credential, then click Try again.",
    );
    expect(
      within(card).getByText(
        "Open Artifacts never writes your sign-in token in plain text on disk.",
      ),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(
        "If retrying still fails, quit and reopen Open Artifacts after unlocking.",
      ),
    ).toBeInTheDocument();
    expect(within(card).queryByRole("status")).not.toBeInTheDocument();
    // The design draws one action on this card and nothing else.
    expect(cardButtons()).toEqual(["Try again"]);

    fireEvent.click(within(card).getByRole("button", { name: "Try again" }));
    expect(onRetryAuth).toHaveBeenCalledTimes(1);
  });

  it("shows the Windows copy and the access-error banner after a failed retry", () => {
    renderShell({
      os: "win",
      screen: "signin",
      soloRecovery: "keychain_unavailable",
      authRetryFailed: true,
    });
    const card = screen.getByRole("region", {
      name: "Windows Credential Manager is unavailable",
    });
    expect(
      within(card).getByText("Credential Manager unavailable"),
    ).toHaveClass("oa-pill", "err");
    expect(
      within(card).getByText(
        "Open Artifacts stores your sign-in token in Windows Credential Manager. Make sure the Credential Manager service is running and unlocked, then try again.",
      ),
    ).toBeInTheDocument();
    const steps = within(card).getAllByRole("listitem");
    expect(steps[0]).toHaveTextContent(
      "Open Services (services.msc) and check that Credential Manager is running.",
    );
    expect(steps[1]).toHaveTextContent(
      "Confirm your Windows account session is unlocked, then click Try again.",
    );
    expect(within(card).getByRole("status")).toHaveTextContent(
      "Windows Credential Manager still returned an access error (checked just now).",
    );
    expect(within(card).getByRole("status")).toHaveClass("oa-banner", "err");
  });

  it("says macOS Keychain in the banner on a Mac", () => {
    renderShell({
      screen: "signin",
      soloRecovery: "keychain_unavailable",
      authRetryFailed: true,
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "macOS Keychain still returned an access error (checked just now).",
    );
  });

  it("draws no Try again without a handler, and keeps the quit-and-reopen line", () => {
    renderShell({ screen: "signin", soloRecovery: "keychain_unavailable" });
    const card = screen.getByRole("region", {
      name: "macOS Keychain is unavailable",
    });
    expect(cardButtons()).toEqual([]);
    expect(card.querySelector(".oa-rec-actions")).not.toBeInTheDocument();
    expect(
      within(card).getByText(
        "If retrying still fails, quit and reopen Open Artifacts after unlocking.",
      ),
    ).toBeInTheDocument();
  });
});

type StatusValue = {
  signedIn: boolean;
  instanceOrigin: string | null;
  issue?: string;
  loadError?: { url: string; code: string };
};

const SIGNED_IN: StatusValue = { signedIn: true, instanceOrigin: ORIGIN };
const SIGNED_OUT: StatusValue = { signedIn: false, instanceOrigin: ORIGIN };
const UNREACHABLE: StatusValue = {
  ...SIGNED_OUT,
  issue: "unreachable",
  loadError: HOME_ERROR,
};
const EXPIRED: StatusValue = { ...SIGNED_OUT, issue: "expired" };
const KEYCHAIN: StatusValue = { ...SIGNED_OUT, issue: "keychain_unavailable" };

/**
 * A bridge that answers as the main process does, with a way to push a state
 * change. Signing out keeps the saved workspace and clears the issue.
 */
function makeBridge(opts: {
  status: StatusValue;
  tabs?: TabBarSnapshot;
  authRetry?: () => Promise<unknown>;
  tabsRetry?: (tabId: string) => Promise<unknown>;
}) {
  let stateListener: (payload: unknown) => void = () => {};
  const state = { status: opts.status, tabs: opts.tabs ?? snapshot() };
  const bridge = {
    tabs: {
      list: vi.fn(async () => state.tabs),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue({ ok: true }),
      activate: vi.fn().mockResolvedValue({ ok: true }),
      openExternally: vi.fn().mockResolvedValue({ ok: true }),
      retry: vi.fn(opts.tabsRetry ?? (async () => ({ ok: false }))),
    },
    auth: {
      startSignIn: vi.fn(() => new Promise<unknown>(() => {})),
      cancelSignIn: vi.fn().mockResolvedValue({ ok: true }),
      signOut: vi.fn(async () => {
        state.status = SIGNED_OUT;
        return { ok: true };
      }),
      status: vi.fn(async () => state.status),
      retry: vi.fn(opts.authRetry ?? (async () => ({ ok: false }))),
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
      quit: vi.fn().mockResolvedValue({ action: "proceed" }),
      status: vi.fn().mockResolvedValue({
        offline: false,
        liveAgentCount: 0,
        busStatus: { state: "running", hubConnected: true },
      }),
      checkUpdates: vi.fn().mockResolvedValue({ status: "idle" }),
      restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
    },
    events: {
      onQuitGuard: () => () => {},
      onStateChanged: (listener: (payload: unknown) => void) => {
        stateListener = listener;
        return () => {};
      },
    },
  } satisfies ChromeDesktopApi;
  return {
    bridge,
    /** Changes what the main process reports and announces it, as it does. */
    change(next: { status?: StatusValue; tabs?: TabBarSnapshot }) {
      if (next.status) state.status = next.status;
      if (next.tabs) state.tabs = next.tabs;
      act(() => stateListener({}));
    },
  };
}

describe("DesktopApp recovery wiring", () => {
  it("unreachable at launch: Launch Offline in the shell, not Sign In; a failed retry shows the banner and recovery clears the card", async () => {
    const { bridge, change } = makeBridge({
      status: UNREACHABLE,
      tabs: HOME_FAILED,
    });
    render(<DesktopApp bridge={bridge} />);

    expect(
      await screen.findByRole("heading", {
        name: "Couldn't reach your workspace",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Sign in to your workspace"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(HOST)).toHaveClass("oa-pill");
    expect(screen.getByText("Offline")).toHaveClass("oa-pill", "err");
    expect(screen.getByText(ORIGIN)).toHaveClass("oa-rec-url");
    expect(screen.getByText(HOME_ERROR.code)).toHaveClass("oa-rec-code");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(bridge.auth.retry).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status")).toHaveTextContent(
      `Still couldn't reach ${HOST} (checked just now).`,
    );
    expect(
      screen.queryByText("Sign in to your workspace"),
    ).not.toBeInTheDocument();

    change({ status: SIGNED_IN, tabs: snapshot() });
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", {
          name: "Couldn't reach your workspace",
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      document.querySelector("[data-oa-webview-slot]"),
    ).toBeInTheDocument();
    expect(screen.getByText("Synced")).toBeInTheDocument();
  });

  it("unreachable: a retry that reaches the workspace shows no banner", async () => {
    const { bridge } = makeBridge({
      status: UNREACHABLE,
      tabs: HOME_FAILED,
      authRetry: async () => ({ ok: true }),
    });
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridge.auth.status).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("unreachable: Switch workspace signs out and opens Sign In with the address kept, with no confirm step", async () => {
    const { bridge, change } = makeBridge({
      status: UNREACHABLE,
      tabs: HOME_FAILED,
    });
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Switch workspace" }),
    );
    expect(bridge.auth.signOut).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByLabelText(/Workspace name or website/i),
    ).toHaveValue("acme");
    expect(screen.getByText("Sign in to your workspace")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Couldn't reach your workspace" }),
    ).not.toBeInTheDocument();
    expect(bridge.auth.startSignIn).not.toHaveBeenCalled();

    // Signed out, a later state change leaves Sign In where it is.
    const statusCalls = bridge.auth.status.mock.calls.length;
    change({});
    await waitFor(() =>
      expect(bridge.auth.status.mock.calls.length).toBeGreaterThan(statusCalls),
    );
    expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
      "acme",
    );
  });

  it("Switch workspace: a sign-out that fails leaves the card in place", async () => {
    const { bridge } = makeBridge({ status: UNREACHABLE, tabs: HOME_FAILED });
    bridge.auth.signOut.mockRejectedValueOnce(new Error("ipc failed"));
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Switch workspace" }),
    );
    await waitFor(() => expect(bridge.auth.signOut).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(
      screen.getByRole("heading", { name: "Couldn't reach your workspace" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Workspace name or website/i),
    ).not.toBeInTheDocument();
  });

  it("unreachable without details from the main process: the card draws no address and no code", async () => {
    const { bridge } = makeBridge({
      status: { ...SIGNED_OUT, issue: "unreachable" },
      tabs: snapshot({
        homeTab: tab("tab_home", "Home", "/", { loadFailed: true }),
      }),
    });
    render(<DesktopApp bridge={bridge} />);
    expect(
      await screen.findByRole("heading", {
        name: "Couldn't reach your workspace",
      }),
    ).toBeInTheDocument();
    expect(document.querySelector(".oa-rec-detail")).not.toBeInTheDocument();
  });

  it("failed tab: Tab Failed card; retry and close go to that tab, and other tabs stay usable", async () => {
    const { bridge, change } = makeBridge({
      status: SIGNED_IN,
      tabs: TAB_FAILED,
    });
    render(<DesktopApp bridge={bridge} />);

    expect(
      await screen.findByRole("heading", { name: "This tab couldn't load" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: "Load failed" }),
    ).toBeInTheDocument();
    expect(screen.getByText(TAB_ERROR.url)).toHaveClass("oa-rec-url");
    expect(screen.getByText(TAB_ERROR.code)).toHaveClass("oa-rec-code");
    // The design draws neither on this card.
    expect(
      screen.queryByRole("button", { name: "Open in browser" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Switch workspace" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(bridge.tabs.retry).toHaveBeenCalledWith("t1");
    expect(await screen.findByRole("status")).toHaveTextContent(
      `Still couldn't reach ${HOST} (checked just now).`,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(bridge.tabs.close).toHaveBeenCalledWith("t1");

    fireEvent.click(screen.getByRole("button", { name: "Q4 Investor Deck" }));
    expect(bridge.tabs.activate).toHaveBeenCalledWith("t2");
    change({ tabs: { ...TAB_FAILED, activeTabId: "t2" } });
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "This tab couldn't load" }),
      ).not.toBeInTheDocument();
    });
    expect(
      document.querySelector("[data-oa-webview-slot]"),
    ).toBeInTheDocument();

    // Back on the failed tab the old banner is gone: nothing was checked "just now".
    change({ tabs: TAB_FAILED });
    expect(
      await screen.findByRole("heading", { name: "This tab couldn't load" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("failed tab: a retry that loads the tab shows no banner", async () => {
    const { bridge } = makeBridge({
      status: SIGNED_IN,
      tabs: TAB_FAILED,
      tabsRetry: async () => ({ ok: true }),
    });
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridge.auth.status).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("expired: Session Expired card; Sign in again starts the browser sign-in for the saved workspace and Cancel lands on Sign In", async () => {
    const { bridge } = makeBridge({ status: EXPIRED });
    render(<DesktopApp bridge={bridge} />);

    expect(
      await screen.findByRole("heading", { name: "Your session expired" }),
    ).toBeInTheDocument();
    expect(screen.getByText(ORIGIN)).toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Workspace name or website/i),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(bridge.auth.startSignIn).toHaveBeenCalledWith(ORIGIN);
    expect(await screen.findByText(/Finish signing in/)).toBeInTheDocument();
    expect(
      screen.getByText(/Sign in to acme.open-artifacts.app/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(bridge.auth.cancelSignIn).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Try again"));
    expect(
      await screen.findByLabelText(/Workspace name or website/i),
    ).toHaveValue("acme");
    expect(
      screen.queryByRole("heading", { name: "Your session expired" }),
    ).not.toBeInTheDocument();
    expect(bridge.auth.signOut).not.toHaveBeenCalled();
  });

  it("expired: Switch workspace signs out and opens Sign In with the address kept", async () => {
    const { bridge } = makeBridge({ status: EXPIRED });
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Switch workspace" }),
    );
    expect(bridge.auth.signOut).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByLabelText(/Workspace name or website/i),
    ).toHaveValue("acme");
    expect(screen.getByText("Sign in to your workspace")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Your session expired" }),
    ).not.toBeInTheDocument();
    expect(bridge.auth.startSignIn).not.toHaveBeenCalled();
  });

  it("keychain unavailable: a failed retry that needs a relaunch shows the banner beside the quit-and-reopen line, and success opens the workspace", async () => {
    const { bridge, change } = makeBridge({
      status: KEYCHAIN,
      // What the main process answers while the keychain stays unavailable.
      authRetry: async () => ({ ok: false, needsRelaunch: true }),
    });
    render(<DesktopApp bridge={bridge} />);

    expect(
      await screen.findByRole("heading", {
        name: "macOS Keychain is unavailable",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Workspace name or website/i),
    ).not.toBeInTheDocument();
    expect(cardButtons()).toEqual(["Try again"]);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(bridge.auth.retry).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "macOS Keychain still returned an access error (checked just now).",
    );
    expect(
      screen.getByText(
        "If retrying still fails, quit and reopen Open Artifacts after unlocking.",
      ),
    ).toBeInTheDocument();

    change({ status: SIGNED_IN });
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", {
          name: "macOS Keychain is unavailable",
        }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByText("Synced")).toBeInTheDocument();
  });

  it("keychain unavailable: a relaunch flag counts as a failed retry whatever else the answer says", async () => {
    const { bridge } = makeBridge({
      status: KEYCHAIN,
      authRetry: async () => ({ ok: true, needsRelaunch: true }),
    });
    render(<DesktopApp bridge={bridge} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "macOS Keychain still returned an access error (checked just now).",
    );
  });

  it("no retry call on the bridge: no Try again button", async () => {
    const { bridge } = makeBridge({ status: UNREACHABLE, tabs: HOME_FAILED });
    const withoutRetry = {
      ...bridge,
      auth: { ...bridge.auth, retry: undefined },
    } as ChromeDesktopApi;
    render(<DesktopApp bridge={withoutRetry} />);
    expect(
      await screen.findByRole("heading", {
        name: "Couldn't reach your workspace",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["no issue", SIGNED_OUT],
    ["an issue it does not know", { ...SIGNED_OUT, issue: "something_new" }],
  ])("signed out with %s stays on Sign In", async (_name, status) => {
    const { bridge } = makeBridge({ status });
    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => {
      expect(screen.getByLabelText(/Workspace name or website/i)).toHaveValue(
        "acme",
      );
    });
    expect(screen.getByText("Sign in to your workspace")).toBeInTheDocument();
    expect(document.querySelector(".oa-rec-top-row")).not.toBeInTheDocument();
    expect(bridge.tabs.list).not.toHaveBeenCalled();
  });
});
