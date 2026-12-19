import type { RefObject } from "react";
import {
  type LiveAgentSummary,
  MAX_POPOVER_AGENTS,
  sortLiveAgents,
} from "../../live-agents.ts";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import type { BusState } from "../types.ts";

export interface HelperPopoverProps {
  state?: BusState;
  host: string;
  offline: boolean;
  syncing?: boolean;
  liveAgentCount?: number;
  liveAgents?: readonly LiveAgentSummary[];
  panel: RefObject<HTMLDivElement | null>;
  close: () => void;
  advanced: () => void;
  onOpenAgents?: () => void;
  check?: () => void;
}

/**
 * Unified Agents & Helper popover (Option A, DoR `bCMBrikqebAfTmop`, #5236).
 * When connected, displays up to 5 live agents (working-first, alphabetical),
 * overflow count, "View all agents →", and a compact Helper & Sync footer strip.
 * When offline or stopped, prioritizes helper recovery and hides stale agents.
 */
export function HelperPopover({
  state,
  host,
  offline,
  syncing = false,
  liveAgentCount = 0,
  liveAgents = [],
  panel,
  close,
  advanced,
  onOpenAgents,
  check,
}: HelperPopoverProps) {
  useDialogFocusTrap(panel, true, close);
  const running = state === "running" && !offline;
  const starting = state === "starting" || state === "restarting";
  const unverified = !state || state === "offline";
  const isErr = offline || state === "error" || state === "stopped";
  const targetHost = host.trim();

  if (!running) {
    const title = offline
      ? "You’re offline"
      : starting
        ? "Starting helper"
        : unverified
          ? "Checking helper"
          : state === "error"
            ? "Couldn’t start the helper"
            : "Helper offline";
    const badge = offline
      ? "Offline"
      : starting
        ? "Starting"
        : unverified
          ? "Checking"
          : state === "error"
            ? "Error"
            : "Stopped";
    const desc = offline
      ? targetHost
        ? `Reconnect to check the helper on ${targetHost}. Existing app settings are safe.`
        : "Reconnect to check the helper. Existing app settings are safe."
      : starting
        ? "We’ll check again automatically. You can connect apps while it starts."
        : unverified
          ? `We haven’t verified the connection to ${targetHost || "this workspace"} yet.`
          : state === "error"
            ? `Check that this computer is signed in to ${targetHost || "this workspace"}. Existing app settings are safe.`
            : `The local helper stopped delivering messages to agents on ${targetHost || "this workspace"}. Existing app settings are safe.`;

    return (
      <div
        ref={panel}
        role="dialog"
        aria-label="Desktop helper"
        className="helperpop"
      >
        <div className="oa-hp-sec">
          <div className="oa-hp-head">
            <strong
              role="status"
              className={`oa-hp-title${isErr ? " err" : starting ? " warn" : ""}`}
            >
              {title}
            </strong>
            <span className="oa-hp-count muted">{badge}</span>
          </div>
          <p className="oa-hp-desc">{desc}</p>
          <div className="oa-hp-hs-actions">
            {!starting && (
              <button
                type="button"
                className="oa-btn accent sm"
                disabled={!check}
                onClick={check}
              >
                {offline || unverified
                  ? "Recheck"
                  : state === "stopped"
                    ? "Start helper"
                    : "Retry"}
              </button>
            )}
            <button type="button" className="oa-btn sm" onClick={advanced}>
              Advanced
            </button>
            <button type="button" className="oa-btn sm" onClick={close}>
              Close
            </button>
          </div>
        </div>
      </div>
    );
  }

  const sorted = sortLiveAgents(liveAgents);
  const shown = sorted.slice(0, MAX_POPOVER_AGENTS);
  const count = Math.max(liveAgentCount, sorted.length);
  const more = Math.max(0, count - shown.length);
  const openAgents = () => {
    close();
    onOpenAgents?.();
  };

  return (
    <div
      ref={panel}
      role="dialog"
      aria-label="Desktop helper"
      className="helperpop"
    >
      <div className="oa-hp-sec">
        <div className="oa-hp-head">
          <strong className="oa-hp-title">Live agents</strong>
          <span className={`oa-hp-count${count === 0 ? " muted" : ""}`}>
            {count} live
          </span>
        </div>

        {shown.length > 0 ? (
          <>
            <div className="oa-hp-agents">
              {shown.map((agent) => {
                const sub = [agent.product, agent.namespace]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className="oa-hp-agent-row"
                    onClick={openAgents}
                  >
                    <div className="oa-hp-ar-left">
                      <span
                        className={`oa-hp-ar-dot ${agent.state}`}
                        aria-hidden="true"
                      />
                      <div className="oa-hp-ar-text">
                        <div className="oa-hp-ar-name">{agent.name}</div>
                        {sub && <div className="oa-hp-ar-sub">{sub}</div>}
                      </div>
                    </div>
                    <span className={`oa-hp-ar-state ${agent.state}`}>
                      {agent.state}
                    </span>
                  </button>
                );
              })}
            </div>
            {more > 0 && (
              <div className="oa-hp-more">
                + {more} more live {more === 1 ? "agent" : "agents"}
              </div>
            )}
          </>
        ) : count > 0 ? (
          <p className="oa-hp-empty">
            {count} live {count === 1 ? "agent" : "agents"} connected. Open
            Agents to view details.
          </p>
        ) : (
          <p className="oa-hp-empty">
            No local agents connected right now. Connect Claude Code, Codex, or
            Antigravity to appear here.
          </p>
        )}

        <button type="button" className="oa-hp-cta" onClick={openAgents}>
          <span>{count === 0 ? "Connect an agent" : "View all agents"}</span>
          <span aria-hidden="true">→</span>
        </button>
      </div>

      <div className="oa-hp-strip">
        <div className="oa-hp-hs-top">
          <span role="status" className="oa-hp-hs-status">
            <span
              className={`oa-hp-dot${syncing ? " syncing" : ""}`}
              aria-hidden="true"
            />
            Helper connected · {syncing ? "Syncing" : "Synced"}
          </span>
          <button type="button" className="oa-hp-link" onClick={advanced}>
            Advanced
          </button>
        </div>
        <div className="oa-hp-hs-host">
          {targetHost
            ? `Delivering live updates on ${targetHost}`
            : "Delivering live updates in this workspace"}
        </div>
      </div>
    </div>
  );
}
