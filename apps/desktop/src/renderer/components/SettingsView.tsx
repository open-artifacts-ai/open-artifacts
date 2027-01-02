import type { DesktopSettingsSection, ThemePreference } from "@oa/desktop-core";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChromeDesktopApi } from "../../preload/chrome-bridge.ts";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { BusState, SyncedFolderState } from "../types.ts";
import {
  formatSavedWorkspaceInput,
  resolveWorkspaceAddress,
} from "../workspace-address.ts";
import { type InstanceUiFolder, workspaceMonogram } from "./InstancesUi.tsx";
import { SoloShell, type SoloShellProps } from "./SoloShell.tsx";
import "./settings.css";

// The only opener is the app://desktop chrome window. Keep React state and
// the bridge here. Older dashboards and non-workspace tabs use the standalone
// settings frame below.
export interface SettingsPortalOptions {
  section?: DesktopSettingsSection;
  onRedesign?: (redesign: boolean) => void;
}

function parseDesktopPortalResult(result: unknown): {
  docked: boolean;
  redesign: boolean;
} {
  if (result === true) return { docked: true, redesign: false };
  if (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    (result as { ok?: unknown }).ok === true
  ) {
    return {
      docked: true,
      redesign:
        "redesign" in result &&
        (result as { redesign?: unknown }).redesign === true,
    };
  }
  return { docked: false, redesign: false };
}

export function useSettingsPortal(
  settings: ChromeDesktopApi["app"]["settings"],
  enabled: boolean,
  theme: string,
  opts?: SettingsPortalOptions,
) {
  // Undefined while connecting, null if this tab needs the standalone frame.
  const [target, setTarget] = useState<HTMLElement | null>();
  const onRedesignRef = useRef(opts?.onRedesign);
  onRedesignRef.current = opts?.onRedesign;
  const sectionRef = useRef(opts?.section);
  sectionRef.current = opts?.section;
  useEffect(() => {
    if (!enabled || !settings || location.protocol !== "app:") {
      onRedesignRef.current?.(false);
      return;
    }
    let active = true;
    let child: Window | null = null;
    const initialSection = sectionRef.current;
    void (
      initialSection ? settings("desktop", initialSection) : settings("desktop")
    )
      .then((res) => {
        if (!active) return;
        const { docked, redesign } = parseDesktopPortalResult(res);
        if (!docked) {
          onRedesignRef.current?.(false);
          setTarget(null);
          return;
        }
        onRedesignRef.current?.(redesign);
        child = window.open("about:blank", "oa-native-settings");
        if (!child) throw new Error();
        const doc = child.document;
        // Packaged builds link stylesheets. The dev server injects <style>
        // tags instead. Copy both, in document order, so they render alike.
        for (const source of document.querySelectorAll<
          HTMLLinkElement | HTMLStyleElement
        >('link[rel="stylesheet"], style')) {
          if (source instanceof HTMLLinkElement) {
            const link = doc.createElement("link");
            link.rel = "stylesheet";
            link.href = source.href;
            doc.head.append(link);
          } else {
            const style = doc.createElement("style");
            style.textContent = source.textContent;
            doc.head.append(style);
          }
        }
        doc.body.className = "settings-slot";
        setTarget(doc.body);
      })
      .catch(() => {
        if (active) {
          child?.close();
          onRedesignRef.current?.(false);
          setTarget(null);
          void settings("dismiss").catch(() => {});
        }
      });
    return () => {
      active = false;
      child?.close();
      onRedesignRef.current?.(false);
      setTarget(undefined);
      void settings("dismiss").catch(() => {});
    };
  }, [enabled, settings]);
  // Synchronize active section and live redesign mode whenever section changes while docked.
  useEffect(() => {
    if (!target || !enabled || !settings || !opts?.section) return;
    let active = true;
    void settings("desktop", opts.section)
      .then((res) => {
        if (!active) return;
        const { docked, redesign } = parseDesktopPortalResult(res);
        if (docked) onRedesignRef.current?.(redesign);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [target, enabled, settings, opts?.section]);
  // Both, so tokens and native scrollbars agree. Re-runs on every change.
  useEffect(() => {
    if (!target) return;
    const root = target.ownerDocument.documentElement;
    const resolved = theme === "dark" ? "dark" : "light";
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
  }, [target, theme]);
  return enabled && settings && location.protocol === "app:" ? target : null;
}

function revealSection(tab: HTMLButtonElement | null) {
  const bar = tab?.parentElement;
  if (!tab || !bar) return;
  const left =
    tab.getBoundingClientRect().left - bar.getBoundingClientRect().left;
  if (left < 0 || left + tab.offsetWidth > bar.clientWidth)
    bar.scrollLeft += left;
}

const sections = {
  instances: "Instances",
  apps: "AI apps",
  folders: "Synced folders",
  startup: "Startup & tray",
  update: "Updates",
  advanced: "Advanced",
};
export type Section = keyof typeof sections | "workspaces" | "app-updates";
const storageKey = "oa.desktop.section";
function lastSection(): Section {
  try {
    const value = localStorage.getItem(storageKey);
    if (value && Object.hasOwn(sections, value)) return value as Section;
  } catch {}
  return "apps";
}

/** #6175: Normalize any Desktop settings section into one of the 4 redesigned sidebar items. */
export function toRedesignDesktopSection(
  section: Section | undefined,
  localSync: boolean,
): DesktopSettingsSection {
  const effective = section ?? lastSection();
  if (effective === "folders") return localSync ? "folders" : "apps";
  if (effective === "workspaces" || effective === "instances")
    return "workspaces";
  if (
    effective === "app-updates" ||
    effective === "startup" ||
    effective === "update" ||
    effective === "advanced"
  )
    return "app-updates";
  return "apps";
}

function Row({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="chunk">
      <div className="grow">
        <strong>{title}</strong>
        <div className="sub">{description}</div>
      </div>
      <div className="actions">{children}</div>
    </div>
  );
}

const THEME_CHOICES = ["system", "light", "dark"] as const;
const THEME_LABELS: Record<ThemePreference, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

function AppearanceIcon({ choice }: { choice: ThemePreference }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {choice === "system" ? (
        <>
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M12 17v4M8 21h8" />
        </>
      ) : choice === "light" ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2m-7.07-17.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41m12.73-12.73-1.41 1.41" />
        </>
      ) : (
        <path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" />
      )}
    </svg>
  );
}

interface Preferences {
  tray: boolean | null;
  login: boolean | null;
  themePreference?: ThemePreference;
  bin: string;
  packaged: boolean;
  system: string;
  version: string;
}
export interface SettingsProps
  extends Pick<
    SoloShellProps,
    "os" | "theme" | "onWindowClose" | "onWindowMinimize" | "onWindowMaximize"
  > {
  themePreference?: ThemePreference;
  updateDetail?: string;
  portal?: HTMLElement;
  origin: string;
  offline: boolean;
  section?: Section;
  /** #6175: hide the inner horizontal Desktop tab strip when the redesigned dashboard sidebar owns Desktop section navigation. */
  hideSectionTabs?: boolean;
  /** Live local helper / bus status surfaced inside Startup & tray in the redesigned App & Updates view. */
  helperState?: BusState;
  select: (section: Section) => void;
  apps: React.ReactNode;
  onHelper: () => void;
  localSync: boolean;
  folders: readonly SyncedFolderState[];
  onRefresh: () => Promise<void>;
  onPickFolder: () => void;
  bridge: ChromeDesktopApi;
  switching: boolean;
  waiting: boolean;
  error?: string | null;
  onSwitch: () => void;
  onCancel: () => void;
  onStart: (origin: string) => void;
  onExit: () => void;
  onSignOut: () => void;
  hostedBaseDomain?: string;
  instancesSection?: React.ReactNode;
  multiFolders?: readonly InstanceUiFolder[];
  folderError?: string;
  onPickMultiFolder?: () => void;
  onRetryMultiFolder?: (instanceId: string, folderId: string) => void;
  onPauseMultiFolder?: (
    instanceId: string,
    folderId: string,
  ) => void | Promise<void>;
  onResumeMultiFolder?: (
    instanceId: string,
    folderId: string,
  ) => void | Promise<void>;
  connectorAccessSection?: React.ReactNode;
  contextBootstrapEnabled?: boolean;
  onImportMemories?: () => void;
}
export function SettingsView({
  themePreference,
  updateDetail,
  portal,
  origin,
  section,
  hideSectionTabs = false,
  helperState,
  select,
  apps,
  onHelper,
  localSync,
  folders,
  onRefresh,
  onPickFolder,
  offline,
  bridge,
  switching,
  waiting,
  error,
  onSwitch,
  onCancel,
  onStart,
  onExit,
  onSignOut,
  hostedBaseDomain,
  instancesSection,
  multiFolders,
  folderError,
  onPickMultiFolder,
  onRetryMultiFolder,
  onPauseMultiFolder,
  onResumeMultiFolder,
  connectorAccessSection,
  contextBootstrapEnabled = false,
  onImportMemories,
  ...shell
}: SettingsProps) {
  const current = section ?? lastSection();
  const active: Section = hideSectionTabs
    ? toRedesignDesktopSection(current, localSync)
    : current === "folders" && !localSync
      ? "apps"
      : current === "instances" && !instancesSection
        ? "apps"
        : current;
  useEffect(() => {
    if (!switching && Object.hasOwn(sections, active))
      try {
        localStorage.setItem(storageKey, active);
      } catch {}
  }, [active, switching]);
  const [address, setAddress] = useState("");
  const [prefs, setPrefs] = useState<Preferences>();
  const [appearance, setAppearance] = useState<ThemePreference>(
    themePreference ?? "system",
  );
  const [appearanceFailed, setAppearanceFailed] =
    useState<ThemePreference | null>(null);
  const [appearanceBusy, setAppearanceBusy] = useState(false);
  const appearanceGroup = useRef<HTMLDivElement>(null);
  const appearanceTouched = useRef(false);
  const appearanceSaving = useRef(false);
  const [note, setNote] = useState("");
  const [diagCopied, setDiagCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const host = new URL(origin).host;
  const resolved = resolveWorkspaceAddress(address, hostedBaseDomain);
  const settings = bridge.app.settings;
  useEffect(() => {
    if (themePreference) {
      appearanceTouched.current = true;
      setAppearance(themePreference);
      setAppearanceFailed(null);
    }
  }, [themePreference]);
  useEffect(() => {
    let alive = true;
    void settings?.("read")
      .then((data) => {
        if (!alive) return;
        const next = data as Preferences;
        setPrefs(next);
        if (
          !appearanceTouched.current &&
          (next?.themePreference === "system" ||
            next?.themePreference === "light" ||
            next?.themePreference === "dark")
        ) {
          setAppearance(next.themePreference);
        }
      })
      .catch(() => {
        if (alive) setNote("Could not load preferences.");
      });
    return () => {
      alive = false;
    };
  }, [settings]);
  async function chooseAppearance(next: ThemePreference) {
    if (appearanceSaving.current) return;
    const focusOption = (target: ThemePreference) => {
      appearanceGroup.current
        ?.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
        [THEME_CHOICES.indexOf(target)]?.focus({ preventScroll: true });
    };
    if (next === appearance && !appearanceFailed) {
      focusOption(next);
      return;
    }
    appearanceTouched.current = true;
    appearanceSaving.current = true;
    const previous = appearance;
    setAppearance(next);
    setAppearanceFailed(null);
    setAppearanceBusy(true);
    setNote("");
    focusOption(next);
    try {
      if (!settings) throw new Error("Settings unavailable");
      const updated = (await settings(`theme-${next}`)) as
        | Preferences
        | undefined;
      if (updated) {
        setPrefs(updated);
        const confirmed =
          updated.themePreference === "system" ||
          updated.themePreference === "light" ||
          updated.themePreference === "dark"
            ? updated.themePreference
            : next;
        setAppearance(confirmed);
        if (confirmed !== next) focusOption(confirmed);
      }
    } catch {
      setAppearance(previous);
      setAppearanceFailed(next);
      focusOption(previous);
    } finally {
      appearanceSaving.current = false;
      setAppearanceBusy(false);
    }
  }
  const navigate = useCallback(
    async (action: "profile" | "members" | "return") => {
      try {
        await settings?.(action);
        onExit();
      } catch {
        if (action === "return") onExit();
        else setNote("Could not open settings. Try again.");
      }
    },
    [settings, onExit],
  );
  useEffect(() => {
    function handleEscape(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (switching) onCancel();
        else void navigate("return");
      }
    }
    const host = portal?.ownerDocument.defaultView ?? window;
    host.addEventListener("keydown", handleEscape);
    return () => host.removeEventListener("keydown", handleEscape);
  }, [portal, switching, onCancel, navigate]);
  async function perform(
    action: "login" | "install" | "tray" | "logs" | "copy" | "link" | "updates",
  ) {
    setBusy(true);
    setNote("");
    try {
      if (action === "updates") {
        await bridge.app.checkUpdates();
      } else if (action === "copy" || action === "link") {
        if (!bridge.connectors.copy) throw new Error();
        await bridge.connectors.copy(action === "link" ? "chatgpt" : undefined);
        setNote(
          action === "link" ? "Copied to clipboard" : "MCP config copied.",
        );
      } else {
        if (!settings) throw new Error();
        const next = await settings(action);
        if (next) setPrefs(next as Preferences);
        if (action === "install")
          setNote(`CLI tools installed in ${prefs?.bin}.`);
      }
    } catch {
      setNote(
        action === "install"
          ? "Could not install CLI tools. Check the directory permissions and existing commands."
          : "Could not complete the action. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  const action = (text: string, run: () => void, disabled = false) => (
    <button
      type="button"
      className="btn"
      disabled={busy || disabled}
      onClick={run}
    >
      {text}
    </button>
  );
  const toggle = (id: "login" | "tray", name: string) =>
    prefs?.[id] == null ? (
      <span>Unavailable</span>
    ) : (
      <button
        type="button"
        role="switch"
        aria-label={name}
        aria-checked={prefs[id]}
        className="switch"
        disabled={busy}
        onClick={() => void perform(id)}
      />
    );
  const [expanded, setExpanded] = useState<string>();
  async function changeFolder(
    id: string,
    run: (id: string) => Promise<unknown>,
  ) {
    setBusy(true);
    setNote("");
    try {
      const result = await run(id);
      if (result && typeof result === "object" && "ok" in result && !result.ok)
        throw new Error();
      await onRefresh();
    } catch {
      setNote("Could not update the folder. Try again.");
    } finally {
      setBusy(false);
    }
  }
  async function toggleMultiFolder(folder: InstanceUiFolder) {
    if (!folder.instanceId) return;
    setBusy(true);
    setNote("");
    try {
      if (folder.paused) {
        if (onResumeMultiFolder) {
          await onResumeMultiFolder(folder.instanceId, folder.folderId);
        } else if (bridge.instances?.resumeFolder) {
          const res = await bridge.instances.resumeFolder(
            folder.instanceId,
            folder.folderId,
          );
          if (res && typeof res === "object" && "ok" in res && !res.ok)
            throw new Error();
          await onRefresh();
        }
      } else if (onPauseMultiFolder) {
        await onPauseMultiFolder(folder.instanceId, folder.folderId);
      } else if (bridge.instances?.pauseFolder) {
        const res = await bridge.instances.pauseFolder(
          folder.instanceId,
          folder.folderId,
        );
        if (res && typeof res === "object" && "ok" in res && !res.ok)
          throw new Error();
        await onRefresh();
      }
    } catch {
      setNote("Could not update the folder. Try again.");
    } finally {
      setBusy(false);
    }
  }
  async function copyDiagnostics() {
    setBusy(true);
    setNote("");
    try {
      if (settings) {
        const next = await settings("diagnostics");
        if (next) setPrefs(next as Preferences);
      } else {
        const diagnostics = [
          `App: Open Artifacts Desktop ${prefs?.version ?? "unknown"}`,
          `Platform: ${prefs?.system ?? (shell.os === "mac" ? "macOS" : "Windows")}`,
          `Helper status: ${helperBadge.label} (${helperState ?? "unknown"})`,
          `CLI path: ${prefs?.packaged ? prefs.bin : "not installed (unpackaged)"}`,
          `Workspace: ${host}${offline ? " (offline)" : ""}`,
        ].join("\n");
        const clip =
          portal?.ownerDocument.defaultView?.navigator?.clipboard ??
          navigator.clipboard;
        if (!clip?.writeText) throw new Error();
        await clip.writeText(diagnostics);
      }
      setDiagCopied(true);
      setNote("Diagnostics copied to clipboard.");
    } catch {
      setDiagCopied(false);
      setNote("Could not copy diagnostics. Try again.");
    } finally {
      setBusy(false);
    }
  }
  const useMultiFolders = Boolean(multiFolders);
  const sync = action(
    useMultiFolders ? "Choose folder" : "Sync a folder",
    useMultiFolders && onPickMultiFolder ? onPickMultiFolder : onPickFolder,
  );
  const startupSection = (
    <>
      <h3>Startup &amp; tray</h3>
      <div className="sub">These settings apply to this computer.</div>
      <div className="box">
        <div className="chunk appearance-row">
          <div className="grow">
            <strong>Appearance</strong>
            <div className="sub">
              {appearance === "system"
                ? "Follows your system."
                : "Overrides your system."}{" "}
              Only on this computer.
            </div>
          </div>
          <div
            className="nativePick"
            role="radiogroup"
            aria-label="Appearance"
            aria-busy={appearanceBusy || undefined}
            ref={appearanceGroup}
            onKeyDown={(event) => {
              const index = THEME_CHOICES.indexOf(appearance);
              let next: ThemePreference;
              switch (event.key) {
                case "Home":
                  next = "system";
                  break;
                case "End":
                  next = "dark";
                  break;
                case "ArrowUp":
                case "ArrowLeft":
                  next =
                    THEME_CHOICES[
                      (index + THEME_CHOICES.length - 1) % THEME_CHOICES.length
                    ];
                  break;
                case "ArrowDown":
                case "ArrowRight":
                  next = THEME_CHOICES[(index + 1) % THEME_CHOICES.length];
                  break;
                default:
                  return;
              }
              event.preventDefault();
              void chooseAppearance(next);
            }}
          >
            {THEME_CHOICES.map((choice) => (
              // biome-ignore lint/a11y/useSemanticElements: #4657 Desktop P43 segmented picker uses roving focus buttons matching DoR ptkRGfquFipTixGP.
              <button
                type="button"
                key={choice}
                role="radio"
                aria-checked={appearance === choice}
                tabIndex={appearance === choice ? 0 : -1}
                onClick={() => void chooseAppearance(choice)}
              >
                <AppearanceIcon choice={choice} />
                {THEME_LABELS[choice]}
              </button>
            ))}
          </div>
          {appearanceFailed && (
            <div role="alert" className="warnA">
              Couldn’t save appearance. Your last choice is still active.
              <button
                type="button"
                disabled={appearanceBusy}
                onClick={() => void chooseAppearance(appearanceFailed)}
              >
                Retry
              </button>
            </div>
          )}
        </div>
        <Row
          title="Start Open Artifacts at login"
          description="Keep local folder sync and AI connections ready."
        >
          {toggle("login", "Start at login")}
        </Row>
        <Row
          title={
            "Keep running in the " +
            (shell.os === "mac" ? "menu bar" : "system tray")
          }
          description="Keep syncing when you close the window."
        >
          {toggle("tray", "Keep running")}
        </Row>
      </div>
    </>
  );

  const updatesSection = (
    <>
      <h3>Updates</h3>
      <div className="sub">
        Open Artifacts for {shell.os === "mac" ? "Mac" : "Windows"}
      </div>
      <div className="box">
        <Row
          title={`Version ${prefs?.version ?? "…"}`}
          description={updateDetail ?? "Check for a newer version."}
        >
          {action("Check for updates", () => void perform("updates"))}
        </Row>
      </div>
    </>
  );

  const advancedSection = (
    <>
      <h3>Advanced</h3>
      <div className="sub">Local connections and troubleshooting.</div>
      <div className="box">
        <Row
          title="Desktop helper"
          description={`Delivers live messages and comments for agents on ${host}.`}
        >
          {action("Review status", onHelper)}
        </Row>
        <Row
          title="Workspace"
          description={host + (offline ? " · Offline" : "")}
        >
          {action("Switch workspace", onSwitch)}
          {action("Sign out", onSignOut)}
        </Row>
        <Row title="Diagnostics" description="Check activity on this computer.">
          {action("Show logs", () => void perform("logs"))}
        </Row>
        <Row
          title="Manual setup"
          description="For apps that need a connection link."
        >
          {action("Copy link", () => void perform("link"))}
          {action("Copy MCP config", () => void perform("copy"))}
        </Row>
        <Row
          title="CLI tools"
          description={
            prefs?.packaged
              ? `Install oa and oa-bus in ${prefs.bin}.`
              : "Available in the installed desktop app"
          }
        >
          {action(
            "Install CLI tools",
            () => void perform("install"),
            !prefs?.packaged,
          )}
        </Row>
      </div>
    </>
  );

  const helperBadge: { label: string; tone: "ok" | "warn" | "bad" | "muted" } =
    helperState === "running"
      ? { label: "Healthy", tone: "ok" }
      : helperState === "starting" || helperState === "restarting"
        ? { label: "Starting", tone: "warn" }
        : helperState === "offline"
          ? { label: "Offline", tone: "warn" }
          : helperState === "stopped"
            ? { label: "Stopped", tone: "warn" }
            : helperState === "error"
              ? { label: "Needs attention", tone: "bad" }
              : { label: "Unknown", tone: "muted" };

  const redesignedAppUpdates = (
    <div className="oa-d-app-updates" data-desktop-app-updates="">
      <div className="oa-d-page-head">
        <h1>App &amp; Updates</h1>
        <p>
          Startup preferences, background helper health, command-line tools, and
          diagnostics.
        </p>
      </div>
      <section className="oa-d-card" aria-label="Startup & tray">
        <div className="oa-d-card-head">
          <div className="oa-d-card-head-text">
            <h2>Startup &amp; tray</h2>
            <p>Keep Open Artifacts ready when you click workspace links.</p>
          </div>
        </div>
        <div className="box">
          <Row
            title="Start Open Artifacts at login"
            description="Keep local folder sync and AI connections ready."
          >
            {toggle("login", "Start at login")}
          </Row>
          <Row
            title={
              "Keep running in the " +
              (shell.os === "mac" ? "menu bar" : "system tray")
            }
            description="Keep syncing when you close the window."
          >
            {toggle("tray", "Keep running")}
          </Row>
          <div className="chunk" data-desktop-helper-row="">
            <div className="grow">
              <strong className="oa-d-row-title">
                Local helper status
                <span
                  className={`oa-d-pill ${helperBadge.tone}`}
                  data-desktop-helper-status={helperState ?? "unknown"}
                >
                  {helperBadge.label}
                </span>
              </strong>
              <div className="sub">
                Version {prefs?.version ?? "…"} ·{" "}
                {prefs?.packaged
                  ? `CLI tool path ${prefs.bin}`
                  : `Delivers live messages and comments for agents on ${host}.`}
              </div>
            </div>
            <div className="actions">
              {action(diagCopied ? "Copied" : "Copy diagnostics", () => {
                void copyDiagnostics();
              })}
              {action("Review status", onHelper)}
              {action("Show logs", () => void perform("logs"))}
            </div>
          </div>
        </div>
      </section>
      <section className="oa-d-card" aria-label="Updates">
        <div className="oa-d-card-head">
          <div className="oa-d-card-head-text">
            <h2>Updates</h2>
            <p>
              {updateDetail ??
                `Version ${prefs?.version ?? "…"} · Open Artifacts for ${shell.os === "mac" ? "Mac" : "Windows"}`}
            </p>
          </div>
          {action("Check for updates", () => void perform("updates"))}
        </div>
      </section>
      <section className="oa-d-card" aria-label="Tools & setup">
        <div className="oa-d-card-head">
          <div className="oa-d-card-head-text">
            <h2>Tools &amp; setup</h2>
            <p>Command-line tools and manual connection setup.</p>
          </div>
        </div>
        <div className="box">
          <Row
            title="Manual setup"
            description="For apps that need a connection link."
          >
            {action("Copy link", () => void perform("link"))}
            {action("Copy MCP config", () => void perform("copy"))}
          </Row>
          <Row
            title="CLI tools"
            description={
              prefs?.packaged
                ? `Install oa and oa-bus in ${prefs.bin}.`
                : "Available in the installed desktop app"
            }
          >
            {action(
              "Install CLI tools",
              () => void perform("install"),
              !prefs?.packaged,
            )}
          </Row>
        </div>
      </section>
    </div>
  );

  const folderTile = (
    <span className="oa-d-icon-tile" aria-hidden="true">
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3 6a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z" />
      </svg>
    </span>
  );

  const redesignedFolders = (
    <div className="oa-d-stack" data-desktop-synced-folders="">
      <div className="oa-d-page-head">
        <h1>Synced Folders</h1>
        <p>
          Mirror local directories into workspace folders so local edits appear
          automatically.
        </p>
      </div>
      {folderError && (
        <div role="alert" className="oa-inst-alert">
          {folderError}
        </div>
      )}
      <section className="oa-d-card" aria-label="Active sync pairs">
        <div className="oa-d-card-head">
          <div className="oa-d-card-head-text">
            <h2>Active sync pairs</h2>
            <p>Two-way sync runs quietly through the desktop helper.</p>
          </div>
          <button
            type="button"
            className="oa-d-btn-primary"
            disabled={busy}
            onClick={useMultiFolders ? onPickMultiFolder : onPickFolder}
          >
            Add folder
          </button>
        </div>
        <div className="box">
          {useMultiFolders && multiFolders ? (
            multiFolders.length ? (
              multiFolders.map((folder) => {
                const statusLabel = folder.paused
                  ? "Paused"
                  : folder.status === "error"
                    ? "Error"
                    : folder.status === "pending"
                      ? "Pending"
                      : "Synced";
                const pillTone =
                  folder.status === "error"
                    ? "bad"
                    : folder.paused || folder.status === "pending"
                      ? "warn"
                      : "ok";
                const canToggle = Boolean(
                  folder.instanceId &&
                    (folder.paused
                      ? onResumeMultiFolder || bridge.instances?.resumeFolder
                      : onPauseMultiFolder || bridge.instances?.pauseFolder),
                );
                return (
                  <div
                    key={`${folder.instanceOrigin}:${folder.folderId}`}
                    className="chunk"
                  >
                    {folderTile}
                    <div className="grow">
                      <strong className="oa-d-row-title">
                        {folder.displayName}
                        <span className={`oa-d-pill ${pillTone}`}>
                          {statusLabel}
                        </span>
                      </strong>
                      <div className="sub oa-d-mono">
                        {displayConfigPath(folder.rootPath)} →{" "}
                        {folder.instanceHost}/{folder.displayName}
                      </div>
                    </div>
                    <div className="actions">
                      {canToggle && (
                        <button
                          type="button"
                          className={folder.paused ? "btn" : "oa-d-btn-ghost"}
                          disabled={busy}
                          onClick={() => void toggleMultiFolder(folder)}
                        >
                          {folder.paused ? "Resume" : "Pause"}
                        </button>
                      )}
                      {folder.status === "error" &&
                        folder.instanceId &&
                        onRetryMultiFolder && (
                          <button
                            type="button"
                            className="btn"
                            disabled={busy}
                            onClick={() =>
                              onRetryMultiFolder(
                                folder.instanceId as string,
                                folder.folderId,
                              )
                            }
                          >
                            Retry
                          </button>
                        )}
                    </div>
                  </div>
                );
              })
            ) : (
              <Row
                title="No synced folders"
                description="Choose a folder to keep its files up to date here."
              >
                {action("Choose folder", onPickMultiFolder ?? onPickFolder)}
              </Row>
            )
          ) : folders.length ? (
            folders.map((folder) => {
              const moved =
                folder.errorMessage === "Folder unavailable on this computer";
              const paused = folder.status === "paused";
              const disconnected = !!folder.serverUnreachable || offline;
              const status = moved
                ? "Folder moved"
                : paused
                  ? "Paused"
                  : disconnected
                    ? "Offline"
                    : folder.status[0]?.toUpperCase() + folder.status.slice(1);
              const pillTone =
                moved || folder.status === "error"
                  ? "bad"
                  : paused || disconnected
                    ? "warn"
                    : "ok";
              const run = moved
                ? bridge.folders.locate
                : paused
                  ? bridge.folders.resume
                  : bridge.folders.pause;
              const open = expanded === folder.id;
              return (
                <Fragment key={folder.id}>
                  <div className="chunk">
                    {folderTile}
                    <div className="grow">
                      <strong className="oa-d-row-title">
                        {folder.name}
                        <span className={`oa-d-pill ${pillTone}`}>
                          {status}
                        </span>
                      </strong>
                      <div className="sub oa-d-mono">
                        {displayConfigPath(folder.localPath)} → {host}/
                        {folder.name}
                      </div>
                    </div>
                    <div className="actions">
                      <button
                        type="button"
                        className="btn"
                        disabled={!run || busy || folder.syncOff}
                        onClick={() => run && void changeFolder(folder.id, run)}
                      >
                        {moved ? "Locate folder" : paused ? "Resume" : "Pause"}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        aria-expanded={open}
                        onClick={() =>
                          setExpanded(open ? undefined : folder.id)
                        }
                      >
                        Details
                      </button>
                    </div>
                  </div>
                  {open && (
                    <div className="confirmBar">
                      <strong>{folder.name}</strong>
                      <p className="sub">
                        {status === "Synced"
                          ? "All changes saved."
                          : status === "Offline"
                            ? "Sync resumes when you reconnect."
                            : "You can still read saved copies."}
                      </p>
                    </div>
                  )}
                </Fragment>
              );
            })
          ) : (
            <Row
              title="No synced folders"
              description="Choose a folder to keep its files up to date here."
            >
              {action("Choose folder", onPickFolder)}
            </Row>
          )}
        </div>
      </section>
    </div>
  );

  const title = "Open Artifacts · Switch Workspace";
  if (!switching) {
    const controls = (
      <div className="dsetup">
        {!hideSectionTabs && (
          <nav className="sections" aria-label="Desktop sections">
            {Object.entries(sections).map(
              ([id, label]) =>
                (localSync || id !== "folders") &&
                (instancesSection || id !== "instances") && (
                  <button
                    type="button"
                    key={id}
                    ref={id === active ? revealSection : undefined}
                    aria-pressed={id === active}
                    onClick={() => {
                      select(id as Section);
                      setNote("");
                    }}
                  >
                    {label}
                  </button>
                ),
            )}
          </nav>
        )}
        {(active === "instances" || active === "workspaces") &&
        instancesSection ? (
          instancesSection
        ) : active === "workspaces" ? (
          <div className="oa-d-stack" data-desktop-workspaces="">
            <div className="oa-d-page-head">
              <h1>Workspaces</h1>
              <p>Saved workspace instances connected to this Desktop app.</p>
            </div>
            <section className="oa-d-card" aria-label="Saved instances">
              <div className="oa-d-card-head">
                <div className="oa-d-card-head-text">
                  <h2>Saved instances</h2>
                  <p>
                    Switch between hosted and self-hosted workspaces at any
                    time.
                  </p>
                </div>
                <button
                  type="button"
                  className="oa-d-btn-primary"
                  onClick={onSwitch}
                >
                  Add workspace
                </button>
              </div>
              <div className="box">
                <div className="chunk">
                  <span className="oa-d-ws-tile current" aria-hidden="true">
                    {workspaceMonogram(
                      host === "hq.open-artifacts.app"
                        ? "Open Artifacts HQ"
                        : host,
                    )}
                  </span>
                  <div className="grow">
                    <strong className="oa-d-row-title">
                      {host === "hq.open-artifacts.app"
                        ? "Open Artifacts HQ"
                        : host}
                      <span className="oa-d-pill accent">Current</span>
                    </strong>
                    <div className="sub oa-d-mono">
                      {offline ? `${host} · Offline` : host}
                    </div>
                  </div>
                  <div className="actions">
                    {action("Switch workspace", onSwitch)}
                    {action("Sign out", onSignOut)}
                  </div>
                </div>
              </div>
            </section>
          </div>
        ) : active === "apps" ? (
          hideSectionTabs ? (
            <div className="oa-d-stack" data-desktop-ai-apps="">
              <div className="oa-d-page-head">
                <h1>Desktop AI Apps</h1>
                <p>
                  Detected local coding harnesses on this computer. Connect MCP
                  and memory in one click.
                </p>
              </div>
              {apps}
              {connectorAccessSection && (
                <section className="oa-d-card" aria-label="Instance access">
                  {connectorAccessSection}
                </section>
              )}
              {contextBootstrapEnabled && onImportMemories && (
                <section
                  className="oa-d-card"
                  data-memory-bootstrap-settings-entry=""
                  aria-label="Memory import"
                >
                  <div className="oa-d-card-head">
                    <div className="oa-d-card-head-text">
                      <h2>Memory import</h2>
                      <p>
                        Scan local AI sessions on this computer and review
                        excerpts before sending.
                      </p>
                    </div>
                    {action("Import memories", onImportMemories)}
                  </div>
                </section>
              )}
            </div>
          ) : (
            <>
              {connectorAccessSection}
              {apps}
              {contextBootstrapEnabled && onImportMemories && (
                <div className="box" data-memory-bootstrap-settings-entry="">
                  <Row
                    title="Import memories from conversations"
                    description="Scan local AI sessions on this computer and review excerpts before sending."
                  >
                    {action("Import memories", onImportMemories)}
                  </Row>
                </div>
              )}
            </>
          )
        ) : active === "folders" ? (
          hideSectionTabs ? (
            redesignedFolders
          ) : (
            <>
              <div className="s-head">
                <div className="grow">
                  <h3>Synced folders</h3>
                  <div className="sub">
                    {useMultiFolders
                      ? "Each local folder syncs to one destination."
                      : `Files on this computer that you keep in ${host}.`}
                  </div>
                </div>
                {useMultiFolders
                  ? (multiFolders?.length ?? 0) > 0 && sync
                  : folders.length > 0 && sync}
              </div>
              {folderError && (
                <div role="alert" className="oa-inst-alert">
                  {folderError}
                </div>
              )}
              <div className="box">
                {useMultiFolders && multiFolders ? (
                  multiFolders.length ? (
                    multiFolders.map((folder) => {
                      const statusLabel = folder.paused
                        ? "Paused"
                        : folder.status === "error"
                          ? "Error"
                          : folder.status === "pending"
                            ? "Pending"
                            : "Synced";
                      return (
                        <Row
                          key={`${folder.instanceOrigin}:${folder.folderId}`}
                          title={displayConfigPath(folder.rootPath)}
                          description={`${folder.instanceHost} / ${folder.displayName} · ${statusLabel}`}
                        >
                          {folder.status === "error" &&
                            folder.instanceId &&
                            onRetryMultiFolder && (
                              <button
                                type="button"
                                className="btn"
                                disabled={busy}
                                onClick={() =>
                                  onRetryMultiFolder(
                                    folder.instanceId as string,
                                    folder.folderId,
                                  )
                                }
                              >
                                Retry
                              </button>
                            )}
                        </Row>
                      );
                    })
                  ) : (
                    <Row
                      title="No synced folders"
                      description="Choose a folder to keep its files up to date here."
                    >
                      {action(
                        "Choose folder",
                        onPickMultiFolder ?? onPickFolder,
                      )}
                    </Row>
                  )
                ) : folders.length ? (
                  folders.map((folder) => {
                    const moved =
                      folder.errorMessage ===
                      "Folder unavailable on this computer";
                    const paused = folder.status === "paused";
                    const disconnected = !!folder.serverUnreachable || offline;
                    const status = moved
                      ? "Folder moved"
                      : paused
                        ? "Paused"
                        : disconnected
                          ? "Offline"
                          : folder.status[0]?.toUpperCase() +
                            folder.status.slice(1);
                    const run = moved
                      ? bridge.folders.locate
                      : paused
                        ? bridge.folders.resume
                        : bridge.folders.pause;
                    const open = expanded === folder.id;
                    return (
                      <Fragment key={folder.id}>
                        <Row
                          title={folder.name}
                          description={`${status} · ${displayConfigPath(folder.localPath)}`}
                        >
                          <button
                            type="button"
                            className="btn"
                            aria-expanded={open}
                            onClick={() =>
                              setExpanded(open ? undefined : folder.id)
                            }
                          >
                            Details
                          </button>
                        </Row>
                        {open && (
                          <div className="confirmBar">
                            <strong>{folder.name}</strong>
                            <p className="sub">
                              {status === "Synced"
                                ? "All changes saved."
                                : status === "Offline"
                                  ? "Sync resumes when you reconnect."
                                  : "You can still read saved copies."}
                            </p>
                            <button
                              type="button"
                              className="link"
                              disabled={!run || busy || folder.syncOff}
                              onClick={() =>
                                run && void changeFolder(folder.id, run)
                              }
                            >
                              {moved
                                ? "Locate folder"
                                : paused
                                  ? "Resume sync"
                                  : "Pause sync"}
                            </button>
                          </div>
                        )}
                      </Fragment>
                    );
                  })
                ) : (
                  <Row
                    title="No synced folders"
                    description="Choose a folder to keep its files up to date here."
                  >
                    {action("Choose folder", onPickFolder)}
                  </Row>
                )}
              </div>
            </>
          )
        ) : active === "startup" ? (
          startupSection
        ) : active === "update" ? (
          updatesSection
        ) : active === "app-updates" ? (
          redesignedAppUpdates
        ) : (
          advancedSection
        )}
        {note && <p role="status">{note}</p>}
      </div>
    );
    if (portal) return createPortal(controls, portal);
    return (
      <section aria-label="Settings" className="settings-pane">
        <div className="settings-measure">
          <div className="setting-head">
            <h1>Settings</h1>
            <button
              type="button"
              className="minor"
              onClick={() => void navigate("return")}
            >
              ← Workspace
            </button>
          </div>
          <nav aria-label="Settings groups">
            <button type="button" onClick={() => void navigate("profile")}>
              Account
            </button>
            <button type="button" onClick={() => void navigate("members")}>
              Workspace
            </button>
            <button
              type="button"
              aria-current="page"
              onClick={() => select("apps")}
            >
              Desktop
            </button>
          </nav>
          {controls}
        </div>
      </section>
    );
  }
  return (
    <SoloShell
      {...shell}
      label={title}
      barTitle={title}
      className="oa-settings"
      panel
    >
      <div className="switch-stage">
        <form
          className="switch-card"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              !waiting &&
              resolved.status === "valid" &&
              resolved.url !== origin
            )
              onStart(resolved.url);
          }}
        >
          <div className="switch-head">
            <button
              type="button"
              className="oa-btn ghost sm"
              onClick={onCancel}
            >
              ← Back to {host}
            </button>
            <h2>Switch workspace</h2>
            <p>
              Enter a new workspace address to sign in using your browser. You
              stay signed into <strong>{host}</strong> until the new sign-in
              finishes.
            </p>
          </div>
          <div className="switch-body">
            <label htmlFor="next-workspace">Workspace address</label>
            <input
              id="next-workspace"
              disabled={waiting}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
            <div className="oa-banner info">
              Local synced folders on disk are never deleted when switching
              workspaces.
            </div>
            {waiting ? (
              <div role="status">Waiting for sign-in in your browser...</div>
            ) : (
              error && <div role="alert">{error}</div>
            )}
            {resolved.status === "invalid" && (
              <div role="alert">{resolved.error}</div>
            )}
          </div>
          <div className="switch-foot">
            <button type="button" className="oa-btn sm" onClick={onCancel}>
              Cancel (stay on{" "}
              {formatSavedWorkspaceInput(origin, hostedBaseDomain) || host})
            </button>
            <button
              type="submit"
              className="oa-btn accent sm"
              disabled={
                waiting ||
                resolved.status !== "valid" ||
                resolved.url === origin
              }
            >
              Continue in browser
            </button>
          </div>
        </form>
      </div>
    </SoloShell>
  );
}
