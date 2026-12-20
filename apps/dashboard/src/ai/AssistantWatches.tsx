import { useEffect, useRef, useState } from "react";
import {
  useAssistantWatches,
  type WatchRequest,
  type WatchSettings,
} from "../api/assistantWatches";
import { ApiClientError } from "../api/client";
import { unavailableWatch, WatchRow } from "./WatchRow";
import { events, expiry, pageTitle, repoEvent, WatchSetup } from "./WatchSetup";
import "./assistantWatches.css";

// Persist only the opaque operation. Never use a cached task or source label
// after reload. A lost response only allows reconciliation through GET.
function receipt(owner: string, value?: string | null) {
  const key = "oa:watch:pending:" + owner;
  try {
    if (value === null) sessionStorage.removeItem(key);
    else if (value) sessionStorage.setItem(key, value);
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function Pending({
  request,
  data,
  waiting,
  retry,
  checking,
  until,
}: {
  request?: WatchRequest;
  data: WatchSettings;
  waiting: boolean;
  retry: () => void;
  checking: boolean;
  until: number;
}) {
  const task = data.tasks.find((t) => t.request === request?.request);
  const repo = request && repoEvent(request.event);
  const page =
    request?.source === task?.destination
      ? task
      : data.pages.find((p) => p.id === request?.source);
  const label =
    request &&
    task &&
    (task.personal || (!repo && request.source === task.destination))
      ? repo
        ? data.repos.find((r) => r === request.source)
        : page && pageTitle(page.title, request.source)
      : null;
  return (
    <>
      <div className="line spread">
        <h3>{label ? task?.prompt : "Unavailable task"}</h3>
        <span className="muted">{waiting ? "Saving…" : "Status unknown"}</span>
      </div>
      {request && (
        <dl>
          <dt>{repo ? "Repository" : "Page"}</dt>
          <dd>{label ?? "Unavailable"}</dd>
          <dt>Event</dt>
          <dd>{events[request.event]}</dd>
          <dt>Expires</dt>
          <dd>{expiry(until)}</dd>
          <dt>Limit</dt>
          <dd>{request.credits} credits total</dd>
        </dl>
      )}
      {waiting ? (
        <>
          <div role="status" className="box">
            Waiting for confirmation. You can leave this page.
          </div>
          <div className="actions">
            <button type="button" disabled aria-busy="true">
              Saving…
            </button>
          </div>
        </>
      ) : (
        <>
          <div role="alert" className="box error">
            We lost the response. This watch may be running. Check its status
            before trying again.
          </div>
          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={checking}
              onClick={retry}
            >
              Check status
            </button>
          </div>
        </>
      )}
    </>
  );
}

export function AssistantWatches({
  owner,
  name,
}: {
  owner: string;
  name: string;
}) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(() => receipt(owner));
  const { query, start, stop } = useAssistantWatches(owner, pending);
  const [until, setUntil] = useState(0);
  const view = useRef<HTMLDivElement>(null);
  const { data, isError, isPending, isFetching } = query;
  const rows = data?.watches ?? [];
  const match = pending && rows.some((row) => row.operation === pending);
  const unknown = !!pending && !match;
  const waiting = start.isPending;
  useEffect(() => {
    if (match && !waiting) {
      receipt(owner, null);
      setPending(null);
      setEditing(false);
    }
  }, [match, waiting, owner]);
  function save(request: WatchRequest) {
    if (waiting || pending) return;
    setUntil(Date.now() + request.hours * 3600000);
    setPending(request.operation);
    receipt(owner, request.operation);
    start.mutate(request, {
      onSuccess: () => {
        setEditing(false);
        setPending(null);
        receipt(owner, null);
      },
      onError: (e) => {
        // Server rejections before insertion are safe to retry. Network failures,
        // timeouts and unrecognized receipts always require checking the list.
        if (
          e instanceof ApiClientError &&
          [400, 401, 403, 404, 409, 413, 422, 429].includes(e.status) &&
          e.code !== "internal"
        ) {
          setPending(null);
          receipt(owner, null);
        }
      },
    });
  }
  function create() {
    start.reset();
    setEditing(true);
  }
  function cancel() {
    setEditing(false);
    start.reset();
    requestAnimationFrame(() =>
      view.current
        ?.querySelector<HTMLButtonElement>("[data-new-watch]")
        ?.focus(),
    );
  }
  const setup = editing || unknown || waiting;
  const eligible = !!data?.tasks.length && !isError;
  const multi = rows.length > 1 && !setup;
  const mixed = rows.length === 1 && unavailableWatch(rows[0]) && eligible;
  const active = rows.some((row) => row.state === "watching");
  const add =
    eligible && !setup ? (
      <button
        type="button"
        data-new-watch=""
        className={multi ? undefined : "primary"}
        onClick={create}
      >
        New watch
      </button>
    ) : null;
  const retry = () => void query.refetch();
  return (
    <section className="oa-watch" aria-label="Watches">
      <div className="card">
        <div className="line spread">
          <h2>Watches</h2>
          <small>Personal · {name}</small>
        </div>
        <p className="sub">Resume a task when a specific event happens.</p>
        <div ref={view} className="rule">
          {isPending && (
            <>
              <div role="status">Loading your watches…</div>
              <div aria-hidden="true" className="skeleton">
                <div />
                <div />
                <div />
              </div>
            </>
          )}
          {isError && (
            <>
              <div className="box error" role="alert">
                <strong>Couldn’t load watches</strong>
                <p>
                  Existing watches may still run. Check your connection and try
                  again.
                </p>
              </div>
              <div className="actions">
                <button type="button" disabled={isFetching} onClick={retry}>
                  Retry
                </button>
              </div>
            </>
          )}
          {multi && (
            <div className="line spread choice">
              <h3>Your watches</h3>
              {add}
            </div>
          )}
          {rows.map((row) => (
            <WatchRow
              row={row}
              key={row.id}
              stop={stop.mutateAsync}
              compact={setup && !mixed}
              multi={multi}
              redact={isError}
              review={
                !multi &&
                !mixed &&
                !setup &&
                eligible &&
                row.state !== "watching"
                  ? create
                  : undefined
              }
            />
          ))}
          {data && !isError && !setup && !eligible && !rows.length && (
            <>
              <h3>No eligible tasks</h3>
              <p className="sub" role="status">
                Start a task with @Assistant in a thread you own. Return here
                while the task is open to add a watch.
              </p>
            </>
          )}
          {eligible && !setup && !rows.length && (
            <>
              <h3>No active watches</h3>
              <p className="sub">
                Choose an existing task to watch a page or repository.
              </p>
            </>
          )}
          {add && mixed && (
            <div className="rule">
              <div className="line spread choice">
                <h3>Other tasks</h3>
                {add}
              </div>
            </div>
          )}
          {add && !mixed && !multi && (!rows.length || active) && (
            <div className="actions">{add}</div>
          )}
          {data && setup && (
            <div className={rows.length ? "rule" : undefined}>
              {(unknown || waiting) && !isError && (
                <Pending
                  data={data}
                  request={start.variables}
                  waiting={waiting}
                  retry={retry}
                  checking={isFetching}
                  until={until}
                />
              )}
              {editing && (
                <div hidden={!!pending || waiting || isError}>
                  <WatchSetup
                    data={
                      isError
                        ? { ...data, tasks: [], pages: [], repos: [] }
                        : data
                    }
                    save={save}
                    cancel={cancel}
                    failed={start.isError}
                    another={active}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
