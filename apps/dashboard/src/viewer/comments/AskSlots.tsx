import { ASK_SLOT_H_MAX, viewerPath } from "@oa/shared";
import { Dialog, DialogContent, DialogTitle } from "@oa/ui/shadcn";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type AskSlot, useAskSlots, useLiveAsks } from "../../api/askSlots";
import { ApiClientError } from "../../api/client";
import {
  answerError,
  useAnswerAsk,
  useCommentErrorCtx,
  useWithdrawAsk,
} from "../../api/comments";
import { useFlag } from "../../api/useFlag";
import type { AskSlotRect, ReportedAskSlot } from "../bridge";
import { TXT } from "../ui";
import { AuthorFace } from "./AuthorFace";
import type { AskSlotStore } from "./askSlotStore";
import { isSendingAnswer, isSendingAsk, myPickOf } from "./askState";
import "./liveAsks.css";
import { useAskUndo } from "./AskUndo";
import { askedWho, isRiskyAsk } from "./asks";
import { optionIdOf, textOf } from "./ownWords";
import { useCommentsApi } from "./useComments";

const MUTED = "text-muted-foreground";
/** A slot narrower than this still gets a card this wide; the frame bounds the rest. */
const MIN_W = 240;
const MAX_W = 640;

/** A withdrawn or replaced ask has no card: its slot closes up (#2511). */
export const slotGone = (s: AskSlot) => !!s.ask.withdrawn || !!s.ask.replacedBy;

/** Where a card goes inside the frame's box, always within it. */
export function slotPlace(
  rect: AskSlotRect,
  frame: { w: number; h: number },
  cardH: number,
) {
  const w = Math.max(
    Math.min(frame.w, MIN_W),
    Math.min(rect.width || MIN_W, MAX_W, frame.w),
  );
  const x = Math.min(Math.max(0, rect.x), Math.max(0, frame.w - w));
  // Only a card with no part in the visible frame is hidden.
  const visible = rect.y + cardH > 0 && rect.y < frame.h && frame.w > 0;
  return { x, y: rect.y, w, visible };
}

type SlotWheel = (
  marker: ReportedAskSlot,
  x: number,
  y: number,
  mode: number,
) => boolean;
type Placement = {
  marker: ReportedAskSlot;
  store: AskSlotStore;
  frame: HTMLElement;
  onWheel?: SlotWheel;
};

const overlayStyle = { left: 0, top: 0, willChange: "transform" };
const canScroll = (offset: number, extent: number, delta: number) =>
  extent > 1 && (delta < 0 ? offset > 1 : delta > 0 && offset < extent - 1);

function canScrollX(el: Element, delta: number, style: CSSStyleDeclaration) {
  const extent = el.scrollWidth - el.clientWidth;
  const offset = el.scrollLeft + (style.direction === "rtl" ? extent : 0);
  return canScroll(offset, extent, delta);
}

const scrollable = /^(auto|scroll|overlay)$/;

function bindWheel(
  el: HTMLElement,
  { marker, onWheel }: Placement,
  chip: boolean,
) {
  function wheel(e: WheelEvent) {
    // Preserve native zoom gestures and a nested control's own wheel handler.
    if (
      !onWheel ||
      e.ctrlKey ||
      e.metaKey ||
      e.defaultPrevented ||
      !e.cancelable
    )
      return;
    const { deltaMode, deltaX, deltaY } = e;
    if (
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY) ||
      ![0, 1, 2].includes(deltaMode) ||
      !(deltaX || deltaY)
    )
      return;
    for (const child of e.composedPath()) {
      if (child === el) break;
      if (!(child instanceof Element)) continue;
      const style = getComputedStyle(child);
      if (
        (scrollable.test(style.overflowX || style.overflow) &&
          canScrollX(child, deltaX, style)) ||
        (scrollable.test(style.overflowY || style.overflow) &&
          canScroll(
            child.scrollTop,
            child.scrollHeight - child.clientHeight,
            deltaY,
          ))
      )
        return;
    }
    const localX =
      !chip && !!deltaX && canScrollX(el, deltaX, getComputedStyle(el));
    const localY =
      !chip &&
      canScroll(el.scrollTop, el.scrollHeight - el.clientHeight, deltaY);
    const x = localX ? 0 : deltaX;
    const y = localY ? 0 : deltaY;
    if ((!x && !y) || !onWheel(marker, x, y, deltaMode)) return;
    e.preventDefault();
    // A diagonal gesture can reach the boundary of only one axis.
    if (localX || localY) {
      const unit = deltaMode === 1 ? 16 : 1;
      el.scrollBy({
        left: localX
          ? deltaX * (deltaMode === 2 ? window.innerWidth : unit)
          : 0,
        top: localY
          ? deltaY * (deltaMode === 2 ? window.innerHeight : unit)
          : 0,
        behavior: "instant",
      });
    }
  }
  el.addEventListener("wheel", wheel, { passive: false });
  return () => el.removeEventListener("wheel", wheel);
}

/** Keep geometry outside React. A resize reuses the latest rect, including when
 * newly fetched card contents change height while partially above the frame. */
function usePlacement(
  placement: Placement | undefined,
  popup = false,
  onHidden?: () => void,
) {
  const marker = placement?.marker;
  const store = placement?.store;
  const frame = placement?.frame;
  const onWheel = placement?.onWheel;
  return useCallback(
    (el: HTMLElement | null) => {
      if (!el || !store || !frame || !marker) return;
      const unbind = bindWheel(
        el,
        { store, frame, marker, onWheel },
        marker.kind === "reference" && !popup,
      );
      let latest = marker.rect;
      let height = el.offsetHeight;
      const position = (rect: AskSlotRect) => {
        latest = rect;
        const w = frame.clientWidth;
        const h = frame.clientHeight;
        const refChip = marker.kind === "reference";
        const place = slotPlace(rect, { w, h }, refChip ? 24 : height);
        const visible =
          place.visible &&
          (!marker.kind || (rect.x < w && rect.x + rect.width > 0));
        const x = refChip ? rect.x : place.x;
        if (popup) {
          const bounds = frame.getBoundingClientRect();
          const phone = w <= 480;
          const width = phone ? w : Math.min(w, 360);
          el.style.left = `${bounds.left + (phone ? 0 : Math.max(0, Math.min(rect.x, w - width)))}px`;
          el.style.top = phone
            ? "auto"
            : `${bounds.top + Math.max(0, Math.min(rect.y + 24, h / 2))}px`;
          el.style.bottom = phone
            ? `${Math.max(0, window.innerHeight - bounds.bottom)}px`
            : "auto";
          el.style.width = `${width}px`;
          el.style.maxHeight = `${h * (phone ? 0.75 : 0.5)}px`;
        } else if (refChip) {
          el.style.maxWidth = `${rect.width}px`;
        } else {
          el.style.width = `${marker.kind ? place.w : Math.round(place.w)}px`;
          if (marker.kind === "list")
            el.style.maxHeight = `${rect.height || h}px`;
        }
        if (!popup) {
          el.style.transform = `translate3d(${marker.kind ? x : Math.round(x)}px, ${marker.kind ? rect.y : Math.round(rect.y)}px, 0)`;
        }
        // #4373: clip the overlay behind sticky/fixed bars inside the iframe.
        const ct = rect.clipTop ?? 0;
        const cb = rect.clipBottom ?? 0;
        const fullyOccluded =
          ct + cb >= (rect.height || height) - 1 && (ct > 0 || cb > 0);
        if (!popup && !refChip && (ct > 0 || cb > 0)) {
          el.style.clipPath = `inset(${ct}px 0px ${cb}px 0px)`;
        } else {
          el.style.clipPath = "";
        }
        const show = visible && !fullyOccluded;
        el.style.visibility = show ? "visible" : "hidden";
        el.style.pointerEvents = show ? "auto" : "none";
        if (marker.kind) el.toggleAttribute("inert", !show);
        if (!show) onHidden?.();
      };
      const unwatch = store.watch(marker, position);
      const observer =
        typeof ResizeObserver === "undefined"
          ? undefined
          : new ResizeObserver(() => {
              height = el.offsetHeight;
              position(latest);
            });
      observer?.observe(el);
      observer?.observe(frame);
      return () => {
        observer?.disconnect();
        unwatch();
        unbind();
      };
    },
    [store, frame, marker, onWheel, popup, onHidden],
  );
}

/** The thread a slot's ask lives on, and who asked it. */
function askThread(s: AskSlot): { id: string; author: string } {
  return { id: s.threadId, author: s.author?.name ?? "An agent" };
}

function decisionText(s: AskSlot, includeOpenAnswer = false): string | null {
  const a = s.ask;
  if (a.signoffState === "ready") return "Everyone is Ready";
  if ((!includeOpenAnswer && !a.closed) || !a.answer) return null;
  const words = textOf(a.answer);
  if (words) return words;
  const id = optionIdOf(a.answer);
  return a.options.find((o) => o.id === id)?.label ?? id ?? null;
}

/** #2456 Phase 2: action-asks and passkey-gated asks never allow one-click answering on a placed card. */
function requiresContextToAnswer(ask: AskSlot["ask"]): boolean {
  return isRiskyAsk(ask) || ask.confirm === "passkey";
}

function AskSlotCard({
  slot,
  placement,
  frame,
  here,
  phase2,
  inline = false,
  onOpenThread,
  onSize,
}: {
  slot: AskSlot;
  placement?: Placement;
  frame: HTMLElement;
  /** True when the ask lives on this page. */
  here: boolean;
  /** True when `asks.phase2` is enabled (answer-in-place on placed cards). */
  phase2: boolean;
  inline?: boolean;
  /** Called before opening a same-page thread (e.g. to close a reference popup and return its trigger for dialog focus return). */
  onOpenThread?: () => HTMLElement | null | undefined;
  onSize: (key: string, h: number) => void;
}) {
  const api = useCommentsApi();
  const answer = useAnswerAsk(slot.home.artifactId);
  const undo = useAskUndo(slot.ask, slot.threadId, slot.commentId, answer);
  const errCtx = useCommentErrorCtx();
  const [err, setErr] = useState<unknown>(null);
  const mutSeqRef = useRef(0);
  const ref = useRef<HTMLDivElement>(null);
  const place = usePlacement(placement);
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      return place(node);
    },
    [place],
  );
  const { key } = slot;
  // The height the page's slot needs: the card and its note, as drawn.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `onSize` is stable per mount
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || inline) return;
    const measure = () =>
      onSize(key, Math.min(ASK_SLOT_H_MAX, Math.ceil(el.offsetHeight)));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [key, inline]);
  const thread = askThread(slot);
  const openInThread = () => {
    const returnFocusTo = onOpenThread?.() ?? undefined;
    if (api.openThread) api.openThread(thread.id, { returnFocusTo });
    else api.onOpen(thread.id);
  };
  const decided = decisionText(slot, phase2);
  const home = slot.home;
  const who = slot.ask.to.some((a) => a.me) || slot.ask.role !== undefined;
  const from = `${thread.author} asks${askedWho(slot.ask.to, who)}`;

  // Clear stale error alert once the slot updates to answered or closed after refetch.
  useEffect(() => {
    if (decided !== null || slot.ask.closed) {
      setErr(null);
    }
  }, [decided, slot.ask.closed]);

  const pickOption = (optionId: string) => {
    setErr(null);
    const seq = ++mutSeqRef.current;
    undo.choose(
      optionId,
      () =>
        answer.mutate(
          {
            waitForServer: undo.enabled,
            keepalive: undo.enabled,
            thread: slot.threadId,
            comment: slot.commentId,
            optionId,
          },
          {
            onError: (e) => {
              if (seq !== mutSeqRef.current) return;
              setErr(e);
            },
          },
        ),
      () =>
        ref.current
          ?.querySelector<HTMLButtonElement>(
            `[data-ask-slot-option="${CSS.escape(optionId)}"]`,
          )
          ?.focus({ preventScroll: true }),
    );
  };

  if (!phase2) {
    // #3048 (flag off): an ask opens its thread in the comments; the card in
    // the page is a summary that says one is there. Answering happens in the thread.
    const body = (
      <>
        <span className={`block ${TXT} ${MUTED}`}>
          {from}
          {!here && (
            <>
              {" · from "}
              <a
                href={viewerPath(home.artifactId)}
                target="_blank"
                rel="noopener"
                className="underline underline-offset-2"
              >
                {home.title} ↗
              </a>
            </>
          )}
        </span>
        <span className={`block ${TXT} font-medium break-words`}>
          {slot.ask.question}
        </span>
        {decided !== null && (
          <span
            data-ask-slot-decided=""
            className={`block ${TXT} font-medium text-[var(--oa-success-fg)]`}
          >
            ✓ Decided: {decided}
          </span>
        )}
        {here && decided === null && (
          <span className={`block ${TXT} ${MUTED}`}>
            Open the thread to answer.
          </span>
        )}
      </>
    );
    return (
      <div
        ref={attach}
        data-ask-slot={key}
        data-oa-keep-selection=""
        style={{
          ...overlayStyle,
          maxHeight: ASK_SLOT_H_MAX,
        }}
        className="absolute flex flex-col gap-1.5 overflow-y-auto"
      >
        <section
          aria-label="Ask"
          className="rounded-xl border border-border bg-card p-3 shadow-sm"
        >
          {here ? (
            <button
              type="button"
              data-ask-slot-open=""
              onClick={openInThread}
              className="block w-full cursor-pointer border-0 bg-transparent p-0 text-left"
            >
              {body}
            </button>
          ) : (
            <>
              {body}
              <p className={`mb-0 ${TXT}`}>
                <a
                  href={`${viewerPath(home.artifactId)}?thread=${encodeURIComponent(slot.threadId)}`}
                  target="_blank"
                  rel="noopener"
                  data-ask-slot-context=""
                  className="underline underline-offset-2"
                >
                  See it in context
                </a>
              </p>
            </>
          )}
        </section>
        {slot.note && (
          <p data-ask-slot-note="" className={`m-0 px-1 ${TXT} ${MUTED}`}>
            Note from {slot.placer?.name ?? "someone"}, who put this here:{" "}
            {slot.note}
          </p>
        )}
      </div>
    );
  }

  // #2456 Phase 2 Slice A: answer-in-place on placed ask cards.
  const risky = requiresContextToAnswer(slot.ask);
  const isSignoff = slot.ask.shape === "signoff";
  const myPick = myPickOf(slot.ask);
  const myPickLabel = myPick
    ? (textOf(myPick) ??
      slot.ask.options.find((o) => o.id === optionIdOf(myPick))?.label ??
      optionIdOf(myPick))
    : null;
  const wasLabel = slot.ask.answer?.was
    ? (slot.ask.options.find((o) => o.id === slot.ask.answer?.was?.optionId)
        ?.label ?? slot.ask.answer.was.optionId)
    : null;
  const viewerReadOnly =
    api.guest || api.outsider || api.capped || (here && !api.canComment);
  const canPickStandard =
    !viewerReadOnly &&
    !isSignoff &&
    !risky &&
    !slot.ask.closed &&
    decided === null &&
    who;
  const contextHref = `${viewerPath(home.artifactId)}?thread=${encodeURIComponent(slot.threadId)}`;

  return (
    <div
      ref={attach}
      data-ask-slot={key}
      data-live-ask-card={inline ? "" : undefined}
      data-live-ask-phone={inline && frame.clientWidth <= 480 ? "" : undefined}
      data-oa-keep-selection=""
      style={
        inline
          ? undefined
          : {
              ...overlayStyle,
              maxHeight: ASK_SLOT_H_MAX,
            }
      }
      className={
        inline
          ? "flex min-w-0 flex-col gap-1.5"
          : "absolute flex flex-col gap-1.5 overflow-y-auto"
      }
    >
      <section
        aria-label="Ask"
        data-sending={
          isSendingAsk(slot.ask) || answer.isPending ? "" : undefined
        }
        className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-sm"
      >
        <div className="flex flex-col gap-0.5">
          <span className={`block ${TXT} ${MUTED}`}>
            {inline && <AuthorFace a={slot.author} small />}
            {from}
            {!here && (
              <span data-ask-home="">
                {" · from "}
                <a
                  href={viewerPath(home.artifactId)}
                  target="_blank"
                  rel="noopener"
                  className="underline underline-offset-2"
                >
                  {home.title} ↗
                </a>
              </span>
            )}
          </span>
          <span className={`block ${TXT} font-medium break-words`}>
            {slot.ask.question}
          </span>
        </div>

        {decided !== null ? (
          <div className="flex flex-col gap-0.5">
            <span
              data-ask-slot-decided=""
              className={`block ${TXT} font-medium text-[var(--oa-success-fg)]`}
            >
              ✓ Decided: {decided}
            </span>
            {wasLabel && (
              <span
                data-ask-slot-was=""
                className={`block text-[12px] ${MUTED}`}
              >
                Was: {wasLabel}
              </span>
            )}
          </div>
        ) : slot.ask.closed ? (
          <p data-ask-slot-readonly="" className={`m-0 ${TXT} ${MUTED}`}>
            Closed.
          </p>
        ) : risky ? (
          <p data-ask-slot-risky="" className={`m-0 ${TXT} ${MUTED}`}>
            {slot.ask.confirm === "passkey"
              ? "Verification required — review and answer in context."
              : "Action ask — review and answer in context."}
          </p>
        ) : isSignoff ? (
          <p data-ask-slot-readonly="" className={`m-0 ${TXT} ${MUTED}`}>
            Sign-off (retired). Open the thread to read the recorded votes.
          </p>
        ) : canPickStandard ? (
          <div className="flex flex-col gap-1.5">
            {slot.ask.role === "weigh" && myPickLabel && (
              <span
                data-ask-slot-weighed=""
                className={`block text-[12px] font-medium ${MUTED}`}
              >
                ✓ Your view: {myPickLabel}
              </span>
            )}
            {/* biome-ignore lint/a11y/useSemanticElements: option button group without fieldset border */}
            <div
              role="group"
              aria-label="Answer options"
              className="flex flex-wrap gap-1.5"
            >
              {slot.ask.options.map((opt) => {
                const isPicked = undo.selected
                  ? undo.selected === opt.id
                  : slot.ask.role === "weigh" && optionIdOf(myPick) === opt.id;
                const isSendingPick = isPicked && isSendingAnswer(myPick);
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-ask-slot-option={opt.id}
                    aria-pressed={isPicked ? "true" : undefined}
                    disabled={isPicked || undo.busy}
                    onClick={() => pickOption(opt.id)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] disabled:cursor-not-allowed disabled:opacity-60 ${
                      isPicked
                        ? `border-[var(--oa-accent)] bg-[var(--oa-accent-soft,var(--oa-sunken))] text-foreground${isSendingPick ? " disabled:opacity-100" : ""}`
                        : "border-border bg-[var(--oa-surface)] text-foreground hover:bg-muted"
                    }`}
                  >
                    <span>
                      {opt.label}
                      {inline && opt.detail && (
                        <small className="block font-normal text-muted-foreground">
                          {opt.detail}
                        </small>
                      )}
                    </span>
                    {slot.ask.recommended?.optionId === opt.id && (
                      <span className="rounded bg-muted px-1 py-px text-[11px] font-normal text-muted-foreground">
                        Recommended
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <p data-ask-slot-readonly="" className={`m-0 ${TXT} ${MUTED}`}>
            {viewerReadOnly
              ? "Read-only — you cannot answer this ask."
              : "Read-only — only addressees can answer."}
          </p>
        )}

        {!viewerReadOnly && undo.footer}
        {err != null && (
          <p
            role="alert"
            data-ask-slot-error=""
            className="m-0 text-[12.5px] text-destructive"
          >
            {answerError(err, errCtx)}
          </p>
        )}

        <SlotFooter
          here={here}
          home={home}
          slot={slot}
          contextHref={contextHref}
          openInThread={openInThread}
        />
      </section>
      {slot.note && (
        <p data-ask-slot-note="" className={`m-0 px-1 ${TXT} ${MUTED}`}>
          Note from {slot.placer?.name ?? "someone"}, who put this here:{" "}
          {slot.note}
        </p>
      )}
    </div>
  );
}

function SlotFooter({
  here,
  home,
  slot,
  contextHref,
  openInThread,
}: {
  here: boolean;
  home: AskSlot["home"];
  slot: AskSlot;
  contextHref: string;
  openInThread: () => void;
}) {
  const canWithdraw =
    here &&
    slot.author.me &&
    !slot.ask.closed &&
    !slot.ask.withdrawn &&
    !slot.ask.replacedBy &&
    !slot.ask.answer &&
    !slot.ask.memoryProposal;
  const contextLink = here ? (
    <button
      type="button"
      data-ask-slot-open=""
      onClick={openInThread}
      className="cursor-pointer border-0 bg-transparent p-0 text-left text-[12.5px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
    >
      View context in thread
    </button>
  ) : (
    <a
      href={contextHref}
      target="_blank"
      rel="noopener"
      data-ask-slot-context=""
      className="text-[12.5px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
    >
      View context on {home.title} ↗
    </a>
  );
  return (
    <div
      className={`m-0 flex flex-wrap items-center justify-between gap-2 ${TXT}`}
    >
      {contextLink}
      {canWithdraw && (
        <WithdrawSlotControl
          artifactId={home.artifactId}
          threadId={slot.threadId}
          commentId={slot.commentId}
        />
      )}
    </div>
  );
}

function WithdrawSlotControl({
  artifactId,
  threadId,
  commentId,
}: {
  artifactId: string;
  threadId: string;
  commentId: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const withdraw = useWithdrawAsk(artifactId);
  const errCtx = useCommentErrorCtx();
  if (withdraw.isPending)
    return (
      <span className="text-[12px] text-muted-foreground">Withdrawing…</span>
    );
  if (withdraw.isError)
    return (
      <span role="alert" className="text-[12px] text-destructive">
        {answerError(withdraw.error, errCtx)}
      </span>
    );
  if (!confirming)
    return (
      <button
        type="button"
        data-withdraw-ask=""
        onClick={() => setConfirming(true)}
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[12px] text-muted-foreground underline underline-offset-2 hover:text-destructive"
      >
        Withdraw
      </button>
    );
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px]">
      <span className="text-muted-foreground">Withdraw ask?</span>
      <button
        type="button"
        data-withdraw-confirm=""
        onClick={() =>
          withdraw.mutate({ thread: threadId, comment: commentId })
        }
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[12px] font-medium text-destructive underline underline-offset-2"
      >
        Withdraw
      </button>
      <button
        type="button"
        data-withdraw-cancel=""
        onClick={() => setConfirming(false)}
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[12px] text-muted-foreground underline underline-offset-2"
      >
        Cancel
      </button>
    </span>
  );
}

const identityOf = (s: AskSlot) => `${s.home.artifactId}/${s.commentId}`;

function LiveAskSurface({
  requestGroups,
  placement,
  artifactId,
  setSize,
}: {
  requestGroups: number;
  placement: Placement;
  artifactId: string;
  setSize: (key: string, h: number) => void;
}) {
  const { marker, frame } = placement;
  const api = useCommentsApi();
  const list = marker.kind === "list";
  const visit = useId();
  const order = useRef<string[]>([]);
  const seen = useRef<string[]>([]);
  const query = useLiveAsks(artifactId, marker, visit, requestGroups, seen);
  const limited =
    query.error instanceof ApiClientError && query.error.status === 429;
  const denied =
    query.error instanceof ApiClientError &&
    [401, 403, 404].includes(query.error.status);
  const rows =
    query.isSuccess || limited
      ? (query.data?.pages.flatMap((p) => p.items) ?? [])
      : [];
  const status = query.isPending
    ? "Loading asks…"
    : query.isError && !denied
      ? "Couldn’t refresh asks."
      : null;
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const skipReturnFocus = useRef(false);
  const [opened, setOpened] = useState<string | null>(null);

  const closeHidden = useCallback(() => setOpened(null), []);
  const surface = usePlacement(
    placement,
    false,
    opened ? closeHidden : undefined,
  );
  const attachTrigger = useCallback(
    (node: HTMLButtonElement | null) => {
      trigger.current = node;
      return surface(node);
    },
    [surface],
  );
  const popup = usePlacement(placement, true);

  useEffect(() => {
    if (!query.isSuccess) return;
    const items = query.data.pages.flatMap((p) => p.items);
    const ids = items.map(identityOf);
    order.current = [
      ...order.current.filter((k) => ids.includes(k)),
      ...ids.filter((k) => !order.current.includes(k)),
    ];
    seen.current = items.map((r) => r.commentId);
  }, [query.isSuccess, query.data]);
  const dismiss = () => {
    setOpened(null);
    trigger.current?.focus({ preventScroll: true });
  };
  const card = (slot: AskSlot) => (
    <AskSlotCard
      slot={slot}
      frame={frame}
      here={slot.home.artifactId === artifactId}
      phase2
      inline
      onOpenThread={
        list
          ? undefined
          : () => {
              skipReturnFocus.current = true;
              setOpened(null);
              return trigger.current;
            }
      }
      onSize={setSize}
    />
  );
  useEffect(() => {
    if (denied || (opened && !rows.some((row) => identityOf(row) === opened)))
      setOpened(null);
  }, [denied, opened, rows]);
  if (list) {
    const rank = (s: AskSlot) => {
      const i = order.current.indexOf(identityOf(s));
      return i < 0 ? Infinity : i;
    };
    const arrivals = new Set(
      query.data?.pages.flatMap((page) =>
        page.items.slice(page.olderCount).map(identityOf),
      ),
    );
    const unique = new Map(rows.map((s) => [identityOf(s), s]));
    const sorted = [...unique.values()].sort((a, b) => rank(a) - rank(b));
    return (
      <section
        ref={surface}
        aria-label="Live asks"
        className="absolute pointer-events-auto overflow-auto rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground"
        style={overlayStyle}
      >
        {status && (
          <p role="status" className="m-0 py-1 text-muted-foreground">
            {status}
          </p>
        )}
        {!status && !rows.length && (
          <p className="m-0 py-1 text-muted-foreground">
            {denied
              ? "This list is unavailable."
              : "Nothing is waiting on you."}
          </p>
        )}
        <ol className="m-0 list-none p-0">
          {sorted.map((s, i) => {
            const id = identityOf(s);
            const decision = decisionText(s, true);
            const mine = s.ask.to.some((a) => a.me) || !!s.ask.role;
            return (
              <li
                key={id}
                className="flex items-start gap-2 border-b border-border py-2 last:border-b-0"
              >
                <span className="grid size-[22px] shrink-0 place-items-center rounded-full border border-border bg-muted font-mono text-xs">
                  {i + 1}
                </span>
                <div className="min-w-0 grow">
                  {arrivals.has(id) && (
                    <small className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                      New
                    </small>
                  )}
                  {decision ? (
                    <>
                      <button
                        type="button"
                        className="cursor-pointer rounded text-left font-semibold focus-visible:outline-2 text-[var(--oa-success-fg)]"
                        aria-expanded={opened === id}
                        onClick={() => setOpened(opened === id ? null : id)}
                      >
                        ✓ Decided: {decision}
                      </button>
                      {opened === id && card(s)}
                    </>
                  ) : mine ? (
                    card(s)
                  ) : (
                    <div className="break-words text-sm text-muted-foreground">
                      Waiting on{askedWho(s.ask.to, false)} ·{" "}
                      <button
                        type="button"
                        aria-expanded={opened === id}
                        onClick={() => setOpened(opened === id ? null : id)}
                        className="cursor-pointer rounded text-left font-medium text-foreground hover:underline focus-visible:outline-2"
                      >
                        {s.ask.question}
                      </button>
                      {" · "}
                      <a
                        className="underline underline-offset-2"
                        href={`${viewerPath(s.home.artifactId)}?thread=${encodeURIComponent(s.threadId)}`}
                        onClick={
                          s.home.artifactId === artifactId
                            ? (e) => {
                                if (
                                  e.defaultPrevented ||
                                  e.button !== 0 ||
                                  e.metaKey ||
                                  e.ctrlKey ||
                                  e.shiftKey ||
                                  e.altKey
                                )
                                  return;
                                e.preventDefault();
                                (api.openThread ?? api.onOpen)(s.threadId);
                              }
                            : undefined
                        }
                      >
                        {s.home.title}
                      </a>
                      {opened === id && card(s)}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        {query.hasNextPage && (
          <button
            type="button"
            className="mt-2 cursor-pointer rounded-lg border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted focus-visible:outline-2 disabled:cursor-default"
            disabled={query.isFetching}
            onClick={() => void query.fetchNextPage()}
          >
            Show more
          </button>
        )}
      </section>
    );
  }
  const slot = rows.find((s) => s.key === marker.key);
  const decided = slot && decisionText(slot, true);
  const withdrawn = !!slot?.ask.withdrawn;
  const disabled = !slot || withdrawn;
  const label = !slot
    ? query.isPending
      ? "Loading ask…"
      : status
        ? "Couldn’t load ask"
        : "An ask you can't open"
    : withdrawn
      ? "Ask withdrawn"
      : decided
        ? `✓ Decided: ${decided}`
        : slot.ask.closed
          ? "Ask closed"
          : `◷ Ask · waiting on${(slot.ask.decider ? ` ${slot.ask.decider.name}` : askedWho(slot.ask.to, false)) || " a decision"}`;
  const expanded = !!slot && !disabled && opened === identityOf(slot);
  const phone = frame.clientWidth <= 480;
  return (
    <>
      <button
        ref={attachTrigger}
        type="button"
        disabled={disabled}
        aria-expanded={disabled ? undefined : expanded}
        title={label}
        onClick={() => slot && setOpened(expanded ? null : identityOf(slot))}
        style={{ ...overlayStyle, height: 24 }}
        className={`absolute pointer-events-auto cursor-pointer focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default truncate rounded-full border px-[9px] text-[13px] font-semibold ${disabled || (slot?.ask.closed && !decided) ? "bg-muted text-muted-foreground border-border" : decided ? "border-transparent bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]" : "border-transparent bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"} ${withdrawn ? "line-through" : ""}`}
      >
        {label}
      </button>
      {expanded && slot && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) dismiss();
          }}
        >
          <DialogContent
            ref={popup}
            aria-describedby={undefined}
            showCloseButton={false}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              close.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (skipReturnFocus.current) {
                skipReturnFocus.current = false;
                return;
              }
              trigger.current?.focus({ preventScroll: true });
            }}
            className={`block max-w-none translate-x-0 translate-y-0 overflow-auto border border-border bg-card p-2 text-foreground shadow-lg sm:max-w-none ${phone ? "rounded-t-2xl rounded-b-none" : "rounded-xl"}`}
          >
            <DialogTitle className="sr-only">Ask details</DialogTitle>
            {phone && (
              <div
                aria-hidden="true"
                className="mx-auto mb-1 h-1 w-10 rounded-full bg-border"
              />
            )}
            <div className="mb-1 flex justify-end">
              <button
                type="button"
                ref={close}
                className="cursor-pointer rounded-md px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-2"
                onClick={dismiss}
              >
                Close
              </button>
            </div>
            {card(slot)}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/**
 * #2426 B / #2456 Phase 2: the cards for the page's `[data-oa-ask]` slots,
 * drawn here over the frame, never inside the sandbox. A card exists only for a
 * key the frame reported and the server has an ask for; every other reported
 * key is told h 0 and closes up. Under `asks.phase2`, authorized addressees can
 * answer directly in place (respecting action-ask and passkey safeguards),
 * updating the single canonical ask on its home thread while keeping a context
 * link to the home page.
 */
export function AskSlots({
  frame,
  artifactId,
  store,
  onWheel,
  setSize,
  enabled = true,
}: {
  frame: HTMLElement | null;
  artifactId: string;
  store: AskSlotStore;
  onWheel?: SlotWheel;
  setSize: (key: string, h: number) => void;
  enabled?: boolean;
}) {
  const reported = useSyncExternalStore(store.subscribe, store.snapshot);
  const phase2 = useFlag("asks.phase2");
  const q = useAskSlots(artifactId, enabled && reported.some((r) => !r.kind));
  const settled = q.isSuccess || q.isError;
  const known = new Map(
    (enabled && q.isSuccess ? q.data : [])
      .filter((s) => !slotGone(s))
      .map((s) => [s.key, s]),
  );
  // Sent heights by key, so a repeat is not sent again; a new frame starts over.
  const sent = useRef(new Map<string, number>());
  const send = (key: string, h: number) => {
    if (sent.current.get(key) === h) return;
    sent.current.set(key, h);
    setSize(key, h);
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  const keys = reported.map((r) => `${r.key}:${r.kind ?? "card"}`).join(",");
  const knownKeys = [...known.keys()].join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key lists are the trigger
  useEffect(() => {
    if (reported.length === 0) sent.current.clear();
    for (const r of reported) {
      if (!r.kind && (!enabled || settled) && !known.has(r.key))
        sendRef.current(r.key, 0);
    }
  }, [keys, knownKeys, settled, phase2, enabled]);
  // A slot that is no longer known must be sendable again if it comes back.
  const stable = useRef(sendRef);
  stable.current = sendRef;
  const onSize = useRef((key: string, h: number) =>
    stable.current.current(key, h),
  ).current;
  // Slot reports no longer re-render the overlay. Keep its clipping box and
  // responsive dialog layout in sync when the frame itself resizes.
  const [frameSize, setFrameSize] = useState<{ w: number; h: number }>();
  useLayoutEffect(() => {
    if (!frame || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const w = frame.clientWidth;
      const h = frame.clientHeight;
      setFrameSize((prev) => (prev?.w === w && prev.h === h ? prev : { w, h }));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frame]);
  if (!frame || !reported.length) return null;
  return (
    <div
      data-ask-slots=""
      style={{
        left: frame.offsetLeft,
        top: frame.offsetTop,
        width: frameSize?.w ?? frame.clientWidth,
        height: frameSize?.h ?? frame.clientHeight,
      }}
      // Above the iframe, below the narrow SidePanel (z-10) and pin composer (z-20).
      className="pointer-events-none absolute z-9 overflow-hidden"
    >
      {reported.map((r) => {
        if (r.kind)
          return enabled && phase2 ? (
            <LiveAskSurface
              key={JSON.stringify([
                artifactId,
                r.key,
                r.kind,
                r.instance,
                r.person,
                r.agent,
                r.page,
                r.pins,
              ])}
              requestGroups={
                reported.filter((r) => r.kind === "list").length +
                Number(reported.some((r) => r.kind === "reference"))
              }
              placement={{ marker: r, frame, store, onWheel }}
              artifactId={artifactId}
              setSize={onSize}
            />
          ) : null;
        const s = known.get(r.key);
        return s ? (
          <AskSlotCard
            key={r.key}
            slot={s}
            placement={{ marker: r, frame, store, onWheel }}
            frame={frame}
            here={s.home.artifactId === artifactId}
            phase2={phase2}
            onSize={onSize}
          />
        ) : null;
      })}
    </div>
  );
}
