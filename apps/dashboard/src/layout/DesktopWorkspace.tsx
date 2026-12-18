import type { DesktopSidebarState, WorkspaceBridge } from "@oa/desktop-core";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useFlag } from "../api/useFlag";
import { toast } from "./toast";
import "./synced-pill.css";

type Folder = DesktopSidebarState["folders"][number];
const labels = {
  synced: "Synced",
  paused: "Paused",
  error: "Error",
  offline: "Offline",
} as const;
interface Workspace {
  bridge?: WorkspaceBridge;
  state?: DesktopSidebarState;
  sync: boolean;
  byArtifact?: ReadonlyMap<string, Folder>;
}
const DesktopWorkspace = createContext<Workspace>({ sync: false });
export function useDesktopWorkspace() {
  return useContext(DesktopWorkspace);
}

function subscribeReady(cb: () => void) {
  window.addEventListener("oa-desktop-ready", cb);
  return () => window.removeEventListener("oa-desktop-ready", cb);
}

function useWorkspaceBridge() {
  const enabled = useFlag("desktop.app");
  const bridge = useSyncExternalStore(
    subscribeReady,
    () => window.oaDesktop,
    () => undefined,
  );
  return enabled && bridge?.isDesktop ? bridge : undefined;
}

// One subscription per workspace, including viewers without a sidebar.
export function DesktopWorkspaceProvider({
  children,
}: {
  children: ReactNode;
}) {
  const bridge = useWorkspaceBridge();
  const sync = useFlag("desktop.local_sync");
  const [snapshot, setSnapshot] = useState<{
    bridge: WorkspaceBridge;
    state: DesktopSidebarState;
  }>();
  useEffect(() => {
    if (!bridge) {
      setSnapshot(undefined);
      return;
    }
    let pending = true;
    const unsubscribe = bridge.subscribeDesktopSidebarState((next) => {
      pending = false;
      setSnapshot({ bridge, state: next });
    });
    void bridge
      .getDesktopSidebarState()
      .then((next) => {
        if (pending) setSnapshot({ bridge, state: next });
      })
      .catch(() => undefined);
    return () => {
      pending = false;
      unsubscribe();
    };
  }, [bridge]);

  const state = snapshot?.bridge === bridge ? snapshot?.state : undefined;
  const value = useMemo(() => {
    const byArtifact = new Map<string, Folder>();
    if (sync && state) {
      for (const folder of state.folders) {
        if (!Object.hasOwn(labels, folder.status)) continue;
        for (const id of folder.syncedArtifactIds ?? [])
          byArtifact.set(id, folder);
      }
    }
    return { bridge, sync, state, byArtifact };
  }, [bridge, sync, state]);
  return (
    <DesktopWorkspace.Provider value={value}>
      {children}
    </DesktopWorkspace.Provider>
  );
}

export function SyncedPill({
  artifactId,
  doc = false,
  workspaceFolderName,
}: {
  artifactId: string;
  doc?: boolean;
  workspaceFolderName?: string;
}) {
  const { bridge, byArtifact } = useDesktopWorkspace();
  const folder = byArtifact?.get(artifactId);
  if (!bridge || !folder || folder.status === "syncing") return null;
  const label =
    doc && folder.status === "synced"
      ? "Synced to disk"
      : labels[folder.status];
  return (
    <button
      type="button"
      className="oa-synced-link"
      aria-label={`${label} · Open ${folder.name} in Synced Folders`}
      aria-description={folder.syncExplanation}
      title={[folder.name, folder.syncExplanation].filter(Boolean).join(" · ")}
      data-same-folder-name={
        workspaceFolderName === folder.name ? "" : undefined
      }
      onClick={(event) => {
        event.stopPropagation();
        void bridge
          .openSyncedFolders(folder.id)
          .catch(() =>
            toast({ title: "Desktop action failed", tone: "danger" }),
          );
      }}
    >
      <span className="oa-synced-pill" data-state={folder.status}>
        {label}
      </span>
      {doc && <span className="truncate">{folder.name}</span>}
    </button>
  );
}
