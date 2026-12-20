import { type ConnectorSummary, HOSTED_AI_AGENT_KEY } from "@oa/shared";
import { useConnectorChange, useConnectors } from "../api/connectors";
import { AppLink } from "../library/AppLink";
import "./connectors.css";

function Toggle({
  connector,
  assistantKey,
}: {
  connector: ConnectorSummary;
  assistantKey: string;
}) {
  const { current, busy, change } = useConnectorChange(connector);
  const enabled = current.attachedAssistants.includes(assistantKey);
  const policy = {
    read_only: "read",
    ask_to_write: "ask",
    allow_writes: "write",
  }[current.writePolicy];
  return (
    <button
      type="button"
      className={enabled ? "conn-toggle on" : "conn-toggle"}
      disabled={busy}
      aria-pressed={enabled}
      onClick={() => change({ assistantKey, enabled: !enabled })}
    >
      <span aria-hidden="true" className="chk">
        {enabled ? "✓" : ""}
      </span>
      <span className="conn-name" title={current.name}>
        {current.name}
      </span>{" "}
      <span className="font-normal opacity-75">({policy})</span>
    </button>
  );
}

export function AssistantConnectors({
  assistantKey = HOSTED_AI_AGENT_KEY,
}: {
  assistantKey?: string;
}) {
  const q = useConnectors();
  const connected = q.data?.connectors.filter((c) => c.status === "connected");
  return (
    <div className="connectors">
      <div className="assist-row">
        <div className="assist-k">Connectors</div>
        <div className="min-w-0">
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {q.isPending && "Loading connectors…"}
            {q.isError && (
              <button
                type="button"
                className="link-btn"
                onClick={() => void q.refetch()}
              >
                Couldn't load connectors. Retry
              </button>
            )}
            {connected?.length === 0 && (
              <span className="text-[var(--oa-text-muted)]">
                No connectors connected yet.
              </span>
            )}
            {connected?.map((c) => (
              <Toggle key={c.id} connector={c} assistantKey={assistantKey} />
            ))}
          </div>
          <AppLink href="/settings/connectors" className="link-btn">
            Manage connectors in Settings →
          </AppLink>
        </div>
      </div>
    </div>
  );
}
