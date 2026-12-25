import type { ConnectorId, DesktopAuthIssue } from "@oa/desktop-core";
import type { SignInFailure } from "../sign-in.ts";

export type DesktopOs = "mac" | "win";
export type DesktopTheme = "light" | "dark";

/**
 * A recovery card that takes the whole window (Recovery & Offline, Edge-States
 * Companion DoR v11 #7). The other two recovery cards sit inside the shell.
 */
export type SoloRecovery = Extract<
  DesktopAuthIssue,
  "expired" | "keychain_unavailable"
>;

export type BusState =
  | "running"
  | "offline"
  | "stopped"
  | "starting"
  | "restarting"
  | "error";

export type ConnectorUiStatus =
  | "unreadable"
  | "settings_added"
  | "checking"
  | "checking_request"
  | "auth"
  | "timeout"
  | "wrong"
  | "starting"
  | "retrying"
  | "stopped"
  | "confirm"
  | "backup"
  | "repairing"
  | "copyfail"
  | "changed"
  | "restored"
  | "restorefail"
  | "installed"
  | "config_error"
  | "needs_reconnect"
  | "connecting"
  | "disconnecting"
  | "connected"
  | "not_installed"
  | "update_available"
  | "restart_needed"
  | "failed"
  | "remote_only";

export interface ConnectorItemState {
  /** Last scan, while a local action is in flight. */
  readonly detectedStatus?: ConnectorUiStatus;
  readonly backup?: boolean;
  readonly configured?: boolean;
  readonly localVerified?: boolean;
  readonly memoryFailed?: boolean;
  readonly canRestart?: boolean;
  readonly error?: string;
  readonly proof?: { artifactId?: string; delivered: boolean };
  readonly id: ConnectorId | "gemini";
  readonly displayName: string;
  readonly subtitle?: string;
  readonly workspaceHost?: string;
  readonly configPath: string | null;
  readonly detected: boolean;
  readonly status: ConnectorUiStatus;
  readonly note?: string;
  readonly manualSnippet?: string;
  /** A Restart click could not restart the app; the person has to. */
  readonly restartFailed?: boolean;
  readonly disconnectFailed?: boolean;
}

export type UpdateBannerState =
  | { readonly status: "idle" }
  | {
      readonly status: "downloading";
      readonly version: string;
      readonly percent: number;
    }
  | {
      readonly status: "ready";
      readonly version: string;
      readonly releaseNotes: readonly string[];
    };

export interface SkippedFileEntry {
  readonly path: string;
  readonly reason: string;
}

export type FolderArtifact = import("@oa/local-sync").FolderArtifact;
export interface SyncedFolderState {
  readonly artifacts?: readonly FolderArtifact[];
  readonly errorMessage?: string;
  readonly syncOff?: boolean;
  readonly nextRetryAt?: number;
  readonly queuedEditCount?: number;
  readonly id: string;
  readonly name: string;
  readonly localPath: string;
  readonly syncedCount: number;
  readonly hasCompletedScan?: boolean;
  readonly status: "synced" | "syncing" | "paused" | "error";
  readonly skippedFiles: readonly SkippedFileEntry[];
  readonly serverUnreachable?: {
    readonly retryInSeconds: number;
    readonly queuedEdits: number;
  };
}

export interface QuickOpenItem {
  readonly version?: number;
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly kind:
    | "tab"
    | "folder"
    | "action"
    | "export"
    | "artifact"
    | "instance";
  readonly badge?: string;
}

export type SignInMode =
  | "opening"
  | "input"
  | "waiting"
  | "error"
  | SignInFailure;
