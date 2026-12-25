import { Fragment, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { ChromeDesktopApi } from "../../preload/chrome-bridge.ts";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { SyncedFolderState } from "../types.ts";
import {
  formatSavedWorkspaceInput,
  resolveWorkspaceAddress,
} from "../workspace-address.ts";
import type { InstanceUiFolder } from "./InstancesUi.tsx";
import { SoloShell, type SoloShellProps } from "./SoloShell.tsx";
import "./settings.css";

// The only opener is the app://desktop chrome window. Keep React state and
// the bridge here. Older dashboards and non-workspace tabs use the standalone
// settings frame below.
export function useSettingsPortal(
  settings: ChromeDesktopApi["app"]["settings"],
  enabled: boolean,
  theme: string,
) {
  // Undefined while connecting, null if this tab needs the standalone frame.
  const [target, setTarget] = useState<HTMLElement | null>();
  useEffect(() => {
    if (!enabled || !settings || location.protocol !== "app:") return;
    let active = true;
    let child: Window | null = null;
    void settings("desktop")
      .then((ok) => {
        if (!active) return;
        if (ok !== true) {
          setTarget(null);
          return;
        }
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
          setTarget(null);
          void settings("dismiss").catch(() => {});
        }
      });
    return () => {
      active = false;
      child?.close();
      setTarget(undefined);
      void settings("dismiss").catch(() => {});
    };
  }, [enabled, settings]);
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
export type Section = keyof typeof sections;
const storageKey = "oa.desktop.section";
function lastSection(): Section {
  try {
    const value = localStorage.getItem(storageKey);
    if (value && Object.hasOwn(sections, value)) return value as Section;
  } catch {}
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

interface Preferences {
  tray: boolean | null;
  login: boolean | null;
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
  updateDetail?: string;
  portal?: HTMLElement;
  origin: string;
  offline: boolean;
  section?: Section;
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
  instancesSection?: React.ReactNode;
  multiFolders?: readonly InstanceUiFolder[];
  folderError?: string;
  onPickMultiFolder?: () => void;
  onRetryMultiFolder?: (instanceId: string, folderId: string) => void;
  connectorAccessSection?: React.ReactNode;
  contextBootstrapEnabled?: boolean;
  onImportMemories?: () => void;
}
export function SettingsView({
  updateDetail,
  portal,
  origin,
  section,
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
  instancesSection,
  multiFolders,
  folderError,
  onPickMultiFolder,
  onRetryMultiFolder,
  connectorAccessSection,
  contextBootstrapEnabled = false,
  onImportMemories,
  ...shell
}: SettingsProps) {
  const current = section ?? lastSection();
  const active =
    current === "folders" && !localSync
      ? "apps"
      : current === "instances" && !instancesSection
        ? "apps"
        : current;
  useEffect(() => {
    if (!switching)
      try {
        localStorage.setItem(storageKey, active);
      } catch {}
  }, [active, switching]);
  const [address, setAddress] = useState("");
  const [prefs, setPrefs] = useState<Preferences>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const host = new URL(origin).host;
  const resolved = resolveWorkspaceAddress(address);
  const settings = bridge.app.settings;
  useEffect(() => {
    let alive = true;
    void settings?.("read")
      .then((data) => {
        if (alive) setPrefs(data as Preferences);
      })
      .catch(() => {
        if (alive) setNote("Could not load preferences.");
      });
    return () => {
      alive = false;
    };
  }, [settings]);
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
  const useMultiFolders = Boolean(multiFolders);
  const sync = action(
    useMultiFolders ? "Choose folder" : "Sync a folder",
    useMultiFolders && onPickMultiFolder ? onPickMultiFolder : onPickFolder,
  );
  const title = "Open Artifacts · Switch Workspace";
  if (!switching) {
    const controls = (
      <div className="dsetup">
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
        {active === "instances" && instancesSection ? (
          instancesSection
        ) : active === "apps" ? (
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
        ) : active === "folders" ? (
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
                    {action("Choose folder", onPickMultiFolder ?? onPickFolder)}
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
        ) : active === "startup" ? (
          <>
            <h3>Startup &amp; tray</h3>
            <div className="sub">These settings apply to this computer.</div>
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
            </div>
          </>
        ) : active === "update" ? (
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
        ) : (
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
              <Row
                title="Diagnostics"
                description="Check activity on this computer."
              >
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
              Cancel (stay on {formatSavedWorkspaceInput(origin) || host})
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
