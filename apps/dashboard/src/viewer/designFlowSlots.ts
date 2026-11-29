import { type Artboard, orderLayers, type Point } from "./designGeometry";

type Layer = Artboard["elements"][number];
export function flowPeers(layers: readonly Layer[], id: string) {
  const layer = layers.find((node) => node.id === id);
  return layer && !layer.placement
    ? layers.filter(
        (sibling) => sibling.parentId === layer.parentId && !sibling.placement,
      )
    : [];
}

export function insertFlow(layers: Layer[], id: string, index: number) {
  const siblings = flowPeers(layers, id);
  const start = siblings.findIndex((layer) => layer.id === id);
  if (start < 0 || start === index || index < 0 || index >= siblings.length)
    return;
  const [item] = siblings.splice(start, 1);
  siblings.splice(index, 0, item);
  const ids = new Set(siblings.map(({ id }) => id));
  return orderLayers(
    layers.map((layer) =>
      ids.has(layer.id) ? (siblings.shift() ?? layer) : layer,
    ),
  );
}

export type FlowBox = { index: number; rect: DOMRect };
export function flowInsertion(
  boxes: FlowBox[],
  point: Point,
  horizontal: boolean,
  wraps: boolean,
) {
  const main = horizontal ? "x" : "y";
  const cross = horizontal ? "y" : "x";
  const length = horizontal ? "width" : "height";
  const thickness = horizontal ? "height" : "width";
  const lines: FlowBox[][] = [];
  for (const box of boxes) {
    const line = lines.at(-1);
    // Only a main-axis reset starts a new visual line. A tall/stretching
    // item may overlap the next line on the cross axis.
    const previous = line?.at(-1)?.rect;
    if (
      line &&
      (!wraps ||
        (previous && box.rect[main] >= previous[main] + previous[length] - 0.5))
    )
      line.push(box);
    else lines.push([box]);
  }
  const distance = (line: FlowBox[]) => {
    const first = Math.min(...line.map(({ rect }) => rect[cross]));
    const last = Math.max(
      ...line.map(({ rect }) => rect[cross] + rect[thickness]),
    );
    return Math.abs(point[cross] - (first + last) / 2);
  };
  const line = lines.sort((a, b) => distance(a) - distance(b))[0];
  if (!line) return;
  const before = line.find(
    ({ rect }) => point[main] < rect[main] + rect[length] / 2,
  );
  const anchor = before ?? line.at(-1);
  if (!anchor) return;
  const rect = anchor.rect;
  const at = rect[main] + (before ? 0 : rect[length]);
  return {
    index: anchor.index + (before ? 0 : 1),
    rect: horizontal
      ? { left: at - 1, top: rect.top, width: 2, height: rect.height }
      : { left: rect.left, top: at - 1, width: rect.width, height: 2 },
  };
}
