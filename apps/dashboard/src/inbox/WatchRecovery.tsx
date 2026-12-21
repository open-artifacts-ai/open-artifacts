import type { SystemAsk } from "@oa/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { fetchSystemAsk } from "../api/systemAsks";
import { useFlag, useMePassiveQuery } from "../api/useFlag";
import { sameWatch } from "./WatchSummary";
import "../connectors/connectorReview.css";
import "./memoryReview.css";

type Marker = { owner: string; id: string; stop: boolean };
// Session storage is origin and tab scoped. Store only opaque IDs, separated
// by owner and operation. Never persist the private card or its limits.
const prefix = (owner: string) => "oa:watch-check:" + owner + ":";
const key = ({ owner, id, stop }: Marker) =>
  prefix(owner) + (stop ? "stop:" : "start:") + id;
export function trackWatch(m: Marker, pending: boolean) {
  try {
    if (pending) sessionStorage.setItem(key(m), m.id);
    else sessionStorage.removeItem(key(m));
  } catch {
    /* The current card still has read-only recovery in memory. */
  }
}
function markers(owner: string) {
  const found = new Map<string, Marker>();
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const name = sessionStorage.key(i);
      if (!name?.startsWith(prefix(owner))) continue;
      const id = sessionStorage.getItem(name);
      if (!id || !/^watch_[a-zA-Z0-9_-]{16}$/.test(id)) continue;
      const m = { id, owner, stop: name === key({ id, owner, stop: true }) };
      if (name === key(m)) found.set(id, m);
    }
  } catch {
    return [];
  }
  return [...found.values()];
}
export function useWatchRecovery() {
  const owner = useMePassiveQuery().data?.user?.id;
  const host = useFlag("agents.hosted_ai");
  const author = useFlag("ai.guarded_authoring");
  const reads = useFlag("ai.workspace_reads");
  const watches = useFlag("ai.assistant_watches");
  const search = useFlag("ai.tool_search");
  const system = useFlag("asks.system");
  const enabled = host && author && reads && watches && search && system;
  const found = useMemo(
    () => (owner && enabled ? markers(owner) : []),
    [owner, enabled],
  );
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  return {
    items: found.filter((m) => !hidden.has(key(m))),
    hide: (m: Marker) => setHidden((old) => new Set(old).add(key(m))),
  };
}
type Phase =
  | "reload"
  | "checking"
  | "error"
  | "completed"
  | "expired"
  | "hidden";
export function WatchRecovery({
  marker,
  terminal,
  onHidden,
}: {
  marker: Marker;
  onHidden: () => void;
  terminal: (card: SystemAsk) => React.ReactNode;
}) {
  const { id, owner, stop } = marker;
  const [phase, setPhase] = useState<Phase>("reload");
  const [card, setCard] = useState<SystemAsk>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const busy = phase === "checking",
    done = phase === "completed",
    end = done || phase === "expired";
  function clear(p: Phase) {
    trackWatch(marker, false);
    setPhase(p);
    if (p === "hidden") onHidden();
  }
  async function check() {
    if (request.current || end) return;
    const controller = new AbortController();
    request.current = controller;
    setPhase("checking");
    try {
      const next = await fetchSystemAsk(id, controller.signal);
      if (controller.signal.aborted) return;
      const r = next.watchReview;
      if (
        next.id !== id ||
        next.kind !== "assistant_watch" ||
        !r ||
        r.name !== (stop ? "unfollow" : "follow") ||
        !sameWatch(r, r) ||
        next.ask.decider.kind !== "user" ||
        next.ask.decider.id !== owner ||
        !next.ask.decider.me
      )
        return clear("hidden");
      if (
        r.state === "completed" &&
        next.ask.answer?.yes &&
        next.ask.answer.optionId === "approve_once"
      )
        return clear("completed");
      if (r.state === "expired" && next.ask.closed && !next.ask.answer)
        return clear("expired");
      if (
        ["cancelled", "failed", "changed"].includes(r.state) &&
        next.ask.closed
      ) {
        trackWatch(marker, false);
        setCard(next);
        return;
      }
      setPhase("reload");
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiClientError && [401, 403, 404].includes(err.status))
        return clear("hidden");
      setPhase("error");
    } finally {
      request.current = null;
    }
  }
  if (phase === "hidden") return null;
  if (card) return terminal(card);
  const label = done
    ? "Completed"
    : end
      ? "Expired"
      : busy
        ? "Checking status…"
        : "Status unknown";
  const copy = done
    ? stop
      ? "The watch stopped."
      : "The watch started."
    : end
      ? stop
        ? "This request expired without stopping the watch."
        : "This request expired without starting a watch."
      : busy
        ? "Checking the original request."
        : phase === "error"
          ? "Couldn’t check status. Try again in a moment."
          : stop
            ? "The watch may still be running. Check the original request."
            : "The watch may be active. Check the original request.";
  return (
    <article className="oa-connector-review oa-memory-review" aria-busy={busy}>
      <header>
        <span className={done ? "state success" : "state"}>{label}</span>
        <small>Assistant</small>
      </header>
      <h2>{stop ? "Stop watch" : "Start watch"}</h2>
      <p role="status">{copy}</p>
      <div className="expiry">Request {id.slice(6)}</div>
      <div className="only label">
        <svg aria-hidden="true" viewBox="0 0 20 20">
          <rect x="4" y="8" width="12" height="10" rx="2" />
          <path d="M6 8V6a4 4 0 018 0v2M10 12v2" />
        </svg>
        Only you can review
      </div>
      {!end && (
        <footer>
          <button type="button" disabled={busy} onClick={() => void check()}>
            Check status
          </button>
        </footer>
      )}
    </article>
  );
}
