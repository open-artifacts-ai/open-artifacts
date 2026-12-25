import {
  type ConnectorSummary,
  type ConnectorWritePolicy,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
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
import { AddConnector } from "./AddConnector";
import { ConnectorHandoffModal } from "./ConnectorHandoffModal";
import { callbackErrorTitle } from "./oauthErrors";
import "./connectors.css";

const statuses = {
  connected: ["Connected", "green"],
  needs_reconnect: ["Needs reconnect", "amber"],
  unreachable: ["Unreachable", "red"],
  pending_oauth: ["Pending", ""],
};
const policies: [ConnectorWritePolicy, string][] = [
  ["read_only", "Read only"],
  ["ask_to_write", "Ask to write"],
  ["allow_writes", "Allow writes"],
];
const auth = { oauth: "OAuth", bearer: "Bearer token", none: "Public" };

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
    read_only: "disabled by Read only",
    ask_to_write: "Ask card before running",
    allow_writes: "auto-run enabled",
  }[policy];
  return (
    <div className="tool-drawer">
      {(["read", "write"] as const).map((access) => {
        const tools = connector.tools.filter((t) => t.access === access);
        if (!tools.length) return null;
        const blocked = access === "write" && policy === "read_only";
        const ask = access === "write" && policy === "ask_to_write";
        return (
          <div key={access}>
            <div className="tool-group-label">
              {access === "read"
                ? "Read tools (auto-run)"
                : `Write tools (${writeHint})`}
            </div>
            {tools.map((t) => (
              <div className="tool-item" key={t.name}>
                <code
                  className="truncate"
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
                  className={`pill ${blocked || !t.enabled ? "" : ask ? "amber" : "green"}`}
                  onClick={() => toggle(t.name, !t.enabled)}
                >
                  {blocked
                    ? "Blocked"
                    : !t.enabled
                      ? "Disabled"
                      : ask
                        ? "Ask first"
                        : access === "write"
                          ? "Auto"
                          : "Enabled"}
                </button>
              </div>
            ))}
          </div>
        );
      })}
      {!connector.tools.length && "No tools discovered."}
    </div>
  );
}

function ConnectorRow({ connector }: { connector: ConnectorSummary }) {
  const [inspect, setInspect] = useState(false);
  const [more, setMore] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { current: c, busy, change } = useConnectorChange(connector);
  const oauth = useConnectorOAuth();
  const [label, tone] = statuses[c.status];
  const description =
    c.status === "connected"
      ? [
          auth[c.authType],
          c.accountLabel ?? (!c.presetId ? c.serverUrl.split(/[?#]/)[0] : null),
          `${c.readToolCount} read, ${c.writeToolCount} write tools`,
        ]
          .filter(Boolean)
          .join(" · ")
      : c.statusMessage || label;
  const sub = `Personal · ${description}`;
  const retry = c.status === "unreachable" || c.authType !== "oauth";
  return (
    <div className="oa-row">
      <div className="oa-row-ident">
        <div className="conn-mark">{c.mark}</div>
        <div className="conn-text">
          <div className="conn-name-line">
            <span className="conn-name" title={c.name}>
              {c.name}
            </span>
            <span className={`pill ${tone}`}>
              <span className="dot" />
              {label}
            </span>
          </div>
          <div className="conn-sub" title={sub}>
            {sub}
          </div>
        </div>
      </div>
      <div className="oa-row-controls">
        {c.status === "connected" ? (
          <fieldset
            className="seg"
            aria-label={`Write policy for ${c.name}`}
            disabled={busy}
          >
            {policies.map(([policy, text]) => (
              <button
                type="button"
                key={policy}
                aria-pressed={policy === c.writePolicy}
                className={policy === c.writePolicy ? "active" : ""}
                disabled={c.authType === "none" && policy !== "read_only"}
                onClick={() => {
                  if (policy !== c.writePolicy) change({ writePolicy: policy });
                }}
              >
                {text}
              </button>
            ))}
          </fieldset>
        ) : (
          <button
            type="button"
            className="btn primary sm"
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
          className="btn sm"
          aria-label={`More options for ${c.name}`}
          aria-expanded={more}
          onClick={() => setMore(!more)}
        >
          ...
        </button>
      </div>
      {more && (
        <div className="flex basis-full flex-wrap justify-end gap-2">
          <button
            className="btn sm"
            type="button"
            disabled={busy}
            onClick={() => {
              setMore(false);
              change("refresh");
            }}
          >
            Refresh
          </button>
          <button
            className="btn sm danger"
            type="button"
            disabled={busy}
            onClick={() => setConfirm(true)}
          >
            Disconnect
          </button>
        </div>
      )}
      <div className="oa-row-foot">
        <div className="chip-group">
          Agents: {!c.attachedAssistants.length && "None"}
          {c.attachedAssistants.map((key) => (
            <span className="mini-chip" key={key}>
              {key === HOSTED_AI_AGENT_KEY
                ? HOSTED_AI_AGENT_HANDLE
                : `@${key.replace(/^(hosted:|@)/, "")}`}
            </span>
          ))}
        </div>
        <button
          type="button"
          className="link-btn"
          aria-expanded={inspect}
          onClick={() => setInspect(!inspect)}
        >
          {inspect ? "Hide tools" : "Inspect tools"}
        </button>
      </div>
      {inspect && (
        <ToolDrawer
          connector={c}
          busy={busy}
          toggle={(name, enabled) =>
            change({ toolOverrides: { [name]: enabled } })
          }
        />
      )}
      {confirm && (
        <Modal
          title="Disconnect connector?"
          description={`Your agents will lose access to ${c.name}.`}
          onClose={() => setConfirm(false)}
          footer={
            <div className="connectors flex gap-2">
              <button
                type="button"
                className="btn"
                onClick={() => setConfirm(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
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

export function Connectors() {
  const on = useFlagState("ai.connectors");
  return on === null ? null : on ? <PersonalConnectors /> : <NotFound />;
}

function PersonalConnectors() {
  useDocumentTitle("Connectors");
  const instanceConfigOn = useFlag("mcp.instance_config");
  const q = useConnectors();
  const oauth = useConnectorOAuth();
  const [tab, setTab] = useState<"custom" | "directory" | null>(null);
  const [handoffToken, setHandoffToken] = useState<string | null>(null);
  const navigate = useNavigate();
  const search = useRouterState({
    select: (state) => state.location.searchStr,
  });
  const handled = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(search);
    const incomingHandoff = params.get("handoff");
    if (incomingHandoff && instanceConfigOn) {
      setHandoffToken(incomingHandoff);
      params.delete("handoff");
      void navigate({
        to: "/settings/connectors",
        replace: true,
        search: Object.fromEntries(params),
        hash: true,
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
      to: "/settings/connectors",
      replace: true,
      search: Object.fromEntries(params),
      hash: true,
    });
  }, [instanceConfigOn, navigate, search]);
  const empty = q.data?.connectors.length === 0;
  return (
    <div className="connectors mx-auto max-w-[740px]">
      <SettingsCard
        id="connectors"
        title="Connectors"
        subtitle={
          empty
            ? "Connect external MCP servers once and toggle them onto any hosted agent."
            : "Personal MCP servers for your hosted agents. Reads run automatically. Writes follow your policy."
        }
        action={
          q.data && (
            <button
              type="button"
              className="btn primary sm"
              onClick={() => setTab(empty ? "custom" : "directory")}
            >
              {empty ? "Add custom MCP" : "Add connector"}
            </button>
          )
        }
      >
        {q.isPending && <Skeleton className="h-28" aria-busy="true" />}
        {q.isError && (
          <div role="alert">
            Couldn't load connectors.{" "}
            <button
              type="button"
              className="link-btn"
              onClick={() => void q.refetch()}
            >
              Retry
            </button>
          </div>
        )}
        {empty ? (
          <div className="text-muted-foreground">
            No connectors added yet. Start with a 1-click OAuth connector or add
            any remote HTTPS MCP server.
            <div className="empty-grid">
              {q.data?.catalog
                .filter((p) => p.featuredOnEmpty)
                .map((p) => (
                  <div className="preset-card" key={p.presetId}>
                    <strong className="text-foreground">{p.name}</strong>
                    <span>
                      {p.available === false
                        ? (p.unavailableReason ?? p.description)
                        : p.description}
                    </span>
                    <button
                      type="button"
                      disabled={oauth.isPending || p.available === false}
                      className="btn primary sm mt-auto"
                      onClick={() => oauth.mutate({ presetId: p.presetId })}
                    >
                      Connect {p.name}
                    </button>
                  </div>
                ))}
            </div>
          </div>
        ) : (
          <div className="oa-rows">
            {q.data?.connectors.map((c) => (
              <ConnectorRow key={c.id} connector={c} />
            ))}
          </div>
        )}
      </SettingsCard>
      {tab && q.data && (
        <AddConnector
          initial={tab}
          catalog={q.data.catalog}
          close={() => setTab(null)}
        />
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
