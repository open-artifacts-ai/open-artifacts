import {
  DESIGN_POSITION_LIMIT,
  DESIGN_SURFACE_CSS,
  type DesignApplySchema,
  DesignCommitSchema,
  type DesignElementKind,
  type DesignLayout,
  DesignSnapshotSchema,
  type DesignSource,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designPath,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { MessageSquarePlus, MoveDiagonal } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import type { z } from "zod";
import { api } from "../api/client";
import { ArtboardContent } from "./ArtboardContent";
import type { CommentsApi } from "./comments/useComments";
import { DesignCanvasToolbar } from "./DesignCanvasToolbar";
import { DesignLayers } from "./DesignLayers";
import { DesignPageDialog } from "./DesignPageDialog";
import {
  type Artboard,
  type ArtboardRect,
  type ArtboardSize,
  artboardRects,
  type Camera,
  type CanvasDrag,
  clampPosition,
  dragPoint,
  dragSize,
  fitArtboards,
  orderLayers,
  type Point,
  startDrag,
} from "./designGeometry";
import { SANDBOX } from "./frame";

export function useDesignSnapshot(
  id: string,
  version: number,
  enabled = true,
  keepPrevious = false,
) {
  return useQuery({
    queryKey: ["design", id, version],
    queryFn: ({ signal }) =>
      api.get(
        `${designPath(id)}?version=${version}`,
        DesignSnapshotSchema,
        signal,
      ),
    enabled,
    placeholderData: keepPrevious ? keepPreviousData : undefined,
  });
}

export type DesignSelection = {
  page?: string;
  element?: string;
  artboard?: string;
  focus?: boolean;
  replaceImage?: string;
};

export function DesignCanvas({
  id,
  onCommit,
  onCanvasSaved,
  source,
  native,
  imageBase,
  selection,
  onSelect,
  editable,
  properties,
  comments,
  version,
}: {
  id: string;
  onCommit: () => void;
  onCanvasSaved: (saved: z.infer<typeof DesignCommitSchema>) => void;
  source: DesignSource;
  native: NonNullable<DesignSource["native"]>;
  imageBase?: string;
  selection: DesignSelection;
  onSelect: (selection: DesignSelection) => void;
  editable: boolean;
  properties?: { open: boolean; onClick: () => void };
  comments: CommentsApi;
  version: number;
}) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<{
    layout: DesignLayout;
    until?: number;
  }>();
  const [geometryDraft, setGeometryDraft] = useState<{
    id: string;
    change: Pick<Artboard, "position" | "size">;
  }>();
  const writeLock = useRef(false);
  const [error, setError] = useState("");
  const pages =
    pending && (pending.until === undefined || pending.until > version)
      ? pending.layout
      : native.layout.value;
  const selectedPage =
    (selection.element || selection.artboard) &&
    pages.find(({ boards }) =>
      boards.some(
        ({ id, elements }) =>
          id === selection.artboard ||
          elements.some((item) => item.id === selection.element),
      ),
    );
  const page =
    selectedPage || pages.find(({ id }) => id === selection.page) || pages[0];
  const element = page?.boards
    .flatMap(({ elements }) => elements)
    .find(({ id }) => id === selection.element);
  const label = element && native.elements[element.id]?.value;
  const canvas = useRef<HTMLDivElement>(null);
  const [camera, setCamera] = useState<Camera>();
  const [hand, setHand] = useState(false);
  const [clippedSelection, setClippedSelection] = useState<string>();
  const [preview, setPreview] = useState<{
    id: string;
    position?: Point;
    size?: ArtboardSize;
  }>();
  const drag = useRef<CanvasDrag>(undefined);
  const moveBase = useRef<string>(undefined);
  const suppressClick = useRef(false);
  const artboards = page?.boards ?? [];
  const rects = artboardRects(artboards);
  const viewport =
    camera ??
    (canvas.current
      ? fitArtboards(canvas.current, rects)
      : { x: 32, y: 48, scale: 1 });
  const selectedArtboard =
    selection.artboard ??
    artboards.find((artboard) =>
      artboard.elements.some((item) => item.id === selection.element),
    )?.id;

  const selectedBoardName = artboards.find(
    ({ id }) => id === selectedArtboard,
  )?.name;
  const selectionPath = [];
  const selectedLayers = artboards.find(
    ({ id }) => id === selectedArtboard,
  )?.elements;
  for (let layer = element; layer; ) {
    selectionPath.unshift(native.elements[layer.id]?.value ?? layer.kind);
    const parentId = layer.parentId;
    layer = parentId
      ? selectedLayers?.find(({ id }) => id === parentId)
      : undefined;
  }
  if (selectedBoardName && element) selectionPath.unshift(selectedBoardName);

  // Keep an automatic overview centered as the viewport or visible layout changes.
  const [, resize] = useState(0);
  useEffect(() => {
    if (!canvas.current) return;
    const observer = new ResizeObserver(() => resize((value) => value + 1));
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, []);
  // A comment can locate the same element again after the reader pans away.
  // biome-ignore lint/correctness/useExhaustiveDependencies: selection identifies each locate request
  useEffect(() => {
    if (!selection.focus) return;
    const index = artboards.findIndex(
      (artboard) => artboard.id === selectedArtboard,
    );
    if (index >= 0 && canvas.current) {
      setCamera(fitArtboards(canvas.current, [rects[index]]));
    }
  }, [selection]);

  const saveLayout = async (
    layout: DesignLayout,
    extra: z.infer<typeof DesignApplySchema>["changes"] = [],
  ) => {
    if (!editable || writeLock.current || (pending?.until ?? 0) > version)
      return false;
    writeLock.current = true;
    setError("");
    setPending({ layout });
    const path = designPath(id);
    try {
      const saved = await api.send(
        "POST",
        path,
        {
          requestId: crypto.randomUUID(),
          baseVersion: version,
          changes: [
            {
              field: "layout",
              revision: native.layout.revision,
              value: layout,
            },
            ...extra,
          ],
        },
        DesignCommitSchema,
      );
      setPending({ layout, until: saved.version });
      onCanvasSaved(saved);
      onCommit();
      return true;
    } catch (failure) {
      setPending(undefined);
      setError(
        failure instanceof Error
          ? failure.message
          : "Couldn't save the Canvas.",
      );
      void queryClient.invalidateQueries({ queryKey: ["design", id] });
      onCommit();
      return false;
    } finally {
      writeLock.current = false;
    }
  };
  const saving =
    pending !== undefined &&
    (pending.until === undefined || pending.until > version);
  const updateArtboard = async (
    id: string,
    change: Pick<Artboard, "position" | "size">,
  ) => {
    if (!pages.some(({ boards }) => boards.some((board) => board.id === id))) {
      setError(
        "This Artboard was removed. Discard the retained position or size.",
      );
      return;
    }
    const saved = await saveLayout(
      pages.map((entry) => ({
        ...entry,
        boards: entry.boards.map((artboard) =>
          artboard.id === id ? { ...artboard, ...change } : artboard,
        ),
      })),
    );
    if (saved) {
      setGeometryDraft(undefined);
      setPreview(undefined);
    } else {
      setGeometryDraft({ id, change });
      setPreview({ id, ...change });
    }
  };
  const addArtboard = async (device: Artboard["device"]) => {
    const current = page ?? {
      id: crypto.randomUUID(),
      name: "Page 1",
      boards: [],
    };
    const right = Math.max(0, ...rects.map(({ x, width }) => x + width + 64));
    const bottom = Math.max(
      0,
      ...rects.map(({ y, height }) => y + height + 64),
    );
    const position =
      right <= DESIGN_POSITION_LIMIT
        ? { x: right, y: 0 }
        : { x: 0, y: clampPosition(bottom) };
    const artboard: Artboard = {
      id: crypto.randomUUID(),
      device,
      mode: "authoring",
      background: "transparent",
      name: `${device === "desktop" ? "Desktop" : "Mobile"} Artboard ${current.boards.length + 1}`,
      position,
      elements: [],
    };
    const next = { ...current, boards: [...current.boards, artboard] };
    if (
      await saveLayout(
        page
          ? pages.map((entry) => (entry.id === page.id ? next : entry))
          : [next],
      )
    ) {
      setCamera(undefined);
      onSelect({ page: next.id, artboard: artboard.id });
    }
  };
  const activeArtboard =
    artboards.find(({ id }) => id === selectedArtboard) ??
    (artboards.length === 1 ? artboards[0] : undefined);
  const selectionBoard = artboards.find(({ id }) => id === selectedArtboard);
  const elementCount = pages
    .flatMap(({ boards }) => boards)
    .reduce((count, board) => count + board.elements.length, 0);
  const boardLimit =
    pages.reduce((count, entry) => count + entry.boards.length, 0) >= 12;
  const duplicateArtboard = async () => {
    if (!page || !selectionBoard) return;
    const source = selectionBoard;
    const ids = new Map(
      source.elements.map(({ id }) => [id, crypto.randomUUID()]),
    );
    const boardId = crypto.randomUUID();
    const right = Math.max(0, ...rects.map(({ x, width }) => x + width + 64));
    const bottom = Math.max(
      0,
      ...rects.map(({ y, height }) => y + height + 64),
    );
    const copy: Artboard = {
      ...source,
      id: boardId,
      name: `${Array.from(source.name).slice(0, 155).join("")} copy`,
      position:
        right <= DESIGN_POSITION_LIMIT
          ? { x: right, y: 0 }
          : { x: 0, y: clampPosition(bottom) },
      elements: source.elements.map((layer) => ({
        ...layer,
        id: ids.get(layer.id) ?? layer.id,
        ...(layer.parentId && { parentId: ids.get(layer.parentId) }),
        ...(layer.targetBoardId === source.id && { targetBoardId: boardId }),
      })),
    };
    const changes: z.infer<typeof DesignApplySchema>["changes"] = [];
    for (const [original, cloned] of ids) {
      changes.push({
        field: designElementField(cloned),
        revision: null,
        value: native.elements[original]?.value ?? "Layer",
      });
      const appearance = native.appearance?.[original]?.value;
      if (appearance)
        changes.push({
          field: designAppearanceField(cloned),
          revision: null,
          value: appearance,
        });
    }
    if (
      await saveLayout(
        pages.map((entry) =>
          entry.id === page.id
            ? { ...entry, boards: [...entry.boards, copy] }
            : entry,
        ),
        changes,
      )
    ) {
      onSelect({ page: page.id, artboard: copy.id, focus: true });
    }
  };
  const deleteArtboard = async () => {
    if (!page || !selectionBoard) return false;
    const target = selectionBoard.id;
    const changes: z.infer<typeof DesignApplySchema>["changes"] = [];
    for (const { id } of selectionBoard.elements) {
      const label = native.elements[id];
      const appearance = native.appearance?.[id];
      if (label)
        changes.push({
          field: designElementField(id),
          revision: label.revision,
          value: null,
        });
      if (appearance?.value)
        changes.push({
          field: designAppearanceField(id),
          revision: appearance.revision,
          value: null,
        });
    }
    const saved = await saveLayout(
      pages.map((entry) => ({
        ...entry,
        boards: entry.boards
          .filter(({ id }) => id !== target)
          .map((board) => {
            if (
              !board.elements.some(
                ({ targetBoardId }) => targetBoardId === target,
              )
            )
              return board;
            return {
              ...board,
              elements: board.elements.map((layer) =>
                layer.targetBoardId === target
                  ? { ...layer, targetBoardId: undefined }
                  : layer,
              ),
            };
          }),
      })),
      changes,
    );
    if (saved) {
      const index = artboards.findIndex(({ id }) => id === target);
      const next = artboards[index + 1] ?? artboards[index - 1];
      onSelect({ page: page.id, artboard: next?.id, focus: !!next });
    }
    return saved;
  };
  const layersArtboard = activeArtboard ?? artboards[0];
  const saveElements = (
    board: Artboard,
    elements: Artboard["elements"],
    extra?: z.infer<typeof DesignApplySchema>["changes"],
  ) =>
    saveLayout(
      pages.map((entry) => ({
        ...entry,
        boards: entry.boards.map((item) =>
          item.id === board.id ? { ...item, elements } : item,
        ),
      })),
      extra,
    );
  const changeParent = (parentId?: string) => {
    if (!activeArtboard || !element) return;
    void saveElements(
      activeArtboard,
      orderLayers(
        activeArtboard.elements.map((item) =>
          item.id === element.id ? { ...item, parentId } : item,
        ),
      ),
    );
  };
  const moveLayer = (direction: -1 | 1) => {
    if (!activeArtboard || !element) return;
    const next = [...activeArtboard.elements];
    const siblings = next.filter((item) => item.parentId === element.parentId);
    const adjacent = siblings[siblings.indexOf(element) + direction];
    if (!adjacent) return;
    const from = next.indexOf(element);
    const to = next.indexOf(adjacent);
    [next[from], next[to]] = [next[to], next[from]];
    void saveElements(activeArtboard, orderLayers(next));
  };
  const copiedLayers =
    element && activeArtboard
      ? [element, ...orderLayers(activeArtboard.elements, element.id)]
      : [];
  const duplicateLayer = async () => {
    if (!activeArtboard || !element || elementCount + copiedLayers.length > 96)
      return;
    const ids = new Map(
      copiedLayers.map(({ id }) => [id, crypto.randomUUID()]),
    );
    const copies = copiedLayers.map((layer) => ({
      ...layer,
      id: ids.get(layer.id) ?? layer.id,
      parentId: ids.get(layer.parentId ?? "") ?? layer.parentId,
    }));
    const changes: z.infer<typeof DesignApplySchema>["changes"] = [];
    for (const layer of copiedLayers) {
      const cloned = ids.get(layer.id) ?? layer.id;
      changes.push({
        field: designElementField(cloned),
        revision: null,
        value: native.elements[layer.id]?.value ?? "Layer",
      });
      const appearance = native.appearance?.[layer.id]?.value;
      if (appearance)
        changes.push({
          field: designAppearanceField(cloned),
          revision: null,
          value: appearance,
        });
    }
    const layers = [...activeArtboard.elements];
    const last = copiedLayers[copiedLayers.length - 1];
    layers.splice(
      layers.findIndex(({ id }) => id === last.id) + 1,
      0,
      ...copies,
    );
    if (await saveElements(activeArtboard, orderLayers(layers), changes))
      onSelect({ page: page?.id, element: copies[0].id, focus: true });
  };
  const removeLayer = async () => {
    if (!activeArtboard || !element) return false;
    const removed = new Set(copiedLayers.map(({ id }) => id));
    const changes: z.infer<typeof DesignApplySchema>["changes"] = [];
    for (const id of removed) {
      changes.push(
        {
          field: designElementField(id),
          revision: native.elements[id].revision,
          value: null,
        },
        {
          field: designAppearanceField(id),
          revision: native.appearance?.[id]?.revision ?? null,
          value: null,
        },
      );
    }
    if (
      await saveElements(
        activeArtboard,
        activeArtboard.elements.filter(({ id }) => !removed.has(id)),
        changes,
      )
    ) {
      onSelect({ page: page?.id, artboard: activeArtboard.id });
      return true;
    }
    return false;
  };
  const addElement = async (kind: DesignElementKind) => {
    if (!activeArtboard) return;
    const id = crypto.randomUUID();
    const parentId =
      element?.kind === "container" ? element.id : element?.parentId;
    const labels = {
      heading: "Heading",
      text: "Text",
      button: "Button",
      input: "Input",
      rectangle: "Rectangle",
      ellipse: "Ellipse",
      container: "Container",
      image: "Image",
    };
    if (
      await saveElements(
        activeArtboard,
        [...activeArtboard.elements, { id, kind, parentId }],
        [
          {
            field: designElementField(id),
            revision: null,
            value: labels[kind],
          },
          { field: designAppearanceField(id), revision: null, value: {} },
        ],
      )
    )
      onSelect({ page: page?.id, element: id });
  };
  const zoom = (factor: number, center?: Point) => {
    const node = canvas.current;
    if (!node) return;
    setCamera((previous) => {
      const view = previous ?? fitArtboards(node, rects);
      const scale = Math.min(
        2,
        Math.max(Math.min(0.08, view.scale), view.scale * factor),
      );
      const pivot = center ?? {
        x: node.clientWidth / 2,
        y: node.clientHeight / 2,
      };
      return {
        x: pivot.x - ((pivot.x - view.x) * scale) / view.scale,
        y: pivot.y - ((pivot.y - view.y) * scale) / view.scale,
        scale,
      };
    });
  };
  // React's wheel listener is passive. Keep the gesture inside the Canvas.
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      if (drag.current) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        const bounds = node.getBoundingClientRect();
        zoom(Math.exp(-event.deltaY * 0.01), {
          x: event.clientX - bounds.left,
          y: event.clientY - bounds.top,
        });
      } else {
        setCamera((previous) => {
          const view = previous ?? fitArtboards(node, rects);
          const unit =
            event.deltaMode === 1
              ? 16
              : event.deltaMode === 2
                ? node.clientHeight
                : 1;
          return {
            ...view,
            x: view.x - event.deltaX * unit,
            y: view.y - event.deltaY * unit,
          };
        });
      }
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  });
  const updateDrag = (event: PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    if (
      Math.hypot(
        event.clientX - active.start.x,
        event.clientY - active.start.y,
      ) < 4 &&
      !suppressClick.current
    )
      return;
    suppressClick.current = true;
    const pos = dragPoint(event, active);
    if (active.artboard && active.resize) {
      setPreview({ id: active.artboard, size: dragSize(pos, active.resize) });
    } else if (active.artboard) {
      setPreview({
        id: active.artboard,
        position: { x: clampPosition(pos.x), y: clampPosition(pos.y) },
      });
    } else {
      setCamera({ ...pos, scale: active.cameraScale });
    }
  };
  const finishDrag = (event: PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    drag.current = undefined;
    setPreview(undefined);
    if (
      event.type !== "pointerup" ||
      !active.artboard ||
      !suppressClick.current
    )
      return;
    if (moveBase.current !== native.layout.revision) {
      setError("The Canvas changed during this edit. Drag the Artboard again.");
      return;
    }
    const pos = dragPoint(event, active);
    if (active.resize) {
      const size = dragSize(pos, active.resize);
      if (
        size.width !== active.resize.width ||
        size.height !== active.resize.height
      ) {
        setCamera(viewport);
        updateArtboard(active.artboard, { size });
      }
      return;
    }
    const position = { x: clampPosition(pos.x), y: clampPosition(pos.y) };
    if (position.x !== active.origin.x || position.y !== active.origin.y) {
      // Freeze the overview camera so moving an Artboard doesn't recenter the drop.
      setCamera(viewport);
      updateArtboard(active.artboard, { position });
    }
  };
  const pan = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    suppressClick.current = false;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const touchContent =
      event.pointerType === "touch" &&
      !!target.closest("[data-artboard-content]");
    if (
      !hand &&
      !touchContent &&
      !target.hasAttribute("data-canvas-pan-surface")
    )
      return;
    // Keep touch implicit capture on the original element so taps still select.
    drag.current = startDrag(
      event,
      viewport,
      viewport.scale,
      undefined,
      undefined,
      !touchContent,
    );
  };
  const nudgeArtboard = (
    event: KeyboardEvent<HTMLButtonElement>,
    id: string,
    rect: ArtboardRect,
    resize = false,
  ) => {
    if (!editable || saving) return;
    const step = event.shiftKey ? 32 : 8;
    const offset = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }[event.key];
    if (!offset) return;
    event.preventDefault();
    setCamera(viewport);
    const [x, y] = offset;
    updateArtboard(
      id,
      resize
        ? { size: dragSize({ x, y }, rect) }
        : {
            position: {
              x: clampPosition(rect.x + x),
              y: clampPosition(rect.y + y),
            },
          },
    );
  };
  const beginArtboardDrag = (
    event: PointerEvent<HTMLButtonElement>,
    artboardId: string,
    rect: ArtboardRect,
    resize = false,
  ) => {
    suppressClick.current = false;
    if (!editable || saving || !event.isPrimary || event.button !== 0) return;
    moveBase.current = native.layout.revision;
    drag.current = startDrag(
      event,
      resize ? { x: 0, y: 0 } : rect,
      viewport.scale,
      artboardId,
      resize ? rect : undefined,
    );
  };
  const onPositions = comments.onPositions;
  useEffect(() => {
    onPositions(
      comments.threads.flatMap(({ id, anchor }) =>
        anchor.kind === "text" && anchor.elementId
          ? [
              {
                id,
                top: null,
                state:
                  native.elements[anchor.elementId]?.value == null
                    ? ("orphan" as const)
                    : native.elements[anchor.elementId]?.value === anchor.exact
                      ? ("exact" as const)
                      : ("partial" as const),
              },
            ]
          : [],
      ),
    );
  }, [comments.threads, onPositions, native.elements]);
  const style = {
    "--oa-board-gap": `${source.fields["token.spacing"].value}px`,
    "--oa-board-corner": `${source.fields["component.button.corner"].value}px`,
  } as CSSProperties;

  return (
    <div className="absolute inset-0 flex flex-col bg-muted/40" style={style}>
      <div className="border-b border-border bg-background px-4 py-2">
        <div className="flex flex-wrap gap-1">
          <nav className="flex flex-wrap gap-1" aria-label="Design pages">
            {pages.map(({ id, name }) => (
              <Button
                key={id}
                size="sm"
                className="max-w-full min-w-0"
                variant={id === page?.id ? "secondary" : "ghost"}
                aria-current={id === page?.id ? "page" : undefined}
                onClick={() => {
                  setCamera(undefined);
                  onSelect({ page: id });
                }}
              >
                <span className="truncate">{name}</span>
              </Button>
            ))}
          </nav>
          {editable && (
            <>
              <DesignPageDialog
                disabled={saving || pages.length >= 12}
                save={async (name) => {
                  const next = { id: crypto.randomUUID(), name, boards: [] };
                  if (!(await saveLayout([...pages, next]))) return false;
                  setCamera(undefined);
                  onSelect({ page: next.id });
                  return true;
                }}
              />
              {page && (
                <DesignPageDialog
                  name={page.name}
                  disabled={saving}
                  save={async (name) =>
                    saveLayout(
                      pages.map((entry) =>
                        entry.id === page.id ? { ...entry, name } : entry,
                      ),
                    )
                  }
                />
              )}
            </>
          )}
        </div>
        <DesignCanvasToolbar
          artboards={artboards}
          selectedArtboard={selectedArtboard}
          onFocusArtboard={(id) =>
            onSelect({ page: page?.id, artboard: id, focus: true })
          }
          addArtboard={editable ? addArtboard : undefined}
          addDisabled={saving || boardLimit}
          duplicateArtboard={
            editable && artboards.length ? duplicateArtboard : undefined
          }
          deleteArtboard={
            editable && artboards.length
              ? {
                  name: selectionBoard?.name ?? "Artboard",
                  remove: deleteArtboard,
                  disabled: saving || !selectionBoard,
                }
              : undefined
          }
          duplicateDisabled={
            !selectionBoard ||
            saving ||
            boardLimit ||
            elementCount + (selectionBoard?.elements.length ?? 0) > 96
          }
          artboardPreview={
            selectionBoard && imageBase && !saving
              ? {
                  title: selectionBoard.name,
                  url: new URL(designBoardPath(selectionBoard.id), imageBase)
                    .href,
                  sandbox: SANDBOX,
                }
              : undefined
          }
          addElement={editable ? addElement : undefined}
          addElementDisabled={
            !activeArtboard ||
            saving ||
            pages
              .flatMap(({ boards }) => boards)
              .reduce((count, board) => count + board.elements.length, 0) >= 96
          }
          layers={
            layersArtboard && (
              <DesignLayers
                board={layersArtboard}
                labels={native.elements}
                selected={element}
                select={(id) => {
                  setHand(false);
                  onSelect({ page: page?.id, element: id, focus: true });
                }}
                changeParent={editable && !saving ? changeParent : undefined}
                duplicate={
                  elementCount + copiedLayers.length <= 96
                    ? () => void duplicateLayer()
                    : undefined
                }
                move={moveLayer}
                remove={removeLayer}
              />
            )
          }
          hand={hand}
          setHand={setHand}
          scale={viewport.scale}
          zoom={zoom}
          onFit={() => {
            setCamera(undefined);
            onSelect({ page: page?.id });
          }}
        />
        <div className="mt-1 flex h-10 min-w-0 items-center gap-2 border-t border-border">
          <p
            className="min-w-0 flex-1 truncate text-sm"
            aria-live="polite"
            title={
              selectionPath.length
                ? selectionPath.join(" / ")
                : selectedBoardName
            }
          >
            {label ? (
              <>
                <span className="capitalize text-muted-foreground">
                  {element?.kind}
                </span>{" "}
                · {selectionPath.join(" / ")}
                {clippedSelection === element?.id && clippedSelection && (
                  <span className="text-muted-foreground">
                    {" "}
                    · Outside Artboard
                  </span>
                )}
              </>
            ) : selectedBoardName ? (
              <>
                <span className="text-muted-foreground">Artboard</span> ·{" "}
                {selectedBoardName}
              </>
            ) : (
              <span className="text-muted-foreground">No selection</span>
            )}
          </p>
          {saving && (
            <span
              role="status"
              className="shrink-0 text-xs text-muted-foreground"
            >
              Saving Canvas…
            </span>
          )}
          {element && label && comments.enabled && comments.canComment && (
            <Button
              size="sm"
              variant="ghost"
              className="shrink-0"
              aria-label="Comment on element"
              onClick={() =>
                comments.onSelect(
                  {
                    kind: "text",
                    exact: label,
                    prefix: "",
                    suffix: "",
                    elementId: element.id,
                  },
                  version,
                )
              }
            >
              <MessageSquarePlus aria-hidden="true" />
              Comment
            </Button>
          )}
          {properties && (
            <Button
              size="sm"
              variant={properties.open ? "secondary" : "outline"}
              aria-expanded={properties.open}
              onClick={properties.onClick}
            >
              Properties
            </Button>
          )}
        </div>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden bg-muted/40">
        {(error || geometryDraft) && (
          <div
            role="alert"
            className="absolute inset-x-2 top-2 z-30 rounded-md border border-border bg-background p-2 text-sm"
          >
            <p className="text-destructive">
              {error || "Unsaved Artboard position or size."}
            </p>
            {geometryDraft && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={saving}
                  onClick={() =>
                    void updateArtboard(geometryDraft.id, geometryDraft.change)
                  }
                >
                  Retry position or size
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setGeometryDraft(undefined);
                    setPreview(undefined);
                    setError("");
                  }}
                >
                  Discard change
                </Button>
              </div>
            )}
          </div>
        )}
        <section
          ref={canvas}
          aria-label="Canvas"
          className={`absolute inset-0 touch-none overflow-clip bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] bg-[length:16px_16px] ${hand ? "cursor-grab" : ""}`}
          onClickCapture={(event) => {
            if (event.detail && suppressClick.current) event.stopPropagation();
          }}
          onFocusCapture={(event) => {
            const target = event.target;
            if (
              !(target instanceof HTMLElement) ||
              !target.matches(":focus-visible")
            )
              return;
            const section = target.closest("[data-artboard-position]");
            const index = artboards.findIndex(
              ({ id }) => section?.id === `board-${id}`,
            );
            if (index < 0) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            const item = target.getBoundingClientRect();
            if (
              item.right <= bounds.left ||
              item.left >= bounds.right ||
              item.bottom <= bounds.top ||
              item.top >= bounds.bottom
            ) {
              setCamera(fitArtboards(event.currentTarget, [rects[index]]));
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.defaultPrevented) {
              if (hand) setHand(false);
              else if (element || selectedBoardName)
                onSelect({ page: page?.id });
              else return;
              event.preventDefault();
            }
          }}
          onPointerDown={pan}
          onPointerMove={updateDrag}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
        >
          {artboards.some(({ background }) => background !== undefined) && (
            <style>{DESIGN_SURFACE_CSS}</style>
          )}
          {!artboards.length && (
            <p className="pointer-events-none absolute left-6 top-6 text-sm text-muted-foreground">
              {page ? "No Artboards on this page." : "No pages yet."}
            </p>
          )}
          <div
            data-canvas-pan-surface
            className="absolute inset-0 touch-none"
          />
          <div
            className="pointer-events-none absolute left-0 top-0 origin-top-left"
            style={{
              transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
            }}
          >
            {artboards.map((artboard, index) => {
              const rect = rects[index];
              const transient =
                preview?.id === artboard.id ? preview : undefined;
              const position = transient?.position ?? rect;
              const size = transient?.size ?? rect;
              return (
                <section
                  key={artboard.id}
                  id={`board-${artboard.id}`}
                  aria-label={artboard.name}
                  data-artboard-position={`${rect.x},${rect.y}`}
                  data-artboard-size={`${rect.width},${rect.height}`}
                  className={`absolute ${hand ? "" : "pointer-events-auto"} ${transient ? "z-20" : selectedArtboard === artboard.id ? "z-10" : ""}`}
                  style={{
                    left: position.x,
                    top: position.y,
                    width: size.width,
                  }}
                >
                  <Button
                    size="sm"
                    variant={
                      selectedArtboard === artboard.id ? "secondary" : "ghost"
                    }
                    className={`absolute bottom-full mb-1 max-w-full touch-none select-none justify-start ${editable ? "cursor-grab active:cursor-grabbing" : ""}`}
                    style={{
                      height: Math.max(40, 32 / viewport.scale),
                      fontSize: Math.max(14, 11 / viewport.scale),
                    }}
                    data-artboard-select=""
                    aria-pressed={selection.artboard === artboard.id}
                    onPointerDown={(event) =>
                      beginArtboardDrag(event, artboard.id, rect)
                    }
                    onClick={(event) => {
                      if (event.detail === 0 || !suppressClick.current)
                        onSelect({ page: page?.id, artboard: artboard.id });
                    }}
                    onKeyDown={(event) =>
                      nudgeArtboard(event, artboard.id, rect)
                    }
                  >
                    <span className="truncate">{artboard.name}</span>
                    {viewport.scale >= 0.65 && (
                      <span className="font-normal capitalize text-muted-foreground">
                        {artboard.device}
                      </span>
                    )}
                  </Button>
                  <ArtboardContent
                    outline={
                      selectedArtboard === artboard.id
                        ? 2 / viewport.scale
                        : undefined
                    }
                    artboard={artboard}
                    height={size.height}
                    elements={native.elements}
                    appearance={native.appearance}
                    styles={native.styles}
                    imageBase={imageBase}
                    version={version}
                    selectedElement={element?.id}
                    onClippedSelection={
                      selectedArtboard === artboard.id
                        ? setClippedSelection
                        : undefined
                    }
                    onSelect={(element) =>
                      onSelect({ page: page?.id, element })
                    }
                    onReplaceImage={
                      editable && properties
                        ? (element) => {
                            onSelect({
                              page: page?.id,
                              element,
                              replaceImage: crypto.randomUUID(),
                            });
                            if (!properties.open) properties.onClick();
                          }
                        : undefined
                    }
                    onOpenArtboard={(artboardId) => {
                      const target = pages.find(({ boards }) =>
                        boards.some(({ id }) => id === artboardId),
                      );
                      if (target)
                        onSelect({
                          page: target.id,
                          artboard: artboardId,
                          focus: true,
                        });
                    }}
                  />
                  {editable && !hand && selection.artboard === artboard.id && (
                    <Button
                      size="icon"
                      variant="outline"
                      type="button"
                      aria-label={`Resize ${artboard.name}`}
                      title={`${size.width} × ${size.height}`}
                      disabled={saving}
                      className="absolute right-0 bottom-0 touch-none cursor-nwse-resize"
                      style={{
                        transform: `scale(${1 / viewport.scale})${artboard.background === undefined ? "" : " translate(50%,50%)"}`,
                        transformOrigin: "bottom right",
                      }}
                      onPointerDown={(event) =>
                        beginArtboardDrag(event, artboard.id, rect, true)
                      }
                      onKeyDown={(event) =>
                        nudgeArtboard(event, artboard.id, rect, true)
                      }
                    >
                      <MoveDiagonal />
                    </Button>
                  )}
                </section>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
