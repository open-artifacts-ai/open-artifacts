import type { SystemAsk } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { inboxSearchKeys } from "../api/inbox-search";
import { qk } from "../api/queries";
import {
  fetchSystemAsk,
  obtainSystemAskPasskeyAssertion,
  type SystemAskAssertion,
  submitSystemAskAnswer,
} from "../api/systemAsks";
import { useFlag, useMePassiveQuery } from "../api/useFlag";
import { inboxKey } from "../foryou/api";
import { relativeTime } from "../library/time";
import "../connectors/connectorReview.css";
import "./memoryReview.css";

const results = {
  expired: [
    "Expired",
    "Time expired",
    "No action ran. A new request is required.",
  ],
  changed: [
    "Changed",
    "Review out of date",
    "The memory was edited. The original request cannot run.",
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
    "The selected memory was removed.",
  ],
  verify: [
    "Passkey prompt",
    "Waiting for your passkey",
    "Continue in the system prompt.",
  ],
  dismissed: [
    "Prompt dismissed",
    "Verification cancelled",
    "You can try again before this request expires.",
  ],
  retry: [
    "Verification unavailable",
    "Couldn’t start verification",
    "No approval was sent. Try again in a moment.",
  ],
  blocked: [
    "Passkey unavailable",
    "Passkey required",
    "Use a device with your registered passkey.",
  ],
  applying: [
    "Applying",
    "Applying once…",
    "Waiting for the server to confirm the result.",
  ],
  cancelling: ["Cancelling", "Cancelling…", "Waiting for confirmation."],
  checking: [
    "Checking status",
    "Checking status…",
    "Reading the original request.",
  ],
  unknown: [
    "Status unknown",
    "Result unavailable",
    "Check the original request. Do not send it again.",
  ],
} as const;
type State = keyof typeof results | "proposal" | "denied";
const timestamp = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});

export function MemoryReview({ systemAsk: card }: { systemAsk: SystemAsk }) {
  const user = useMePassiveQuery().data?.user?.id;
  const host = useFlag("agents.hosted_ai");
  const search = useFlag("ai.tool_search");
  const author = useFlag("ai.guarded_authoring");
  const system = useFlag("asks.system");
  const memory = useFlag("memory.enabled");
  const { ask, memoryReview: review } = card;
  if (
    !host ||
    !search ||
    !author ||
    !system ||
    !memory ||
    !review ||
    !user ||
    card.kind !== "assistant_memory_forget" ||
    ask.decider.kind !== "user" ||
    ask.decider.id !== user ||
    !ask.decider.me ||
    ask.options.length !== 2 ||
    !ask.options.some(
      (o) => o.id === "approve_once" && o.action === "delete",
    ) ||
    !ask.options.some((o) => o.id === "cancel" && !o.action)
  )
    return null;
  return <Decision key={card.id} card={card} review={review} />;
}

function Decision({
  card,
  review,
}: {
  card: SystemAsk;
  review: NonNullable<SystemAsk["memoryReview"]>;
}) {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<State>(review.state);
  const [receipt, setReceipt] = useState<SystemAsk>();
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(Date.now);
  const controller = useRef<AbortController | null>(null);
  const root = useRef<HTMLElement>(null);
  const focus = useRef(false);
  const { ask } = card;
  const pass = ask.confirm === "passkey";
  const expires = Date.parse(ask.expiresAt);
  const state: State = checking
    ? "checking"
    : phase === "denied"
      ? "denied"
      : !receipt && review.state !== "proposal"
        ? review.state
        : phase === "proposal" && (ask.closed || ask.answer)
          ? "unknown"
          : ["proposal", "dismissed", "retry", "blocked"].includes(phase) &&
              now >= expires
            ? "expired"
            : phase;
  const open = [
    "proposal",
    "dismissed",
    "retry",
    "blocked",
    "cancelling",
  ].includes(state);
  const busy =
    state === "cancelling" ||
    state === "verify" ||
    state === "applying" ||
    checking;
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!open || now >= expires) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(30000, expires - now),
    );
    return () => clearTimeout(timer);
  }, [now, open, expires]);
  useEffect(() => {
    if (busy || !focus.current) return;
    focus.current = false;
    if (document.activeElement === document.body)
      root.current?.focus({ preventScroll: true });
  }, [busy]);
  if (state === "denied") return null;
  const message = state !== "proposal" ? results[state] : null;
  const style =
    state === "completed"
      ? "success"
      : state === "failed" || state === "changed" || state === "retry"
        ? "error"
        : "";
  const stamp = timestamp.format(expires);
  const decided = receipt?.ask.answer?.at ?? ask.answer?.at;
  const trace =
    open || state === "verify"
      ? `Expires ${stamp} · ${Math.max(0, Math.ceil((expires - now) / 60000))} min left`
      : state === "expired"
        ? `Expired ${stamp}`
        : `${timestamp.format(Date.parse(decided ?? card.createdAt))} · Request ${card.id.slice(-4)}`;
  const accept = (next: SystemAsk) => {
    const r = next.memoryReview;
    if (
      next.id !== card.id ||
      next.kind !== card.kind ||
      next.ask.decider.id !== ask.decider.id ||
      !r ||
      r.noteId !== review.noteId ||
      r.version !== review.version ||
      r.title !== review.title ||
      r.scope !== review.scope
    ) {
      setPhase("denied");
      return;
    }
    setReceipt(next);
    if (
      r.state === "proposal" ||
      r.state === "applying" ||
      (r.state === "completed" && !next.ask.answer?.yes)
    ) {
      setPhase("unknown");
      return;
    }
    setPhase(r.state);
    void qc.invalidateQueries({ queryKey: qk.me, exact: true });
    // Keep the receipt on screen. Refresh the Inbox when it next opens.
    for (const queryKey of [
      inboxKey,
      inboxSearchKeys.lists(),
      inboxSearchKeys.allFacets(),
    ])
      void qc.invalidateQueries({ queryKey, refetchType: "none" });
  };
  async function act(choice: "check" | "approve_once" | "cancel") {
    if (controller.current || busy) return;
    if (choice !== "check" && (!open || Date.now() >= expires)) {
      setNow(Date.now());
      return;
    }
    const ac = new AbortController();
    controller.current = ac;
    focus.current = true;
    // A failed challenge can be requested again. After submission only a
    // status read is safe, even if the answer response never arrives.
    let challenging = false;
    try {
      if (choice === "check") {
        setChecking(true);
        const fresh = await fetchSystemAsk(card.id, ac.signal);
        if (!ac.signal.aborted) accept(fresh);
        return;
      }
      let assertion: SystemAskAssertion | undefined;
      if (choice === "approve_once" && pass) {
        challenging = true;
        setPhase("verify");
        const result = await obtainSystemAskPasskeyAssertion(
          card.id,
          choice,
          ac.signal,
        );
        if (ac.signal.aborted) return;
        if (!result.ok) {
          setPhase(
            result.status === 403 || result.status === 404
              ? "denied"
              : result.code === "preview_stale"
                ? "expired"
                : result.reason === "cancelled"
                  ? "dismissed"
                  : result.reason === "error"
                    ? "retry"
                    : "blocked",
          );
          return;
        }
        challenging = false;
        assertion = result.assertion;
      }
      if (ac.signal.aborted) return;
      if (Date.now() >= expires) {
        setPhase("expired");
        return;
      }
      setPhase(choice === "cancel" ? "cancelling" : "applying");
      const response = await submitSystemAskAnswer(card.id, {
        optionId: choice,
        assertion,
      });
      if (!ac.signal.aborted) accept(response.systemAsk);
    } catch (error) {
      if (!ac.signal.aborted)
        setPhase(
          error instanceof ApiClientError &&
            (error.status === 404 || error.status === 403)
            ? "denied"
            : challenging
              ? "retry"
              : "unknown",
        );
    } finally {
      controller.current = null;
      if (!ac.signal.aborted) {
        setNow(Date.now());
        setChecking(false);
      }
    }
  }
  return (
    <article
      ref={root}
      tabIndex={-1}
      aria-busy={busy}
      className="oa-connector-review oa-memory-review"
      data-ask=""
    >
      <header>
        <span className={open ? "ask-badge" : `state ${style}`}>
          {open ? "Ask" : message?.[0]}
        </span>
        <small>Assistant · {relativeTime(card.createdAt, now)}</small>
      </header>
      <h2>Forget this memory?</h2>
      <p className="label">Private Memory</p>
      <div className="summary">
        <div className="target">
          <span>{open ? "Target" : "Original target"}</span>
          <b>
            {review.title} · rev {review.version} · {review.noteId}
          </b>
        </div>
        <div>
          <span>Scope</span>
          {review.scope} · One record
        </div>
      </div>
      {open && <p>Assistant will stop using this saved memory.</p>}
      {message && (
        <div role="status" className={`result ${style}`}>
          <strong>{message[1]}</strong>
          <p>{message[2]}</p>
        </div>
      )}
      <div className="expiry">{trace}</div>
      <div className="only label">
        <svg aria-hidden="true" viewBox="0 0 20 20">
          <rect x="4" y="8" width="12" height="10" rx="2" />
          <path d="M6 8V6a4 4 0 018 0v2M10 12v2" />
        </svg>
        Only you can review{pass && open ? " · Passkey required" : ""}
      </div>
      {open && (
        <footer>
          <button
            type="button"
            disabled={busy}
            onClick={() => void act("cancel")}
          >
            Cancel
          </button>
          {state !== "blocked" && (
            <button
              type="button"
              disabled={busy}
              className="verify"
              onClick={() => void act("approve_once")}
            >
              Approve once
            </button>
          )}
        </footer>
      )}
      {(state === "unknown" || state === "checking") && (
        <footer>
          <button
            type="button"
            disabled={checking}
            onClick={() => void act("check")}
          >
            Check status
          </button>
        </footer>
      )}
    </article>
  );
}
