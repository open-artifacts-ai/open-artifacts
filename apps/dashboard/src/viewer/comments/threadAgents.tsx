import type { CommentMention, CommentThread, ThreadAgent } from "@oa/shared";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { Clock, X } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  commentError,
  useCommentErrorCtx,
  useThreadAgent,
} from "../../api/comments";
import { TXT } from "../ui";
import { PartyFace } from "./AuthorFace";
import { busyText, useDeliveryState } from "./asks";
import type { CommentsApi } from "./useComments";

const MUTED = "text-muted-foreground";
const GAP = 6;
export const CHIP =
  "inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-background pl-1 text-foreground";

/** What a chip says: face, name, and (when the caller may remove) the ×. */
const chipPad = (a: ThreadAgent) => (a.canRemove ? "pr-0.5" : "pr-2.5");

/** A tooltip on hover and focus (Radix wires aria-describedby). */
export function Tip({
  text,
  children,
  open,
  onOpenChange,
}: {
  text: string;
  children: React.ReactNode;
  open?: boolean;
  onOpenChange?: (o: boolean) => void;
}) {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip open={open} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent
          side="top"
          collisionPadding={8}
          className="max-w-[260px]"
        >
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** #3425, #4138: only the latest delivery for each agent can light its clock. */
function useBusyAgents(t: CommentThread) {
  const latest = new Map<string, CommentMention>();
  for (let i = t.comments.length - 1; i >= 0; i--) {
    const c = t.comments[i];
    if (!c) continue;
    for (const m of [...(c.mentions ?? []), ...(c.notified ?? [])]) {
      if (m.delivery && !latest.has(m.key)) latest.set(m.key, m);
    }
  }
  const shown = useDeliveryState(undefined, [...latest.values()]);
  const busy = new Map<string, string | undefined>();
  for (const [key, m] of latest) {
    if (shown(m) === "busy") busy.set(key, m.busySince);
  }
  return busy;
}

/** A view-only chip: focusable, tooltip on hover, focus and tap. */
function ViewOnlyChip({
  a,
  busy,
  busySince,
}: {
  a: ThreadAgent;
  busy?: boolean;
  busySince?: string;
}) {
  const [open, setOpen] = useState(false);
  const base = `Only ${a.for ?? "the person"}, whose agent it is, or the artifact's owner can remove it.`;
  const tip = busy ? `${busyText(a.name, busySince)}. ${base}` : base;
  return (
    <Tip open={open} onOpenChange={setOpen} text={tip}>
      <button
        type="button"
        data-thread-agent={a.key}
        data-busy={busy ? "" : undefined}
        className={`${CHIP} ${chipPad(a)} cursor-default font-[inherit]`}
        // A tap opens it (Radix opens on hover and focus only); the default is
        // kept from Radix's own click-to-close.
        onClick={(e) => {
          e.preventDefault();
          setOpen((o) => !o);
        }}
      >
        <PartyFace p={a} />
        {a.name}
        {busy && (
          <Clock
            aria-hidden="true"
            data-busy-icon=""
            className="size-3 text-[var(--oa-warning)]"
          />
        )}
      </button>
    </Tip>
  );
}

/** The chip's content for measuring: the same box without any behaviour. */
const Ghost = ({ a, busy }: { a: ThreadAgent; busy?: boolean }) => (
  <span className={`${CHIP} ${chipPad(a)}`}>
    <PartyFace p={a} />
    {a.name}
    {busy && <span className="inline-block size-3" />}
    {a.canRemove && <span className="inline-block size-6" />}
  </span>
);

/**
 * How many chips fit on one line beside "Notifying" and the "+N" button.
 * Measures a hidden copy; at least one is always shown.
 */
function useFit(count: number, deps: string) {
  const row = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(count);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `deps` names the chips measured
  useLayoutEffect(() => {
    const r = row.current;
    const g = ghost.current;
    if (!r || !g) return;
    const run = () => {
      const kids = [...g.children] as HTMLElement[];
      const label = kids[0]?.offsetWidth ?? 0;
      const plus = kids[1]?.offsetWidth ?? 0;
      const w = kids.slice(2).map((k) => k.offsetWidth);
      const room = r.clientWidth - label - GAP;
      let used = 0;
      let k = 0;
      for (let i = 0; i < w.length; i++) {
        const next = used + (w[i] ?? 0) + (i > 0 ? GAP : 0);
        const tail = i + 1 < w.length ? plus + GAP : 0;
        if (next + tail > room) break;
        used = next;
        k = i + 1;
      }
      setFit(Math.max(1, k));
    };
    run();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(run);
    ro.observe(r);
    return () => ro.disconnect();
  }, [count, deps]);
  return { row, ghost, fit };
}

/**
 * The removal flow shared by the "Notifying" chips and the participants list
 * (#2174): remove at once, "won't get replies" with Undo. One set of rules.
 */
export function useAgentRemoval(t: CommentThread, api: CommentsApi) {
  const set = useThreadAgent(api.artifactId, api.guest);
  const errCtx = useCommentErrorCtx();
  const [gone, setGone] = useState<ThreadAgent | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const undo = useRef<HTMLButtonElement | null>(null);
  // The list refetches after a removal; until then the removed chip stays hidden.
  const agents = (t.agents ?? []).filter(
    (x) => !x.removed && x.key !== gone?.key,
  );
  // An @-mention puts the agent back: once the list has dropped it, seeing it again ends the note.
  const dropped = useRef(false);
  const listed = (t.agents ?? []).some(
    (x) => !x.removed && x.key === gone?.key,
  );
  useEffect(() => {
    if (!gone) {
      dropped.current = false;
      return;
    }
    if (!listed) dropped.current = true;
    else if (dropped.current) setGone(null);
  }, [listed, gone]);
  // #3263: a reply makes the removal final; the line goes with it.
  const replies = t.comments.length;
  const seen = useRef(replies);
  useEffect(() => {
    if (replies > seen.current) setGone(null);
    seen.current = replies;
  }, [replies]);
  // Optimistic: the chip goes (and Undo shows) at once; a refusal puts it back
  // and shows the error line.
  const run = (a: ThreadAgent, removed: boolean) => {
    setErr(null);
    setGone(removed ? a : null);
    set.mutate(
      { thread: t.id, key: a.key, removed },
      {
        onError: (e) => {
          setGone(removed ? null : a);
          setErr(e);
        },
      },
    );
  };
  return {
    set,
    errCtx,
    undo,
    gone,
    err,
    agents,
    run,
    /** Drop the line: the view it sits in is closing (#3263). */
    clear: () => setGone(null),
  };
}

/** The "won't get replies" line with Undo, and an error. */
export function RemovalNotices({
  rm,
  api,
  fallback,
}: {
  rm: ReturnType<typeof useAgentRemoval>;
  api: CommentsApi;
  /** Where focus goes after Undo when the restored row's × is not there. */
  fallback?: RefObject<HTMLElement | null>;
}) {
  const { set, errCtx, undo, gone, err, run } = rm;
  // The × that removed the chip is gone; Undo is the next stop.
  const key = gone?.key;
  const prev = useRef<{ key: string; scope: Element | Document } | null>(null);
  useEffect(() => {
    if (key) {
      undo.current?.focus({ preventScroll: true });
      prev.current = {
        key,
        scope: undo.current?.closest("[data-thread]") ?? document,
      };
      return;
    }
    // Undo unmounted with the focus: give it back to the restored ×, or the fallback.
    const was = prev.current;
    prev.current = null;
    if (!was) return;
    const a = document.activeElement;
    if (a && a !== document.body) return;
    const x = was.scope.querySelector<HTMLElement>(
      `[data-agent-x="${CSS.escape(was.key)}"]`,
    );
    (x ?? fallback?.current)?.focus({ preventScroll: true });
  }, [key, undo, fallback]);
  return (
    <>
      {gone && (
        <p className="m-0" aria-live="polite" data-thread-agent-gone="">
          {gone.name} won&apos;t get replies in this thread.{" "}
          <button
            ref={undo}
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-[var(--oa-accent-fg)] underline"
            // aria-disabled, not disabled: a disabled button cannot hold focus,
            // and Undo takes it while the removal is on its way.
            aria-disabled={set.isPending || undefined}
            onClick={() => {
              if (!set.isPending) run(gone, false);
            }}
          >
            Undo
          </button>
        </p>
      )}
      {err != null && (
        <p role="alert" className="m-0 text-destructive">
          {commentError(err, api.capped, errCtx)}
        </p>
      )}
    </>
  );
}

/**
 * #2035: "Notifying" and a chip for each agent the thread already tells on a
 * reply. The agent's person and the artifact's owner can take one out;
 * everyone else sees the chip with a tooltip that says who can. Removal is for the whole thread and lasts until someone @-mentions the agent.
 */
export function ThreadAgents({
  t,
  api,
}: {
  t: CommentThread;
  api: CommentsApi;
}) {
  const rm = useAgentRemoval(t, api);
  const { run, set, gone, agents } = rm;
  const busyMap = useBusyAgents(t);
  const [all, setAll] = useState(false);
  const { row, ghost, fit } = useFit(
    agents.length,
    agents
      .map((x) => `${x.key}:${x.name}:${x.canRemove}:${busyMap.has(x.key)}`)
      .join("|"),
  );
  if (agents.length === 0 && !gone) return null;
  const visible = all ? agents : agents.slice(0, fit);
  const more = agents.length - visible.length;
  return (
    <div
      data-thread-agents=""
      className={`flex flex-col gap-1 ${TXT} ${MUTED}`}
    >
      {agents.length > 0 && (
        <div
          ref={row}
          className={`relative flex items-center gap-1.5 ${
            all ? "flex-wrap" : "flex-nowrap overflow-hidden"
          }`}
        >
          <span className="shrink-0">Notifying</span>
          {visible.map((a) => {
            const busy = busyMap.has(a.key);
            const busySince = busyMap.get(a.key);
            return a.canRemove ? (
              <span
                key={a.key}
                data-thread-agent={a.key}
                data-busy={busy ? "" : undefined}
                className={`${CHIP} ${chipPad(a)}`}
              >
                <PartyFace p={a} />
                {busy ? (
                  <Tip text={busyText(a.name, busySince)}>
                    <span className="inline-flex items-center gap-1">
                      {a.name}
                      <Clock
                        aria-hidden="true"
                        data-busy-icon=""
                        className="size-3 text-[var(--oa-warning)]"
                      />
                    </span>
                  </Tip>
                ) : (
                  a.name
                )}
                <Tip text={`Stop notifying ${a.name} in this thread`}>
                  <button
                    type="button"
                    aria-label={`Stop notifying ${a.name}`}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 leading-none text-muted-foreground hover:bg-muted hover:text-foreground"
                    data-agent-x={a.key}
                    aria-disabled={
                      (set.isPending && set.variables?.key === a.key) ||
                      undefined
                    }
                    onClick={() => {
                      if (!(set.isPending && set.variables?.key === a.key))
                        run(a, true);
                    }}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </Tip>
              </span>
            ) : (
              <ViewOnlyChip
                key={a.key}
                a={a}
                busy={busy}
                busySince={busySince}
              />
            );
          })}
          {more > 0 && (
            <button
              type="button"
              aria-label={`Show ${more} more notified`}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center rounded-full border-0 bg-[var(--oa-accent-soft)] px-2.5 text-[var(--oa-accent-fg)]"
              onClick={() => setAll(true)}
            >
              +{more}
            </button>
          )}
          <div
            ref={ghost}
            aria-hidden="true"
            className="pointer-events-none invisible absolute top-0 left-0 flex h-0 items-center gap-1.5 overflow-hidden whitespace-nowrap"
          >
            <span>Notifying</span>
            <span className="inline-flex h-6 px-2.5">+{agents.length}</span>
            {agents.map((a) => (
              <Ghost key={a.key} a={a} busy={busyMap.has(a.key)} />
            ))}
          </div>
        </div>
      )}
      <RemovalNotices rm={rm} api={api} />
    </div>
  );
}
