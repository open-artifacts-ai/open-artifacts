import type { ReactNode } from "react";
import type { DesktopOs, DesktopTheme } from "../types.ts";
import { resolveWorkspaceAddress } from "../workspace-address.ts";
import { OaMark, UiIcon } from "./Icons.tsx";
import { OfflineDocs } from "./OfflineDocs.tsx";
import { SoloShell } from "./SoloShell.tsx";

/**
 * The four Recovery & Offline screens, ported from Edge-States Companion DoR
 * v11 #7 (`8JEC9LSv77PPVd8a`).
 *
 * Every value and every handler is a prop. A value that is not given is not
 * drawn, and a button whose handler is not given is not drawn, so a screen
 * never shows a placeholder or a control that does nothing.
 */

function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function TryAgainButton({ onRetry }: { onRetry: () => void }) {
  return (
    <button type="button" className="oa-btn accent" onClick={onRetry}>
      <UiIcon name="refresh" size={14} />
      <span>Try again</span>
    </button>
  );
}

/**
 * The address that failed and the error it failed with. The address is shown
 * without its trailing slash.
 */
function LoadErrorDetail({ url, code }: { url?: string; code?: string }) {
  const shown = url?.replace(/\/$/, "");
  if (!shown && !code) return null;
  return (
    <div className="oa-rec-detail">
      {shown && <span className="oa-rec-url">{shown}</span>}
      {code && <span className="oa-rec-code">{code}</span>}
    </div>
  );
}

function StillUnreachableBanner({ host }: { host: string }) {
  return (
    <div className="oa-banner warn rec-retry" role="status">
      <span>
        Still couldn't reach <code>{host}</code> (checked just now).
      </span>
    </div>
  );
}

function RecoveryStage({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <section className="oa-recovery-stage" aria-label={label}>
      <div className="oa-solo-card recovery">{children}</div>
    </section>
  );
}

export interface LaunchOfflineCardProps {
  /** The workspace that could not be reached. */
  workspaceHost: string;
  /** The address that failed to load. */
  url?: string;
  /** The network error, such as `ERR_INTERNET_DISCONNECTED`. */
  code?: string;
  /** The last "Try again" did not reach the workspace either. */
  retryFailed?: boolean;
  onRetry?: () => void;
  /** Signs out and opens Sign In. */
  onSwitchWorkspace?: () => void;
}

/**
 * Launch Offline: a signed-in launch that cannot reach the workspace. It
 * stays inside the Home tab and keeps the session, so the person is not sent
 * to Sign In.
 */
export function LaunchOfflineCard({
  workspaceHost,
  url,
  code,
  retryFailed = false,
  onRetry,
  onSwitchWorkspace,
}: LaunchOfflineCardProps) {
  return (
    <OfflineDocs>
      {(list) => (
        <RecoveryStage label="Couldn't reach your workspace">
          <div className="oa-solo-body recovery">
            <div className="oa-rec-top-row">
              <div className="oa-rec-icon muted">
                <UiIcon name="cloud-off" size={21} />
              </div>
              <span className="oa-pill">
                <span className="oa-dot failed" />
                {workspaceHost}
              </span>
            </div>
            <div>
              <h2 className="oa-rec-h">Couldn't reach your workspace</h2>
              <p className="oa-rec-p">
                Check your internet connection or VPN, then try again. Your
                signed-in session and local synced folders are preserved.
              </p>
            </div>
            <LoadErrorDetail url={url} code={code} />
            {retryFailed && <StillUnreachableBanner host={workspaceHost} />}
            {(onRetry || onSwitchWorkspace) && (
              <div className="oa-rec-actions">
                {onRetry && <TryAgainButton onRetry={onRetry} />}
                {onSwitchWorkspace && (
                  <button
                    type="button"
                    className="oa-btn"
                    onClick={onSwitchWorkspace}
                  >
                    Switch workspace
                  </button>
                )}
              </div>
            )}
          </div>
          {list}
          <div className="oa-solo-footer">
            <span>
              Your signed-in session stays saved locally until you sign out.
            </span>
          </div>
        </RecoveryStage>
      )}
    </OfflineDocs>
  );
}

export interface TabFailedCardProps {
  /** The address the tab holds; the banner names its host. */
  tabUrl: string;
  /** The address that failed to load. */
  url?: string;
  /** The network error, such as `ERR_CONNECTION_TIMED_OUT`. */
  code?: string;
  /** The last "Try again" did not load the tab either. */
  retryFailed?: boolean;
  onRetry?: () => void;
  onCloseTab?: () => void;
}

/**
 * Tab Failed: one tab failed to load or its page stopped responding. The
 * other tabs stay usable.
 */
export function TabFailedCard({
  tabUrl,
  url,
  code,
  retryFailed = false,
  onRetry,
  onCloseTab,
}: TabFailedCardProps) {
  const host = hostOf(url) || hostOf(tabUrl);
  return (
    <RecoveryStage label="This tab couldn't load">
      <div className="oa-solo-body recovery">
        <div className="oa-rec-top-row">
          <div className="oa-rec-icon err">
            <UiIcon name="alert" size={20} />
          </div>
          <span className="oa-pill err">
            <span className="oa-dot" />
            Load failed
          </span>
        </div>
        <div>
          <h2 className="oa-rec-h">This tab couldn't load</h2>
          <p className="oa-rec-p">
            This page stopped responding or hit a network error. Your other open
            tabs and local edits are unaffected.
          </p>
        </div>
        <LoadErrorDetail url={url} code={code} />
        {retryFailed && host && <StillUnreachableBanner host={host} />}
        {(onRetry || onCloseTab) && (
          <div className="oa-rec-actions">
            {onRetry && <TryAgainButton onRetry={onRetry} />}
            {onCloseTab && (
              <button type="button" className="oa-btn" onClick={onCloseTab}>
                Close tab
              </button>
            )}
          </div>
        )}
      </div>
      <div className="oa-solo-footer">
        <span>Other open tabs remain active.</span>
      </div>
    </RecoveryStage>
  );
}

interface SoloRecoveryWindowProps {
  os: DesktopOs;
  theme: DesktopTheme;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

export interface SessionExpiredViewProps extends SoloRecoveryWindowProps {
  /** The saved workspace the session belonged to, as an origin. */
  workspaceOrigin: string;
  hostedBaseDomain?: string;
  onSignInAgain?: () => void;
  /** Signs out and opens Sign In. */
  onSwitchWorkspace?: () => void;
}

/**
 * Session Expired: the stored session expired or was revoked. Asks for a new
 * sign-in, in the system's default browser, against the same workspace.
 */
export function SessionExpiredView({
  os,
  theme,
  workspaceOrigin,
  hostedBaseDomain,
  onSignInAgain,
  onSwitchWorkspace,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: SessionExpiredViewProps) {
  const origin = workspaceOrigin.replace(/\/+$/, "");
  const host = hostOf(origin);
  const resolved = resolveWorkspaceAddress(origin, hostedBaseDomain);
  return (
    <SoloShell
      os={os}
      theme={theme}
      label="Your session expired"
      barTitle="Open Artifacts"
      cardClassName="rec-expired"
      onWindowMinimize={onWindowMinimize}
      onWindowMaximize={onWindowMaximize}
      onWindowClose={onWindowClose}
    >
      <div className="oa-solo-body recovery">
        <div className="oa-rec-top-row">
          <div className="oa-app-tile">
            <OaMark size={26} />
          </div>
          <span className="oa-pill warn">
            <span className="oa-dot" />
            Session expired
          </span>
        </div>
        <div>
          <h2 className="oa-rec-h expired">Your session expired</h2>
          <p className="oa-rec-p">
            Sign in again in your browser to reconnect to{" "}
            <strong>{host}</strong>. Your open tabs and local synced folders are
            preserved.
          </p>
        </div>
        <div className="oa-resolve-row valid">
          <span className="oa-resolve-url">
            <UiIcon name="lock" size={13} />
            <span>{origin}</span>
          </span>
          {resolved.status === "valid" && (
            <span className="oa-resolve-kind">{resolved.kind}</span>
          )}
        </div>
        {onSignInAgain && (
          <div className="oa-rec-actions fill">
            <button
              type="button"
              className="oa-btn accent"
              onClick={onSignInAgain}
            >
              Sign in again
            </button>
          </div>
        )}
      </div>
      {onSwitchWorkspace && (
        <footer className="oa-solo-footer">
          <span>Need a different workspace?</span>
          <button
            type="button"
            className="oa-rec-link"
            onClick={onSwitchWorkspace}
          >
            Switch workspace
          </button>
        </footer>
      )}
    </SoloShell>
  );
}

export interface KeychainUnavailableViewProps extends SoloRecoveryWindowProps {
  /** The last "Try again" still could not read the saved sign-in. */
  retryFailed?: boolean;
  onRetry?: () => void;
}

/**
 * Keychain Unavailable: the system's credential store is locked or refused
 * access (macOS Keychain, Windows Credential Manager). Says how to restore
 * it; the sign-in token is never written to disk in plain text.
 */
export function KeychainUnavailableView({
  os,
  theme,
  retryFailed = false,
  onRetry,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: KeychainUnavailableViewProps) {
  const isMac = os === "mac";
  const store = isMac ? "macOS Keychain" : "Windows Credential Manager";
  const title = `${store} is unavailable`;
  return (
    <SoloShell
      os={os}
      theme={theme}
      label={title}
      barTitle="Open Artifacts"
      cardClassName="rec-keychain"
      onWindowMinimize={onWindowMinimize}
      onWindowMaximize={onWindowMaximize}
      onWindowClose={onWindowClose}
    >
      <div className="oa-solo-body recovery keychain">
        <div className="oa-rec-top-row">
          <div className="oa-rec-icon err">
            <UiIcon name="key" size={20} />
          </div>
          <span className="oa-pill err">
            <span className="oa-dot" />
            {isMac
              ? "Keychain locked or denied"
              : "Credential Manager unavailable"}
          </span>
        </div>
        <div>
          <h2 className="oa-rec-h">{title}</h2>
          <p className="oa-rec-p">
            {isMac
              ? "Open Artifacts stores your sign-in token in macOS Keychain. Unlock your login keychain or allow access in Keychain Access, then try again."
              : "Open Artifacts stores your sign-in token in Windows Credential Manager. Make sure the Credential Manager service is running and unlocked, then try again."}
          </p>
        </div>
        <ol className="oa-rec-steps">
          {isMac ? (
            <>
              <li>
                Open <strong>Keychain Access</strong> and unlock your{" "}
                <strong>login</strong> keychain.
              </li>
              <li>
                Confirm <strong>Open Artifacts</strong> is allowed to read its
                saved credential, then click <strong>Try again</strong>.
              </li>
            </>
          ) : (
            <>
              <li>
                Open <strong>Services</strong> (<code>services.msc</code>) and
                check that <strong>Credential Manager</strong> is running.
              </li>
              <li>
                Confirm your Windows account session is unlocked, then click{" "}
                <strong>Try again</strong>.
              </li>
            </>
          )}
        </ol>
        <div className="oa-rec-note">
          <UiIcon name="lock" size={14} />
          <span>
            Open Artifacts never writes your sign-in token in plain text on
            disk.
          </span>
        </div>
        {retryFailed && (
          <div className="oa-banner err rec-retry" role="status">
            <span>
              {store} still returned an access error (checked just now).
            </span>
          </div>
        )}
        {onRetry && (
          <div className="oa-rec-actions fill">
            <TryAgainButton onRetry={onRetry} />
          </div>
        )}
      </div>
      <footer className="oa-solo-footer">
        <span>
          If retrying still fails, quit and reopen Open Artifacts after
          unlocking.
        </span>
      </footer>
    </SoloShell>
  );
}
