import {
  type InstanceConfigDiff,
  SECRET_FIELD_NAMES_LOWER,
  type SystemAsk,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { inboxSearchKeys } from "../api/inbox-search";
import { qk } from "../api/queries";
import {
  fetchSystemAsk,
  obtainSystemAskPasskeyAssertion,
  reauthUrlOf,
  submitSystemAskAnswer,
} from "../api/systemAsks";
import { useMePassiveQuery } from "../api/useFlag";
import { inboxKey } from "../foryou/api";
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
  autoJoin: "Join by domain",
  connected: "Connection",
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

function redactSecretFields(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(redactSecretFields);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_FIELD_NAMES_LOWER.has(k.toLowerCase())) continue;
    out[k] = redactSecretFields(v);
  }
  return out;
}

function formatDiffValue(key: string, value: unknown): string {
  if (key === "spaceRole" && !value) return "No access";
  if (value === undefined || value === null || value === "") return "None";
  if (key === "connected") return value ? "Connected" : "Not connected";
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
      .map((v) => {
        const clean = redactSecretFields(v);
        if (clean !== null && typeof clean === "object") {
          return JSON.stringify(clean);
        }
        return String(clean);
      });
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
  return JSON.stringify(redactSecretFields(value));
}

export type InstanceConfigDiffRow = {
  key: string;
  label: string;
  before: string;
  after: string;
  wide: boolean;
};

function row(
  key: string,
  label: string,
  before: string,
  after: string,
): InstanceConfigDiffRow {
  const wide =
    Math.max(before.length, after.length) > 19 ||
    before.includes("\n") ||
    after.includes("\n");
  return { key, label, before, after, wide };
}

/**
 * Derive compact, plain-text before/after rows from a server-supplied
 * InstanceConfigDiff. Never exposes secret keys (recursively) and never renders HTML.
 */
export function formatInstanceConfigDiffRows(
  diff: InstanceConfigDiff,
): InstanceConfigDiffRow[] {
  const beforeObj =
    diff.before && typeof diff.before === "object" ? diff.before : {};
  const afterObj =
    diff.after && typeof diff.after === "object" ? diff.after : {};
  const keys = Array.from(
    new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]),
  ).filter((k) => !SECRET_FIELD_NAMES_LOWER.has(k.toLowerCase()));
  // An invitation is one change: the address, and the role it offers.
  if (diff.operation === "members.invite" && diff.subject)
    return [
      row(
        "invite",
        diff.subject,
        "No invitation",
        `Invite as ${String(afterObj.role)}`,
      ),
    ];
  const changed = keys.filter(
    (k) => JSON.stringify(beforeObj[k]) !== JSON.stringify(afterObj[k]),
  );
  return (changed.length > 0 ? changed : keys).map((key) => {
    const before = formatDiffValue(key, beforeObj[key]);
    const after = formatDiffValue(key, afterObj[key]);
    const label =
      key === "spaceRole" && diff.subject
        ? diff.subject
        : (FIELD_LABELS[key] ?? key);
    return row(key, label, before, after);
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

/** The named target of the change, or the settings section it is in. */
function targetOf(diff: InstanceConfigDiff | undefined): string {
  if (!diff) return "Workspace";
  if (diff.targetLabel) return diff.targetLabel;
  if (diff.operation === "sharing.update_login_domains") return "Sign-in";
  return SECTION_LABELS[diff.section] ?? diff.section;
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
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const [pendingAction, setPendingAction] = useState<
    "approve" | "decline" | "check" | null
  >(null);
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  const approveOpt =
    systemAsk.ask.options.find((o) => o.id === "approve") ??
    systemAsk.ask.options[0];
  const rejectOpt =
    systemAsk.ask.options.find((o) => o.id === "reject") ??
    systemAsk.ask.options[1];

  const workspaceName = useMePassiveQuery().data?.instance?.name;
  const subtitle = [workspaceName, targetOf(systemAsk.diff)]
    .filter(Boolean)
    .join(" · ");

  const refreshInbox = () => {
    void qc.invalidateQueries({ queryKey: qk.me, exact: true });
    // Keep the receipt on screen, as PrivateReview does: a refetch now would
    // take this card away. The Inbox refreshes when it next opens.
    for (const queryKey of [
      inboxKey,
      inboxSearchKeys.lists(),
      inboxSearchKeys.allFacets(),
    ])
      void qc.invalidateQueries({ queryKey, refetchType: "none" });
  };

  async function handleApprove() {
    if (!approveOpt || busyRef.current) return;
    if (
      state !== "ready" &&
      state !== "cancel" &&
      !(state === "fail" && canRetry)
    ) {
      return;
    }
    busyRef.current = true;
    setPendingAction("approve");
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setDetail(undefined);
    setCanRetry(false);
    setState("challenge");
    try {
      const res = await obtainSystemAskPasskeyAssertion(
        systemAsk.id,
        approveOpt.id,
        ac.signal,
      );
      if (abortRef.current !== ac) return;
      if (!res.ok) {
        if (res.reauthUrl) {
          // As in Settings: log in again, then come back to this card.
          window.location.assign(res.reauthUrl);
        } else if (res.reason === "cancelled") {
          setState("cancel");
        } else if (res.reason === "missing" || res.reason === "cooling") {
          setDetail(res.message);
          setState("missing");
        } else if (res.status === 0) {
          setState("unknown");
        } else if (res.code === "preview_stale") {
          setState(/expired/i.test(res.message) ? "expired" : "stale");
        } else if (res.code === "conflict") {
          setState("stale");
        } else if (res.code === "not_found" || res.code === "forbidden") {
          setState("wrong");
        } else if (
          res.code === "rate_limited" ||
          res.code === "challenge_expired"
        ) {
          setCanRetry(true);
          setDetail(res.message);
          setState("fail");
        } else {
          setDetail(res.message);
          setState("fail");
        }
        return;
      }
      setState("checking");
      const answer = await submitSystemAskAnswer(systemAsk.id, {
        optionId: approveOpt.id,
        assertion: res.assertion,
      });
      if (abortRef.current !== ac) return;
      let nextOauthUrl: string | null = null;
      if (
        answer.result?.status === "awaiting_browser_oauth" &&
        typeof answer.result.authorizeUrl === "string"
      ) {
        try {
          const parsed = new URL(answer.result.authorizeUrl);
          if (parsed.protocol === "https:") nextOauthUrl = parsed.href;
        } catch {
          nextOauthUrl = null;
        }
      }
      setOauthUrl(nextOauthUrl);
      setState("done");
      refreshInbox();
      if (nextOauthUrl) {
        window.location.assign(nextOauthUrl);
      }
    } catch (err) {
      if (abortRef.current !== ac) return;
      const reauthUrl = reauthUrlOf(err);
      if (reauthUrl) {
        // The login aged out while the passkey prompt was open.
        window.location.assign(reauthUrl);
      } else if (err instanceof ApiClientError && err.status !== 0) {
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
          err.code === "challenge_expired" ||
          err.code === "rate_limited"
        ) {
          setCanRetry(true);
          setDetail(err.message);
          setState("fail");
        } else {
          setDetail(err.message);
          setState("fail");
        }
      } else {
        setState("unknown");
      }
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = null;
        busyRef.current = false;
        setPendingAction(null);
      }
    }
  }

  async function handleDecline() {
    if (!rejectOpt || busyRef.current) return;
    if (
      state !== "ready" &&
      state !== "cancel" &&
      !(state === "fail" && canRetry)
    ) {
      return;
    }
    busyRef.current = true;
    setPendingAction("decline");
    setDetail(undefined);
    setCanRetry(false);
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
    } finally {
      busyRef.current = false;
      setPendingAction(null);
    }
  }

  async function handleCheckStatus() {
    if (busyRef.current) return;
    busyRef.current = true;
    setPendingAction("check");
    setDetail(undefined);
    setCanRetry(false);
    try {
      const latest = await fetchSystemAsk(systemAsk.id);
      if (latest.ask.answer) {
        setState(latest.ask.answer.yes ? "done" : "deny");
        refreshInbox();
      } else if (latest.ask.closed) {
        const isExpired =
          Date.parse(latest.ask.expiresAt) <= Date.now() ||
          Date.parse(systemAsk.ask.expiresAt) <= Date.now();
        setState(isExpired ? "expired" : "stale");
      } else {
        setState("ready");
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) {
        setState(
          Date.parse(systemAsk.ask.expiresAt) <= Date.now()
            ? "expired"
            : "wrong",
        );
      } else {
        setState("unknown");
      }
    } finally {
      busyRef.current = false;
      setPendingAction(null);
    }
  }

  const msg =
    pendingAction === "decline"
      ? "Declining…"
      : pendingAction === "check"
        ? "Checking status…"
        : statusMessage(state, detail);
  const boxTone =
    pendingAction === "decline" || pendingAction === "check"
      ? ""
      : state === "done"
        ? " ok"
        : state === "cancel" ||
            state === "fail" ||
            state === "stale" ||
            state === "wrong"
          ? " err"
          : "";
  const showActions =
    state === "ready" || state === "cancel" || (state === "fail" && canRetry);
  const controlsBusy = pendingAction !== null;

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
          {oauthUrl && (
            <>
              {" "}
              <a
                href={oauthUrl}
                className="underline"
                rel="noopener noreferrer"
              >
                Continue to sign in
              </a>
            </>
          )}
        </div>
      )}
      {showActions && (
        <footer className="oa-ic-footer">
          <button
            type="button"
            className="oa-ic-btn"
            disabled={controlsBusy}
            aria-busy={pendingAction === "decline"}
            onClick={() => void handleDecline()}
          >
            Decline
          </button>
          <button
            type="button"
            className="oa-ic-btn verify"
            disabled={controlsBusy}
            aria-busy={pendingAction === "approve"}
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
              abortRef.current = null;
              busyRef.current = false;
              setPendingAction(null);
              setCanRetry(false);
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
            disabled={controlsBusy}
            aria-busy={pendingAction === "check"}
            onClick={() => void handleCheckStatus()}
          >
            Check status
          </button>
        </footer>
      )}
    </div>
  );
}
