import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { canConnectAgents } from "../settings/AgentSetupCard";
import { McpSetup, MEMORY_MCP_ANCHOR } from "../settings/McpSetup";
import "./memoryConnect.css";

/** Both sealed folder headers connect to the same personal Memory server. */
export function MemoryConnect() {
  const enabled = useFlag("memory.enabled");
  const state = useMe();
  const [open, setOpen] = useState(false);
  if (!enabled || state.status !== "authed" || !canConnectAgents(state.me))
    return null;
  const { mcpUrl } = state.me.instance;
  if (!mcpUrl) return null;
  return (
    <>
      <button
        type="button"
        className="oa-mem-btn oa-mem-connect"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        Connect agent
      </button>
      {open && <MemoryDialog mcpUrl={mcpUrl} onClose={() => setOpen(false)} />}
    </>
  );
}

function MemoryDialog({
  mcpUrl,
  onClose,
}: {
  mcpUrl: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      className="oa-mem-connector"
      ref={dialog}
      aria-labelledby="oa-mem-connect-title"
      aria-describedby="oa-mem-connect-lead"
      onCancel={onClose}
    >
      <button
        type="button"
        className="oa-mem-close"
        aria-label="Close"
        onClick={onClose}
      >
        ×
      </button>
      <h2 id="oa-mem-connect-title">Connect an agent to Memory</h2>
      <p className="oa-mcp-note" id="oa-mem-connect-lead">
        Memory is private to you. It uses a separate sign-in from your
        workspace.
      </p>
      <McpSetup mcpUrl={mcpUrl} mode="memory" />
      <div className="oa-mem-connect-footer oa-mcp-note">
        If Desktop or oa-bus already set up Memory, skip this step.{" "}
        <Link to="/settings/connections" hash={MEMORY_MCP_ANCHOR}>
          Manage connections →
        </Link>
      </div>
    </dialog>
  );
}
