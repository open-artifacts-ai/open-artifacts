import type { Point } from "./designGeometry";

type Axis = keyof Point;
export type SnapLine = { axis: Axis; at: number };
export type SnapCapture = {
  box: DOMRect;
  guides: Record<Axis, number[]>;
  scale: number;
  resize: boolean;
  active: SnapLine[];
};

export function captureSnap(
  shell: HTMLElement,
  scale: number,
  resize: boolean,
): SnapCapture | undefined {
  const board = shell.closest<HTMLElement>("[data-artboard-content]");
  const parent = shell.parentElement;
  if (!board || !parent) return;
  const frame = board.getBoundingClientRect();
  const clip = parent.getBoundingClientRect();
  const overflow = getComputedStyle(parent);
  const clips = (value: string) => value !== "visible";
  const left = clips(overflow.overflowX)
    ? Math.max(frame.left, clip.left)
    : frame.left;
  const right = clips(overflow.overflowX)
    ? Math.min(frame.right, clip.right)
    : frame.right;
  const top = clips(overflow.overflowY)
    ? Math.max(frame.top, clip.top)
    : frame.top;
  const bottom = clips(overflow.overflowY)
    ? Math.min(frame.bottom, clip.bottom)
    : frame.bottom;
  const candidates = Array.from(parent.children)
    .filter(
      (element) =>
        element !== shell &&
        element.hasAttribute("data-design-element") &&
        element.closest("[data-artboard-content]") === board,
    )
    .map((element) => element.getBoundingClientRect())
    .filter(
      (rect) =>
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right > left &&
        rect.left < right &&
        rect.top < bottom &&
        rect.bottom > top,
    );
  const x = frame.left + board.clientLeft * scale;
  const y = frame.top + board.clientTop * scale;
  candidates.unshift(
    new DOMRect(x, y, board.clientWidth * scale, board.clientHeight * scale),
  );
  return {
    box: shell.getBoundingClientRect(),
    scale,
    resize,
    active: [],
    guides: {
      x: candidates.flatMap((rect) => [
        rect.left,
        (rect.left + rect.right) / 2,
        rect.right,
      ]),
      y: candidates.flatMap((rect) => [
        rect.top,
        (rect.top + rect.bottom) / 2,
        rect.bottom,
      ]),
    },
  };
}

export function snapDelta(state: SnapCapture, raw: Point, bypass: boolean) {
  if (bypass) {
    state.active = [];
    return raw;
  }
  const result = { ...raw };
  const lines: SnapLine[] = [];
  for (const axis of ["x", "y"] as const) {
    if (state.resize && Math.round(raw[axis]) === 0) continue;
    const origin = state.box[axis];
    const size = axis === "x" ? state.box.width : state.box.height;
    const edges = state.resize
      ? [origin + size]
      : [origin, origin + size / 2, origin + size];
    const active = state.active.find((line) => line.axis === axis);
    let best: { shift: number; at: number; retained: boolean } | undefined;
    for (const at of state.guides[axis]) {
      for (const edge of edges) {
        const shift = at - edge - raw[axis] * state.scale;
        const retained = active?.at === at;
        if (Math.abs(shift) > (retained ? 9 : 6)) continue;
        if (
          !best ||
          (retained && !best.retained) ||
          (retained === best.retained && Math.abs(shift) < Math.abs(best.shift))
        )
          best = { shift, at, retained };
      }
    }
    if (best) {
      result[axis] += best.shift / state.scale;
      lines.push({ axis, at: best.at });
    }
  }
  state.active = lines;
  return result;
}
