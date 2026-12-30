// #6078: Auto-grow Library composer textarea (44px resting -> 168px desktop /
// 132px mobile above keyboard) with top/bottom scroll fade cues and synchronous
// layout notification so LibraryMentionMirror stays pixel-aligned.
import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

export const COMPOSER_MIN_HEIGHT = 44;
export const COMPOSER_MAX_HEIGHT_DESKTOP = 168;
export const COMPOSER_MAX_HEIGHT_KEYBOARD = 132;

export type ComposerOverflowState = {
  overflowing: boolean;
  scrollTop: boolean;
  scrollBottom: boolean;
  label: string;
};

const IDLE_OVERFLOW: ComposerOverflowState = {
  overflowing: false,
  scrollTop: false,
  scrollBottom: false,
  label: "Scroll to view full message",
};

export function useComposerAutoGrow({
  textareaRef,
  mounted,
  value,
  keyboard,
  onLayoutSync,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** True once the portal-mounted textarea is in the DOM. */
  mounted: boolean;
  value: string;
  keyboard: boolean;
  onLayoutSync?: () => void;
}) {
  const [overflow, setOverflow] =
    useState<ComposerOverflowState>(IDLE_OVERFLOW);
  const maxHeight = keyboard
    ? COMPOSER_MAX_HEIGHT_KEYBOARD
    : COMPOSER_MAX_HEIGHT_DESKTOP;
  const maxHeightRef = useRef(maxHeight);
  maxHeightRef.current = maxHeight;
  const onLayoutSyncRef = useRef(onLayoutSync);
  onLayoutSyncRef.current = onLayoutSync;

  const updateFade = useCallback((ta: HTMLTextAreaElement) => {
    const maxH = maxHeightRef.current;
    const needed = Math.max(COMPOSER_MIN_HEIGHT, ta.scrollHeight);
    const overflowing = needed > maxH + 2;
    let next: ComposerOverflowState;
    if (!overflowing) {
      next = IDLE_OVERFLOW;
    } else {
      const visibleH = ta.clientHeight || maxH;
      const atTop = ta.scrollTop <= 2;
      const atBottom = ta.scrollTop + visibleH >= ta.scrollHeight - 2;
      const label =
        !atTop && !atBottom
          ? "Scroll up or down for full message"
          : !atTop
            ? "Scroll up for earlier lines"
            : "Scroll down for more";
      next = {
        overflowing: true,
        scrollTop: !atTop,
        scrollBottom: !atBottom,
        label,
      };
    }
    setOverflow((prev) =>
      prev.overflowing === next.overflowing &&
      prev.scrollTop === next.scrollTop &&
      prev.scrollBottom === next.scrollBottom &&
      prev.label === next.label
        ? prev
        : next,
    );
  }, []);

  const syncHeightAndFade = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const maxH = maxHeightRef.current;
    const prevScrollTop = ta.scrollTop;
    ta.style.height = "auto";
    const needed = Math.max(COMPOSER_MIN_HEIGHT, ta.scrollHeight);
    const nextHeight = Math.min(needed, maxH);
    ta.style.height = `${nextHeight}px`;
    if (ta.value.length === 0) {
      ta.scrollTop = 0;
    } else {
      const visibleH = ta.clientHeight || nextHeight;
      const maxScroll = Math.max(0, ta.scrollHeight - visibleH);
      ta.scrollTop = Math.min(prevScrollTop, maxScroll);
    }
    updateFade(ta);
    onLayoutSyncRef.current?.();
  }, [textareaRef, updateFade]);

  const handleScroll = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    updateFade(ta);
    onLayoutSyncRef.current?.();
  }, [textareaRef, updateFade]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever draft value, keyboard cap, or mount changes
  useLayoutEffect(() => {
    if (!mounted) {
      setOverflow(IDLE_OVERFLOW);
      return;
    }
    syncHeightAndFade();
  }, [mounted, value, maxHeight, syncHeightAndFade]);

  useLayoutEffect(() => {
    if (!mounted) return;
    const ta = textareaRef.current;
    if (!ta) return;
    let lastWidth = ta.offsetWidth;
    const onResize = () => {
      if (ta.offsetWidth !== lastWidth) {
        lastWidth = ta.offsetWidth;
        syncHeightAndFade();
      } else {
        updateFade(ta);
        onLayoutSyncRef.current?.();
      }
    };
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onResize);
      ro.observe(ta);
    }
    window.addEventListener("resize", syncHeightAndFade);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncHeightAndFade);
    };
  }, [mounted, textareaRef, syncHeightAndFade, updateFade]);

  return { overflow, handleScroll, syncHeightAndFade };
}
