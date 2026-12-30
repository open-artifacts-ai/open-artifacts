import { Link } from "@tanstack/react-router";
import { ChevronRight, Lock, Sparkles } from "lucide-react";
import { useState } from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { useFrozen } from "../auth/permissions";
import { StickyTopBar } from "../layout/stickyTopBar";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { PAGE } from "../library/ui";
import { MemoryProposalBanner } from "../memory-import/MemoryProposalBanner";
import { McpSetup, MEMORY_MCP_ANCHOR } from "../settings/McpSetup";
import {
  useInDesktop,
  useMemoryGrantState,
  useMemorySetup,
} from "../settings/useMemorySetup";
import { MemoryConnect } from "./MemoryConnect";
import "./folderTree.css";
import "./memoryOnboarding.css";

const starterPrompt =
  "Remember as a global always-on rule: keep replies concise and lead with the result.";

/** #5007, H3SFMmsjWNxnSvJm. Only a grant changes the order of the web steps. */
export function MemoryOnboarding() {
  useDocumentTitle("Memory");
  const me = useMemorySetup();
  const desktop = useInDesktop();
  return (
    <section
      className={PAGE}
      data-memory-onboarding=""
      data-memory-web={!desktop}
    >
      <div className="oa-mem-ob-wrap">
        <div className="oa-mem-ob-hero">
          <div className="oa-mem-ob-icon-tile">
            <Sparkles size={20} strokeWidth={1.9} aria-hidden="true" />
          </div>
          <h1 className="oa-mem-ob-h1">
            Teach your agents how you like to work
          </h1>
          <p className="oa-mem-ob-lead">
            {desktop
              ? "Memory keeps your preferences, standing rules, and project context synced across every agent session. Start with one sentence, and you can edit, move, or remove memories here anytime."
              : "Save preferences and project context once. Your connected agents can use them in future sessions."}
          </p>
        </div>

        {/* #5643 Slice 3B: private proposals / import entry (renders nothing when flag is off). */}
        <div className="mb-3 empty:hidden">
          <MemoryProposalBanner showEntry />
        </div>

        {me &&
          (desktop ? (
            <DesktopSteps />
          ) : (
            <WebSteps mcpUrl={me.instance.mcpUrl} />
          ))}

        <div className="oa-mem-ob-privacy" data-memory-privacy="">
          <Lock
            size={15}
            strokeWidth={2}
            aria-hidden="true"
            className="oa-mem-ob-privacy-icon"
          />
          {desktop ? (
            <span>
              <strong>Private to you, never shared.</strong> Memories are scoped
              strictly to your account (even in team workspaces), and Always-on
              rule proposals always require your approval before loading at
              session start.
            </span>
          ) : (
            <span>
              <strong>Private to you.</strong> Other workspace members can’t see
              your memories. You approve always-on rules before they take
              effect.
            </span>
          )}
        </div>
      </div>
      <StickyTopBar
        title={(compact) => (
          <span className="oa-sticky-title-group">
            <Lock className="oa-sticky-lock" aria-hidden="true" />
            <span className="oa-sticky-title">Memory</span>
            {!compact && (
              <span className="oa-status-pill" data-sticky-memory-sealed="">
                Sealed
              </span>
            )}
          </span>
        )}
      />
    </section>
  );
}

function WebSteps({ mcpUrl }: { mcpUrl: string }) {
  const grants = useMemoryGrantState();
  if (!grants) return null;
  if (grants === "memory") {
    return (
      <>
        <div className="oa-mem-ob-card">
          <h2 className="oa-mem-ob-card-title">Save your first memory</h2>
          <Starter primary />
        </div>
        <MemoryConnect label="Connect another agent" />
      </>
    );
  }
  return (
    <>
      <div className="oa-mem-ob-card">
        <h2 className="oa-mem-ob-card-title">1. Connect an agent to Memory</h2>
        <p className="oa-mem-ob-card-sub">
          Memory has a separate sign-in. Paste this prompt into your agent to
          get started.
        </p>
        <Prompt
          primary
          text={`Set up Open Artifacts Memory for me. Follow ${location.origin}/llms.txt`}
        />
        <details className="manual">
          <summary>
            <ChevronRight size={15} aria-hidden="true" />
            Set up manually
          </summary>
          <McpSetup mode="memory" mcpUrl={mcpUrl} />
        </details>
      </div>
      {/* A token or CLI setup can already work without an OAuth grant. */}
      <details className="oa-mem-ob-card starter">
        <summary className="oa-mem-ob-card-title">
          2. Save your first memory
          <ChevronRight size={16} aria-hidden="true" />
        </summary>
        <Starter />
      </details>
    </>
  );
}

function Prompt({
  text,
  primary = false,
}: {
  text: string;
  primary?: boolean;
}) {
  const frozen = useFrozen();
  const track = useOnboardingEvents();
  const [feedback, setFeedback] = useState<"copied" | "error" | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      track?.({ event: "onboarding_prompt_copied", source: "memory" });
      setFeedback("copied");
    } catch {
      setFeedback("error");
    }
  }
  return (
    <>
      <div className="oa-mem-ob-prompt-box">
        <span className="oa-mem-ob-prompt-text">{text}</span>
        <button
          type="button"
          className={`oa-mem-ob-btn-copy${primary ? " primary" : ""}${feedback === "copied" ? " is-copied" : ""}`}
          onClick={copy}
          onBlur={() => setFeedback(null)}
          disabled={frozen}
        >
          {feedback === "copied" ? "Copied" : "Copy prompt"}
        </button>
      </div>
      <div role="status" className="oa-mcp-message">
        {feedback === "error" && "Select the prompt and copy it manually."}
      </div>
    </>
  );
}

function Starter({ primary = false }: { primary?: boolean }) {
  return (
    <>
      <p className="oa-mem-ob-card-sub">
        Paste this into an agent connected to Memory, then review its proposal.
      </p>
      <Prompt text={starterPrompt} primary={primary} />
      <MemoryScopes />
    </>
  );
}

function MemoryScopes() {
  return (
    <div className="oa-mem-ob-two-col">
      <div className="oa-mem-ob-mini-box">
        <strong>Global memories</strong>
        <span>Apply across every session and project you work in.</span>
      </div>
      <div className="oa-mem-ob-mini-box">
        <strong>Project memories</strong>
        <span>Load automatically only when working in that specific repo.</span>
      </div>
    </div>
  );
}

/** Desktop handles its own setup. Keep the #4384 starter and URL here. */
function DesktopSteps() {
  const track = useOnboardingEvents();
  const [promptFeedback, setPromptFeedback] = useState<
    "copied" | "error" | null
  >(null);
  const [mcpFeedback, setMcpFeedback] = useState<"copied" | "error" | null>(
    null,
  );
  const mcpUrl = `${window.location.origin}/memory/mcp`;

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(starterPrompt);
      track?.({ event: "onboarding_prompt_copied", source: "memory" });
      setPromptFeedback("copied");
      setTimeout(() => setPromptFeedback(null), 2000);
    } catch {
      setPromptFeedback("error");
    }
  };

  const copyMcp = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setMcpFeedback("copied");
      setTimeout(() => setMcpFeedback(null), 2000);
    } catch {
      setMcpFeedback("error");
    }
  };

  return (
    <>
      <div className="oa-mem-ob-card">
        <h2 className="oa-mem-ob-card-title">
          1. Save your first memory from any connected agent
        </h2>
        <p className="oa-mem-ob-card-sub">
          Paste a starter prompt into Claude, Antigravity, or Codex to create
          your first memory:
        </p>
        <div className="oa-mem-ob-prompt-box">
          <span className="oa-mem-ob-prompt-text">"{starterPrompt}"</span>
          <button
            type="button"
            className={`oa-mem-ob-btn-copy${promptFeedback === "copied" ? " is-copied" : ""}`}
            onClick={() => void copyPrompt()}
            onBlur={() => setPromptFeedback(null)}
          >
            {promptFeedback === "copied" ? "Copied" : "Copy prompt"}
          </button>
        </div>
        <div role="status" className="oa-mcp-message">
          {promptFeedback === "error" &&
            "Select the prompt and copy it manually."}
        </div>
        <MemoryScopes />
      </div>

      <div className="oa-mem-ob-card">
        <h2 className="oa-mem-ob-card-title">
          2. Connect the Memory MCP server (if not connected yet)
        </h2>
        <p className="oa-mem-ob-card-sub">
          Any MCP-compatible agent can read and propose memories through your
          personal Memory endpoint:
        </p>
        <div className="oa-mem-ob-mcp-row">
          <span className="oa-mem-ob-mcp-url">{mcpUrl}</span>
          <button
            type="button"
            className={`oa-mem-ob-btn-copy${mcpFeedback === "copied" ? " is-copied" : ""}`}
            onClick={() => void copyMcp()}
            onBlur={() => setMcpFeedback(null)}
          >
            {mcpFeedback === "copied" ? "Copied" : "Copy URL"}
          </button>
        </div>
        <div role="status" className="oa-mcp-message">
          {mcpFeedback === "error" && "Select the URL and copy it manually."}
        </div>
        <p className="oa-mem-ob-connect-hint">
          Need setup steps? Open{" "}
          <Link
            to="/settings/connections"
            hash={MEMORY_MCP_ANCHOR}
            className="oa-mem-ob-link"
          >
            Settings &gt; AI Apps &amp; Tokens
          </Link>
          .
        </p>
      </div>
    </>
  );
}
