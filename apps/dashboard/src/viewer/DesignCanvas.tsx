import {
  DESIGN_HTML_ARTBOARD_MAX_BYTES,
  DESIGN_HTML_ARTBOARDS_FLAG,
  DESIGN_HTML_LIVE_FRAMES,
  DESIGN_HYBRID_CSS,
  DESIGN_POSITION_LIMIT,
  DESIGN_PRIMITIVE_MAX_BOARDS,
  DESIGN_SURFACE_CSS,
  type DesignAppearance,
  DesignAppearanceSchema,
  type DesignComponentOp,
  DesignComponentOpSchema,
  type DesignElementKind,
  type DesignFieldApply,
  type DesignHtmlPath,
  DesignLabelSchema,
  type DesignLayout,
  DesignLayoutSchema,
  type DesignMeasuredEdit,
  type DesignOrdinaryLayer,
  DesignSnapshotResponseSchema,
  type DesignSource,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designHtmlField,
  designHtmlFilePath,
  designHtmlServedPath,
  designPath,
  INLINE_EDIT_LIMITS,
  type InlineEditPatch,
  isDesignHtmlArtboard,
  projectDesignComponents,
  R,
  resolveDesignAppearance,
} from "@oa/shared";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@oa/ui/shadcn";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  File,
  Layers,
  MessageSquare,
  MessageSquarePlus,
  Move,
  MoveDiagonal,
  PanelLeftClose,
  PanelLeftOpen,
  SlidersHorizontal,
} from "lucide-react";
import {
  type CSSProperties,
  type Dispatch,
  type KeyboardEvent,
  lazy,
  type PointerEvent,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiClientError, api, requestInit } from "../api/client";
import { apiFetch } from "../api/dashboardBuild";
import { qk } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { ArtboardContent } from "./ArtboardContent";
import { useAskAgentChoice } from "./askAgentSelection";
import { type FramePosition, pinNumberOf } from "./comments/model";
import type { CommentsApi } from "./comments/useComments";
import {
  type DesignAskAnchor,
  DesignAskComposer,
  DesignAskTrigger,
} from "./DesignAskAgent";
import { DesignCanvasToolbar } from "./DesignCanvasToolbar";
import { DesignInlineEditor } from "./DesignInlineEditor";
import { DesignInstanceProperties } from "./DesignInstanceProperties";
import { DesignLayers } from "./DesignLayers";
import { DesignMainWorkspace } from "./DesignMainWorkspace";
import {
  DesignMeasuredDialog,
  type MeasuredDraft,
} from "./DesignMeasuredDialog";
import { DesignPageDialog } from "./DesignPageDialog";
import { DesignPresentStage } from "./DesignPresentStage";
import { DesignSaveErrorBar } from "./DesignSaveErrorBar";
import {
  DESIGN_ZOOM_MAX,
  DESIGN_ZOOM_MIN,
  DesignArtboardPreview,
  DesignInspect,
  DesignReviewButton,
  DesignZoom,
  designIcon,
} from "./DesignWorkspaceControls";
import { loadCameras, saveCameras } from "./designCameraStore";
import { designKeyboardCommand, runDesignCommand } from "./designCommands";
import { flowPeers, insertFlow } from "./designFlowSlots";
import {
  type Artboard,
  type ArtboardRect,
  type ArtboardSize,
  applyLayerPlacement,
  artboardRects,
  type Camera,
  type CanvasDrag,
  clampPosition,
  DESIGN_CANVAS_TOP,
  dragPoint,
  dragSize,
  fitArtboards,
  focusLayerRow,
  isLayerDrag,
  type LayerGeometry,
  type LayerPreview,
  type LayoutBase,
  layerDelta,
  layerShell,
  liveHtmlArtboards,
  measureLayer,
  orderLayers,
  type Point,
  startDrag,
} from "./designGeometry";
import {
  type InstanceContentDraft,
  type InstanceContentKey,
  instanceContentOverride,
} from "./designInstanceContent";
import {
  type MeasuredPreview,
  previewMeasuredEdit,
} from "./designMeasuredPreview";
import type { DesignSelection } from "./designSelection";
import {
  captureSnap,
  type SnapCapture,
  type SnapLine,
  snapDelta,
} from "./designSnap";
import { SANDBOX } from "./frame";
import {
  HtmlArtboardFrame,
  INLINE_TOO_LONG_MESSAGE,
} from "./HtmlArtboardFrame";
import {
  buildPropertyCommand,
  type DesignEditorState,
  isPosition,
  type Snapshot,
  updatePropertyDraft,
} from "./panels/designPropertyDraft";
import {
  type DesignCommitController,
  type DesignIntent,
  type DesignTarget,
  designIntent,
} from "./useDesignCommit";
import { useDesignFlowReorder } from "./useDesignFlowReorder";

/** The Edit source pane pulls in CodeMirror, so it loads only when opened (#4539). */
const LazyDesignHtmlSourcePane = lazy(() => import("./DesignHtmlSourcePane"));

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
        DesignSnapshotResponseSchema,
        signal,
      ),
    enabled,
    placeholderData: keepPrevious ? keepPreviousData : undefined,
  });
}

export function useDesignCameras(artifactId: string) {
  const [cameraByPage, setCameraByPage] = useState<
    Record<string, Camera | undefined>
  >(() => loadCameras(artifactId));
  useEffect(() => {
    saveCameras(artifactId, cameraByPage);
  }, [artifactId, cameraByPage]);
  return [cameraByPage, setCameraByPage] as const;
}

export function DesignCanvas({
  artifactId,
  assetVersion,
  workbenchRoot,
  commit,
  source,
  native,
  imageBase,
  imagePreviews,
  selection,
  onSelect: changeSelection,
  properties,
  propertyState,
  setPropertyState,
  definitionGeometry,
  comments,
  cameras: [cameraByPage, setCameraByPage],
  shown,
  compact,
  commentsOpen,
  commentsDialogOpen = false,
  openComments,
  version,
}: {
  artifactId: string;
  assetVersion?: number;
  workbenchRoot?: string;
  commit: DesignCommitController;
  source: DesignSource;
  native: NonNullable<DesignSource["native"]>;
  imageBase?: string;
  imagePreviews?: Readonly<Record<string, string>>;
  selection: DesignSelection;
  onSelect: (selection: DesignSelection) => void;
  properties?: (
    creatingLayer: boolean,
    shapeSize?: { id: string; width: number; height: number },
  ) => ReactNode;
  propertyState?: DesignEditorState;
  setPropertyState?: Dispatch<SetStateAction<DesignEditorState>>;
  definitionGeometry?: {
    rootId: string;
    blocked?: string;
    busy?: boolean;
    intent: (preview: MeasuredPreview) => DesignIntent;
    submit: (intent: DesignIntent) => Promise<void>;
    error?: string;
    retryable?: boolean;
    clearError: () => void;
  };
  cameras: ReturnType<typeof useDesignCameras>;
  shown: boolean;
  compact: boolean;
  commentsOpen: boolean;
  commentsDialogOpen?: boolean;
  openComments?: () => void;
  comments: CommentsApi;
  version: number;
}) {
  const [measured, setMeasured] = useState<MeasuredDraft>();
  const [alignKeepFlow, setAlignKeepFlow] = useState(true);
  const measurement = useRef<AbortController | undefined>(undefined);
  const [inline, setInline] = useState<{
    id: string;
    board: string;
    label: string;
    visible: boolean;
    base: Snapshot;
    projected?: {
      instanceId: string;
      nodeId: string;
      componentsRevision: string | null;
    };
    content?: InstanceContentDraft;
    appearance?: DesignAppearance;
    error?: string;
    intent?: DesignIntent;
    conflict?: boolean;
  }>();
  const [componentUntil, setComponentUntil] = useState(0);
  const [componentDirty, setComponentDirty] = useState(false);
  const [componentName, setComponentName] = useState<string>();
  const [editingDefinition, setEditingDefinition] = useState<string>();
  const mainOrigin = useRef<{
    page?: string;
    artboard?: string;
    ancestry: string[];
    camera: Camera;
    trigger: HTMLButtonElement;
  }>(undefined);
  const mainFocus = useRef<{ trigger: HTMLButtonElement; layerId?: string }>(
    undefined,
  );
  const [creatingLayer, setCreatingLayer] = useState(false);
  const editable = commit.mode === "current";
  const [pending, setPending] = useState<{
    layout: DesignLayout;
    appearance?: typeof native.appearance;
    until?: number;
  }>();
  const snap = useRef<SnapCapture>(undefined);
  const [snapLines, setSnapLines] = useState<SnapLine[]>([]);
  const [layerPreview, setLayerPreview] = useState<LayerPreview>();
  const [geometryAnnouncement, announceGeometry] = useState("");
  const [geometryAnchor, setGeometryAnchor] = useState<{
    left: number;
    top: number;
    right: number;
    bottom: number;
  }>();
  const [error, setError] = useState("");
  const pendingHead =
    editable &&
    pending &&
    (pending.until === undefined || pending.until > version)
      ? pending
      : undefined;
  const pages = pendingHead?.layout ?? native.layout.value;
  const projection = useMemo(
    () => (workbenchRoot ? undefined : projectDesignComponents(native)),
    [native, workbenchRoot],
  );
  const visibleLayers = (board: Artboard): DesignOrdinaryLayer[] =>
    board.elements.flatMap((raw) => {
      if (raw.kind !== "instance") return [raw];
      if (!projection) return [];
      const linked = projection.layer(raw.id);
      if (!linked) return [];
      return projection
        .board(linked.boardId)
        .filter(({ lineage }) => lineage?.instanceId === raw.id)
        .map(({ layer }) =>
          layer.id === raw.id
            ? { ...layer, parentId: raw.parentId, placement: raw.placement }
            : layer,
        );
    });
  const layerLabel = (id: string) =>
    projection?.layer(id)?.label ?? native.elements[id]?.value;
  const selectedEffective = selection.element
    ? projection?.layer(selection.element)
    : undefined;
  const lineage = selectedEffective?.lineage;
  const selectedPage =
    (selection.element || selection.artboard) &&
    pages.find(({ boards }) =>
      boards.some(
        ({ id, elements }) =>
          id === selection.artboard ||
          id === selectedEffective?.boardId ||
          elements.some((item) => item.id === selection.element),
      ),
    );
  const page =
    selectedPage || pages.find(({ id }) => id === selection.page) || pages[0];
  const authoredLayer = page?.boards
    .flatMap(({ elements }) => elements)
    .find(({ id }) => id === selection.element);
  const element = authoredLayer ?? selectedEffective?.layer;
  const projectedChild = Boolean(lineage && lineage.instanceId !== element?.id);
  const label = element && layerLabel(element.id);
  const canvas = useRef<HTMLDivElement>(null);
  const propertyIds = useId();
  const layerScroll = useRef(0);
  const propertyFocus = useRef(false);
  const keyboardDeleteTarget = useRef<HTMLElement>(undefined);
  const restoreDeleteFocus = (restore = true) => {
    const target = keyboardDeleteTarget.current;
    keyboardDeleteTarget.current = undefined;
    if (!restore || !target?.isConnected) return false;
    target.focus();
    return true;
  };
  const [confirmDelete, setConfirmDelete] = useState<"layer" | "artboard">();
  const [left, setLeft] = useState<boolean>();
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1100);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1099px)");
    const update = () => {
      setNarrow(media.matches);
      setLeft(undefined);
    };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const workspace = useRef<HTMLElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(window.innerWidth);
  useLayoutEffect(() => {
    const node = workspace.current;
    if (!node) return;
    const measure = () => setWorkspaceWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const hasProperties = !!(element || selection.artboard);
  const canExpandLayers =
    workspaceWidth >= 230 + 224 + (hasProperties ? 304 : 0);
  const leftOpen = (left ?? !narrow) && canExpandLayers;
  const [drawer, setDrawer] = useState<"layers" | "properties">();
  const drawerTrigger = useRef<HTMLElement>(null);
  const toggleLayers = (trigger: HTMLElement, expand: boolean) => {
    if (canExpandLayers) setLeft(expand);
    else {
      drawerTrigger.current = trigger;
      setDrawer("layers");
    }
  };
  const [tab, setTab] = useState<"design" | "inspect">("design");
  const [search, setSearch] = useState("");
  const cameraKey = page?.id ?? "";
  const camera = cameraByPage[cameraKey];
  const setCamera = (
    next: Camera | undefined | ((previous: Camera | undefined) => Camera),
  ) =>
    setCameraByPage((previous) => ({
      ...previous,
      [cameraKey]:
        typeof next === "function" ? next(previous[cameraKey]) : next,
    }));
  useEffect(() => {
    if ((compact && commentsOpen) || (!compact && canExpandLayers))
      setDrawer(undefined);
  }, [canExpandLayers, commentsOpen, compact]);
  const [hand, setHand] = useState(false);
  // #4540 Design review: the HTML chrome pill never outgrows the canvas pane;
  // when it would, its labels go visually hidden (names stay) instead of the
  // pill scrolling Ask Agent out of view. Its natural width is remembered
  // while labelled, so hiding them cannot flip the decision back.
  const pillRef = useRef<HTMLDivElement>(null);
  const pillNatural = useRef(0);
  const [pillTight, setPillTight] = useState(false);
  // #4540: the Pin tool places artboard-relative comment pins.
  const [pinTool, setPinTool] = useState(false);
  const [actionAnchor, setActionAnchor] = useState<Point & { fitted?: true }>();
  const selectionActions = useRef<HTMLDivElement>(null);
  const [shapeSize, setShapeSize] = useState<{
    id: string;
    width: number;
    height: number;
  }>();
  const [clippedSelection, setClippedSelection] = useState<string>();
  const [preview, setPreview] = useState<{
    id: string;
    position?: Point;
    size?: ArtboardSize;
  }>();
  const drag = useRef<CanvasDrag>(undefined);
  const updateClippedSelection = useCallback((id: string | undefined) => {
    setClippedSelection(id);
    const host = workspace.current;
    if (
      !host ||
      !id ||
      isLayerDrag(drag.current) ||
      document.activeElement?.getAttribute("data-layer-geometry-control") !== id
    )
      return;
    if (!focusLayerRow(host, id))
      canvas.current?.focus({ preventScroll: true });
  }, []);
  const moveBase = useRef<LayoutBase>(undefined);
  const suppressClick = useRef(false);
  const artboards = page?.boards ?? [];
  const rects = artboardRects(artboards);
  const designOn = useFlag("design.enabled");
  const htmlFlagOn = useFlag(DESIGN_HTML_ARTBOARDS_FLAG);
  const htmlEnabled = designOn && htmlFlagOn;
  // Phone layout (#4246): the default camera fits one board at a time. Pages
  // without an HTML board keep the existing review layout.
  const phoneFit =
    htmlEnabled && compact && artboards.some(({ kind }) => kind === "html");
  const [focusIndex, setFocusIndex] = useState(0);
  const focusAt = Math.min(focusIndex, Math.max(rects.length - 1, 0));
  const fitDefault = (node: HTMLElement) =>
    fitArtboards(node, phoneFit && rects[focusAt] ? [rects[focusAt]] : rects);
  const viewport =
    camera ??
    (canvas.current ? fitDefault(canvas.current) : { x: 32, y: 48, scale: 1 });
  const queryClient = useQueryClient();
  const [activeHtml, setActiveHtml] = useState<string>();
  // Inline text edit (#4539): the board that has edit mode on, and a pending leave.
  const [inlineBoard, setInlineBoard] = useState<string>();
  const [inlineExit, setInlineExit] = useState<{
    id: string;
    deactivate: boolean;
  }>();
  const inlineQueue = useRef<
    { board: string; src: DesignHtmlPath; patches: InlineEditPatch[] }[]
  >([]);
  const [queued, setQueued] = useState(0);
  // Edit source (#4539): the board whose file the source pane is editing.
  const [sourceBoard, setSourceBoard] = useState<string>();
  const sourceDirty = useRef(false);
  const [sourceCloseRequest, setSourceCloseRequest] = useState(0);
  const presentAfterFlush = useRef(false);
  const sourceAfterFlush = useRef<string | undefined>(undefined);
  const [presenting, setPresenting] = useState(false);
  const [askAnchor, setAskAnchor] = useState<DesignAskAnchor | null>(null);
  const [presentIndex, setPresentIndex] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a frame stays active only on the page it was activated on.
  useEffect(() => {
    setActiveHtml(undefined);
    setPresenting(false);
    setFocusIndex(0);
  }, [page?.id]);
  // Without an image base no iframe can mount, so no board counts as live.
  // Present mounts its own single frame, so the canvas frees all of its own.
  const liveHtml =
    imageBase && !presenting
      ? liveHtmlArtboards(
          artboards.flatMap((board, index) =>
            isDesignHtmlArtboard(board)
              ? [{ id: board.id, rect: rects[index] }]
              : [],
          ),
          {
            ...viewport,
            width: canvas.current?.clientWidth || 1200,
            height: canvas.current?.clientHeight || 800,
          },
          activeHtml,
        )
      : new Set<string>();
  const htmlCount = artboards.filter(isDesignHtmlArtboard).length;
  const liveOrder = [...liveHtml];
  const selectedArtboard =
    selection.artboard ??
    artboards.find((artboard) =>
      visibleLayers(artboard).some((item) => item.id === selection.element),
    )?.id;
  const askBoard =
    artboards.find(({ id }) => id === selectedArtboard) ?? artboards[0];
  const askSelection = useAskAgentChoice(
    artifactId,
    comments.canMention && !comments.guest,
  );
  const askAllowed =
    htmlEnabled &&
    editable &&
    comments.enabled &&
    comments.canComment &&
    !!askBoard;
  // #4540: artboard pins, behind design.html_artboards, for a viewer who may comment.
  const pinAllowed = htmlEnabled && comments.enabled && comments.canComment;
  // biome-ignore lint/correctness/useExhaustiveDependencies: phoneFit, pinAllowed and editable change the pill's buttons, so its natural width is measured again
  useLayoutEffect(() => {
    const pill = pillRef.current;
    const host = pill?.parentElement;
    if (!htmlEnabled || !pill || !host) return;
    const check = () => {
      if (!pill.hasAttribute("data-tight"))
        pillNatural.current = pill.scrollWidth;
      setPillTight(pillNatural.current + 16 > host.clientWidth);
    };
    const observer = new ResizeObserver(check);
    observer.observe(host);
    observer.observe(pill);
    check();
    return () => observer.disconnect();
  }, [htmlEnabled, phoneFit, pinAllowed, editable]);
  const pinning = pinAllowed && pinTool && !hand && !sourceBoard;
  const boardPins = (boardId: string) =>
    htmlEnabled && comments.enabled
      ? comments.threads.flatMap((thread) =>
          thread.anchor.kind === "pin" &&
          thread.anchor.artboardId === boardId &&
          thread.status !== "resolved"
            ? [
                {
                  id: thread.id,
                  x: thread.anchor.x,
                  y: thread.anchor.y,
                  n: pinNumberOf(comments.threads, thread.id),
                },
              ]
            : [],
        )
      : [];
  const pct = (unit: number) => `${Math.round(unit * 1e4) / 100}%`;
  const draftPin =
    comments.draft && "pin" in comments.draft ? comments.draft.pin : undefined;
  const toggleAsk = () => {
    if (!askAllowed || !askBoard) return;
    setAskAnchor((open) =>
      open
        ? null
        : {
            artboardId: askBoard.id,
            artboardName: askBoard.name,
            elementId: element?.id ?? null,
            elementLabel: label ?? null,
          },
    );
  };
  // Edit source waits for the frame's flush too, so no inline leaf edit or
  // frozen file stays active under the pane.
  const openSourceAfterFlush = () => {
    const board = sourceAfterFlush.current;
    if (board === undefined) return;
    sourceAfterFlush.current = undefined;
    setSourceBoard(board);
  };
  const beginPresent = () => {
    const at = artboards.findIndex(({ id }) => id === selectedArtboard);
    setActiveHtml(undefined);
    setPresentIndex(Math.max(at, 0));
    setPresenting(true);
  };
  // Present waits for the unsaved source prompt and for the frame's last
  // keystrokes, so neither is lost to the board going away.
  const startPresent = () => {
    if (sourceDirty.current) {
      setSourceCloseRequest((n) => n + 1);
      return;
    }
    if (inlineActive) {
      presentAfterFlush.current = true;
      exitInline(true);
      return;
    }
    beginPresent();
  };
  const stepBoard = (delta: number) => {
    const next = focusAt + delta;
    const target = artboards[next];
    if (!target) return;
    setFocusIndex(next);
    setCamera(undefined);
    setActiveHtml(undefined);
    onSelect({ page: page?.id, artboard: target.id });
  };
  const toggleAskRef = useRef(toggleAsk);
  toggleAskRef.current = toggleAsk;
  useEffect(() => {
    if (!askAllowed || presenting) {
      setAskAnchor(null);
      return;
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "j"
      ) {
        e.preventDefault();
        toggleAskRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [askAllowed, presenting]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: leaving the captured workspace scope cancels measurement.
  useEffect(() => {
    setMeasured(undefined);
    return () => {
      measurement.current?.abort();
      measurement.current = undefined;
    };
  }, [selectedArtboard, shown, compact]);
  const selectedBoardName = artboards.find(
    ({ id }) => id === selectedArtboard,
  )?.name;
  const selectedIds = (
    selection.selectedIds ?? (element ? [element.id] : [])
  ).filter((id) =>
    artboards.some(
      (board) =>
        board.id === selectedArtboard &&
        visibleLayers(board).some((layer) => layer.id === id),
    ),
  );
  const onSelect = (next: DesignSelection) => {
    if (componentDirty && next.element !== selection.element) return;
    // Opening or closing Properties changes the visible canvas width. Keep
    // the current transform so a plain selection cannot move the artboards.
    if (
      !camera &&
      !next.focus &&
      next.page === page?.id &&
      !!(next.element || next.artboard) !== !!(element || selection.artboard)
    ) {
      setCamera(viewport);
    }
    changeSelection(next);
  };
  // The transform moves with the camera; ResizeObserver also catches style
  // edits whose layer dimensions change while it remains selected.
  // biome-ignore lint/correctness/useExhaustiveDependencies: camera changes move the DOM anchor without resizing it.
  useLayoutEffect(() => {
    const host = canvas.current;
    const id = element?.id;
    if (!host || !selectedArtboard || (!id && !selection.artboard)) {
      setActionAnchor(undefined);
      return;
    }
    const selectedBoard = host.querySelector<HTMLElement>(
      `#board-${CSS.escape(selectedArtboard)}`,
    );
    const layer = id
      ? selectedBoard?.querySelector<HTMLElement>(
          `[data-design-element="${CSS.escape(id)}"]`,
        )
      : undefined;
    const target =
      (clippedSelection !== id && layer) ||
      selectedBoard?.querySelector<HTMLElement>("[data-artboard-content]");
    if (!target) {
      setActionAnchor(undefined);
      return;
    }
    const update = () => {
      const frame = host.getBoundingClientRect();
      const box = target.getBoundingClientRect();
      if (
        id &&
        layer &&
        (element.kind === "rectangle" || element.kind === "ellipse")
      ) {
        const bounds = layer.getBoundingClientRect();
        const width = Math.round((bounds.width / viewport.scale) * 10) / 10;
        const height = Math.round((bounds.height / viewport.scale) * 10) / 10;
        setShapeSize((previous) =>
          previous?.id === id &&
          previous.width === width &&
          previous.height === height
            ? previous
            : { id, width, height },
        );
      }
      if (hand) return;
      const board = target.closest("[data-artboard-position]");
      const outline = board
        ?.querySelector("[data-artboard-content]")
        ?.getBoundingClientRect();
      const title = board
        ?.querySelector("[data-artboard-select]")
        ?.getBoundingClientRect();
      const center = (box.left + box.right) / 2 - frame.left;
      const y = (box.top + box.bottom) / 2 - frame.top - 24;
      if (layer === target && selectionActions.current) {
        const { offsetWidth: width, offsetHeight: height } =
          selectionActions.current;
        const gap = 8;
        const minTop = frame.top + 54;
        const maxTop = frame.bottom - 112;
        const minLeft = frame.left + gap;
        const maxLeft = frame.right - width - gap;
        const clipped = outline ?? frame;
        const left = Math.max(box.left, clipped.left, frame.left);
        const right = Math.min(box.right, clipped.right, frame.right);
        const top = Math.max(box.top, clipped.top, frame.top);
        const bottom = Math.min(box.bottom, clipped.bottom, frame.bottom);
        if (
          left < right &&
          top < bottom &&
          maxLeft >= minLeft &&
          maxTop >= minTop
        ) {
          const overlaps = (x: number, y: number, rect: DOMRect) =>
            x < rect.right &&
            x + width > rect.left &&
            y < rect.bottom &&
            y + height > rect.top;
          const handles = Array.from(
            host.querySelectorAll("[data-layer-geometry-control]"),
            (node) => node.getBoundingClientRect(),
          );
          const controls = Array.from(
            layer.querySelectorAll("button, a[href], input, textarea, select"),
            (node) => node.getBoundingClientRect(),
          ).filter((rect) => rect.width > 0 && rect.height > 0);
          const obstacles = [
            box,
            ...controls,
            ...(title ? [title] : []),
            ...handles,
          ];
          const midX = (left + right - width) / 2;
          const midY = (top + bottom - height) / 2;
          for (const [x, y] of [
            [right + gap, midY],
            [left - width - gap, midY],
            [midX, bottom + gap],
            [midX, top - height - gap],
          ]) {
            const fittedX = Math.max(minLeft, Math.min(maxLeft, x));
            const fittedY = Math.max(minTop, Math.min(maxTop, y));
            if (obstacles.some((rect) => overlaps(fittedX, fittedY, rect)))
              continue;
            setActionAnchor({
              x: fittedX - frame.left + width / 2,
              y: fittedY - frame.top,
              fitted: true,
            });
            return;
          }
        }
      }
      // Place artboard actions beside the title, above it, or just inside
      // the board's top edge when Fit leaves no room outside.
      if (!id && title && selectionActions.current) {
        const { offsetWidth: width, offsetHeight: height } =
          selectionActions.current;
        const gap = 8;
        const beside = title.right - frame.left + gap + width / 2;
        const above = title.top - frame.top - height - gap;
        if (beside + width / 2 <= frame.width - gap) {
          setActionAnchor({ x: beside, y: title.top - frame.top });
        } else if (above >= 54) {
          setActionAnchor({ x: center, y: above });
        } else {
          setActionAnchor({ x: center, y: title.bottom - frame.top + gap });
        }
      } else if (outline && outline.right + 180 < frame.right) {
        setActionAnchor({ x: outline.right - frame.left + 96, y });
      } else if (outline && outline.left - 180 > frame.left) {
        setActionAnchor({ x: outline.left - frame.left - 96, y });
      } else if (title && title.top - frame.top >= 108) {
        setActionAnchor({ x: center, y: title.top - frame.top - 56 });
      } else if (outline && outline.bottom + 112 < frame.bottom) {
        setActionAnchor({ x: center, y: outline.bottom - frame.top + 12 });
      } else {
        setActionAnchor({ x: 84, y: 54 });
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(host);
    observer.observe(target);
    if (layer && layer !== target) observer.observe(layer);
    if (selectionActions.current) observer.observe(selectionActions.current);
    const title = selectedBoard?.querySelector("[data-artboard-select]");
    if (title) observer.observe(title);
    return () => observer.disconnect();
  }, [
    element?.id,
    element?.kind,
    selectedArtboard,
    selection.artboard,
    clippedSelection,
    hand,
    viewport.x,
    viewport.y,
    viewport.scale,
  ]);
  const selectLayer = (id: string, extend: boolean) => {
    const board = artboards.find(({ id }) => id === selectedArtboard);
    const sameBoard =
      board && visibleLayers(board).some((layer) => layer.id === id);
    if (!extend || !sameBoard) {
      onSelect({ page: page?.id, element: id, selectedIds: [id] });
      return;
    }
    const included = selectedIds.includes(id);
    const next = included
      ? selectedIds.filter((item) => item !== id)
      : [...selectedIds, id];
    onSelect({
      page: page?.id,
      element:
        included && element && element.id !== id ? element.id : next.at(-1),
      selectedIds: next,
      artboard: selectedArtboard,
    });
  };
  const selectedBoard = artboards.find(({ id }) => id === selectedArtboard);
  const selectedLayers = selectedBoard && visibleLayers(selectedBoard);
  const layerPath = (layers: Artboard["elements"], id?: string) => {
    const path: string[] = [];
    let layer = layers.find((item) => item.id === id);
    while (layer) {
      const { parentId } = layer;
      path.unshift(layerLabel(layer.id) ?? layer.kind);
      layer = parentId
        ? layers.find((item) => item.id === parentId)
        : undefined;
    }
    return path;
  };
  const selectionPath = layerPath(selectedLayers ?? [], element?.id);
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
    if (!shown || !selection.focus) return;
    const index = artboards.findIndex(
      (artboard) => artboard.id === selectedArtboard,
    );
    if (index >= 0 && canvas.current) {
      setCamera(fitArtboards(canvas.current, [rects[index]]));
    }
  }, [selection, shown]);

  const canvasIntent =
    commit.intent?.source === "canvas" ? commit.intent : undefined;
  const failedCanvas = canvasIntent && commit.error;
  const failedLayerId =
    failedCanvas && canvasIntent.target.operation === "layer-geometry"
      ? canvasIntent.target.ids?.[0]
      : undefined;
  const failedLayerLabel = failedLayerId && layerLabel(failedLayerId);
  const conflictFields = (
    commit.errorDetails as
      | { fields?: { field: string; value: unknown }[] }
      | undefined
  )?.fields;
  const conflictLayout = Array.isArray(conflictFields)
    ? conflictFields.find(({ field }) => field === "layout")
    : undefined;
  const conflictSource =
    conflictLayout && DesignLayoutSchema.safeParse(conflictLayout.value);
  const conflictPlacement = conflictSource?.success
    ? conflictSource.data
        .flatMap(({ boards }) => boards)
        .flatMap(({ elements }) => elements)
        .find(({ id }) => id === failedLayerId)?.placement
    : undefined;
  const saving =
    commit.status === "saving" ||
    (editable && !commit.canSubmit) ||
    (pending?.until ?? 0) > version ||
    componentUntil > version;
  const disabledReason = !editable
    ? "This version is read only"
    : saving
      ? "A change is saving"
      : failedCanvas
        ? "Resolve the unsaved Canvas change"
        : componentDirty
          ? "Save or cancel instance properties first"
          : undefined;
  const canEdit = !disabledReason;
  // Edit text lives in the Interactive hint: Editing mode with write access, on
  // an HTML Artboard, never on the phone (#4539).
  const inlineAllowed = htmlEnabled && editable && !compact && !presenting;
  // Present only pauses saving; the queue is dropped when edit mode can never resume.
  const inlineGate = htmlEnabled && editable && !compact;
  const inlineActive =
    inlineAllowed && !!activeHtml && inlineBoard === activeHtml;
  // Inline edit and the source pane both end the Pin tool (#4539 with #4540).
  useEffect(() => {
    if (inlineActive || sourceBoard) setPinTool(false);
  }, [inlineActive, sourceBoard]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the leave state only follows the active board.
  useEffect(() => {
    if (activeHtml) return;
    setInlineBoard(undefined);
    setInlineExit(undefined);
  }, [activeHtml]);
  useEffect(() => {
    if (inlineGate) {
      if (!inlineAllowed) {
        setInlineBoard(undefined);
        setInlineExit(undefined);
      }
      return;
    }
    inlineQueue.current = [];
    setQueued(0);
    setInlineBoard(undefined);
    setInlineExit(undefined);
  }, [inlineGate, inlineAllowed]);
  const queueInlinePatches = (
    board: string,
    src: DesignHtmlPath,
    patches: InlineEditPatch[],
  ) => {
    if (!inlineAllowed || patches.length === 0) return;
    inlineQueue.current.push({ board, src, patches });
    setQueued(inlineQueue.current.length);
  };
  const finishInlineExit = (id?: string) => {
    if (id !== undefined && inlineExit?.id !== id) return;
    const deactivate = inlineExit?.deactivate;
    setInlineBoard(undefined);
    setInlineExit(undefined);
    if (deactivate) setActiveHtml(undefined);
    if (presentAfterFlush.current) {
      presentAfterFlush.current = false;
      beginPresent();
    }
    openSourceAfterFlush();
  };
  // Leaving flushes the frame first, so the last keystrokes reach the queue.
  const exitInline = (deactivate: boolean) => {
    if (!inlineActive) {
      if (deactivate) setActiveHtml(undefined);
      if (presentAfterFlush.current) {
        presentAfterFlush.current = false;
        beginPresent();
      }
      openSourceAfterFlush();
      return;
    }
    if (inlineExit) {
      finishInlineExit();
      return;
    }
    setInlineExit({ id: crypto.randomUUID(), deactivate });
  };
  const dropInlineQueue = () => {
    inlineQueue.current = [];
    setQueued(0);
    setInlineBoard(undefined);
    setInlineExit(undefined);
  };
  const sendInline = async (intent: DesignIntent) => {
    try {
      await commit.submit(intent);
      return true;
    } catch (failure) {
      return failure instanceof ApiClientError;
    }
  };
  const sourceTarget = artboards.find(
    (board) => board.id === sourceBoard && isDesignHtmlArtboard(board),
  );
  const sourceRect = rects[artboards.findIndex(({ id }) => id === sourceBoard)];
  const sourceSize = {
    width: sourceRect?.width ?? 1440,
    height: sourceRect?.height ?? 900,
  };
  const sourceAllowed = htmlEnabled && editable && !compact && !presenting;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the pane closes when its gate, page or board goes away.
  useEffect(() => {
    if (sourceBoard && (!sourceAllowed || !sourceTarget))
      setSourceBoard(undefined);
  }, [sourceAllowed, sourceTarget, sourceBoard, page?.id]);
  const sourceFile = sourceTarget?.src
    ? designHtmlServedPath(native, sourceTarget.src)
    : undefined;
  // Raw bytes come from the version file route, never from the content origin.
  const loadSource = async (signal: AbortSignal) => {
    const src = sourceTarget?.src;
    if (!src) throw new Error("Select an HTML Artboard.");
    const stored = native.html?.value?.[src];
    if (typeof stored === "string") return stored;
    if (!sourceFile) throw new Error(`Couldn't find ${src}.`);
    const res = await apiFetch(
      R.versionFile(artifactId, version, sourceFile),
      requestInit({ method: "GET", signal, cache: "no-store" }),
    );
    if (!res.ok) throw new Error(`Couldn't load ${src} (HTTP ${res.status})`);
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await res.arrayBuffer(),
    );
  };
  const applySource = async (text: string) => {
    if (!sourceTarget?.src) return false;
    try {
      await commit.submit(
        designIntent(
          {
            baseVersion: version,
            changes: [
              {
                field: designHtmlField(sourceTarget.src),
                revision: native.html?.revision ?? null,
                value: text,
              },
            ],
          },
          "canvas",
          { artboard: sourceTarget.id, operation: "html-source" },
        ),
      );
      return true;
    } catch {
      return false;
    }
  };
  // Saves are silent: one submit at a time, the next after the refresh lands.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the drain reruns when the queue, the commit state or the source moves.
  useEffect(() => {
    if (
      !inlineAllowed ||
      queued === 0 ||
      !commit.canSubmit ||
      commit.status === "error" ||
      commit.status === "conflict"
    )
      return;
    const first = inlineQueue.current[0];
    if (!first) return;
    const batch: InlineEditPatch[] = [];
    let taken = 0;
    for (const item of inlineQueue.current) {
      if (
        item.src !== first.src ||
        batch.length + item.patches.length > INLINE_EDIT_LIMITS.maxPatches
      )
        break;
      batch.push(...item.patches);
      taken += 1;
    }
    if (taken === 0) taken = 1;
    const sent = inlineQueue.current.splice(0, taken);
    setQueued(inlineQueue.current.length);
    void sendInline(
      designIntent(
        {
          baseVersion: version,
          changes: [
            {
              field: designHtmlField(first.src),
              revision: native.html?.revision ?? null,
              value: { patches: taken === 1 ? first.patches : batch },
            },
          ],
        },
        "canvas",
        { artboard: first.board, operation: "html-inline-text" },
      ),
    ).then((kept) => {
      if (kept) return;
      inlineQueue.current.unshift(...sent);
      setQueued(inlineQueue.current.length);
    });
  }, [queued, commit.canSubmit, commit.status, inlineAllowed]);
  const propertiesDirty =
    componentDirty ||
    !!inline ||
    (!!propertyState && Object.keys(propertyState.draft).length > 0);
  const canEditGeometry =
    canEdit &&
    !compact &&
    !hand &&
    !propertiesDirty &&
    !projectedChild &&
    selectedIds.length === 1;
  const allowFlow =
    canEdit &&
    !compact &&
    !hand &&
    !propertiesDirty &&
    !editingDefinition &&
    !measured;
  const flow = useDesignFlowReorder(
    allowFlow && shown,
    selectedArtboard,
    element?.id,
  );
  const cancelDrag = useCallback(() => {
    const active = drag.current;
    if (!active) return;
    drag.current = undefined;
    if (active.captureTarget?.hasPointerCapture(active.pointer))
      active.captureTarget.releasePointerCapture(active.pointer);
    snap.current = undefined;
    setSnapLines([]);
    setLayerPreview(undefined);
    setPreview(undefined);
  }, []);
  useLayoutEffect(() => {
    const active = drag.current;
    if (
      isLayerDrag(active) &&
      (!shown || !canEditGeometry || active.layer.id !== element?.id)
    )
      cancelDrag();
  }, [shown, element?.id, canEditGeometry, cancelDrag]);
  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        !isLayerDrag(drag.current)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      cancelDrag();
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [cancelDrag]);
  useEffect(
    () => () => {
      const active = drag.current;
      drag.current = undefined;
      if (active?.captureTarget?.hasPointerCapture(active.pointer))
        active.captureTarget.releasePointerCapture(active.pointer);
    },
    [],
  );

  const sendLayout = async (intent: DesignIntent) => {
    if (!editable || !commit.canSubmit || !("changes" in intent.command))
      return false;
    const layout = intent.command.changes.find(
      ({ field }) => field === "layout",
    )?.value as DesignLayout;
    const appearance = { ...native.appearance };
    for (const change of intent.command.changes) {
      if (!change.field.startsWith("appearance.")) continue;
      const id = change.field.slice("appearance.".length);
      const parsed = DesignAppearanceSchema.nullable().parse(change.value);
      appearance[id] = {
        value: parsed,
        revision: change.revision ?? crypto.randomUUID(),
      };
    }
    setPending({ layout, appearance });
    try {
      const saved = await commit.submit(intent);
      setPending({ layout, appearance, until: saved.version });
      setPreview(undefined);
      return true;
    } catch {
      setPending(undefined);
      return false;
    }
  };
  const saveLayout = (
    layout: DesignLayout,
    extra: DesignFieldApply["changes"] = [],
    target: DesignTarget = {
      page: page?.id,
      artboard: selectedArtboard,
      ids: selectedIds,
    },
    base: LayoutBase = { version, layout: native.layout },
  ) => {
    if (!canEdit) return Promise.resolve(false);
    setError("");
    return sendLayout(
      designIntent(
        {
          baseVersion: base.version,
          changes: [
            {
              field: "layout",
              revision: base.layout.revision,
              value: layout,
            },
            ...extra,
          ],
        },
        "canvas",
        target,
      ),
    );
  };
  const updateArtboard = async (
    id: string,
    change: Pick<Artboard, "position" | "size">,
    base?: LayoutBase,
  ) => {
    if (!canEdit) return;
    const layout = base?.layout.value ?? pages;
    const target = layout.find(({ boards }) =>
      boards.some((board) => board.id === id),
    );
    if (!target) {
      setError("This Artboard was removed.");
      return;
    }
    if (
      !(await saveLayout(
        layout.map((entry) => ({
          ...entry,
          boards: entry.boards.map((artboard) =>
            artboard.id === id ? { ...artboard, ...change } : artboard,
          ),
        })),
        [],
        { page: target.id, artboard: id, operation: "geometry" },
        base,
      ))
    )
      setPreview({ id, ...change });
  };
  const pendingRenameId =
    failedCanvas && canvasIntent.target.operation === "rename-page"
      ? canvasIntent.target.page
      : undefined;
  const savePage = async (name: string, renameId?: string) => {
    const operation = renameId ? "rename-page" : "add-page";
    const retained =
      failedCanvas &&
      canvasIntent.target.operation === operation &&
      (!renameId || pendingRenameId === renameId)
        ? canvasIntent
        : undefined;
    const pageId = renameId ?? retained?.target.page ?? crypto.randomUUID();
    let saved: boolean;
    if (retained && "changes" in retained.command) {
      if (commit.status === "conflict") return false;
      const previous = retained.command.changes[0].value as DesignLayout;
      if (previous.find(({ id }) => id === pageId)?.name === name) {
        saved = await sendLayout(retained);
      } else {
        const changes = [
          {
            ...retained.command.changes[0],
            value: previous.map((entry) =>
              entry.id === pageId ? { ...entry, name } : entry,
            ),
          },
        ];
        saved = await sendLayout(
          designIntent(
            { ...retained.command, changes },
            "canvas",
            retained.target,
          ),
        );
      }
    } else {
      if (!canEdit) return false;
      const target = renameId && pages.find(({ id }) => id === renameId);
      if (renameId && !target) return false;
      if (target && target.name === name) return true;
      const layout = renameId
        ? pages.map((entry) =>
            entry.id === pageId ? { ...entry, name } : entry,
          )
        : [...pages, { id: pageId, name, boards: [] }];
      saved = await saveLayout(layout, [], { page: pageId, operation });
    }
    if (saved && !renameId) {
      onSelect({ page: pageId });
    }
    return saved;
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
      onSelect({ page: next.id, artboard: artboard.id, focus: true });
    }
  };
  const activeArtboard =
    artboards.find(({ id }) => id === selectedArtboard) ??
    (artboards.length === 1 ? artboards[0] : undefined);
  const selectionBoard = artboards.find(({ id }) => id === selectedArtboard);
  const elementCount = pages
    .flatMap(({ boards }) => boards)
    .reduce((count, board) => count + visibleLayers(board).length, 0);
  const boardLimit =
    pages.reduce(
      (count, entry) =>
        count + entry.boards.filter(({ kind }) => kind !== "html").length,
      0,
    ) >= DESIGN_PRIMITIVE_MAX_BOARDS;
  const components = native.components?.value;
  const componentRevision = native.components?.revision ?? null;
  const componentRevisions = {
    componentsRevision: componentRevision,
    layoutRevision: native.layout.revision,
  };
  const sendComponent = async (intent: DesignIntent) => {
    if (!editable || !commit.canSubmit) return false;
    try {
      const saved = await commit.submit(intent);
      setComponentUntil(saved.version);
      const nextId = intent.target.ids?.[0];
      if (nextId && intent.target.operation === "component-insert")
        changeSelection({
          page: intent.target.page,
          artboard: intent.target.artboard,
          element: nextId,
          focus: true,
        });
      return true;
    } catch {
      return false;
    }
  };
  const componentOp = (op: DesignComponentOp, target?: DesignTarget) =>
    sendComponent(
      designIntent(
        { baseVersion: version, componentOp: op },
        "canvas",
        target ?? {
          page: page?.id,
          artboard: activeArtboard?.id,
          ids: selectedIds,
        },
      ),
    );
  const containsInstance = (layers: Artboard["elements"]) =>
    layers.some(({ kind }) => kind === "instance");
  const insertLinked = (definitionId: string, duplicate?: string) => {
    const definition = components?.definitions[definitionId];
    if (!definition || !activeArtboard || !canEdit || propertiesDirty) return;
    const marker =
      duplicate && activeArtboard.elements.find(({ id }) => id === duplicate);
    const parentId = marker
      ? marker.parentId
      : authoredLayer?.kind === "container"
        ? authoredLayer.id
        : authoredLayer?.parentId;
    const layerIds = Object.fromEntries(
      definition.nodes.map(({ id }) => [id, crypto.randomUUID()]),
    );
    const instanceId = layerIds[definition.nodes[0].id];
    const siblings =
      marker &&
      activeArtboard.elements.filter(
        ({ parentId }) => parentId === marker.parentId,
      );
    const beforeId =
      siblings && marker
        ? siblings[siblings.indexOf(marker) + 1]?.id
        : undefined;
    const destination = {
      ...componentRevisions,
      boardId: activeArtboard.id,
      parentId,
      beforeId,
      layerIds,
    };
    void componentOp(
      duplicate
        ? { ...destination, kind: "duplicateInstance", instanceId: duplicate }
        : { ...destination, kind: "insertInstance", definitionId },
      {
        page: page?.id,
        artboard: activeArtboard.id,
        ids: [instanceId],
        operation: "component-insert",
      },
    );
  };
  const duplicateArtboard = async () => {
    if (
      workbenchRoot ||
      !page ||
      !selectionBoard ||
      isDesignHtmlArtboard(selectionBoard) ||
      containsInstance(selectionBoard.elements)
    )
      return;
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
        ...(layer.kind === "button" &&
          layer.targetBoardId === source.id && { targetBoardId: boardId }),
      })),
    };
    const changes: DesignFieldApply["changes"] = [];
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
    if (workbenchRoot || !page || !selectionBoard) return false;
    const target = selectionBoard.id;
    const instanceIds = selectionBoard.elements
      .filter(({ kind }) => kind === "instance")
      .map(({ id }) => id);
    if (instanceIds.length) {
      const saved = await componentOp({
        kind: "removeInstances",
        ...componentRevisions,
        instanceIds,
        enclosure: { boardIds: [target] },
      });
      if (saved) {
        const index = artboards.findIndex(({ id }) => id === target);
        const next = artboards[index + 1] ?? artboards[index - 1];
        onSelect({ page: page.id, artboard: next?.id, focus: !!next });
      }
      return saved;
    }
    const changes: DesignFieldApply["changes"] = [];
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
                (layer) =>
                  layer.kind === "button" && layer.targetBoardId === target,
              )
            )
              return board;
            return {
              ...board,
              elements: board.elements.map((layer) =>
                layer.kind === "button" && layer.targetBoardId === target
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
  const saveElements = (
    board: Artboard,
    elements: Artboard["elements"],
    extra?: DesignFieldApply["changes"],
    target: DesignTarget = {
      page: page?.id,
      artboard: board.id,
      ids: selectedIds,
    },
  ) =>
    saveLayout(
      pages.map((entry) => ({
        ...entry,
        boards: entry.boards.map((item) =>
          item.id === board.id ? { ...item, elements } : item,
        ),
      })),
      extra,
      target,
    );
  const commitFlow = (board: Artboard, id: string) => {
    const baseline = { version, layout: native.layout };
    return (elements: Artboard["elements"]) => {
      const layout = baseline.layout.value.map((page) => ({
        ...page,
        boards: page.boards.map((entry) =>
          entry.id === board.id ? { ...entry, elements } : entry,
        ),
      }));
      void saveLayout(
        layout,
        [],
        { page: page?.id, artboard: board.id, ids: [id] },
        baseline,
      );
    };
  };
  const measureSelection = async (
    kind: "group" | "ungroup" | "align",
    axis: "x" | "y" = "x",
    edge: "start" | "center" | "end" = "start",
  ) => {
    if (!allowFlow || !activeArtboard || inline) return;
    const live = canvas.current?.querySelector<HTMLElement>(
      `#board-${CSS.escape(activeArtboard.id)}`,
    );
    if (!live) return;
    const idx = artboards.findIndex(({ id }) => id === activeArtboard.id);
    const size = rects[idx];
    const choices = selectedIds.map((id) =>
      activeArtboard.elements.find((layer) => layer.id === id),
    );
    if (!choices.length || choices.some((layer) => !layer)) return;
    const keepFlow =
      kind === "align" &&
      alignKeepFlow &&
      choices.some((layer) => !!layer?.placement) &&
      choices.some((layer) => !layer?.placement);
    const chosen = new Set(selectedIds);
    const isNested = (id: string) => {
      let parent = activeArtboard.elements.find(
        (layer) => layer.id === id,
      )?.parentId;
      while (parent) {
        if (chosen.has(parent)) return true;
        parent = activeArtboard.elements.find(
          ({ id }) => id === parent,
        )?.parentId;
      }
      return false;
    };
    const roots =
      kind === "ungroup"
        ? activeArtboard.elements
            .filter(({ parentId }) => parentId === authoredLayer?.id)
            .map(({ id }) => id)
        : selectedIds.filter((id) => !isNested(id));
    if (
      !roots.length ||
      (kind !== "ungroup" && roots.length < 2) ||
      roots.includes(definitionGeometry?.rootId ?? "") ||
      (kind === "ungroup" && authoredLayer?.kind !== "container")
    )
      return;
    const patches = Object.fromEntries(roots.map((id) => [id, {}]));
    const title =
      kind === "group"
        ? "Group layers"
        : kind === "ungroup"
          ? "Ungroup layers"
          : "Align layers";
    if (definitionGeometry?.blocked) {
      setMeasured({ title, error: definitionGeometry.blocked });
      return;
    }
    const baselineParent = activeArtboard.elements.find(
      ({ id }) => id === roots[0],
    )?.parentId;
    const parentLook = baselineParent
      ? (projection?.layer(baselineParent)?.appearance ??
        resolveDesignAppearance(
          native.appearance?.[baselineParent]?.value,
          native.styles?.value,
        ))
      : undefined;
    const peers = flowPeers(activeArtboard.elements, roots[0]);
    const slots = peers.flatMap(({ id }, index) =>
      roots.includes(id) ? [index] : [],
    );
    const flowGroup =
      slots.length === roots.length &&
      slots.at(-1) === slots[0] + slots.length - 1;
    const edit: DesignMeasuredEdit =
      kind === "group"
        ? {
            kind,
            rootIds: roots,
            patches,
            wrapper: {
              id: crypto.randomUUID(),
              label: "Group",
              placement: flowGroup ? undefined : { mode: "free", x: 0, y: 0 },
              appearance: {
                padding: 0,
                gap:
                  parentLook?.gap ??
                  (baselineParent ? 12 : source.fields["token.spacing"].value),
                direction: parentLook?.direction ?? "column",
                align: parentLook?.align ?? "start",
                wrap: parentLook?.wrap ?? false,
              },
            },
          }
        : kind === "ungroup"
          ? {
              kind,
              rootIds: roots,
              patches,
              wrapperId: authoredLayer?.id ?? "",
            }
          : { kind, rootIds: roots, patches, axis, edge };
    const token = new AbortController();
    measurement.current = token;
    setMeasured({ title });
    try {
      const state = await previewMeasuredEdit({
        board: activeArtboard,
        size,
        native,
        source,
        version,
        artifactId,
        imageVersion: assetVersion ?? version,
        imageBase,
        live,
        scale: viewport.scale,
        edit,
        scopeRoot: definitionGeometry?.rootId,
        keepFlow,
        signal: token.signal,
        fallback: kind === "ungroup" || (kind === "group" && flowGroup),
      });
      if (measurement.current !== token) return;
      const moved =
        state.edit.kind === "group" ? [state.edit.wrapper.id] : roots;
      setMeasured({
        title,
        state,
        size,
        intent:
          definitionGeometry?.intent(state) ??
          designIntent(
            {
              baseVersion: version,
              componentOp: {
                kind: "editMeasuredGeometry",
                ...componentRevisions,
                boardId: activeArtboard.id,
                edit: state.edit,
              },
            },
            "canvas",
            {
              page: page?.id,
              artboard: activeArtboard.id,
              ids: moved,
              operation: "measured-edit",
            },
          ),
      });
    } catch (error) {
      if (measurement.current === token)
        setMeasured({
          title,
          error:
            error instanceof Error
              ? error.message
              : "The selection could not be measured.",
        });
    }
  };
  const cancelMeasured = () => {
    measurement.current?.abort();
    measurement.current = undefined;
    definitionGeometry?.clearError();
    commit.clearError("canvas");
    setMeasured(undefined);
  };
  const saveMeasured = async () => {
    const intent = measured?.intent;
    if (!intent || saving) return;
    if (definitionGeometry) {
      await definitionGeometry.submit(intent);
      return;
    }
    const saved = await sendComponent(intent);
    if (!saved) return;
    setMeasured(undefined);
    onSelect({
      page: intent.target.page,
      artboard: intent.target.artboard,
      element: intent.target.ids?.[0],
      selectedIds: intent.target.ids,
    });
  };
  const inlineTarget = (id: string) => {
    const effective = projection?.layer(id);
    if (effective) return effective;
    const board = artboards.find(({ elements }) =>
      elements.some((layer) => layer.id === id),
    );
    const layer = board?.elements.find((layer) => layer.id === id);
    const label = native.elements[id]?.value;
    if (!board || !layer || label == null) return;
    return {
      boardId: board.id,
      layer,
      label,
      lineage: undefined,
      appearance: undefined,
    };
  };
  const captureInline = (id: string, visible: boolean) => {
    if (!canEdit || compact || hand || editingDefinition || !setPropertyState)
      return;
    const field = designElementField(id);
    if (
      componentDirty ||
      Object.keys(propertyState?.draft ?? {}).some((key) => key !== field)
    )
      return;
    const target = inlineTarget(id);
    if (!target || !["heading", "text", "button"].includes(target.layer.kind))
      return;
    const owner = target.lineage;
    return {
      id,
      board: target.boardId,
      label: target.label,
      appearance: target.appearance,
      visible,
      base: propertyState?.base ?? { ...source, version },
      projected: owner && {
        instanceId: owner.instanceId,
        nodeId: owner.definitionNodeId,
        componentsRevision: componentRevision,
      },
    };
  };
  const openInline = (id: string) => {
    if (inline?.id === id) {
      setInline({ ...inline, visible: true });
      return;
    }
    if (!inline) setInline(captureInline(id, true));
  };
  const draftLabel =
    inline &&
    (inline.projected
      ? (inline.content?.label ?? inline.label)
      : (propertyState?.draft[designElementField(inline.id)] ?? inline.label));
  const changeProjectedContent = (
    id: string,
    field: InstanceContentKey,
    value: string,
  ) => {
    const target = inline ?? captureInline(id, false);
    if (!target?.projected || target.id !== id) return;
    setInline({
      ...target,
      content: { ...inline?.content, [field]: value },
      error: undefined,
      intent: undefined,
    });
  };
  const changeInline = (value: string) => {
    if (!inline) return;
    const text = value.replace(/[\r\n]+/g, " ");
    if (inline.projected) {
      changeProjectedContent(inline.id, "label", text);
      return;
    }
    setPropertyState?.((previous) =>
      updatePropertyDraft(
        inline.base,
        previous,
        designElementField(inline.id),
        text,
      ),
    );
    setInline({ ...inline, error: undefined, intent: undefined });
  };
  const closeInline = () => {
    if (!inline) return;
    setInline(undefined);
    const field = designElementField(inline.id);
    if (!inline.projected)
      setPropertyState?.((previous) => {
        const draft = { ...previous.draft };
        delete draft[field];
        return Object.keys(draft).length ? { ...previous, draft } : { draft };
      });
    const control = canvas.current?.querySelector<HTMLButtonElement>(
      `[data-design-select="${CSS.escape(inline.id)}"]`,
    );
    if (control?.tabIndex === 0) control.focus({ preventScroll: true });
    else if (workspace.current) focusLayerRow(workspace.current, inline.id);
  };
  const saveInline = async () => {
    if (!inline || saving || inline.conflict || !inlineTarget(inline.id))
      return;
    const result = DesignLabelSchema.safeParse(draftLabel);
    if (!result.success) {
      setInline({ ...inline, error: "Enter 1–160 characters." });
      return;
    }
    const field = designElementField(inline.id);
    const { projected, base } = inline;
    const content = projected
      ? instanceContentOverride(
          inline.content ?? {},
          inline.label,
          inline.appearance,
        )
      : undefined;
    if (projected ? !content : result.data === inline.label) {
      closeInline();
      return;
    }
    const override =
      projected &&
      DesignComponentOpSchema.safeParse({
        kind: "setOverride",
        ...projected,
        values: content,
      });
    if (override && !override.success) {
      setInline({ ...inline, error: "Enter valid component properties." });
      return;
    }
    const command = override
      ? { baseVersion: base.version, componentOp: override.data }
      : {
          baseVersion: base.version,
          changes: [
            {
              field,
              revision: base.native?.elements[inline.id]?.revision ?? null,
              value: result.data,
            },
          ],
        };
    const intent =
      inline.intent ??
      designIntent(command, "properties", {
        artboard: inline.board,
        ids: [inline.id],
      });
    try {
      const saved = await commit.submit(intent);
      setComponentUntil(saved.version);
      closeInline();
    } catch (error) {
      const conflict =
        error instanceof ApiClientError && error.code === "version_conflict";
      setInline({
        ...inline,
        conflict,
        intent: conflict ? undefined : intent,
        error: error instanceof Error ? error.message : "Could not save text.",
      });
    }
  };
  const reviewInline = () => {
    if (!inline) return;
    const current = inlineTarget(inline.id);
    if (!current) return;
    const base = { ...source, version };
    const field = designElementField(inline.id);
    if (!inline.projected && draftLabel !== undefined)
      setPropertyState?.(() =>
        updatePropertyDraft(base, { draft: {} }, field, draftLabel),
      );
    setInline({
      ...inline,
      base,
      label: current.label,
      appearance: current.appearance,
      conflict: false,
      error: undefined,
      projected: inline.projected && {
        ...inline.projected,
        componentsRevision: componentRevision,
      },
    });
  };
  const changeParent = (parentId?: string) => {
    if (
      !canEdit ||
      !activeArtboard ||
      !authoredLayer ||
      authoredLayer.id === workbenchRoot ||
      !element ||
      parentId === element.parentId ||
      propertiesDirty
    )
      return;
    if (element.placement) {
      const measured =
        canvas.current &&
        measureLayer(canvas.current, element.id, parentId, viewport.scale);
      if (
        !measured ||
        Math.abs(measured.x) > DESIGN_POSITION_LIMIT ||
        Math.abs(measured.y) > DESIGN_POSITION_LIMIT
      ) {
        setError(
          "The destination is outside the supported position range or cannot be measured. Locate both layers on the Canvas.",
        );
        return;
      }
      const rest = activeArtboard.elements.filter(
        ({ id }) => id !== element.id,
      );
      rest.push({
        ...element,
        parentId,
        placement: { mode: "free", x: measured.x, y: measured.y },
      });
      void saveElements(activeArtboard, orderLayers(rest));
      return;
    }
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
    if (
      !activeArtboard ||
      !authoredLayer ||
      authoredLayer.id === workbenchRoot ||
      !element
    )
      return;
    if (!element.placement) {
      const peers = flowPeers(activeArtboard.elements, element.id);
      const index = peers.findIndex(({ id }) => id === element.id);
      const next = insertFlow(
        activeArtboard.elements,
        element.id,
        index + direction,
      );
      if (next) commitFlow(activeArtboard, element.id)(next);
      return;
    }
    const next = [...activeArtboard.elements];
    const siblings = next.filter(
      (item) =>
        item.parentId === element.parentId &&
        (!element.placement || !!item.placement),
    );
    const adjacent = siblings[siblings.indexOf(element) + direction];
    if (!adjacent) return;
    const from = next.indexOf(element);
    const to = next.indexOf(adjacent);
    [next[from], next[to]] = [next[to], next[from]];
    void saveElements(activeArtboard, orderLayers(next));
  };
  const copiedLayers =
    authoredLayer && activeArtboard
      ? [
          authoredLayer,
          ...orderLayers(activeArtboard.elements, authoredLayer.id),
        ]
      : [];
  const duplicateLayer = async () => {
    if (
      !activeArtboard ||
      !authoredLayer ||
      authoredLayer.id === workbenchRoot ||
      elementCount + copiedLayers.length > 96
    )
      return;
    if (authoredLayer.kind === "instance" && lineage) {
      insertLinked(lineage.definitionId, authoredLayer.id);
      return;
    }
    if (containsInstance(copiedLayers)) return;
    const ids = new Map(
      copiedLayers.map(({ id }) => [id, crypto.randomUUID()]),
    );
    const copies = copiedLayers.map((layer) => ({
      ...layer,
      id: ids.get(layer.id) ?? layer.id,
      parentId: ids.get(layer.parentId ?? "") ?? layer.parentId,
    }));
    const changes: DesignFieldApply["changes"] = [];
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
    if (!activeArtboard || !authoredLayer || authoredLayer.id === workbenchRoot)
      return false;
    const instanceIds = copiedLayers
      .filter(({ kind }) => kind === "instance")
      .map(({ id }) => id);
    if (instanceIds.length) {
      const saved = await componentOp({
        kind: "removeInstances",
        ...componentRevisions,
        instanceIds,
        ...(authoredLayer.kind !== "instance" && {
          enclosure: { layerIds: [authoredLayer.id] },
        }),
      });
      if (saved) onSelect({ page: page?.id, artboard: activeArtboard.id });
      return saved;
    }
    const removed = new Set(copiedLayers.map(({ id }) => id));
    const changes: DesignFieldApply["changes"] = [];
    for (const id of removed) {
      const label = native.elements[id];
      if (label)
        changes.push({
          field: designElementField(id),
          revision: label.revision,
          value: null,
        });
      if (native.appearance?.[id]?.value)
        changes.push({
          field: designAppearanceField(id),
          revision: native.appearance[id].revision,
          value: null,
        });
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
    if (!activeArtboard || projectedChild) return;
    const id = crypto.randomUUID();
    const parentId =
      authoredLayer?.kind === "container"
        ? authoredLayer.id
        : (authoredLayer?.parentId ?? workbenchRoot);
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
    setCreatingLayer(true);
    try {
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
          {
            page: page?.id,
            artboard: activeArtboard.id,
            ids: [id],
            operation: "add-layer",
          },
        )
      )
        onSelect({ page: page?.id, element: id, focus: true });
    } finally {
      setCreatingLayer(false);
    }
  };
  const removeLayerDisabled =
    disabledReason ??
    (element?.id === workbenchRoot && workbenchRoot
      ? "The Main root cannot be removed"
      : projectedChild
        ? "Edit Main to remove this layer"
        : !element || selectedIds.length > 1
          ? "Select one layer"
          : undefined);
  const removeBoardDisabled =
    disabledReason ??
    (workbenchRoot
      ? "Main opens in a single workspace"
      : !selectionBoard
        ? "Select an Artboard"
        : undefined);
  const commands = {
    addArtboard: {
      run: addArtboard,
      disabledReason:
        disabledReason ??
        (workbenchRoot
          ? "Main opens in a single workspace"
          : boardLimit
            ? "Artboard limit reached"
            : undefined),
    },
    addLayer: {
      run: addElement,
      disabledReason:
        disabledReason ??
        (projectedChild
          ? "Edit Main to add child layers"
          : !activeArtboard
            ? "Select an Artboard"
            : elementCount >= 96
              ? "Layer limit reached"
              : undefined),
    },
    removeLayer: {
      run: () => setConfirmDelete("layer"),
      disabledReason: removeLayerDisabled,
    },
    removeArtboard: {
      run: () => setConfirmDelete("artboard"),
      disabledReason: removeBoardDisabled,
    },
    undo: { run: commit.undo, disabledReason: commit.undoDisabledReason },
    cancel: {
      run: () => {
        if (drag.current) cancelDrag();
        else if (pinning) setPinTool(false);
        else if (hand) setHand(false);
        else onSelect({ page: page?.id });
      },
      disabledReason:
        drag.current || pinning || hand || element || selectedBoardName
          ? undefined
          : "No selection or gesture",
    },
  };
  const onWorkspaceKey = (event: KeyboardEvent<HTMLElement>) => {
    // Locating a comment may focus the Canvas while the sheet remains open.
    // Its Escape belongs to the sheet's existing document-level closer.
    if (event.key === "Escape" && commentsDialogOpen) return;
    const key = designKeyboardCommand(event);
    if (
      key === "zoomIn" ||
      key === "zoomOut" ||
      key === "zoomActual" ||
      key === "zoomFit"
    ) {
      event.preventDefault();
      if (key === "zoomFit") setCamera(undefined);
      else
        zoom(
          key === "zoomActual"
            ? 1 / viewport.scale
            : key === "zoomIn"
              ? 1.25
              : 1 / 1.25,
        );
      return;
    }
    if (key === "selectTool" || key === "panTool") {
      if (compact) return;
      event.preventDefault();
      setPinTool(false);
      setHand(key === "panTool");
      return;
    }
    if (
      !key ||
      (key !== "cancel" &&
        !(
          event.target instanceof Node && canvas.current?.contains(event.target)
        ))
    )
      return;
    const command =
      key === "remove"
        ? element
          ? commands.removeLayer
          : commands.removeArtboard
        : key && commands[key];
    if (!command || command.disabledReason) return;
    event.preventDefault();
    if (key === "remove" && event.target instanceof HTMLElement)
      keyboardDeleteTarget.current = event.target;
    void runDesignCommand(command).catch(() => undefined);
  };
  const zoom = (factor: number, center?: Point) => {
    if (isLayerDrag(drag.current) || flow.hasPointer()) return;
    const node = canvas.current;
    if (!node) return;
    setCamera((previous) => {
      const view = previous ?? fitDefault(node);
      const scale = Math.min(
        DESIGN_ZOOM_MAX,
        Math.max(Math.min(DESIGN_ZOOM_MIN, view.scale), view.scale * factor),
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
      if (drag.current || flow.hasPointer()) {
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
          const view = previous ?? fitDefault(node);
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
  const captureLayer = (
    id: string,
    resize: boolean,
  ): LayerGeometry | undefined => {
    if (
      !canEditGeometry ||
      !element?.placement ||
      element.id !== id ||
      drag.current
    )
      return;
    const measured =
      resize && canvas.current
        ? measureLayer(canvas.current, id, element.parentId, viewport.scale)
        : undefined;
    if (resize && !measured) return;
    return {
      id,
      target: {
        page: page?.id,
        artboard: selectedArtboard,
        ids: [id],
        operation: "layer-geometry",
      },
      base: { version, layout: native.layout },
      placement: element.placement,
      appearance: native.appearance,
      ...(lineage && {
        componentsRevision: componentRevision,
        look: selectedEffective?.appearance,
      }),
      measured,
    };
  };
  const submitLayerGeometry = (layer: LayerGeometry, preview: LayerPreview) => {
    const { id, target, base } = layer;
    const { placement, look } = preview;
    if (layer.componentsRevision && look && preview.resizedAxes?.length) {
      const rootSize = Object.fromEntries(
        preview.resizedAxes.map((axis) => [
          axis,
          { mode: "fixed", px: look[axis] },
        ]),
      );
      const intent = designIntent(
        {
          baseVersion: base.version,
          componentOp: {
            kind: "setInstanceGeometry",
            instanceId: id,
            componentsRevision: layer.componentsRevision,
            layoutRevision: base.layout.revision,
            rootSize,
          },
        },
        "canvas",
        target,
      );
      void sendComponent(intent).then((saved) => {
        if (!saved) return;
        setPreview(undefined);
        announceGeometry("Instance size saved.");
      });
      return;
    }
    const layout = placement
      ? applyLayerPlacement(base.layout.value, target.artboard, id, placement)
      : base.layout.value;
    const extra = look
      ? [
          {
            field: designAppearanceField(id),
            revision: layer.appearance?.[id]?.revision ?? null,
            value: look,
          },
        ]
      : [];
    void saveLayout(layout, extra, target, base).then((saved) => {
      if (!saved) return;
      announceGeometry(
        placement
          ? `Position saved. X ${placement.x}, Y ${placement.y}.`
          : `Size saved. ${look?.width ?? "Auto"} by ${look?.height ?? "Auto"} pixels.`,
      );
    });
  };
  const beginLayerDrag = (
    event: PointerEvent<HTMLButtonElement>,
    id: string,
    resize = false,
  ) => {
    suppressClick.current = false;
    if (!event.isPrimary || event.button !== 0) return;
    const layer = captureLayer(id, resize);
    if (!layer) return;
    event.stopPropagation();
    const shell = canvas.current && layerShell(canvas.current, id);
    snap.current = shell
      ? captureSnap(shell, viewport.scale, resize)
      : undefined;
    drag.current = startDrag(event, { x: 0, y: 0 }, viewport.scale, {
      kind: resize ? "layer-resize" : "layer-move",
      layer,
    });
    setCamera(viewport);
  };
  const nudgeLayer = (
    event: KeyboardEvent<HTMLButtonElement>,
    id: string,
    resize = false,
  ) => {
    if (
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    )
      return;
    const step = event.shiftKey ? 10 : 1;
    const offsets: Record<string, Point> = {
      ArrowLeft: { x: -step, y: 0 },
      ArrowRight: { x: step, y: 0 },
      ArrowUp: { x: 0, y: -step },
      ArrowDown: { x: 0, y: step },
    };
    const delta = offsets[event.key];
    if (!delta) return;
    const layer = captureLayer(id, resize);
    if (!layer) return;
    event.preventDefault();
    event.stopPropagation();
    const result = layerDelta(layer, delta);
    if (result) submitLayerGeometry(layer, result);
  };
  const snappingPreview = (
    active: CanvasDrag & { layer: LayerGeometry },
    event: PointerEvent<HTMLElement>,
  ) => {
    const raw = dragPoint(event, active);
    const guides = snap.current;
    const result = layerDelta(
      active.layer,
      guides ? snapDelta(guides, raw, event.altKey) : raw,
    );
    const verified =
      result && guides
        ? guides.active.filter(({ axis, at }) => {
            const horizontal = axis === "x";
            const measured = active.layer.measured;
            const start = guides.box[axis];
            let edges: number[];
            if (measured) {
              const sizeAxis = horizontal ? "width" : "height";
              const px = result.look?.[sizeAxis];
              if (px === undefined || !result.resizedAxes?.includes(sizeAxis))
                return false;
              edges = [start + px * guides.scale];
            } else {
              const offset =
                ((result.placement?.[axis] ?? active.layer.placement[axis]) -
                  active.layer.placement[axis]) *
                guides.scale;
              const size = horizontal ? guides.box.width : guides.box.height;
              edges = [
                start + offset,
                start + offset + size / 2,
                start + offset + size,
              ];
            }
            return edges.some(
              (edge) => Math.abs(edge - at) <= guides.scale / 2 + 0.01,
            );
          })
        : [];
    setSnapLines(verified);
    return result;
  };
  const updateDrag = (event: PointerEvent<HTMLElement>) => {
    if (flow.pointerMove(event)) return;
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
    if (isLayerDrag(active)) {
      setLayerPreview(snappingPreview(active, event));
    } else if (active.kind === "artboard" && active.resize) {
      setPreview({ id: active.artboard, size: dragSize(pos, active.resize) });
    } else if (active.kind === "artboard") {
      setPreview({
        id: active.artboard,
        position: { x: clampPosition(pos.x), y: clampPosition(pos.y) },
      });
    } else {
      setCamera({ ...pos, scale: active.cameraScale });
    }
  };
  const finishDrag = (event: PointerEvent<HTMLElement>) => {
    const movedFlow = flow.finish(event);
    if (movedFlow !== undefined) {
      suppressClick.current = movedFlow;
      return;
    }
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    const geometry =
      isLayerDrag(active) && event.type === "pointerup" && suppressClick.current
        ? snappingPreview(active, event)
        : undefined;
    cancelDrag();
    if (isLayerDrag(active)) {
      if (event.type === "pointerup" && suppressClick.current) {
        const result = geometry;
        if (result) submitLayerGeometry(active.layer, result);
      }
      return;
    }
    if (
      event.type !== "pointerup" ||
      active.kind !== "artboard" ||
      !suppressClick.current
    )
      return;
    const pos = dragPoint(event, active);
    if (active.resize) {
      const size = dragSize(pos, active.resize);
      if (
        size.width !== active.resize.width ||
        size.height !== active.resize.height
      ) {
        setCamera(viewport);
        void updateArtboard(active.artboard, { size }, moveBase.current);
      }
      return;
    }
    const position = { x: clampPosition(pos.x), y: clampPosition(pos.y) };
    if (position.x !== active.origin.x || position.y !== active.origin.y) {
      // Freeze the overview camera so moving an Artboard doesn't recenter the drop.
      setCamera(viewport);
      void updateArtboard(active.artboard, { position }, moveBase.current);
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
      { kind: "pan" },
      !touchContent,
    );
  };
  const nudgeArtboard = (
    event: KeyboardEvent<HTMLButtonElement>,
    id: string,
    rect: ArtboardRect,
    resize = false,
  ) => {
    if (
      !canEdit ||
      event.repeat ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return;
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
    if (!canEdit || !event.isPrimary || event.button !== 0) return;
    moveBase.current = { version, layout: native.layout };
    drag.current = startDrag(
      event,
      resize ? { x: 0, y: 0 } : rect,
      viewport.scale,
      {
        kind: "artboard",
        artboard: artboardId,
        resize: resize ? rect : undefined,
      },
    );
  };
  const draftLayoutBase = propertyState?.base;
  let propertyPreview: ReturnType<typeof buildPropertyCommand> | undefined;
  if (
    editable &&
    element &&
    draftLayoutBase &&
    propertyState &&
    !propertyState.conflict &&
    Object.keys(propertyState.draft).some(
      (field) =>
        isPosition(field) && field.startsWith(`position.${element.id}.`),
    )
  ) {
    try {
      propertyPreview = buildPropertyCommand(
        draftLayoutBase,
        propertyState,
        !!workbenchRoot,
      );
    } catch {
      // An incomplete coordinate remains in Properties until it becomes valid.
    }
  }
  const acceptedGeometry = propertyState?.acceptedGeometry;
  if (
    !propertyPreview &&
    acceptedGeometry &&
    acceptedGeometry.version > version
  )
    propertyPreview = acceptedGeometry.command;
  const draftLayout = propertyPreview?.changes.find(
    ({ field }) => field === "layout",
  )?.value as DesignLayout | undefined;
  const draftAppearance = propertyPreview?.changes.find(
    ({ field }) => field === designAppearanceField(element?.id ?? ""),
  )?.value as DesignAppearance | undefined;
  const renderAppearance = pendingHead?.appearance ?? native.appearance;
  const changedLayer = layerPreview?.look
    ? layerPreview.id
    : draftAppearance && element?.id;
  const shownAppearance = changedLayer
    ? {
        ...renderAppearance,
        [changedLayer]: {
          value: layerPreview?.look ?? draftAppearance ?? null,
          revision: renderAppearance?.[changedLayer]?.revision ?? "",
        },
      }
    : renderAppearance;
  const modelForBoard = (board: Artboard) => {
    const draftLayer = draftLayout
      ?.flatMap(({ boards }) => boards)
      .find(({ id }) => id === board.id)
      ?.elements.find(({ id }) => element?.id === id);
    return {
      ...board,
      elements: visibleLayers(board).map((layer) => {
        if (layerPreview?.placement && layer.id === layerPreview.id)
          return { ...layer, placement: layerPreview.placement };
        if (draftLayer?.id === layer.id)
          return { ...layer, placement: draftLayer.placement };
        return layer;
      }),
    };
  };
  const geometryId =
    selectedIds.length === 1 &&
    !projectedChild &&
    element &&
    activeArtboard &&
    visibleLayers(activeArtboard).some(({ placement }) => placement) &&
    (clippedSelection !== element.id || isLayerDrag(drag.current))
      ? element.id
      : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: transforms and authored placement can move a shell without resizing.
  useLayoutEffect(() => {
    const host = canvas.current;
    const shell = host && geometryId ? layerShell(host, geometryId) : undefined;
    const board = shell?.closest("[data-artboard-content]");
    if (!host || !shell || !board) {
      setGeometryAnchor(undefined);
      return;
    }
    const update = () => {
      const root = host.getBoundingClientRect();
      const bounds = board.getBoundingClientRect();
      const rect = shell.getBoundingClientRect();
      const next = {
        left: Math.max(rect.left, bounds.left, root.left) - root.left,
        top:
          Math.max(rect.top, bounds.top, root.top + DESIGN_CANVAS_TOP) -
          root.top,
        right: Math.min(rect.right, bounds.right, root.right) - root.left,
        bottom: Math.min(rect.bottom, bounds.bottom, root.bottom) - root.top,
      };
      if (
        isLayerDrag(drag.current) &&
        (next.left >= next.right || next.top >= next.bottom)
      )
        return;
      setGeometryAnchor((old) =>
        old &&
        old.left === next.left &&
        old.top === next.top &&
        old.right === next.right &&
        old.bottom === next.bottom
          ? old
          : next,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(host);
    observer.observe(board);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [
    geometryId,
    viewport.x,
    viewport.y,
    viewport.scale,
    native.layout,
    native.appearance,
    layerPreview,
    pending,
    propertyState,
  ]);
  const onPositions = comments.onPositions;
  useEffect(() => {
    if (!projection) return;
    onPositions(
      comments.threads.flatMap(
        ({ id, anchor }): (FramePosition & { id: string })[] =>
          anchor.kind === "pin" && anchor.artboardId
            ? [
                {
                  id,
                  top: null,
                  state: pages.some(({ boards }) =>
                    boards.some(({ id: board }) => board === anchor.artboardId),
                  )
                    ? ("pin" as const)
                    : ("orphan" as const),
                },
              ]
            : anchor.kind === "text" && anchor.elementId
              ? [
                  {
                    id,
                    top: null,
                    state:
                      projection?.layer(anchor.elementId) === undefined
                        ? ("orphan" as const)
                        : projection?.layer(anchor.elementId)?.label ===
                            anchor.exact
                          ? ("exact" as const)
                          : ("partial" as const),
                  },
                ]
              : [],
      ),
    );
  }, [comments.threads, onPositions, projection, pages]);
  const style = {
    "--design-canvas-top": `${DESIGN_CANVAS_TOP}px`,
    "--oa-board-gap": `${source.fields["token.spacing"].value}px`,
    "--oa-board-corner": `${source.fields["component.button.corner"].value}px`,
  } as CSSProperties;

  const chooseBoard = (id: string, focus = false) => {
    setHand(false);
    onSelect({ page: page?.id, artboard: id, focus });
  };
  const locate = () => onSelect({ ...selection, focus: true });
  const inlineBox =
    inline &&
    canvas.current &&
    layerShell(canvas.current, inline.id)?.getBoundingClientRect();
  const canvasBox = canvas.current?.getBoundingClientRect();
  const inlinePosition =
    inlineBox &&
    canvasBox &&
    inlineBox.right > canvasBox.left &&
    inlineBox.left < canvasBox.right &&
    inlineBox.bottom > canvasBox.top &&
    inlineBox.top < canvasBox.bottom
      ? {
          left: Math.max(
            0,
            Math.min(inlineBox.left - canvasBox.left, canvasBox.width - 225),
          ),
          top: Math.max(
            DESIGN_CANVAS_TOP,
            Math.min(inlineBox.top - canvasBox.top, canvasBox.height - 115),
          ),
        }
      : { left: 12, top: DESIGN_CANVAS_TOP };
  const renderLayers = (board: Artboard) => (
    <DesignLayers
      board={{ ...board, elements: visibleLayers(board) }}
      labelOf={layerLabel}
      requireParent={Boolean(workbenchRoot)}
      validParentIds={
        new Set(
          board.elements
            .filter(({ kind }) => kind === "container")
            .map(({ id }) => id),
        )
      }
      structureBlocked={
        projectedChild
          ? "Edit Main to change this layer’s structure."
          : element?.id === workbenchRoot && workbenchRoot
            ? "The Main root stays in place."
            : undefined
      }
      selected={board.id === selectedArtboard ? element : undefined}
      selectedIds={selectedIds}
      select={(id, extend) => {
        setHand(false);
        selectLayer(id, !!extend);
      }}
      parentDisabled={!canEdit}
      changeParent={
        editable &&
        !propertiesDirty &&
        selectedIds.length < 2 &&
        !projectedChild &&
        (!workbenchRoot || element?.id !== workbenchRoot)
          ? changeParent
          : undefined
      }
      duplicate={
        canEdit &&
        !propertiesDirty &&
        !projectedChild &&
        (!workbenchRoot || element?.id !== workbenchRoot) &&
        (authoredLayer?.kind === "instance" ||
          !containsInstance(copiedLayers)) &&
        elementCount + copiedLayers.length <= 96
          ? () => void duplicateLayer()
          : undefined
      }
      duplicateReason={
        authoredLayer?.kind !== "instance" && containsInstance(copiedLayers)
          ? "Duplicate linked instances individually."
          : undefined
      }
      reorderHandle={
        allowFlow && board.id === selectedArtboard
          ? (id) => {
              if (flowPeers(board.elements, id).length < 2) return;
              return {
                onPointerDown: (event) => {
                  const host = event.currentTarget.closest<HTMLElement>(
                    "section[aria-label$=' layers']",
                  );
                  if (host)
                    flow.pointerDown(
                      event,
                      id,
                      board,
                      host,
                      commitFlow(board, id),
                      true,
                    );
                },
                onPointerMove: (event) => {
                  flow.pointerMove(event);
                },
                onPointerUp: (event) => {
                  flow.finish(event);
                },
                onPointerCancel: (event) => {
                  flow.finish(event);
                },
                onLostPointerCapture: (event) => {
                  flow.finish(event);
                },
                onKeyDown: (event) =>
                  flow.key(event, id, board, commitFlow(board, id)),
              };
            }
          : undefined
      }
      move={canEdit ? moveLayer : undefined}
      remove={commands.removeLayer.disabledReason ? undefined : removeLayer}
      confirm={confirmDelete === "layer" && board.id === selectedArtboard}
      restoreKeyboardFocus={restoreDeleteFocus}
      setConfirm={(open) => {
        if (open) void runDesignCommand(commands.removeLayer);
        else setConfirmDelete(undefined);
      }}
    />
  );
  const componentSection = !workbenchRoot && !compact && (
    <section
      aria-label="Components"
      className="grid gap-2 border-t border-border p-3"
    >
      <h2 className="text-xs font-semibold">Components</h2>
      {editable &&
        authoredLayer?.kind === "container" &&
        selectedIds.length === 1 && (
          <Button
            size="sm"
            variant="outline"
            disabled={
              !canEdit || propertiesDirty || containsInstance(copiedLayers)
            }
            title={
              containsInstance(copiedLayers)
                ? "A Main cannot contain a linked instance."
                : undefined
            }
            onClick={() => setComponentName(label ?? "Component")}
          >
            Create component
          </Button>
        )}
      {Object.entries(components?.definitions ?? {}).map(([id, definition]) => {
        const inUse = Object.values(components?.instances ?? {}).some(
          ({ definitionId }) => definitionId === id,
        );
        return (
          <div key={id} className="grid gap-1 border-t border-border py-2">
            <p className="break-words text-sm font-medium">{definition.name}</p>
            {editable && (
              <div className="flex flex-wrap gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canEdit || propertiesDirty}
                  onClick={(event) => openMain(id, event.currentTarget)}
                >
                  Edit Main
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={
                    !canEdit ||
                    !activeArtboard ||
                    propertiesDirty ||
                    elementCount + definition.nodes.length > 96
                  }
                  onClick={() => insertLinked(id)}
                >
                  Insert instance
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canEdit || propertiesDirty}
                  onClick={() =>
                    void componentOp({
                      kind: "duplicateDefinition",
                      definitionId: id,
                      componentsRevision: componentRevision,
                      newDefinitionId: crypto.randomUUID(),
                      name: `${definition.name.slice(0, 155)} copy`,
                      nodeIdsByNodeId: Object.fromEntries(
                        definition.nodes.map(({ id: nodeId }) => [
                          nodeId,
                          crypto.randomUUID(),
                        ]),
                      ),
                    })
                  }
                >
                  Duplicate Main
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canEdit || inUse || propertiesDirty}
                  title={
                    inUse
                      ? "Detach or remove linked instances first."
                      : undefined
                  }
                  onClick={() =>
                    void componentOp({
                      kind: "deleteDefinition",
                      definitionId: id,
                      componentsRevision: componentRevision,
                    })
                  }
                >
                  Delete Main
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
  const leftPanel = (
    <>
      <section className="grid gap-2 border-b border-border p-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold">Pages</h2>
          {editable && !workbenchRoot && (
            <DesignPageDialog
              rename={
                page &&
                (canEdit ||
                  (pendingRenameId === page.id && commit.status === "error"))
                  ? { id: page.id, name: page.name }
                  : undefined
              }
              disabled={!canEdit || pages.length >= 12}
              save={savePage}
              saveRename={(id, name) => savePage(name, id)}
            />
          )}
        </div>
        <nav className="grid gap-1" aria-label="Design pages">
          {pages.map(({ id, name }) => (
            <Button
              key={id}
              size="sm"
              className="w-full min-w-0 justify-start aria-[current=page]:bg-[var(--oa-accent-soft)] aria-[current=page]:text-[var(--oa-accent-fg)]"
              variant={id === page?.id ? "secondary" : "ghost"}
              aria-current={id === page?.id ? "page" : undefined}
              onClick={() => {
                onSelect({ page: id });
              }}
            >
              <File aria-hidden="true" />
              <span className="truncate">{name}</span>
            </Button>
          ))}
        </nav>
      </section>
      <section
        className="min-h-0 flex-1 space-y-2 overflow-auto p-3"
        aria-label="Layers"
        ref={(node) => {
          if (node) node.scrollTop = layerScroll.current;
        }}
        onScroll={(event) => {
          layerScroll.current = event.currentTarget.scrollTop;
        }}
      >
        <h2 className="text-xs font-semibold">Layers</h2>
        <input
          aria-label="Search layers"
          placeholder="Search layers"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-full rounded border border-border bg-background px-2 py-1.5 text-sm"
        />
        {search.trim() ? (
          <ul className="space-y-1">
            {pages.flatMap((resultPage) =>
              resultPage.boards.flatMap((board) =>
                [
                  { id: board.id, name: board.name, board: true },
                  ...visibleLayers(board).map(({ id, kind }) => ({
                    id,
                    name: layerLabel(id) ?? kind,
                    board: false,
                  })),
                ]
                  .filter(({ name }) =>
                    name
                      .toLocaleLowerCase()
                      .includes(search.trim().toLocaleLowerCase()),
                  )
                  .map((item) => {
                    const target: DesignSelection = item.board
                      ? { page: resultPage.id, artboard: item.id }
                      : {
                          page: resultPage.id,
                          element: item.id,
                          selectedIds: [item.id],
                        };
                    const ancestors = item.board
                      ? []
                      : layerPath(visibleLayers(board), item.id).slice(0, -1);
                    const context = [
                      resultPage.name,
                      board.name,
                      ...ancestors,
                    ].join(" / ");
                    return (
                      <li key={item.id} className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-pressed={
                            item.board
                              ? selection.artboard === item.id && !element
                              : selectedIds.includes(item.id)
                          }
                          className="h-auto min-w-0 flex-1 flex-col items-start gap-0 py-1.5 aria-pressed:bg-[var(--oa-accent-soft)]"
                          onClick={() => {
                            setHand(false);
                            onSelect(target);
                          }}
                        >
                          <span className="max-w-full truncate">
                            {item.name}
                          </span>
                          <span
                            title={context}
                            className="max-w-full whitespace-normal break-words text-left text-xs text-muted-foreground"
                          >
                            {context}
                          </span>
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-10"
                          aria-label={`Locate ${item.name} in ${context}`}
                          title={`Locate ${item.name}`}
                          onClick={() => {
                            setHand(false);
                            onSelect({ ...target, focus: true });
                            if (drawer === "layers") setDrawer(undefined);
                          }}
                        >
                          <Crosshair />
                        </Button>
                      </li>
                    );
                  }),
              ),
            )}
          </ul>
        ) : (
          artboards.map((board) => (
            <div key={board.id}>
              <div className="flex items-center">
                <Button
                  variant={
                    board.id === selectedArtboard ? "secondary" : "ghost"
                  }
                  aria-pressed={board.id === selectedArtboard}
                  className="min-w-0 flex-1 justify-start aria-pressed:bg-[var(--oa-accent-soft)] aria-pressed:text-[var(--oa-accent-fg)]"
                  size="sm"
                  onClick={() => chooseBoard(board.id)}
                >
                  <Layers />
                  <span className="truncate">{board.name}</span>
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Locate ${board.name}`}
                  title={`Locate ${board.name}`}
                  onClick={() => {
                    chooseBoard(board.id, true);
                    if (drawer === "layers") setDrawer(undefined);
                  }}
                >
                  <Crosshair />
                </Button>
              </div>
              {renderLayers(board)}
            </div>
          ))
        )}
      </section>
      {componentSection}
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        {artboards.length} artboards · {elementCount} layers
      </p>
    </>
  );
  const boardIndex = rects.findIndex(
    (_, index) => artboards[index].id === selectedArtboard,
  );
  const selected = !!selectionBoard && !!(element || selection.artboard);
  useLayoutEffect(() => {
    if (
      !selected &&
      propertyFocus.current &&
      document.activeElement === document.body
    ) {
      canvas.current?.focus({ preventScroll: true });
    }
    if (!selected) propertyFocus.current = false;
  }, [selected]);
  const activeTab = compact || !properties ? "inspect" : tab;
  const rightPanel = selected && selectionBoard && (
    <>
      {!compact && (
        <div className="flex min-h-12 items-center justify-between px-4">
          <h2 className="text-sm font-semibold">Properties</h2>
          {!workbenchRoot &&
            selection.artboard &&
            !element &&
            imageBase &&
            !saving && (
              <DesignArtboardPreview
                title={selectionBoard.name}
                url={
                  new URL(designBoardPath(selectionBoard.id), imageBase).href
                }
                sandbox={SANDBOX}
              />
            )}
        </div>
      )}
      {!compact && properties && (
        <div
          role="tablist"
          aria-label="Properties views"
          className="mx-4 mb-3 grid grid-cols-2 rounded-md border border-border bg-muted/40 p-0.5"
          onKeyDown={(event) => {
            if (
              componentDirty ||
              !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
            )
              return;
            event.preventDefault();
            const next =
              event.key === "Home"
                ? "design"
                : event.key === "End"
                  ? "inspect"
                  : tab === "design"
                    ? "inspect"
                    : "design";
            setTab(next);
            event.currentTarget
              .querySelectorAll<HTMLButtonElement>("button")
              [next === "design" ? 0 : 1]?.focus();
          }}
        >
          {(["design", "inspect"] as const).map((key) => (
            <Button
              key={key}
              id={`${propertyIds}-${key}`}
              role="tab"
              disabled={componentDirty}
              aria-selected={activeTab === key}
              aria-controls={`${propertyIds}-content`}
              tabIndex={activeTab === key ? 0 : -1}
              size="sm"
              variant={activeTab === key ? "outline" : "ghost"}
              className="capitalize aria-selected:bg-card aria-selected:text-[var(--oa-accent-fg)]"
              onClick={() => setTab(key)}
            >
              {key}
            </Button>
          ))}
        </div>
      )}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: both the tabpanel and region roles support accessible names. */}
      <div
        id={`${propertyIds}-content`}
        role={compact || !properties ? "region" : "tabpanel"}
        aria-label={
          compact || !properties
            ? "Inspection"
            : activeTab === "design"
              ? "Design"
              : "Inspect"
        }
        className="min-h-0 flex-1 overflow-auto border-t border-border"
      >
        {activeTab === "design" ? (
          <div className="px-4">
            <div className="border-b border-border py-3">
              <p className="text-xs uppercase text-muted-foreground">
                {selectedIds.length > 1
                  ? "Selection"
                  : (selectedEffective?.layer.kind ??
                    element?.kind ??
                    "Artboard")}
              </p>
              <h3 className="mt-1 break-words text-sm font-semibold">
                {selectedIds.length > 1
                  ? `${selectedIds.length} layers`
                  : (label ?? selectedBoardName)}
              </h3>
            </div>
            {canEdit &&
              !compact &&
              !hand &&
              (!inline || (inline.id === element?.id && !inline.visible)) &&
              selectedIds.length === 1 &&
              element &&
              ["heading", "text", "button"].includes(element.kind) &&
              Object.keys(propertyState?.draft ?? {}).every(
                (field) => field === designElementField(element.id),
              ) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="my-2"
                  onClick={() => openInline(element.id)}
                >
                  Edit text on Canvas
                </Button>
              )}
            {allowFlow &&
              !inline &&
              selectedIds.every(
                (id) =>
                  id !== definitionGeometry?.rootId &&
                  selectionBoard.elements.some((layer) => layer.id === id),
              ) && (
                <div className="flex flex-wrap gap-2 border-b border-border py-2">
                  {selectedIds.length > 1 && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void measureSelection("group")}
                      >
                        Group
                      </Button>
                      <label
                        className="sr-only"
                        htmlFor={`${propertyIds}-align`}
                      >
                        Align layers
                      </label>
                      <select
                        id={`${propertyIds}-align`}
                        className="h-[30px] rounded-md border border-[var(--oa-border-strong)] bg-[var(--oa-surface)] px-2 text-[length:var(--oa-text-sm)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-focus)]"
                        value=""
                        onChange={(event) => {
                          const [axis, edge] = event.currentTarget.value.split(
                            ":",
                          ) as ["x" | "y", "start" | "center" | "end"];
                          if (axis && edge)
                            void measureSelection("align", axis, edge);
                        }}
                      >
                        <option value="">Align layers</option>
                        <option value="x:start">Align left</option>
                        <option value="x:center">
                          Align horizontal centers
                        </option>
                        <option value="x:end">Align right</option>
                        <option value="y:start">Align top</option>
                        <option value="y:center">Align vertical centers</option>
                        <option value="y:end">Align bottom</option>
                      </select>
                      {selectedIds.some(
                        (id) =>
                          selectionBoard.elements.find(
                            (layer) => layer.id === id,
                          )?.placement,
                      ) &&
                        selectedIds.some(
                          (id) =>
                            !selectionBoard.elements.find(
                              (layer) => layer.id === id,
                            )?.placement,
                        ) && (
                          <label className="flex min-h-10 items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              checked={alignKeepFlow}
                              onChange={(event) =>
                                setAlignKeepFlow(event.currentTarget.checked)
                              }
                            />
                            Keep Flow layers in place
                          </label>
                        )}
                    </>
                  )}
                  {selectedIds.length === 1 &&
                    authoredLayer?.kind === "container" &&
                    selectionBoard.elements.some(
                      ({ parentId }) => parentId === authoredLayer.id,
                    ) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void measureSelection("ungroup")}
                      >
                        Ungroup
                      </Button>
                    )}
                </div>
              )}
            {selectedEffective &&
            lineage &&
            components?.instances[lineage.instanceId] ? (
              <DesignInstanceProperties
                key={selectedEffective.layer.id}
                selected={{ ...selectedEffective, lineage }}
                instance={components.instances[lineage.instanceId]}
                native={native}
                version={version}
                commit={commit}
                editable={editable}
                disabled={
                  saving ||
                  !!failedCanvas ||
                  (!!propertyState &&
                    Object.keys(propertyState.draft).length > 0)
                }
                measure={() =>
                  canvas.current
                    ? measureLayer(
                        canvas.current,
                        selectedEffective.layer.id,
                        selectedEffective.layer.parentId,
                        viewport.scale,
                      )
                    : undefined
                }
                onContentChange={
                  ["heading", "text", "button"].includes(
                    selectedEffective.layer.kind,
                  )
                    ? (field, value) =>
                        changeProjectedContent(
                          selectedEffective.layer.id,
                          field,
                          value,
                        )
                    : undefined
                }
                labelDraft={
                  inline?.projected && inline.id === selectedEffective.layer.id
                    ? {
                        values: inline.content ?? {},
                        owner: inline.visible ? "canvas" : "properties",
                        error: inline.error,
                        conflict: inline.conflict,
                        save: saveInline,
                        cancel: closeInline,
                        rebase: reviewInline,
                      }
                    : undefined
                }
                onDirty={setComponentDirty}
                onSaved={setComponentUntil}
                editMain={(trigger) => openMain(lineage.definitionId, trigger)}
                detach={() =>
                  void componentOp({
                    kind: "detachInstances",
                    ...componentRevisions,
                    instanceIds: [lineage.instanceId],
                  })
                }
              />
            ) : (
              properties?.(
                creatingLayer,
                shapeSize?.id === element?.id ? shapeSize : undefined,
              )
            )}
          </div>
        ) : (
          <DesignInspect
            key={element?.id ?? selectionBoard.id}
            board={selectionBoard}
            rect={rects[boardIndex]}
            layer={
              authoredLayer?.kind === "instance"
                ? selectedEffective?.layer
                : element?.kind === "instance"
                  ? undefined
                  : element
            }
            projection={projection}
            count={selectedIds.length}
            native={native}
            canvas={canvas}
          />
        )}
      </div>
    </>
  );
  useLayoutEffect(() => {
    if (editingDefinition || !mainFocus.current) return;
    const { trigger, layerId } = mainFocus.current;
    mainFocus.current = undefined;
    if (
      trigger.isConnected &&
      !trigger.disabled &&
      trigger.getClientRects().length
    ) {
      trigger.focus({ preventScroll: true });
      if (document.activeElement === trigger) return;
    }
    if (
      layerId &&
      workspace.current &&
      focusLayerRow(workspace.current, layerId)
    )
      return;
    canvas.current?.focus({ preventScroll: true });
  }, [editingDefinition]);
  const openMain = (id: string, trigger: HTMLButtonElement) => {
    if (propertiesDirty || saving) return;
    const ancestry: string[] = [];
    let ancestor = element;
    while (ancestor) {
      ancestry.push(ancestor.id);
      ancestor = selectedLayers?.find(({ id }) => id === ancestor?.parentId);
    }
    mainOrigin.current = {
      page: page?.id,
      artboard: selectedArtboard,
      ancestry,
      camera: viewport,
      trigger,
    };
    setCamera(viewport);
    setEditingDefinition(id);
  };
  const mainWorkspace = editingDefinition && (
    <DesignMainWorkspace
      key={editingDefinition}
      artifactId={artifactId}
      definitionId={editingDefinition}
      source={source}
      native={native}
      version={version}
      imageBase={imageBase}
      commit={commit}
      comments={comments}
      onClose={(readyVersion, survivingNodes) => {
        setEditingDefinition(undefined);
        if (readyVersion !== undefined)
          setComponentUntil((previous) => Math.max(previous, readyVersion));
        const origin = mainOrigin.current;
        mainOrigin.current = undefined;
        const next = origin?.ancestry
          .map((id) => projection?.layer(id))
          .find(
            (node) =>
              node &&
              (!node.lineage ||
                !survivingNodes ||
                node.lineage.definitionId !== editingDefinition ||
                survivingNodes.has(node.lineage.definitionNodeId)),
          );
        const artboard = next?.boardId ?? origin?.artboard;
        const restoredPage =
          pages.find(({ boards }) =>
            boards.some(({ id }) => id === artboard),
          ) ??
          pages.find(({ id }) => id === origin?.page) ??
          pages[0];
        if (origin && restoredPage) {
          if (restoredPage.id === origin.page)
            setCameraByPage((previous) => ({
              ...previous,
              [restoredPage.id]: origin.camera,
            }));
          mainFocus.current = {
            trigger: origin.trigger,
            layerId: next?.layer.id,
          };
        }
        changeSelection({
          page: restoredPage?.id,
          artboard: next
            ? undefined
            : restoredPage?.boards.some(({ id }) => id === artboard)
              ? artboard
              : restoredPage?.boards[0]?.id,
          element: next?.layer.id,
          focus: false,
        });
      }}
    />
  );
  const sourceFailed = canvasIntent?.target.operation === "html-source";
  const inlineFailed =
    sourceFailed || canvasIntent?.target.operation === "html-inline-text";
  const saveErrorBar =
    htmlEnabled && editable && (error || failedCanvas) ? (
      <DesignSaveErrorBar
        error={{
          kind: commit.status === "conflict" ? "conflict" : "error",
          message: error || commit.error || "Couldn't save Design changes.",
        }}
        target={
          (inlineFailed &&
            artboards.find(
              (board) => board.id === canvasIntent?.target.artboard,
            )?.src) ||
          failedLayerLabel ||
          artboards.find((board) => board.id === canvasIntent?.target.artboard)
            ?.name ||
          page?.name
        }
        currentVersion={
          (commit.errorDetails as { currentVersion?: number } | undefined)
            ?.currentVersion
        }
        busy={saving}
        retryLabel={
          canvasIntent &&
          ["geometry", "layer-geometry"].includes(
            canvasIntent.target.operation ?? "",
          )
            ? "Retry position or size"
            : canvasIntent?.target.operation === "rename-page"
              ? "Retry page rename"
              : sourceFailed
                ? "Retry source save"
                : inlineFailed
                  ? "Retry text edit"
                  : "Retry Canvas change"
        }
        onRetry={
          failedCanvas &&
          commit.retryable &&
          (!failedLayerId || failedLayerLabel)
            ? () =>
                void ("componentOp" in canvasIntent.command
                  ? sendComponent(canvasIntent)
                  : inlineFailed
                    ? sendInline(canvasIntent)
                    : sendLayout(canvasIntent))
            : undefined
        }
        onReview={
          failedCanvas &&
          commit.status === "conflict" &&
          failedLayerId &&
          failedLayerLabel
            ? () => {
                commit.clearError("canvas");
                setError("");
                onSelect({
                  page: canvasIntent.target.page,
                  artboard: canvasIntent.target.artboard,
                  element: failedLayerId,
                  focus: true,
                });
              }
            : undefined
        }
        onDiscard={() => {
          commit.clearError("canvas");
          if (inlineFailed) dropInlineQueue();
          setPreview(undefined);
          setError("");
        }}
        onReloadLatest={() => {
          commit.clearError("canvas");
          if (inlineFailed) dropInlineQueue();
          setPreview(undefined);
          setError("");
          void queryClient.invalidateQueries({
            queryKey: qk.artifact(artifactId),
          });
          void queryClient.invalidateQueries({
            queryKey: ["design", artifactId],
          });
        }}
      />
    ) : null;
  const workspaceView = (
    <section
      ref={workspace}
      data-design-workspace
      aria-label="Design workspace"
      aria-hidden={editingDefinition ? true : undefined}
      inert={Boolean(editingDefinition)}
      className={
        htmlEnabled
          ? "relative isolate flex min-h-0 flex-1 bg-background"
          : "absolute inset-0 isolate flex bg-background"
      }
      style={editingDefinition ? { ...style, visibility: "hidden" } : style}
      onKeyDown={onWorkspaceKey}
    >
      {measured && (
        <DesignMeasuredDialog
          measured={measured}
          source={source}
          version={version}
          artifactId={artifactId}
          imageVersion={assetVersion ?? version}
          imageBase={imageBase}
          saving={commit.status === "saving" || !!definitionGeometry?.busy}
          failure={
            definitionGeometry?.error ??
            (canvasIntent?.target.operation === "measured-edit"
              ? commit.error
              : undefined)
          }
          retryable={definitionGeometry?.retryable ?? commit.retryable}
          cancel={cancelMeasured}
          save={() => void saveMeasured()}
        />
      )}
      {inline && !inline.visible && element?.id !== inline.id && (
        <div className="absolute top-14 right-4 z-40 flex items-center gap-2 rounded-md border border-border bg-card p-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => openInline(inline.id)}
          >
            Continue editing {inline.label}
          </Button>
        </div>
      )}
      {flow.indicator && (
        <div
          data-design-flow-insertion
          aria-hidden="true"
          className="pointer-events-none fixed z-50 bg-primary"
          style={flow.indicator.rect}
        />
      )}
      <p aria-live="polite" className="sr-only">
        {flow.message}
      </p>
      <Dialog
        open={componentName !== undefined}
        onOpenChange={(open) => {
          if (!open) setComponentName(undefined);
        }}
      >
        <DialogContent>
          <DialogTitle>Create component</DialogTitle>
          <DialogDescription>
            The selected container becomes the first linked instance.
          </DialogDescription>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!componentName?.trim() || !authoredLayer || !activeArtboard)
                return;
              const operation: DesignComponentOp = {
                kind: "createFromSelection",
                ...componentRevisions,
                boardId: activeArtboard.id,
                rootLayerId: authoredLayer.id,
                definitionId: crypto.randomUUID(),
                name: componentName.trim(),
                nodeIdsByLayerId: Object.fromEntries(
                  copiedLayers.map(({ id }) => [id, crypto.randomUUID()]),
                ),
              };
              setComponentName(undefined);
              void componentOp(operation);
            }}
          >
            <label className="grid gap-1 text-sm">
              Component name
              <input
                className="h-9 rounded-md border border-input bg-background px-2"
                required
                maxLength={160}
                value={componentName ?? ""}
                onChange={(event) =>
                  setComponentName(event.currentTarget.value)
                }
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setComponentName(undefined)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!canEdit || !componentName?.trim()}
              >
                Create component
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      {!compact && (
        <aside
          aria-label="Pages and layers"
          className={`flex shrink-0 flex-col border-r border-border bg-card ${leftOpen ? "w-[230px]" : "w-14"}`}
        >
          <div className="flex justify-end p-2">
            <Button
              variant="outline"
              size="icon"
              aria-expanded={leftOpen}
              aria-label="Pages and layers"
              className="size-10"
              title="Pages and layers"
              aria-haspopup={!canExpandLayers ? "dialog" : undefined}
              onClick={(event) => toggleLayers(event.currentTarget, !leftOpen)}
            >
              {leftOpen ? (
                <PanelLeftClose {...designIcon} />
              ) : (
                <PanelLeftOpen {...designIcon} />
              )}
            </Button>
          </div>
          {leftOpen ? (
            leftPanel
          ) : (
            <Button
              variant="ghost"
              size="icon"
              className="mx-auto size-10"
              aria-label="Show layers"
              title="Show layers"
              aria-haspopup={!canExpandLayers ? "dialog" : undefined}
              onClick={(event) => toggleLayers(event.currentTarget, true)}
            >
              <Layers />
            </Button>
          )}
        </aside>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-muted/40">
        {phoneFit && activeHtml && (
          <div className="oa-design-done-bar" data-design-done-bar="">
            <span className="truncate">
              Interactive ·{" "}
              {artboards.find((board) => board.id === activeHtml)?.name}
            </span>
            <button
              type="button"
              className="oa-design-done-btn"
              data-design-done=""
              onClick={() => setActiveHtml(undefined)}
            >
              Done
            </button>
          </div>
        )}
        {htmlEnabled && activeHtml && !compact && !sourceTarget && (
          <div
            role="status"
            data-design-canvas-hint={inlineActive ? "inline" : "interactive"}
            className="oa-design-canvas-hint"
          >
            <span>
              {inlineActive ? (
                <>
                  <strong>Inline edit:</strong> Click text to edit (silent
                  auto-save)
                </>
              ) : (
                <>
                  <strong>Interactive:</strong>{" "}
                  {artboards.find((board) => board.id === activeHtml)?.name}{" "}
                  (shield off)
                </>
              )}
            </span>
            {inlineAllowed &&
              isDesignHtmlArtboard(
                artboards.find((board) => board.id === activeHtml) ?? {},
              ) && (
                <button
                  type="button"
                  className="oa-design-hint-toggle"
                  data-design-inline-edit-toggle=""
                  aria-pressed={inlineActive}
                  onClick={() => {
                    if (inlineActive) exitInline(false);
                    else {
                      setAskAnchor(null);
                      setInlineBoard(activeHtml);
                    }
                  }}
                >
                  Edit text
                </button>
              )}
            <kbd>Esc</kbd>
            {!inlineActive && (
              <span className="text-muted-foreground">to pan canvas</span>
            )}
          </div>
        )}
        {sourceTarget && isDesignHtmlArtboard(sourceTarget) && (
          <Suspense fallback={null}>
            <LazyDesignHtmlSourcePane
              src={sourceTarget.src}
              version={version}
              maxBytes={DESIGN_HTML_ARTBOARD_MAX_BYTES}
              loadKey={`${version}:${sourceFile ?? ""}`}
              load={loadSource}
              previewSize={sourceSize}
              previewLabel={`Saved ${sourceTarget.name}`}
              canApply={editable && commit.canSubmit}
              saving={saving}
              onApply={applySource}
              onClose={() => setSourceBoard(undefined)}
              onDirtyChange={(dirty) => {
                sourceDirty.current = dirty;
              }}
              closeRequest={sourceCloseRequest}
              preview={
                <HtmlArtboardFrame
                  id={`${sourceTarget.id}-source-preview`}
                  name={sourceTarget.name}
                  file={sourceFile ?? designHtmlFilePath(sourceTarget.src)}
                  height={sourceSize.height}
                  width={sourceSize.width}
                  imageBase={imageBase}
                  live={!!imageBase}
                  active={false}
                  onSelect={() => undefined}
                  onActivate={() => undefined}
                  onDeactivate={() => undefined}
                />
              }
            />
          </Suspense>
        )}
        {htmlEnabled && !activeHtml && htmlCount > DESIGN_HTML_LIVE_FRAMES && (
          <div
            role="status"
            data-design-canvas-hint="virtualized"
            data-compact={compact ? "" : undefined}
            className="oa-design-canvas-hint"
          >
            {compact ? (
              <span>
                {liveHtml.size} / {htmlCount} live iframes (cap{" "}
                {DESIGN_HTML_LIVE_FRAMES})
              </span>
            ) : (
              <span>
                <strong>Viewport Virtualization:</strong> {liveHtml.size} /{" "}
                {htmlCount} live iframes mounted (cap ={" "}
                {DESIGN_HTML_LIVE_FRAMES})
              </span>
            )}
          </div>
        )}
        {!(htmlEnabled && !compact) && !(phoneFit && activeHtml) && (
          <div className="absolute top-3 right-4 z-30">
            <DesignZoom
              scale={viewport.scale}
              zoom={zoom}
              fit={() => setCamera(undefined)}
            />
          </div>
        )}
        <p
          title={selectionPath.join(" / ")}
          className="pointer-events-none absolute top-4 left-4 z-20 max-w-[60%] truncate text-xs text-muted-foreground"
        >
          {[page?.name, ...selectionPath].filter(Boolean).join(" / ")}
          {clippedSelection && clippedSelection === element?.id && (
            <>
              {" "}
              · <span>Outside Artboard</span>
            </>
          )}
          {saving && !htmlEnabled && (
            <>
              {" "}
              · <span role="status">Saving Canvas…</span>
            </>
          )}
        </p>
        {selected && boardIndex >= 0 && !hand && !(phoneFit && activeHtml) && (
          <div
            ref={selectionActions}
            className="absolute z-20 flex -translate-x-1/2 items-center gap-1 rounded-lg border border-border bg-card p-1 shadow-sm"
            style={{
              left: actionAnchor?.fitted
                ? actionAnchor.x
                : `clamp(${element ? 84 : 33}px, ${actionAnchor?.x ?? viewport.x + (rects[boardIndex].x + rects[boardIndex].width / 2) * viewport.scale}px, calc(100% - ${element ? 84 : 33}px))`,
              top: `clamp(54px, ${actionAnchor?.y ?? viewport.y + rects[boardIndex].y * viewport.scale - 80}px, calc(100% - 112px))`,
            }}
          >
            {selectedIds.length > 1 && (
              <span className="whitespace-nowrap px-1 text-xs">
                {selectedIds.length} selected
              </span>
            )}
            {selectedIds.length > 1 && editable && properties && (
              <Button
                size="icon"
                variant="ghost"
                className="size-10"
                aria-label="Edit selected layers"
                title="Edit selected layers"
                onClick={() => {
                  setTab("design");
                  document.getElementById(`${propertyIds}-design`)?.focus();
                }}
              >
                <SlidersHorizontal />
              </Button>
            )}
            <Button
              size="icon"
              variant="ghost"
              aria-label="Locate selection"
              className="size-10"
              title="Locate selection"
              onClick={locate}
            >
              <Crosshair />
            </Button>
            {!workbenchRoot &&
              element &&
              label &&
              selectedIds.length === 1 &&
              comments.enabled &&
              comments.canComment && (
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Comment on element"
                  className="size-10"
                  title="Comment on element"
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
                  <MessageSquarePlus />
                </Button>
              )}
          </div>
        )}
        {askAllowed && askAnchor && (
          <DesignAskComposer
            selection={askSelection}
            artifactId={artifactId}
            guest={comments.guest}
            canMention={comments.canMention}
            anchor={askAnchor}
            onClose={() => setAskAnchor(null)}
          />
        )}
        {phoneFit && !activeHtml && artboards.length > 1 && (
          <div className="oa-design-stepper" data-design-stepper-bar="">
            <button
              type="button"
              className="oa-design-step-btn"
              data-design-step-prev=""
              aria-label="Previous board"
              disabled={focusAt <= 0}
              onClick={() => stepBoard(-1)}
            >
              <ChevronLeft {...designIcon} />
            </button>
            <span data-design-stepper="" role="status">
              {focusAt + 1} / {artboards.length}
            </span>
            <button
              type="button"
              className="oa-design-step-btn"
              data-design-step-next=""
              aria-label="Next board"
              disabled={focusAt >= artboards.length - 1}
              onClick={() => stepBoard(1)}
            >
              <ChevronRight {...designIcon} />
            </button>
          </div>
        )}
        <div
          className={
            htmlEnabled
              ? "oa-float-pill absolute inset-x-0 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 mx-auto w-fit"
              : "absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-1/2 z-30 flex -translate-x-1/2 rounded-xl border border-border bg-card p-1 shadow-sm"
          }
          ref={pillRef}
          data-design-float-pill={htmlEnabled ? "" : undefined}
          data-tight={htmlEnabled && pillTight ? "" : undefined}
          style={phoneFit && activeHtml ? { display: "none" } : undefined}
        >
          {phoneFit ? (
            <>
              <button
                type="button"
                className="oa-fb-btn"
                data-design-tool="canvas"
                aria-pressed="true"
                onClick={() => {
                  setDrawer(undefined);
                  setAskAnchor(null);
                  setPresenting(false);
                }}
              >
                Canvas
              </button>
              {artboards.length > 0 && (
                <button
                  type="button"
                  className="oa-fb-btn"
                  data-design-tool="present"
                  onClick={startPresent}
                >
                  Present
                </button>
              )}
              {askAllowed && (
                <DesignAskTrigger open={!!askAnchor} onToggle={toggleAsk} />
              )}
            </>
          ) : compact ? (
            <>
              <DesignReviewButton
                label="Pages and layers"
                onClick={(event) => {
                  drawerTrigger.current = event.currentTarget;
                  setDrawer("layers");
                }}
              >
                <Layers {...designIcon} />
              </DesignReviewButton>
              <DesignReviewButton
                label="Comments"
                hint={openComments ? "Comments" : "Comments are unavailable"}
                aria-disabled={!openComments}
                onClick={(event) => {
                  if (!openComments) return;
                  // WebKit clicks do not focus buttons.
                  event.currentTarget.focus({ preventScroll: true });
                  setDrawer(undefined);
                  openComments();
                }}
              >
                <MessageSquare {...designIcon} />
              </DesignReviewButton>
              <DesignReviewButton
                label="Read-only properties"
                hint={
                  selected
                    ? "Read-only properties"
                    : "Select an item to inspect"
                }
                aria-disabled={!selected}
                onClick={(event) => {
                  if (selected) {
                    drawerTrigger.current = event.currentTarget;
                    setDrawer("properties");
                  }
                }}
              >
                <SlidersHorizontal {...designIcon} />
              </DesignReviewButton>
            </>
          ) : (
            <DesignCanvasToolbar
              selectedArtboard={selectedArtboard}
              addArtboard={
                editable && !workbenchRoot
                  ? (device) => runDesignCommand(commands.addArtboard, device)
                  : undefined
              }
              addDisabled={!!commands.addArtboard.disabledReason}
              duplicateArtboard={
                editable && !workbenchRoot && artboards.length
                  ? duplicateArtboard
                  : undefined
              }
              deleteArtboard={
                editable && !workbenchRoot && artboards.length
                  ? {
                      name: selectionBoard?.name ?? "Artboard",
                      remove: deleteArtboard,
                      disabled: !!commands.removeArtboard.disabledReason,
                      open: confirmDelete === "artboard",
                      restoreKeyboardFocus: restoreDeleteFocus,
                      setOpen: (open) => {
                        if (open)
                          void runDesignCommand(commands.removeArtboard);
                        else setConfirmDelete(undefined);
                      },
                    }
                  : undefined
              }
              duplicateDisabledReason={
                selectionBoard && containsInstance(selectionBoard.elements)
                  ? "Duplicate linked instances individually."
                  : undefined
              }
              duplicateDisabled={
                !selectionBoard ||
                isDesignHtmlArtboard(selectionBoard) ||
                containsInstance(selectionBoard.elements) ||
                !canEdit ||
                boardLimit ||
                elementCount + (selectionBoard?.elements.length ?? 0) > 96
              }
              addElement={
                editable
                  ? (kind) => runDesignCommand(commands.addLayer, kind)
                  : undefined
              }
              addElementDisabled={!!commands.addLayer.disabledReason}
              hand={hand}
              setHand={(value) => {
                if (value) setPinTool(false);
                setHand(value);
              }}
              chrome={
                htmlEnabled
                  ? {
                      zoom: (
                        <DesignZoom
                          variant="pill"
                          scale={viewport.scale}
                          zoom={zoom}
                          fit={() => setCamera(undefined)}
                        />
                      ),
                      onPresent: artboards.length ? startPresent : undefined,
                      editSource:
                        editable && (htmlCount > 0 || !!sourceTarget)
                          ? {
                              active: !!sourceTarget,
                              disabled:
                                !sourceTarget &&
                                !(
                                  selectionBoard &&
                                  isDesignHtmlArtboard(selectionBoard)
                                ),
                              title:
                                selectionBoard &&
                                isDesignHtmlArtboard(selectionBoard)
                                  ? "Edit source"
                                  : "Select an HTML Artboard",
                              onToggle: () => {
                                if (!sourceTarget) {
                                  if (inlineActive && selectionBoard) {
                                    sourceAfterFlush.current =
                                      selectionBoard.id;
                                    exitInline(true);
                                  } else setSourceBoard(selectionBoard?.id);
                                } else if (sourceDirty.current)
                                  setSourceCloseRequest((n) => n + 1);
                                else setSourceBoard(undefined);
                              },
                            }
                          : undefined,
                      pin: pinAllowed
                        ? { on: pinning, set: setPinTool }
                        : undefined,
                      ask: askAllowed ? (
                        <DesignAskTrigger
                          open={!!askAnchor}
                          onToggle={toggleAsk}
                        />
                      ) : undefined,
                    }
                  : undefined
              }
            />
          )}
        </div>
        {!selected && editable && commit.saved?.undoable && (
          <div className="absolute bottom-16 left-4 z-20">
            <Button
              size="sm"
              variant="outline"
              disabled={!!commands.undo.disabledReason}
              title={commands.undo.disabledReason}
              onClick={() =>
                void runDesignCommand(commands.undo).catch(() => undefined)
              }
            >
              Undo change
            </Button>
            {commit.intent &&
              "version" in commit.intent.command &&
              commit.error && <p role="alert">{commit.error}</p>}
          </div>
        )}
        {editable && !htmlEnabled && (error || failedCanvas) && (
          <div className="absolute inset-x-2 top-14 z-30 rounded-md border border-border bg-background p-2 text-sm">
            <p role="alert" className="text-destructive">
              {error || commit.error}
            </p>
            {failedLayerId && (
              <p className="mt-1 text-muted-foreground">
                {failedLayerLabel ?? "Layer removed"}
                {conflictPlacement &&
                  ` · Current X ${conflictPlacement.x}, Y ${conflictPlacement.y}`}
              </p>
            )}
            {failedCanvas && (
              <div className="mt-2 flex flex-wrap gap-2">
                {commit.retryable && (!failedLayerId || failedLayerLabel) && (
                  <Button
                    size="sm"
                    disabled={saving}
                    onClick={() =>
                      void ("componentOp" in canvasIntent.command
                        ? sendComponent(canvasIntent)
                        : sendLayout(canvasIntent))
                    }
                  >
                    {["geometry", "layer-geometry"].includes(
                      canvasIntent.target.operation ?? "",
                    )
                      ? "Retry position or size"
                      : canvasIntent.target.operation === "rename-page"
                        ? "Retry page rename"
                        : "Retry Canvas change"}
                  </Button>
                )}
                {commit.status === "conflict" &&
                  failedLayerId &&
                  failedLayerLabel && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        commit.clearError("canvas");
                        setError("");
                        onSelect({
                          page: canvasIntent.target.page,
                          artboard: canvasIntent.target.artboard,
                          element: failedLayerId,
                          focus: true,
                        });
                      }}
                    >
                      Review current layer
                    </Button>
                  )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    commit.clearError("canvas");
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
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the workspace handles Escape to clear selection. */}
        <section
          ref={canvas}
          aria-label="Canvas"
          data-dragging={
            preview || layerPreview || flow.indicator ? "" : undefined
          }
          data-design-saving={saving ? "" : undefined}
          data-reload-guard={
            inline ||
            inlineActive ||
            queued > 0 ||
            componentDirty ||
            failedCanvas ||
            sourceBoard
              ? "draft"
              : undefined
          }
          tabIndex={-1}
          className={`absolute inset-0 touch-none overflow-clip [clip-path:inset(var(--design-canvas-top)_0_0)] ${hand ? "cursor-grab" : ""}`}
          onClick={(event) => {
            if (
              event.target instanceof Element &&
              event.target.hasAttribute("data-canvas-pan-surface") &&
              !hand
            ) {
              onSelect({ page: page?.id });
            }
          }}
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
              item.bottom <= bounds.top + DESIGN_CANVAS_TOP ||
              item.top >= bounds.bottom
            ) {
              setCamera(fitArtboards(event.currentTarget, [rects[index]]));
            }
          }}
          onPointerDown={pan}
          onPointerMove={updateDrag}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
        >
          <style>{DESIGN_SURFACE_CSS + DESIGN_HYBRID_CSS}</style>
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
              // Narrow HTML board headers (#4246): drop the src path, then the
              // device preset, so the name stays readable. Flag off: unchanged.
              const headerWidth = size.width * viewport.scale;
              const htmlHeader = htmlEnabled && isDesignHtmlArtboard(artboard);
              const showPreset =
                viewport.scale >= 0.65 && (!htmlHeader || headerWidth >= 240);
              const showSrc = headerWidth >= 300;
              return (
                <section
                  key={artboard.id}
                  id={`board-${artboard.id}`}
                  aria-label={artboard.name}
                  data-artboard-position={`${rect.x},${rect.y}`}
                  data-artboard-size={`${rect.width},${rect.height}`}
                  data-html-dimmed={
                    htmlEnabled && activeHtml && activeHtml !== artboard.id
                      ? ""
                      : undefined
                  }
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
                    <span
                      className={
                        htmlHeader ? "max-w-full shrink-0 truncate" : "truncate"
                      }
                    >
                      {artboard.name}
                    </span>
                    {showPreset && (
                      <span
                        data-design-board-device=""
                        className="font-normal capitalize text-muted-foreground"
                      >
                        {artboard.device}
                      </span>
                    )}
                    {htmlEnabled && isDesignHtmlArtboard(artboard) && (
                      <>
                        {liveHtml.has(artboard.id) && viewport.scale >= 0.4 && (
                          <span
                            data-design-board-kind="html"
                            className="oa-design-board-kind"
                          >
                            HTML · {Math.round(size.width)}×
                            {Math.round(size.height)}
                          </span>
                        )}
                        {viewport.scale >= 0.65 && (
                          <>
                            {liveHtml.has(artboard.id) && showSrc && (
                              <span
                                data-design-board-src=""
                                className="min-w-0 truncate font-normal text-muted-foreground"
                              >
                                {artboard.src}
                              </span>
                            )}
                            <span
                              data-design-board-live={
                                liveHtml.has(artboard.id)
                                  ? liveOrder.indexOf(artboard.id) + 1
                                  : "virtualized"
                              }
                              className={
                                liveHtml.has(artboard.id)
                                  ? "oa-design-board-kind"
                                  : "oa-design-board-kind oa-design-board-kind-muted"
                              }
                            >
                              {liveHtml.has(artboard.id)
                                ? `Live #${liveOrder.indexOf(artboard.id) + 1}`
                                : "Virtualized"}
                            </span>
                          </>
                        )}
                      </>
                    )}
                  </Button>
                  {isDesignHtmlArtboard(artboard) ? (
                    <HtmlArtboardFrame
                      id={artboard.id}
                      name={artboard.name}
                      file={
                        designHtmlServedPath(native, artboard.src) ??
                        designHtmlFilePath(artboard.src)
                      }
                      source={artboard.src}
                      height={size.height}
                      width={size.width}
                      imageBase={imageBase}
                      live={htmlEnabled && liveHtml.has(artboard.id)}
                      active={activeHtml === artboard.id}
                      chrome={htmlEnabled}
                      compact={compact}
                      scale={viewport.scale}
                      selected={selectedArtboard === artboard.id}
                      outline={
                        selectedArtboard === artboard.id
                          ? 2 / viewport.scale
                          : undefined
                      }
                      onSelect={() =>
                        onSelect({ page: page?.id, artboard: artboard.id })
                      }
                      onActivate={setActiveHtml}
                      onDeactivate={() => exitInline(true)}
                      inlineEdit={
                        inlineAllowed
                          ? {
                              on: inlineActive && activeHtml === artboard.id,
                              onPatches: (patches) =>
                                queueInlinePatches(
                                  artboard.id,
                                  artboard.src,
                                  patches,
                                ),
                              onEscape: () => exitInline(false),
                              flushRequest:
                                inlineExit && activeHtml === artboard.id
                                  ? inlineExit.id
                                  : undefined,
                              onFlushed: ({ requestId }) =>
                                finishInlineExit(requestId),
                              onError: setError,
                              onErrorCleared: () =>
                                setError((now) =>
                                  now === INLINE_TOO_LONG_MESSAGE ? "" : now,
                                ),
                            }
                          : undefined
                      }
                      onHydrate={() => {
                        onSelect({ page: page?.id, artboard: artboard.id });
                        if (canvas.current)
                          setCamera(
                            fitArtboards(canvas.current, [rects[index]]),
                          );
                      }}
                    />
                  ) : (
                    <ArtboardContent
                      outline={
                        selectedArtboard === artboard.id
                          ? 2 / viewport.scale
                          : undefined
                      }
                      artboard={modelForBoard(artboard)}
                      height={size.height}
                      elements={native.elements}
                      projection={projection}
                      appearance={shownAppearance}
                      styles={native.styles}
                      artifactId={artifactId}
                      imageVersion={assetVersion ?? version}
                      imageBase={imageBase}
                      imagePreviews={imagePreviews}
                      version={version}
                      selectedElement={element?.id}
                      selectedIds={selectedIds}
                      onClippedSelection={
                        selectedArtboard === artboard.id
                          ? updateClippedSelection
                          : undefined
                      }
                      onSelect={(id, extend, keyboard) => {
                        if (keyboard || !suppressClick.current)
                          selectLayer(id, extend);
                        suppressClick.current = false;
                      }}
                      onLayerPointerDown={(event, id) => {
                        if (id !== element?.id || element.placement) {
                          beginLayerDrag(event, id);
                          return;
                        }
                        if (
                          canvas.current &&
                          selectedIds.length === 1 &&
                          !drag.current
                        )
                          flow.pointerDown(
                            event,
                            id,
                            artboard,
                            canvas.current,
                            commitFlow(artboard, id),
                          );
                      }}
                      labelPreview={
                        inline &&
                        inline.board === artboard.id &&
                        draftLabel !== undefined
                          ? { id: inline.id, text: draftLabel }
                          : undefined
                      }
                      onEditLabel={
                        canEdit && !compact && !hand ? openInline : undefined
                      }
                      onLayerKeyDown={nudgeLayer}
                      onReplaceImage={
                        editable && properties && !lineage
                          ? (element) => {
                              onSelect({
                                page: page?.id,
                                element,
                                replaceImage: crypto.randomUUID(),
                              });
                              setTab("design");
                            }
                          : undefined
                      }
                      onOpenArtboard={
                        workbenchRoot
                          ? undefined
                          : (artboardId) => {
                              const target = pages.find(({ boards }) =>
                                boards.some(({ id }) => id === artboardId),
                              );
                              if (target)
                                onSelect({
                                  page: target.id,
                                  artboard: artboardId,
                                  focus: true,
                                });
                            }
                      }
                    />
                  )}
                  {pinning && (
                    <button
                      type="button"
                      data-design-pin-target={artboard.id}
                      aria-label={`Place pin on ${artboard.name}`}
                      className="oa-design-pin-target"
                      style={{ height: size.height }}
                      onClick={(event) => {
                        const box = event.currentTarget.getBoundingClientRect();
                        const unit = (value: number) =>
                          Math.round(Math.min(1, Math.max(0, value)) * 1e4) /
                          1e4;
                        // A keyboard press has no point: the board's centre.
                        comments.onBoardPin({
                          artboardId: artboard.id,
                          x:
                            event.detail === 0 || !box.width
                              ? 0.5
                              : unit((event.clientX - box.left) / box.width),
                          y:
                            event.detail === 0 || !box.height
                              ? 0.5
                              : unit((event.clientY - box.top) / box.height),
                        });
                      }}
                    />
                  )}
                  {(boardPins(artboard.id).length > 0 ||
                    draftPin?.artboardId === artboard.id) && (
                    <div
                      data-design-pins=""
                      className="oa-design-pins"
                      style={{ height: size.height }}
                    >
                      {boardPins(artboard.id).map((pin) => (
                        <button
                          key={pin.id}
                          type="button"
                          className="oa-design-pin-dot"
                          data-design-pin={pin.n}
                          aria-label={`Pin #${pin.n ?? ""}`}
                          aria-pressed={comments.active === pin.id}
                          title={`Pin #${pin.n ?? ""}`}
                          style={{
                            left: pct(pin.x),
                            top: pct(pin.y),
                            transform: `translate(-50%, -50%) scale(${1 / viewport.scale})`,
                          }}
                          onClick={() => {
                            comments.select(pin.id);
                            comments.reveal(pin.id);
                            openComments?.();
                          }}
                        >
                          {pin.n}
                        </button>
                      ))}
                      {draftPin?.artboardId === artboard.id && (
                        <span
                          aria-hidden="true"
                          data-design-pin-draft=""
                          className="oa-design-pin-dot oa-design-pin-draft"
                          style={{
                            left: pct(draftPin.x),
                            top: pct(draftPin.y),
                            transform: `translate(-50%, -50%) scale(${1 / viewport.scale})`,
                          }}
                        />
                      )}
                    </div>
                  )}
                  {editable &&
                    !workbenchRoot &&
                    !hand &&
                    selection.artboard === artboard.id && (
                      <Button
                        size="icon"
                        variant="outline"
                        type="button"
                        aria-label={`Resize ${artboard.name}`}
                        title={`${size.width} × ${size.height}`}
                        disabled={!canEdit}
                        className="absolute right-0 bottom-0 size-11 touch-none cursor-nwse-resize border-transparent bg-transparent text-[var(--oa-accent-text)] hover:border-transparent hover:bg-transparent hover:text-[var(--oa-accent-text)]"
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
                        <span className="grid size-7 place-items-center rounded border border-[var(--oa-accent-text)] bg-[var(--oa-accent)] shadow-sm">
                          <MoveDiagonal />
                        </span>
                      </Button>
                    )}
                </section>
              );
            })}
          </div>
          {editable &&
            !compact &&
            !hand &&
            geometryId &&
            geometryAnchor &&
            geometryAnchor.left < geometryAnchor.right &&
            geometryAnchor.top < geometryAnchor.bottom && (
              <div className="pointer-events-none absolute inset-0 z-30">
                <div
                  aria-hidden="true"
                  className="absolute border-2 border-primary"
                  style={{
                    left: geometryAnchor.left,
                    top: geometryAnchor.top,
                    width: geometryAnchor.right - geometryAnchor.left,
                    height: geometryAnchor.bottom - geometryAnchor.top,
                  }}
                />
                {layerPreview?.id === geometryId && (
                  <output
                    className="absolute rounded bg-background px-2 py-1 text-xs tabular-nums shadow-sm"
                    style={{
                      left: geometryAnchor.left + 44,
                      top: Math.max(
                        DESIGN_CANVAS_TOP + 2,
                        geometryAnchor.top - 32,
                      ),
                    }}
                  >
                    {layerPreview.placement
                      ? `X ${layerPreview.placement.x} · Y ${layerPreview.placement.y}`
                      : `${layerPreview.look?.width ?? "Auto"} × ${layerPreview.look?.height ?? "Auto"} px`}
                  </output>
                )}
                {element?.placement && (
                  <>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      data-layer-geometry-control={geometryId}
                      aria-label={`Move ${label ?? "layer"}`}
                      aria-disabled={!canEditGeometry}
                      className="pointer-events-auto absolute size-10 touch-none cursor-grab"
                      style={{
                        left: Math.min(
                          geometryAnchor.left,
                          (canvas.current?.clientWidth ??
                            geometryAnchor.left + 40) - 40,
                        ),
                        top: Math.max(
                          DESIGN_CANVAS_TOP + 2,
                          geometryAnchor.top - 40,
                        ),
                      }}
                      onPointerDown={(event) =>
                        beginLayerDrag(event, geometryId)
                      }
                      onKeyDown={(event) => nudgeLayer(event, geometryId)}
                    >
                      <Move {...designIcon} />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      data-layer-geometry-control={geometryId}
                      aria-label={`Resize ${label ?? "layer"}`}
                      aria-disabled={!canEditGeometry}
                      className="pointer-events-auto absolute size-10 touch-none cursor-nwse-resize"
                      style={{
                        left: Math.min(
                          geometryAnchor.right,
                          (canvas.current?.clientWidth ??
                            geometryAnchor.right + 40) - 40,
                        ),
                        top: Math.min(
                          geometryAnchor.bottom,
                          (canvas.current?.clientHeight ??
                            geometryAnchor.bottom + 40) - 40,
                        ),
                      }}
                      onPointerDown={(event) =>
                        beginLayerDrag(event, geometryId, true)
                      }
                      onKeyDown={(event) => nudgeLayer(event, geometryId, true)}
                    >
                      <MoveDiagonal {...designIcon} />
                    </Button>
                  </>
                )}
              </div>
            )}
          {snapLines.map(({ axis, at }) => (
            <div
              key={axis}
              data-design-snap-guide
              aria-hidden
              className="pointer-events-none absolute z-30 bg-primary"
              style={
                axis === "x"
                  ? {
                      left: at - (canvasBox?.left ?? 0),
                      width: 1,
                      top: 0,
                      bottom: 0,
                    }
                  : {
                      top: at - (canvasBox?.top ?? 0),
                      height: 1,
                      left: 0,
                      right: 0,
                    }
              }
            />
          ))}
          {inline?.visible &&
            editable &&
            !compact &&
            draftLabel !== undefined && (
              <div className="absolute z-40" style={inlinePosition}>
                <DesignInlineEditor
                  key={inline.id}
                  label={inline.label}
                  value={draftLabel}
                  busy={commit.status === "saving"}
                  onChange={changeInline}
                  onSave={() => void saveInline()}
                  onCancel={closeInline}
                  copy={inline.conflict || !inlineTarget(inline.id)}
                  error={
                    !inlineTarget(inline.id)
                      ? "This layer was removed. Copy the draft or cancel."
                      : inline.conflict
                        ? `The current text is “${inlineTarget(inline.id)?.label}”. Review it before saving your draft.`
                        : inline.error
                  }
                  review={
                    inline.conflict && inlineTarget(inline.id)
                      ? reviewInline
                      : undefined
                  }
                />
              </div>
            )}
          <p aria-live="polite" className="sr-only">
            {geometryAnnouncement}
          </p>
        </section>
      </div>
      {!compact &&
        selectionBoard &&
        (search.trim() || (!leftOpen && drawer !== "layers")) && (
          <div hidden>{renderLayers(selectionBoard)}</div>
        )}
      {!compact && selected && (
        <aside
          aria-label="Properties"
          onFocusCapture={() => {
            propertyFocus.current = true;
          }}
          onBlurCapture={(event) => {
            if (
              event.relatedTarget &&
              !event.currentTarget.contains(event.relatedTarget)
            )
              propertyFocus.current = false;
          }}
          style={{
            width: Math.max(0, Math.min(304, workspaceWidth - 56 - 224)),
          }}
          className="flex shrink-0 flex-col border-l border-border bg-card"
        >
          {rightPanel}
        </aside>
      )}
      {(compact || (!canExpandLayers && drawer === "layers")) && (
        <Dialog
          open={
            !!drawer &&
            !(compact && commentsOpen) &&
            (drawer !== "properties" || selected)
          }
          onOpenChange={(open) => {
            if (!open) setDrawer(undefined);
          }}
        >
          <DialogContent
            className={
              compact
                ? "inset-x-0 top-auto bottom-0 flex max-h-[75dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-1 overflow-auto rounded-t-2xl rounded-b-none p-0 pb-[env(safe-area-inset-bottom)] sm:max-w-none"
                : "top-0 bottom-0 left-0 flex w-[min(360px,100vw)] max-w-none translate-x-0 translate-y-0 flex-col gap-1 overflow-auto rounded-l-none p-0 sm:max-w-none"
            }
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              drawerTrigger.current?.focus();
            }}
          >
            <DialogTitle className="px-4 pt-4">
              {drawer === "layers"
                ? "Pages and layers"
                : "Read-only properties"}
            </DialogTitle>
            <DialogDescription className="sr-only">
              {drawer === "layers"
                ? "Browse pages and locate artboards or layers."
                : "Inspect the selected artboard or layer."}
            </DialogDescription>
            {drawer === "layers" ? leftPanel : rightPanel}
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
  return (
    <>
      {mainWorkspace}
      {htmlEnabled ? (
        <div
          className="absolute inset-0 flex flex-col"
          style={editingDefinition ? { visibility: "hidden" } : undefined}
          inert={presenting}
        >
          {saveErrorBar}
          {workspaceView}
          {presenting && artboards.length > 0 && (
            <DesignPresentStage
              boards={artboards.map((board, index) => ({
                id: board.id,
                name: board.name,
                width: rects[index].width,
                height: rects[index].height,
              }))}
              index={presentIndex}
              compact={compact}
              onIndex={setPresentIndex}
              onExit={() => setPresenting(false)}
              renderBoard={(shown) => {
                const board = artboards.find(({ id }) => id === shown.id);
                if (!board) return null;
                return isDesignHtmlArtboard(board) ? (
                  <HtmlArtboardFrame
                    id={board.id}
                    name={board.name}
                    file={
                      designHtmlServedPath(native, board.src) ??
                      designHtmlFilePath(board.src)
                    }
                    height={shown.height}
                    imageBase={imageBase}
                    live={true}
                    active={false}
                    present
                    onSelect={() => {}}
                    onActivate={() => {}}
                    onDeactivate={() => setPresenting(false)}
                  />
                ) : (
                  <ArtboardContent
                    artboard={modelForBoard(board)}
                    height={shown.height}
                    elements={native.elements}
                    projection={projection}
                    appearance={shownAppearance}
                    styles={native.styles}
                    artifactId={artifactId}
                    imageVersion={assetVersion ?? version}
                    imageBase={imageBase}
                    imagePreviews={imagePreviews}
                    version={version}
                    onSelect={() => {}}
                  />
                );
              }}
            />
          )}
        </div>
      ) : (
        workspaceView
      )}
    </>
  );
}
