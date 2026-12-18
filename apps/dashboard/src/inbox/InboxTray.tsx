import {
  INBOX_SLIDE_OVER_TRAY_FLAG,
  type InboxSearchItem,
  type InboxSearchResponse,
} from "@oa/shared";
import { Sheet, SheetContent, SheetTitle } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Maximize2, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type FailedAnswer,
  type FinishAnswer,
  PendingAnswer,
  threadsQuery,
  useAnswerAsk,
} from "../api/comments";
import { artifactQuery } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { editSearchPage } from "../foryou/pendingRoleProposals";
import { useWide } from "../viewer/comments/useWide";
import { NavigateInTray } from "../viewer/EmbeddedViewer";
import { Shell } from "../viewer/Shell";
import {
  fullPageHref,
  inboxHref,
  rowTarget,
  type TrayTarget,
  trayIndex,
  trayQueue,
  trayTarget,
} from "./trayNavigation";
import "./inboxTray.css";

declare module "@tanstack/react-router" {
  interface HistoryState {
    inboxTrayRow?: string;
  }
}

export function useInboxTray() {
  const flag = useFlag(INBOX_SLIDE_OVER_TRAY_FLAG);
  const wide = useWide();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useLocation({ select: (l) => l.searchStr });
  const target = useMemo(
    () => (flag ? trayTarget(search) : null),
    [flag, search],
  );
  const enabled = flag && wide;
  const open = useCallback(
    (item: InboxSearchItem) => {
      const next = enabled && rowTarget(item);
      if (!next) return false;
      void navigate({
        href: inboxHref(search, next),
        state: { inboxTrayRow: item.id },
        resetScroll: false,
      });
      return true;
    },
    [enabled, navigate, search],
  );
  const prefetch = useCallback(
    (row: InboxSearchItem) => {
      const next = rowTarget(row);
      if (!next) return;
      void qc.prefetchQuery({ ...artifactQuery(next.id), staleTime: 10_000 });
      void qc.prefetchQuery({
        ...threadsQuery(qc, next.id),
        staleTime: 10_000,
      });
    },
    [qc],
  );

  // A shared Inbox link or a resize below the breakpoint still opens the item.
  useLayoutEffect(() => {
    if (target && !wide)
      void navigate({ href: fullPageHref(target), replace: true });
  }, [target, wide, navigate]);

  return {
    target: wide ? target : null,
    open,
    prefetch: enabled ? prefetch : undefined,
  };
}

// Keep the optimistic filter above the tray: a POST can settle after Close.
// Never patch the stored search response or roll back unrelated read receipts.
export function useTrayAnswers(page: InboxSearchResponse | undefined) {
  const [answers, setAnswers] = useState(
    new Map<string, symbol | FailedAnswer>(),
  );
  const stage = useCallback((comment: string): FinishAnswer => {
    const token = Symbol();
    setAnswers((before) => new Map(before).set(comment, token));
    return (result) => {
      setAnswers((before) => {
        if (before.get(comment) !== token) return before;
        const after = new Map(before);
        if (typeof result === "object") after.set(comment, result);
        else after.delete(comment);
        return after;
      });
    };
  }, []);
  const data = useMemo(() => {
    if (!page || !answers.size) return page;
    return editSearchPage(
      page,
      (item) =>
        item.kind === "ask" &&
        item.decision?.status !== "decided" &&
        typeof answers.get(item.decision?.commentId ?? item.id.slice(4)) ===
          "symbol",
      new Map(),
    );
  }, [page, answers]);
  // The dialog makes the rest of the app inert, including the global Toaster.
  // Show Retry in the active surface, even after a flush on Step or Close.
  const failed = Array.from(answers.values()).find(
    (a): a is FailedAnswer => typeof a !== "symbol",
  );
  const notice = failed && (
    <PendingAnswer.Provider value={stage}>
      <RetryAnswer
        key={failed.vars.comment}
        answer={failed}
        title={
          page?.items.find((i) => i.id === `ask:${failed.vars.comment}`)
            ?.artifact?.title
        }
        dismiss={() =>
          setAnswers((before) => {
            const next = new Map(before);
            next.delete(failed.vars.comment);
            return next;
          })
        }
      />
    </PendingAnswer.Provider>
  );
  return { data, stage, notice };
}

function RetryAnswer({
  answer,
  title,
  dismiss,
}: {
  answer: FailedAnswer;
  title?: string;
  dismiss: () => void;
}) {
  const post = useAnswerAsk(answer.id);
  return (
    <div role="alert" className="oa-tray-notice">
      <span>Couldn’t send your answer{title ? ` on ${title}` : ""}.</span>
      <button
        type="button"
        onClick={() => post.mutate(answer.vars)}
        disabled={post.isPending}
      >
        Retry
      </button>
      <button type="button" aria-label="Dismiss" onClick={dismiss}>
        <X size={15} />
      </button>
    </div>
  );
}

export function useTrayQueue(
  target: TrayTarget,
  row: string | undefined,
  rows: readonly InboxSearchItem[],
  ready: boolean,
) {
  // A copied link has no row ID. Keep its opening position even when a
  // timestamp changes the comment target or another reply arrives.
  const [opening] = useState(target);
  const [linkedRow, setLinkedRow] = useState<string>();
  const [snapshot, setSnapshot] = useState(() => ({
    rows: ready ? rows : undefined,
    queue: ready ? trayQueue(rows) : [],
  }));
  const { queue } = snapshot;
  const index = trayIndex(queue, opening, row || linkedRow);
  const item = queue[index];
  const current = item?.row;
  useLayoutEffect(() => {
    if (!row && current) setLinkedRow(current);
    if (ready && snapshot.rows !== rows)
      setSnapshot({ rows, queue: trayQueue(rows, snapshot.queue, current) });
  }, [ready, rows, row, current, snapshot]);

  // An unmatched link sits just before the results. J enters the live list
  // at its first row, and a truly empty list still reads "1 of 1".
  return {
    index,
    item,
    previous: queue[index - 1],
    next: queue[index + 1],
    count: item
      ? `${index + 1} of ${queue.length}`
      : `1 of ${queue.length + 1}`,
  };
}

const EDITOR =
  "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=combobox],[role=menu],[role=listbox],[data-oa-inline-editing]";

export function InboxTray({
  target,
  rows,
  ready,
  onAnswer,
  notice,
}: {
  target: TrayTarget;
  rows: readonly InboxSearchItem[];
  ready: boolean;
  onAnswer: ReturnType<typeof useTrayAnswers>["stage"];
  notice: ReactNode;
}) {
  const { history } = useRouter();
  const navigate = useNavigate();
  const loc = useLocation();
  const row = loc.state.inboxTrayRow;
  const { index, item, previous, next, count } = useTrayQueue(
    target,
    row,
    rows,
    ready,
  );
  const full = fullPageHref(target);
  const closeButton = useRef<HTMLButtonElement>(null);

  // Direct links have no Inbox entry behind them. Install one once so native
  // Back, Forward and refresh behave exactly like a row click.
  useLayoutEffect(() => {
    if (history.location.state.inboxTrayRow !== undefined) return;
    const { href, search } = history.location;
    history.replace(inboxHref(search));
    history.flush();
    history.push(href, { inboxTrayRow: "" });
  }, [history]);

  const close = () => history.back();
  const replace = (entry: TrayTarget, rowId: string) => {
    void navigate({
      href: inboxHref(loc.searchStr, entry),
      resetScroll: false,
      replace: true,
      state: { inboxTrayRow: rowId },
    });
  };
  const step = (entry: typeof item | undefined) => {
    if (entry) replace(entry, entry.row);
  };
  const restoreFocus = (event: Event) => {
    event.preventDefault();
    const titles = document.querySelectorAll<HTMLElement>(
      "[data-inbox-search-row] .oa-ib-row-link",
    );
    const link =
      item &&
      document.querySelector<HTMLElement>(
        `[data-inbox-search-row="${CSS.escape(item.row)}"] .oa-ib-row-link`,
      );
    (
      link ??
      titles[Math.max(0, Math.min(index, titles.length - 1))] ??
      document.getElementById("oa-main")
    )?.focus({ preventScroll: true });
  };
  const controls = (
    <div className="oa-tray-queue">
      <button
        type="button"
        ref={closeButton}
        className="vbtn oa-tray-close"
        aria-label="Close (Esc)"
        aria-keyshortcuts="Escape"
        title="Close (Esc)"
        onClick={close}
      >
        <X size={15} />
        <span>Close</span>
        <kbd>Esc</kbd>
      </button>
      <span className="oa-tray-sep" />
      <button
        type="button"
        className="vbtn icon"
        disabled={!previous}
        aria-label="Previous (K)"
        aria-keyshortcuts="K"
        title="Previous (K)"
        onClick={() => step(previous)}
      >
        <ChevronLeft size={16} />
      </button>
      <span className="oa-tray-count" aria-live="polite">
        {count}
      </span>
      <button
        type="button"
        className="vbtn icon"
        disabled={!next}
        aria-label="Next (J)"
        aria-keyshortcuts="J"
        title="Next (J)"
        onClick={() => step(next)}
      >
        <ChevronRight size={16} />
      </button>
      <span className="oa-tray-sep" />
    </div>
  );
  const openFull = (
    <a
      className="vbtn oa-tray-full"
      title="Open full page"
      aria-label="Open full page"
      href={full}
      target={window.oaDesktop?.isDesktop ? "_blank" : undefined}
      rel="noopener"
      onClick={(event) => {
        if (
          event.currentTarget.target ||
          event.button ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        void navigate({ href: full });
      }}
    >
      <Maximize2 size={15} />
      <span>Open full page</span>
    </a>
  );
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent
        data-inbox-tray=""
        aria-modal="true"
        aria-describedby={undefined}
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          closeButton.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={restoreFocus}
        onEscapeKeyDown={(event) => {
          if (
            event.isComposing ||
            (event.target instanceof Element && event.target.closest(EDITOR))
          )
            event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            !(event.target instanceof Element) ||
            !event.currentTarget.contains(event.target) ||
            event.target.closest(EDITOR)
          )
            return;
          const key = event.key.toLowerCase();
          if (key !== "j" && key !== "k") return;
          event.preventDefault();
          step(key === "j" ? next : previous);
        }}
      >
        <SheetTitle className="sr-only">Review Inbox item</SheetTitle>
        <PendingAnswer.Provider value={onAnswer}>
          <NavigateInTray.Provider
            value={(patch) => replace({ ...target, ...patch }, row ?? "")}
          >
            <Shell
              key={row || target.id}
              id={target.id}
              v={target.v}
              embedded={{ controls, openFull, title: item?.title }}
            />
          </NavigateInTray.Provider>
        </PendingAnswer.Provider>
        {notice}
      </SheetContent>
    </Sheet>
  );
}
