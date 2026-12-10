import { type FormEvent, useState } from "react";
import type { DesktopOs, DesktopTheme, SignInMode } from "../types.ts";
import { OaMark } from "./Icons.tsx";

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in custom server URLs
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function parseHttpsOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("Invalid URL");
  }
  const url = new URL(trimmed);
  if (url.protocol !== "https:" || !url.hostname) {
    throw new Error("HTTPS required");
  }
  if (url.username || url.password) {
    throw new Error("Credentials disallowed");
  }
  return url.origin;
}

export interface SignInViewProps {
  os: DesktopOs;
  theme: DesktopTheme;
  mode: SignInMode;
  defaultHost?: string;
  initialCustomUrl?: string;
  serverError?: string | null;
  onModeChange?: (mode: SignInMode) => void;
  onClearError?: () => void;
  onStartCloudSignIn: () => void;
  onReopenBrowser: () => void;
  onCancelSignIn: () => void;
  onSubmitCustomOrigin: (origin: string) => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

/**
 * First-run Sign-In & Custom Instance window matching Edge-States Companion DoR v2 #1
 * (Cloud Sign-In, System Browser Handoff, and Self-Hosted URL + Error).
 */
export function SignInView({
  os,
  theme,
  mode,
  defaultHost = "open-artifacts.app",
  initialCustomUrl = "",
  serverError = null,
  onModeChange,
  onClearError,
  onStartCloudSignIn,
  onReopenBrowser,
  onCancelSignIn,
  onSubmitCustomOrigin,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: SignInViewProps) {
  const [customUrl, setCustomUrl] = useState(initialCustomUrl);
  const [localError, setLocalError] = useState<string | null>(null);
  const browserName = os === "mac" ? "Safari" : "Microsoft Edge";
  const activeError = localError ?? serverError;

  const handleSwitchMode = (nextMode: SignInMode) => {
    setLocalError(null);
    onClearError?.();
    onModeChange?.(nextMode);
  };

  const handleCustomSubmit = (e: FormEvent) => {
    e.preventDefault();
    try {
      const normalized = parseHttpsOrigin(customUrl);
      setLocalError(null);
      onSubmitCustomOrigin(normalized);
    } catch {
      setLocalError(
        "Enter a valid HTTPS Open Artifacts server URL (for example, https://artifacts.example.com).",
      );
    }
  };

  return (
    <section
      className="oa-win solo"
      data-os={os}
      data-theme={theme}
      aria-label="Sign in to Open Artifacts"
    >
      <header className="oa-titlebar">
        <div className="oa-tb-left">
          <div className="oa-mac-lights" aria-hidden="true">
            <span className="oa-ml r" />
            <span className="oa-ml y" />
            <span className="oa-ml g" />
          </div>
          <span style={{ fontWeight: 600, fontSize: 12.5 }}>
            Open Artifacts
          </span>
        </div>
        <div className="oa-win-ctl">
          <button
            type="button"
            aria-label="Minimize window"
            disabled={!onWindowMinimize}
            onClick={onWindowMinimize}
          >
            &#8722;
          </button>
          <button
            type="button"
            aria-label="Maximize window"
            disabled={!onWindowMaximize}
            onClick={onWindowMaximize}
          >
            &#9633;
          </button>
          <button
            type="button"
            aria-label="Close window"
            disabled={!onWindowClose}
            onClick={onWindowClose}
          >
            &#10005;
          </button>
        </div>
      </header>

      {mode === "default" && (
        <div className="oa-solo-body">
          <div className="oa-app-tile">
            <OaMark size={30} />
          </div>
          <h1 className="oa-solo-h">Sign in to Open Artifacts</h1>
          <p className="oa-solo-p">
            Continue in your browser with Google, Microsoft, Apple, or email.
            Desktop connects your workspace automatically.
          </p>
          <button
            type="button"
            className="oa-btn accent"
            style={{ width: "100%", maxWidth: 320, height: 38, fontSize: 13.5 }}
            onClick={onStartCloudSignIn}
          >
            Continue in browser
          </button>
          {serverError && (
            <div
              className="oa-banner err"
              role="alert"
              style={{ width: "100%", maxWidth: 320, textAlign: "left" }}
            >
              <span>{serverError}</span>
            </div>
          )}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontSize: 12,
              color: "var(--oa-text-muted)",
            }}
          >
            <span>Workspace:</span>
            <code>{defaultHost}</code>
          </div>
          <button
            type="button"
            className="oa-btn ghost sm"
            onClick={() => handleSwitchMode("custom")}
          >
            Use a self-hosted server
          </button>
        </div>
      )}

      {mode === "waiting" && (
        <div className="oa-solo-body">
          <div className="oa-app-tile">
            <OaMark size={30} />
          </div>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 9,
              fontSize: 16,
              fontWeight: 700,
            }}
          >
            <span className="oa-spinner" aria-hidden="true" />
            <span>Waiting for sign-in in {browserName}...</span>
          </div>
          <p className="oa-solo-p">
            Finish authenticating in your browser window. You will return
            straight to 1-Click Connect once signed in.
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
            <button
              type="button"
              className="oa-btn sm"
              onClick={onReopenBrowser}
            >
              Reopen browser
            </button>
            <button
              type="button"
              className="oa-btn ghost sm"
              onClick={onCancelSignIn}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {mode === "custom" && (
        <form className="oa-solo-body left" onSubmit={handleCustomSubmit}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div className="oa-app-tile sm">
              <OaMark size={24} />
            </div>
            <div>
              <h1 className="oa-solo-h" style={{ fontSize: 17 }}>
                Connect to a self-hosted server
              </h1>
              <div style={{ fontSize: 12.5, color: "var(--oa-text-muted)" }}>
                Enter your team Open Artifacts instance address
              </div>
            </div>
          </div>

          <label
            style={{
              display: "grid",
              gap: 6,
              fontSize: 12,
              fontWeight: 600,
              color: "var(--oa-text-2)",
            }}
          >
            Server URL
            <input
              type="url"
              className={`oa-input${activeError ? " err" : ""}`}
              value={customUrl}
              onChange={(e) => {
                setCustomUrl(e.target.value);
                if (localError) setLocalError(null);
                if (serverError) onClearError?.();
              }}
              placeholder="https://artifacts.company.com"
              aria-invalid={activeError ? "true" : "false"}
            />
          </label>

          {activeError && (
            <div className="oa-banner err" role="alert">
              <span>{activeError}</span>
            </div>
          )}

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              marginTop: 4,
            }}
          >
            <button
              type="button"
              className="oa-btn ghost sm"
              onClick={() => handleSwitchMode("default")}
            >
              Back to cloud sign-in
            </button>
            <button type="submit" className="oa-btn accent">
              Continue
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
