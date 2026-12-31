// #6139: Inline personal connector approval & elicitation card inside LibraryThreadAssistant.
// Ported pixel-for-pixel from approved Design of Record gQGWxnVNPVXfYcJQ v3.
import type {
  LibraryApprovalDecision,
  LibraryApprovalScope,
  LibraryConnectorApproval,
} from "@oa/shared";
import {
  Ban,
  Check,
  ChevronDown,
  CircleAlert,
  Clock,
  Lock,
  Shield,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ConnectorLogo } from "../../connectors/logos";

type Props = {
  approval: LibraryConnectorApproval;
  /** Non-null while an optimistic decision request is in flight for this card. */
  pendingDecision: LibraryApprovalDecision | null;
  /** Inline rollback error shown when a server refusal or network error occurs. */
  inlineError?: string | null;
  onDecide: (decision: LibraryApprovalDecision) => void;
  onRetry?: () => void;
};

function OaBrandMark() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <path
        fill="currentColor"
        d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
      />
      <path
        fill="var(--oa-accent)"
        d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
      />
    </svg>
  );
}

function ConnectorTileIcon({
  presetId,
  connectorName,
}: {
  presetId?: string | null;
  connectorName: string;
}) {
  const normalized = (presetId ?? "").toLowerCase();
  const inferredPreset =
    normalized ||
    (/gmail/i.test(connectorName)
      ? "gmail"
      : /drive/i.test(connectorName)
        ? "google-drive"
        : /calendar/i.test(connectorName)
          ? "google-calendar"
          : /open\s*artifacts/i.test(connectorName)
            ? "open-artifacts"
            : null);

  return (
    <span
      className="oa-lib-conn-ico"
      data-connector-tile={inferredPreset ?? "custom"}
      aria-hidden="true"
    >
      {inferredPreset === "open-artifacts" ? (
        <OaBrandMark />
      ) : (
        <ConnectorLogo
          presetId={inferredPreset}
          className="oa-lib-conn-logo-inner"
        />
      )}
    </span>
  );
}

function formatShortTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatExpiresIn(expiresMs: number, nowMs: number): string {
  const diffMs = Math.max(0, expiresMs - nowMs);
  const mins = Math.max(1, Math.ceil(diffMs / 60_000));
  return `Expires in ${mins}m`;
}

function formatScopeCopy(
  scope: LibraryApprovalScope,
  connectorName: string,
  access: "read" | "write",
) {
  if (scope === "1h") {
    return {
      label: "Allow for 1 hour",
      chipText: "Allowed for 1 hour",
      summaryText:
        access === "read"
          ? `Allowed ${connectorName} read · for 1 hour`
          : `Allowed ${connectorName} writes · for 1 hour`,
    };
  }
  if (scope === "always") {
    return {
      label: "Allow always",
      chipText: "Allowed always",
      summaryText:
        access === "read"
          ? `Allowed ${connectorName} read · always`
          : `Allowed ${connectorName} writes · always`,
    };
  }
  return {
    label: "Allow once",
    chipText: access === "write" ? "Approved" : "Allowed once",
    summaryText:
      access === "read"
        ? `Allowed ${connectorName} read · once`
        : `Approved ${connectorName} · this run only`,
  };
}

function formatKeyLabel(rawKey: string): string {
  return rawKey
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^\w/, (c) => c.toUpperCase());
}

export function LibraryConnectorApprovalCard({
  approval,
  pendingDecision,
  inlineError,
  onDecide,
  onRetry,
}: Props) {
  const [selectedScope, setSelectedScope] =
    useState<LibraryApprovalScope>("once");
  const [menuOpen, setMenuOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const splitWrapRef = useRef<HTMLDivElement>(null);

  const expiresMs = Date.parse(approval.expiresAt);
  const isLocallyExpired =
    approval.state === "pending" &&
    pendingDecision === null &&
    Number.isFinite(expiresMs) &&
    nowMs >= expiresMs;
  const effectiveState = isLocallyExpired ? "expired" : approval.state;
  const isWrite = approval.access === "write";
  // #6139 DoR v3: Library write cards are always single-run ("This run only").
  const allowScopes: LibraryApprovalScope[] = isWrite
    ? ["once"]
    : approval.allowScopes.length > 0
      ? approval.allowScopes
      : ["once"];
  const hasSplitMenu = !isWrite && allowScopes.length > 1;
  const activeScope: LibraryApprovalScope = allowScopes.includes(selectedScope)
    ? selectedScope
    : allowScopes[0];

  // Live expiry tick while pending so cards fail closed visually at expiry.
  useEffect(() => {
    if (
      approval.state !== "pending" ||
      pendingDecision !== null ||
      !Number.isFinite(expiresMs)
    ) {
      return;
    }
    const tick = () => setNowMs(Date.now());
    const remaining = expiresMs - Date.now();
    if (remaining <= 0) {
      tick();
      return;
    }
    const exactId = window.setTimeout(tick, remaining);
    const intervalId = window.setInterval(tick, 15_000);
    return () => {
      window.clearTimeout(exactId);
      window.clearInterval(intervalId);
    };
  }, [approval.state, pendingDecision, expiresMs]);

  // Close split menu on outside click or Escape key.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        splitWrapRef.current &&
        !splitWrapRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  // Optimistic in-flight state (never spoofs server confirmation).
  if (pendingDecision !== null) {
    const isDenying = pendingDecision === "deny";
    const scopeCopy =
      pendingDecision === "deny"
        ? null
        : formatScopeCopy(
            pendingDecision,
            approval.connectorName,
            approval.access,
          );
    const chipLabel = isDenying
      ? "Denying..."
      : isWrite
        ? "Running..."
        : "Allowing...";
    const statusText = isDenying
      ? `Declining ${approval.connectorName} request...`
      : isWrite
        ? `Approving and running ${approval.connectorName}...`
        : `Approving (${scopeCopy?.label.toLowerCase() ?? "allow once"}) and running ${approval.connectorName}...`;

    return (
      <>
        <section
          className="oa-lib-approval is-approving"
          aria-busy="true"
          data-approval-state="approving"
        >
          <div className="oa-lib-approval-top">
            <ConnectorTileIcon
              presetId={approval.presetId}
              connectorName={approval.connectorName}
            />
            <span className="oa-lib-conn-name">{approval.connectorName}</span>
            <span className="oa-lib-chip-tag accent">{chipLabel}</span>
          </div>
          <h4 className="oa-lib-approval-title">{approval.title}</h4>
          <div className="oa-lib-approval-summary">
            <span className="oa-lib-approval-busy">
              <i className="oa-lib-spin" aria-hidden="true" />
              <span>{statusText}</span>
            </span>
          </div>
          <div className="oa-lib-approval-foot">
            <span className="oa-lib-run-note">
              <Lock aria-hidden="true" />
              <span>Waiting for server confirmation</span>
            </span>
            <div className="oa-lib-approval-btns">
              <button type="button" className="oa-ask-quiet-btn" disabled>
                {approval.denyLabel ?? "Deny"}
              </button>
              <button type="button" className="oa-ask-primary-btn" disabled>
                <i className="oa-lib-spin" aria-hidden="true" />
                <span>{chipLabel}</span>
              </button>
            </div>
          </div>
        </section>
        <p className="oa-lib-approval-note">
          <Lock aria-hidden="true" />
          <span>You can keep reading while this request finishes.</span>
        </p>
      </>
    );
  }

  // Calm collapsed confirmation showing the exact duration granted.
  if (effectiveState === "approved") {
    const scope = approval.grantedScope ?? "once";
    const copy = formatScopeCopy(
      scope,
      approval.connectorName,
      approval.access,
    );
    const decidedMs = approval.decidedAt ? Date.parse(approval.decidedAt) : NaN;
    const decidedTime = Number.isFinite(decidedMs)
      ? formatShortTime(decidedMs)
      : null;

    return (
      <section
        className="oa-lib-approval is-approved"
        data-approval-state="approved"
      >
        <div className="oa-lib-approval-top">
          <ConnectorTileIcon
            presetId={approval.presetId}
            connectorName={approval.connectorName}
          />
          <span className="oa-lib-conn-name">{approval.connectorName}</span>
          <span className="oa-lib-chip-tag ok">
            <Check aria-hidden="true" />
            <span>{copy.chipText}</span>
          </span>
          {decidedTime && (
            <span className="oa-lib-approval-exp">{decidedTime}</span>
          )}
        </div>
        <div className="oa-lib-approval-summary">
          <span className="oa-lib-approval-confirm">
            <Check aria-hidden="true" />
            <span>{copy.summaryText}</span>
          </span>
        </div>
      </section>
    );
  }

  // Muted Denied state.
  if (effectiveState === "denied") {
    const decidedMs = approval.decidedAt ? Date.parse(approval.decidedAt) : NaN;
    const decidedTime = Number.isFinite(decidedMs)
      ? formatShortTime(decidedMs)
      : null;

    return (
      <section
        className="oa-lib-approval is-denied"
        data-approval-state="denied"
      >
        <div className="oa-lib-approval-top">
          <ConnectorTileIcon
            presetId={approval.presetId}
            connectorName={approval.connectorName}
          />
          <span className="oa-lib-conn-name">{approval.connectorName}</span>
          <span className="oa-lib-chip-tag muted">
            <Ban aria-hidden="true" />
            <span>Denied</span>
          </span>
          {decidedTime && (
            <span className="oa-lib-approval-exp">{decidedTime}</span>
          )}
        </div>
        <div className="oa-lib-approval-summary">
          <span>
            You denied access to {approval.connectorName}. Nothing was read or
            changed.
          </span>
          {onRetry && (
            <button type="button" className="oa-lib-btn" onClick={onRetry}>
              Ask again
            </button>
          )}
        </div>
      </section>
    );
  }

  // Muted Expired or Failed state.
  if (effectiveState === "expired" || effectiveState === "failed") {
    const isFailed = effectiveState === "failed";
    return (
      <section
        className="oa-lib-approval is-expired"
        data-approval-state={effectiveState}
      >
        <div className="oa-lib-approval-top">
          <ConnectorTileIcon
            presetId={approval.presetId}
            connectorName={approval.connectorName}
          />
          <span className="oa-lib-conn-name">{approval.connectorName}</span>
          <span className="oa-lib-chip-tag muted">
            {isFailed ? (
              <CircleAlert aria-hidden="true" />
            ) : (
              <Clock aria-hidden="true" />
            )}
            <span>{isFailed ? "Couldn’t run" : "Expired"}</span>
          </span>
          {!isFailed && <span className="oa-lib-approval-exp">After 5m</span>}
        </div>
        <div className="oa-lib-approval-summary">
          <span>
            {isFailed
              ? (approval.error ??
                `Couldn’t complete the ${approval.connectorName} request.`)
              : `This request expired before you responded. Nothing was ${isWrite ? "changed" : "read"}.`}
          </span>
          {onRetry && (
            <button type="button" className="oa-lib-btn" onClick={onRetry}>
              {isWrite ? "Request again" : "Ask again"}
            </button>
          )}
        </div>
      </section>
    );
  }

  // Pending state (Read elicitation or Write approval).
  const argsEntries = Object.entries(approval.argsSummary ?? {});
  const scopeLine =
    approval.scopeText ??
    (argsEntries.length > 0
      ? argsEntries.map(([k, v]) => `${k}: ${v}`).join(" · ")
      : `Tool: ${approval.toolName}`);
  const activeCopy = formatScopeCopy(
    activeScope,
    approval.connectorName,
    approval.access,
  );
  const pauseUntilTime = formatShortTime(nowMs + 3_600_000);
  const menuOptions: {
    id: LibraryApprovalScope;
    label: string;
    sub: string;
  }[] = allowScopes.map((id) => {
    if (id === "1h") {
      return {
        id,
        label: "Allow for 1 hour",
        sub: `Pause prompts until ${pauseUntilTime}`,
      };
    }
    if (id === "always") {
      return {
        id,
        label: "Allow always",
        sub: `Never ask again for ${approval.connectorName}`,
      };
    }
    return {
      id: "once",
      label: "Allow once",
      sub: "Only this request",
    };
  });

  return (
    <>
      <section
        className="oa-lib-approval is-pending"
        data-needs-you="true"
        data-approval-state="pending"
        aria-label={
          isWrite
            ? "Write action approval required"
            : "Connector confirmation required"
        }
      >
        <div className="oa-lib-approval-top">
          <ConnectorTileIcon
            presetId={approval.presetId}
            connectorName={approval.connectorName}
          />
          <span className="oa-lib-conn-name">{approval.connectorName}</span>
          <span className={`oa-lib-chip-tag${isWrite ? " warn" : ""}`}>
            {isWrite ? "Write action" : "Read-only"}
          </span>
          {Number.isFinite(expiresMs) && (
            <span className="oa-lib-approval-exp">
              {formatExpiresIn(expiresMs, nowMs)}
            </span>
          )}
        </div>

        <h4 className="oa-lib-approval-title">{approval.title}</h4>

        {isWrite && argsEntries.length > 0 ? (
          <>
            {approval.scopeText && (
              <div className="oa-lib-approval-scope">{approval.scopeText}</div>
            )}
            <dl className="oa-lib-approval-fields">
              <div className="oa-lib-kv">
                <dt>Action</dt>
                <dd>{approval.toolName}</dd>
              </div>
              {argsEntries.map(([k, v]) => (
                <div className="oa-lib-kv" key={k}>
                  <dt>{formatKeyLabel(k)}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : (
          <div className="oa-lib-approval-scope">{scopeLine}</div>
        )}

        {inlineError && (
          <div className="oa-lib-approval-err" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>{inlineError}</span>
          </div>
        )}

        <div
          className={`oa-lib-approval-foot${!isWrite && hasSplitMenu ? " is-clean-read" : ""}`}
        >
          {(!hasSplitMenu || isWrite) && (
            <span className="oa-lib-run-note">
              <Shield aria-hidden="true" />
              <span>This run only</span>
            </span>
          )}
          <div className="oa-lib-approval-btns">
            <button
              type="button"
              className="oa-ask-quiet-btn"
              onClick={() => {
                setMenuOpen(false);
                onDecide("deny");
              }}
            >
              {approval.denyLabel ?? "Deny"}
            </button>

            {hasSplitMenu ? (
              <div className="oa-split-allow" ref={splitWrapRef}>
                <button
                  type="button"
                  className="oa-split-main"
                  onClick={() => {
                    setMenuOpen(false);
                    onDecide(activeScope);
                  }}
                >
                  {activeCopy.label}
                </button>
                <button
                  type="button"
                  className="oa-split-caret"
                  aria-label="Choose allow duration"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuOpen((v) => !v);
                  }}
                >
                  <ChevronDown aria-hidden="true" />
                </button>
                <div
                  className="oa-split-menu"
                  role="menu"
                  aria-label="Allow duration options"
                  hidden={!menuOpen}
                >
                  {menuOptions.map((opt) => {
                    const isSel = opt.id === activeScope;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`oa-split-opt${isSel ? " is-selected" : ""}`}
                        role="menuitemradio"
                        aria-checked={isSel}
                        data-allow-opt={opt.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedScope(opt.id);
                          setMenuOpen(false);
                          onDecide(opt.id);
                        }}
                      >
                        <span className="oa-split-opt-copy">
                          <span className="oa-split-opt-label">
                            {opt.label}
                          </span>
                          <span className="oa-split-opt-sub">{opt.sub}</span>
                        </span>
                        <span className="oa-split-opt-check" aria-hidden="true">
                          <Check />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="oa-ask-primary-btn"
                onClick={() => onDecide("once")}
              >
                {approval.allowLabel ?? "Approve & run"}
              </button>
            )}
          </div>
        </div>
      </section>
      <p className="oa-lib-approval-note">
        <Lock aria-hidden="true" />
        <span>
          {isWrite
            ? "Write actions always ask before running. Expires in 5 minutes."
            : "Only you can approve this request. Expires in 5 minutes."}
        </span>
      </p>
    </>
  );
}
