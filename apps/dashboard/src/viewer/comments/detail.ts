import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { lastWasTouch, useInputKind } from "./inputKind";
import { scrollerOf } from "./keepScroll";
import { onViewport, viewBottom } from "./viewport";

/**
 * Open on hover and focus, toggle on tap or click, close on Escape or leaving.
 * A touch tap toggles on its own (a second tap closes), whatever hover or focus
 * the browser fakes after it; the next keydown or mouse move (a hybrid device)
 * ends "touch", so the keyboard and the mouse open it again (#2247). Escape
 * while open is swallowed, so it does not also close the panel, sheet or full
 * screen behind it. `float` keeps the details inside the comment's column.
 */
export function useDetail() {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [tap, setTap] = useState(false);
  useInputKind();
  const float = useRef<HTMLSpanElement>(null);
  const [shift, setShift] = useState(0);
  const [above, setAbove] = useState(false);
  const open = hover || focus || tap;
  useEffect(() => {
    if (!tap) return;
    const outside = (e: PointerEvent) => {
      if (
        e.target instanceof Node &&
        !float.current?.parentElement?.contains(e.target)
      )
        setTap(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [tap]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setHover(false);
      setFocus(false);
      setTap(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);
  useLayoutEffect(() => {
    const t = float.current;
    const box = t?.closest("[data-comment]");
    const anchor = t?.parentElement;
    if (!open || !t || !box || !anchor) {
      setShift(0);
      setAbove(false);
      return;
    }
    const profile = t.hasAttribute("data-person-card");
    const panel = scrollerOf(t);
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      const r = t.getBoundingClientRect();
      // Measure the actual card, undoing the previous translation. The
      // trigger alone cannot tell us where the card's edges landed.
      const left = r.left - shift;
      setShift(Math.max(b.left, Math.min(left, b.right - r.width)) - left);
      if (!profile) return;
      // v10 opens below the name. Never obscure Reply or run off the sheet
      // when the same card fits above the trigger (#3718).
      const bounds = panel?.getBoundingClientRect();
      const reply = box
        .closest("[data-thread]")
        ?.querySelector("[data-reply-actions], [data-oa-composer]")
        ?.getBoundingClientRect();
      const available =
        Math.min(
          viewBottom(),
          bounds?.bottom ?? Infinity,
          reply && reply.top >= a.bottom ? reply.top : Infinity,
        ) - a.bottom;
      const roomAbove =
        a.top -
        Math.max(window.visualViewport?.offsetTop ?? 0, bounds?.top ?? 0);
      setAbove(r.height + 6 > available && roomAbove > available);
    };
    place();
    const off = onViewport(place);
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(box);
    observer?.observe(t);
    panel?.addEventListener("scroll", place);
    return () => {
      off();
      observer?.disconnect();
      panel?.removeEventListener("scroll", place);
    };
  }, [open, shift]);
  return {
    open,
    above,
    float: {
      ref: float,
      style: shift ? { transform: `translateX(${shift}px)` } : undefined,
    },
    props: {
      onMouseEnter: () => {
        if (!lastWasTouch()) setHover(true);
      },
      onMouseLeave: () => {
        setHover(false);
        // A browser can synthesize mouseout immediately after a touch click.
        if (!lastWasTouch()) setTap(false);
      },
      onFocus: () => {
        if (!lastWasTouch()) setFocus(true);
      },
      onBlur: () => {
        setFocus(false);
        setTap(false);
      },
      onClick: () => setTap((t) => !t),
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          setHover(false);
          setFocus(false);
          setTap(false);
        }
      },
    },
  };
}

export const FLOAT =
  "absolute top-full z-20 mt-1 flex min-w-max flex-col gap-1 rounded-md border bg-popover px-2 py-1.5 text-popover-foreground shadow-md";
