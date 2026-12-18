import type { CommentThread, ThreadAgent } from "@oa/shared";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  commentError,
  useCommentErrorCtx,
  useThreadAgent,
} from "../../api/comments";
import type { CommentsApi } from "./useComments";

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

/** Shared by the recipient menu and the participants list (#2174). */
export function useAgentRemoval(t: CommentThread, api: CommentsApi) {
  const set = useThreadAgent(api.artifactId, api.guest);
  const errCtx = useCommentErrorCtx();
  const [gone, setGone] = useState<ThreadAgent | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const undo = useRef<HTMLButtonElement | null>(null);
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
  // Optimistic: the agent goes (and Undo shows) at once; a refusal puts it back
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
  // The × that removed the agent is gone; Undo is the next stop.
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
