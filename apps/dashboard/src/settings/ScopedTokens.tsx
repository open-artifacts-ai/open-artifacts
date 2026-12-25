import {
  PAT_SCOPES,
  type PatScope,
  R,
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
  useToggleTokenGithubReads,
  useTokens,
} from "../api/queries";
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
    return `Stream: ${t.streamName ?? "unnamed"} · Write-only`;
  }
  if (t.scope === "read") return "Read only";
  return "Full access";
}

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

function KeyMark() {
  return (
    <span className="oa-pats-mark" aria-hidden="true">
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

function DialogShell({
  title,
  onClose,
  busy = false,
  footer,
  onSubmit,
  children,
}: {
  title: string;
  onClose: () => void;
  busy?: boolean;
  footer: React.ReactNode;
  onSubmit?: () => void;
  children: React.ReactNode;
}) {
  const headingId = useId();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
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
      <div className="oa-pats-dialog">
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
  onClose,
  onCreated,
}: {
  recreate: Token | null;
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

  const hasBusSend = selected.includes("bus:send");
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
  const canSubmit =
    !busy &&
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
    const busRecipient =
      hasBusSend && recipient !== "Any recipient" ? recipient : null;
    const expiresAt = validDate ? toEndOfDayIso(effectiveDate) : null;
    const parsed = TokenCreateInputSchema.safeParse({
      label: label.trim(),
      scopes: selected,
      ...(hasBusSend ? { busRecipient } : {}),
      expiresAt,
    });
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.message ??
          "Enter a valid label and select at least one permission.",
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
      onSubmit={() => void submit()}
      footer={
        <>
          <small>{selected.length} of 6 selected</small>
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
            {busy ? "Creating..." : "Create token"}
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
          className="oa-pats-input"
          maxLength={80}
          autoComplete="off"
          placeholder="e.g. Release updates"
          value={label}
          onChange={(e) => {
            setError(null);
            setLabel(e.target.value);
          }}
        />
      </label>
      <b>Permissions</b>
      <small>Select at least one. Each permission is independent.</small>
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
      <div ref={errRef} className="oa-pats-err" role="alert">
        {error}
      </div>
    </DialogShell>
  );
}

function ShowOnceDialog({
  created,
  onClose,
}: {
  created: TokenCreated;
  onClose: () => void;
}) {
  const [copyMsg, setCopyMsg] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.token);
      setCopyMsg("Copied");
    } catch {
      setCopyMsg("Select the token and copy manually.");
    }
  };
  return (
    <DialogShell
      title="Token created"
      onClose={onClose}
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
  onClose,
}: {
  token: Token;
  onClose: () => void;
}) {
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
      footer={
        <button type="button" className="oa-pats-btn main" onClick={onClose}>
          Done
        </button>
      }
    >
      <b>{token.label}</b>
      <p>{summaryForToken(token)}</p>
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
  onClose,
  onRevoked,
}: {
  token: Token;
  onClose: () => void;
  onRevoked: (label: string) => void;
}) {
  const qc = useQueryClient();
  const revoke = useRevokeToken();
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
      onSubmit={() => void confirm()}
      footer={
        <>
          <button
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
      <p>{summaryForToken(token)}</p>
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

  if (revokeOnly && !q.isError && !q.data?.length) return null;

  const rows = q.data ?? [];

  return (
    <>
      {notice && (
        <div className="oa-pats-live" role="status">
          <div className="oa-pats-note">{notice}</div>
        </div>
      )}
      <section className="oa-pats-card" aria-labelledby="oa-pat-h">
        <header className="oa-pats-header">
          <h2 id="oa-pat-h">Personal access tokens</h2>
          {!revokeOnly && (
            <WriteLock>
              <button
                type="button"
                className="oa-pats-btn"
                onClick={() => {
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
            const isLegacyFull =
              t.scopes == null && t.scope !== "read" && t.scope !== "stream";
            return (
              <div key={t.id} className="oa-pats-row">
                <div className="oa-pats-row-main">
                  <KeyMark />
                  <div className="oa-pats-row-body">
                    <div className="oa-pats-line">
                      <b>{t.label}</b>
                      {exp.tag && (
                        <span
                          className={`oa-pats-tag${exp.expired ? " dim" : ""}`}
                        >
                          {exp.tag}
                        </span>
                      )}
                    </div>
                    <p>{summaryForToken(t)}</p>
                    <small>
                      Created {formatUtcDate(t.createdAt)} · Last used{" "}
                      {t.lastUsedAt ? relativeTime(t.lastUsedAt) : "never"} ·{" "}
                      {exp.label}
                    </small>
                  </div>
                </div>
                <div className="oa-pats-line">
                  {!revokeOnly && t.scope !== "stream" && (
                    <button
                      type="button"
                      className="oa-pats-btn"
                      onClick={() => {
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
                      onClick={() => setRevokeTarget(t)}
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
          onClose={() => {
            setCreating(false);
            setRecreateTarget(null);
          }}
          onCreated={(created) => {
            setCreating(false);
            setRecreateTarget(null);
            setNotice("Token created.");
            setCreatedSecret(created);
          }}
        />
      )}

      {createdSecret && (
        <ShowOnceDialog
          created={createdSecret}
          onClose={() => setCreatedSecret(null)}
        />
      )}

      {detailsTarget && (
        <DetailsDialog
          token={detailsTarget}
          onClose={() => setDetailsTarget(null)}
        />
      )}

      {revokeTarget && (
        <RevokeDialog
          token={revokeTarget}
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
