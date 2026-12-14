import { useEffect, useState } from "react";
import type { ChromeDesktopApi } from "../../preload/chrome-bridge.ts";
import type { BusState } from "../types.ts";
import {
  formatSavedWorkspaceInput,
  resolveWorkspaceAddress,
} from "../workspace-address.ts";
import { SoloShell, type SoloShellProps } from "./SoloShell.tsx";
import "./settings.css";

interface Preferences {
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
  origin: string;
  offline: boolean;
  bus?: BusState;
  bridge: ChromeDesktopApi;
  switching: boolean;
  waiting: boolean;
  error?: string | null;
  onSwitch: () => void;
  onCancel: () => void;
  onStart: (origin: string) => void;
  onExit: () => void;
  onSignOut: () => void;
}
export function SettingsView({
  origin,
  bus,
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
  ...shell
}: SettingsProps) {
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
  useEffect(() => {
    function handleEscape(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (switching) onCancel();
        else onExit();
      }
    }
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [switching, onExit, onCancel]);
  async function perform(
    action: "login" | "install" | "restart" | "logs" | "copy",
  ) {
    setBusy(true);
    setNote("");
    try {
      if (action === "copy") {
        if (!bridge.connectors.copy) throw new Error();
        await bridge.connectors.copy();
        setNote("MCP config copied.");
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
  const title = switching
    ? "Open Artifacts · Switch Workspace"
    : "Settings · Open Artifacts";
  return (
    <SoloShell
      {...shell}
      label={title}
      barTitle={title}
      className="oa-settings"
      panel
      onBack={switching ? undefined : onExit}
    >
      {switching ? (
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
      ) : (
        <main className="settings-pane">
          <div>
            <h1>Desktop Settings</h1>
            <div>
              App preferences, workspace connection, and developer tools
            </div>
          </div>
          <div className="set-card">
            <div className="set-row">
              <div>
                <strong>Current workspace</strong>
                <span>
                  {origin} · {offline ? "Offline" : "Connected"}
                </span>
              </div>
              <div className="set-actions">
                <button type="button" className="oa-btn sm" onClick={onSwitch}>
                  Switch workspace...
                </button>
                <button
                  type="button"
                  className="oa-btn sm ghost"
                  onClick={onSignOut}
                >
                  Sign out
                </button>
              </div>
            </div>
            <div className="set-row">
              <div>
                <strong>Start Open Artifacts at login</strong>
                <span>
                  Keep local folder sync and AI connections ready automatically
                </span>
              </div>
              {prefs?.login == null ? (
                <span>Unavailable</span>
              ) : (
                <button
                  aria-label="Start Open Artifacts at login"
                  aria-pressed={prefs.login}
                  type="button"
                  className={prefs.login ? "oa-pill ok" : "oa-pill"}
                  disabled={busy}
                  onClick={() => void perform("login")}
                >
                  {prefs.login ? "On" : "Off"}
                </button>
              )}
            </div>
            <div className="set-row">
              <div>
                <strong>
                  Keep running in{" "}
                  {shell.os === "mac" ? "menu bar" : "system tray"} when window
                  closes
                </strong>
                <span>
                  Required so folder sync and notifications stay active
                </span>
              </div>
              <span className="oa-pill ok">On</span>
            </div>
          </div>
          <h2>Advanced (Developer &amp; CLI Tools)</h2>
          <div className="set-card">
            <div className="set-row">
              <div>
                <strong>
                  Bundled <code>oa-bus</code> daemon
                </strong>
                <span>
                  Shared at <code>~/.oa-bus</code> ·{" "}
                  {bus === "running"
                    ? `Running (connected to ${host})`
                    : bus === "offline"
                      ? "Offline"
                      : bus === "error"
                        ? "Check enrollment"
                        : bus === "starting" || bus === "restarting"
                          ? "Starting…"
                          : "Stopped"}
                </span>
              </div>
              <button
                type="button"
                className="oa-btn sm"
                disabled={
                  busy || !bus || bus === "starting" || bus === "restarting"
                }
                onClick={() => void perform("restart")}
              >
                Restart daemon
              </button>
            </div>
            <div className="set-row">
              <div>
                <strong>
                  CLI tools (<code>oa</code> &amp; <code>oa-bus</code>)
                </strong>
                <span>
                  {prefs?.packaged ? (
                    <>
                      Install {shell.os === "mac" ? "symlinks" : "commands"}{" "}
                      into <code>{prefs.bin}</code> for terminal scripts
                    </>
                  ) : (
                    "Available in the installed desktop app"
                  )}
                </span>
              </div>
              <button
                type="button"
                className="oa-btn sm"
                disabled={busy || !prefs?.packaged}
                onClick={() => void perform("install")}
              >
                Install CLI tools
              </button>
            </div>
            <div className="set-row">
              <div>
                <strong>Manual MCP configuration</strong>
                <span>
                  Copy JSON config block for unsupported or custom AI clients
                </span>
              </div>
              <button
                type="button"
                className="oa-btn sm"
                disabled={busy}
                onClick={() => void perform("copy")}
              >
                Copy MCP config
              </button>
            </div>
            <div className="set-row">
              <div>
                <strong>Diagnostics &amp; logs</strong>
                {prefs && (
                  <span>
                    App v{prefs.version} ({prefs.system})
                  </span>
                )}
              </div>
              <button
                type="button"
                className="oa-btn sm"
                disabled={busy}
                onClick={() => void perform("logs")}
              >
                Open logs folder
              </button>
            </div>
          </div>
          {note && <div role="status">{note}</div>}
        </main>
      )}
    </SoloShell>
  );
}
