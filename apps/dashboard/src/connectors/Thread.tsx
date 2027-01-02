import type {
  Comment,
  CommentAsk,
  ConnectorPrompt,
  ConnectorWriteApprovalMeta,
} from "@oa/shared";
import type { ReactNode } from "react";
import { useConnectorOAuth, useTurnActivity } from "../api/connectors";
import { useFlag } from "../api/useFlag";
import { AppLink } from "../library/AppLink";
import "./connectors.css";

export function ConnectorRecovery({
  prompt,
  returnTo,
}: {
  prompt: ConnectorPrompt;
  returnTo: string;
}) {
  const oauth = useConnectorOAuth();
  const expired = prompt.kind === "expired";
  const target =
    expired && prompt.connectorId
      ? { connectorId: prompt.connectorId }
      : !expired && prompt.presetId
        ? { presetId: prompt.presetId }
        : null;
  const label = `${expired ? "Reconnect" : "Connect"} ${prompt.connectorName}`;
  return (
    <div className="connectors my-2 flex flex-wrap gap-2">
      {target && (
        <button
          type="button"
          className="btn primary sm conn-recovery-btn"
          title={label}
          disabled={oauth.isPending}
          onClick={() => oauth.mutate({ ...target, returnTo })}
        >
          <span className="truncate">{label}</span>
        </button>
      )}
      {(!expired || !target) && (
        <AppLink className="btn sm" href="/settings/connectors">
          Open Connectors
        </AppLink>
      )}
    </div>
  );
}

function ConnectorTrace({ entries }: { entries: Comment["connectorTrace"] }) {
  const trace = entries
    ?.map(
      (t) =>
        `${t.action === "read" ? "Read" : "Write"} ${t.connectorName} · ${t.summary}`,
    )
    .join(" · ");
  return trace ? (
    <div className="connectors">
      <div className="trace-pill" title={trace}>
        <span className="truncate">{trace}</span>
      </div>
    </div>
  ) : null;
}

export function ConnectorActivity({
  artifactId,
  threadId,
  comment,
  children,
}: {
  artifactId: string;
  threadId: string;
  comment: Comment;
  children: ReactNode;
}) {
  const enabled = useFlag("ai.connectors");
  const activity = useTurnActivity(artifactId, comment.id);
  const prompt = comment.connectorPrompt ?? activity?.connectorPrompt;
  return (
    <>
      {enabled && (
        <ConnectorTrace
          entries={comment.connectorTrace ?? activity?.connectorTrace}
        />
      )}
      {children}
      {enabled && prompt && (
        <ConnectorRecovery
          prompt={prompt}
          returnTo={`/a/${encodeURIComponent(artifactId)}?thread=${encodeURIComponent(threadId)}`}
        />
      )}
    </>
  );
}

function summary(meta: ConnectorWriteApprovalMeta) {
  const items = meta.items ?? [];
  const extraConfirmation =
    meta.confirmation?.message && !items.includes(meta.confirmation.message)
      ? [meta.confirmation.message]
      : [];
  return [
    `Connector: ${meta.connectorName} (Personal${meta.accountLabel ? ` · ${meta.accountLabel}` : ""})`,
    `Tool:      ${meta.toolName} (${meta.callCount} ${meta.callCount === 1 ? "call" : "calls"})`,
    ...Object.entries(meta.argsSummary).map(
      ([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
    ),
    ...items.map((text, i) => `${i + 1}. ${text}`),
    ...extraConfirmation,
  ].join("\n");
}

export function ConnectorApproval({
  ask,
  meta,
  disabled,
  pending,
  failed,
  submit,
}: {
  ask: CommentAsk;
  meta: ConnectorWriteApprovalMeta;
  disabled: boolean;
  pending: boolean;
  failed: boolean;
  submit: (id: string) => void;
}) {
  // Legacy cards can outlive a rollout. Keep recorded answers intact, but
  // never offer a future grant the current server refuses.
  const hideGrant = useFlag("ai.tool_search") && !ask.answer && !ask.closed;
  const { approveOnce, approveAndAllow, cancel } = meta.options;
  const isConfirmation = Boolean(meta.confirmation);
  const ids = isConfirmation
    ? [approveOnce, cancel]
    : [approveOnce, approveAndAllow, cancel];
  const options = ids.map((id) =>
    id ? ask.options.find((o) => o.id === id) : undefined,
  );
  const visible =
    hideGrant && !isConfirmation
      ? options.filter((opt) => opt?.id !== approveAndAllow)
      : options;
  const valid = isConfirmation
    ? !approveAndAllow &&
      ask.options.length === 2 &&
      options.every(Boolean) &&
      new Set(ids).size === 2
    : options.every(Boolean) && new Set(ids).size === 3;
  return (
    <div className="connectors">
      <div data-ask="" className="ask-box">
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <span className="ask-q">{ask.question}</span>
          {!ask.answer && !ask.closed && (
            <span className="pill amber">Approval needed</span>
          )}
        </div>
        <pre className="ask-pre">{summary(meta)}</pre>
        {valid ? (
          visible.map(
            (opt, i) =>
              opt && (
                <button
                  type="button"
                  key={opt.id}
                  data-option={opt.id}
                  className={
                    ask.answer?.optionId === opt.id
                      ? "ask-opt picked"
                      : "ask-opt"
                  }
                  disabled={disabled || pending || !!ask.answer || ask.closed}
                  onClick={() => submit(opt.id)}
                >
                  <span aria-hidden="true" className="opt-letter">
                    {"ABC"[i]}
                  </span>
                  <span className="flex-1">
                    {opt.id === approveAndAllow
                      ? `Approve and allow ${meta.connectorName} writes automatically`
                      : opt.label}
                  </span>
                  {i === 0 && !ask.answer && (
                    <span className="pill green">Recommended</span>
                  )}
                </button>
              ),
          )
        ) : (
          <div role="alert">Approval unavailable.</div>
        )}
        {pending && <div role="status">Submitting decision…</div>}
        {failed && (
          <div role="alert">Couldn't submit the decision. Try again.</div>
        )}
        {ask.closed && !ask.answer && <div>Closed</div>}
      </div>
    </div>
  );
}
