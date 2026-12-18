import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type FlowBox,
  flowInsertion,
  flowPeers,
  insertFlow,
} from "./designFlowSlots";
import { type Artboard, layerShell, type Point } from "./designGeometry";

type Layers = Artboard["elements"];
type Capture = {
  id: string;
  board: Artboard;
  initial: number;
  slot: number;
  count: number;
  commit: (layers: Layers) => void;
  pointer?: {
    id: number;
    start: Point;
    control: HTMLButtonElement;
    region: DOMRect;
    horizontal: boolean;
    wraps: boolean;
    boxes: FlowBox[];
    moved: boolean;
  };
};

export function useDesignFlowReorder(
  enabled: boolean,
  scope: string | undefined,
  selection: string | undefined,
) {
  const capture = useRef<Capture>(undefined);
  const [indicator, setIndicator] =
    useState<ReturnType<typeof flowInsertion>>();
  const [message, setMessage] = useState("");
  const stop = useCallback(() => {
    const active = capture.current;
    capture.current = undefined;
    setIndicator(undefined);
    const pointer = active?.pointer;
    if (pointer?.control.hasPointerCapture(pointer.id))
      pointer.control.releasePointerCapture(pointer.id);
    return active;
  }, []);
  useEffect(() => {
    if (!enabled || (capture.current && capture.current.board.id !== scope))
      stop();
  }, [enabled, scope, stop]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a selection change invalidates an in-progress grab.
  useEffect(() => {
    stop();
  }, [selection, stop]);
  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.keyCode === 229 ||
        !capture.current
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      stop();
      setMessage("Reorder cancelled.");
    };
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("keydown", onEscape, true);
      stop();
    };
  }, [stop]);
  const create = (id: string, board: Artboard, commit: Capture["commit"]) => {
    const peers = flowPeers(board.elements, id);
    const initial = peers.findIndex((layer) => layer.id === id);
    return initial < 0 || peers.length < 2
      ? undefined
      : { id, board, commit, initial, slot: initial, count: peers.length };
  };
  const pointerDown = (
    event: PointerEvent<HTMLButtonElement>,
    id: string,
    board: Artboard,
    host: HTMLElement,
    commit: Capture["commit"],
    row = false,
  ) => {
    if (!enabled || capture.current || event.button !== 0 || !event.isPrimary)
      return;
    const next = create(id, board, commit);
    if (!next) return;
    const layer = board.elements.find((layer) => layer.id === id);
    const boardHost = row
      ? host
      : layerShell(host, id)?.closest<HTMLElement>("[data-artboard-content]");
    const parent =
      !row && layer?.parentId ? layerShell(host, layer.parentId) : boardHost;
    if (!parent || !boardHost) return;
    const css = getComputedStyle(parent);
    const boxes = flowPeers(board.elements, id)
      .filter((layer) => layer.id !== id)
      .flatMap((layer, index) => {
        const node = row
          ? host.querySelector<HTMLElement>(
              `[data-design-layer-row="${CSS.escape(layer.id)}"]`,
            )
          : layerShell(host, layer.id);
        return node ? [{ index, rect: node.getBoundingClientRect() }] : [];
      });
    if (boxes.length !== next.count - 1) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    capture.current = {
      ...next,
      pointer: {
        id: event.pointerId,
        start: { x: event.clientX, y: event.clientY },
        control: event.currentTarget,
        region: parent.getBoundingClientRect(),
        horizontal:
          !row && css.flexDirection === "row" && css.display === "flex",
        wraps: !row && css.display === "flex" && css.flexWrap === "wrap",
        boxes,
        moved: false,
      },
    };
  };
  const slotAt = (
    pointer: NonNullable<Capture["pointer"]>,
    event: PointerEvent<HTMLElement>,
  ) => {
    const { clientX: x, clientY: y } = event;
    const { region } = pointer;
    if (
      x < region.left ||
      x > region.right ||
      y < region.top ||
      y > region.bottom
    )
      return;
    return flowInsertion(
      pointer.boxes,
      { x, y },
      pointer.horizontal,
      pointer.wraps,
    );
  };
  const pointerMove = (event: PointerEvent<HTMLElement>) => {
    const active = capture.current;
    const pointer = active?.pointer;
    if (!active || !pointer || pointer.id !== event.pointerId) return false;
    if (
      pointer.moved ||
      Math.hypot(
        event.clientX - pointer.start.x,
        event.clientY - pointer.start.y,
      ) >= 4
    ) {
      pointer.moved = true;
      const next = slotAt(pointer, event);
      setIndicator(next);
      if (next) setMessage(`Position ${next.index + 1} of ${active.count}`);
    }
    return true;
  };
  const finish = (event: PointerEvent<HTMLElement>) => {
    const active = capture.current;
    const pointer = active?.pointer;
    if (!active || !pointer || pointer.id !== event.pointerId) return;
    stop();
    if (!pointer.moved || event.type !== "pointerup") return pointer.moved;
    const next = slotAt(pointer, event);
    const layers =
      next && insertFlow(active.board.elements, active.id, next.index);
    if (layers) active.commit(layers);
    return pointer.moved;
  };
  const key = (
    event: KeyboardEvent<HTMLButtonElement>,
    id: string,
    board: Artboard,
    commit: Capture["commit"],
  ) => {
    if (
      !enabled ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.repeat
    )
      return;
    const active = capture.current;
    if (!active && event.key === " ") {
      const next = create(id, board, commit);
      if (!next) return;
      event.preventDefault();
      capture.current = next;
      setMessage(`Picked up. Position ${next.slot + 1} of ${next.count}.`);
      return;
    }
    if (active?.id !== id || active.pointer) return;
    const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[
      event.key
    ];
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      stop();
      const layers = insertFlow(active.board.elements, active.id, active.slot);
      if (layers) active.commit(layers);
      return;
    }
    const position =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? active.count - 1
          : step === undefined
            ? undefined
            : active.slot + step;
    if (position === undefined) return;
    event.preventDefault();
    active.slot = Math.min(active.count - 1, Math.max(0, position));
    setMessage(`Position ${active.slot + 1} of ${active.count}`);
  };
  return {
    pointerDown,
    pointerMove,
    finish,
    key,
    indicator,
    message,
    hasPointer: () => !!capture.current?.pointer,
  };
}
