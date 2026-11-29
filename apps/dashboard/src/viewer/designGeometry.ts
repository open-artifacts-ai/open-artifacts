import {
  DESIGN_ARTBOARD_MAX_SIZE,
  DESIGN_ARTBOARD_MIN_SIZE,
  DESIGN_POSITION_LIMIT,
  type DesignLayout,
  designArtboardPreset,
} from "@oa/shared";
import type { PointerEvent } from "react";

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

export type CanvasDrag = {
  pointer: number;
  start: Point;
  origin: Point;
  cameraScale: number;
  artboard?: string;
  resize?: ArtboardSize;
};

export function startDrag(
  event: PointerEvent<HTMLElement>,
  origin: Point,
  cameraScale: number,
  artboard?: string,
  resize?: ArtboardSize,
  capture = true,
): CanvasDrag {
  if (capture) event.currentTarget.setPointerCapture(event.pointerId);
  return {
    pointer: event.pointerId,
    start: { x: event.clientX, y: event.clientY },
    origin,
    cameraScale,
    artboard,
    resize,
  };
}

export function dragPoint(event: PointerEvent<HTMLElement>, drag: CanvasDrag) {
  const scale = drag.artboard ? drag.cameraScale : 1;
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
