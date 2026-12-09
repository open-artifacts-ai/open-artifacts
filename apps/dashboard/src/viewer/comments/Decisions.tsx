import {
  askPictureSummary,
  type CommentAuthor,
  type CommentThread,
} from "@oa/shared";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useDocSuggestions } from "../doc/DocSuggestionsContext";
import { CTXT, TXT } from "../ui";
import { versionDate } from "../versionDate";
import "./decisions.css";
import { AuthorFace } from "./AuthorFace";
import { needsMe } from "./askState";
import { type Decision, weighIns } from "./decisionsModel";
import { type Face, FaceStack } from "./FaceStack";
import { scrollWithin } from "./keepScroll";
import { optionIdOf, textOf } from "./ownWords";
import { countPairedOpenSuggestionThreads } from "./SuggestionCards";
import type { CommentsApi } from "./useComments";

const MUTED = "text-muted-foreground";

const faceOf = (a: CommentAuthor): Face => ({
  key: String(a.id ?? a.name),
  round: a.kind !== "agent",
  el: <AuthorFace a={a} small />,
});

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
  const docSuggestions = useDocSuggestions();
  const hasDocSuggestions =
    docSuggestions !== null &&
    (docSuggestions.suggestions.length > 0 ||
      docSuggestions.resolvedSuggestions.length > 0);
  const pairedOpen = docSuggestions
    ? countPairedOpenSuggestionThreads(
        api.threads,
        docSuggestions.suggestions,
        docSuggestions.resolvedSuggestions,
      )
    : 0;
  const openCount = docSuggestions
    ? Math.max(0, api.listedOpen - pairedOpen) +
      docSuggestions.suggestions.length
    : api.listedOpen;
  const tabs: { id: CommentsApi["view"]; label: string; n?: number }[] = [];
  if (api.enabled || hasDocSuggestions) {
    tabs.push({ id: "comments", label: "Comments", n: openCount });
    if (api.enabled && !api.outsider)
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
    const waitingOnMe = needsMe(d.ask);
    const isSignoff = d.ask.shape === "signoff";
    const iDecide =
      !isSignoff &&
      (d.ask.role === "decide" ||
        d.ask.decider?.me === true ||
        (!d.ask.decider && waitingOnMe));
    const headline = isSignoff
      ? waitingOnMe
        ? "Waiting on you"
        : "Waiting on sign-off"
      : iDecide
        ? "Waiting on you"
        : d.ask.decider
          ? `Waiting on ${d.ask.decider.name}`
          : `Waiting on ${d.ask.to[0]?.name ?? "a decision"}`;
    const tag =
      !isSignoff && iDecide && (d.ask.role === "decide" || d.ask.decider?.me)
        ? "You decide"
        : undefined;
    const weighers = !isSignoff
      ? (d.ask.picks ?? []).filter((p) =>
          !d.ask.decider
            ? true
            : d.ask.decider.id
              ? p.by.id !== d.ask.decider.id
              : p.by.name !== d.ask.decider.name,
        )
      : [];
    const signoffGroups = isSignoff
      ? (["ready", "not_yet"] as const)
          .map((choice) => ({
            choice,
            picks: (d.ask.picks ?? []).filter((p) => p.optionId === choice),
          }))
          .filter((g) => g.picks.length > 0)
      : [];
    const parts: { key: string; el: ReactNode }[] = [
      ...(handoff
        ? [
            {
              key: "handoff",
              el: handoff.takeBack ? (
                <span className="inline-flex items-center gap-1.5">
                  <FaceStack faces={[faceOf(handoff.to)]} />
                  {handoff.to.me
                    ? "You took the decision back"
                    : `${handoff.to.name} took the decision back`}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <FaceStack faces={[faceOf(handoff.from)]} />
                  {handoff.to.me
                    ? `Passed to you by ${handoff.from.name}`
                    : `Passed to ${handoff.to.name} by ${handoff.from.name}`}
                </span>
              ),
            },
          ]
        : []),
      ...signoffGroups.map(({ choice, picks }) => ({
        key: choice,
        el: (
          <span
            data-signoff-group={choice}
            className="inline-flex items-center gap-1.5"
          >
            <FaceStack
              faces={picks.map((p) => faceOf(p.by))}
              shown={3}
              more
              moreClass={TXT}
            />
            <span>{choice === "ready" ? "Ready" : "Not yet"}</span>
          </span>
        ),
      })),
      ...(weighers.length > 0
        ? [
            {
              key: "weighed",
              el: (
                <span
                  data-weighed=""
                  className="inline-flex items-center gap-1.5"
                >
                  <FaceStack
                    faces={weighers.map((p) => faceOf(p.by))}
                    shown={3}
                  />
                  <span>{weighers.length} weighed in</span>
                </span>
              ),
            },
          ]
        : []),
      {
        key: "at",
        el: <time dateTime={d.at}>{versionDate(d.at)}</time>,
      },
    ];
    return (
      <li
        data-decision={d.id}
        className="decision-row flex flex-col hover:bg-muted/40"
      >
        <p className={`m-0 text-[13px] ${MUTED} break-words`}>
          {d.ask.question}
        </p>
        <button
          type="button"
          onClick={onOpen}
          className={`flex flex-wrap cursor-pointer items-center gap-x-1.5 gap-y-0.5 border-0 bg-transparent p-0 text-left font-semibold text-foreground after:absolute after:inset-0 after:content-[''] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] ${CTXT}`}
        >
          <span className="min-w-0 break-words">{headline}</span>
          {tag && <span className="decision-tag deciding">{tag}</span>}
        </button>
        <p
          data-decision-meta=""
          className={`m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 ${TXT} ${MUTED}`}
        >
          {parts.map((part) => (
            <span key={part.key}>{part.el}</span>
          ))}
        </p>
      </li>
    );
  }
  if (d.kind === "signoff") {
    const split = d.ask.signoffState === "split";
    return (
      <li
        data-decision={d.id}
        className="decision-row flex flex-col hover:bg-muted/40"
      >
        <p className={`m-0 text-[13px] ${MUTED} break-words`}>
          {d.ask.question}
        </p>
        <button
          type="button"
          onClick={onOpen}
          className={`flex flex-wrap cursor-pointer items-center gap-x-1.5 gap-y-0.5 border-0 bg-transparent p-0 text-left font-semibold text-foreground after:absolute after:inset-0 after:content-[''] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] ${CTXT}`}
        >
          <span className="min-w-0 break-words">
            {split ? "Not decided" : "Everyone is Ready"}
          </span>
          {split && <span className="decision-tag split">Split</span>}
        </button>
        <p
          data-decision-meta=""
          className={`m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 ${TXT} ${MUTED}`}
        >
          {(["ready", "not_yet"] as const).map((choice) => {
            const picks = d.ask.picks?.filter((p) => p.optionId === choice);
            return picks?.length ? (
              <span
                className="inline-flex items-center gap-1.5"
                key={choice}
                data-signoff-group={choice}
              >
                <FaceStack
                  faces={picks.map((p) => faceOf(p.by))}
                  shown={3}
                  more
                  moreClass={TXT}
                />
                <span>{choice === "ready" ? "Ready" : "Not yet"}</span>
              </span>
            ) : null;
          })}
          <span>
            <time dateTime={d.at}>{versionDate(d.at)}</time>
          </span>
        </p>
        {d.ask.replacedBy && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Pill data-chip="replaced">Closed and re-asked</Pill>
          </div>
        )}
      </li>
    );
  }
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
  const weighers = (ask.picks ?? []).filter((p) =>
    by.id ? p.by.id !== by.id : p.by.name !== by.name,
  );
  const parts: { key: string; el: ReactNode }[] = [
    {
      key: "by",
      el: (
        <span className="inline-flex items-center gap-1.5">
          <FaceStack faces={[faceOf(by)]} />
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
              <span
                data-weighed=""
                className="inline-flex items-center gap-1.5"
              >
                <FaceStack
                  faces={weighers.map((p) => faceOf(p.by))}
                  shown={3}
                />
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
  // On mount (entering Decisions) or opening a thread, start at the top of the
  // scroller so prior scroll from Comments doesn't hide filters/rows; on Back,
  // restore the saved list scroll position.
  useLayoutEffect(() => {
    const s = scroller(root.current);
    if (!s) return;
    if (open) {
      s.scrollTop = 0;
      return;
    }
    if (saved.current !== null) {
      s.scrollTop = saved.current;
      saved.current = null;
      return;
    }
    s.scrollTop = 0;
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
        (d.kind === "waiting" && needsMe(d.ask)) ||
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
  const shown = groups[filter];
  return (
    <div
      ref={root}
      className="overflow-hidden rounded-xl border border-[var(--oa-border)] bg-card"
    >
      <fieldset className="decision-filters" aria-label="Filter decisions">
        {(["All", "Waiting on me", "Split"] as const).map((label) => {
          const count = groups[label].length;
          return (
            <button
              key={label}
              type="button"
              aria-pressed={filter === label}
              onClick={() => setFilter(label)}
            >
              {label}
              {label !== "All" && count > 0 && (
                <>
                  {" "}
                  <span className="decision-filter-count">{count}</span>
                </>
              )}
            </button>
          );
        })}
      </fieldset>
      {shown.length > 0 ? (
        <ul aria-label="Decisions" className="m-0 flex list-none flex-col p-0">
          {shown.map((d) => (
            <Row
              key={d.id}
              d={d}
              all={all}
              onOpen={() => openRow(d.id, d.thread)}
            />
          ))}
        </ul>
      ) : (
        <p
          data-decisions-filter-empty=""
          className={`m-0 border-t border-[var(--oa-divider)] px-3 py-4 text-center ${TXT} ${MUTED}`}
        >
          {filter === "Split"
            ? "No split sign-offs on this page."
            : "Nothing waiting on you."}
        </p>
      )}
    </div>
  );
}
