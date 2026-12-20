import { SLIDE_ELEMENT_ID_RE, SLIDE_ID_RE } from "@oa/shared";
import { Code2, Sparkles, Square, StickyNote, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AskAgentComposer, useAskAgent } from "../AskAgentComposer";
import { useAskAgentChoice } from "../askAgentSelection";
import type { DocMode } from "../doc/suggestions";

const isMac = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export interface SlideAskAnchor {
  index: number;
  id: string;
  title: string;
  /** Optional stable visual canvas element ID (`data-oa-el-id`, #4232). */
  elementId?: string | null;
  /** Optional selected visual canvas element label (e.g. "Title box", DoR Bms6qWKRAGGem2U9 v3). */
  elementLabel?: string | null;
}

/** Build the comment body for a slide-anchored Ask Agent submission anchored by stable slide + element ID (#4232). */
export function buildSlideAskBody(opts: {
  prompt: string;
  slide: SlideAskAnchor;
  targetName: string | null;
}): string {
  const trimmed = opts.prompt.trim();
  if (!trimmed) return "";
  const id = opts.slide.id.trim();
  const title = opts.slide.title.trim();
  const elementLabel = opts.slide.elementLabel?.trim();
  const elementId = opts.slide.elementId?.trim();
  const elementPart = elementLabel
    ? elementId
      ? `Element: ${elementLabel} (${elementId})`
      : `Element: ${elementLabel}`
    : elementId
      ? `Element: ${elementId}`
      : null;
  const slideTag = id
    ? elementPart
      ? `[slide:${id} · ${elementPart}]`
      : title && title !== id
        ? `[slide:${id} · ${title}]`
        : `[slide:${id}]`
    : elementPart
      ? `[Slide ${opts.slide.index + 1} · ${elementPart}]`
      : `[Slide ${opts.slide.index + 1}: ${title || "Untitled"}]`;
  if (!opts.targetName) {
    return `${slideTag} ${trimmed}`;
  }
  const mentionPrefix = `@${opts.targetName}`;
  const alreadyMentions = trimmed
    .toLowerCase()
    .startsWith(mentionPrefix.toLowerCase());
  return alreadyMentions
    ? `${slideTag} ${trimmed}`
    : `${mentionPrefix} ${slideTag} ${trimmed}`;
}

export interface SlidesBottomBarProps {
  artifactId: string;
  mode: DocMode;
  canEdit: boolean;
  canComment: boolean;
  canMention: boolean;
  guest?: boolean;
  slide: SlideAskAnchor;
  notesOpen: boolean;
  sourceMode: boolean;
  /** Show the canvas tool group (defaults to Editing for editors; Suggesting passes Color / Delete, #4232). */
  canvasTools?: boolean;
  hasSelectedElement?: boolean;
  selectedElementColor?: string | null;
  onAddText?: () => void;
  onAddShape?: () => void;
  onCycleColor?: () => void;
  onDeleteElement?: () => void;
  onToggleNotes: () => void;
  onToggleSource: () => void;
  onAskPosted?: (threadId: string) => void;
}

/**
 * Centered Docs-consistent floating bottom pill + anchored Ask Agent (Cmd+J)
 * for Slide artifacts (`Bms6qWKRAGGem2U9` v3, #4232).
 *
 * Visible in Editing and Suggesting modes; hidden in Viewing and Present modes.
 */
export function SlidesBottomBar({
  artifactId,
  mode,
  canEdit,
  canComment,
  canMention,
  guest = false,
  slide,
  notesOpen,
  sourceMode,
  canvasTools,
  hasSelectedElement = false,
  selectedElementColor = null,
  onAddText,
  onAddShape,
  onCycleColor,
  onDeleteElement,
  onToggleNotes,
  onToggleSource,
  onAskPosted,
}: SlidesBottomBarProps) {
  const [askOpen, setAskOpen] = useState(false);
  const [pinnedAnchor, setPinnedAnchor] = useState<SlideAskAnchor | null>(null);

  const askInputRef = useRef<HTMLInputElement>(null);
  const mac = useMemo(() => isMac(), []);
  const askShortcut = mac ? "⌘J" : "Ctrl+J";
  const submitShortcut = mac ? "⌘↵" : "Ctrl+↵";

  const showEditorTools = canEdit && mode === "editing";
  const showCanvasTools = canvasTools ?? showEditorTools;
  const visible = mode !== "viewing" && (showEditorTools || canComment);

  const activeAnchor = pinnedAnchor ?? slide;
  const anchorLabel = activeAnchor.elementLabel?.trim()
    ? `Element: ${activeAnchor.elementLabel.trim()}`
    : `Slide ${activeAnchor.index + 1}: ${activeAnchor.title.trim() || activeAnchor.id}`;

  const stableSlideId = SLIDE_ID_RE.test(activeAnchor.id)
    ? activeAnchor.id
    : undefined;
  const stableElementId =
    activeAnchor.elementId && SLIDE_ELEMENT_ID_RE.test(activeAnchor.elementId)
      ? activeAnchor.elementId
      : undefined;
  const selection = useAskAgentChoice(artifactId, canMention && !guest);
  const ask = useAskAgent({
    selection,
    artifactId,
    guest,
    canMention,
    open: askOpen,
    buildBody: ({ prompt, targetName }) =>
      buildSlideAskBody({ prompt, slide: activeAnchor, targetName }),
    threadAnchor: {
      kind: "note",
      ...(stableSlideId ? { slideId: stableSlideId } : {}),
      ...(stableElementId ? { elementId: stableElementId } : {}),
    },
    onAskPosted,
  });
  const { setError: setSubmitError, setNotice: setSubmitNotice } = ask;

  const openAsk = useCallback(() => {
    if (!canComment) return;
    if (askOpen) {
      setAskOpen(false);
      setPinnedAnchor(null);
      return;
    }
    setPinnedAnchor({
      index: slide.index,
      id: slide.id,
      title: slide.title,
      elementId: slide.elementId ?? null,
      elementLabel: slide.elementLabel ?? null,
    });
    setSubmitError(null);
    setSubmitNotice(null);
    setAskOpen(true);
    requestAnimationFrame(() => askInputRef.current?.focus());
  }, [
    canComment,
    askOpen,
    slide.index,
    slide.id,
    slide.title,
    slide.elementId,
    slide.elementLabel,
    setSubmitError,
    setSubmitNotice,
  ]);

  // Global Cmd+J / Ctrl+J shortcut matching Docs Ask Agent.
  useEffect(() => {
    if (!visible || !canComment) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "j"
      ) {
        e.preventDefault();
        openAsk();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, canComment, openAsk]);

  // Close Ask composer if commenting becomes unavailable or mode switches to viewing.
  useEffect(() => {
    if ((!visible || !canComment) && askOpen) {
      setAskOpen(false);
      setPinnedAnchor(null);
    }
  }, [visible, canComment, askOpen]);

  // Reset composer draft anchor on artifact switch.
  useEffect(() => {
    void artifactId;
    setAskOpen(false);
    setPinnedAnchor(null);
  }, [artifactId]);

  if (!visible) return null;

  return (
    <div
      className="oa-doc-bottom-dock oa-slides-bottom-dock"
      data-slides-bottom-dock=""
    >
      {askOpen && canComment && (
        <AskAgentComposer
          hook="slides"
          className="oa-ask-composer"
          anchorLabel={anchorLabel}
          anchorTitle={
            activeAnchor.elementId
              ? `${anchorLabel} (${activeAnchor.elementId})`
              : anchorLabel
          }
          anchorData={{
            "slide-id": activeAnchor.id || undefined,
            "element-id": activeAnchor.elementId || undefined,
          }}
          ask={ask}
          inputRef={askInputRef}
          inputLabel={`Ask about ${anchorLabel}`}
          placeholder={
            ask.targetAgent
              ? `Ask @${ask.targetAgent.name} to refine Slide ${activeAnchor.index + 1}…`
              : `Leave a note anchored to Slide ${activeAnchor.index + 1}…`
          }
          submitShortcut={submitShortcut}
          showAgentDot
          onClose={() => {
            setAskOpen(false);
            setPinnedAnchor(null);
          }}
        />
      )}

      <div
        className="oa-float-pill"
        role="toolbar"
        aria-label="Slide tools"
        data-slides-floating-bar=""
      >
        {showCanvasTools &&
          (onAddText || onAddShape || onCycleColor || onDeleteElement) && (
            <>
              <div className="oa-fb-group" data-slides-canvas-tools="">
                {onAddText && (
                  <button
                    type="button"
                    className="oa-fb-btn"
                    data-slides-add-text=""
                    aria-label="Insert text box"
                    title="Insert text box"
                    onClick={onAddText}
                  >
                    <strong className="oa-slides-fb-t" aria-hidden="true">
                      T
                    </strong>
                    <span className="oa-slides-fb-lbl">Text</span>
                  </button>
                )}
                {onAddShape && (
                  <button
                    type="button"
                    className="oa-fb-btn"
                    data-slides-add-shape=""
                    aria-label="Insert shape"
                    title="Insert shape"
                    onClick={onAddShape}
                  >
                    <Square className="size-3.5" aria-hidden="true" />
                    <span className="oa-slides-fb-lbl">Shape</span>
                  </button>
                )}
                {onCycleColor && (
                  <button
                    type="button"
                    className="oa-fb-btn"
                    data-slides-cycle-color=""
                    aria-label="Cycle element color"
                    title="Cycle element color"
                    disabled={!hasSelectedElement}
                    onClick={onCycleColor}
                  >
                    <span
                      className="oa-slides-color-dot"
                      style={
                        selectedElementColor
                          ? { backgroundColor: selectedElementColor }
                          : undefined
                      }
                      aria-hidden="true"
                    />
                    <span className="oa-slides-fb-lbl">Color</span>
                  </button>
                )}
                {onDeleteElement && (
                  <button
                    type="button"
                    className="oa-fb-btn"
                    data-slides-delete-el=""
                    aria-label="Delete selected element"
                    title="Delete selected element"
                    disabled={!hasSelectedElement}
                    onClick={onDeleteElement}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
              <span className="oa-fb-sep" aria-hidden="true" />
            </>
          )}
        {showEditorTools && (
          <div className="oa-fb-group">
            <button
              type="button"
              className={`oa-fb-btn${notesOpen ? " on" : ""}`}
              aria-pressed={notesOpen}
              aria-label="Notes"
              data-slides-notes-toggle=""
              title="Toggle speaker notes"
              onClick={onToggleNotes}
            >
              <StickyNote className="size-3.5" aria-hidden="true" />
              <span className="oa-slides-fb-lbl oa-slides-fb-lbl-keep">
                Notes
              </span>
            </button>
            <button
              type="button"
              className={`oa-fb-btn${sourceMode ? " on" : ""}`}
              aria-pressed={sourceMode}
              aria-label="Source"
              data-slides-source-toggle=""
              title="Edit raw HTML & slides.json source"
              onClick={onToggleSource}
            >
              <Code2 className="size-3.5" aria-hidden="true" />
              <span className="oa-slides-fb-lbl">Source</span>
            </button>
          </div>
        )}
        {showEditorTools && canComment && (
          <span className="oa-fb-sep" aria-hidden="true" />
        )}
        {canComment && (
          <button
            type="button"
            className="oa-ask-trigger"
            data-slides-ask-trigger=""
            aria-expanded={askOpen}
            aria-keyshortcuts={mac ? "Meta+J" : "Control+J"}
            onClick={openAsk}
          >
            <Sparkles className="size-3.5" aria-hidden="true" />
            <span>Ask Agent</span>
            <kbd className="oa-ask-kbd">{askShortcut}</kbd>
          </button>
        )}
      </div>
    </div>
  );
}
