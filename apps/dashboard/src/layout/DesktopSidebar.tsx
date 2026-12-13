import type { DesktopSidebarState, WorkspaceBridge } from "@oa/desktop-core";
import { SidebarMenuItem, useSidebar } from "@oa/ui/shadcn";
import { Folder, Plus, Radio, Settings } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useFlag } from "../api/useFlag";
import { toast } from "./toast";
import "./desktop-sidebar.css";

function subscribeReady(cb: () => void) {
  window.addEventListener("oa-desktop-ready", cb);
  return () => window.removeEventListener("oa-desktop-ready", cb);
}

export function useWorkspaceBridge() {
  const enabled = useFlag("desktop.app");
  const bridge = useSyncExternalStore(
    subscribeReady,
    () => window.oaDesktop,
    () => undefined,
  );
  return enabled && bridge?.isDesktop ? bridge : undefined;
}

export function DesktopSidebar({ bridge }: { bridge: WorkspaceBridge }) {
  const sync = useFlag("desktop.local_sync");
  const { setOpenMobile } = useSidebar();
  const [state, setState] = useState<DesktopSidebarState>();
  useEffect(() => {
    let pending = true;
    const unsubscribe = bridge.subscribeDesktopSidebarState((next) => {
      pending = false;
      setState(next);
    });
    void bridge
      .getDesktopSidebarState()
      .then((next) => {
        if (pending) setState(next);
      })
      .catch(() => undefined);
    return () => {
      pending = false;
      unsubscribe();
    };
  }, [bridge]);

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
