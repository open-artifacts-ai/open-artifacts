import { ASK_RETRACT_MS, type CommentAsk, isImmediateAsk } from "@oa/shared";
import { useRouter } from "@tanstack/react-router";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { PendingAnswer, type useAnswerAsk } from "../../api/comments";
import { useFlag } from "../../api/useFlag";
import { isSendingAsk, myPickOf } from "./askState";
import "./askUndo.css";

const GRACE_MS = 5000;

// One local timer per tab, including cards placed on another page. Take it
// before invoking the mutation so exit, navigation and timeout cannot race.
let flushPending: (() => void) | undefined;

export function useAskUndo(
  ask: CommentAsk | undefined,
  thread: string,
  comment: string,
  answer: ReturnType<typeof useAnswerAsk>,
  editing = false,
) {
  const enabled = useFlag("asks.undo_send");
  const stage = useContext(PendingAnswer);
  const router = useRouter({ warn: false });
  const [draft, setDraft] = useState<{ id: string; seconds: number }>();
  const finish = useRef<((send: boolean) => void) | undefined>(undefined);
  const undo = useRef<HTMLButtonElement>(null);
  const weighing = ask?.role === "weigh";
  const immediate = !!ask && isImmediateAsk(ask);
  const risky = ask?.confirm || ask?.options.some((o) => o.action);
  const pick = weighing && ask ? myPickOf(ask) : ask?.answer;
  const eligible =
    enabled &&
    ask &&
    !immediate &&
    !risky &&
    !ask.withdrawn &&
    !ask.replacedBy &&
    !ask.closed &&
    !isSendingAsk(ask) &&
    pick?.typed &&
    pick.by.me &&
    (!weighing || !ask.answer);
  const expires = eligible ? Date.parse(pick.at) + ASK_RETRACT_MS : 0;
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!expires || expires <= Date.now()) return;
    const update = () => refresh((n) => n + 1);
    const timer = window.setTimeout(update, expires - Date.now());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pageshow", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    };
  }, [expires]);

  // A reused component can change cards without unmounting.
  // biome-ignore lint/correctness/useExhaustiveDependencies: flush the original card before switching identity
  useLayoutEffect(() => () => finish.current?.(true), [thread, comment]);
  const pending = !!draft;
  useLayoutEffect(() => {
    if (!pending) return;
    undo.current?.focus({ preventScroll: true });
    const flush = () => finish.current?.(true);
    const elsewhere = (e: Event) => {
      const other =
        e.target instanceof Element &&
        e.target.closest("[data-ask], [data-ask-slot]");
      if (other && !other.contains(undo.current)) flush();
    };
    const stop = router?.subscribe("onBeforeNavigate", flush);
    window.addEventListener("pagehide", flush);
    window.addEventListener("popstate", flush);
    document.addEventListener("click", elsewhere, true);
    return () => {
      stop?.();
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("popstate", flush);
      document.removeEventListener("click", elsewhere, true);
    };
  }, [pending, router]);

  const choose = (id: string, commit: () => void, restore: () => void) => {
    flushPending?.();
    if (!enabled || immediate) return commit();
    answer.reset();
    const cancel = stage?.(comment);
    const deadline = Date.now() + GRACE_MS;
    let timer: number;
    const complete = (send: boolean) => {
      if (finish.current !== complete) return;
      clearTimeout(timer);
      finish.current = undefined;
      flushPending = undefined;
      setDraft(undefined);
      if (send || Date.now() >= deadline) commit();
      else {
        cancel?.("undo");
        restore();
      }
    };
    finish.current = complete;
    flushPending = () => complete(true);
    const tick = () => {
      const left = deadline - Date.now();
      if (left <= 0) return complete(true);
      const seconds = Math.ceil(left / 1000);
      setDraft({ id, seconds });
      timer = window.setTimeout(tick, left - (seconds - 1) * 1000);
    };
    tick();
  };
  const mutation = answer.variables;
  const retracting = !!mutation?.retractAt && answer.isPending;
  const sending = enabled && answer.isPending && mutation?.waitForServer;
  const selected = draft?.id ?? (sending ? mutation?.optionId : undefined);
  const busy = pending || !!sending || retracting;
  const noun = weighing ? "vote" : "answer";
  const expired =
    answer.error?.code === "retract_window_expired" &&
    mutation?.retractAt === pick?.at;
  const canUnsend = expires > Date.now() && !expired && !editing;
  const unsend = () => {
    if (!pick || !canUnsend || busy) return;
    if (Date.now() >= expires) return refresh((n) => n + 1);
    answer.mutate({ thread, comment, retractAt: pick.at });
  };
  const footer = !enabled ? null : draft ? (
    <div className="ask-undo">
      <div className="snack">
        <div className="count" role="status">
          <span
            className="dial"
            style={
              { "--progress": `${20 * draft.seconds}%` } as React.CSSProperties
            }
            aria-hidden="true"
          />
          <span>
            Sending in <span aria-live="off">{draft.seconds}s</span>
          </span>
        </div>
        <button type="button" onClick={() => finish.current?.(true)}>
          Send now
        </button>
        <button
          type="button"
          className="recall"
          ref={undo}
          onClick={() => finish.current?.(false)}
        >
          Undo send
        </button>
      </div>
      {ask?.options.find((o) => o.id === draft.id)?.action && (
        <div role="status" className="feedback warn">
          Approval hasn’t been sent.
        </div>
      )}
    </div>
  ) : sending || retracting ? (
    <div role="status" className="ask-undo">
      {retracting
        ? `Unsending your ${noun}...`
        : risky || immediate
          ? "Waiting for confirmation..."
          : "Sending..."}
    </div>
  ) : (
    <div className="ask-undo">
      {canUnsend && (
        <div className="snack sent">
          <span role="status">
            {weighing
              ? "Vote sent"
              : ask?.answerDelivery?.state === "delivered"
                ? "Answer sent"
                : "Answer saved"}
          </span>
          <button type="button" className="recall" onClick={unsend}>
            Unsend
          </button>
        </div>
      )}
      {expired && (
        <div role="status" className="feedback warn">
          It’s too late to unsend. You can still change your {noun}.
        </div>
      )}
      {canUnsend && answer.isError && mutation?.retractAt === pick?.at && (
        <div role="alert" className="feedback fail">
          Couldn’t unsend. Your {noun} still stands. Try again.
        </div>
      )}
      {!pick && answer.isSuccess && mutation?.retractAt && (
        <div role="status" className="feedback">
          {weighing
            ? `Your vote was removed. ${ask?.decider?.name ?? "The decider"} still decides.`
            : "Answer unsent. This ask is back in Needs you."}
        </div>
      )}
    </div>
  );
  return { enabled, immediate, choose, selected, busy, footer, canUnsend };
}
