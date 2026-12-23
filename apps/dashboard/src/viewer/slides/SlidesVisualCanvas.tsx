import { R } from "@oa/shared";
import { Image as ImageIcon, Sparkles } from "lucide-react";
import { createElement, useCallback, useEffect, useRef, useState } from "react";
import {
  clampCanvasBox,
  extractPlainTextWithLineBreaks,
  makeSvgPreviewScopePrefix,
  type ParsedSlideCanvas,
  type SanitizedSvgNode,
  type SlideCanvasElement,
  sanitizeCanvasText,
  scopeSanitizedSvgTree,
} from "./slideCanvasHtml";

type HandleCorner = "tl" | "tr" | "bl" | "br";
type DragMode = "move" | HandleCorner;

interface DragDraft {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  moved: boolean;
}

const SNAP_CENTER_PCT = 50;
const SNAP_THRESHOLD_PCT = 2.2;
const MIN_W_PCT = 12;
const MIN_H_PCT = 8;

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Render a strictly allowlisted pure-data SVG AST via React elements (zero innerHTML / XSS sink). */
function renderSanitizedSvgNode(
  node: SanitizedSvgNode,
  key: string,
  rootLabel?: string,
  scopePrefix?: string,
): React.ReactElement {
  const resolvedNode =
    scopePrefix && !node.idScope
      ? scopeSanitizedSvgTree(node, scopePrefix)
      : node;
  const props: Record<string, unknown> = {
    ...resolvedNode.attrs,
    key,
  };
  if (rootLabel !== undefined && resolvedNode.tag === "svg") {
    props.className = "oa-slides-cv-graphic-svg";
    props["data-canvas-svg-preview"] = "";
    props.role = "img";
    props["aria-label"] = resolvedNode.attrs["aria-label"] ?? rootLabel;
    props.style = {
      width: "100%",
      height: "100%",
      display: "block",
      pointerEvents: "none",
    };
  }
  const children: React.ReactNode[] = [];
  if (resolvedNode.text) children.push(resolvedNode.text);
  for (let i = 0; i < resolvedNode.children.length; i += 1) {
    const child = resolvedNode.children[i];
    if (child) {
      children.push(renderSanitizedSvgNode(child, `${key}-${i}`));
    }
  }
  return createElement(resolvedNode.tag, props, ...children);
}

export interface SlidesVisualCanvasProps {
  canvas: ParsedSlideCanvas;
  artifactId: string;
  version: number;
  selectedElementId: string | null;
  onSelectElement: (id: string | null) => void;
  onMoveElement: (id: string, x: number, y: number) => void;
  onResizeElement: (
    id: string,
    box: { x: number; y: number; w: number; h: number },
  ) => void;
  onEditElementText: (id: string, nextText: string) => void;
  onDeleteElement: (id: string) => void;
  /** Suggesting mode (#4232 Slice 3): green selection; edits become tracked suggestions. */
  suggesting?: boolean;
}

/**
 * 16:9 freeform drag-and-resize visual canvas for Native Slides in Editing mode
 * (locked Design of Record `Bms6qWKRAGGem2U9` v3, #4232 Slice 2).
 *
 * - Drag any element with live pink center snap guides (`.snap-v` / `.snap-h`).
 * - Pull corner handles (`.h-dot`) with live dimension readout pill (`.cv-dim-pill`).
 * - Double-click any text or shape element for inline plain-text editing (zero XSS sinks).
 * - Keyboard Delete / Backspace deletes the selected element when not typing in text.
 */
export function SlidesVisualCanvas({
  canvas,
  artifactId,
  version,
  selectedElementId,
  onSelectElement,
  onMoveElement,
  onResizeElement,
  onEditElementText,
  onDeleteElement,
  suggesting = false,
}: SlidesVisualCanvasProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const textNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [dragDraft, setDragDraft] = useState<DragDraft | null>(null);
  const [snapV, setSnapV] = useState(false);
  const [snapH, setSnapH] = useState(false);

  const cleanupDragRef = useRef<(() => void) | null>(null);
  const committedEditRef = useRef(false);
  const draftRef = useRef<DragDraft | null>(null);
  draftRef.current = dragDraft;

  const onMoveRef = useRef(onMoveElement);
  onMoveRef.current = onMoveElement;
  const onResizeRef = useRef(onResizeElement);
  onResizeRef.current = onResizeElement;
  const onEditTextRef = useRef(onEditElementText);
  onEditTextRef.current = onEditElementText;
  const onDeleteRef = useRef(onDeleteElement);
  onDeleteRef.current = onDeleteElement;
  const elementsRef = useRef(canvas.elements);
  elementsRef.current = canvas.elements;

  // Exit editing and cancel any active drag when switching slides.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset strictly on slide change
  useEffect(() => {
    cleanupDragRef.current?.();
    cleanupDragRef.current = null;
    setEditingId(null);
    setDragDraft(null);
    setSnapV(false);
    setSnapH(false);
  }, [canvas.slideId, canvas.slideIndex]);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
      cleanupDragRef.current = null;
    };
  }, []);

  // Populate and focus text node immediately when entering inline text editing.
  // Uses safe Text / <div> / <br> DOM nodes (never innerHTML) so multi-line
  // leading/trailing newlines reopen with exact caret placement in Chromium.
  useEffect(() => {
    if (!editingId) return;
    committedEditRef.current = false;
    const node = textNodeRefs.current.get(editingId);
    if (!node) return;
    const el = elementsRef.current.find((item) => item.id === editingId);
    const initialText = el?.text ?? "";
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
    const doc = node.ownerDocument;
    if (initialText.includes("\n")) {
      const lines = initialText.split("\n");
      for (const line of lines) {
        const lineDiv = doc.createElement("div");
        if (line.length > 0) {
          lineDiv.appendChild(doc.createTextNode(line));
        } else {
          lineDiv.appendChild(doc.createElement("br"));
        }
        node.appendChild(lineDiv);
      }
    } else if (initialText.length > 0) {
      node.appendChild(doc.createTextNode(initialText));
    }
    node.focus();
    const sel = window.getSelection?.();
    if (sel && doc.createRange) {
      const range = doc.createRange();
      const last = node.lastChild;
      if (
        last &&
        last.nodeType === 1 &&
        (last as Element).tagName.toLowerCase() === "div" &&
        last.childNodes.length === 1 &&
        last.firstChild?.nodeType === 1 &&
        (last.firstChild as Element).tagName.toLowerCase() === "br"
      ) {
        range.setStart(last, 0);
        range.collapse(true);
      } else {
        range.selectNodeContents(node);
        range.collapse(false);
      }
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }, [editingId]);

  const commitInlineText = useCallback(
    (el: SlideCanvasElement, rawText: string) => {
      const sanitized = sanitizeCanvasText(rawText);
      setEditingId((cur) => (cur === el.id ? null : cur));
      if (sanitized !== el.text) {
        onEditTextRef.current(el.id, sanitized);
      }
    },
    [],
  );

  // Keyboard Delete / Backspace removes the selected element when not typing in text.
  useEffect(() => {
    if (!selectedElementId || editingId !== null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        (e.key !== "Delete" && e.key !== "Backspace")
      ) {
        return;
      }
      const target =
        e.target instanceof Element ? (e.target as HTMLElement) : null;
      if (
        target &&
        (target.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
          target.closest("[data-slides-ask-composer]") ||
          target.closest("[data-slides-notes-drawer]"))
      ) {
        return;
      }
      e.preventDefault();
      onDeleteRef.current(selectedElementId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedElementId, editingId]);

  const startDrag = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      el: SlideCanvasElement,
      mode: DragMode,
    ) => {
      if (e.button !== 0) return;
      const surface = canvasRef.current;
      if (!surface) return;
      e.stopPropagation();

      cleanupDragRef.current?.();
      const rect = surface.getBoundingClientRect();
      const rectW = rect.width > 0 ? rect.width : 720;
      const rectH = rect.height > 0 ? rect.height : 405;
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = el.x;
      const origY = el.y;
      const origW = el.w;
      const origH = el.h;

      const onMove = (ev: PointerEvent) => {
        const dxPx = ev.clientX - startX;
        const dyPx = ev.clientY - startY;
        const movedEnough =
          draftRef.current?.moved || Math.hypot(dxPx, dyPx) >= 2;
        if (!movedEnough) return;

        const dxPct = (dxPx / rectW) * 100;
        const dyPct = (dyPx / rectH) * 100;

        if (mode === "move") {
          let nx = Math.max(0, Math.min(100 - origW, origX + dxPct));
          let ny = Math.max(0, Math.min(100 - origH, origY + dyPct));
          const cx = nx + origW / 2;
          const cy = ny + origH / 2;
          const isSnapV = Math.abs(cx - SNAP_CENTER_PCT) < SNAP_THRESHOLD_PCT;
          const isSnapH = Math.abs(cy - SNAP_CENTER_PCT) < SNAP_THRESHOLD_PCT;
          if (isSnapV) nx = SNAP_CENTER_PCT - origW / 2;
          if (isSnapH) ny = SNAP_CENTER_PCT - origH / 2;
          setSnapV(isSnapV);
          setSnapH(isSnapH);
          const nextDraft: DragDraft = {
            id: el.id,
            x: roundTenth(nx),
            y: roundTenth(ny),
            w: origW,
            h: origH,
            moved: true,
          };
          draftRef.current = nextDraft;
          setDragDraft(nextDraft);
          return;
        }

        // Corner resize modes (br matches DoR primary handle; tl/tr/bl also supported)
        let nx = origX;
        let ny = origY;
        let nw = origW;
        let nh = origH;

        if (mode === "br" || mode === "tr") {
          nw = Math.max(MIN_W_PCT, Math.min(100 - origX, origW + dxPct));
        } else {
          const right = origX + origW;
          nx = Math.max(0, Math.min(right - MIN_W_PCT, origX + dxPct));
          nw = right - nx;
        }

        if (mode === "br" || mode === "bl") {
          nh = Math.max(MIN_H_PCT, Math.min(100 - origY, origH + dyPct));
        } else {
          const bottom = origY + origH;
          ny = Math.max(0, Math.min(bottom - MIN_H_PCT, origY + dyPct));
          nh = bottom - ny;
        }

        const clamped = clampCanvasBox({ x: nx, y: ny, w: nw, h: nh });
        const nextDraft: DragDraft = {
          id: el.id,
          ...clamped,
          moved: true,
        };
        draftRef.current = nextDraft;
        setDragDraft(nextDraft);
      };

      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        cleanupDragRef.current = null;
        setSnapV(false);
        setSnapH(false);
        const latest = draftRef.current;
        draftRef.current = null;
        setDragDraft(null);
        if (!commit || !latest?.moved) return;
        if (mode === "move") {
          if (latest.x !== origX || latest.y !== origY) {
            onMoveRef.current(el.id, latest.x, latest.y);
          }
        } else if (
          latest.x !== origX ||
          latest.y !== origY ||
          latest.w !== origW ||
          latest.h !== origH
        ) {
          onResizeRef.current(el.id, {
            x: latest.x,
            y: latest.y,
            w: latest.w,
            h: latest.h,
          });
        }
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      cleanupDragRef.current = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [],
  );

  return (
    <div
      className="oa-slides-canvas-stage"
      data-slides-canvas-stage=""
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          setEditingId(null);
          onSelectElement(null);
        }
      }}
    >
      <div
        ref={canvasRef}
        className={`oa-slides-visual-canvas canvas-interactive${suggesting ? " canvas-suggesting" : ""}`}
        data-slides-visual-canvas=""
        data-dragging={dragDraft ? "" : undefined}
        data-reload-guard={editingId ? "draft" : undefined}
        data-slides-suggesting={suggesting ? "" : undefined}
        data-slide-id={canvas.slideId}
        style={{ background: canvas.background, color: canvas.foreground }}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            setEditingId(null);
            onSelectElement(null);
          }
        }}
      >
        <div
          className={`oa-slides-snap-v${snapV ? " on" : ""}`}
          data-slides-snap-v={snapV ? "on" : undefined}
          aria-hidden="true"
        />
        <div
          className={`oa-slides-snap-h${snapH ? " on" : ""}`}
          data-slides-snap-h={snapH ? "on" : undefined}
          aria-hidden="true"
        />

        {canvas.elements.map((el, elIdx) => {
          const activeDraft = dragDraft?.id === el.id ? dragDraft : null;
          const x = activeDraft?.x ?? el.x;
          const y = activeDraft?.y ?? el.y;
          const w = activeDraft?.w ?? el.w;
          const h = activeDraft?.h ?? el.h;
          const isSelected = el.id === selectedElementId;
          const isEditing = el.id === editingId;
          const dimText = `${el.label} · ${Math.round(w * 19.2)}×${Math.round(h * 10.8)}`;
          const flipDimInside = y < 8;

          const boxStyle: React.CSSProperties = {
            left: `${x}%`,
            top: `${y}%`,
            width: `${w}%`,
            height: `${h}%`,
            ...(el.kind === "shape" && el.fill
              ? {
                  backgroundColor: el.fill,
                  color: el.color,
                  borderRadius: "10px",
                }
              : {}),
          };

          const resolvedImgSrc =
            el.kind === "graphic" &&
            el.graphic?.type === "image" &&
            el.graphic.src
              ? /^https:\/\//i.test(el.graphic.src)
                ? el.graphic.src
                : R.versionFile(artifactId, version, el.graphic.src)
              : undefined;

          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: freeform drag-and-resize slide canvas element
            <div
              key={el.id}
              className={`oa-slides-cv-el${isSelected ? " selected" : ""}${el.kind === "shape" ? " is-shape" : ""}${el.kind === "graphic" ? " is-graphic" : ""}`}
              data-canvas-el={el.id}
              data-canvas-el-kind={el.kind}
              data-canvas-el-label={el.label}
              data-selected={isSelected ? "true" : undefined}
              style={boxStyle}
              onPointerDown={(e) => {
                if (isEditing) return;
                onSelectElement(el.id);
                startDrag(e, el, "move");
              }}
              onDoubleClick={(e) => {
                if (el.kind === "graphic") return;
                e.stopPropagation();
                onSelectElement(el.id);
                setEditingId(el.id);
              }}
            >
              <span
                className={`oa-slides-cv-dim-pill${flipDimInside ? " is-inside" : ""}`}
                data-canvas-dim-pill=""
              >
                {dimText}
              </span>

              {el.kind === "graphic" ? (
                resolvedImgSrc ? (
                  <img
                    src={resolvedImgSrc}
                    alt={el.graphic?.alt ?? el.label}
                    draggable={false}
                    className="oa-slides-cv-graphic-img"
                  />
                ) : el.graphic?.type === "svg" && el.graphic.svgTree ? (
                  renderSanitizedSvgNode(
                    el.graphic.svgTree,
                    el.id,
                    el.graphic.alt || el.label,
                    makeSvgPreviewScopePrefix(el.id, elIdx),
                  )
                ) : (
                  <div
                    className="oa-slides-cv-graphic-card"
                    style={{ color: el.color }}
                  >
                    {el.graphic?.type === "image" ? (
                      <ImageIcon className="size-5" aria-hidden="true" />
                    ) : (
                      <Sparkles className="size-5" aria-hidden="true" />
                    )}
                    <span className="oa-slides-cv-graphic-lbl">{el.label}</span>
                  </div>
                )
              ) : isEditing ? (
                // biome-ignore lint/a11y/useSemanticElements: inline contentEditable matches DoR .cv-el-text[contenteditable="true"] with zero layout shift
                <div
                  ref={(node) => {
                    if (node) textNodeRefs.current.set(el.id, node);
                    else textNodeRefs.current.delete(el.id);
                  }}
                  className="oa-slides-cv-el-text"
                  data-canvas-el-text={el.id}
                  contentEditable={true}
                  suppressContentEditableWarning
                  role="textbox"
                  tabIndex={0}
                  aria-label={`Edit ${el.label}`}
                  style={
                    el.kind === "shape"
                      ? {
                          fontWeight: 700,
                          fontSize: "1.8cqw",
                          textAlign: "center",
                          color: el.color,
                        }
                      : {
                          fontSize: `${(el.fontSize * 0.145).toFixed(2)}cqw`,
                          fontWeight: el.fontWeight,
                          color: el.color,
                          lineHeight: el.fontSize > 24 ? 1.04 : 1.35,
                          ...(el.mono
                            ? {
                                fontFamily: "var(--oa-font-mono)",
                                letterSpacing: "0.1em",
                              }
                            : {}),
                        }
                  }
                  onPaste={(e) => {
                    e.preventDefault();
                    const plain = sanitizeCanvasText(
                      e.clipboardData?.getData("text/plain") ?? "",
                    );
                    if (typeof document.execCommand === "function") {
                      document.execCommand("insertText", false, plain);
                    } else {
                      e.currentTarget.textContent =
                        (e.currentTarget.textContent ?? "") + plain;
                    }
                  }}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Escape") {
                      e.preventDefault();
                      committedEditRef.current = true;
                      setEditingId(null);
                      e.currentTarget.blur();
                    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      committedEditRef.current = true;
                      commitInlineText(
                        el,
                        extractPlainTextWithLineBreaks(e.currentTarget, {
                          fromContentEditable: true,
                        }),
                      );
                      e.currentTarget.blur();
                    }
                  }}
                  onBlur={(e) => {
                    if (committedEditRef.current) return;
                    committedEditRef.current = true;
                    commitInlineText(
                      el,
                      extractPlainTextWithLineBreaks(e.currentTarget, {
                        fromContentEditable: true,
                      }),
                    );
                  }}
                />
              ) : (
                <div
                  className="oa-slides-cv-el-text"
                  data-canvas-el-text={el.id}
                  style={
                    el.kind === "shape"
                      ? {
                          fontWeight: 700,
                          fontSize: "1.8cqw",
                          textAlign: "center",
                          color: el.color,
                        }
                      : {
                          fontSize: `${(el.fontSize * 0.145).toFixed(2)}cqw`,
                          fontWeight: el.fontWeight,
                          color: el.color,
                          lineHeight: el.fontSize > 24 ? 1.04 : 1.35,
                          ...(el.mono
                            ? {
                                fontFamily: "var(--oa-font-mono)",
                                letterSpacing: "0.1em",
                              }
                            : {}),
                        }
                  }
                >
                  {el.text}
                </div>
              )}

              {(["tl", "tr", "bl", "br"] as const).map((corner) => (
                <span
                  key={corner}
                  className={`oa-slides-h-dot h-${corner}`}
                  data-canvas-handle={corner}
                  aria-hidden="true"
                  onPointerDown={(e) => {
                    if (isEditing) return;
                    onSelectElement(el.id);
                    startDrag(e, el, corner);
                  }}
                />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
