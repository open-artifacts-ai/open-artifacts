import {
  type ConnectorCatalogItem,
  type ConnectorSummary,
  type ConnectorWritePolicy,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
} from "@oa/shared";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  useConnectorChange,
  useConnectorOAuth,
  useConnectors,
} from "../api/connectors";
import { useFlag, useFlagState } from "../api/useFlag";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { NotFound } from "../pages/NotFound";
import { SettingsCard } from "../settings/ui";
import { AddConnector, RotateSecretModal } from "./AddConnector";
import { ConnectorHandoffModal } from "./ConnectorHandoffModal";
import { ConnectorLogo } from "./logos";
import { callbackErrorTitle } from "./oauthErrors";
import "./connectors.css";

const STATUS_META = {
  connected: ["Connected", "green"],
  needs_reconnect: ["Needs reconnect", "amber"],
  unreachable: ["Unreachable", "red"],
  pending_oauth: ["Pending", "mut"],
} as const;

const POLICIES: [ConnectorWritePolicy, string][] = [
  ["read_only", "Read only"],
  ["ask_to_write", "Ask to write"],
  ["allow_writes", "Allow writes"],
];

function authLabel(c: ConnectorSummary) {
  switch (c.authType) {
    case "oauth":
      return "OAuth";
    case "bearer":
      return "Bearer token";
    case "header":
      return c.headerName ? `API key · ${c.headerName}` : "API key";
    case "none":
      return "Public";
  }
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

function formatAgents(keys: string[]) {
  if (!keys.length) return "None";
  return keys
    .map((key) =>
      key === HOSTED_AI_AGENT_KEY
        ? HOSTED_AI_AGENT_HANDLE
        : `@${key.replace(/^(hosted:|@)/, "")}`,
    )
    .join(", ");
}

function queryMatches(query: string, fields: (string | null | undefined)[]) {
  const q = query.toLowerCase().trim();
  if (!q) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  return q.split(/\s+/).every((token) => hay.includes(token));
}

function searchAliases(presetId: string | null | undefined): string | null {
  switch (presetId) {
    case "github":
      return "repositories";
    case "google-drive":
      return "google workspace docs sheets slides";
    case "gmail":
      return "google workspace email mail inbox";
    case "google-calendar":
      return "google workspace meetings";
    default:
      return null;
  }
}

function ToolDrawer({
  connector,
  busy,
  toggle,
}: {
  connector: ConnectorSummary;
  busy: boolean;
  toggle: (name: string, enabled: boolean) => void;
}) {
  const policy = connector.writePolicy;
  const writeHint = {
    read_only: "Blocked",
    ask_to_write: "Ask before running",
    allow_writes: "Run automatically",
  }[policy];
  return (
    <div className="conn-drawer">
      {(["read", "write"] as const).map((access) => {
        const tools = connector.tools.filter((t) => t.access === access);
        if (!tools.length) return null;
        const blocked = access === "write" && policy === "read_only";
        const ask = access === "write" && policy === "ask_to_write";
        return (
          <div className="conn-tool-group" key={access}>
            <h3>
              {access === "read"
                ? "Read tools · Run automatically"
                : `Write tools · ${writeHint}`}
            </h3>
            {tools.map((t) => (
              <div className="conn-tool" key={t.name}>
                <code
                  title={[t.name, t.description].filter(Boolean).join(" · ")}
                >
                  {t.name}
                </code>
                <button
                  type="button"
                  role="switch"
                  aria-label={t.name}
                  aria-checked={t.enabled && !blocked}
                  disabled={busy || blocked}
                  className="conn-btn conn-tool-btn"
                  onClick={() => toggle(t.name, !t.enabled)}
                >
                  {blocked
                    ? "Blocked"
                    : !t.enabled
                      ? "Disabled"
                      : ask
                        ? "Ask first"
                        : "Enabled"}
                </button>
              </div>
            ))}
          </div>
        );
      })}
      {!connector.tools.length && (
        <small className="conn-muted">No tools discovered.</small>
      )}
    </div>
  );
}

function ConnectorRow({ connector }: { connector: ConnectorSummary }) {
  const [inspect, setInspect] = useState(false);
  const [more, setMore] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const { current: c, busy, change } = useConnectorChange(connector);
  const oauth = useConnectorOAuth();
  const [label, tone] = STATUS_META[c.status];
  const canRotateSecret = c.authType === "bearer" || c.authType === "header";
  const rotateLabel =
    c.authType === "header" ? "Update API key" : "Update token";
  const subtitle = (() => {
    if (c.status === "connected") {
      return [
        c.accountLabel ?? (!c.presetId ? hostOf(c.serverUrl) : null),
        authLabel(c),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    if (c.status === "needs_reconnect")
      return c.statusMessage || "Authorization expired. Sign in again.";
    if (c.status === "unreachable")
      return c.statusMessage || "The server did not respond.";
    return c.statusMessage || "Finish authorizing your account.";
  })();

  const retry = c.status === "unreachable" || c.authType !== "oauth";

  return (
    <div className="conn-account">
      <div className="conn-profile">
        <ConnectorLogo presetId={c.presetId} />
        <div className="conn-info">
          <div className="conn-line">
            <h3>{c.name}</h3>
            <span className="conn-status" data-tone={tone}>
              {label}
            </span>
          </div>
          <small title={subtitle}>{subtitle}</small>
        </div>
        <div className="conn-line conn-ops">
          {c.status === "connected" ? (
            <select
              className="conn-select"
              aria-label={`Write policy for ${c.name}`}
              disabled={busy}
              value={c.writePolicy}
              onChange={(e) => {
                const next = e.target.value as ConnectorWritePolicy;
                if (next !== c.writePolicy) change({ writePolicy: next });
              }}
            >
              {POLICIES.map(([policy, text]) => (
                <option
                  key={policy}
                  value={policy}
                  disabled={c.authType === "none" && policy !== "read_only"}
                >
                  {text}
                </option>
              ))}
            </select>
          ) : c.status === "needs_reconnect" && canRotateSecret ? (
            <button
              type="button"
              className="conn-btn"
              disabled={busy}
              onClick={() => setRotateOpen(true)}
            >
              {rotateLabel}
            </button>
          ) : (
            <button
              type="button"
              className="conn-btn"
              disabled={busy || oauth.isPending}
              onClick={() =>
                retry ? change("refresh") : oauth.mutate({ connectorId: c.id })
              }
            >
              {retry ? "Retry" : "Reconnect"}
            </button>
          )}
          <button
            type="button"
            className="conn-btn conn-more"
            aria-label={`More options for ${c.name}`}
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            ···
          </button>
        </div>
      </div>

      {more && (
        <div className="conn-actions conn-more-bar">
          <button
            className="conn-btn"
            type="button"
            disabled={busy}
            onClick={() => {
              setMore(false);
              change("refresh");
            }}
          >
            Refresh
          </button>
          {canRotateSecret && (
            <button
              className="conn-btn"
              type="button"
              disabled={busy}
              onClick={() => {
                setMore(false);
                setRotateOpen(true);
              }}
            >
              {rotateLabel}
            </button>
          )}
          <button
            className="conn-btn conn-error"
            type="button"
            disabled={busy}
            onClick={() => setConfirm(true)}
          >
            Disconnect
          </button>
        </div>
      )}

      {c.status === "connected" && (
        <div className="conn-actions">
          <span>Agents · {formatAgents(c.attachedAssistants)}</span>
          <button
            type="button"
            className="conn-text"
            aria-expanded={inspect}
            onClick={() => setInspect(!inspect)}
          >
            {inspect ? "Hide tools" : "Inspect tools"} · {c.readToolCount} read,{" "}
            {c.writeToolCount} write
          </button>
        </div>
      )}

      {inspect && c.status === "connected" && (
        <ToolDrawer
          connector={c}
          busy={busy}
          toggle={(name, enabled) =>
            change({ toolOverrides: { [name]: enabled } })
          }
        />
      )}

      {rotateOpen && (
        <RotateSecretModal connector={c} close={() => setRotateOpen(false)} />
      )}

      {confirm && (
        <Modal
          title={`Disconnect ${c.name}?`}
          description="Your agents will lose access to this connector."
          onClose={() => setConfirm(false)}
          footer={
            <div className="connectors conn-modal-end">
              <button
                type="button"
                className="conn-btn"
                onClick={() => setConfirm(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="conn-btn conn-primary"
                disabled={busy}
                onClick={() => change("disconnect")}
              >
                Disconnect
              </button>
            </div>
          }
        />
      )}
    </div>
  );
}

function PresetCard({
  preset,
  existing,
  oauthPending,
  onStart,
}: {
  preset: ConnectorCatalogItem;
  existing: ConnectorSummary[];
  oauthPending: boolean;
  onStart: () => void;
}) {
  const unavailable = preset.available === false;
  const hasConnected = existing.some((c) => c.status === "connected");
  const hasUnfinished = !hasConnected && existing.length > 0;
  const desc = unavailable
    ? (preset.unavailableReason ?? preset.description)
    : preset.description;
  const actionText = unavailable
    ? "Connect"
    : hasConnected
      ? "Add account"
      : hasUnfinished
        ? "Reconnect"
        : "Connect";
  const ariaLabel = unavailable
    ? `Connect ${preset.name}`
    : hasConnected
      ? `Add account for ${preset.name}`
      : hasUnfinished
        ? `Reconnect ${preset.name}`
        : `Connect ${preset.name}`;

  return (
    <div className="conn-preset" data-preset={preset.presetId}>
      <ConnectorLogo presetId={preset.presetId} />
      <div className="conn-info">
        <h3>{preset.name}</h3>
        <small title={desc}>{desc}</small>
      </div>
      <button
        type="button"
        className="conn-btn"
        aria-label={ariaLabel}
        disabled={oauthPending || unavailable}
        onClick={onStart}
      >
        {actionText}
      </button>
    </div>
  );
}

export function Connectors() {
  const on = useFlagState("ai.connectors");
  return on === null ? null : on ? <PersonalConnectorsSection /> : <NotFound />;
}

export function PersonalConnectorsSection({
  embedded = false,
}: {
  /** #6175: embedded inline inside Settings > My Assistant (#connectors). */
  embedded?: boolean;
} = {}) {
  useDocumentTitle(embedded ? null : "Connectors");
  const instanceConfigOn = useFlag("mcp.instance_config");
  const q = useConnectors();
  const oauth = useConnectorOAuth();
  const [customOpen, setCustomOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [handoffToken, setHandoffToken] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const search = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const handled = useRef(false);
  const targetRoute = embedded ? "/settings/assistant" : "/settings/connectors";

  useEffect(() => {
    const params = new URLSearchParams(search);
    const incomingHandoff = params.get("handoff");
    if (incomingHandoff && instanceConfigOn) {
      setHandoffToken(incomingHandoff);
      params.delete("handoff");
      void navigate({
        to: targetRoute,
        replace: true,
        search: Object.fromEntries(params),
        hash: embedded ? "connectors" : true,
      });
      return;
    }
    const failed = params.has("oauth_error");
    if (!failed && !params.has("connected")) {
      handled.current = false;
      return;
    }
    if (handled.current) return;
    handled.current = true;
    toast(
      failed
        ? {
            title: callbackErrorTitle(params.get("oauth_error")),
            tone: "danger",
          }
        : {
            title: "Authorization returned. Check your connector status.",
            tone: "info",
          },
    );
    params.delete("connected");
    params.delete("oauth_error");
    void navigate({
      to: targetRoute,
      replace: true,
      search: Object.fromEntries(params),
      hash: embedded ? "connectors" : true,
    });
  }, [embedded, instanceConfigOn, navigate, search, targetRoute]);

  const connectors = q.data?.connectors ?? [];
  const catalog = q.data?.catalog ?? [];
  const catalogByPreset = new Map(catalog.map((p) => [p.presetId, p]));

  const matchingAccounts = connectors.filter((c) => {
    const preset = c.presetId ? catalogByPreset.get(c.presetId) : undefined;
    return queryMatches(query, [
      c.name,
      c.accountLabel,
      hostOf(c.serverUrl),
      preset?.name,
      preset?.description,
      searchAliases(c.presetId),
      formatAgents(c.attachedAssistants),
      authLabel(c),
    ]);
  });

  const matchingCatalog = catalog.filter((p) =>
    queryMatches(query, [p.name, p.description, searchAliases(p.presetId)]),
  );

  const trimmedQuery = query.trim();
  const unavailableState = q.isPending || q.isError;

  const clearSearch = () => {
    setQuery("");
    searchInputRef.current?.focus();
  };

  return (
    <div
      className={
        embedded ? "connectors min-w-0" : "connectors mx-auto max-w-[740px]"
      }
    >
      <SettingsCard
        id={embedded ? "oa-personal-connectors-h" : "connectors"}
        title={embedded ? "Personal Connectors" : "Connectors"}
        subtitle={
          embedded
            ? "Apps only your assistant can read when you ask. Never shared with teammates."
            : undefined
        }
        action={
          <button
            type="button"
            className="conn-btn conn-primary"
            disabled={unavailableState}
            onClick={() => setCustomOpen(true)}
          >
            + Custom MCP
          </button>
        }
      >
        <p className="conn-subtitle">
          Connect your accounts and choose which tools your agents can use.
        </p>
        {/* biome-ignore lint/a11y/useSemanticElements: React 18 jsdom logs a warning for HTML <search> */}
        <div role="search" className="conn-find">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="10" cy="10" r="7" />
            <path d="m15 15 6 6" />
          </svg>
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            disabled={unavailableState}
            placeholder="Search connectors"
            aria-label="Search connectors and accounts"
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                clearSearch();
              }
            }}
          />
          {query && (
            <button type="button" className="conn-text" onClick={clearSearch}>
              Clear
            </button>
          )}
        </div>

        {q.isPending && (
          <p role="status" aria-busy="true" className="conn-loading">
            Loading connectors…
          </p>
        )}

        {q.isError && (
          <div role="alert" className="conn-between conn-headline">
            <span>Couldn't load connectors.</span>
            <button
              type="button"
              className="conn-btn"
              onClick={() => void q.refetch()}
            >
              Retry
            </button>
          </div>
        )}

        {q.data && (
          <>
            {matchingAccounts.length > 0 && (
              <div className="conn-section">
                <div className="conn-headline">
                  <b>Personal connections</b>
                  <small>{matchingAccounts.length}</small>
                </div>
                {matchingAccounts.map((c) => (
                  <ConnectorRow key={c.id} connector={c} />
                ))}
              </div>
            )}

            {matchingCatalog.length > 0 && (
              <div className="conn-section">
                <div className="conn-headline">
                  <b>
                    {trimmedQuery ? "Matching connectors" : "All connectors"}
                  </b>
                  <small role="status">{matchingCatalog.length}</small>
                </div>
                <div className="conn-catalog">
                  {matchingCatalog.map((p) => (
                    <PresetCard
                      key={p.presetId}
                      preset={p}
                      existing={connectors.filter(
                        (c) => c.presetId === p.presetId,
                      )}
                      oauthPending={oauth.isPending}
                      onStart={() => oauth.mutate({ presetId: p.presetId })}
                    />
                  ))}
                </div>
                <p className="conn-footnote">
                  New connections run reads automatically and ask before
                  writing.
                </p>
              </div>
            )}

            {trimmedQuery &&
              matchingAccounts.length === 0 &&
              matchingCatalog.length === 0 && (
                <div className="conn-empty" role="status">
                  <b>No matches</b>
                  <p>Try a different app or account name.</p>
                  <button
                    type="button"
                    className="conn-btn"
                    onClick={clearSearch}
                  >
                    Clear search
                  </button>
                </div>
              )}
          </>
        )}
      </SettingsCard>

      {customOpen && q.data && (
        <AddConnector close={() => setCustomOpen(false)} />
      )}

      {instanceConfigOn && handoffToken && (
        <ConnectorHandoffModal
          token={handoffToken}
          onClose={() => setHandoffToken(null)}
        />
      )}
    </div>
  );
}
