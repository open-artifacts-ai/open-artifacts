import {
  type InstanceConfigDiff,
  SECRET_FIELD_NAMES_LOWER,
  type SystemAsk,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  fetchSystemAsk,
  obtainSystemAskPasskeyAssertion,
  submitSystemAskAnswer,
} from "../api/systemAsks";
import { useMePassiveQuery } from "../api/useFlag";
import { agoText } from "../foryou/model";
import "./instanceConfig.css";

const SECTION_LABELS: Record<string, string> = {
  profile: "Profile",
  notifications: "Notifications",
  assistant: "Assistant",
  connectors: "Connectors",
  spaces: "Spaces",
  members: "Members",
  sharing: "Sharing",
  billing: "AI credits",
  security: "Sign-in",
  directory: "Directory",
  workspace: "Workspace",
};

const FIELD_LABELS: Record<string, string> = {
  monthlyCapMicroUsd: "Monthly purchase cap",
  thresholdMicroUsd: "Reload threshold",
  packUsd: "Pack per reload",
  autoReloadEnabled: "Auto-reload",
  outsideSharing: "Outside sharing",
  defaultVisibility: "Default visibility",
  publicLinks: "Public links",
  allowedDomains: "Allowed domains",
  role: "Workspace role",
  spaceRole: "Space role",
  email: "Member email",
  name: "Name",
  displayName: "Display name",
  handle: "Handle",
  model: "Model",
  customInstructions: "Custom instructions",
  emailEnabled: "Email notifications",
  pushNeedsYou: "Push notifications",
  commentEmail: "Comment emails",
  writePolicy: "Write policy",
  enabled: "Enabled",
  userId: "Member",
};

const WRITE_POLICY_LABELS: Record<string, string> = {
  read_only: "Read only",
  ask_to_write: "Ask to write",
  allow_writes: "Allow writes",
};

function formatUsd(microUsd: number): string {
  const dollars = microUsd / 1_000_000;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function formatDiffValue(key: string, value: unknown): string {
  if (value === undefined || value === null || value === "") return "None";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value === "number") {
    if (key === "monthlyCapMicroUsd") return `${formatUsd(value)} / month`;
    if (key === "thresholdMicroUsd") return formatUsd(value);
    if (key === "packUsd") {
      if (value === 10) return "$10 · 1,500 credits";
      if (value === 24) return "$24 · 4,000 credits";
      return `$${value}`;
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((v) => v !== null && v !== undefined && String(v).trim() !== "")
      .map((v) => String(v));
    return items.length > 0 ? items.join("\n") : "None";
  }
  if (typeof value === "string") {
    if (key === "writePolicy" && WRITE_POLICY_LABELS[value]) {
      return WRITE_POLICY_LABELS[value];
    }
    if (key === "role" || key === "spaceRole" || key === "defaultVisibility") {
      return value.charAt(0).toUpperCase() + value.slice(1);
    }
    return value;
  }
  return JSON.stringify(value);
}

export type InstanceConfigDiffRow = {
  key: string;
  label: string;
  before: string;
  after: string;
  wide: boolean;
};

/**
 * Derive compact, plain-text before/after rows from a server-supplied
 * InstanceConfigDiff. Never exposes secret keys and never renders HTML.
 */
export function formatInstanceConfigDiffRows(
  diff: InstanceConfigDiff,
): InstanceConfigDiffRow[] {
  const keys = Array.from(
    new Set([...Object.keys(diff.before), ...Object.keys(diff.after)]),
  ).filter((k) => !SECRET_FIELD_NAMES_LOWER.has(k.toLowerCase()));
  return keys.map((key) => {
    const before = formatDiffValue(key, diff.before[key]);
    const after = formatDiffValue(key, diff.after[key]);
    const wide =
      Math.max(before.length, after.length) > 19 ||
      before.includes("\n") ||
      after.includes("\n");
    return {
      key,
      label: FIELD_LABELS[key] ?? key,
      before,
      after,
      wide,
    };
  });
}

export function InstanceConfigDiffView({ diff }: { diff: InstanceConfigDiff }) {
  const rows = formatInstanceConfigDiffRows(diff);
  if (rows.length === 0) return null;
  return (
    <div data-instance-config-diff="">
      {rows.map((row) => (
        <div className="oa-ic-changes" key={row.key}>
          <div className="oa-ic-fieldname">{row.label}</div>
          <div className={`oa-ic-change${row.wide ? " wide" : ""}`}>
            <div>
              <small>Before</small>
              {row.before}
            </div>
            <div>
              <small>After</small>
              {row.after}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

type CardState =
  | "ready"
  | "challenge"
  | "cancel"
  | "missing"
  | "checking"
  | "working"
  | "done"
  | "deny"
  | "stale"
  | "expired"
  | "wrong"
  | "fail"
  | "unknown";

function statusMessage(state: CardState, detail?: string): string {
  switch (state) {
    case "challenge":
      return "Continue with your device's passkey prompt.";
    case "cancel":
      return "Verification cancelled. No change was made.";
    case "missing":
      return (
        detail ||
        "A registered passkey is required. This request is still pending."
      );
    case "checking":
      return "Verifying your passkey…";
    case "working":
      return "Passkey verified. Applying the change…";
    case "done":
      return "Change applied. Verified with passkey.";
    case "deny":
      return "Declined. No change was made.";
    case "stale":
      return "The current settings changed. Request a fresh comparison.";
    case "expired":
      return "Request expired. Ask for a new proposal.";
    case "wrong":
      return "You no longer have permission to approve this change.";
    case "fail":
      return detail || "The change could not be applied. Request a new review.";
    case "unknown":
      return "Status unknown. Check the result before trying again.";
    default:
      return "";
  }
}

export function InstanceConfigAskCard({
  systemAsk,
  now,
}: {
  systemAsk: SystemAsk;
  now?: number;
}) {
  const qc = useQueryClient();
  const [state, setState] = useState<CardState>(() => {
    if (systemAsk.ask.answer) {
      return systemAsk.ask.answer.yes ? "done" : "deny";
    }
    if (systemAsk.ask.closed) {
      return Date.parse(systemAsk.ask.expiresAt) <= (now ?? Date.now())
        ? "expired"
        : "stale";
    }
    return "ready";
  });
  const [detail, setDetail] = useState<string | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  const approveOpt =
    systemAsk.ask.options.find((o) => o.id === "approve") ??
    systemAsk.ask.options[0];
  const rejectOpt =
    systemAsk.ask.options.find((o) => o.id === "reject") ??
    systemAsk.ask.options[1];

  const workspaceName = useMePassiveQuery().data?.instance?.name;
  const sectionLabel = systemAsk.diff
    ? (SECTION_LABELS[systemAsk.diff.section] ?? systemAsk.diff.section)
    : "Workspace";
  const targetId = systemAsk.diff?.targetId;
  const subtitle = [
    workspaceName,
    sectionLabel,
    targetId && targetId !== sectionLabel && targetId !== workspaceName
      ? targetId
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const refreshInbox = () => {
    void qc.invalidateQueries({ queryKey: ["inbox"] });
    void qc.invalidateQueries({ queryKey: ["me"] });
  };

  async function handleApprove() {
    if (!approveOpt) return;
    if (state !== "ready" && state !== "cancel") return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setDetail(undefined);
    setState("challenge");
    const res = await obtainSystemAskPasskeyAssertion(
      systemAsk.id,
      approveOpt.id,
      ac.signal,
    );
    if (!res.ok) {
      if (res.reason === "cancelled") {
        setState("cancel");
      } else if (res.reason === "missing" || res.reason === "cooling") {
        setDetail(res.message);
        setState("missing");
      } else {
        setDetail(res.message);
        setState("fail");
      }
      return;
    }
    setState("checking");
    try {
      await submitSystemAskAnswer(systemAsk.id, {
        optionId: approveOpt.id,
        assertion: res.assertion,
      });
      setState("done");
      refreshInbox();
    } catch (err) {
      if (err instanceof ApiClientError && err.status !== 0) {
        if (err.code === "no_passkey" || err.code === "passkey_cooling") {
          setDetail(err.message);
          setState("missing");
        } else if (err.code === "preview_stale") {
          setState(/expired/i.test(err.message) ? "expired" : "stale");
        } else if (err.code === "conflict") {
          setState("stale");
        } else if (err.code === "not_found" || err.code === "forbidden") {
          setState("wrong");
        } else if (
          err.code === "passkey_failed" ||
          err.code === "passkey_required" ||
          err.code === "challenge_expired"
        ) {
          setDetail(err.message);
          setState("fail");
        } else {
          setDetail(err.message);
          setState("fail");
        }
      } else {
        setState("unknown");
      }
    }
  }

  async function handleDecline() {
    if (!rejectOpt) return;
    if (state !== "ready" && state !== "cancel") return;
    setDetail(undefined);
    try {
      await submitSystemAskAnswer(systemAsk.id, { optionId: rejectOpt.id });
      setState("deny");
      refreshInbox();
    } catch (err) {
      if (err instanceof ApiClientError && err.status !== 0) {
        if (err.code === "preview_stale") {
          setState(/expired/i.test(err.message) ? "expired" : "stale");
        } else if (err.code === "not_found" || err.code === "forbidden") {
          setState("wrong");
        } else {
          setDetail(err.message);
          setState("fail");
        }
      } else {
        setState("unknown");
      }
    }
  }

  async function handleCheckStatus() {
    setDetail(undefined);
    try {
      const latest = await fetchSystemAsk(systemAsk.id);
      if (latest.ask.answer) {
        setState(latest.ask.answer.yes ? "done" : "deny");
        refreshInbox();
      } else if (latest.ask.closed) {
        setState("stale");
      } else {
        setState("ready");
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) {
        setState("wrong");
      } else {
        setState("unknown");
      }
    }
  }

  const msg = statusMessage(state, detail);
  const boxTone =
    state === "done"
      ? " ok"
      : state === "cancel" ||
          state === "fail" ||
          state === "stale" ||
          state === "wrong"
        ? " err"
        : "";
  const showActions = state === "ready" || state === "cancel";

  return (
    <div
      className="oa-ic-ask"
      data-instance-config-ask={systemAsk.id}
      data-state={state}
    >
      <div className="oa-ic-ask-row">
        <span className="oa-ic-pill">Ask</span>
        <span className="oa-ic-meta">
          Assistant · {agoText(systemAsk.createdAt, now)}
        </span>
      </div>
      {state === "wrong" ? (
        <h3 className="oa-ic-ask-title">Request unavailable</h3>
      ) : (
        <>
          <h3 className="oa-ic-ask-title">{systemAsk.ask.question}</h3>
          <div className="oa-ic-sub">{subtitle}</div>
          {systemAsk.diff && (
            <>
              <p className="oa-ic-reason">{systemAsk.diff.reason}</p>
              <InstanceConfigDiffView diff={systemAsk.diff} />
            </>
          )}
          {showActions && (
            <div className="oa-ic-hint">Approval requires your passkey.</div>
          )}
        </>
      )}
      {msg && (
        <div role="status" className={`oa-ic-box${boxTone}`}>
          {msg}
        </div>
      )}
      {showActions && (
        <footer className="oa-ic-footer">
          <button
            type="button"
            className="oa-ic-btn"
            onClick={() => void handleDecline()}
          >
            Decline
          </button>
          <button
            type="button"
            className="oa-ic-btn verify"
            onClick={() => void handleApprove()}
          >
            Approve with passkey
          </button>
        </footer>
      )}
      {state === "challenge" && (
        <footer className="oa-ic-footer" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="oa-ic-btn"
            onClick={() => {
              abortRef.current?.abort();
              setState("cancel");
            }}
          >
            Cancel
          </button>
        </footer>
      )}
      {state === "unknown" && (
        <footer className="oa-ic-footer" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="oa-ic-btn"
            onClick={() => void handleCheckStatus()}
          >
            Check status
          </button>
        </footer>
      )}
    </div>
  );
}
