import type {
  Comment,
  CommentAsk,
  ConnectorPrompt,
  ConnectorWriteApprovalMeta,
} from "@oa/shared";
import { useConnectorOAuth, useTurnActivity } from "../api/connectors";
import { useFlag } from "../api/useFlag";
import { AppLink } from "../library/AppLink";
import "./connectors.css";

function Recovery({ prompt }: { prompt: ConnectorPrompt }) {
  const oauth = useConnectorOAuth();
  const expired = prompt.kind === "expired";
  const target =
    expired && prompt.connectorId
      ? { connectorId: prompt.connectorId }
      : !expired && prompt.presetId
        ? { presetId: prompt.presetId }
        : null;
  return (
    <div className="my-2 flex flex-wrap gap-2">
      {target && (
        <button
          type="button"
          className="btn primary sm"
          disabled={oauth.isPending}
          onClick={() => oauth.mutate(target)}
        >
          {expired ? "Reconnect" : "Connect"} {prompt.connectorName}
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

export function ConnectorActivity({
  artifactId,
  comment,
}: {
  artifactId: string;
  comment: Comment;
}) {
  const enabled = useFlag("ai.connectors");
  const activity = useTurnActivity(artifactId, comment.id);
  if (!enabled) return null;
  const prompt = comment.connectorPrompt ?? activity?.connectorPrompt;
  const trace = (comment.connectorTrace ?? activity?.connectorTrace)
    ?.map(
      (t) =>
        `${t.action === "read" ? "Read" : "Write"} ${t.connectorName} · ${t.summary}`,
    )
    .join(" · ");
  if (!trace && !prompt) return null;
  return (
    <div className="connectors">
      {trace && (
        <div className="trace-pill" title={trace}>
          <span className="truncate">{trace}</span>
        </div>
      )}
      {prompt && <Recovery prompt={prompt} />}
    </div>
  );
}

function summary(meta: ConnectorWriteApprovalMeta) {
  return [
    `Connector: ${meta.connectorName} (Personal${meta.accountLabel ? ` · ${meta.accountLabel}` : ""})`,
    `Tool:      ${meta.toolName} (${meta.callCount} ${meta.callCount === 1 ? "call" : "calls"})`,
    ...Object.entries(meta.argsSummary).map(
      ([k, v]) => `${k}: ${JSON.stringify(v)}`,
    ),
    ...(meta.items ?? []).map((text, i) => `${i + 1}. ${text}`),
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
  const { approveOnce, approveAndAllow, cancel } = meta.options;
  const ids = [approveOnce, approveAndAllow, cancel];
  const options = ids.map((id) => ask.options.find((o) => o.id === id));
  const valid = options.every(Boolean) && new Set(ids).size === 3;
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
          options.map(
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
