import { ANCHOR_LIMITS, type SelectionAnchor } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { MessageSquare } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";

/**
 * "Comment" over a selection in the doc (#2535): captures a live text anchor
 * (Yjs RelativePosition + exact/prefix/suffix quote fallback) and opens the
 * anchored comment composer. People who may only read can comment too, so it
 * follows the page's selection, not the editor's.
 */
export function SelectionComment({
  page,
  root,
  onComment,
  anchorOf,
}: {
  /** The positioned box the button sits in (the doc's page). */
  page: RefObject<HTMLElement | null>;
  /** The editor's own element: only selections inside it count. */
  root: () => HTMLElement | null;
  onComment: (anchor: SelectionAnchor) => void;
  /** Builds a live text anchor from the current DOM selection. */
  anchorOf: (s: Selection) => SelectionAnchor | null;
}) {
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    const update = () => {
      const s = document.getSelection();
      const box = root();
      const host = page.current;
      if (
        !s ||
        s.isCollapsed ||
        !s.rangeCount ||
        !box ||
        !host ||
        !s.toString().trim() ||
        !box.contains(s.anchorNode) ||
        !box.contains(s.focusNode)
      ) {
        setAt(null);
        return;
      }
      const r = s.getRangeAt(0).getBoundingClientRect();
      const h = host.getBoundingClientRect();
      // Above the selection, centred on it (below it near the top). On a
      // touch screen always below: the system's Copy menu sits above.
      const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
      const above = r.top - h.top - 40;
      const top = coarse || above < 0 ? r.bottom - h.top + 8 : above;
      const left = Math.max(
        0,
        Math.min(r.left - h.left + r.width / 2, h.width),
      );
      setAt({ top, left });
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [page, root]);
  if (!at) return null;
  return (
    <div className="oa-doc-selcomment" style={{ top: at.top, left: at.left }}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="bg-[var(--oa-surface)] text-[var(--oa-text)] hover:bg-[var(--oa-surface-2)] hover:text-[var(--oa-text)] dark:bg-[var(--oa-surface)] dark:hover:bg-[var(--oa-surface-2)]"
        // Keep the selection: the click reads it.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          const s = document.getSelection();
          if (!s) return;
          const exact = s.toString().trim().slice(0, ANCHOR_LIMITS.exact);
          const anchor =
            anchorOf(s) ??
            (exact
              ? ({
                  kind: "text",
                  exact,
                  prefix: "",
                  suffix: "",
                } satisfies SelectionAnchor)
              : null);
          if (!anchor) return;
          setAt(null);
          onComment(anchor);
        }}
      >
        <MessageSquare aria-hidden="true" />
        Comment
      </Button>
    </div>
  );
}
