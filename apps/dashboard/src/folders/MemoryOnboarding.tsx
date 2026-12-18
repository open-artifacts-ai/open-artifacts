import { Link } from "@tanstack/react-router";
import { Lock, Sparkles } from "lucide-react";
import { useState } from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { PAGE } from "../library/ui";
import { MEMORY_MCP_ANCHOR } from "../settings/McpSetup";
import "./folderTree.css";

/**
 * #4384: Calm 0-memories onboarding view, shown at /memory when the user has
 * no saved memories (or when the sealed Memory folder doesn't exist yet).
 * Design of record: /tmp/dor-4384.html v2, "purple_sparkles" option.
 */
export function MemoryOnboarding() {
  useDocumentTitle("Memory");
  const track = useOnboardingEvents();
  const [promptCopied, setPromptCopied] = useState(false);
  const [mcpCopied, setMcpCopied] = useState(false);

  const starterPrompt =
    "Remember as a global always-on rule: keep replies concise and lead with the result.";
  const mcpUrl = `${window.location.origin}/memory/mcp`;

  const copyPrompt = () => {
    void navigator.clipboard.writeText(starterPrompt).then(() => {
      track?.({ event: "onboarding_prompt_copied", source: "memory" });
      setPromptCopied(true);
      setTimeout(() => setPromptCopied(false), 2000);
    });
  };

  const copyMcp = () => {
    void navigator.clipboard.writeText(mcpUrl).then(() => {
      setMcpCopied(true);
      setTimeout(() => setMcpCopied(false), 2000);
    });
  };

  return (
    <section className={PAGE} data-memory-onboarding="">
      <div className="oa-mem-ob-wrap">
        <div className="oa-mem-ob-hero">
          <div className="oa-mem-ob-icon-tile">
            <Sparkles size={20} strokeWidth={1.9} aria-hidden="true" />
          </div>
          <h1 className="oa-mem-ob-h1">
            Teach your agents how you like to work
          </h1>
          <p className="oa-mem-ob-lead">
            Memory keeps your preferences, standing rules, and project context
            synced across every agent session. Start with one sentence, and you
            can edit, move, or remove memories here anytime.
          </p>
        </div>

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
              className={`oa-mem-ob-btn-copy${promptCopied ? " is-copied" : ""}`}
              onClick={copyPrompt}
            >
              {promptCopied ? "Copied" : "Copy prompt"}
            </button>
          </div>
          <div className="oa-mem-ob-two-col">
            <div className="oa-mem-ob-mini-box">
              <strong>Global memories</strong>
              <span>Apply across every session and project you work in.</span>
            </div>
            <div className="oa-mem-ob-mini-box">
              <strong>Project memories</strong>
              <span>
                Load automatically only when working in that specific repo.
              </span>
            </div>
          </div>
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
              className={`oa-mem-ob-btn-copy${mcpCopied ? " is-copied" : ""}`}
              onClick={copyMcp}
            >
              {mcpCopied ? "Copied" : "Copy URL"}
            </button>
          </div>
          <p className="oa-mem-ob-connect-hint">
            Need setup steps? Open{" "}
            <Link
              to="/settings/connections"
              hash={MEMORY_MCP_ANCHOR}
              className="oa-mem-ob-link"
            >
              Settings &gt; Connections
            </Link>
            .
          </p>
        </div>

        <div className="oa-mem-ob-privacy" data-memory-privacy="">
          <Lock
            size={15}
            strokeWidth={2}
            aria-hidden="true"
            className="oa-mem-ob-privacy-icon"
          />
          <span>
            <strong>Private to you, never shared.</strong> Memories are scoped
            strictly to your account (even in team workspaces), and Always-on
            rule proposals always require your approval before loading at
            session start.
          </span>
        </div>
      </div>
    </section>
  );
}
