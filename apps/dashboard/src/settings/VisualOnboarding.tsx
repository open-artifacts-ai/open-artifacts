// Visual Onboarding Instructions (Design of Record v4: yjckoAdbUV3WXQaU).
// Theme-adaptive Claude Desktop UI: warm alabaster in Light, warm charcoal in
// Dark. Shared across Owner GetStarted, MemberGetStarted, and Settings >
// Connections. Replaces the v3 forced-dark strip with real Claude Desktop chrome.

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { useFrozen } from "../auth/permissions";
import { toast } from "../layout/toast";
import "./visual-onboarding.css";

/** Copyable starter prompt for Claude (Web / Mobile Chat) & ChatGPT so users never stall at 1 of 4. */
export const FIRST_CHAT_PROMPT =
  "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.";

export const CONNECTOR_DOCS_URL =
  "https://docs.open-artifacts.com/getting-started/connect-your-agents#web-and-mobile-apps";
export const CLAUDE_WEB_CONNECTOR_DOCS_URL =
  "https://docs.open-artifacts.com/getting-started/connect-your-agents#claude-web";
export const CHATGPT_CONNECTOR_DOCS_URL =
  "https://docs.open-artifacts.com/getting-started/connect-your-agents#chatgpt";

/** Claude Desktop terracotta sparkle brand mark (matches the real app icon). */
function IconClaudeSpark({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path
        fill="#D97757"
        d="M12 2.5 13.7 9l5.8-3.3-3.3 5.8L22.5 13l-6.3 1.7 3.3 5.8-5.8-3.3L12 23.5l-1.7-6.3-5.8 3.3 3.3-5.8L1.5 13l6.3-1.7-3.3-5.8 5.8 3.3z"
      />
    </svg>
  );
}

function IconSidebar() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <rect
        x="1.8"
        y="2.6"
        width="12.4"
        height="10.8"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <line
        x1="5.6"
        y1="2.6"
        x2="5.6"
        y2="13.4"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

function IconChevL() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="m10 4-4 4 4 4"
      />
    </svg>
  );
}

function IconChevR() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="m6 4 4 4-4 4"
      />
    </svg>
  );
}

function IconChatBubbles() {
  return (
    <svg width="14" height="14" viewBox="0 0 18 18" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3.2 12.2a4.8 4.8 0 1 1 8.8-2.4c0 .3 0 .6-.1.9M14.8 14.5l-1.4-.5a3.7 3.7 0 1 1 1.6-3.1c0 .9-.3 1.7-.8 2.3l.6 1.3Z"
      />
    </svg>
  );
}

function IconCodeToggle() {
  return (
    <svg width="14" height="14" viewBox="0 0 18 18" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M6.2 6.2 3.2 9l3 2.8M11.8 6.2l3 2.8-3 2.8M10.2 4.6 7.8 13.4"
      />
    </svg>
  );
}

function IconPlus() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        d="M8 3.2v9.6M3.2 8h9.6"
      />
    </svg>
  );
}

function IconSearch() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <circle
        cx="7"
        cy="7"
        r="4.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        d="m10.3 10.3 3 3"
      />
    </svg>
  );
}

function IconFolder() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.4 1.6h4.8A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z"
      />
    </svg>
  );
}

function IconProjects() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3 6h10l-.8 7H3.8zM4.5 4h7M6 2.2h4"
      />
    </svg>
  );
}

function IconLayers() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <rect
        x="3"
        y="4.5"
        width="7"
        height="8.5"
        rx="1.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        d="M6 3h6a1.4 1.4 0 0 1 1.4 1.4v6.8"
      />
    </svg>
  );
}

function IconClock() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <circle
        cx="8"
        cy="8"
        r="5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        d="M8 5v3.2l2 1.2"
      />
    </svg>
  );
}

/** Realistic 2-icon Claude Desktop [Chat bubbles | </>] mode switcher with terracotta ring on </>. */
export function ClaudeDesktopModeToggle() {
  return (
    <div
      role="img"
      className="vo-cd-toggle"
      aria-label="Claude Desktop mode toggle"
      data-cd-toggle=""
    >
      <span className="vo-cd-mode-btn vo-dim" title="Chat (do not paste here)">
        <IconChatBubbles />
      </span>
      <span className="vo-cd-mode-btn vo-active-code" title="Code (click here)">
        <IconCodeToggle />
      </span>
    </div>
  );
}

/** Theme-adaptive compact Claude Desktop strip with sparkle brand, [Chat | </>] toggle, and step text. */
export function ClaudeDesktopMiniStrip({
  text,
  trailing,
}: {
  text: ReactNode;
  /** No longer used: traffic lights are removed in v4. */
  showTrafficLights?: boolean;
  trailing?: ReactNode;
}) {
  return (
    <div className="vo-mini-cd-strip" data-cd-strip="">
      <div className="vo-mini-cd-left">
        <span className="vo-mini-cd-brand">
          <IconClaudeSpark />
          Claude Desktop
        </span>
        <ClaudeDesktopModeToggle />
        <span className="vo-mini-cd-text">{text}</span>
      </div>
      {trailing}
    </div>
  );
}

/** Theme-adaptive 2-step Claude Desktop window preview (v4: sparkle greeting canvas + rounded composer). */
export function ClaudeDesktopTwoStep({ prompt }: { prompt: string }) {
  return (
    <div className="vo-cd-grid" data-cd-twostep="">
      <div className="vo-shot-card">
        <div className="vo-shot-hd">
          <span className="vo-step-badge" aria-hidden="true">
            1
          </span>
          <span>
            In Claude Desktop, click <code>&lt;/&gt;</code> at top-left
          </span>
        </div>
        <div className="vo-cd-win">
          <div className="vo-cd-side">
            <div className="vo-cd-topbar">
              <div className="vo-mac-lights" aria-hidden="true">
                <i className="vo-r" />
                <i className="vo-y" />
                <i className="vo-g" />
              </div>
              <span className="vo-cd-nav-icons" aria-hidden="true">
                <IconSidebar />
                <IconChevL />
                <IconChevR />
              </span>
              <ClaudeDesktopModeToggle />
            </div>
            <div className="vo-cd-new-btn" aria-hidden="true">
              <IconPlus />
              <span>New</span>
            </div>
            <div className="vo-cd-side-links" aria-hidden="true">
              <span>
                <IconSearch />
                Search
              </span>
              <span>
                <IconProjects />
                Projects
              </span>
              <span>
                <IconLayers />
                Artifacts
              </span>
              <span>
                <IconClock />
                Scheduled
              </span>
            </div>
          </div>
          <div className="vo-cd-main-pane">
            <div className="vo-cd-pointer-row">
              <span className="vo-cd-pointer-tag">
                ← Click &lt;/&gt; (Code)
              </span>
            </div>
            <div className="vo-cd-greeting">
              <IconClaudeSpark size={22} />
              <div className="vo-cd-greeting-title">
                What are we building today?
              </div>
              <div className="vo-cd-greeting-sub">
                Use <strong>&lt;/&gt;</strong> (not the Chat bubbles icon) for
                one-line setup and live @replies.
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="vo-shot-card">
        <div className="vo-shot-hd">
          <span className="vo-step-badge" aria-hidden="true">
            2
          </span>
          <span>
            Click <strong>+ New</strong>, pick any folder, and send
          </span>
        </div>
        <div className="vo-cd-code-pane">
          <div className="vo-cd-composer">
            <code>{prompt}</code>
            <div className="vo-cd-comp-foot">
              <div className="vo-cd-comp-left">
                <span className="vo-cd-folder-chip">
                  <IconFolder />
                  Documents ▾
                </span>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center" }}>
                <span className="vo-cd-model-label">Sonnet</span>
                <span className="vo-cd-send-btn" aria-hidden="true">
                  ↑
                </span>
              </div>
            </div>
          </div>
          <span className="vo-cd-subtext">
            Any folder works (for example, <strong>Documents</strong>). Approve
            once in your browser when asked.
          </span>
        </div>
      </div>
    </div>
  );
}

/** Fallback clipboard copy using a textarea selection and document.execCommand("copy"). */
function fallbackCopyText(
  value: string,
  el: HTMLTextAreaElement | null,
): boolean {
  if (typeof document.execCommand !== "function") return false;
  if (el) {
    const prevFocus = document.activeElement as HTMLElement | null;
    try {
      el.focus();
      el.select();
      el.setSelectionRange(0, value.length);
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      try {
        el.setSelectionRange(0, 0);
      } catch {
        // Ignore if element cannot reset selection.
      }
      prevFocus?.focus?.();
    }
  }
  const ta = document.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
  }
}

/** Selectable read-only code/URL box with a Copy button that respects the plan lock. */
export function CopyBox({
  value,
  fieldLabel,
  buttonText,
  buttonLabel,
  prompt = false,
}: {
  value: string;
  fieldLabel: string;
  buttonText: string;
  buttonLabel: string;
  prompt?: boolean;
}) {
  const track = useOnboardingEvents();
  const id = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copied, setCopied] = useState(false);
  const frozen = useFrozen();

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = () => {
    const clearPending = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const succeeded = () => {
      if (prompt)
        track?.({ event: "onboarding_prompt_copied", source: "connections" });
      clearPending();
      setCopied(true);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 2000);
      toast({ title: "Copied", tone: "success" });
    };
    const failed = () => {
      clearPending();
      setCopied(false);
      toast({
        title: "Couldn't copy",
        description: "Select it and copy it yourself.",
        tone: "danger",
      });
    };
    const tryFallback = () => {
      if (fallbackCopyText(value, textareaRef.current)) succeeded();
      else failed();
    };
    if (navigator.clipboard?.writeText) {
      try {
        navigator.clipboard.writeText(value).then(succeeded, tryFallback);
      } catch {
        tryFallback();
      }
    } else {
      tryFallback();
    }
  };

  return (
    <div className="vo-copy-box">
      <textarea
        ref={textareaRef}
        id={id}
        readOnly
        aria-label={fieldLabel}
        rows={1}
        value={value}
        onFocus={(e) => e.currentTarget.select()}
        className="vo-copy-input"
      />
      <button
        type="button"
        className="vo-copy-btn"
        aria-label={copied ? undefined : buttonLabel}
        disabled={frozen}
        onClick={copy}
      >
        {copied ? "Copied" : buttonText}
      </button>
    </div>
  );
}

export type AppPickerTab = "code" | "chat" | "chatgpt" | "dev";

const APP_TABS: readonly {
  id: AppPickerTab;
  label: string;
  recommended?: boolean;
}[] = [
  { id: "code", label: "Claude Desktop (</> Code)", recommended: true },
  { id: "chat", label: "Claude (Web / Mobile Chat)" },
  { id: "chatgpt", label: "ChatGPT" },
  { id: "dev", label: "Claude Code / Cursor" },
];

/**
 * The approved 4-tab Visual Onboarding picker (Design of Record v4: yjckoAdbUV3WXQaU).
 * Tab 1 shows the theme-adaptive Claude Desktop </> chrome + toggleable 2-step window preview;
 * Tabs 2 & 3 give plain-English instructions + /mcp URL + copyable first prompt with zero jargon;
 * Tab 4 gives the 1-line setup prompt for coding agents.
 */
export function VisualAppPicker({
  setupLine,
  mcpUrl,
  defaultExpandedVisual = true,
  initialTab = "code",
}: {
  setupLine: string;
  mcpUrl: string;
  /** Expanded 2-step Claude Desktop window preview by default (true for Owner GetStarted, false for compact Member card). */
  defaultExpandedVisual?: boolean;
  initialTab?: AppPickerTab;
}) {
  const baseId = useId();
  const [tab, setTab] = useState<AppPickerTab>(initialTab);
  const [showVisual, setShowVisual] = useState(defaultExpandedVisual);

  const onTabKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    const next =
      e.key === "ArrowRight"
        ? (idx + 1) % APP_TABS.length
        : e.key === "ArrowLeft"
          ? (idx - 1 + APP_TABS.length) % APP_TABS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? APP_TABS.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    const target = APP_TABS[next];
    if (!target) return;
    setTab(target.id);
    document.getElementById(`${baseId}-tab-${target.id}`)?.focus();
  };

  return (
    <div className="vo-picker" data-visual-picker="">
      <div
        className="vo-app-tabs"
        role="tablist"
        aria-label="Choose your AI app"
      >
        {APP_TABS.map((t, idx) => {
          const selected = tab === t.id;
          return (
            <button
              key={t.id}
              id={`${baseId}-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${t.id}`}
              tabIndex={selected ? 0 : -1}
              className="vo-app-tab"
              onClick={() => setTab(t.id)}
              onKeyDown={(e) => onTabKeyDown(e, idx)}
            >
              <span>{t.label}</span>
              {t.recommended && (
                <span className="vo-pill vo-pill-ok vo-pill-rec">Rec</span>
              )}
            </button>
          );
        })}
      </div>

      {tab === "code" && (
        <div
          id={`${baseId}-panel-code`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-code`}
          className="vo-app-panel"
        >
          <ClaudeDesktopMiniStrip
            text={
              <>
                Switch to <strong>&lt;/&gt; (Code)</strong> at top-left, pick
                any folder (like <strong>Documents</strong>), and paste:
              </>
            }
          />
          {showVisual && <ClaudeDesktopTwoStep prompt={setupLine} />}
          <CopyBox
            value={setupLine}
            fieldLabel="Setup prompt"
            buttonText="Copy prompt"
            prompt
            buttonLabel="Copy setup prompt"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--oa-divider)] pt-[6px]">
            <p className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
              Logs in through your browser, connects live comment replies, and
              publishes your first private starter page.
            </p>
            <button
              type="button"
              className="vo-toggle-visual"
              aria-expanded={showVisual}
              onClick={() => setShowVisual((v) => !v)}
            >
              {showVisual ? "Hide 2-step visual" : "Show 2-step visual"}
            </button>
          </div>
        </div>
      )}

      {tab === "chat" && (
        <div
          id={`${baseId}-panel-chat`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-chat`}
          className="vo-app-panel"
        >
          <ol>
            <li>
              In Claude (web, desktop Chat, or mobile), open{" "}
              <strong>Settings → Connectors</strong> and click{" "}
              <strong>Add custom connector</strong>.
            </li>
            <li>
              Name it <strong>Open Artifacts</strong>, paste the address below,
              click <strong>Connect</strong>, and sign in:
            </li>
          </ol>
          <CopyBox
            value={mcpUrl}
            fieldLabel="Connector address"
            buttonText="Copy URL"
            buttonLabel="Copy connector address"
          />
          <ol start={3}>
            <li>
              Then paste this first message in any chat to create your first
              page:
            </li>
          </ol>
          <CopyBox
            value={FIRST_CHAT_PROMPT}
            fieldLabel="First chat prompt"
            buttonText="Copy prompt"
            prompt
            buttonLabel="Copy first prompt"
          />
          <p className="vo-note-line">
            No install required. Note: regular chats do not auto-reply to
            @comments (ask Claude to check comments when needed).{" "}
            <a
              href={CLAUDE_WEB_CONNECTOR_DOCS_URL}
              target="_blank"
              rel="noopener"
              className="text-[var(--oa-accent-fg)] underline"
            >
              Step-by-step guide
            </a>
          </p>
        </div>
      )}

      {tab === "chatgpt" && (
        <div
          id={`${baseId}-panel-chatgpt`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-chatgpt`}
          className="vo-app-panel"
        >
          <ol>
            <li>
              In ChatGPT on the web, open{" "}
              <strong>
                Settings → Apps &amp; Connectors → Add custom connector
              </strong>
              .
            </li>
            <li>
              Name it <strong>Open Artifacts</strong>, choose{" "}
              <strong>OAuth</strong>, and paste:
            </li>
          </ol>
          <CopyBox
            value={mcpUrl}
            fieldLabel="Connector address"
            buttonText="Copy URL"
            buttonLabel="Copy connector address"
          />
          <ol start={3}>
            <li>
              Turn Open Artifacts on in a new chat, then paste this first
              message to create your first page:
            </li>
          </ol>
          <CopyBox
            value={FIRST_CHAT_PROMPT}
            fieldLabel="First chat prompt"
            buttonText="Copy prompt"
            prompt
            buttonLabel="Copy first prompt"
          />
          <p className="vo-note-line">
            Some ChatGPT plans allow reading pages only.{" "}
            <a
              href={CHATGPT_CONNECTOR_DOCS_URL}
              target="_blank"
              rel="noopener"
              className="text-[var(--oa-accent-fg)] underline"
            >
              Step-by-step guide
            </a>
          </p>
        </div>
      )}

      {tab === "dev" && (
        <div
          id={`${baseId}-panel-dev`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-dev`}
          className="vo-app-panel"
        >
          <p className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-text-2)]">
            Paste into <strong>Claude Code</strong>, <strong>Cursor</strong>,{" "}
            <strong>Codex</strong>, <strong>OpenCode</strong>, or{" "}
            <strong>pi</strong>:
          </p>
          <CopyBox
            value={setupLine}
            fieldLabel="Setup prompt"
            buttonText="Copy prompt"
            prompt
            buttonLabel="Copy setup prompt"
          />
          <p className="vo-note-line">
            Connects via browser OAuth, enables live comment notifications, and
            publishes a private starter page.
          </p>
        </div>
      )}
    </div>
  );
}
