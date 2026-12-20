import { useSidebar } from "@oa/ui/shadcn";
import { useState } from "react";
import { useDesktopWorkspace } from "./DesktopWorkspace";
import { toast } from "./toast";
import "./desktop-sidebar.css";

export function DesktopSidebar() {
  const { bridge, state, sync } = useDesktopWorkspace();
  const { setOpenMobile } = useSidebar();
  const [expanded, setExpanded] = useState(false);
  if (!bridge || !sync) return null;
  function open(id?: string) {
    setOpenMobile(false);
    void bridge
      ?.openSyncedFolders(id)
      .catch(() => toast({ title: "Desktop action failed", tone: "danger" }));
  }
  return (
    <>
      <button
        type="button"
        className="sync-root"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          viewBox="0 0 24 24"
        >
          <path d="M20 10V7a2 2 0 0 0-2-2h-7L9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h5M21 13a5 5 0 0 0-9 2m0 4a5 5 0 0 0 9-2M21 10v4h-4m-5 8v-4h4" />
        </svg>
        <span className="sync-root-label">Synced Folders</span>
        <small aria-hidden="true">{expanded ? "⌃" : "⌄"}</small>
      </button>
      {expanded && (
        <>
          {state?.folders.map(({ id, name, status, syncedCount }) => (
            <button
              type="button"
              key={id}
              title={name}
              className="sync-root child"
              onClick={() => open(id)}
            >
              <span className="sync-root-label">{name}</span>
              <small>
                {status === "synced"
                  ? syncedCount
                  : status[0].toUpperCase() + status.slice(1)}
              </small>
            </button>
          ))}
          <button
            type="button"
            className="sync-root child"
            onClick={() => open()}
          >
            <span className="sync-root-label">Manage folders</span>
          </button>
        </>
      )}
    </>
  );
}
