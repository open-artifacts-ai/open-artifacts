import { askPictureSummary, type CommentThread } from "@oa/shared";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { CTXT, TXT } from "../ui";
import { versionDate } from "../versionDate";
import { AuthorFace } from "./AuthorFace";
import { needsMe } from "./askState";
import { type Decision, weighIns } from "./decisionsModel";
import { FaceStack } from "./FaceStack";
import { scrollWithin } from "./keepScroll";
import { optionIdOf, textOf } from "./ownWords";
import type { CommentsApi } from "./useComments";

const MUTED = "text-muted-foreground";

/** The nearest ancestor that scrolls (the column, the panel's viewport or the sheet). */
function scroller(el: HTMLElement | null): HTMLElement | null {
  for (let n = el?.parentElement; n; n = n.parentElement) {
    const o = getComputedStyle(n).overflowY;
    if (o === "auto" || o === "scroll") return n;
  }
  return null;
}

/**
 * #2381 S2: the pane's two tabs. Under 960px in the side panel they are the
 * panel's own tab row instead (SidePanel), so this is the wide header.
 */
export function CommentsTabs({
  api,
  className = "",
}: {
  api: CommentsApi;
  className?: string;
}) {
  const tabs: { id: CommentsApi["view"]; label: string; n?: number }[] = [];
  if (api.enabled) {
    tabs.push({ id: "comments", label: "Comments", n: api.listedOpen });
    if (!api.outsider)
      tabs.push({
        id: "decisions",
        label: "Decisions",
        n: api.decisions.length,
      });
  }
  if (api.chatEnabled) tabs.push({ id: "chat", label: "Chat" });
  const go = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (tabs.length < 2) return;
    e.preventDefault();
    const index = tabs.findIndex((t) => t.id === api.view);
    const next =
      tabs[
        (index + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
      ]?.id;
    if (!next) return;
    api.setView(next);
    api.setOpenDecision(null);
    // Focus follows the selection (roving tabindex). `currentTarget` is gone by the
    // microtask, so the tab list is taken now; it may also be unmounted by then.
    const list = e.currentTarget.parentElement;
    queueMicrotask(() => {
      if (list?.isConnected)
        list
          .querySelector<HTMLElement>(`[data-tab="${next}"]`)
          ?.focus({ preventScroll: true });
    });
  };
  return (
    <div
      role="tablist"
      aria-label={
        api.chatEnabled ? "Page discussion" : "Comments and decisions"
      }
      data-comments-tabs=""
      className={`flex items-end gap-4 ${className}`}
    >
      {tabs.map((t) => {
        const on = api.view === t.id;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`oa-tab-${t.id}`}
            aria-controls={`oa-panel-${t.id}`}
            data-tab={t.id}
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            onKeyDown={go}
            onClick={() => {
              api.setView(t.id);
              api.setOpenDecision(null);
            }}
            className={`-mb-px cursor-pointer border-0 border-b-2 bg-transparent px-0 pb-1.5 font-semibold ${CTXT} focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] ${
              on
                ? "border-b-[var(--oa-accent)] text-foreground"
                : `border-b-transparent ${MUTED}`
            }`}
          >
            {t.label}
            {t.n !== undefined && (
              <span
                aria-hidden="true"
                className={`ml-1.5 font-normal ${MUTED}`}
                data-tabs-count=""
              >
                {api.loading ? "·" : t.n}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

const Pill = ({
  children,
  tone = "neutral",
  mono = false,
  ...rest
}: {
  children: ReactNode;
  tone?: "neutral" | "ok";
  /** The small mono chip of the design ("Own words"). */
  mono?: boolean;
} & Record<string, unknown>) => (
  <span
    {...rest}
    className={`inline-flex w-fit items-center gap-1 rounded px-1.5 ${TXT} ${mono ? "font-[family-name:var(--oa-font-mono)] font-normal" : "font-semibold"} ${
      tone === "ok"
        ? "bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]"
        : "bg-muted text-muted-foreground"
    }`}
  >
    {children}
  </span>
);

function Row({
  d,
  all,
  onOpen,
}: {
  d: Decision;
  all: readonly Decision[];
  onOpen: () => void;
}) {
  if (d.kind === "waiting") {
    const handoff = d.ask.handoffs?.at(-1);
    return (
      <li data-decision={d.id} className="decision-row">
        <button type="button" className="w-full text-left" onClick={onOpen}>
          <span className="block text-[13px] text-muted-foreground">
            {d.ask.question}
          </span>
          <strong>Waiting on you</strong>
          {d.ask.role === "decide" && (
            <span className="decision-tag deciding">You decide</span>
          )}
          <span className="flex items-center gap-1 text-[12.5px] text-muted-foreground">
            {handoff?.to.me && !handoff.takeBack && (
              <>
                <AuthorFace a={handoff.from} small />
                Passed to you by {handoff.from.name}
              </>
            )}
            <time dateTime={d.at}>{versionDate(d.at)}</time>
          </span>
        </button>
      </li>
    );
  }
  if (d.kind === "recorded")
    return (
      <li data-decision={d.id} className="decision-row">
        <button type="button" className="w-full text-left" onClick={onOpen}>
          <span className="block text-[13px] text-muted-foreground">
            Recorded, no question asked
          </span>
          <strong>{d.comment.body}</strong>
          <span className={`flex flex-wrap items-center gap-1 ${TXT} ${MUTED}`}>
            <AuthorFace a={d.comment.author} small />
            {d.comment.author.me ? "You" : d.comment.author.name} decided
            <Pill>Recorded</Pill>
            <time dateTime={d.at}>{versionDate(d.at)}</time>
          </span>
        </button>
      </li>
    );
  if (d.kind === "signoff")
    return (
      <li data-decision={d.id} className="decision-row">
        <button type="button" onClick={onOpen} className="w-full text-left">
          <span className="block text-[13px] text-muted-foreground">
            {d.ask.question}
          </span>
          <strong>
            {d.ask.signoffState === "split"
              ? "Not decided"
              : "Everyone is Ready"}
          </strong>
          {d.ask.signoffState === "split" && (
            <span className="decision-tag split">Split</span>
          )}
          <span className="flex flex-wrap gap-2 text-[12.5px] text-muted-foreground">
            {(["ready", "not_yet"] as const).map((choice) => {
              const picks = d.ask.picks?.filter((p) => p.optionId === choice);
              return picks?.length ? (
                <span className="inline-flex items-center gap-1" key={choice}>
                  {picks.map((p) => (
                    <AuthorFace key={p.by.id ?? p.by.name} a={p.by} small />
                  ))}
                  {choice === "ready" ? "Ready" : "Not yet"}
                </span>
              ) : null;
            })}
            <time dateTime={d.at}>{versionDate(d.at)}</time>
          </span>
          {d.ask.replacedBy && <span>Closed and re-asked</span>}
        </button>
      </li>
    );
  const { ask, answer, thread } = d;
  const opt = ask.options.find((o) => o.id === optionIdOf(answer));
  const startingOption = ask.options.find(
    (o) => o.id === answer.startedFromOptionId,
  );
  const was = answer.was
    ? ask.options.find((o) => o.id === answer.was?.optionId)
    : undefined;
  const w = weighIns(d);
  const pictures = askPictureSummary(ask);
  // an answer in the person's own words leads with the words.
  const words = textOf(answer);
  const replacedBy = ask.replacedBy
    ? all.find((x) => x.id === ask.replacedBy)
    : undefined;
  const replaced = ask.replacedBy !== undefined;
  const chips: ReactNode[] = [];
  if (thread.status === "resolved")
    chips.push(
      <Pill key="resolved" data-chip="resolved">
        Thread resolved
      </Pill>,
    );
  if (answer.verified === "passkey")
    chips.push(
      <Pill key="verified" tone="ok" data-chip="verified">
        <ShieldCheck aria-hidden="true" className="size-3" />
        Verified with passkey
      </Pill>,
    );
  if (answer.was)
    chips.push(
      <Pill key="changed" data-chip="changed">
        Changed {versionDate(answer.at)}
      </Pill>,
    );
  const by = answer.by;
  const parts: { key: string; el: ReactNode }[] = [
    {
      key: "by",
      el: (
        <span className="inline-flex items-center gap-1.5">
          <FaceStack
            faces={[
              {
                key: String(by.id ?? by.name),
                round: by.kind !== "agent",
                el: <AuthorFace a={by} small />,
              },
            ]}
          />
          {by.me ? "You decided" : `${by.name} decided`}
        </span>
      ),
    },
    ...(words
      ? [
          {
            key: "own",
            el: (
              <Pill data-chip="own-words" mono>
                Own words
              </Pill>
            ),
          },
        ]
      : []),
    ...(startingOption
      ? [
          {
            key: "started-from",
            el: <span>Started from: {startingOption.label}</span>,
          },
        ]
      : []),
    ...(ask.handoffs ?? []).map((move, i) => ({
      key: `handoff-${i}`,
      el: (
        <span>
          {move.takeBack
            ? `${move.to.name} took the decision back`
            : `Passed from ${move.from.name} to ${move.to.name}`}
        </span>
      ),
    })),
    ...(w.n > 0
      ? [
          {
            key: "n",
            el: (
              <span data-weighed="" className="inline-flex items-center gap-1">
                {w.n <= 2 &&
                  ask.picks
                    ?.filter((p) => p.by.id !== by.id)
                    .map((p) => (
                      <AuthorFace key={p.by.id ?? p.by.name} a={p.by} small />
                    ))}
                <span>
                  {w.n} weighed in
                  {w.differed > 0 ? `, ${w.differed} differed` : ""}
                </span>
              </span>
            ),
          },
        ]
      : []),
    ...(pictures ? [{ key: "pictures", el: <span>{pictures}</span> }] : []),
    { key: "at", el: <span>{versionDate(answer.at)}</span> },
    ...(answer.was
      ? [
          {
            key: "was",
            el: (
              <span data-was="">
                Was: {was?.label ?? answer.was.optionId},{" "}
                {versionDate(answer.was.at)}
              </span>
            ),
          },
        ]
      : []),
  ];
  return (
    <li
      data-decision={d.id}
      className="decision-row flex flex-col hover:bg-muted/40"
    >
      {replaced && (
        // Its own link, above the row's stretched button: no link inside a button.
        <span className="relative z-10 flex">
          {replacedBy ? (
            <a
              href={`#decision-${replacedBy.id}`}
              data-chip="replaced"
              onClick={(e) => {
                e.preventDefault();
                const to = document.querySelector<HTMLElement>(
                  `[data-decision="${CSS.escape(replacedBy.id)}"]`,
                );
                if (to) scrollWithin(to, "nearest");
                to?.querySelector<HTMLElement>("button")?.focus({
                  preventScroll: true,
                });
              }}
              className={`inline-flex w-fit rounded bg-muted px-1.5 ${TXT} font-semibold text-muted-foreground underline underline-offset-2`}
            >
              Replaced
            </a>
          ) : (
            <Pill data-chip="replaced">Replaced</Pill>
          )}
        </span>
      )}
      <p className={`m-0 text-[13px] ${MUTED} break-words`}>{ask.question}</p>
      <button
        type="button"
        onClick={onOpen}
        className={`flex cursor-pointer items-start gap-1.5 border-0 bg-transparent p-0 text-left font-semibold text-foreground after:absolute after:inset-0 after:content-[''] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] ${CTXT}`}
      >
        <span
          className={`min-w-0 whitespace-pre-wrap break-words ${replaced ? "line-through" : ""}`}
        >
          {words ?? opt?.label ?? optionIdOf(answer)}
        </span>
      </button>
      <p
        data-decision-meta=""
        className={`m-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 ${TXT} ${MUTED}`}
      >
        {parts.map((part) => (
          <span key={part.key}>{part.el} </span>
        ))}
      </p>
      {chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">{chips}</div>
      )}
    </li>
  );
}

/**
 * #2381 S2: the decided asks of the page, newest first. A row opens its thread
 * in place (resolved ones included) under a "← Decisions" row; back returns to
 * the same scroll position.
 */
export function DecisionsView({
  api,
  renderThread,
}: {
  api: CommentsApi;
  renderThread: (t: CommentThread) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const saved = useRef<number | null>(null);
  // The thread comes from the set the list does (every thread of the artifact), so a
  // decision made on another version than the pinned one still opens.
  const open = api.openDecision
    ? api.decisions.find((d) => d.thread.id === api.openDecision)?.thread
    : undefined;
  const back = useRef<HTMLButtonElement>(null);
  const lastRow = useRef<string | null>(null);
  // Back: the list is back in the DOM; put the scroll where it was.
  useLayoutEffect(() => {
    if (open || saved.current === null) return;
    const s = scroller(root.current);
    if (s) s.scrollTop = saved.current;
    saved.current = null;
  }, [open]);
  // Focus: the back control when a row opens, that row's button on back.
  useEffect(() => {
    if (open) {
      back.current?.focus({ preventScroll: true });
      return;
    }
    const id = lastRow.current;
    if (!id) return;
    lastRow.current = null;
    root.current
      ?.querySelector<HTMLElement>(`[data-decision="${CSS.escape(id)}"] button`)
      ?.focus({ preventScroll: true });
  }, [open]);
  const all = api.decisions;
  const [filter, setFilter] = useState<"All" | "Waiting on me" | "Split">(
    "All",
  );
  const openRow = (id: string, thread: CommentThread) => {
    const s = scroller(root.current);
    saved.current = s ? s.scrollTop : null;
    lastRow.current = id;
    api.setOpenDecision(thread.id);
  };
  const groups = {
    All: all,
    "Waiting on me": all.filter(
      (d) =>
        d.kind === "waiting" ||
        (d.kind === "signoff" && !d.ask.closed && needsMe(d.ask)),
    ),
    Split: all.filter(
      (d) => d.kind === "signoff" && d.ask.signoffState === "split",
    ),
  };
  const gone = api.openDecision !== null && !open;
  // The thread is gone (deleted elsewhere): back to the list.
  useEffect(() => {
    if (gone) api.setOpenDecision(null);
  }, [gone, api.setOpenDecision]);
  if (open)
    return (
      <div ref={root} className="flex flex-col gap-3" data-decision-thread="">
        <button
          ref={back}
          type="button"
          onClick={() => api.setOpenDecision(null)}
          className={`flex w-fit cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-medium text-foreground ${TXT} focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)]`}
        >
          <ArrowLeft aria-hidden="true" className="size-4" />
          Decisions
        </button>
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {renderThread(open)}
        </ul>
      </div>
    );
  if (all.length === 0)
    return (
      <div ref={root} data-decisions-empty="" className="flex flex-col gap-1">
        <p className={`m-0 font-semibold ${CTXT}`}>No decisions yet</p>
        <p className={`m-0 ${TXT} ${MUTED}`}>
          When an ask on this page is answered, the decision stays here.
        </p>
      </div>
    );
  return (
    <div ref={root} className="rounded-xl border bg-card">
      <div className="decision-filters">
        {(["All", "Waiting on me", "Split"] as const).map((label) => (
          <button
            key={label}
            type="button"
            aria-pressed={filter === label}
            onClick={() => setFilter(label)}
          >
            {label}
            {label !== "All" && ` ${groups[label].length}`}
          </button>
        ))}
      </div>
      <ul aria-label="Decisions" className="m-0 flex list-none flex-col p-0">
        {groups[filter].map((d) => (
          <Row
            key={d.id}
            d={d}
            all={all}
            onOpen={() => openRow(d.id, d.thread)}
          />
        ))}
      </ul>
    </div>
  );
}
