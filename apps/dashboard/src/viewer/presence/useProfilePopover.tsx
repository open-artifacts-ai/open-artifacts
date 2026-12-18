import {
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { onViewport } from "../comments/viewport";

const OPEN = "oa:show-profile";

type Popup<T> = {
  anchor: HTMLElement;
  value: T;
  pinned: boolean;
  keyboard?: boolean;
};

/** One non-modal, keyboard-accessible surface for header and comment cards.
 * A hover can cross the gap. A tap stays open until dismissed or replaced. */
export function useProfilePopover<T>() {
  const [open, setOpen] = useState<Popup<T> | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();
  const cancel = useCallback(() => clearTimeout(timer.current), []);
  const close = useCallback(
    (restore = false) => {
      cancel();
      setOpen(null);
      if (restore) open?.anchor.focus({ preventScroll: true });
    },
    [cancel, open],
  );
  const leave = () => {
    cancel();
    if (!open?.pinned) timer.current = setTimeout(() => close(), 200);
  };
  const show = (next: Popup<T>) => {
    cancel();
    document.dispatchEvent(new CustomEvent(OPEN, { detail: id }));
    setOpen(next);
  };
  useLayoutEffect(() => cancel, [cancel]);
  useLayoutEffect(() => {
    const box = panel.current;
    if (!open || !box) return;
    const { anchor } = open;
    const place = () => {
      if (!anchor.isConnected) return close();
      const a = anchor.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? window.innerWidth;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      box.style.maxWidth = `${Math.max(0, width - 24)}px`;
      const below = bottom - a.bottom - 16;
      const above = a.top - top - 16;
      const down =
        below >= Math.min(box.scrollHeight + 2, 375) || below > above;
      box.style.maxHeight = `${Math.max(0, Math.min(bottom - top - 20, down ? below : above))}px`;
      box.style.top = `${Math.max(top + 10, Math.min(bottom - box.offsetHeight - 10, down ? a.bottom + 6 : a.top - box.offsetHeight - 6))}px`;
      box.style.left = `${Math.max(left + 10, Math.min(left + width - box.offsetWidth - 10, a.left + a.width / 2 - box.offsetWidth / 2))}px`;
    };
    const outside = (e: Event) => {
      if (
        e.target instanceof Node &&
        !anchor.contains(e.target) &&
        !box.contains(e.target)
      )
        close();
    };
    const another = (e: Event) => {
      if ((e as CustomEvent).detail !== id) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    };
    place();
    box.scrollTop = 0;
    if (open.pinned) {
      // Keyboard activation enters the first action. Pointer users can Tab
      // into the panel without highlighting an unrelated row on click.
      const first = open.keyboard
        ? box.querySelector<HTMLElement>("button,a[href]")
        : null;
      (first ?? box).focus({ preventScroll: true });
    }
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(place);
    observer?.observe(box);
    observer?.observe(anchor);
    const off = onViewport(place);
    document.addEventListener("scroll", place, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener(OPEN, another);
    window.addEventListener("keydown", key, true);
    return () => {
      off();
      observer?.disconnect();
      document.removeEventListener("scroll", place, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener(OPEN, another);
      window.removeEventListener("keydown", key, true);
    };
  }, [open, id, close]);

  return {
    open,
    close,
    select(value: T, event: React.MouseEvent) {
      if (open)
        show({ ...open, value, pinned: true, keyboard: event.detail === 0 });
    },
    trigger(click: T, hover?: T) {
      return {
        "aria-haspopup": "dialog" as const,
        "aria-controls": open ? id : undefined,
        onPointerEnter(e: React.PointerEvent<HTMLElement>) {
          if (e.pointerType === "mouse" && hover !== undefined && !open?.pinned)
            show({ anchor: e.currentTarget, value: hover, pinned: false });
        },
        onPointerLeave: leave,
        onClick(e: React.MouseEvent<HTMLElement>) {
          if (open?.anchor === e.currentTarget && open.pinned) close(true);
          else
            show({
              anchor: e.currentTarget,
              value: click,
              pinned: true,
              keyboard: e.detail === 0,
            });
        },
      };
    },
    render(name: string, children: ReactNode) {
      if (!open) return null;
      // Stay inside the active sheet's focus scope when opened from a comment.
      return createPortal(
        <div
          ref={panel}
          id={id}
          role="dialog"
          aria-label={name}
          tabIndex={-1}
          data-pointer={(open.pinned && !open.keyboard) || undefined}
          className="oa-presence vp-panel"
          onPointerEnter={cancel}
          onPointerLeave={leave}
        >
          {children}
        </div>,
        open.anchor.closest(
          'dialog[open],[role="dialog"][aria-modal="true"]',
        ) ?? document.body,
      );
    },
  };
}
