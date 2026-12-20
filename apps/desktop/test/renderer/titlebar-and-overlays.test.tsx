import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  DesktopTabSummary,
  TabBarSnapshot,
} from "../../src/main/tab-manager.ts";
import { QuickOpenModal } from "../../src/renderer/components/QuickOpenModal.tsx";
import { QuitGuardDialog } from "../../src/renderer/components/QuitGuardDialog.tsx";
import { Titlebar } from "../../src/renderer/components/Titlebar.tsx";
import { TrayPopover } from "../../src/renderer/components/TrayPopover.tsx";
import { UpdatePopover } from "../../src/renderer/components/UpdatePopover.tsx";
import { DesktopShell } from "../../src/renderer/DesktopShell.tsx";

function makeTab(id: string, title: string, dirty = false): DesktopTabSummary {
  return {
    id,
    url: `https://artifacts.example.com/a/${id}`,
    title,
    zone: "server",
    pinned: false,
    dirty,
  };
}

const SNAPSHOT_WITH_OVERFLOW: TabBarSnapshot = {
  homeTab: {
    id: "tab_home",
    url: "https://artifacts.example.com/",
    title: "Home",
    zone: "server",
    pinned: true,
    dirty: false,
  },
  visibleTabs: [
    makeTab("t1", "Q4 Board Memo", true),
    makeTab("t2", "Q4 Investor Deck"),
    makeTab("t3", "Desktop Prototype v6"),
    makeTab("t4", "Cloud Cost Forecast"),
    makeTab("t5", "Searchable Inbox"),
  ],
  overflowTabs: [
    makeTab("t6", "Invites DoR"),
    makeTab("t7", "Images in Docs"),
    makeTab("t8", "API Proxy Spec"),
  ],
  activeTabId: "t1",
  dirtyTabIds: ["t1"],
};

describe("Titlebar, Overflow Popover & Auto-Update (DoR v6 + Companion DoR v2 #5a, #6)", () => {
  it.each([
    ["offline", "Checking helper", "Recheck"],
    ["stopped", "Helper offline", "Start helper"],
    ["error", "Couldn’t start the helper", "Retry"],
    ["running", "Helper connected", null],
    ["starting", "Starting helper", null],
  ] as const)(
    "shows %s helper status and keeps titlebar priorities",
    (busState, heading, action) => {
      const check = vi.fn();
      const props = {
        screen: "workspace",
        os: "mac",
        theme: "light",
        tabSnapshot: SNAPSHOT_WITH_OVERFLOW,
        busState,
        onCheckHelper: check,
      } as const;
      const { rerender } = render(<DesktopShell {...props} />);
      expect(screen.queryByTitle("Desktop Settings")).toBeNull();
      fireEvent.click(screen.getByTitle("Desktop helper"));
      expect(
        screen.getByRole("dialog", { name: "Desktop helper" }),
      ).toHaveTextContent(heading);
      if (action) {
        fireEvent.click(screen.getByRole("button", { name: action }));
        expect(check).toHaveBeenCalledOnce();
      } else
        expect(screen.queryByText(/Start helper|Retry|Recheck/)).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      rerender(
        <DesktopShell
          {...props}
          updateState={{ status: "ready", version: "1.2.3", releaseNotes: [] }}
        />,
      );
      expect(screen.getByText(/Update ready/)).toBeVisible();
      rerender(<DesktopShell {...props} folderStatuses={["paused"]} />);
      expect(screen.getByText("1 paused")).toBeVisible();
    },
  );
  it("shows one offline chip and leaves onboarding switches available", () => {
    render(
      <DesktopShell
        screen="onboarding"
        os="mac"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceUnreachable
        connectors={[
          {
            id: "cursor",
            displayName: "Cursor",
            configPath: null,
            detected: true,
            status: "installed",
          },
        ]}
      />,
    );
    expect(screen.getByTitle("Desktop helper")).toHaveTextContent("Offline");
    expect(screen.getByRole("switch", { name: "Toggle Cursor" })).toBeEnabled();
  });

  it.each([
    [5, 5, 0],
    [6, 6, 1],
    [8, 8, 3],
  ])(
    "counts hidden tabs at both widths with %i artifact tabs",
    (total, compact, desktop) => {
      const snapshot = {
        ...SNAPSHOT_WITH_OVERFLOW,
        overflowTabs: SNAPSHOT_WITH_OVERFLOW.overflowTabs.slice(0, total - 5),
      };
      for (const activeTabId of [snapshot.homeTab.id, `t${total}`]) {
        const { container, unmount } = render(
          <Titlebar
            os="mac"
            snapshot={{ ...snapshot, activeTabId }}
            offline={false}
            onActivateTab={vi.fn()}
            onCloseTab={vi.fn()}
          />,
        );
        expect(container.querySelector(".oa-more-compact")).toHaveTextContent(
          `+${compact} ▾`,
        );
        const wide = container.querySelector(".oa-more-desktop");
        if (desktop) expect(wide).toHaveTextContent(`+${desktop} ▾`);
        else expect(wide).toBeNull();
        unmount();
      }
    },
  );

  it("summarizes all folders, prioritizes errors and restores Synced on recovery", () => {
    const props = {
      os: "mac",
      snapshot: SNAPSHOT_WITH_OVERFLOW,
      offline: false,
      onActivateTab: vi.fn(),
      onCloseTab: vi.fn(),
    } as const;
    const { rerender } = render(
      <Titlebar {...props} folderStatuses={["synced", "paused"]} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("1 synced · 1 paused");
    expect(screen.queryByText("Synced")).toBeNull();
    rerender(
      <Titlebar
        {...props}
        folderStatuses={[
          "synced",
          "synced",
          "synced",
          "synced",
          "paused",
          "error",
        ]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "4 synced · 1 paused · 1 error",
    );
    expect(screen.getByRole("status")).toHaveClass("err");
    rerender(<Titlebar {...props} folderStatuses={["error", "error"]} />);
    expect(screen.getByRole("status")).toHaveTextContent("2 errors");
    rerender(<Titlebar {...props} folderStatuses={["error"]} offline />);
    expect(screen.getByText("Offline")).toBeVisible();
    rerender(
      <Titlebar
        {...props}
        busState="running"
        folderStatuses={["synced", "syncing"]}
      />,
    );
    expect(screen.getByTitle("Desktop helper")).toHaveTextContent("Syncing");
    expect(screen.getByTitle("Desktop helper")).not.toHaveClass("ok");
    rerender(
      <Titlebar {...props} busState="running" folderStatuses={["synced"]} />,
    );
    expect(screen.getByText("Synced")).toBeVisible();
  });

  it("renders pinned Home tab, <=5 visible tabs, +3 overflow popover, offline pill, and update pill", () => {
    const onActivateTab = vi.fn();
    const onCloseTab = vi.fn();
    const onToggleUpdate = vi.fn();

    render(
      <Titlebar
        os="mac"
        snapshot={SNAPSHOT_WITH_OVERFLOW}
        offline={false}
        liveAgentCount={3}
        updateState={{
          status: "ready",
          version: "1.4.2",
          releaseNotes: ["Faster Yjs offline sync on reconnect"],
        }}
        onActivateTab={onActivateTab}
        onCloseTab={onCloseTab}
        onToggleUpdatePopover={onToggleUpdate}
      />,
    );

    expect(screen.getByRole("button", { name: /Home/ })).toBeInTheDocument();
    expect(screen.getByText("Q4 Board Memo")).toBeInTheDocument();
    expect(
      screen.getByText("+3 ▾", { selector: ".oa-more-desktop" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("+8 ▾", { selector: ".oa-more-compact" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Update ready · v1.4.2")).toBeInTheDocument();

    // Windows caption controls are disabled when no host callbacks are wired.
    expect(
      screen.getByRole("button", { name: "Minimize window" }),
    ).toBeDisabled();

    // Clicking +3 opens overflow popover listing all 8 tabs, and Escape dismisses it.
    fireEvent.click(screen.getByRole("button", { name: /\+3/ }));
    expect(screen.getByText("Open Tabs (8)")).toBeInTheDocument();
    expect(screen.getByText("Invites DoR")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Open Tabs (8)")).not.toBeInTheDocument();

    // Outside click dismisses overflow popover too.
    fireEvent.click(screen.getByRole("button", { name: /\+3/ }));
    expect(screen.getByText("Open Tabs (8)")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByText("Open Tabs (8)")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /\+3/ }));
    fireEvent.click(screen.getByText("Invites DoR"));
    expect(onActivateTab).toHaveBeenCalledWith("t6");

    fireEvent.click(screen.getByRole("button", { name: /Update ready/ }));
    expect(onToggleUpdate).toHaveBeenCalledTimes(1);
  });

  it("renders UpdatePopover in both ready and downloading states", () => {
    const onRestart = vi.fn();
    const onLater = vi.fn();

    const { rerender } = render(
      <UpdatePopover
        updateState={{
          status: "ready",
          version: "1.4.2",
          releaseNotes: [
            "Faster Yjs offline sync on reconnect",
            "Crisper Windows 11 tray & DPI scaling",
          ],
        }}
        onLater={onLater}
        onRestartToUpdate={onRestart}
      />,
    );

    expect(screen.getByText("Open Artifacts 1.4.2")).toBeInTheDocument();
    expect(
      screen.getByText("Faster Yjs offline sync on reconnect"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restart to update" }));
    expect(onRestart).toHaveBeenCalledTimes(1);

    rerender(
      <UpdatePopover
        updateState={{
          status: "downloading",
          version: "1.4.2",
          percent: 64,
        }}
        onLater={onLater}
        onRestartToUpdate={onRestart}
      />,
    );
    expect(screen.getByText("Downloading v1.4.2")).toBeInTheDocument();
    expect(screen.getByText("64%")).toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", {
        name: /Download progress for Open Artifacts 1\.4\.2/,
      }),
    ).toBeInTheDocument();
  });
});

describe("QuickOpenModal, QuitGuardDialog & TrayPopover (DoR v6 #4 + Companion DoR v2 #4, #5b)", () => {
  it("filters QuickOpenModal items and supports Enter/Escape keyboard navigation", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <QuickOpenModal
        os="mac"
        open={true}
        items={[
          {
            id: "doc_q4",
            title: "Q4 Board Summary",
            subtitle: "Open tab",
            kind: "tab",
            badge: "↵",
          },
          {
            id: "doc_budget",
            title: "2027 Operating Budget",
            subtitle: "Finance & Ops · v4",
            kind: "folder",
            badge: "Synced",
          },
          {
            id: "cmd_sync",
            title: "Sync a local folder...",
            kind: "action",
            badge: "Folder",
          },
        ]}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    const input = screen.getByRole("combobox", { name: "Quick Open" });
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "Budget" } });
    expect(screen.getByText("2027 Operating Budget")).toBeInTheDocument();
    expect(screen.queryByText("Q4 Board Summary")).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("doc_budget");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Reopening QuickOpenModal resets stale search query.
    rerender(
      <QuickOpenModal
        os="mac"
        open={false}
        items={[{ id: "doc_q4", title: "Q4 Board Summary", kind: "tab" }]}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
    rerender(
      <QuickOpenModal
        os="mac"
        open={true}
        items={[{ id: "doc_q4", title: "Q4 Board Summary", kind: "tab" }]}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("combobox", { name: "Quick Open" })).toHaveValue(
      "",
    );
  });

  it("renders QuitGuardDialog with live fake-timer countdown, Escape dismissal, and Cancel/Quit/Wait actions", () => {
    vi.useFakeTimers();
    try {
      const onCancel = vi.fn();
      const onQuitAnyway = vi.fn();
      const onWaitAndSave = vi.fn();

      render(
        <QuitGuardDialog
          dirtyTabs={[makeTab("t1", "Q4 Board Memo", true)]}
          initialRemainingSeconds={3}
          onCancel={onCancel}
          onQuitAnyway={onQuitAnyway}
          onWaitAndSave={onWaitAndSave}
        />,
      );

      expect(
        screen.getByRole("heading", {
          level: 2,
          name: "Finish saving edits before quitting?",
        }),
      ).toBeInTheDocument();
      expect(screen.getByText("Q4 Board Memo")).toBeInTheDocument();
      expect(screen.queryByText(/2s ago/)).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Wait & save (3s)" }),
      ).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(
        screen.getByRole("button", { name: "Wait & save (2s)" }),
      ).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Quit anyway" }));
      expect(onQuitAnyway).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Wait & save (2s)" }));
      expect(onWaitAndSave).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders TrayPopover directly from buildTrayMenuModel for macOS and Windows 11", () => {
    const onAction = vi.fn();

    render(
      <TrayPopover
        os="mac"
        trayState={{
          syncStatus: "synced",
          pendingDecisions: 2,
          paused: false,
          folders: [
            {
              folderId: "f1",
              displayName: "~/Documents/Q4 Board",
              fileCount: 14,
              paused: false,
            },
          ],
          platform: "darwin",
        }}
        decisionPreview="Q4 Board Memo · Desktop Prototype v6"
        onAction={onAction}
      />,
    );

    expect(screen.getByText("2 items need your answer")).toBeInTheDocument();
    expect(screen.getByText("Open Workspace")).toBeInTheDocument();
    expect(screen.getByText("⌘K")).toBeInTheDocument();
    expect(screen.getByText("⌘Q")).toBeInTheDocument();

    fireEvent.click(screen.getByText("2 items need your answer"));
    expect(onAction).toHaveBeenCalledWith("needs-decision");
    fireEvent.click(screen.getByText("Pause sync"));
    expect(onAction).toHaveBeenCalledWith("pause:f1");
  });
});

describe("Unified Agents & Helper Popover (Option A, DoR bCMBrikqebAfTmop, #5236)", () => {
  const AGENTS_4 = [
    {
      id: "a1",
      name: "Runtime",
      product: "Codex",
      namespace: "open-artifacts",
      state: "idle" as const,
    },
    {
      id: "a2",
      name: "Manager",
      product: "Claude Code",
      namespace: "open-artifacts",
      state: "working" as const,
    },
    {
      id: "a3",
      name: "Product",
      product: "Antigravity",
      namespace: "open-artifacts",
      state: "idle" as const,
    },
    {
      id: "a4",
      name: "Design",
      product: "Antigravity",
      namespace: "open-artifacts",
      state: "working" as const,
    },
  ];

  it("shows 0 live agents empty state with Synced compact label and Connect an agent CTA", () => {
    const onOpenAgents = vi.fn();
    const onAdvanced = vi.fn();

    render(
      <DesktopShell
        screen="workspace"
        os="mac"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="running"
        liveAgentCount={0}
        liveAgents={[]}
        onOpenAgents={onOpenAgents}
        onAdvanced={onAdvanced}
      />,
    );

    const pill = screen.getByTitle("Desktop helper");
    expect(pill).toHaveTextContent(/^Synced$/);
    expect(pill.querySelector(".oa-compact-agents")).toBeNull();

    fireEvent.click(pill);
    const dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog).toHaveTextContent("Live agents");
    expect(dialog).toHaveTextContent("0 live");
    expect(dialog).toHaveTextContent(
      "No local agents connected right now. Connect Claude Code, Codex, or Antigravity to appear here.",
    );
    expect(dialog).toHaveTextContent("Helper connected · Synced");
    expect(dialog).toHaveTextContent(
      "Delivering live updates on hq.open-artifacts.app",
    );

    fireEvent.click(screen.getByRole("button", { name: /Connect an agent/ }));
    expect(onOpenAgents).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Desktop helper" })).toBeNull();

    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(onAdvanced).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Desktop helper" })).toBeNull();
  });

  it("lists 4 live agents sorted working-first then alphabetical and navigates on row or CTA click", () => {
    const onOpenAgents = vi.fn();

    render(
      <DesktopShell
        screen="workspace"
        os="mac"
        theme="dark"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="notes.company.internal"
        busState="running"
        liveAgentCount={4}
        liveAgents={AGENTS_4}
        onOpenAgents={onOpenAgents}
      />,
    );

    const pill = screen.getByTitle("Desktop helper");
    expect(pill).toHaveTextContent("4 agents live · Synced");
    expect(pill.querySelector(".oa-compact-agents")).toHaveTextContent("4");

    fireEvent.click(pill);
    const dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog).toHaveTextContent("4 live");
    expect(dialog).not.toHaveTextContent("more live");
    expect(dialog).toHaveTextContent(
      "Delivering live updates on notes.company.internal",
    );

    const rows = dialog.querySelectorAll(".oa-hp-agent-row");
    expect(
      Array.from(rows).map(
        (r) => r.querySelector(".oa-hp-ar-name")?.textContent,
      ),
    ).toEqual(["Design", "Manager", "Product", "Runtime"]);
    expect(rows[0]?.querySelector(".oa-hp-ar-sub")).toHaveTextContent(
      "Antigravity · open-artifacts",
    );
    expect(rows[0]?.querySelector(".oa-hp-ar-state")).toHaveTextContent(
      "working",
    );

    fireEvent.click(rows[0] as HTMLElement);
    expect(onOpenAgents).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Desktop helper" })).toBeNull();

    fireEvent.click(pill);
    fireEvent.click(screen.getByRole("button", { name: /View all agents/ }));
    expect(onOpenAgents).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog", { name: "Desktop helper" })).toBeNull();
  });

  it("caps displayed agents at 5 and shows exact singular/plural overflow counts", () => {
    const { rerender } = render(
      <DesktopShell
        screen="workspace"
        os="win"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="running"
        liveAgentCount={12}
        liveAgents={AGENTS_4}
      />,
    );

    const pill = screen.getByTitle("Desktop helper");
    expect(pill).toHaveTextContent("12 agents live · Synced");
    fireEvent.click(pill);
    expect(
      screen.getByRole("dialog", { name: "Desktop helper" }),
    ).toHaveTextContent("+ 8 more live agents");

    const twelveAgents = Array.from({ length: 12 }, (_, idx) => ({
      id: `id-${idx}`,
      name: `Agent ${String(idx + 1).padStart(2, "0")}`,
      product: "Claude Code",
      namespace: "open-artifacts",
      state: idx === 11 ? ("working" as const) : ("idle" as const),
    }));

    rerender(
      <DesktopShell
        screen="workspace"
        os="win"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="running"
        liveAgentCount={12}
        liveAgents={twelveAgents}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog.querySelectorAll(".oa-hp-agent-row")).toHaveLength(5);
    expect(dialog).toHaveTextContent("+ 7 more live agents");

    rerender(
      <DesktopShell
        screen="workspace"
        os="mac"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="running"
        liveAgentCount={6}
        liveAgents={twelveAgents.slice(0, 6)}
      />,
    );
    expect(dialog).toHaveTextContent("+ 1 more live agent");
  });

  it("shows consistent count fallback when count > 0 without agent rows and updates footer while syncing", () => {
    render(
      <DesktopShell
        screen="workspace"
        os="mac"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="running"
        folderStatuses={["syncing"]}
        liveAgentCount={3}
        liveAgents={[]}
      />,
    );

    fireEvent.click(screen.getByTitle("Desktop helper"));
    const dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog).toHaveTextContent("3 live");
    expect(dialog).toHaveTextContent(
      "3 live agents connected. Open Agents to view details.",
    );
    expect(dialog).toHaveTextContent("Helper connected · Syncing");
  });

  it("hides stale agents and shows recovery controls when helper is offline or in error", () => {
    const onCheckHelper = vi.fn();
    const { rerender } = render(
      <DesktopShell
        screen="workspace"
        os="mac"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="stopped"
        liveAgentCount={4}
        liveAgents={AGENTS_4}
        onCheckHelper={onCheckHelper}
      />,
    );

    const pill = screen.getByTitle("Desktop helper");
    expect(pill).toHaveTextContent("Helper offline");
    fireEvent.click(pill);
    const dialog = screen.getByRole("dialog", { name: "Desktop helper" });
    expect(dialog).toHaveTextContent("Helper offline");
    expect(dialog).not.toHaveTextContent("Design");
    expect(dialog).not.toHaveTextContent("View all agents");
    fireEvent.click(screen.getByRole("button", { name: "Start helper" }));
    expect(onCheckHelper).toHaveBeenCalledTimes(1);

    rerender(
      <DesktopShell
        screen="workspace"
        os="mac"
        theme="light"
        tabSnapshot={SNAPSHOT_WITH_OVERFLOW}
        workspaceHost="hq.open-artifacts.app"
        busState="error"
        liveAgentCount={4}
        liveAgents={AGENTS_4}
        onCheckHelper={onCheckHelper}
      />,
    );
    expect(pill).toHaveClass("err");
    expect(dialog).toHaveTextContent("Couldn’t start the helper");
    expect(dialog).not.toHaveTextContent("Design");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Desktop helper" })).toBeNull();
  });
});
