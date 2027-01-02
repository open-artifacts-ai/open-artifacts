import type { ConnectorDocsId, ConnectorId } from "@oa/desktop-core";
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  useDialogFocusTrap,
  useDismissablePopover,
} from "../hooks/useDialogFocusTrap.ts";
import "./instances.css";

export type InstanceUiStatus = "connected" | "paused" | "needs_signin";

export interface InstanceUiSummary {
  readonly instanceId: string;
  readonly origin: string;
  readonly host: string;
  readonly label: string;
  readonly status: InstanceUiStatus;
  readonly isActive: boolean;
  readonly folderCount: number;
  readonly pendingChangesCount: number;
  readonly connectorIds: readonly ConnectorId[];
  readonly duplicateLabel: boolean;
}

export interface InstanceUiFolder {
  readonly folderId: string;
  readonly instanceId: string | null;
  readonly instanceOrigin: string;
  readonly instanceHost: string;
  readonly remoteFolderId: string | null;
  readonly rootPath: string;
  readonly displayName: string;
  readonly paused: boolean;
  readonly status: "synced" | "paused" | "pending" | "error";
  readonly pendingCount: number;
}

export type InstanceDialogMode =
  | "add"
  | "manage"
  | "out"
  | "remove"
  | "folder"
  | "apps";

export interface ConnectorGrantOption {
  readonly id: ConnectorDocsId;
  readonly displayName: string;
}

export function instanceMarkTone(index: number): string {
  const mod = Math.abs(index) % 4;
  return mod === 0 ? "m0" : mod === 1 ? "m1" : mod === 2 ? "m2" : "m3";
}

export function workspaceMonogram(label: string): string {
  const words = label
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`.toUpperCase();
  }
  const single = words[0] ?? label.trim();
  return single.slice(0, 2).toUpperCase() || "OA";
}

export function instanceStatusText(status: InstanceUiStatus): string {
  if (status === "connected") return "Connected";
  if (status === "paused") return "Offline";
  return "Sign in needed";
}

export function instanceStatusTone(
  status: InstanceUiStatus,
): "ok" | "warn" | "err" {
  return status === "connected" ? "ok" : "warn";
}

export function validateInstanceAddress(
  raw: string,
  existingOrigins: readonly string[],
  allowDevHttp = false,
): { ok: true; origin: string; host: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter an HTTPS host without a path." };
  }
  try {
    const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    const isLoopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]";
    const validScheme =
      parsed.protocol === "https:" ||
      (allowDevHttp && isLoopback && parsed.protocol === "http:");
    if (
      !validScheme ||
      (!parsed.hostname.includes(".") && !(allowDevHttp && isLoopback)) ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return { ok: false, error: "Enter an HTTPS host without a path." };
    }
    const normalized = parsed.origin;
    if (existingOrigins.some((origin) => origin === normalized)) {
      return {
        ok: false,
        error: "Already added. Select this instance in the switcher.",
      };
    }
    return { ok: true, origin: normalized, host: parsed.host };
  } catch {
    return { ok: false, error: "Enter an HTTPS host without a path." };
  }
}

export function InstanceMark({
  label,
  index,
  compact = false,
}: {
  label: string;
  index: number;
  compact?: boolean;
}) {
  const initial = (label.trim()[0] ?? "?").toUpperCase();
  return (
    <span
      className={`oa-inst-mark ${instanceMarkTone(index)}${compact ? " compact" : ""}`}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
}

export function InstanceStatusLabel({
  status,
  suffix,
}: {
  status: InstanceUiStatus;
  suffix?: string;
}) {
  const tone = instanceStatusTone(status);
  return (
    <span className={`oa-inst-status ${tone}`}>
      ● {instanceStatusText(status)}
      {suffix ? ` · ${suffix}` : ""}
    </span>
  );
}

export function InstanceGlyph({
  kind,
}: {
  kind: "arrow" | "down" | "plus" | "check" | "gear";
}) {
  const path =
    kind === "arrow"
      ? "M6 18 18 6 M7 6h11v11"
      : kind === "down"
        ? "m6 9 6 6 6-6"
        : kind === "plus"
          ? "M12 5v14 M5 12h14"
          : kind === "check"
            ? "m5 12 4 4L19 6"
            : "M4 7h16M4 17h16M8 4v6m8 4v6";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}

export interface InstanceSwitcherPopoverProps {
  open: boolean;
  instances: readonly InstanceUiSummary[];
  activeInstanceId: string | null;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onSwitch: (instanceId: string) => void;
  onOpenWindow: (instanceId: string) => void;
  onAdd: () => void;
  onManage: () => void;
  onClose: () => void;
}

/**
 * Instance switcher popover ported from DoR rJwehZ6LbdAZFoKF (`Switch instance`).
 * Always displays full hostnames so matching labels stay unambiguous.
 */
export function InstanceSwitcherPopover({
  open,
  instances,
  activeInstanceId,
  triggerRef,
  onSwitch,
  onOpenWindow,
  onAdd,
  onManage,
  onClose,
}: InstanceSwitcherPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  useDismissablePopover(open, popRef, onClose, triggerRef);
  useEffect(() => {
    if (open) {
      popRef.current?.querySelector<HTMLButtonElement>("button")?.focus({
        preventScroll: true,
      });
    }
  }, [open]);

  if (!open) return null;

  return (
    <div
      ref={popRef}
      className="oa-inst-pop"
      role="dialog"
      aria-label="Switch instance"
    >
      <div className="oa-inst-pop-label">Switch instance</div>
      {instances.map((inst, index) => {
        const isCurrent = inst.instanceId === activeInstanceId;
        return (
          <div
            key={inst.instanceId}
            className="oa-inst-pop-row"
            data-instance-host={inst.host}
          >
            <button
              type="button"
              className="oa-inst-pick"
              aria-current={isCurrent ? "true" : undefined}
              onClick={() => {
                onClose();
                onSwitch(inst.instanceId);
              }}
            >
              <InstanceMark label={inst.label} index={index} />
              <span className="oa-inst-pick-meta">
                <span className="oa-inst-pick-title">
                  <span>{inst.label}</span>
                  {isCurrent && <InstanceGlyph kind="check" />}
                </span>
                <span className="oa-inst-host">{inst.host}</span>
                <InstanceStatusLabel status={inst.status} />
              </span>
            </button>
            <button
              type="button"
              className="oa-inst-open-win"
              aria-label={`Open ${inst.host} in new window`}
              title="Open in new window"
              onClick={() => {
                onClose();
                onOpenWindow(inst.instanceId);
              }}
            >
              <InstanceGlyph kind="arrow" />
            </button>
          </div>
        );
      })}
      <hr />
      <button
        type="button"
        className="oa-inst-pop-action"
        onClick={() => {
          onClose();
          onAdd();
        }}
      >
        <InstanceGlyph kind="plus" />
        Add instance
      </button>
      <button
        type="button"
        className="oa-inst-pop-action"
        onClick={() => {
          onClose();
          onManage();
        }}
      >
        <InstanceGlyph kind="gear" />
        Manage instances
      </button>
    </div>
  );
}

export interface InstancesSettingsSectionProps {
  instances: readonly InstanceUiSummary[];
  activeInstanceId: string | null;
  notice?: string;
  error?: string;
  /** #6175: Render v9 Workspaces page heading + Saved instances card with header Add workspace button. */
  redesigned?: boolean;
  onSwitch: (instanceId: string) => void;
  onReconnect: (instanceId: string) => void;
  onManage: (instanceId: string) => void;
  onAdd: () => void;
}

/**
 * Settings -> Instances section matching DoR rJwehZ6LbdAZFoKF (and DoR v9 Workspaces when redesigned).
 */
export function InstancesSettingsSection({
  instances,
  activeInstanceId,
  notice,
  error,
  redesigned = false,
  onSwitch,
  onReconnect,
  onManage,
  onAdd,
}: InstancesSettingsSectionProps) {
  const rows =
    instances.length === 0 ? (
      <div className="oa-inst-row">
        <div className="oa-inst-row-meta">
          <div className="oa-inst-row-title">
            <strong>
              {redesigned ? "No workspaces saved" : "No instances connected"}
            </strong>
          </div>
          <span className="oa-inst-host">
            Add an Open Artifacts address to get started.
          </span>
        </div>
      </div>
    ) : (
      instances.map((inst, index) => {
        const isCurrent = inst.instanceId === activeInstanceId;
        return (
          <div key={inst.instanceId} className="oa-inst-row">
            {redesigned ? (
              <span
                className={`oa-d-ws-tile${isCurrent ? " current" : ""}`}
                aria-hidden="true"
              >
                {workspaceMonogram(inst.label)}
              </span>
            ) : (
              <InstanceMark label={inst.label} index={index} />
            )}
            <div className="oa-inst-row-meta">
              <div className="oa-inst-row-title">
                <span className="oa-d-row-title">
                  <strong>{inst.label}</strong>
                  {isCurrent &&
                    (redesigned ? (
                      <span className="oa-d-pill accent">Current</span>
                    ) : (
                      " · Current"
                    ))}
                </span>
              </div>
              <span className={`oa-inst-host${redesigned ? " oa-d-mono" : ""}`}>
                {inst.host}
              </span>
              {(!redesigned || inst.status !== "connected") && (
                <InstanceStatusLabel status={inst.status} />
              )}
            </div>
            <div className="oa-inst-row-actions">
              {inst.status !== "connected" ? (
                <button
                  type="button"
                  className="oa-inst-btn"
                  onClick={() => onReconnect(inst.instanceId)}
                >
                  {inst.status === "paused" ? "Reconnect" : "Sign in"}
                </button>
              ) : !isCurrent ? (
                <button
                  type="button"
                  className="oa-inst-btn"
                  onClick={() => onSwitch(inst.instanceId)}
                >
                  Switch
                </button>
              ) : null}
              <button
                type="button"
                className={
                  redesigned && isCurrent ? "oa-d-btn-ghost" : "oa-inst-btn"
                }
                onClick={() => onManage(inst.instanceId)}
              >
                Manage
              </button>
            </div>
          </div>
        );
      })
    );

  if (redesigned) {
    return (
      <div className="oa-d-stack" data-desktop-workspaces="">
        <div className="oa-d-page-head">
          <h1>Workspaces</h1>
          <p>Saved workspace instances connected to this Desktop app.</p>
        </div>
        {notice && (
          <div role="status" className="oa-inst-note">
            {notice}
          </div>
        )}
        {error && (
          <div role="alert" className="oa-inst-alert">
            {error}
          </div>
        )}
        <section className="oa-d-card" aria-label="Saved instances">
          <div className="oa-d-card-head">
            <div className="oa-d-card-head-text">
              <h2>Saved instances</h2>
              <p>
                Switch between hosted and self-hosted workspaces at any time.
              </p>
            </div>
            <button type="button" className="oa-d-btn-primary" onClick={onAdd}>
              Add workspace
            </button>
          </div>
          <div className="oa-inst-box">{rows}</div>
        </section>
      </div>
    );
  }

  return (
    <div>
      <h3>Instances</h3>
      <p className="oa-inst-section-sub">
        Switch here or use the title bar. Other instances stay connected.
      </p>
      {notice && (
        <div role="status" className="oa-inst-note">
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" className="oa-inst-alert">
          {error}
        </div>
      )}
      <div className="oa-inst-box">{rows}</div>
      <button type="button" className="oa-inst-btn primary" onClick={onAdd}>
        Add instance
      </button>
    </div>
  );
}

export interface InstanceDialogProps {
  mode: InstanceDialogMode | null;
  target: InstanceUiSummary | null;
  instances: readonly InstanceUiSummary[];
  activeInstanceId: string | null;
  connector?: ConnectorGrantOption | null;
  connectorGrants?: readonly string[];
  allowDevHttp?: boolean;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onAddSubmit: (origin: string) => void;
  onOpenSignOut: (instanceId: string) => void;
  onOpenRemove: (instanceId: string) => void;
  onSignIn: (instanceId: string) => void;
  onConfirmSignOut: (instanceId: string) => void;
  onConfirmRemove: (instanceId: string) => void;
  onReconnect: (instanceId: string) => void;
  onPickFolderForInstance: (instanceId: string) => void;
  onSaveConnectorGrants: (
    connectorId: ConnectorDocsId,
    instanceIds: string[],
  ) => void;
}

/**
 * Multi-instance modal dialogs ported from DoR rJwehZ6LbdAZFoKF:
 * Add instance, Manage instance, Sign out confirmation, Remove confirmation,
 * Set sync destination, and AI app instance access checkboxes.
 */
export function InstanceDialog({
  mode,
  target,
  instances,
  activeInstanceId,
  connector,
  connectorGrants = [],
  allowDevHttp = false,
  busy = false,
  error = "",
  onClose,
  onAddSubmit,
  onOpenSignOut,
  onOpenRemove,
  onSignIn,
  onConfirmSignOut,
  onConfirmRemove,
  onReconnect,
  onPickFolderForInstance,
  onSaveConnectorGrants,
}: InstanceDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [address, setAddress] = useState("");
  const [localError, setLocalError] = useState("");
  const [destId, setDestId] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  useDialogFocusTrap(dialogRef, mode !== null, onClose);

  const latestRef = useRef({ instances, activeInstanceId, connectorGrants });
  latestRef.current = { instances, activeInstanceId, connectorGrants };
  const dialogKey = mode
    ? `${mode}:${target?.instanceId ?? ""}:${connector?.id ?? ""}`
    : null;
  const prevBusyRef = useRef(busy);

  useEffect(() => {
    if (!dialogKey || !mode) return;
    const {
      instances: currentInstances,
      activeInstanceId: currentActiveId,
      connectorGrants: currentGrants,
    } = latestRef.current;
    setLocalError("");
    if (mode === "add") {
      setAddress("");
    }
    if (mode === "folder") {
      const connectedList = currentInstances.filter(
        (i) => i.status === "connected",
      );
      const preferred =
        connectedList.find((i) => i.instanceId === currentActiveId) ??
        connectedList[0];
      setDestId(preferred?.instanceId ?? "");
    }
    if (mode === "apps") {
      // Strictly preserve existing grants; newly added instances start unchecked.
      const connectedIds = new Set(
        currentInstances
          .filter((i) => i.status === "connected")
          .map((i) => i.instanceId),
      );
      setSelectedIds(currentGrants.filter((id) => connectedIds.has(id)));
    }
  }, [dialogKey, mode]);

  // Reconcile checkboxes back to rolled-back grants when Save access finishes with an error.
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = busy;
    if (wasBusy && !busy && mode === "apps" && error) {
      const { instances: currentInstances, connectorGrants: currentGrants } =
        latestRef.current;
      const connectedIds = new Set(
        currentInstances
          .filter((i) => i.status === "connected")
          .map((i) => i.instanceId),
      );
      setSelectedIds(currentGrants.filter((id) => connectedIds.has(id)));
    }
  }, [busy, mode, error]);

  if (!mode) return null;

  const displayError = error || localError;
  const connected = instances.filter((i) => i.status === "connected");

  const submitAdd = () => {
    const check = validateInstanceAddress(
      address,
      instances.map((i) => i.origin),
      allowDevHttp,
    );
    if (!check.ok) {
      setLocalError(check.error);
      return;
    }
    setLocalError("");
    onAddSubmit(check.origin);
  };

  let heading = "";
  let body: React.ReactNode = null;
  let cancelLabel = "Cancel";
  let actions: React.ReactNode = null;

  if (mode === "add") {
    heading = "Add instance";
    body = (
      <>
        <p>Enter your Open Artifacts address.</p>
        <input
          type="text"
          className="oa-inst-input"
          aria-label="Instance address"
          placeholder="team.example.com"
          value={address}
          disabled={busy}
          onChange={(e) => {
            setAddress(e.target.value);
            if (localError) setLocalError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submitAdd();
            }
          }}
        />
      </>
    );
    actions = (
      <button
        type="button"
        className="oa-inst-btn primary"
        disabled={busy}
        onClick={submitAdd}
      >
        Continue
      </button>
    );
  } else if (mode === "manage" && target) {
    heading = target.label;
    cancelLabel = "Close";
    body = (
      <>
        <p>{target.host}</p>
        <p>
          <InstanceStatusLabel status={target.status} /> · {target.folderCount}{" "}
          {target.folderCount === 1 ? "folder" : "folders"} ·{" "}
          {target.connectorIds.length}{" "}
          {target.connectorIds.length === 1 ? "AI app" : "AI apps"}
        </p>
      </>
    );
    actions = (
      <>
        <button
          type="button"
          className="oa-inst-btn err"
          disabled={busy}
          onClick={() => onOpenRemove(target.instanceId)}
        >
          Remove…
        </button>
        {target.status !== "connected" ? (
          <button
            type="button"
            className="oa-inst-btn primary"
            disabled={busy}
            onClick={() => onSignIn(target.instanceId)}
          >
            Sign in
          </button>
        ) : (
          <button
            type="button"
            className="oa-inst-btn"
            disabled={busy}
            onClick={() => onOpenSignOut(target.instanceId)}
          >
            Sign out…
          </button>
        )}
      </>
    );
  } else if ((mode === "remove" || mode === "out") && target) {
    const isRemove = mode === "remove";
    const blocked = target.pendingChangesCount > 0;
    heading = isRemove
      ? `Remove ${target.label}?`
      : `Sign out of ${target.label}?`;
    body = (
      <>
        <p>{target.host}</p>
        <p>
          {blocked
            ? `Reconnect to sync pending edits before continuing. (${target.pendingChangesCount} pending ${target.pendingChangesCount === 1 ? "change" : "changes"})`
            : isRemove
              ? "Clears this instance’s local session, tabs, cache and sync connections. Local files and remote content stay intact."
              : "Pauses folder sync and AI access for this instance. Sign in again to resume."}
        </p>
        <p>Other instances stay connected.</p>
      </>
    );
    actions = blocked ? (
      <button
        type="button"
        className="oa-inst-btn"
        disabled={busy}
        onClick={() => onReconnect(target.instanceId)}
      >
        Reconnect
      </button>
    ) : (
      <button
        type="button"
        className="oa-inst-btn err"
        disabled={busy}
        onClick={() =>
          isRemove
            ? onConfirmRemove(target.instanceId)
            : onConfirmSignOut(target.instanceId)
        }
      >
        {isRemove ? "Remove instance" : "Sign out"}
      </button>
    );
  } else if (mode === "folder") {
    heading = "Set sync destination";
    body = (
      <>
        <p>Each local folder syncs to one destination.</p>
        <label className="oa-inst-field-label" htmlFor="oa-inst-folder-dest">
          Instance
        </label>
        <select
          id="oa-inst-folder-dest"
          className="oa-inst-select"
          value={destId}
          disabled={busy || connected.length === 0}
          onChange={(e) => setDestId(e.target.value)}
        >
          {connected.map((inst) => (
            <option key={inst.instanceId} value={inst.instanceId}>
              {inst.host}
            </option>
          ))}
        </select>
      </>
    );
    actions = (
      <button
        type="button"
        className="oa-inst-btn primary"
        disabled={busy || !destId}
        onClick={() => {
          if (!destId) {
            setLocalError("Connect an instance first.");
            return;
          }
          onPickFolderForInstance(destId);
        }}
      >
        Choose folder
      </button>
    );
  } else if (mode === "apps" && connector) {
    heading = connector.displayName;
    body = (
      <>
        <p>Allow this app to connect to the selected instances.</p>
        <div className="oa-inst-box">
          {instances.map((inst) => {
            const disabled = busy || inst.status !== "connected";
            const checked = selectedIds.includes(inst.instanceId);
            return (
              <label key={inst.instanceId} className="oa-inst-check-row">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...new Set([...selectedIds, inst.instanceId])]
                      : selectedIds.filter((id) => id !== inst.instanceId);
                    setSelectedIds(next);
                  }}
                />
                <span className="oa-inst-check-host">{inst.host}</span>
                <InstanceStatusLabel status={inst.status} />
              </label>
            );
          })}
        </div>
      </>
    );
    actions = (
      <button
        type="button"
        className="oa-inst-btn primary"
        disabled={busy}
        onClick={() => onSaveConnectorGrants(connector.id, selectedIds)}
      >
        Save access
      </button>
    );
  } else {
    return null;
  }

  return (
    <div className="oa-inst-veil">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="oa-inst-dialog-heading"
        className="oa-inst-modal"
      >
        <h2 id="oa-inst-dialog-heading">{heading}</h2>
        {body}
        {displayError && (
          <div className="oa-inst-feedback" role="alert">
            {displayError}
          </div>
        )}
        <footer className="oa-inst-modal-footer">
          <button
            type="button"
            className="oa-inst-btn"
            disabled={busy}
            onClick={onClose}
          >
            {cancelLabel}
          </button>
          {actions}
        </footer>
      </div>
    </div>
  );
}
