import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  hostedBaseDomainForSignupOrigin,
  SIGNUP_ORIGIN,
} from "../../signup-origin.ts";
import type { DesktopOs, DesktopTheme, SignInMode } from "../types.ts";
import { resolveWorkspaceAddress } from "../workspace-address.ts";
import { OaMark } from "./Icons.tsx";
import { SoloShell } from "./SoloShell.tsx";

export interface SignInViewProps {
  os: DesktopOs;
  theme: DesktopTheme;
  mode: SignInMode;
  signupOrigin?: string;
  hostedBaseDomain?: string;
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

/** Desktop first run, i3nWwLs17W6FrJ2H/v/1. */
export function SignInView({
  os,
  theme,
  mode,
  signupOrigin = SIGNUP_ORIGIN,
  hostedBaseDomain,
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
  const activeHostedDomain =
    hostedBaseDomain ?? hostedBaseDomainForSignupOrigin(signupOrigin);
  const res = resolveWorkspaceAddress(currentInput, activeHostedDomain);

  // A saved workspace can arrive asynchronously from the main process.
  const [existing, setExisting] = useState<boolean>();
  const showForm = existing ?? Boolean(currentInput);
  const input = useRef<HTMLInputElement>(null);
  const creating = waitingOrigin === signupOrigin;
  const waiting = mode === "waiting";
  const opening = mode === "opening";
  const cancelled = mode === "cancelled";
  const signupError = mode === "error" && creating;
  const expired = mode === "expired";
  const retry = mode === "timeout" || mode === "denied";
  const recovery = cancelled || expired || retry || signupError;
  const unreachable = mode === "error" && !creating;
  const editing =
    !waiting && !opening && !recovery && (showForm || unreachable);
  const invalid = unreachable || res.status === "invalid";
  const target = waitingOrigin || res.url;

  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (opening || !(waiting || editing || recovery)) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      if (waiting) onCancelSignIn();
      else {
        setExisting(false);
        onModeChange?.("input");
        onClearError?.();
      }
    }
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [
    opening,
    waiting,
    editing,
    recovery,
    onCancelSignIn,
    onModeChange,
    onClearError,
  ]);

  function changeView(signIn: boolean) {
    setExisting(signIn);
    onModeChange?.("input");
    onClearError?.();
  }
  function create() {
    onStartSignIn(signupOrigin);
  }

  let title = "Welcome to Open Artifacts";
  let description =
    "Create a workspace for the things you and your AI apps make together.";
  let body: ReactNode = (
    <button type="button" className="oa-btn accent" onClick={create}>
      Create workspace
    </button>
  );
  let footer: ReactNode = (
    <>
      Already have a workspace?{" "}
      <button type="button" onClick={() => changeView(true)}>
        Sign in
      </button>
    </>
  );

  if (opening) {
    title = "Opening your workspace";
    description = "You’ll be able to connect your AI apps next.";
    body = <span className="oa-spinner" role="status" aria-label="Opening" />;
    footer = null;
  } else if (waiting) {
    title = creating ? "Finish setup in your browser" : "Finish signing in";
    description = creating
      ? "When your workspace is ready, choose Open in Open Artifacts Desktop."
      : `Sign in to ${target.replace(/^https:\/\//, "")} in your browser. We’ll bring you back here.`;
    body = (
      <button
        type="button"
        className="oa-btn accent"
        disabled={!target}
        onClick={() => onReopenBrowser(target)}
      >
        Reopen browser
      </button>
    );
    footer = (
      <button type="button" onClick={onCancelSignIn}>
        Cancel
      </button>
    );
  } else if (recovery) {
    if (mode === "timeout") {
      title = "Sign-in timed out";
      description = "Start a new sign-in to connect your workspace.";
    } else if (mode === "denied") {
      title = "Connection declined";
      description =
        "You declined the connection in your browser. You can try again when you’re ready.";
    } else if (expired) {
      title = "This link has expired";
      description =
        "Sign in again to finish opening your workspace. Your work is still there.";
    } else if (signupError) {
      title = "Couldn’t finish setup";
      description =
        serverError ||
        "We couldn’t finish connecting your workspace. Check your connection and try again.";
    } else {
      title = creating ? "Setup paused" : "Sign-in cancelled";
      description = "You can come back when you’re ready.";
    }
    body = (
      <button
        type="button"
        className="oa-btn accent"
        onClick={() => {
          if (retry && target) onStartSignIn(target);
          else if (creating && !expired) create();
          else changeView(true);
        }}
      >
        {expired ? "Sign in again" : "Try again"}
      </button>
    );
    footer = signupError ? (
      <>
        Already created your workspace?{" "}
        <button type="button" onClick={() => changeView(true)}>
          Sign in
        </button>
      </>
    ) : (
      <button type="button" onClick={() => changeView(false)}>
        Back to welcome
      </button>
    );
  } else if (editing) {
    title = "Sign in to your workspace";
    description = "Use the name of your workspace or its web address.";
    const hint = unreachable
      ? serverError ||
        "We couldn’t reach this workspace. Check the name or your connection and try again."
      : invalid
        ? "Use a workspace name or website, such as acme or docs.acme.com."
        : res.host
          ? `You’ll sign in at ${res.host}.`
          : "For example, acme or docs.acme.com.";
    body = (
      <form
        className="oa-signin-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (res.status === "valid") onStartSignIn(res.url);
        }}
      >
        <label className="oa-field-label" htmlFor="oa-workspace-address-input">
          Workspace name or website
        </label>
        <input
          id="oa-workspace-address-input"
          ref={input}
          className={`oa-input${invalid ? " err" : ""}`}
          value={currentInput}
          onChange={(event) => {
            if (workspaceInput === undefined)
              setUncontrolledInput(event.target.value);
            onWorkspaceInputChange?.(event.target.value);
            setExisting(true);
            if (unreachable) changeView(true);
          }}
          aria-describedby="oa-workspace-hint"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="acme"
          aria-invalid={invalid}
        />
        <div
          id="oa-workspace-hint"
          className="oa-signin-hint"
          aria-live="polite"
        >
          {hint}
        </div>
        <button
          type="submit"
          className="oa-btn accent"
          disabled={res.status !== "valid"}
        >
          {unreachable ? "Try again" : "Continue in browser"}
        </button>
      </form>
    );
    footer = (
      <>
        New to Open Artifacts?{" "}
        <button type="button" onClick={() => changeView(false)}>
          Create workspace
        </button>
      </>
    );
  }

  return (
    <SoloShell
      os={os}
      theme={theme}
      label="Open Artifacts Desktop"
      className="signin"
      onWindowMinimize={onWindowMinimize}
      onWindowMaximize={onWindowMaximize}
      onWindowClose={onWindowClose}
    >
      <div className="oa-solo-body signin">
        <div className="oa-app-tile">
          <OaMark size={28} />
        </div>
        <h1 className="oa-solo-h" aria-live="polite">
          {title}
        </h1>
        <p className="oa-solo-p">{description}</p>
        {body}
      </div>
      {footer && <footer className="oa-solo-footer">{footer}</footer>}
    </SoloShell>
  );
}
