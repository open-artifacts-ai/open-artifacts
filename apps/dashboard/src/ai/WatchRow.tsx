import { useRef, useState } from "react";
import type { AssistantWatch } from "../api/assistantWatches";
import { events, expiry, pageTitle, repoEvent } from "./WatchSetup";

const labels = {
  watching: "Watching",
  access: "Paused",
  unavailable: "Source unavailable",
  failed: "Run failed",
  stopped: "Stopped",
  cap: "Cap reached",
  expired: "Expired",
};
const messages = {
  watching: "Watching for new events. No pending runs.",
  stopped: "No more runs. Previous usage still counts.",
  expired: "Time limit reached. No more runs.",
  cap: "Credit limit reached. No more runs.",
  access:
    "You no longer have access to the page or folder. No new runs will start.",
  failed:
    "Paused. The last run failed. No automatic retry. Review the task before restarting.",
  unavailable:
    "Paused. Source unavailable. Check the source before starting again.",
};
const number = (n: number) =>
  n.toLocaleString(undefined, { maximumFractionDigits: 4 });
export function unavailableWatch(row: AssistantWatch) {
  return (
    !row.source ||
    !row.prompt ||
    row.state === "access" ||
    row.state === "unavailable"
  );
}
export function WatchRow({
  row,
  stop,
  compact,
  review,
  multi,
  redact,
}: {
  row: AssistantWatch;
  stop: (id: string) => Promise<{ state: AssistantWatch["state"] }>;
  compact: boolean;
  review?: () => void;
  multi: boolean;
  redact: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);
  const { used, cap, reserved, event, expires, state } = row;
  const hidden = redact || unavailableWatch(row);
  const repo = repoEvent(event);
  const title = hidden ? "Unavailable task" : row.prompt;
  const label = hidden
    ? "Unavailable"
    : repo
      ? row.source
      : pageTitle(row.title ?? "", row.source ?? "");
  const paused =
    state === "access" || state === "unavailable" || state === "failed";
  const running = state === "watching";
  const canStop = running || (paused && !confirmed);
  const error = failed && canStop;
  const bad = error || (!confirmed && paused && state !== "access");
  const balance = number(used) + " of " + cap + " credits used";
  const ended = state === "stopped" || confirmed;
  const message = pending
    ? "Waiting for confirmation. This watch may still run."
    : error
      ? "Stop not confirmed. This watch may still run. Try again."
      : ended && reserved
        ? "No new runs. The reservation remains until the current run settles."
        : ended
          ? "No more runs. Previous usage still counts."
          : running && reserved
            ? "One run is pending. Its reservation counts toward the cap. Any unused credits return when the run settles."
            : running && (multi || compact)
              ? "No pending runs."
              : messages[state];
  async function finish() {
    setPending(true);
    setFailed(false);
    try {
      const result = await stop(row.id);
      // A terminal pause stays terminal on the server. An owner stop receipt
      // also confirms that it cannot schedule any further work.
      setConfirmed(
        result.state === "stopped" ||
          ["access", "unavailable", "failed"].includes(result.state),
      );
      status.current?.focus();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className={multi ? "watch rule" : "watch"}>
      <div className="line spread">
        <h3>{title}</h3>
        <span
          className={
            bad ? "error" : running && !pending && !ended ? "badge" : "muted"
          }
        >
          {pending
            ? "Stopping"
            : error
              ? "Stop failed"
              : ended
                ? "Stopped"
                : labels[state]}
        </span>
      </div>
      {compact && !hidden ? (
        <>
          <p className="sub">
            {label} · {events[event]}
          </p>
          <p className="sub">
            Until {expiry(expires)} · {balance} · {number(reserved)} reserved
          </p>
        </>
      ) : hidden ? null : (
        <>
          <dl>
            <dt>{repo ? "Repository" : "Page"}</dt>
            <dd>{label}</dd>
            <dt>Event</dt>
            <dd>{events[event]}</dd>
            <dt>{state === "expired" ? "Expired" : "Expires"}</dt>
            <dd>{expiry(expires)}</dd>
          </dl>
          <div className="line spread">
            <strong>{balance}</strong>
            <small>{number(reserved)} reserved</small>
          </div>
          <div aria-hidden="true" className="meter">
            <div style={{ width: (100 * used) / cap + "%" }} />
            <i style={{ width: (100 * reserved) / cap + "%" }} />
          </div>
          {(multi || reserved > 0) && (
            <p className="sub">
              {number(cap - used - reserved)} credits available
            </p>
          )}
        </>
      )}
      <p
        ref={status}
        tabIndex={-1}
        role={bad ? "alert" : "status"}
        className={bad ? "box error" : compact ? "muted" : "box"}
      >
        {message}
      </p>
      {hidden && (
        <dl>
          <dt>Source</dt>
          <dd>Unavailable</dd>
          <dt>Expires</dt>
          <dd>{expiry(expires)}</dd>
          <dt>Credits</dt>
          <dd>
            {number(used)} of {cap} used · {number(reserved)} reserved
          </dd>
        </dl>
      )}
      {(canStop || review) && (
        <div className="actions">
          {canStop && (
            <button
              type="button"
              className={error ? "primary" : undefined}
              aria-label={
                multi && !pending && !error
                  ? "Stop watch for " + title
                  : undefined
              }
              disabled={pending}
              onClick={finish}
            >
              {pending ? "Stopping…" : error ? "Retry stop" : "Stop watch"}
            </button>
          )}
          {review && !pending && !error && (
            <button
              type="button"
              data-new-watch=""
              className={paused && !confirmed ? undefined : "primary"}
              onClick={review}
            >
              {paused && !confirmed ? "Review setup" : "New watch"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
