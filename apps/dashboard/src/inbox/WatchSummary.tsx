import {
  type SystemAsk,
  type WatchChoice,
  WatchChoiceSchema,
} from "@oa/shared";
import { useId } from "react";

type WatchReview = NonNullable<SystemAsk["watchReview"]>;
const labels = {
  comment: "New human comment",
  version: "New page version",
  pr_opened: "Pull request opened",
  pr_merged: "Pull request merged",
} as const;
const durations = { 1: "1 hour", 24: "24 hours", 168: "7 days" } as const;
export type WatchDraft = {
  event: string;
  hours: string;
  cap: string;
  badInput?: boolean;
};
const capLabel = (n: number) => n + (n === 1 ? " credit" : " credits");
export function watchSelection(r: WatchReview, d: WatchDraft) {
  if (d.badInput || !/^\d+$/.test(d.cap)) return;
  const parsed = WatchChoiceSchema.safeParse({
    event: d.event,
    hours: Number(d.hours),
    credits: Number(d.cap),
  }).data;
  return parsed && r.events.includes(parsed.event) ? parsed : undefined;
}
export function sameWatch(
  a: WatchReview,
  b: WatchReview,
  choice?: WatchChoice,
) {
  const x = a.watch,
    y = b.watch;
  if (
    a.destination !== b.destination ||
    a.thread !== b.thread ||
    a.taskTitle !== b.taskTitle ||
    a.prompt !== b.prompt ||
    a.source !== b.source ||
    a.title !== b.title ||
    a.name !== b.name ||
    a.kind !== b.kind ||
    a.workspace !== b.workspace ||
    a.events.join() !== b.events.join()
  )
    return false;
  if (
    y &&
    (y.used + y.reserved > y.cap || !Number.isFinite(Date.parse(y.expires)))
  )
    return false;
  const events = (Object.keys(labels) as WatchChoice["event"][]).filter(
    (v) => v.startsWith("pr_") === (b.kind === "repo"),
  );
  if (b.name === "unfollow")
    return (
      !b.events.length &&
      !b.selection &&
      !!x &&
      !!y &&
      x.id === y.id &&
      x.event === y.event &&
      events.includes(x.event) &&
      x.expires === y.expires &&
      x.cap === y.cap
    );
  if (!b.events.length || !b.events.every((v) => events.includes(v)))
    return false;
  if (b.state !== "completed") return !y && !b.selection;
  const approved = b.selection;
  return (
    !!y &&
    !!approved &&
    b.events.includes(approved.event) &&
    y.cap === approved.credits &&
    y.event === approved.event &&
    (!choice ||
      (choice.event === approved.event &&
        choice.hours === approved.hours &&
        choice.credits === approved.credits))
  );
}
export function watchMessage(r: WatchReview, state: string) {
  const stop = r.name === "unfollow";
  switch (state) {
    case "changed":
      return [
        "Changed",
        "Review out of date",
        stop
          ? "The watch or its status changed. The original request cannot run."
          : "The task, source or available limits changed. The original request cannot run.",
      ];
    case "applying":
      return [
        "Applying",
        stop ? "Stopping…" : "Starting…",
        stop
          ? "Waiting for confirmation. This watch may still run."
          : "Waiting for activation. Do not start another watch.",
      ];
    case "unknown":
      return [
        "Status unknown",
        stop ? "Stop not confirmed" : "Start not confirmed",
        stop
          ? "This watch may still run. Check the original request."
          : "The watch may be active. Check the original request.",
      ];
    case "completed":
      return [
        "Completed",
        stop ? "Stopped" : "Watching",
        stop
          ? "Watch stopped. No new runs will start." +
            (r.watch?.reserved
              ? " Reserved credits remain until the pending run settles."
              : "")
          : "Watch started. No credits spent or reserved at activation.",
      ];
    case "expired":
      return [
        "Expired",
        "Time expired",
        stop
          ? "This request did not stop the watch."
          : "No watch started. A new review is required.",
      ];
    case "cancelled":
      return [
        "Cancelled",
        "Request cancelled",
        stop ? "This request did not stop the watch." : "No watch started.",
      ];
    case "failed":
      return [
        "Failed",
        stop ? "Couldn’t stop the watch" : "Couldn’t start the watch",
        stop
          ? "The watch may still run. Review it in Settings."
          : "The server confirmed no watch started. Request a new review.",
      ];
  }
}
const expiry = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});
export function WatchSummary({
  review: r,
  open,
  state,
  draft: d,
  change,
}: {
  review: WatchReview;
  open: boolean;
  state: string;
  draft: WatchDraft;
  change: (d: WatchDraft) => void;
}) {
  const note = useId();
  const stop = r.name === "unfollow",
    repo = r.kind === "repo",
    w = r.watch;
  const edit = !stop && open && state !== "cancelling";
  const selected = watchSelection(r, d);
  const pick = edit ? undefined : (r.selection ?? selected);
  const bad =
    !!d.badInput ||
    (!!d.cap &&
      !watchSelection(r, { ...d, event: r.events[0] ?? "", hours: "1" }));
  return (
    <>
      <h2>
        {stop
          ? open
            ? "Stop this watch?"
            : "Stop watch"
          : open
            ? "Start one watch?"
            : "Start watch"}
      </h2>
      <p className="label">{r.workspace} · Owner only</p>
      <div className="summary">
        <div>
          <span>Private task</span>
          <b>{r.prompt}</b>
        </div>
        <div>
          <span>Return only to this thread</span>
          <b>{r.taskTitle}</b>
          <br />
          Page · {r.destination}
          <br />
          Thread · {r.thread}
        </div>
        <div>
          <span>{repo ? "Repository" : "Watched page"}</span>
          <b>{repo ? "github.com/" + r.source : r.title}</b>
          {!repo && (
            <>
              <br />
              ID · {r.source}
            </>
          )}
        </div>
        {w && (
          <div>
            <span>Watch ID</span>
            <code className="watch-id">{w.id}</code>
          </div>
        )}
        {(w || pick) && (
          <>
            <div>
              <span>Event</span>
              <b>{w ? labels[w.event] : pick && labels[pick.event]}</b>
            </div>
            <div>
              <span>
                {stop
                  ? "Watch expiry"
                  : w
                    ? "Watch expires"
                    : "Expires after activation"}
              </span>
              {w
                ? expiry.format(Date.parse(w.expires))
                : pick && durations[pick.hours]}
            </div>
            <div>
              <span>Total credit cap</span>
              {w ? capLabel(w.cap) : pick && capLabel(pick.credits)}
            </div>
          </>
        )}
        {stop && w && (
          <div>
            <span>Credits at review</span>
            <b>
              {w.used} spent · {w.reserved} reserved
            </b>
            <br />
            {Number((w.cap - w.used - w.reserved).toFixed(4))} unused at review
            <div className="watchbar" aria-hidden="true">
              <i style={{ width: (100 * w.used) / w.cap + "%" }} />
              <i style={{ width: (100 * w.reserved) / w.cap + "%" }} />
            </div>
          </div>
        )}
      </div>
      {edit && (
        <div className="watch-form">
          <label>
            Event
            <select
              value={d.event}
              onChange={(e) => change({ ...d, event: e.target.value })}
            >
              <option value="">Choose…</option>
              {(Object.keys(labels) as WatchChoice["event"][])
                .filter((v) => r.events.includes(v))
                .map((v) => (
                  <option key={v} value={v}>
                    {labels[v]}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Expires in
            <select
              value={d.hours}
              onChange={(e) => change({ ...d, hours: e.target.value })}
            >
              <option value="">Choose…</option>
              {Object.entries(durations).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Total credit cap
            <input
              inputMode="numeric"
              type="number"
              step="1"
              min="1"
              value={d.cap}
              aria-describedby={note}
              aria-invalid={bad}
              onChange={(e) =>
                change({
                  ...d,
                  cap: e.target.value,
                  badInput: e.target.validity.badInput,
                })
              }
            />
          </label>
          <output
            id={note}
            aria-live="polite"
            className={bad ? "bad" : undefined}
          >
            {bad
              ? "Enter a valid whole number of credits greater than zero."
              : selected
                ? labels[selected.event] +
                  " · " +
                  durations[selected.hours] +
                  " from activation · " +
                  capLabel(selected.credits) +
                  " total."
                : "Choose an event, a duration and a total cap."}
          </output>
        </div>
      )}
      {open && (
        <p>
          {stop
            ? "Stop new runs for this watch only. Credits already spent still count." +
              (w?.reserved ? " The pending run can still settle." : "")
            : "Starting costs 0 credits. New matching events can run this task automatically and spend up to your total cap."}
        </p>
      )}
    </>
  );
}
