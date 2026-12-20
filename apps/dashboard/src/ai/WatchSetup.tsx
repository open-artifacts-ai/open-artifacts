import { MICRO_USD_PER_AI_CREDIT } from "@oa/shared";
import { useEffect, useRef, useState } from "react";
import type {
  AssistantWatch,
  WatchRequest,
  WatchSettings,
} from "../api/assistantWatches";

export const events = {
  comment: "New human comment",
  version: "New page version",
  pr_opened: "Pull request opened",
  pr_merged: "Pull request merged",
};
export function expiry(at: number) {
  return new Date(at).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}
export function pageTitle(title: string, id: string) {
  return title + " · " + id;
}
export function repoEvent(event: AssistantWatch["event"]) {
  return event === "pr_opened" || event === "pr_merged";
}

export function WatchSetup({
  data,
  save,
  cancel,
  failed,
  another,
}: {
  data: WatchSettings;
  save: (request: WatchRequest) => void;
  cancel: () => void;
  failed: boolean;
  another: boolean;
}) {
  const [request, setRequest] = useState(data.tasks[0]?.request);
  const [event, setEvent] = useState<WatchRequest["event"]>("comment");
  const [picked, setPicked] = useState("");
  const [hours, setHours] = useState<WatchRequest["hours"]>(24);
  const [amount, setAmount] = useState("20");
  const [operation] = useState(() => crypto.randomUUID());
  const focus = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    focus.current?.focus();
  }, []);
  // Never switch to a different task or source because the list refreshed.
  const task = data.tasks.find((t) => t.request === request);
  if (!task)
    return (
      <>
        <h3>Unavailable task</h3>
        <p role="status" className="box">
          You no longer have access to the page or folder. No new runs will
          start.
        </p>
        <div className="actions">
          <button type="button" onClick={cancel}>
            Cancel
          </button>
        </div>
      </>
    );
  const fixedTask = !task.personal && data.tasks.length === 1;
  const repo = task.personal && repoEvent(event);
  const options = repo
    ? data.repos.map((id) => ({ id, title: id.split("/").at(-1) }))
    : [
        { id: task.destination, title: task.title },
        ...data.pages.filter((p) => p.id !== task.destination),
      ];
  const source = task.personal
    ? picked || (repo ? data.repos[0] : task.destination)
    : task.destination;
  const selected = options.find((p) => p.id === source);
  const label = repo ? source : pageTitle(selected?.title ?? "", source);
  const credits = Number(amount);
  const valid =
    Number.isSafeInteger(credits) &&
    credits > 0 &&
    credits <= Math.floor(Number.MAX_SAFE_INTEGER / MICRO_USD_PER_AI_CREDIT);
  const choices: WatchRequest["event"][] = repo
    ? ["pr_opened", "pr_merged"]
    : ["comment", "version"];
  const trigger = choices.includes(event) ? event : choices[0];
  function chooseRepository(value: boolean) {
    setPicked(value ? (data.repos[0] ?? "") : "");
    setEvent(value ? "pr_opened" : "comment");
  }
  const emptyRepo = repo && !data.repos.length;
  return (
    <>
      <h3>New watch</h3>
      <p className="sub">
        {!task.personal
          ? "This task belongs to a shared thread."
          : another
            ? "The existing watch continues while you set up another."
            : "Choose a task from your open conversations."}
      </p>
      {fixedTask ? (
        <div className="rule locked-choice">
          <span>Task</span>
          <strong>{task.prompt}</strong>
        </div>
      ) : (
        <label className="rule">
          Task
          <select
            ref={focus}
            value={task.request}
            onChange={(e) => {
              setRequest(e.target.value);
              chooseRepository(false);
            }}
          >
            {data.tasks.map((t) => (
              <option key={t.request} value={t.request}>
                {t.prompt}
              </option>
            ))}
          </select>
        </label>
      )}
      {task.personal && (
        <div className="line choice rule">
          <button
            type="button"
            aria-pressed={!repo}
            onClick={() => chooseRepository(false)}
          >
            Page
          </button>
          <button
            type="button"
            aria-pressed={repo}
            onClick={() => chooseRepository(true)}
          >
            Repository
          </button>
        </div>
      )}
      {emptyRepo ? (
        <>
          <div className="box" role="status">
            <strong>No repository access</strong>
            <p className="sub">
              No connected repository is available to this task. Check your
              existing permissions or choose a page.
            </p>
          </div>
          <div className="actions">
            <button type="button" onClick={cancel}>
              Cancel
            </button>
            <button type="button" onClick={() => chooseRepository(false)}>
              Use a page
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="fields rule">
            {task.personal ? (
              <label className="full">
                {repo ? "Repository" : "Page"}
                <select
                  value={selected ? source : ""}
                  onChange={(e) => setPicked(e.target.value)}
                >
                  {!selected && (
                    <option value="" disabled>
                      Unavailable
                    </option>
                  )}
                  {options.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
                <span>{selected ? label : "Unavailable"}</span>
              </label>
            ) : (
              <>
                <div className="full locked-choice">
                  <span>Page</span>
                  <span>{label}</span>
                </div>
                <div className="full box">
                  <strong>Shared task · Same page only</strong>
                  <p>
                    Replies stay in the original thread on {task.title}.
                    Everyone with access to this thread can read them. Other
                    pages and repositories are unavailable.
                  </p>
                </div>
              </>
            )}
            <label className="full">
              Event
              <select
                ref={fixedTask ? focus : undefined}
                value={trigger}
                onChange={(e) =>
                  setEvent(e.target.value as WatchRequest["event"])
                }
              >
                {choices.map((k) => (
                  <option key={k} value={k}>
                    {events[k]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Expires in
              <select
                value={hours}
                onChange={(e) =>
                  setHours(Number(e.target.value) as WatchRequest["hours"])
                }
              >
                <option value={1}>1 hour</option>
                <option value={24}>24 hours</option>
                <option value={168}>7 days</option>
              </select>
            </label>
            <label>
              Total credit cap
              <input
                type="number"
                min={1}
                step={1}
                value={amount}
                aria-invalid={!valid}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
          </div>
          <div className="box" aria-live="polite">
            {!selected
              ? "Unavailable"
              : valid
                ? events[trigger] +
                  " · " +
                  label +
                  " · Until " +
                  expiry(Date.now() + hours * 3600000) +
                  " · Up to " +
                  credits +
                  " credits total."
                : "Enter a whole number of credits greater than zero."}
          </div>
          <p className="muted">
            Only events after activation count. This watch cannot grant access
            or approve changes.
          </p>
          {failed && (
            <p role="alert" className="error rule">
              Couldn’t save. No watch started. Your choices are still here.
            </p>
          )}
          <div className="actions">
            <button type="button" onClick={cancel}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={!valid || !selected}
              onClick={() =>
                save({
                  operation,
                  request: task.request,
                  destination: task.destination,
                  thread: task.thread,
                  source,
                  event: trigger,
                  hours,
                  credits,
                })
              }
            >
              {failed ? "Retry save" : "Start watch"}
            </button>
          </div>
        </>
      )}
    </>
  );
}
