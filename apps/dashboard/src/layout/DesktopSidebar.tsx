import type { WorkspaceBridge } from "@oa/desktop-core";
import { SidebarMenuItem, useSidebar } from "@oa/ui/shadcn";
import { Folder, Plus, Radio, Settings } from "lucide-react";
import { useDesktopWorkspace } from "./DesktopWorkspace";
import { toast } from "./toast";
import "./desktop-sidebar.css";

export function DesktopSidebar({ bridge }: { bridge: WorkspaceBridge }) {
  const { state, sync } = useDesktopWorkspace();
  const { setOpenMobile } = useSidebar();
  function run(action: Promise<void>) {
    setOpenMobile(false);
    void action.catch(() =>
      toast({ title: "Desktop action failed", tone: "danger" }),
    );
  }

  return (
    <SidebarMenuItem className="oa-desktop-sidebar">
      <button
        type="button"
        className="desktop-row"
        aria-label={state ? `Agents ${state.liveAgentCount} live` : "Agents"}
        onClick={() => run(bridge.openAgentsPanel())}
      >
        <Radio size={14} />
        <span>Agents</span>
        {state && (
          <span
            className="desktop-count"
            title={`${state.connectedAppCount} connected apps`}
          >
            {state.liveAgentCount}
          </span>
        )}
      </button>
      {sync && (
        <>
          <button
            type="button"
            className="desktop-heading"
            onClick={() => run(bridge.openSyncedFolders())}
          >
            Synced Folders{state && ` (${state.folders.length})`}
          </button>
          <div className="desktop-folders">
            {state?.folders.map(({ id, name, status, syncedCount }) => (
              <button
                type="button"
                key={id}
                className="desktop-row"
                title={name}
                onClick={() => run(bridge.openSyncedFolders(id))}
              >
                <Folder size={14} />
                <span>{name}</span>
                <span className="desktop-count" data-state={status}>
                  {status === "synced"
                    ? syncedCount
                    : status[0].toUpperCase() + status.slice(1)}
                </span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className="desktop-add"
            onClick={() => run(bridge.pickAndAddFolder())}
          >
            <Plus size={13} /> Sync a folder
          </button>
        </>
      )}
      {bridge.openDesktopSettings && (
        <button
          type="button"
          className="desktop-row"
          onClick={() => {
            if (bridge.openDesktopSettings) run(bridge.openDesktopSettings());
          }}
        >
          <Settings size={14} />
          <span>Desktop Settings</span>
        </button>
      )}
    </SidebarMenuItem>
  );
}
