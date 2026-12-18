import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";
import { McpSetup, MEMORY_MCP_ANCHOR } from "../settings/McpSetup";
import { useMemorySetup } from "../settings/useMemorySetup";
import "./memoryConnect.css";

/** Both sealed folder headers and the starter use the same personal server. */
export function MemoryConnect({ label = "Connect agent" }: { label?: string }) {
  const me = useMemorySetup();
  const [open, setOpen] = useState(false);
  if (!me) return null;
  const { mcpUrl } = me.instance;
  return (
    <>
      <button
        type="button"
        className="oa-mem-btn oa-mem-connect"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {label}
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
