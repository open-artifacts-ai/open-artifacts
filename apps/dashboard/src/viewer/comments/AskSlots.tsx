import { ASK_SLOT_H_MAX, viewerPath } from "@oa/shared";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type AskSlot, useAskSlots, useLiveAsks } from "../../api/askSlots";
import {
  answerError,
  useAnswerAsk,
  useCommentErrorCtx,
} from "../../api/comments";
import { useFlag } from "../../api/useFlag";
import type { AskSlotRect, ReportedAskSlot } from "../bridge";
import { TXT } from "../ui";
import { AuthorFace } from "./AuthorFace";
import { myPickOf } from "./askState";
import "./liveAsks.css";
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
  rect,
  frame,
  here,
  phase2,
  inline = false,
  onSize,
}: {
  slot: AskSlot;
  rect: AskSlotRect;
  frame: HTMLElement;
  /** True when the ask lives on this page. */
  here: boolean;
  /** True when `asks.phase2` is enabled (answer-in-place on placed cards). */
  phase2: boolean;
  inline?: boolean;
  onSize: (key: string, h: number) => void;
}) {
  const api = useCommentsApi();
  const answer = useAnswerAsk(slot.home.artifactId);
  const errCtx = useCommentErrorCtx();
  const [err, setErr] = useState<unknown>(null);
  const [pendingOpt, setPendingOpt] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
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
  const place = slotPlace(
    rect,
    { w: frame.clientWidth, h: frame.clientHeight },
    ref.current?.offsetHeight ?? 0,
  );
  const px = Math.round(place.x);
  const py = Math.round(place.y);
  const pw = Math.round(place.w);
  const thread = askThread(slot);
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
    setPendingOpt(optionId);
    answer.mutate(
      {
        thread: slot.threadId,
        comment: slot.commentId,
        optionId,
      },
      {
        onError: (e) => {
          setPendingOpt(null);
          setErr(e);
        },
        onSuccess: () => {
          setPendingOpt(null);
        },
      },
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
        ref={ref}
        data-ask-slot={key}
        data-oa-keep-selection=""
        style={{
          left: px,
          top: py,
          width: pw,
          visibility: place.visible ? "visible" : "hidden",
          pointerEvents: place.visible ? "auto" : "none",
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
              onClick={() => api.onOpen(thread.id)}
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
  const canPickSignoff =
    !viewerReadOnly &&
    isSignoff &&
    !risky &&
    !slot.ask.closed &&
    !!slot.ask.canSignOff;
  const contextHref = `${viewerPath(home.artifactId)}?thread=${encodeURIComponent(slot.threadId)}`;

  return (
    <div
      ref={ref}
      data-ask-slot={key}
      data-live-ask-card={inline ? "" : undefined}
      data-oa-keep-selection=""
      style={
        inline
          ? undefined
          : {
              left: px,
              top: py,
              width: pw,
              visibility: place.visible ? "visible" : "hidden",
              pointerEvents: place.visible ? "auto" : "none",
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
        className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-sm"
      >
        <div className="flex flex-col gap-0.5">
          <span className={`block ${TXT} ${MUTED}`}>
            {inline && <AuthorFace a={slot.author} small />}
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
        ) : canPickSignoff ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-ask-slot-option="ready"
              disabled={answer.isPending || myPick?.optionId === "ready"}
              onClick={() => pickOption("ready")}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-[var(--oa-surface)] px-2.5 py-1.5 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pendingOpt === "ready"
                ? "Saving…"
                : myPick?.optionId === "ready"
                  ? "✓ Ready"
                  : "Ready"}
            </button>
          </div>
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
                const isSending = answer.isPending && pendingOpt === opt.id;
                const isPicked =
                  slot.ask.role === "weigh" && optionIdOf(myPick) === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-ask-slot-option={opt.id}
                    aria-pressed={isPicked ? "true" : undefined}
                    disabled={answer.isPending || isPicked}
                    onClick={() => pickOption(opt.id)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] disabled:cursor-not-allowed disabled:opacity-60 ${
                      isPicked
                        ? "border-[var(--oa-accent)] bg-[var(--oa-accent-soft,var(--oa-sunken))] text-foreground"
                        : "border-border bg-[var(--oa-surface)] text-foreground hover:bg-muted"
                    }`}
                  >
                    <span>
                      {isSending ? `${opt.label}…` : opt.label}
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

        {err != null && (
          <p
            role="alert"
            data-ask-slot-error=""
            className="m-0 text-[12.5px] text-destructive"
          >
            {answerError(err, errCtx)}
          </p>
        )}

        <p className={`m-0 ${TXT}`}>
          {here ? (
            <button
              type="button"
              data-ask-slot-open=""
              onClick={() => api.onOpen(thread.id)}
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
          )}
        </p>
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

const identityOf = (s: AskSlot) => `${s.home.artifactId}/${s.commentId}`;

function LiveAskSurface({
  requestGroups,
  marker,
  frame,
  artifactId,
  setSize,
}: {
  requestGroups: number;
  marker: ReportedAskSlot;
  frame: HTMLElement;
  artifactId: string;
  setSize: (key: string, h: number) => void;
}) {
  const list = marker.kind === "list";
  const visit = useId();
  const order = useRef<string[]>([]);
  const initial = useRef<Set<string> | null>(null);
  const pageCount = useRef(0);
  const seen = useRef<string[]>([]);
  const query = useLiveAsks(artifactId, marker, visit, requestGroups, seen);
  const rows = query.isSuccess ? query.data.pages.flatMap((p) => p.items) : [];
  useLayoutEffect(() => {
    // The sandbox sees only fixed geometry, including after a revocation.
    setSize(marker.key, list ? 320 : 24);
  }, [marker.key, list, setSize]);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<string | null>(null);

  useEffect(() => {
    if (!query.isSuccess) return;
    const items = query.data.pages.flatMap((p) => p.items);
    const ids = items.map(identityOf);
    initial.current ??= new Set(ids);
    // Expanding a page of older results is different from receiving a newly opened ask.
    if (pageCount.current && query.data.pages.length > pageCount.current) {
      for (const row of query.data.pages
        .slice(pageCount.current)
        .flatMap((p) => p.items))
        initial.current.add(identityOf(row));
    }
    pageCount.current = query.data.pages.length;
    order.current = [
      ...order.current.filter((k) => ids.includes(k)),
      ...ids.filter((k) => !order.current.includes(k)),
    ];
    seen.current = items.map((r) => r.commentId);
  }, [query.isSuccess, query.data]);
  useEffect(() => {
    if (!list && opened) close.current?.focus({ preventScroll: true });
  }, [opened, list]);
  const dismiss = () => {
    setOpened(null);
    trigger.current?.focus({ preventScroll: true });
  };
  const card = (slot: AskSlot) => (
    <AskSlotCard
      slot={slot}
      rect={marker.rect}
      frame={frame}
      here={slot.home.artifactId === artifactId}
      phase2
      inline
      onSize={setSize}
    />
  );
  const { x, y, width } = marker.rect;
  if (list) {
    const rank = (s: AskSlot) => {
      const i = order.current.indexOf(identityOf(s));
      return i < 0 ? Infinity : i;
    };
    const unique = new Map(rows.map((s) => [identityOf(s), s]));
    const sorted = [...unique.values()].sort((a, b) => rank(a) - rank(b));
    return (
      <section
        aria-label="Live asks"
        className="absolute pointer-events-auto overflow-auto bg-card text-foreground"
        style={{ left: x, top: y, width, height: 320 }}
      >
        {query.isSuccess && !rows.length && <p>Nothing is waiting on you.</p>}
        <ol className="m-0 list-none p-0">
          {sorted.map((s, i) => {
            const id = identityOf(s);
            const decision = decisionText(s, true);
            const mine = s.ask.to.some((a) => a.me) || !!s.ask.role;
            return (
              <li
                key={id}
                className="flex items-start gap-2 border-b border-border py-2"
              >
                <span className="grid size-[22px] shrink-0 place-items-center rounded-full border border-border bg-muted font-mono text-xs">
                  {i + 1}
                </span>
                <div className="min-w-0 grow">
                  {initial.current && !initial.current.has(id) && (
                    <small>New</small>
                  )}
                  {decision ? (
                    <>
                      <button
                        type="button"
                        className="text-left font-semibold text-[var(--oa-success-fg)]"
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
                    <span>
                      Waiting on{askedWho(s.ask.to, false)} · {s.home.title}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        {query.hasNextPage && (
          <button
            type="button"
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
    ? "An ask you can't open"
    : withdrawn
      ? "Ask withdrawn"
      : decided
        ? `✓ Decided: ${decided}`
        : slot.ask.closed
          ? "Ask closed"
          : `◷ Ask · waiting on${(slot.ask.decider ? ` ${slot.ask.decider.name}` : askedWho(slot.ask.to, false)) || " a decision"}`;
  const expanded = !!slot && !disabled && opened === identityOf(slot);
  const popWidth = Math.min(360, frame.clientWidth);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-expanded={disabled ? undefined : expanded}
        title={label}
        onClick={() => slot && setOpened(expanded ? null : identityOf(slot))}
        style={{ left: x, top: y, maxWidth: width, height: 24 }}
        className={`absolute pointer-events-auto truncate rounded-full border px-[9px] text-[13px] font-semibold ${disabled ? "bg-muted text-muted-foreground border-border" : decided ? "border-transparent bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]" : "border-transparent bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"} ${withdrawn ? "line-through" : ""}`}
      >
        {label}
      </button>
      {expanded && slot && (
        <section
          aria-label="Ask details"
          onKeyDown={(e) => {
            if (e.key === "Escape") dismiss();
          }}
          className="absolute z-10 pointer-events-auto overflow-auto bg-card shadow-lg max-sm:rounded-t-xl"
          style={
            frame.clientWidth <= 480
              ? { bottom: 0, left: 0, width: "100%", maxHeight: "75%" }
              : {
                  left: Math.max(0, Math.min(x, frame.clientWidth - popWidth)),
                  top: Math.max(0, Math.min(y + 24, frame.clientHeight / 2)),
                  width: popWidth,
                  maxHeight: "50%",
                }
          }
        >
          <button
            type="button"
            ref={close}
            className="float-right p-2"
            onClick={dismiss}
          >
            Close
          </button>
          {card(slot)}
        </section>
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
  reported,
  setSize,
  enabled = true,
}: {
  frame: HTMLElement | null;
  artifactId: string;
  reported: ReportedAskSlot[];
  setSize: (key: string, h: number) => void;
  enabled?: boolean;
}) {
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
      if (
        r.kind
          ? !phase2 || !enabled
          : (!enabled || settled) && !known.has(r.key)
      )
        sendRef.current(r.key, 0);
    }
  }, [keys, knownKeys, settled, phase2, enabled]);
  // A slot that is no longer known must be sendable again if it comes back.
  const stable = useRef(sendRef);
  stable.current = sendRef;
  const onSize = useRef((key: string, h: number) =>
    stable.current.current(key, h),
  ).current;
  if (!frame || !reported.length) return null;
  return (
    <div
      data-ask-slots=""
      style={{
        left: frame.offsetLeft,
        top: frame.offsetTop,
        width: frame.clientWidth,
        height: frame.clientHeight,
      }}
      className="pointer-events-none absolute z-20 overflow-hidden"
    >
      {reported.map((r) => {
        if (r.kind)
          return enabled && phase2 ? (
            <LiveAskSurface
              key={JSON.stringify([
                artifactId,
                r.key,
                r.kind,
                r.person,
                r.agent,
                r.page,
                r.pins,
              ])}
              requestGroups={
                reported.filter((r) => r.kind === "list").length +
                Number(reported.some((r) => r.kind === "reference"))
              }
              marker={r}
              frame={frame}
              artifactId={artifactId}
              setSize={onSize}
            />
          ) : null;
        const s = known.get(r.key);
        return s ? (
          <AskSlotCard
            key={r.key}
            slot={s}
            rect={r.rect}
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
