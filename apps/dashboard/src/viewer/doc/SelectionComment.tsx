import { ANCHOR_LIMITS, type SelectionAnchor } from "@oa/shared";
import { MessageSquare } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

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
  onTouchSelection,
  enhancements = true,
}: {
  /** The positioned box the button sits in (the doc's page). */
  page: RefObject<HTMLElement | null>;
  /** The editor's own element: only selections inside it count. */
  root: () => HTMLElement | null;
  onComment: (anchor: SelectionAnchor) => void;
  /** Builds a live text anchor from the current DOM selection. */
  enhancements?: boolean;
  onTouchSelection?: (anchor: SelectionAnchor | null) => void;
  anchorOf: (s: Selection) => SelectionAnchor | null;
}) {
  const [at, setAt] = useState<{
    top: number;
    left: number;
    below: boolean;
  } | null>(null);
  const pill = useRef<HTMLDivElement>(null);
  const capture = useRef(anchorOf);
  capture.current = anchorOf;
  const anchor = useRef<SelectionAnchor | null>(null);
  useLayoutEffect(() => {
    if (!at || !pill.current || !page.current) return;
    pill.current.style.left = `${at.left}px`;
    const rect = pill.current.getBoundingClientRect();
    const dx = Math.max(
      8 - rect.left,
      Math.min(0, innerWidth - 8 - rect.right),
    );
    if (Math.abs(dx) > 0.5)
      pill.current.style.left =
        String(at.left + dx / (page.current.currentCSSZoom || 1)) + "px";
  }, [at, page]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = false;
    const update = () => {
      const s = document.getSelection(),
        box = root(),
        host = page.current;
      if (
        !s ||
        s.isCollapsed ||
        !s.rangeCount ||
        !box ||
        !host ||
        !box.contains(s.anchorNode) ||
        !box.contains(s.focusNode) ||
        !s.toString().trim()
      ) {
        setAt(null);
        if (active && !timer)
          timer = setTimeout(() => {
            onTouchSelection?.(null);
            active = false;
            timer = undefined;
          }, 1500);
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      const coarse = window.matchMedia?.("(pointer: coarse)").matches;
      const exact = s.toString().trim().slice(0, ANCHOR_LIMITS.exact);
      anchor.current = capture.current(s) ?? {
        kind: "text",
        exact,
        prefix: "",
        suffix: "",
      };
      if (coarse && enhancements) {
        setAt(null);
        active = true;
        onTouchSelection?.(anchor.current);
        return;
      }
      const r = s.getRangeAt(0).getBoundingClientRect(),
        h = host.getBoundingClientRect();
      const zoom = host.currentCSSZoom || 1;
      const below = !!coarse || r.top < 96;
      const top = (below ? r.bottom + 10 * zoom : r.top - 44 * zoom) - h.top;
      setAt({
        top: top / zoom,
        left: (r.left + r.width / 2 - h.left) / zoom,
        below,
      });
    };
    document.addEventListener("selectionchange", update);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    document.fonts?.addEventListener("loadingdone", update);
    return () => {
      clearTimeout(timer);
      if (active) onTouchSelection?.(null);
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      document.fonts?.removeEventListener("loadingdone", update);
    };
  }, [page, root, onTouchSelection, enhancements]);
  if (!at) return null;
  return (
    <div
      ref={pill}
      className="oa-doc-selcomment"
      style={{ top: at.top, left: at.left }}
    >
      <button
        type="button"
        className={
          enhancements
            ? at.below
              ? "oa-doc-pill below"
              : "oa-doc-pill"
            : "oa-doc-note-button"
        }
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (anchor.current) {
            setAt(null);
            onComment(anchor.current);
          }
        }}
      >
        <MessageSquare size={14} aria-hidden="true" /> Comment
      </button>
    </div>
  );
}
