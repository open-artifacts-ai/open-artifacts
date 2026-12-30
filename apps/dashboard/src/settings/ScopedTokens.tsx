import {
  PAT_SCOPES,
  type PatScope,
  R,
  STREAM_NAME_RE,
  STREAMS_FLAG,
  type StreamListItem,
  type Token,
  type TokenCreated,
  TokenCreatedSchema,
  TokenCreateInputSchema,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import {
  qk,
  useBusAgents,
  useBusRoles,
  useRevokeToken,
  useStreams,
  useToggleTokenGithubReads,
  useTokens,
} from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useFrozen } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { relativeTime } from "../library/time";
import { useRevokeOnly } from "./AgentSetupCard";
import { Switch } from "./spaces/Switch";
import { WriteLock } from "./ui";
import "./scopedTokens.css";

const SCOPE_LABELS: Readonly<Record<PatScope, string>> = {
  "bus:send": "Send messages",
  "artifacts:read": "Read pages",
  "artifacts:write": "Write pages",
  "comments:write": "Post comments",
  "memory:read": "Read memory",
  "memory:write": "Write memory",
};

const EXPIRY_OPTIONS = [
  { value: "none", label: "No expiration" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "60", label: "60 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "365 days" },
  { value: "custom", label: "Custom date" },
] as const;

type ExpiryChoice = (typeof EXPIRY_OPTIONS)[number]["value"];

const DAY_MS = 86_400_000;

function utcDay(offsetDays = 0, now = Date.now()): string {
  return new Date(now + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

function formatUtcDate(isoOrDate: string): string {
  const iso =
    isoOrDate.length === 10 ? `${isoOrDate}T00:00:00.000Z` : isoOrDate;
  return new Date(iso).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatUtcExpiry(isoOrDate: string): string {
  return `${formatUtcDate(isoOrDate)} at 23:59 UTC`;
}

function toEndOfDayIso(dateStr: string): string {
  return `${dateStr}T23:59:59.000Z`;
}

function summaryForToken(t: Token): string {
  if (t.scopes && t.scopes.length > 0) {
    return t.scopes
      .map((s) =>
        s === "bus:send"
          ? `${SCOPE_LABELS[s]} to ${t.busRecipient || "any recipient"}`
          : SCOPE_LABELS[s],
      )
      .join(" · ");
  }
  if (t.scope === "stream") {
    return "Write-only live stream";
  }
  if (t.scope === "read") return "Read only";
  return "Full access";
}

const agoMs = (ms: number) => relativeTime(new Date(ms).toISOString()) || "";

const streamRunCommand = (name: string) =>
  `oa-bus stream ${name} --run "npm test -- --json"`;

function expiryStateOf(
  expiresAt: string | null | undefined,
  now = Date.now(),
): {
  expired: boolean;
  due: boolean;
  tag: string | null;
  label: string;
} {
  if (!expiresAt) {
    return { expired: false, due: false, tag: null, label: "No expiration" };
  }
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) {
    return { expired: false, due: false, tag: null, label: "No expiration" };
  }
  const formatted = formatUtcExpiry(expiresAt);
  if (expMs <= now) {
    return {
      expired: true,
      due: true,
      tag: "Expired",
      label: `Expired ${formatted}`,
    };
  }
  const todayStart = Date.parse(`${utcDay(0, now)}T00:00:00.000Z`);
  const expStart = Date.parse(`${expiresAt.slice(0, 10)}T00:00:00.000Z`);
  const daysLeft = Math.round((expStart - todayStart) / DAY_MS);
  if (daysLeft <= 7) {
    const tag =
      daysLeft <= 1
        ? "Expires tomorrow"
        : daysLeft === 7
          ? "Expires in 7 days"
          : `Expires in ${daysLeft} days`;
    return { expired: false, due: true, tag, label: `Expires ${formatted}` };
  }
  return {
    expired: false,
    due: false,
    tag: null,
    label: `Expires ${formatted}`,
  };
}

function KeyMark({ idle = false }: { idle?: boolean }) {
  return (
    <span
      className={`oa-pats-mark${idle ? " stream-idle" : ""}`}
      aria-hidden="true"
    >
      <svg
        width="17"
        height="17"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M14 13a6 6 0 1 0-3-3L3 18v4h4v-3h3v-2z" />
        <circle cx="17" cy="7" r="1" />
      </svg>
    </span>
  );
}

function PulseMark({ tone }: { tone: "live" | "warn" | "idle" }) {
  return (
    <span className={`oa-pats-mark stream-${tone}`} aria-hidden="true">
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M1.6 8.4h2.8l1.6-4.4 2.4 8 1.8-4.6 1.2 1h3" />
      </svg>
    </span>
  );
}

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

function DialogShell({
  title,
  onClose,
  busy = false,
  footer,
  onSubmit,
  initialFocusRef,
  returnFocusRef,
  fallbackFocusRef,
  skipRestoreRef,
  children,
}: {
  title: string;
  onClose: () => void;
  busy?: boolean;
  footer: React.ReactNode;
  onSubmit?: () => void;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  skipRestoreRef?: React.RefObject<boolean>;
  children: React.ReactNode;
}) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const captured =
      returnFocusRef?.current ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    const surface = dialogRef.current;
    const target =
      initialFocusRef?.current ??
      surface?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
      surface;
    target?.focus();
    return () => {
      if (skipRestoreRef?.current) return;
      const restore =
        returnFocusRef?.current && returnFocusRef.current.isConnected
          ? returnFocusRef.current
          : captured && captured.isConnected
            ? captured
            : fallbackFocusRef?.current && fallbackFocusRef.current.isConnected
              ? fallbackFocusRef.current
              : null;
      if (restore && restore !== document.body) {
        restore.focus();
      }
    };
  }, [initialFocusRef, returnFocusRef, fallbackFocusRef, skipRestoreRef]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const surface = dialogRef.current;
      if (!surface) return;
      const focusable = Array.from(
        surface.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((el) => !el.closest("[hidden]"));
      if (focusable.length === 0) {
        e.preventDefault();
        surface.focus();
        return;
      }
      const first = focusable[0] as HTMLElement;
      const last = focusable[focusable.length - 1] as HTMLElement;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !surface.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !surface.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const inner = (
    <>
      <header className="oa-pats-dialog-head">
        <h2 id={headingId}>{title}</h2>
        <button
          type="button"
          className="oa-pats-close"
          aria-label="Close"
          disabled={busy}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="oa-pats-dialog-body">{children}</div>
      <footer className="oa-pats-dialog-foot">{footer}</footer>
    </>
  );

  return (
    <div
      className="oa-pats-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div ref={dialogRef} className="oa-pats-dialog" tabIndex={-1}>
        {onSubmit ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSubmit();
            }}
          >
            {inner}
          </form>
        ) : (
          inner
        )}
      </div>
    </div>
  );
}

function useRecipientOptions(enabled: boolean): string[] {
  const roles = useBusRoles(enabled);
  const agents = useBusAgents(enabled);
  return useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const add = (raw: string | null | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      const label = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
      if (seen.has(label.toLowerCase())) return;
      seen.add(label.toLowerCase());
      list.push(label);
    };
    for (const r of roles.data?.roles ?? []) add(r.name);
    for (const a of agents.data?.agents ?? []) add(a.name);
    return list;
  }, [roles.data?.roles, agents.data?.agents]);
}

function CreateScopedDialog({
  recreate,
  streamsOn,
  returnFocusRef,
  fallbackFocusRef,
  onClose,
  onCreated,
}: {
  recreate: Token | null;
  streamsOn: boolean;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  fallbackFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onCreated: (created: TokenCreated) => void;
}) {
  const qc = useQueryClient();
  const availableRecipients = useRecipientOptions(true);
  const initialScopes: PatScope[] = recreate?.scopes
    ? [...recreate.scopes]
    : [];
  const initialPinned = recreate?.busRecipient ?? null;
  const initialExpiryDate =
    recreate?.expiresAt && Date.parse(recreate.expiresAt) > Date.now()
      ? recreate.expiresAt.slice(0, 10)
      : "";

  const [label, setLabel] = useState(recreate?.label ?? "");
  const [accessType, setAccessType] = useState<"standard" | "stream">(
    "standard",
  );
  const [channelName, setChannelName] = useState("");
  const [channelTouched, setChannelTouched] = useState(false);
  const [selected, setSelected] = useState<PatScope[]>(initialScopes);
  const [recipient, setRecipient] = useState<string>(
    initialPinned ?? "Any recipient",
  );
  const [duration, setDuration] = useState<ExpiryChoice>(
    initialExpiryDate ? "custom" : "none",
  );
  const [customDate, setCustomDate] = useState(initialExpiryDate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errRef = useRef<HTMLDivElement>(null);
  const labelInputRef = useRef<HTMLInputElement>(null);
  const handedOffRef = useRef(false);

  const isStream = streamsOn && !recreate && accessType === "stream";
  const trimmedChannel = channelName.trim();
  const channelOk = STREAM_NAME_RE.test(trimmedChannel);
  const showChannelError =
    isStream && (channelTouched || channelName.length > 0) && !channelOk;

  const hasBusSend = !isStream && selected.includes("bus:send");
  const today = utcDay(0);
  const minDate = utcDay(1);

  const pinnedMissing =
    hasBusSend &&
    initialPinned !== null &&
    recipient === initialPinned &&
    !availableRecipients.some(
      (r) => r.toLowerCase() === initialPinned.toLowerCase(),
    );

  // Build dropdown list, ensuring a missing pinned recipient blocks submit cleanly.
  const recipientOptions = useMemo(() => {
    const out = [...availableRecipients];
    if (
      initialPinned &&
      !out.some((r) => r.toLowerCase() === initialPinned.toLowerCase())
    ) {
      out.unshift(initialPinned);
    }
    return out;
  }, [availableRecipients, initialPinned]);

  useEffect(() => {
    if (pinnedMissing) {
      setError(
        "This recipient is no longer available. Choose another recipient.",
      );
    }
  }, [pinnedMissing]);

  const effectiveDate =
    duration === "none"
      ? ""
      : duration === "custom"
        ? customDate
        : utcDay(Number.parseInt(duration, 10));

  const validDate = effectiveDate !== "" && effectiveDate > today;
  const validExpiry = duration === "none" || validDate;
  const validRecipient = !hasBusSend || (recipient !== "" && !pinnedMissing);
  const canSubmit = isStream
    ? !busy && label.trim().length > 0 && channelOk
    : !busy &&
      label.trim().length > 0 &&
      selected.length > 0 &&
      validRecipient &&
      validExpiry;

  const hintText = validDate
    ? `Expires ${formatUtcExpiry(effectiveDate)}. Reminders 7 days and 1 day before expiry.`
    : duration === "custom"
      ? "Choose a future date."
      : "Valid until you revoke it. Set an end date for temporary access.";

  const toggleScope = (scope: PatScope) => {
    setError(null);
    setSelected((cur) =>
      cur.includes(scope) ? cur.filter((s) => s !== scope) : [...cur, scope],
    );
  };

  const submit = async () => {
    if (!canSubmit) return;
    const payload = isStream
      ? {
          label: label.trim(),
          scope: "stream" as const,
          streamName: trimmedChannel,
        }
      : {
          label: label.trim(),
          scopes: selected,
          ...(hasBusSend
            ? {
                busRecipient: recipient !== "Any recipient" ? recipient : null,
              }
            : {}),
          expiresAt: validDate ? toEndOfDayIso(effectiveDate) : null,
        };
    const parsed = TokenCreateInputSchema.safeParse(payload);
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.message ??
          (isStream
            ? "Enter a valid label and channel name."
            : "Enter a valid label and select at least one permission."),
      );
      errRef.current?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Never use react-query mutation cache for the returned plaintext secret.
      const created = await api.send(
        "POST",
        R.tokens,
        parsed.data,
        TokenCreatedSchema,
      );
      void qc.invalidateQueries({ queryKey: qk.tokens });
      if (isStream) {
        void qc.invalidateQueries({ queryKey: qk.streams });
      }
      handedOffRef.current = true;
      onCreated(created);
    } catch (e) {
      setError(
        e instanceof ApiClientError && e.status < 500
          ? e.message
          : "Couldn’t create this token. Check your connection and try again.",
      );
      errRef.current?.scrollIntoView?.({ block: "nearest" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell
      title={recreate ? "Recreate token" : "Create token"}
      onClose={onClose}
      busy={busy}
      initialFocusRef={labelInputRef}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      skipRestoreRef={handedOffRef}
      onSubmit={() => void submit()}
      footer={
        <>
          <small>
            {isStream
              ? channelOk
                ? `Write-only · ${trimmedChannel}`
                : "Enter a valid channel name"
              : `${selected.length} of 6 selected`}
          </small>
          <button
            type="button"
            className="oa-pats-btn"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="oa-pats-btn main"
            disabled={!canSubmit}
          >
            {busy
              ? "Creating..."
              : isStream
                ? "Create stream key"
                : "Create token"}
          </button>
        </>
      }
    >
      {recreate && (
        <p className="oa-pats-note warn">
          This creates a separate token. Replace the old token in your app
          before revoking it.
        </p>
      )}
      <label className="oa-pats-field">
        Label
        <input
          ref={labelInputRef}
          className="oa-pats-input"
          maxLength={80}
          autoComplete="off"
          placeholder={isStream ? "e.g. CI runner key" : "e.g. Release updates"}
          value={label}
          onChange={(e) => {
            setError(null);
            setLabel(e.target.value);
          }}
        />
      </label>
      {streamsOn && !recreate && (
        <fieldset className="oa-mode-fieldset">
          <legend className="oa-mode-legend">Access type</legend>
          <div className="oa-mode-picker">
            <label
              className="oa-mode-option"
              data-checked={!isStream ? "true" : "false"}
            >
              <input
                type="radio"
                name="oa-pat-access-type"
                value="standard"
                className="oa-mode-input"
                checked={!isStream}
                onChange={() => {
                  setError(null);
                  setAccessType("standard");
                }}
              />
              <span className="oa-mode-option-top">
                <span className="oa-radio-dot" aria-hidden="true" />
                Standard token
              </span>
              <span className="desc">
                Choose specific permissions for scripts or agents.
              </span>
            </label>
            <label
              className="oa-mode-option"
              data-checked={isStream ? "true" : "false"}
            >
              <input
                type="radio"
                name="oa-pat-access-type"
                value="stream"
                className="oa-mode-input"
                checked={isStream}
                onChange={() => {
                  setError(null);
                  setAccessType("stream");
                }}
              />
              <span className="oa-mode-option-top">
                <span className="oa-radio-dot" aria-hidden="true" />
                Write-only live stream
              </span>
              <span className="desc">
                Push live updates to one named channel.
              </span>
            </label>
          </div>
        </fieldset>
      )}
      {isStream ? (
        <div className="oa-stream-box">
          <div className="oa-pats-field" style={{ marginBottom: 0 }}>
            <label htmlFor="oa-stream-channel">Channel name</label>
            <input
              id="oa-stream-channel"
              type="text"
              className="oa-pats-input mono"
              value={channelName}
              placeholder="ci-build-logs"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={showChannelError || undefined}
              aria-describedby="oa-stream-channel-help"
              onBlur={() => setChannelTouched(true)}
              onChange={(e) => {
                setError(null);
                setChannelName(e.target.value);
              }}
            />
            <span
              id="oa-stream-channel-help"
              role={showChannelError ? "alert" : undefined}
              className={`oa-stream-help${showChannelError ? " is-error" : ""}`}
            >
              Use 1 to 64 lowercase letters, digits, dots, hyphens, or
              underscores.
            </span>
          </div>
          <div className="oa-stream-info">
            <div>
              <strong>Write-only access.</strong> This key can only push live
              updates to <code>{trimmedChannel || "unnamed"}</code>. It cannot
              read or change your pages, comments, memory, or settings.
            </div>
            <div>
              Recent updates are kept briefly so people who open a page late
              still see live progress.
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="oa-pats-perms-head">
            <b>Permissions</b>
            <small>Select at least one. Each permission is independent.</small>
          </div>
          {PAT_SCOPES.map((scope) => (
            <div key={scope}>
              <label className="oa-pats-check">
                <input
                  type="checkbox"
                  checked={selected.includes(scope)}
                  onChange={() => toggleScope(scope)}
                />
                <span>{SCOPE_LABELS[scope]}</span>
                <code className="oa-pats-code">{scope}</code>
              </label>
              {scope === "bus:send" && hasBusSend && (
                <div className="oa-pats-recipient">
                  <small>Message recipient</small>
                  <select
                    className="oa-pats-select"
                    aria-label="Message recipient"
                    value={pinnedMissing ? "" : recipient}
                    onChange={(e) => {
                      setError(null);
                      setRecipient(e.target.value);
                    }}
                  >
                    <option value="" disabled>
                      Choose recipient
                    </option>
                    {recipientOptions.map((opt) => {
                      const unavailable =
                        opt === initialPinned &&
                        !availableRecipients.some(
                          (r) => r.toLowerCase() === opt.toLowerCase(),
                        );
                      return (
                        <option key={opt} value={opt} disabled={unavailable}>
                          {unavailable ? `${opt} (unavailable)` : opt}
                        </option>
                      );
                    })}
                    <option value="Any recipient">Any recipient</option>
                  </select>
                </div>
              )}
            </div>
          ))}
          <div className="oa-pats-expiry">
            <label htmlFor="oa-pats-duration">
              <b>Expiration</b> · Optional
            </label>
            <select
              id="oa-pats-duration"
              className="oa-pats-select"
              value={duration}
              onChange={(e) => {
                setError(null);
                setDuration(e.target.value as ExpiryChoice);
              }}
            >
              {EXPIRY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            {duration === "custom" && (
              <input
                className="oa-pats-input"
                aria-label="Expiration date"
                type="date"
                min={minDate}
                value={customDate}
                onChange={(e) => {
                  setError(null);
                  setCustomDate(e.target.value);
                }}
              />
            )}
            <small>{hintText}</small>
          </div>
        </>
      )}
      <div ref={errRef} className="oa-pats-err" role="alert">
        {error}
      </div>
    </DialogShell>
  );
}

function ShowOnceDialog({
  created,
  returnFocusRef,
  fallbackFocusRef,
  onClose,
}: {
  created: TokenCreated;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  fallbackFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [copyMsg, setCopyMsg] = useState("");
  const [cmdCopyMsg, setCmdCopyMsg] = useState("");
  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const isStream = created.scope === "stream" && Boolean(created.streamName);
  const runCmd = isStream ? streamRunCommand(created.streamName as string) : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.token);
      setCopyMsg("Copied");
    } catch {
      setCopyMsg("Select the token and copy manually.");
    }
  };
  const copyCmd = async () => {
    try {
      await navigator.clipboard.writeText(runCmd);
      setCmdCopyMsg("Copied");
    } catch {
      setCmdCopyMsg("Select the command and copy manually.");
    }
  };
  if (isStream) {
    return (
      <DialogShell
        title="Stream key created"
        onClose={onClose}
        initialFocusRef={copyBtnRef}
        returnFocusRef={returnFocusRef}
        fallbackFocusRef={fallbackFocusRef}
        footer={
          <button type="button" className="oa-pats-btn main" onClick={onClose}>
            Done
          </button>
        }
      >
        <p className="oa-pats-note warn" role="alert" style={{ marginTop: 0 }}>
          <strong>You will not see this key again.</strong> Write-only access
          scoped strictly to <code>{created.streamName}</code>. It cannot read
          pages, comments, memory, or settings.
        </p>
        <div className="oa-pats-panel">
          <small>{created.label}</small>
          <code className="oa-pats-secret">{created.token}</code>
          <button
            ref={copyBtnRef}
            type="button"
            className="oa-pats-btn"
            onClick={() => void copy()}
          >
            Copy key
          </button>
          {copyMsg && (
            <span className="oa-pats-copy-msg" role="status">
              {copyMsg}
            </span>
          )}
        </div>
        <div className="oa-pats-panel">
          <small>Start streaming from your terminal</small>
          <code className="oa-pats-secret">{runCmd}</code>
          <button
            type="button"
            className="oa-pats-btn"
            onClick={() => void copyCmd()}
          >
            Copy command
          </button>
          {cmdCopyMsg && (
            <span className="oa-pats-copy-msg" role="status">
              {cmdCopyMsg}
            </span>
          )}
        </div>
        <small>
          Set the key in <code>OA_STREAM_KEY</code> first; the command never
          takes it as an argument.
        </small>
      </DialogShell>
    );
  }
  return (
    <DialogShell
      title="Token created"
      onClose={onClose}
      initialFocusRef={copyBtnRef}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      footer={
        <button type="button" className="oa-pats-btn main" onClick={onClose}>
          Done
        </button>
      }
    >
      <p>Copy this token now. You won’t see it again.</p>
      <div className="oa-pats-panel">
        <small>{created.label}</small>
        <code className="oa-pats-secret">{created.token}</code>
        <button
          ref={copyBtnRef}
          type="button"
          className="oa-pats-btn"
          onClick={() => void copy()}
        >
          Copy token
        </button>
        {copyMsg && (
          <span className="oa-pats-copy-msg" role="status">
            {copyMsg}
          </span>
        )}
      </div>
      <p>{summaryForToken(created)}</p>
      <small>
        {created.expiresAt
          ? `Expires ${formatUtcExpiry(created.expiresAt)}`
          : "No expiration"}
      </small>
      <p className="oa-pats-note warn">
        Save it in a secret manager. Never paste it into chat or commit it to
        code.
      </p>
    </DialogShell>
  );
}

function DetailsDialog({
  token,
  returnFocusRef,
  fallbackFocusRef,
  onClose,
}: {
  token: Token;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  fallbackFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const doneBtnRef = useRef<HTMLButtonElement>(null);
  const codes =
    token.scopes && token.scopes.length > 0
      ? token.scopes
      : token.scope === "read"
        ? ["artifacts:read"]
        : ["full"];
  return (
    <DialogShell
      title="Token details"
      onClose={onClose}
      initialFocusRef={doneBtnRef}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      footer={
        <button
          ref={doneBtnRef}
          type="button"
          className="oa-pats-btn main"
          onClick={onClose}
        >
          Done
        </button>
      }
    >
      <b>{token.label}</b>
      <p>
        {token.scope === "stream" && token.streamName
          ? `Write-only live stream · ${token.streamName}`
          : summaryForToken(token)}
      </p>
      <div className="oa-pats-panel">
        {codes.map((code) => (
          <div key={code}>
            <code className="oa-pats-code">{code}</code>
          </div>
        ))}
      </div>
      <p>The token value is hidden permanently.</p>
    </DialogShell>
  );
}

function RevokeDialog({
  token,
  returnFocusRef,
  fallbackFocusRef,
  onClose,
  onRevoked,
}: {
  token: Token;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  fallbackFocusRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onRevoked: (label: string) => void;
}) {
  const qc = useQueryClient();
  const revoke = useRevokeToken();
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setError(null);
    try {
      await revoke.mutateAsync(token.id);
      onRevoked(token.label);
    } catch (e) {
      if (e instanceof ApiClientError && e.status >= 400 && e.status < 500) {
        setError("The server refused revocation. This token is still active.");
      } else {
        setError(
          "Couldn’t confirm revocation. Refreshing your token list to check.",
        );
        void qc.invalidateQueries({ queryKey: qk.tokens });
      }
    }
  };
  return (
    <DialogShell
      title="Revoke token?"
      onClose={onClose}
      busy={revoke.isPending}
      initialFocusRef={cancelBtnRef}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      onSubmit={() => void confirm()}
      footer={
        <>
          <button
            ref={cancelBtnRef}
            type="button"
            className="oa-pats-btn"
            disabled={revoke.isPending}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="oa-pats-btn destroy"
            disabled={revoke.isPending}
          >
            {revoke.isPending ? "Revoking..." : "Revoke token"}
          </button>
        </>
      }
    >
      <b>{token.label}</b>
      <p>
        {token.scope === "stream" && token.streamName
          ? `Write-only live stream · ${token.streamName}`
          : summaryForToken(token)}
      </p>
      <p>
        Scripts and agents using this token will lose access immediately. This
        cannot be undone.
      </p>
      <div className="oa-pats-err" role="alert">
        {error}
      </div>
    </DialogShell>
  );
}

export function ScopedTokensCard() {
  const state = useMe();
  const hosted = state.status === "authed" && Boolean(state.me.instance.hosted);
  const frozen = useFrozen();
  const streamsOn = useFlag(STREAMS_FLAG);
  const q = useTokens();
  const githubReads = useToggleTokenGithubReads();
  const revokeOnly = useRevokeOnly();
  const canToggleGithubReads = !revokeOnly && !hosted;

  const [notice, setNotice] = useState<string>("");
  const [creating, setCreating] = useState<boolean>(false);
  const [recreateTarget, setRecreateTarget] = useState<Token | null>(null);
  const [createdSecret, setCreatedSecret] = useState<TokenCreated | null>(null);
  const [detailsTarget, setDetailsTarget] = useState<Token | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<Token | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const fallbackFocusRef = revokeOnly ? headingRef : createBtnRef;

  const rows = q.data ?? [];
  const activeStreamCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of rows) {
      if (t.scope !== "stream" || !t.streamName) continue;
      if (expiryStateOf(t.expiresAt).expired) continue;
      counts.set(t.streamName, (counts.get(t.streamName) ?? 0) + 1);
    }
    return counts;
  }, [rows]);
  const hasActiveStreams = activeStreamCounts.size > 0;
  const streamsQuery = useStreams(streamsOn && hasActiveStreams);
  const streamsByName = useMemo(() => {
    const map = new Map<string, StreamListItem>();
    for (const s of streamsQuery.data ?? []) {
      map.set(s.name, s);
    }
    return map;
  }, [streamsQuery.data]);

  if (revokeOnly && !q.isError && !q.data?.length) return null;

  return (
    <>
      {notice && (
        <div className="oa-pats-live" role="status">
          <div className="oa-pats-note">{notice}</div>
        </div>
      )}
      <section className="oa-pats-card" aria-labelledby="oa-pat-h">
        <header className="oa-pats-header">
          <h2 id="oa-pat-h" ref={headingRef} tabIndex={-1}>
            Personal access tokens
          </h2>
          {!revokeOnly && (
            <WriteLock>
              <button
                ref={createBtnRef}
                type="button"
                className="oa-pats-btn"
                onClick={(e) => {
                  returnFocusRef.current = e.currentTarget;
                  setRecreateTarget(null);
                  setCreating(true);
                }}
              >
                Create token
              </button>
            </WriteLock>
          )}
        </header>
        <p className="oa-pats-sub">
          {revokeOnly
            ? "You can revoke existing tokens. Creation is unavailable."
            : streamsOn
              ? "Let scripts and agents act as you, or push live updates to a named channel. Give each token only the access it needs."
              : "Let scripts and agents act as you. Give each token only the access it needs."}
        </p>
        {q.isError ? (
          <div className="oa-pats-row" role="alert">
            <span className="oa-pats-err" style={{ margin: 0 }}>
              Couldn’t load tokens.
            </span>
            <button
              type="button"
              className="oa-pats-btn"
              onClick={() => void q.refetch()}
            >
              Try again
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="oa-pats-empty">
            <KeyMark />
            <b>No tokens yet</b>
            <p>Create a token when a script or agent needs access.</p>
          </div>
        ) : (
          rows.map((t) => {
            const exp = expiryStateOf(t.expiresAt);
            const isStream = t.scope === "stream";
            const streamName = t.streamName ?? "";
            const streamInfo =
              isStream && streamsOn && !exp.expired && streamName
                ? streamsByName.get(streamName)
                : undefined;
            const health = streamInfo?.health ?? null;
            const live = health?.producerConnected === true;
            const refused = health?.refusedFrames ?? 0;
            const sharedCount = streamName
              ? Math.max(
                  streamInfo?.keys ?? 0,
                  activeStreamCounts.get(streamName) ?? 0,
                )
              : 0;
            const pulseTone: "live" | "warn" | "idle" = exp.expired
              ? "idle"
              : streamsOn && refused > 0
                ? "warn"
                : streamsOn && live
                  ? "live"
                  : "idle";
            const isLegacyFull =
              t.scopes == null && t.scope !== "read" && !isStream;
            return (
              <div
                key={t.id}
                className={`oa-pats-row${exp.expired ? " is-dimmed" : ""}`}
                data-token-scope={isStream ? "stream" : "standard"}
              >
                <div className="oa-pats-row-main">
                  {isStream ? (
                    <PulseMark tone={pulseTone} />
                  ) : (
                    <KeyMark idle={exp.expired} />
                  )}
                  <div className="oa-pats-row-body">
                    <div className="oa-pats-line">
                      <b>{t.label}</b>
                      {isStream && streamName && (
                        <span className="oa-pats-tag channel">
                          {streamName}
                        </span>
                      )}
                      {exp.tag && (
                        <span
                          className={`oa-pats-tag${exp.expired ? " dim" : ""}`}
                        >
                          {exp.tag}
                        </span>
                      )}
                    </div>
                    <p>{summaryForToken(t)}</p>
                    {isStream && streamsOn && !exp.expired && health && (
                      <div
                        className="oa-stream-health"
                        data-stream-health={streamName}
                      >
                        <span
                          className={`oa-health-pill ${live ? "live" : "idle"}`}
                        >
                          <span className="oa-health-dot" aria-hidden="true" />
                          {live ? "Producer live" : "Idle"}
                        </span>
                        <span className="oa-health-meta">
                          {health.activeViewers}{" "}
                          {health.activeViewers === 1 ? "viewer" : "viewers"}
                        </span>
                        <span className="oa-health-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="oa-health-meta">
                          {health.lastFrameAt
                            ? `Last frame ${agoMs(health.lastFrameAt)}`
                            : "No frames yet"}
                        </span>
                        {sharedCount > 1 && (
                          <>
                            <span className="oa-health-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="oa-health-shared">
                              Channel shared by {sharedCount} keys
                            </span>
                          </>
                        )}
                        {refused > 0 && (
                          <span
                            className="oa-health-pill warn"
                            data-refused="true"
                          >
                            {refused} {refused === 1 ? "frame" : "frames"}{" "}
                            rate-limited
                          </span>
                        )}
                      </div>
                    )}
                    {isStream &&
                      streamsOn &&
                      !exp.expired &&
                      streamInfo &&
                      !health && (
                        <div
                          className="oa-stream-health"
                          data-stream-health={streamName}
                        >
                          <span className="oa-health-meta">
                            Health unavailable
                          </span>
                        </div>
                      )}
                    <small>
                      Created {formatUtcDate(t.createdAt)} · Last used{" "}
                      {t.lastUsedAt ? relativeTime(t.lastUsedAt) : "never"} ·{" "}
                      {exp.label}
                    </small>
                  </div>
                </div>
                <div className="oa-pats-actions">
                  {!revokeOnly && !isStream && (
                    <button
                      type="button"
                      className="oa-pats-btn"
                      onClick={(e) => {
                        returnFocusRef.current = e.currentTarget;
                        if (exp.due) {
                          setRecreateTarget(t);
                          setCreating(true);
                        } else {
                          setDetailsTarget(t);
                        }
                      }}
                    >
                      {exp.due ? "Recreate" : "Details"}
                    </button>
                  )}
                  {!exp.expired && (
                    <button
                      type="button"
                      className="oa-pats-btn danger"
                      aria-label={`Revoke ${t.label}`}
                      onClick={(e) => {
                        returnFocusRef.current = e.currentTarget;
                        setRevokeTarget(t);
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </div>
                {canToggleGithubReads && isLegacyFull && (
                  <div className="oa-pats-gh-row">
                    <div className="oa-pats-gh-line">
                      <Switch
                        id={`${t.id}-gh-reads`}
                        label={`GitHub repo reads for ${t.label}`}
                        describedBy={`${t.id}-gh-reads-help`}
                        checked={Boolean(t.githubReads)}
                        disabled={
                          frozen ||
                          (githubReads.isPending &&
                            githubReads.variables?.id === t.id)
                        }
                        onChange={(next) =>
                          githubReads.mutate({ id: t.id, githubReads: next })
                        }
                      />
                      <label htmlFor={`${t.id}-gh-reads`}>
                        GitHub repo reads
                      </label>
                    </div>
                    <span
                      id={`${t.id}-gh-reads-help`}
                      className="oa-pats-gh-help"
                    >
                      Lets this token read pull requests, checks, files and
                      diffs in the connected GitHub repositories you can read.
                    </span>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>

      {creating && (
        <CreateScopedDialog
          recreate={recreateTarget}
          streamsOn={streamsOn}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={fallbackFocusRef}
          onClose={() => {
            setCreating(false);
            setRecreateTarget(null);
          }}
          onCreated={(created) => {
            setCreating(false);
            setRecreateTarget(null);
            setNotice(
              created.scope === "stream"
                ? "Stream key created."
                : "Token created.",
            );
            setCreatedSecret(created);
          }}
        />
      )}

      {createdSecret && (
        <ShowOnceDialog
          created={createdSecret}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={fallbackFocusRef}
          onClose={() => setCreatedSecret(null)}
        />
      )}

      {detailsTarget && (
        <DetailsDialog
          token={detailsTarget}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={fallbackFocusRef}
          onClose={() => setDetailsTarget(null)}
        />
      )}

      {revokeTarget && (
        <RevokeDialog
          token={revokeTarget}
          returnFocusRef={returnFocusRef}
          fallbackFocusRef={fallbackFocusRef}
          onClose={() => setRevokeTarget(null)}
          onRevoked={(label) => {
            setRevokeTarget(null);
            setNotice(`Revoked “${label}”. Access removed.`);
          }}
        />
      )}
    </>
  );
}
