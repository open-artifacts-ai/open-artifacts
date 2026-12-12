import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

export type PresentBoard = {
  id: string;
  name: string;
  width: number;
  height: number;
};

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest("input, textarea, select, [contenteditable='true']") !==
      null);

/**
 * Present mode: one board at a time on a full-bleed dark stage. The board is
 * drawn by `renderBoard` (the canvas knows how), at a scale that fits the
 * window. Stepping uses the bar buttons or the keyboard; Esc leaves.
 */
export function DesignPresentStage({
  boards,
  index,
  compact,
  onIndex,
  onExit,
  renderBoard,
}: {
  boards: readonly PresentBoard[];
  index: number;
  compact: boolean;
  onIndex: (index: number) => void;
  onExit: () => void;
  renderBoard: (board: PresentBoard, scale: number) => ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const last = boards.length - 1;
  const at = Math.min(Math.max(index, 0), last);
  const board = boards[at];
  const latest = useRef({ at, last, onIndex, onExit });
  latest.current = { at, last, onIndex, onExit };
  useEffect(() => {
    const onResize = () =>
      setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useLayoutEffect(() => {
    const el = stage.current;
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    el?.focus();
    let entered = false;
    const onFullscreen = () => {
      if (entered && document.fullscreenElement !== el) latest.current.onExit();
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    void el
      ?.requestFullscreen?.()
      ?.then(() => {
        entered = true;
      })
      .catch(() => {});
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreen);
      if (opener?.isConnected) opener.focus();
      if (document.fullscreenElement === el)
        void document.exitFullscreen?.()?.catch(() => {});
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Tab" && !event.defaultPrevented) {
        // Keep focus inside the modal stage: cycle its enabled buttons.
        const stops = Array.from(
          stage.current?.querySelectorAll<HTMLElement>(
            "button:not(:disabled)",
          ) ?? [],
        );
        const first = stops[0];
        const lastStop = stops[stops.length - 1];
        const here = document.activeElement;
        if (!first || !lastStop) {
          event.preventDefault();
          stage.current?.focus();
        } else if (!stage.current?.contains(here) || here === stage.current) {
          event.preventDefault();
          (event.shiftKey ? lastStop : first).focus();
        } else if (event.shiftKey && here === first) {
          event.preventDefault();
          lastStop.focus();
        } else if (!event.shiftKey && here === lastStop) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        editable(event.target)
      )
        return;
      const { at, last, onIndex, onExit } = latest.current;
      const go = (to: number) => {
        event.preventDefault();
        onIndex(Math.min(Math.max(to, 0), last));
      };
      if (event.key === "Escape") {
        event.preventDefault();
        onExit();
      } else if (event.key === "ArrowRight" || event.key === "PageDown")
        go(at + 1);
      else if (event.key === "ArrowLeft" || event.key === "PageUp") go(at - 1);
      else if (event.key === "Home") go(0);
      else if (event.key === "End") go(last);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  if (!board) return null;
  const scale = Math.min(
    1,
    (size.width - 40) / board.width,
    (size.height - 82) / board.height,
  );
  const fit = Math.max(scale, 0.01);
  return createPortal(
    <div
      ref={stage}
      role="dialog"
      aria-modal="true"
      aria-label="Present"
      tabIndex={-1}
      data-design-present-stage=""
      className="oa-design-present-stage"
    >
      <div
        className="oa-design-present-board"
        style={{ width: board.width * fit, height: board.height * fit }}
      >
        <div
          key={board.id}
          style={{
            width: board.width,
            transform: `scale(${fit})`,
            transformOrigin: "top left",
          }}
        >
          {renderBoard(board, fit)}
        </div>
      </div>
      <div data-design-present-bar="" className="oa-design-present-bar">
        <button
          type="button"
          data-design-present-prev=""
          aria-label="Previous board"
          disabled={at === 0}
          onClick={() => onIndex(at - 1)}
        >
          &larr;
        </button>
        <strong role="status" data-design-present-position="">
          {at + 1} / {boards.length}
        </strong>
        <span className="oa-design-present-name">
          · {board.name} ({board.width}&times;{board.height})
        </span>
        <button
          type="button"
          data-design-present-next=""
          aria-label="Next board"
          disabled={at === last}
          onClick={() => onIndex(at + 1)}
        >
          &rarr;
        </button>
        {compact ? (
          <button
            type="button"
            data-design-present-exit=""
            className="oa-design-present-done"
            onClick={onExit}
          >
            Done
          </button>
        ) : (
          <kbd>Esc</kbd>
        )}
      </div>
    </div>,
    document.body,
  );
}
