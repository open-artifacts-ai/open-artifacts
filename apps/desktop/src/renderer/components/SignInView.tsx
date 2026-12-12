import { type ChangeEvent, type FormEvent, useState } from "react";
import type { DesktopOs, DesktopTheme, SignInMode } from "../types.ts";
import { resolveWorkspaceAddress } from "../workspace-address.ts";
import { OaMark, UiIcon } from "./Icons.tsx";

export interface SignInViewProps {
  os: DesktopOs;
  theme: DesktopTheme;
  mode: SignInMode;
  initialWorkspaceInput?: string;
  workspaceInput?: string;
  waitingOrigin?: string | null;
  serverError?: string | null;
  onWorkspaceInputChange?: (value: string) => void;
  onModeChange?: (mode: SignInMode) => void;
  onClearError?: () => void;
  onStartSignIn: (origin: string) => void;
  onReopenBrowser: (origin: string) => void;
  onCancelSignIn: () => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

/**
 * First-run Multi-Tenant Workspace Address Sign-In window ported verbatim from
 * Edge-States Companion DoR v4 #1 (`8JEC9LSv77PPVd8a`):
 * Hosted Slug, Custom Domain, Browser Handoff, Unreachable Error, and Cancelled.
 */
export function SignInView({
  os,
  theme,
  mode,
  initialWorkspaceInput = "",
  workspaceInput,
  waitingOrigin = null,
  serverError = null,
  onWorkspaceInputChange,
  onModeChange,
  onClearError,
  onStartSignIn,
  onReopenBrowser,
  onCancelSignIn,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: SignInViewProps) {
  const [uncontrolledInput, setUncontrolledInput] = useState(
    initialWorkspaceInput,
  );
  const currentInput =
    workspaceInput !== undefined ? workspaceInput : uncontrolledInput;
  const browserName = os === "mac" ? "Safari" : "Microsoft Edge";
  const res = resolveWorkspaceAddress(currentInput);

  const handleInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    if (workspaceInput === undefined) {
      setUncontrolledInput(nextValue);
    }
    onWorkspaceInputChange?.(nextValue);
    if (mode === "error" || mode === "cancelled") {
      onModeChange?.("input");
      onClearError?.();
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (res.status === "valid") {
      onStartSignIn(res.url);
    }
  };

  const isWaiting = mode === "waiting";
  const isUnreachable = mode === "error";
  const isCancelled = mode === "cancelled";
  const inputInvalid = res.status === "invalid" || isUnreachable;
  const canContinue = res.status === "valid";
  const targetUrl = waitingOrigin || (res.status === "valid" ? res.url : "");
  const resolvedUrlForErr =
    waitingOrigin || (res.status === "valid" ? res.url : currentInput.trim());

  return (
    <section
      className="oa-win solo signin"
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

      {isWaiting ? (
        <div className="oa-solo-body signin-waiting">
          <div className="oa-app-tile">
            <OaMark size={28} />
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
          {targetUrl && (
            <span className="oa-host-chip">
              <UiIcon
                name="lock"
                size={13}
                style={{ color: "var(--oa-accent-fg)" }}
              />
              <span>{targetUrl}</span>
            </span>
          )}
          <p className="oa-solo-p">
            Finish authenticating in your browser window. Desktop will connect
            your workspace and return straight to 1-Click Connect.
          </p>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "center",
              gap: 8,
              marginTop: 6,
            }}
          >
            <button
              type="button"
              className="oa-btn sm"
              disabled={!targetUrl}
              onClick={() => {
                if (targetUrl) onReopenBrowser(targetUrl);
              }}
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
      ) : (
        <>
          <div className="oa-solo-body signin">
            <div className="oa-app-tile">
              <OaMark size={28} />
            </div>
            <h1 className="oa-solo-h">Sign in to Open Artifacts</h1>
            <p className="oa-solo-p">
              Enter your workspace name or custom domain to continue in{" "}
              {browserName} with Google, Microsoft, Apple, or email.
            </p>
            <form className="oa-signin-form" onSubmit={handleSubmit}>
              <label
                className="oa-field-label"
                htmlFor="oa-workspace-address-input"
              >
                <span>Workspace address</span>
                <span className="oa-field-hint-tag">Slug or HTTPS domain</span>
              </label>
              <input
                id="oa-workspace-address-input"
                className={`oa-input${inputInvalid ? " err" : ""}`}
                type="text"
                value={currentInput}
                onChange={handleInputChange}
                placeholder="hq or artifacts.yourcompany.com"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={inputInvalid ? "true" : "false"}
              />

              {!isUnreachable && res.status === "valid" && (
                <div className="oa-resolve-row valid">
                  <span className="oa-resolve-url">
                    <UiIcon name="lock" size={13} />
                    <span>{res.url}</span>
                  </span>
                  <span className="oa-resolve-kind">{res.kind}</span>
                </div>
              )}

              {!isUnreachable && res.status === "invalid" && (
                <div className="oa-resolve-row invalid" role="alert">
                  <span>{res.error}</span>
                </div>
              )}

              {!isUnreachable && res.status === "empty" && (
                <div className="oa-resolve-row">
                  <span>
                    Type a hosted slug like <code>hq</code> or a custom domain
                    like <code>artifacts.leourbina.com</code>.
                  </span>
                </div>
              )}

              {isUnreachable && (
                <div className="oa-banner err" role="alert">
                  <span>
                    {serverError ? (
                      serverError
                    ) : (
                      <>
                        Could not reach an Open Artifacts workspace at{" "}
                        <code>{resolvedUrlForErr}</code>. Check the address or
                        VPN connection and try again.
                      </>
                    )}
                  </span>
                </div>
              )}

              {isCancelled && (
                <div className="oa-banner info" role="status">
                  <span>
                    Browser sign-in was cancelled or timed out. Continue when
                    ready, or enter a different workspace address.
                  </span>
                </div>
              )}

              <button
                type="submit"
                className="oa-btn accent"
                style={{
                  width: "100%",
                  height: 38,
                  fontSize: 13.5,
                  marginTop: 2,
                }}
                disabled={!canContinue}
              >
                {isUnreachable ? "Try again in browser" : "Continue in browser"}
              </button>
            </form>
          </div>
          <footer className="oa-solo-footer">
            <span>New to Open Artifacts?</span>
            <a
              href="https://signup.open-artifacts.app"
              target="_blank"
              rel="noopener noreferrer"
            >
              Sign up
            </a>
          </footer>
        </>
      )}
    </section>
  );
}
