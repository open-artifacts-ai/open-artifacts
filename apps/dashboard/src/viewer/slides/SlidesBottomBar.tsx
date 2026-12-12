import {
  type ArtifactAgent,
  COMMENT_BODY_MAX,
  SLIDE_ELEMENT_ID_RE,
  SLIDE_ID_RE,
} from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import {
  Check,
  ChevronDown,
  Code2,
  Sparkles,
  Square,
  StickyNote,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useArtifactAgents, useCreateThread } from "../../api/comments";
import { errorCopy } from "../../api/errorCopy";
import { BUS_POLL_MS, useArtifact } from "../../api/queries";
import { AppMark } from "../../bus/AgentApp";
import {
  askSubmitNotice,
  liveAgentsOf,
  pickDefaultAgent,
} from "../doc/DocBottomBar";
import type { DocMode } from "../doc/suggestions";

const isMac = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

type AgentChoice =
  | { kind: "default" }
  | { kind: "agent"; key: string; name: string }
  | { kind: "teammates" };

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
  const [prompt, setPrompt] = useState("");
  const [agentChoice, setAgentChoice] = useState<AgentChoice>({
    kind: "default",
  });
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);

  const askInputRef = useRef<HTMLInputElement>(null);
  const mac = useMemo(() => isMac(), []);
  const askShortcut = mac ? "⌘J" : "Ctrl+J";
  const submitShortcut = mac ? "⌘↵" : "Ctrl+↵";

  const showEditorTools = canEdit && mode === "editing";
  const showCanvasTools = canvasTools ?? showEditorTools;
  const visible = mode !== "viewing" && (showEditorTools || canComment);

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

  const mentionAllowed = canMention && !guest && askOpen;
  const agentsQ = useArtifactAgents(artifactId, mentionAllowed, {
    livePollMs: BUS_POLL_MS,
    refetchOnMountAlways: true,
  });
  const artifactQ = useArtifact(artifactId);
  const pageAgent = mentionAllowed ? (artifactQ.data?.pageAgent ?? null) : null;
  const agentsError = mentionAllowed && agentsQ.isError;
  const liveAgents = useMemo(
    () => (mentionAllowed && !agentsError ? liveAgentsOf(agentsQ.data) : []),
    [mentionAllowed, agentsError, agentsQ.data],
  );
  const agentsSettled = !mentionAllowed || agentsQ.isSuccess || agentsQ.isError;

  const { targetAgent, pickedOffline } = useMemo(() => {
    if (!mentionAllowed || agentChoice.kind === "teammates" || agentsError) {
      return {
        targetAgent: null as ArtifactAgent | null,
        pickedOffline: false,
      };
    }
    if (agentChoice.kind === "agent") {
      const picked = liveAgents.find((a) => a.key === agentChoice.key);
      if (picked) return { targetAgent: picked, pickedOffline: false };
      return {
        targetAgent: null as ArtifactAgent | null,
        pickedOffline: agentsSettled,
      };
    }
    return {
      targetAgent: pickDefaultAgent(liveAgents, pageAgent?.key ?? null),
      pickedOffline: false,
    };
  }, [
    mentionAllowed,
    agentChoice,
    agentsError,
    liveAgents,
    agentsSettled,
    pageAgent?.key,
  ]);

  const createThread = useCreateThread(artifactId, guest);

  const activeAnchor = pinnedAnchor ?? slide;
  const anchorLabel = activeAnchor.elementLabel?.trim()
    ? `Element: ${activeAnchor.elementLabel.trim()}`
    : `Slide ${activeAnchor.index + 1}: ${activeAnchor.title.trim() || activeAnchor.id}`;

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || createThread.isPending || pickedOffline) return;

    const body = buildSlideAskBody({
      prompt: trimmed,
      slide: activeAnchor,
      targetName: targetAgent?.name ?? null,
    });
    if (body.length > COMMENT_BODY_MAX) {
      setSubmitError(
        `Prompt exceeds the ${COMMENT_BODY_MAX.toLocaleString("en")}-character limit.`,
      );
      return;
    }

    setSubmitError(null);
    setSubmitNotice(null);
    const stableSlideId = SLIDE_ID_RE.test(activeAnchor.id)
      ? activeAnchor.id
      : undefined;
    const stableElementId =
      activeAnchor.elementId && SLIDE_ELEMENT_ID_RE.test(activeAnchor.elementId)
        ? activeAnchor.elementId
        : undefined;
    try {
      const created = await createThread.mutateAsync({
        anchor: {
          kind: "note",
          ...(stableSlideId ? { slideId: stableSlideId } : {}),
          ...(stableElementId ? { elementId: stableElementId } : {}),
        },
        body,
        ...(targetAgent
          ? { mentions: [{ key: targetAgent.key }] }
          : agentChoice.kind === "teammates" || pageAgent
            ? { notifyPageAgent: false }
            : {}),
      });
      setPrompt("");
      setSubmitNotice(askSubmitNotice(created, targetAgent));
      if ("id" in created && created.id) {
        onAskPosted?.(created.id);
      }
    } catch (err) {
      setSubmitError(errorCopy(err, "Couldn't post comment"));
    }
  };

  if (!visible) return null;

  const showTargetDropdown =
    mentionAllowed &&
    (Boolean(targetAgent) ||
      (pickedOffline && liveAgents.length > 0) ||
      (agentChoice.kind === "teammates" && liveAgents.length > 0));

  return (
    <div
      className="oa-doc-bottom-dock oa-slides-bottom-dock"
      data-slides-bottom-dock=""
    >
      {askOpen && canComment && (
        <section
          className="oa-ask-composer"
          data-slides-ask-composer=""
          aria-label="Ask Agent"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setAskOpen(false);
              setPinnedAnchor(null);
            }
          }}
        >
          <div className="oa-ask-top">
            <span
              className="oa-ask-pill oa-ask-pill-muted"
              data-slides-ask-anchor=""
              data-slides-ask-slide-id={activeAnchor.id || undefined}
              data-slides-ask-element-id={activeAnchor.elementId || undefined}
              title={
                activeAnchor.elementId
                  ? `${anchorLabel} (${activeAnchor.elementId})`
                  : anchorLabel
              }
            >
              {anchorLabel}
            </span>

            {showTargetDropdown ? (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  {targetAgent ? (
                    <button
                      type="button"
                      className="oa-ask-target"
                      data-slides-ask-target=""
                      aria-label={`Target agent: ${targetAgent.name}`}
                    >
                      <AppMark
                        product={targetAgent.product}
                        kind={targetAgent.appKind}
                        name={targetAgent.name}
                        className="size-3"
                      />
                      <span className="oa-ask-target-name">
                        @{targetAgent.name}
                      </span>
                      <span
                        className="oa-ask-dot oa-ask-dot-ok"
                        aria-hidden="true"
                      />
                      <ChevronDown
                        className="size-3 shrink-0 opacity-75"
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="oa-ask-target oa-ask-target-teammates"
                      data-slides-ask-target=""
                      aria-label="Target: Teammates"
                    >
                      <Users className="size-3 shrink-0" aria-hidden="true" />
                      <span className="oa-ask-target-name">Teammates</span>
                      <ChevronDown
                        className="size-3 shrink-0 opacity-75"
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="oa-fb-menu min-w-[216px]"
                >
                  <DropdownMenuLabel className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Live oa-bus agents
                  </DropdownMenuLabel>
                  {liveAgents.map((agent) => {
                    const selected = agent.key === targetAgent?.key;
                    return (
                      <DropdownMenuItem
                        key={agent.key}
                        className="oa-fb-menu-item"
                        onSelect={() =>
                          setAgentChoice({
                            kind: "agent",
                            key: agent.key,
                            name: agent.name,
                          })
                        }
                      >
                        <AppMark
                          product={agent.product}
                          kind={agent.appKind}
                          name={agent.name}
                          className="size-3.5"
                        />
                        <span className="oa-fb-menu-main">
                          <span className="oa-fb-menu-lbl">@{agent.name}</span>
                        </span>
                        {selected && (
                          <Check
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                    );
                  })}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="oa-fb-menu-item"
                    onSelect={() => setAgentChoice({ kind: "teammates" })}
                  >
                    <Users className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="oa-fb-menu-main">
                      <span className="oa-fb-menu-lbl">Send to teammates</span>
                    </span>
                    {agentChoice.kind === "teammates" && (
                      <Check className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <span className="oa-ask-pill oa-ask-pill-muted">
                {targetAgent ? `@${targetAgent.name}` : "Comments"}
              </span>
            )}
          </div>

          <form
            className="oa-ask-input-row"
            onSubmit={(e) => void handleSubmit(e)}
          >
            <input
              ref={askInputRef}
              type="text"
              className="oa-ask-input"
              data-slides-ask-input=""
              aria-label={`Ask about ${anchorLabel}`}
              placeholder={
                targetAgent
                  ? `Ask @${targetAgent.name} to refine Slide ${activeAnchor.index + 1}…`
                  : `Leave a note anchored to Slide ${activeAnchor.index + 1}…`
              }
              value={prompt}
              onChange={(e) => {
                setPrompt(e.target.value);
                setSubmitError(null);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            <button
              type="submit"
              className="oa-ask-send"
              data-slides-ask-send=""
              disabled={
                !prompt.trim() || createThread.isPending || pickedOffline
              }
            >
              <span>Send</span>
              <span className="oa-ask-kbd">{submitShortcut}</span>
            </button>
          </form>

          {submitError && (
            <p className="oa-ask-error" role="alert">
              {submitError}
            </p>
          )}
          {submitNotice && (
            <p className="oa-ask-status" role="status">
              {submitNotice}
            </p>
          )}
        </section>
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
