import type { Comment, ConnectorReview } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { commentsKey, useAnswerAsk } from "../api/comments";
import { useFlag, useMePassiveQuery } from "../api/useFlag";
import { relativeTime } from "../library/time";
import "./connectorReview.css";

const results = {
  expired: [
    "Expired",
    "Time expired",
    "No action ran. A new request is required.",
  ],
  changed: [
    "Changed",
    "Review out of date",
    "The connector or request changed. The original request cannot run.",
  ],
  cancelled: ["Cancelled", "Request cancelled", "No action ran."],
  failed: [
    "Failed",
    "Action failed",
    "The server confirmed no change. Ask for a new proposal to try again.",
  ],
  completed: [
    "Completed",
    "Action completed",
    "The connector confirmed this call completed.",
  ],
  applying: [
    "Applying",
    "Applying once…",
    "Waiting for the server to confirm the result.",
  ],
  unknown: [
    "Status unknown",
    "Result unavailable",
    "Check the original request. Do not send it again.",
  ],
} as const;
const timestamp = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});

function PrivateLabel({ hidden = false }: { hidden?: boolean }) {
  return (
    <div className="only label">
      <svg aria-hidden="true" viewBox="0 0 20 20">
        <rect x="4" y="8" width="12" height="10" rx="2" />
        <path d="M6 8V6a4 4 0 018 0v2" />
      </svg>
      {hidden
        ? "Only the deciding owner can review this request."
        : "Only you can review"}
    </div>
  );
}

export function PrivateRequest() {
  return (
    <div className="oa-connector-review">
      <h3>Private request</h3>
      <PrivateLabel hidden />
    </div>
  );
}

export function ConnectorWriteReview({
  artifactId,
  threadId,
  c,
  disabled,
}: {
  artifactId: string;
  threadId: string;
  c: Comment;
  disabled: boolean;
}) {
  const me = useMePassiveQuery().data;
  const search = useFlag("ai.tool_search");
  const connectors = useFlag("ai.connectors");
  const assistant = useFlag("agents.hosted_ai");
  const q = useQueryClient();
  const answer = useAnswerAsk(artifactId, { inline: true, oneShot: true });
  const [checking, setChecking] = useState(false);
  const locked = useRef(false);
  const [now, setNow] = useState(Date.now);
  const a = c.ask?.connectorApproval;
  const review = a?.review;
  const expires = review?.expiresAt;
  const root = useRef<HTMLElement>(null);
  const focus = useRef(false);
  useEffect(() => {
    if (!expires || review?.state !== "proposal" || now >= expires) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(30000, expires - now),
    );
    return () => clearTimeout(timer);
  }, [expires, review?.state, now]);
  useEffect(() => {
    if (!focus.current || answer.isPending || checking) return;
    focus.current = false;
    if (document.activeElement === document.body)
      root.current?.focus({ preventScroll: true });
  }, [answer.isPending, checking]);
  const ask = c.ask;
  const approveOnceOpt = ask?.options.find(
    (o) => o.id === a?.options.approveOnce,
  );
  const cancelOpt = ask?.options.find((o) => o.id === a?.options.cancel);
  if (
    !search ||
    !connectors ||
    !assistant ||
    !a?.once ||
    !review ||
    !ask ||
    disabled ||
    a.callCount !== 1 ||
    a.options.approveAndAllow ||
    ask.options.length !== 2 ||
    !approveOnceOpt ||
    !cancelOpt
  )
    return <PrivateRequest />;
  const cancelling =
    answer.isPending && answer.variables?.optionId === a.options.cancel;
  const state: ConnectorReview["state"] = cancelling
    ? "proposal"
    : answer.isPending && answer.variables?.optionId === a.options.approveOnce
      ? "applying"
      : review.state !== "proposal"
        ? review.state
        : ask.answer || answer.isError
          ? "unknown"
          : ask.closed
            ? "changed"
            : now >= review.expiresAt
              ? "expired"
              : "proposal";
  const open = state === "proposal";
  const result = state === "proposal" ? null : results[state];
  const style =
    state === "completed"
      ? "success"
      : state === "failed" || state === "changed"
        ? "error"
        : "";
  const stamp = timestamp.format(review.expiresAt);
  const pick = (optionId: string) => {
    if (!open || locked.current || Date.now() >= review.expiresAt) return;
    focus.current = true;
    locked.current = true;
    answer.mutate({
      thread: threadId,
      comment: c.id,
      optionId,
      waitForServer: true,
    });
  };
  const check = async () => {
    if (checking) return;
    focus.current = true;
    setChecking(true);
    try {
      await q.invalidateQueries(
        { queryKey: commentsKey(artifactId) },
        { throwOnError: true },
      );
    } catch {
      // A failed read leaves the outcome unknown. Never retry a write.
    } finally {
      setChecking(false);
    }
  };
  return (
    <article
      className="oa-connector-review"
      data-ask=""
      aria-busy={cancelling}
      ref={root}
      tabIndex={-1}
    >
      <header>
        <span className={open ? "ask-badge" : `state ${style}`}>
          {result?.[0] ?? "Ask"}
        </span>
        <small>Assistant · {relativeTime(c.createdAt, now)}</small>
      </header>
      <h2>
        {open
          ? (a.confirmation?.question ?? "Allow one connector write?")
          : "Connector write"}
      </h2>
      <p className="label">{me?.instance.name}</p>
      <div className="summary">
        <div>
          <span>Host</span>
          <b>{review.host}</b>
        </div>
        <div>
          <span>Personal connection</span>
          {a.connectorName}
          {a.accountLabel && ` · ${a.accountLabel}`}
        </div>
        <div>
          <span>Tool · 1 call</span>
          {a.toolName}
        </div>
        {a.confirmation && (
          <div>
            <span>Confirmation prompt</span>
            <pre>{a.confirmation.message}</pre>
          </div>
        )}
        <div>
          <span>
            {review.input === "{}" ? "No input fields" : "Exact input · JSON"}
          </span>
          <pre>{review.input}</pre>
        </div>
      </div>
      {open && (
        <p>
          Send this request once. Each additional write needs a new approval.
        </p>
      )}
      {cancelling && (
        <div role="status" className="result">
          <strong>Cancelling…</strong>
          <p>Waiting for confirmation.</p>
        </div>
      )}
      {result && (
        <div role="status" className={`result ${style}`}>
          <strong>{result[1]}</strong>
          <p>{result[2]}</p>
        </div>
      )}
      <div className="expiry">
        {open
          ? `Expires ${stamp} · ${Math.ceil((review.expiresAt - now) / 60000)} min left`
          : state === "expired"
            ? `Expired ${stamp}`
            : timestamp.format(Date.parse(ask.answer?.at ?? c.createdAt))}
        <br />
        Request {a.approvalId}
      </div>
      <PrivateLabel />
      {open ? (
        <footer>
          <button
            type="button"
            disabled={cancelling}
            onClick={() => pick(a.options.cancel)}
          >
            {cancelOpt.label || "Cancel"}
          </button>
          <button
            type="button"
            disabled={cancelling}
            className="verify"
            onClick={() => pick(a.options.approveOnce)}
          >
            {approveOnceOpt.label || "Approve once"}
          </button>
        </footer>
      ) : state === "unknown" ? (
        <footer>
          <button type="button" disabled={checking} onClick={check}>
            Check status
          </button>
        </footer>
      ) : null}
    </article>
  );
}
