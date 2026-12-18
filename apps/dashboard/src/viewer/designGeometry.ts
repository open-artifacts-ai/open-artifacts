import {
  DESIGN_ARTBOARD_MAX_SIZE,
  DESIGN_ARTBOARD_MIN_SIZE,
  DESIGN_HTML_LIVE_FRAMES,
  DESIGN_POSITION_LIMIT,
  type DesignAppearance,
  type DesignLayerPlacement,
  type DesignLayout,
  type DesignSource,
  designArtboardPreset,
} from "@oa/shared";
import type { PointerEvent } from "react";
import type { DesignTarget } from "./useDesignCommit";

export type Artboard = DesignLayout[number]["boards"][number];
export type Point = { x: number; y: number };
export type ArtboardSize = { width: number; height: number };
export type ArtboardRect = Point & ArtboardSize;
export type Camera = Point & { scale: number };
export const DESIGN_CANVAS_TOP = 56;
// The dock and its Artboard actions button occupy the bottom 106px.
// Leave room for the handle's 22px overhang and a gap above those controls.
const DESIGN_FIT_BOTTOM = 140;

export function orderLayers(
  layers: Artboard["elements"],
  parentId?: string,
): Artboard["elements"] {
  return layers
    .filter((layer) => layer.parentId === parentId)
    .flatMap((layer) => [layer, ...orderLayers(layers, layer.id)]);
}

export function artboardRects(artboards: Artboard[]) {
  let nextX = 0;
  return artboards.map((artboard) => {
    const preset = designArtboardPreset(artboard.device);
    const rect = {
      ...(artboard.position ?? { x: nextX, y: 0 }),
      ...(artboard.size ?? preset),
    };
    nextX = Math.max(nextX, rect.x + rect.width + 64);
    return rect;
  });
}

/**
 * The HTML Artboards that may hold a live frame: those within the viewport plus
 * a 50% margin, nearest the viewport centre first, capped at `max`. The active
 * board is always live.
 */
export function liveHtmlArtboards(
  boards: { id: string; rect: ArtboardRect }[],
  view: Camera & { width: number; height: number },
  activeId?: string,
  max = DESIGN_HTML_LIVE_FRAMES,
): Set<string> {
  const left = -view.width * 0.5;
  const right = view.width * 1.5;
  const top = -view.height * 0.5;
  const bottom = view.height * 1.5;
  const centre = { x: view.width / 2, y: view.height / 2 };
  const screen = ({ id, rect }: { id: string; rect: ArtboardRect }) => {
    const x = rect.x * view.scale + view.x;
    const y = rect.y * view.scale + view.y;
    const width = rect.width * view.scale;
    const height = rect.height * view.scale;
    return { id, x, y, width, height };
  };
  const near = boards
    .map(screen)
    .filter(
      (b) =>
        b.id !== activeId &&
        b.x < right &&
        b.x + b.width > left &&
        b.y < bottom &&
        b.y + b.height > top,
    )
    .map((b) => ({
      id: b.id,
      distance: Math.hypot(
        b.x + b.width / 2 - centre.x,
        b.y + b.height / 2 - centre.y,
      ),
    }))
    .sort((a, b) => a.distance - b.distance);
  const live = new Set<string>();
  if (activeId && boards.some(({ id }) => id === activeId)) live.add(activeId);
  for (const { id } of near) {
    if (live.size >= max) break;
    live.add(id);
  }
  return live;
}

export function fitArtboards(
  viewport: HTMLElement,
  rects: ArtboardRect[],
): Camera {
  if (!rects.length) return { x: 32, y: DESIGN_CANVAS_TOP + 24, scale: 1 };
  const left = Math.min(...rects.map(({ x }) => x));
  const right = Math.max(...rects.map(({ x, width }) => x + width));
  const top = Math.min(...rects.map(({ y }) => y - 44));
  const bottom = Math.max(...rects.map(({ y, height }) => y + height));
  const scale = Math.min(
    1,
    Math.max(1, viewport.clientWidth - 48) / (right - left),
    Math.max(
      1,
      viewport.clientHeight - DESIGN_CANVAS_TOP - 24 - DESIGN_FIT_BOTTOM,
    ) /
      (bottom - top),
  );
  return {
    x: (viewport.clientWidth - (right + left) * scale) / 2,
    y:
      (viewport.clientHeight +
        DESIGN_CANVAS_TOP +
        24 -
        DESIGN_FIT_BOTTOM -
        (bottom + top) * scale) /
      2,
    scale,
  };
}

export const clampPosition = (value: number) =>
  Math.max(
    -DESIGN_POSITION_LIMIT,
    Math.min(DESIGN_POSITION_LIMIT, Math.round(value)),
  );

export const clampSize = (value: number) =>
  Math.max(
    DESIGN_ARTBOARD_MIN_SIZE,
    Math.min(DESIGN_ARTBOARD_MAX_SIZE, Math.round(value)),
  );

type DragTarget =
  | { kind: "pan" }
  | { kind: "artboard"; artboard: string; resize?: ArtboardSize }
  | { kind: "layer-move" | "layer-resize"; layer: LayerGeometry };

export type CanvasDrag = {
  pointer: number;
  captureTarget?: HTMLElement;
  start: Point;
  origin: Point;
  cameraScale: number;
} & DragTarget;

export function startDrag(
  event: PointerEvent<HTMLElement>,
  origin: Point,
  cameraScale: number,
  target: DragTarget,
  capture = true,
): CanvasDrag {
  if (capture) event.currentTarget.setPointerCapture(event.pointerId);
  return {
    pointer: event.pointerId,
    captureTarget: capture ? event.currentTarget : undefined,
    start: { x: event.clientX, y: event.clientY },
    origin,
    cameraScale,
    ...target,
  };
}

export function dragPoint(event: PointerEvent<HTMLElement>, drag: CanvasDrag) {
  const scale = drag.kind === "pan" ? 1 : drag.cameraScale;
  return {
    x: drag.origin.x + (event.clientX - drag.start.x) / scale,
    y: drag.origin.y + (event.clientY - drag.start.y) / scale,
  };
}

export function dragSize(delta: Point, original: ArtboardSize): ArtboardSize {
  return {
    width: clampSize(original.width + delta.x),
    height: clampSize(original.height + delta.y),
  };
}

export const clampLayerSize = (value: number, minimum = 1) =>
  Math.max(1, Math.min(4096, Math.max(minimum, Math.round(value))));

export function layerShell(host: ParentNode, id: string) {
  return host.querySelector<HTMLElement>(
    `[data-design-element="${CSS.escape(id)}"]`,
  );
}

export function focusLayerRow(host: ParentNode, id: string) {
  const row = Array.from(
    host.querySelectorAll<HTMLElement>(
      `[data-design-layer-row="${CSS.escape(id)}"]`,
    ),
  ).find((item) => item.getClientRects().length);
  row?.focus({ preventScroll: true });
  return !!row;
}

export function measureLayer(
  host: ParentNode,
  id: string,
  parentId: string | undefined,
  scale?: number,
) {
  const shell = layerShell(host, id);
  const board = shell?.closest<HTMLElement>("[data-artboard-content]");
  const parent = parentId ? layerShell(host, parentId) : board;
  if (
    !shell ||
    !parent ||
    !board?.contains(parent) ||
    !shell.getClientRects().length
  )
    return;
  const frame = board.getBoundingClientRect();
  const zoom = scale ?? frame.width / board.offsetWidth;
  if (!Number.isFinite(zoom) || zoom <= 0) return;
  const box = shell.getBoundingClientRect();
  const origin = parent.getBoundingClientRect();
  const style = getComputedStyle(shell);
  const minimum = (...values: string[]) =>
    Math.ceil(
      values.reduce((sum, value) => sum + (Number.parseFloat(value) || 0), 0),
    );
  return {
    x: Math.round(
      (box.left - origin.left) / zoom - parent.clientLeft + parent.scrollLeft,
    ),
    y: Math.round(
      (box.top - origin.top) / zoom - parent.clientTop + parent.scrollTop,
    ),
    width: Math.round(box.width / zoom),
    height: Math.round(box.height / zoom),
    minWidth: minimum(
      style.paddingLeft,
      style.paddingRight,
      style.borderLeftWidth,
      style.borderRightWidth,
    ),
    minHeight: minimum(
      style.paddingTop,
      style.paddingBottom,
      style.borderTopWidth,
      style.borderBottomWidth,
    ),
  };
}

export type LayoutBase = {
  version: number;
  layout: NonNullable<DesignSource["native"]>["layout"];
};

export type LayerGeometry = {
  id: string;
  target: DesignTarget;
  base: LayoutBase;
  placement: DesignLayerPlacement;
  appearance: NonNullable<DesignSource["native"]>["appearance"];
  componentsRevision?: string | null;
  look?: DesignAppearance;
  measured?: NonNullable<ReturnType<typeof measureLayer>>;
};

export type LayerPreview = {
  id: string;
  placement?: DesignLayerPlacement;
  look?: DesignAppearance;
  resizedAxes?: ("width" | "height")[];
};

export function applyLayerPlacement(
  layout: DesignLayout,
  boardId: string | undefined,
  id: string,
  placement: DesignLayerPlacement,
) {
  return layout.map((page) => ({
    ...page,
    boards: page.boards.map((board) =>
      board.id !== boardId
        ? board
        : {
            ...board,
            elements: board.elements.map((layer) =>
              layer.id === id ? { ...layer, placement } : layer,
            ),
          },
    ),
  }));
}

export function layerDelta(
  layer: LayerGeometry,
  delta: Point,
): LayerPreview | undefined {
  const { id, placement, measured } = layer;
  if (!measured) {
    const x = clampPosition(placement.x + delta.x);
    const y = clampPosition(placement.y + delta.y);
    if (x !== placement.x || y !== placement.y)
      return { id, placement: { mode: "free", x, y } };
    return;
  }
  const look = { ...(layer.look ?? layer.appearance?.[id]?.value) };
  const resizedAxes: ("width" | "height")[] = [];
  for (const axis of ["width", "height"] as const) {
    const amount = axis === "width" ? delta.x : delta.y;
    if (!Math.round(amount)) continue;
    const size = clampLayerSize(
      measured[axis] + amount,
      axis === "width" ? measured.minWidth : measured.minHeight,
    );
    if (size === measured[axis]) continue;
    look[axis] = size;
    look[`${axis}Mode`] = "fixed";
    resizedAxes.push(axis);
  }
  if (resizedAxes.length) return { id, look, resizedAxes };
}

export function isLayerDrag(
  drag?: CanvasDrag,
): drag is CanvasDrag & { layer: LayerGeometry } {
  return drag?.kind === "layer-move" || drag?.kind === "layer-resize";
}
