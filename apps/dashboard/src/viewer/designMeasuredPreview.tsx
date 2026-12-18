import {
  applyMeasuredSize,
  DESIGN_HYBRID_CSS,
  DESIGN_POSITION_LIMIT,
  DESIGN_SURFACE_CSS,
  type DesignAppearance,
  type DesignMeasuredEdit,
  type DesignMeasuredPatch,
  type DesignSource,
  editMeasuredTree,
  projectDesignComponents,
  resolveDesignAppearance,
} from "@oa/shared";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ArtboardContent } from "./ArtboardContent";
import { type Artboard, type ArtboardSize, layerShell } from "./designGeometry";

type Native = NonNullable<DesignSource["native"]>;
type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
  paddingX: number;
  paddingY: number;
};
type Boxes = Map<string, Box>;
export type MeasuredPreview = {
  edit: DesignMeasuredEdit;
  board: Artboard;
  native: Native;
  rearranged: boolean;
  freeFallback: boolean;
  convertedFlow: boolean;
};
type Request = {
  board: Artboard;
  size: ArtboardSize;
  native: Native;
  source: DesignSource;
  version: number;
  artifactId?: string;
  imageVersion?: number;
  imageBase?: string;
  live: HTMLElement;
  scale: number;
  edit: DesignMeasuredEdit;
  fallback: boolean;
  scopeRoot?: string;
  keepFlow?: boolean;
  signal: AbortSignal;
};

function readBoxes(host: HTMLElement, board: Artboard, scale: number): Boxes {
  const frame = host.querySelector<HTMLElement>("[data-artboard-content]");
  if (!frame) throw new Error("The Artboard could not be measured.");
  const origin = frame.getBoundingClientRect();
  const boxes: Boxes = new Map();
  for (const id of ["", ...board.elements.map(({ id }) => id)]) {
    const shell = id ? layerShell(frame, id) : frame;
    if (!shell) throw new Error("A layer could not be measured.");
    const rect = shell.getBoundingClientRect();
    const css = getComputedStyle(shell);
    const x = (rect.left - origin.left) / scale;
    const y = (rect.top - origin.top) / scale;
    boxes.set(id, {
      x,
      y,
      width: rect.width / scale,
      height: rect.height / scale,
      paddingX:
        x + (Number.parseFloat(css.borderLeftWidth) || 0) - shell.scrollLeft,
      paddingY:
        y + (Number.parseFloat(css.borderTopWidth) || 0) - shell.scrollTop,
    });
  }
  return boxes;
}

function materialize(
  native: Native,
  board: Artboard,
  edit: DesignMeasuredEdit,
  scopeRoot?: string,
) {
  const elements = editMeasuredTree(
    board.elements,
    edit,
    (wrapper, parentId) => ({
      id: wrapper.id,
      kind: "container",
      parentId,
      placement: wrapper.placement,
    }),
    scopeRoot,
  );
  const next = { ...board, elements };
  const state = structuredClone(native);
  const entry = state.layout.value
    .flatMap(({ boards }) => boards)
    .find(({ id }) => id === board.id);
  if (!entry) throw new Error("The Artboard was removed.");
  entry.elements = elements;
  state.appearance ??= {};
  const setLook = (id: string, value: DesignAppearance | null) => {
    if (!state.appearance) return;
    state.appearance[id] = {
      revision: state.appearance[id]?.revision ?? state.layout.revision,
      value,
    };
  };
  if (edit.kind === "group") {
    state.elements[edit.wrapper.id] = {
      revision: state.layout.revision,
      value: edit.wrapper.label,
    };
    setLook(edit.wrapper.id, edit.wrapper.appearance);
  } else if (edit.kind === "ungroup") {
    state.elements[edit.wrapperId] = {
      revision: state.layout.revision,
      value: null,
    };
    if (state.appearance[edit.wrapperId]) setLook(edit.wrapperId, null);
  }
  for (const layer of elements) {
    const patch = edit.patches[layer.id];
    if (!patch || (patch.width === undefined && patch.height === undefined))
      continue;
    if (layer.kind === "instance") {
      const instance = state.components?.value?.instances[layer.id];
      if (!instance) throw new Error("A linked layer is missing.");
      instance.rootSize = {
        ...instance.rootSize,
        ...(patch.width !== undefined && {
          width: { mode: "fixed", px: patch.width },
        }),
        ...(patch.height !== undefined && {
          height: { mode: "fixed", px: patch.height },
        }),
      };
    } else {
      setLook(
        layer.id,
        applyMeasuredSize(
          state.appearance[layer.id]?.value ?? undefined,
          patch,
        ) ?? null,
      );
    }
  }
  return { board: next, native: state };
}

function close(a: number, b: number) {
  return Math.abs(a - b) <= 1;
}
function stable(a: Box, b?: Box) {
  return (
    b &&
    close(a.x, b.x) &&
    close(a.y, b.y) &&
    close(a.width, b.width) &&
    close(a.height, b.height)
  );
}

function coordinate(value: number) {
  if (
    !Number.isFinite(value) ||
    Math.abs(Math.round(value)) > DESIGN_POSITION_LIMIT
  )
    throw new Error(
      "A required position is outside the Design coordinate limit.",
    );
  return Math.round(value);
}
function pixels(value: number) {
  if (
    !Number.isFinite(value) ||
    Math.round(value) < 1 ||
    Math.round(value) > 4096
  )
    throw new Error("A required Fixed size is outside the 1–4096 px range.");
  return Math.round(value);
}
const origin = (boxes: Boxes, id?: string) => {
  const box = boxes.get(id ?? "");
  if (!box) throw new Error("A destination could not be measured.");
  return box;
};

export async function previewMeasuredEdit(
  args: Request,
): Promise<MeasuredPreview> {
  const {
    board,
    size,
    native,
    version,
    artifactId,
    imageVersion,
    imageBase,
    signal,
  } = args;
  signal.throwIfAborted();
  const baseline = readBoxes(args.live, board, args.scale);
  const ids = args.edit.rootIds;
  const positions = ids.map((id) => origin(baseline, id));
  const projection = projectDesignComponents(native);
  const target = new Map(ids.map((id) => [id, { ...origin(baseline, id) }]));
  if (args.edit.kind === "align") {
    const { axis, edge } = args.edit;
    const axisSize = axis === "x" ? "width" : "height";
    const min = Math.min(...positions.map((box) => box[axis]));
    const max = Math.max(...positions.map((box) => box[axis] + box[axisSize]));
    const fraction = edge === "start" ? 0 : edge === "center" ? 0.5 : 1;
    for (const [id, box] of target) {
      if (
        args.keepFlow &&
        !board.elements.find((layer) => layer.id === id)?.placement
      )
        continue;
      box[axis] = min + (max - min) * fraction - box[axisSize] * fraction;
    }
  }
  if (
    args.edit.kind === "align" &&
    ids.every((id) => stable(origin(baseline, id), target.get(id)))
  )
    throw new Error("The selected layers are already aligned.");
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  const style = document.createElement("style");
  style.textContent = DESIGN_SURFACE_CSS + DESIGN_HYBRID_CSS;
  const host = document.createElement("div");
  host.inert = true;
  host.setAttribute("aria-hidden", "true");
  Object.assign(host.style, {
    position: "fixed",
    left: "-15000px",
    top: "0",
    width: `${size.width}px`,
    visibility: "hidden",
    pointerEvents: "none",
  });
  host.style.setProperty(
    "--oa-board-gap",
    `${args.source.fields["token.spacing"].value}px`,
  );
  host.style.setProperty(
    "--oa-board-corner",
    `${args.source.fields["component.button.corner"].value}px`,
  );
  host.append(style);
  const mount = document.createElement("div");
  host.append(mount);
  document.body.append(host);
  const root = createRoot(mount);
  const stage = async (edit: DesignMeasuredEdit) => {
    const candidate = materialize(native, board, edit, args.scopeRoot);
    const projected = projectDesignComponents(candidate.native);
    const visual = {
      ...candidate.board,
      elements: projected.board(board.id).map(({ layer }) => layer),
    };
    flushSync(() =>
      root.render(
        <ArtboardContent
          artboard={visual}
          height={size.height}
          elements={candidate.native.elements}
          appearance={candidate.native.appearance}
          projection={projected}
          styles={native.styles}
          version={version}
          artifactId={artifactId}
          imageVersion={imageVersion}
          imageBase={imageBase}
          onSelect={() => {}}
          onOpenArtboard={() => {}}
        />,
      ),
    );
    await Promise.race([
      cancelled,
      Promise.allSettled(
        Array.from(host.querySelectorAll("img"), (image) => image.decode()),
      ),
    ]);
    return { ...candidate, boxes: readBoxes(mount, candidate.board, 1) };
  };
  try {
    await Promise.race([document.fonts.ready, cancelled]);
    const variants =
      args.fallback || (args.edit.kind === "align" && !args.keepFlow)
        ? [false, true]
        : [false];
    for (const convert of variants) {
      const edit = structuredClone(args.edit);
      const group = edit.kind === "group" ? edit : undefined;
      const wrapFree = group && (convert || !!group.wrapper.placement);
      let groupX = Math.min(...positions.map(({ x }) => x));
      let groupY = Math.min(...positions.map(({ y }) => y));
      if (group && wrapFree) {
        group.wrapper.placement = { mode: "free", x: 0, y: 0 };
        group.wrapper.appearance = {
          width: Math.min(
            4096,
            Math.max(
              1,
              Math.ceil(
                Math.max(...positions.map((box) => box.x + box.width)) - groupX,
              ),
            ),
          ),
          height: Math.min(
            4096,
            Math.max(
              1,
              Math.ceil(
                Math.max(...positions.map((box) => box.y + box.height)) -
                  groupY,
              ),
            ),
          ),
          widthMode: "fixed",
          heightMode: "fixed",
          padding: 0,
          gap: 0,
        };
      }
      for (const id of ids) {
        const layer = board.elements.find((layer) => layer.id === id);
        const patch: DesignMeasuredPatch = edit.patches[id];
        const moves =
          edit.kind === "align" &&
          !stable(origin(baseline, id), target.get(id));
        if (layer?.placement || wrapFree || convert || moves) {
          patch.placement = layer?.placement ?? { mode: "free", x: 0, y: 0 };
          const look =
            projection.layer(id)?.appearance ??
            resolveDesignAppearance(
              native.appearance?.[id]?.value,
              native.styles?.value,
            );
          for (const axis of ["width", "height"] as const) {
            const mode = look?.[`${axis}Mode`];
            if (
              mode === "fill" ||
              (mode === "fixed" && look?.[axis] === undefined)
            )
              patch[axis] = pixels(origin(baseline, id)[axis]);
          }
        }
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const candidate = await stage(edit);
        const removed = edit.kind === "ungroup" ? edit.wrapperId : undefined;
        const selected = new Set(ids);
        const rearranged = board.elements.some(
          ({ id, parentId }) =>
            id !== removed &&
            !selected.has(id) &&
            !selected.has(parentId ?? "") &&
            !stable(origin(baseline, id), candidate.boxes.get(id)),
        );
        const aligned = ids.every((id) =>
          stable(target.get(id) as Box, candidate.boxes.get(id)),
        );
        const flowGroup = group && !wrapFree;
        if (aligned && (!flowGroup || !rearranged)) {
          return {
            edit,
            board: candidate.board,
            native: candidate.native,
            rearranged,
            freeFallback: !!wrapFree || (edit.kind === "ungroup" && convert),
            convertedFlow: board.elements.some(
              (layer) =>
                !layer.placement && !!edit.patches[layer.id]?.placement,
            ),
          };
        }
        if (flowGroup || attempt === 2) break;
        let groupShiftX = 0;
        let groupShiftY = 0;
        if (group?.wrapper.placement) {
          const wrapper = candidate.board.elements.find(
            ({ id }) => id === group.wrapper.id,
          );
          const parent = origin(candidate.boxes, wrapper?.parentId);
          const current = origin(candidate.boxes, group.wrapper.id);
          const representableOrigin = (
            axis: "x" | "y",
            desired: number,
            parentEdge: number,
          ) => {
            const low = Math.max(
              parentEdge - DESIGN_POSITION_LIMIT,
              ...positions.map((box) => box[axis] - DESIGN_POSITION_LIMIT),
            );
            const high = Math.min(
              parentEdge + DESIGN_POSITION_LIMIT,
              ...positions.map((box) => box[axis] + DESIGN_POSITION_LIMIT),
            );
            if (low > high)
              throw new Error(
                "The group spans more than representable local coordinates.",
              );
            return Math.min(high, Math.max(low, desired));
          };
          groupX = representableOrigin("x", groupX, parent.paddingX);
          groupY = representableOrigin("y", groupY, parent.paddingY);
          const x = coordinate(groupX - parent.paddingX),
            y = coordinate(groupY - parent.paddingY);
          groupShiftX = parent.paddingX + x - current.x;
          groupShiftY = parent.paddingY + y - current.y;
          group.wrapper.placement = { mode: "free", x, y };
        }
        for (const layer of candidate.board.elements) {
          const desired = target.get(layer.id);
          const patch = edit.patches[layer.id];
          if (!desired || !patch?.placement) continue;
          const parent = origin(candidate.boxes, layer.parentId);
          const member = origin(candidate.boxes, layer.id);
          patch.placement = {
            mode: "free",
            x: coordinate(desired.x - parent.paddingX - groupShiftX),
            y: coordinate(desired.y - parent.paddingY - groupShiftY),
          };
          for (const axis of ["width", "height"] as const)
            if (!close(desired[axis], member[axis]))
              patch[axis] = pixels(desired[axis]);
        }
      }
    }
    throw new Error(
      "No preview could preserve the layer geometry within one pixel. No changes were saved.",
    );
  } finally {
    signal.removeEventListener("abort", abort);
    root.unmount();
    host.remove();
  }
}
