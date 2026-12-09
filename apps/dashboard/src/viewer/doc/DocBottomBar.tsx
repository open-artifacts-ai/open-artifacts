import {
  ANCHOR_LIMITS,
  type AnchorInput,
  type ArtifactAgent,
  COMMENT_BODY_MAX,
} from "@oa/shared";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Popover,
  PopoverAnchor,
  PopoverContent,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import {
  Check,
  ChevronDown,
  Code,
  Ellipsis,
  Heading1,
  Heading2,
  Heading3,
  Link as LinkIcon,
  List,
  ListOrdered,
  ListTodo,
  Minus,
  Pilcrow,
  Quote,
  Redo2,
  Sparkles,
  SquareCode,
  Strikethrough,
  Undo2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useArtifactAgents, useCreateThread } from "../../api/comments";
import { errorCopy } from "../../api/errorCopy";
import { useArtifact } from "../../api/queries";
import { AppMark } from "../../bus/AgentApp";
import { trackViewportVar, useKeyboardOpen } from "../comments/viewport";
import { LINK_REFUSED, toAllowedHref } from "./extensions";
import type { DocMode } from "./suggestions";
import { ariaShortcut, LINK_KEYS, shortcutText } from "./Toolbar";

const isMac = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

const ASK_KEYS = { mod: true as const, key: "j" };
const chain = (e: Editor) => e.chain().focus();

/** Captured editor context for anchoring an Ask Agent comment. */
export type AskAnchorContext =
  | { kind: "whole"; label: string }
  | {
      kind: "selection" | "block";
      label: string;
      exact: string;
      prefix: string;
      suffix: string;
    };

/** Truncate anchor preview text cleanly for the pill chip. */
function truncateLabel(text: string, max = 32): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Extract the current selection, caret block, or whole-doc anchor from a Tiptap
 * editor for comment-backed Ask Agent submissions.
 */
export function extractAskAnchor(
  editor: Editor,
  isEmptyDoc: boolean,
): AskAnchorContext {
  if (isEmptyDoc) {
    return { kind: "whole", label: "Whole doc" };
  }
  const { state } = editor;
  let { from, to } = state.selection;
  const docSize = state.doc.content.size;

  // If the DOM selection inside the editor is non-empty before ProseMirror's
  // selectionchange observer has flushed, resolve it directly.
  if (from === to && typeof window !== "undefined") {
    const domSel = window.getSelection();
    if (
      domSel &&
      !domSel.isCollapsed &&
      domSel.anchorNode &&
      domSel.focusNode &&
      editor.view.dom.contains(domSel.anchorNode) &&
      editor.view.dom.contains(domSel.focusNode)
    ) {
      try {
        const a = editor.view.posAtDOM(domSel.anchorNode, domSel.anchorOffset);
        const b = editor.view.posAtDOM(domSel.focusNode, domSel.focusOffset);
        from = Math.min(a, b);
        to = Math.max(a, b);
      } catch {
        // Fall through to ProseMirror selection.
      }
    }
  }

  if (from < to) {
    const raw = state.doc.textBetween(from, to, " ").trim();
    if (raw.length > 0) {
      const exact = raw.slice(0, ANCHOR_LIMITS.exact);
      const prefix = state.doc
        .textBetween(Math.max(0, from - ANCHOR_LIMITS.context), from, " ")
        .slice(-ANCHOR_LIMITS.context);
      const suffix = state.doc
        .textBetween(to, Math.min(docSize, to + ANCHOR_LIMITS.context), " ")
        .slice(0, ANCHOR_LIMITS.context);
      return {
        kind: "selection",
        label: `Selection: "${truncateLabel(exact)}"`,
        exact,
        prefix,
        suffix,
      };
    }
  }

  const $from = state.selection.$from;
  const blockText = $from.parent.textContent.trim();
  if (blockText.length > 0) {
    const blockStart = $from.start();
    const blockEnd = $from.end();
    const exact = blockText.slice(0, ANCHOR_LIMITS.exact);
    const prefix = state.doc
      .textBetween(
        Math.max(0, blockStart - ANCHOR_LIMITS.context),
        blockStart,
        " ",
      )
      .slice(-ANCHOR_LIMITS.context);
    const suffix = state.doc
      .textBetween(
        blockEnd,
        Math.min(docSize, blockEnd + ANCHOR_LIMITS.context),
        " ",
      )
      .slice(0, ANCHOR_LIMITS.context);
    return {
      kind: "block",
      label: `Block: "${truncateLabel(exact)}"`,
      exact,
      prefix,
      suffix,
    };
  }

  return { kind: "whole", label: "Whole doc" };
}

/** Filter artifact agents down to live, reachable oa-bus targets. */
export function liveAgentsOf(
  agents: readonly ArtifactAgent[] | undefined,
): ArtifactAgent[] {
  if (!agents?.length) return [];
  return agents.filter(
    (a) =>
      a.online &&
      a.state !== "away" &&
      a.vacant !== true &&
      a.askState !== "off",
  );
}

/**
 * Pick the default Ask Agent target:
 * 1. The doc's listening `pageAgent` if it is live
 * 2. The first live agent with `askState === "listening"` or own agent (`askState === undefined`)
 * 3. Otherwise the first live agent
 */
export function pickDefaultAgent(
  liveAgents: readonly ArtifactAgent[],
  pageAgentKey?: string | null,
): ArtifactAgent | null {
  if (liveAgents.length === 0) return null;
  if (pageAgentKey) {
    const match = liveAgents.find((a) => a.key === pageAgentKey);
    if (match) return match;
  }
  const listening = liveAgents.find(
    (a) => a.askState === undefined || a.askState === "listening",
  );
  return listening ?? liveAgents[0] ?? null;
}

/**
 * Build the comment body for a comment-backed Ask Agent submission.
 * Implements Leo's settled Q1 decision (`suggest_on_existing`):
 * - Existing prose: instruct the targeted agent to make tracked suggestions (`suggest: true`)
 * - Empty doc: allow direct drafting without suggestion noise
 */
export function buildAskAgentBody(opts: {
  prompt: string;
  targetName: string | null;
  isEmptyDoc: boolean;
}): string {
  const trimmed = opts.prompt.trim();
  if (!trimmed) return "";
  if (!opts.targetName) {
    return trimmed.slice(0, COMMENT_BODY_MAX);
  }
  const mentionPrefix = `@${opts.targetName}`;
  const alreadyMentions = trimmed
    .toLowerCase()
    .startsWith(mentionPrefix.toLowerCase());
  const lead = alreadyMentions ? trimmed : `${mentionPrefix} ${trimmed}`;
  const framing = opts.isEmptyDoc
    ? "\n\n_(Doc is empty — draft directly.)_"
    : "\n\n_(Please make edits as tracked suggestions.)_";
  const maxLead = Math.max(1, COMMENT_BODY_MAX - framing.length);
  return `${lead.slice(0, maxLead)}${framing}`;
}

export type StarterChip = {
  label: string;
  prompt: string;
};

/** Empty-doc starter chips from Design of Record 4uTb9BSENVv51rWw v2. */
export function starterPromptsFor(title: string): StarterChip[] {
  const cleanTitle = title.trim();
  const named =
    cleanTitle && cleanTitle.toLowerCase() !== "untitled" ? cleanTitle : null;
  return [
    {
      label: "Write a first draft",
      prompt: named
        ? `Write a first draft for ${named}`
        : "Write a first draft for this doc",
    },
    {
      label: "Outline the sections",
      prompt: "Outline the sections and open risks",
    },
    {
      label: "Summarize linked docs",
      prompt: "Summarize linked artifacts into an exec brief",
    },
  ];
}

export interface DocBottomBarProps {
  editor: Editor;
  artifactId: string;
  title: string;
  version?: number;
  /** True when user can directly edit (Editor in Editing mode). */
  directEditing: boolean;
  /** True when editor accepts input (Editing or Suggesting). */
  editable: boolean;
  /** Active document mode (`editing` | `suggesting` | `viewing`). */
  docMode: DocMode;
  /** True when the viewer can post comments / Ask Agent (`artifact.can.comment`). */
  canComment: boolean;
  /** True when the viewer can fetch and @mention artifact agents. */
  canMention: boolean;
  /** Signed-out viewer (not applicable for authenticated doc commenting, kept for API parity). */
  guest?: boolean;
  /** Called when the Ask Agent composer opens or closes (for canvas bottom padding). */
  onAskOpenChange?: (open: boolean) => void;
  /** Called after a comment-backed Ask Agent thread is created so the sidebar reveals it. */
  onAskPosted?: (threadId: string) => void;
}

/** Inline Link URL form rendered inside the Popover anchored to the floating bottom bar. */
function BottomLinkForm({
  editor,
  on,
  onClose,
}: {
  editor: Editor;
  on: boolean;
  onClose: () => void;
}) {
  const [value, setValue] = useState(
    () => (editor.getAttributes("link").href as string | undefined) ?? "",
  );
  const [error, setError] = useState<string | null>(null);

  const apply = () => {
    if (!value.trim() && on) {
      chain(editor).extendMarkRange("link").unsetLink().run();
      onClose();
      return;
    }
    const href = toAllowedHref(value);
    if (!href) {
      setError(LINK_REFUSED);
      return;
    }
    chain(editor).extendMarkRange("link").setLink({ href }).run();
    onClose();
  };

  return (
    <form
      className="oa-doc-linkform"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <Input
        autoFocus
        type="text"
        inputMode="url"
        aria-label="Link URL"
        placeholder="https://"
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "oa-doc-bottom-link-error" : undefined}
        onChange={(e) => {
          setValue(e.target.value);
          setError(null);
        }}
      />
      <Button type="submit" size="sm">
        {on && !value.trim() ? "Remove" : "Apply"}
      </Button>
      {error && (
        <p
          id="oa-doc-bottom-link-error"
          role="alert"
          className="oa-doc-linkerr"
        >
          {error}
        </p>
      )}
    </form>
  );
}

/** Comment-backed Ask Agent composer card mounted above the floating pill when open. */
function AskAgentComposer({
  artifactId,
  title,
  version,
  isEmptyDoc,
  capturedAnchor,
  canMention,
  guest,
  mac,
  composerRef,
  askInputRef,
  onClose,
  onAskPosted,
}: {
  artifactId: string;
  title: string;
  version?: number;
  isEmptyDoc: boolean;
  capturedAnchor: AskAnchorContext;
  canMention: boolean;
  guest: boolean;
  mac: boolean;
  composerRef: React.RefObject<HTMLElement | null>;
  askInputRef: React.RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onAskPosted?: (threadId: string) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [pickedAgentKey, setPickedAgentKey] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);

  // Reuse the comment composer's exact live agent roster & pageAgent data (matching ACL 100%).
  const agentsQ = useArtifactAgents(artifactId, canMention);
  const artifactQ = useArtifact(artifactId);
  const pageAgent =
    guest || !canMention ? null : (artifactQ.data?.pageAgent ?? null);

  const liveAgents = useMemo(() => liveAgentsOf(agentsQ.data), [agentsQ.data]);
  const agentsSettled = !canMention || agentsQ.isSuccess || agentsQ.isError;

  const targetAgent = useMemo(() => {
    if (pickedAgentKey) {
      const picked = liveAgents.find((a) => a.key === pickedAgentKey);
      if (picked) return picked;
    }
    return pickDefaultAgent(liveAgents, pageAgent?.key ?? null);
  }, [liveAgents, pickedAgentKey, pageAgent?.key]);

  const emptyBus = agentsSettled && liveAgents.length === 0;
  const createThread = useCreateThread(artifactId, guest);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || createThread.isPending) return;
    setSubmitError(null);
    setSubmitNotice(null);

    const anchor: AnchorInput =
      capturedAnchor.kind === "whole"
        ? { kind: "note" }
        : {
            kind: "text",
            exact: capturedAnchor.exact,
            prefix: capturedAnchor.prefix,
            suffix: capturedAnchor.suffix,
            ...(version && version >= 1 ? { version } : {}),
          };

    const body = buildAskAgentBody({
      prompt: trimmed,
      targetName: targetAgent?.name ?? null,
      isEmptyDoc,
    });

    try {
      const created = await createThread.mutateAsync({
        anchor,
        body,
        ...(targetAgent
          ? { mentions: [{ key: targetAgent.key }] }
          : pageAgent
            ? { notifyPageAgent: false }
            : {}),
      });
      setPrompt("");
      setSubmitNotice(
        targetAgent
          ? `Posted to Comments · routed to @${targetAgent.name}`
          : "Posted to Comments",
      );
      if ("id" in created && created.id) {
        onAskPosted?.(created.id);
      }
    } catch (err) {
      setSubmitError(errorCopy(err, "Couldn't post comment"));
    }
  };

  const starters = starterPromptsFor(title);
  const submitShortcut = mac ? "⌘↵" : "Ctrl+↵";

  return (
    <section
      ref={composerRef}
      className="oa-ask-composer"
      data-ask-composer=""
      aria-label="Ask Agent"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="oa-ask-top">
        <span
          className="oa-ask-pill oa-ask-pill-muted"
          data-ask-anchor=""
          title={capturedAnchor.label}
        >
          {capturedAnchor.label}
        </span>

        {targetAgent ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="oa-ask-target"
                data-ask-target=""
                aria-label={`Target agent: ${targetAgent.name}`}
                title="Switch target oa-bus agent"
              >
                <AppMark
                  product={targetAgent.product}
                  kind={targetAgent.appKind}
                  name={targetAgent.name}
                  className="size-3"
                />
                <span className="oa-ask-target-name">@{targetAgent.name}</span>
                <span className="oa-ask-dot oa-ask-dot-ok" aria-hidden="true" />
                {liveAgents.length > 1 && (
                  <ChevronDown
                    className="size-3 shrink-0 opacity-75"
                    aria-hidden="true"
                  />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="start"
              sideOffset={8}
              className="oa-fb-menu min-w-[216px]"
              data-ask-target-menu=""
            >
              <DropdownMenuLabel className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Live oa-bus agents
              </DropdownMenuLabel>
              {liveAgents.map((agent) => {
                const selected = agent.key === targetAgent.key;
                const sub = [agent.session, agent.product, agent.machine]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <DropdownMenuItem
                    key={agent.key}
                    data-ask-agent-opt={agent.key}
                    className="oa-fb-menu-item"
                    onSelect={() => setPickedAgentKey(agent.key)}
                  >
                    <AppMark
                      product={agent.product}
                      kind={agent.appKind}
                      name={agent.name}
                      className="size-3.5"
                    />
                    <span className="oa-fb-menu-main">
                      <span className="oa-fb-menu-lbl">@{agent.name}</span>
                      {sub && <span className="oa-fb-menu-sub">{sub}</span>}
                    </span>
                    <span
                      className="oa-ask-dot oa-ask-dot-ok"
                      aria-hidden="true"
                    />
                    {selected && (
                      <Check className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : !agentsSettled ? (
          <span className="oa-ask-pill oa-ask-pill-muted">
            Checking agents…
          </span>
        ) : (
          <span className="oa-ask-pill oa-ask-pill-warn" data-ask-no-target="">
            No live agent
          </span>
        )}

        <span
          className="oa-ask-pill oa-ask-pill-ok oa-ask-q1"
          data-ask-q1={isEmptyDoc ? "direct" : "suggest"}
        >
          {isEmptyDoc ? "Drafts directly" : "Suggests edits"}
        </span>
      </div>

      {isEmptyDoc && (
        <fieldset
          className="oa-starter-row"
          data-ask-starters=""
          aria-label="Starter prompts"
        >
          {starters.map((chip) => (
            <button
              key={chip.label}
              type="button"
              className="oa-starter-chip"
              data-starter-chip=""
              onClick={() => {
                setPrompt(chip.prompt);
                setSubmitError(null);
                setSubmitNotice(null);
                askInputRef.current?.focus();
              }}
            >
              {chip.label}
            </button>
          ))}
        </fieldset>
      )}

      {emptyBus && (
        <div className="oa-noagent-bar" data-ask-empty-bus="" role="status">
          No live agent connected on{" "}
          <code className="oa-noagent-code">oa-bus</code>. Connect one in{" "}
          <a href="/settings/connections" className="oa-noagent-link">
            Settings &gt; Connections
          </a>
          , or post this prompt as a comment for teammates.
        </div>
      )}

      <form className="oa-ask-input-row" onSubmit={handleSubmit}>
        <input
          ref={askInputRef}
          className="oa-ask-input"
          type="text"
          value={prompt}
          maxLength={COMMENT_BODY_MAX}
          disabled={createThread.isPending}
          aria-label="Ask Agent prompt"
          placeholder={
            targetAgent
              ? `Ask @${targetAgent.name} to write or edit here...`
              : "Post a comment for teammates..."
          }
          onChange={(e) => {
            setPrompt(e.target.value);
            if (submitError) setSubmitError(null);
            if (submitNotice) setSubmitNotice(null);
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
          data-ask-send=""
          disabled={!prompt.trim() || createThread.isPending}
        >
          <span>{createThread.isPending ? "Sending…" : "Send"}</span>
          <span className="oa-fb-kbd oa-fb-kbd-inv" aria-hidden="true">
            {submitShortcut}
          </span>
        </button>
      </form>

      {submitError && (
        <p className="oa-ask-error" role="alert" data-ask-error="">
          {submitError}
        </p>
      )}
      {submitNotice && !submitError && (
        <p className="oa-ask-status" role="status" data-ask-status="">
          {submitNotice}
        </p>
      )}
    </section>
  );
}

export function DocBottomBar({
  editor,
  artifactId,
  title,
  version,
  directEditing,
  editable,
  docMode,
  canComment,
  canMention,
  guest = false,
  onAskOpenChange,
  onAskPosted,
}: DocBottomBarProps) {
  const mac = useMemo(() => isMac(), []);
  const [askOpen, setAskOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [headingsOpen, setHeadingsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const askInputRef = useRef<HTMLInputElement>(null);
  const askTriggerRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLElement>(null);

  // Track visual viewport so the floating dock lifts cleanly above mobile keyboards (--oa-vv-bottom).
  useEffect(() => trackViewportVar(), []);
  const keyboard = useKeyboardOpen();

  // Mod-K opens the link popover from the editor when directEditing (parity with Toolbar.tsx).
  useEffect(() => {
    if (!directEditing) return;
    const dom = editor.view.dom;
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "k"
      ) {
        e.preventDefault();
        setLinkOpen(true);
      }
    };
    dom.addEventListener("keydown", onKey);
    return () => dom.removeEventListener("keydown", onKey);
  }, [editor, directEditing]);

  // Mirror live formatting & empty-doc state from Tiptap.
  const editorState = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      h1: e.isActive("heading", { level: 1 }),
      h2: e.isActive("heading", { level: 2 }),
      h3: e.isActive("heading", { level: 3 }),
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      codeBlock: e.isActive("codeBlock"),
      blockquote: e.isActive("blockquote"),
      bullet: e.isActive("bulletList"),
      ordered: e.isActive("orderedList"),
      task: e.isActive("taskList"),
      link: e.isActive("link"),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
      isEmptyDoc: e.state.doc.textContent.trim().length === 0,
      selFrom: e.state.selection.from,
      selTo: e.state.selection.to,
    }),
  });

  const isEmptyDoc = editorState.isEmptyDoc;

  // Capture selection/block anchor whenever the editor selection moves (while the composer isn't focused).
  const [capturedAnchor, setCapturedAnchor] = useState<AskAnchorContext>(() =>
    extractAskAnchor(editor, isEmptyDoc),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: selFrom/selTo trigger fresh capture on selection change
  useEffect(() => {
    const active = document.activeElement;
    if (active && composerRef.current?.contains(active)) return;
    setCapturedAnchor(extractAskAnchor(editor, isEmptyDoc));
  }, [editor, isEmptyDoc, editorState.selFrom, editorState.selTo]);

  // If the doc flips between empty and non-empty while open, refresh anchor.
  useEffect(() => {
    if (isEmptyDoc) {
      setCapturedAnchor({ kind: "whole", label: "Whole doc" });
    }
  }, [isEmptyDoc]);

  const canAsk = canComment && docMode !== "viewing";
  const showDock =
    docMode !== "viewing" && (directEditing || editable || canAsk);

  // Close Ask Agent if permission/mode revokes it.
  useEffect(() => {
    if (!canAsk && askOpen) {
      setAskOpen(false);
    }
  }, [canAsk, askOpen]);

  useEffect(() => {
    onAskOpenChange?.(askOpen && canAsk && showDock);
    return () => onAskOpenChange?.(false);
  }, [askOpen, canAsk, showDock, onAskOpenChange]);

  const openAsk = useCallback(() => {
    if (!canAsk) return;
    setCapturedAnchor(extractAskAnchor(editor, isEmptyDoc));
    setAskOpen(true);
    requestAnimationFrame(() => {
      askInputRef.current?.focus();
    });
  }, [canAsk, editor, isEmptyDoc]);

  const closeAsk = useCallback(
    (restoreFocus: "editor" | "trigger" = "editor") => {
      setAskOpen(false);
      requestAnimationFrame(() => {
        if (restoreFocus === "editor" && editable) {
          editor.commands.focus();
        } else {
          askTriggerRef.current?.focus();
        }
      });
    },
    [editable, editor],
  );

  const toggleAsk = useCallback(() => {
    if (askOpen) closeAsk("editor");
    else openAsk();
  }, [askOpen, closeAsk, openAsk]);

  // Global Cmd/Ctrl+J shortcut to open/toggle Ask Agent.
  useEffect(() => {
    if (!canAsk) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "j"
      ) {
        e.preventDefault();
        toggleAsk();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canAsk, toggleAsk]);

  if (!showDock) return null;

  const headingLabel = editorState.h1
    ? "H1"
    : editorState.h2
      ? "H2"
      : editorState.h3
        ? "H3"
        : "Aa";
  const headingActive = editorState.h1 || editorState.h2 || editorState.h3;
  const askShortcut = shortcutText(ASK_KEYS, mac);

  return (
    <TooltipProvider delayDuration={400}>
      <div
        className="oa-doc-bottom-dock"
        data-doc-bottom-dock=""
        data-keyboard={keyboard ? "" : undefined}
        data-oa-keep-selection=""
      >
        {canAsk && askOpen && (
          <AskAgentComposer
            artifactId={artifactId}
            title={title}
            version={version}
            isEmptyDoc={isEmptyDoc}
            capturedAnchor={capturedAnchor}
            canMention={canMention}
            guest={guest}
            mac={mac}
            composerRef={composerRef}
            askInputRef={askInputRef}
            onClose={() => closeAsk("editor")}
            onAskPosted={onAskPosted}
          />
        )}

        <Popover open={linkOpen && directEditing} onOpenChange={setLinkOpen}>
          <PopoverAnchor asChild>
            <div
              className="oa-float-pill"
              role="toolbar"
              aria-label="Floating bottom bar"
              aria-orientation="horizontal"
              data-doc-bottom-bar=""
              data-bar-mode={directEditing ? "editing" : docMode}
            >
              {directEditing && (
                <span className="oa-fb-group">
                  <DropdownMenu
                    modal={false}
                    open={headingsOpen}
                    onOpenChange={setHeadingsOpen}
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            className={`oa-fb-btn${headingActive ? " on" : ""}`}
                            aria-label="Text and headings"
                            aria-pressed={headingActive}
                            data-tool="headings"
                            onMouseDown={(e) => e.preventDefault()}
                          >
                            <span>{headingLabel}</span>
                            <ChevronDown
                              className="size-3 opacity-70"
                              aria-hidden="true"
                            />
                          </button>
                        </DropdownMenuTrigger>
                      </TooltipTrigger>
                      <TooltipContent side="top" sideOffset={8}>
                        Text and headings
                      </TooltipContent>
                    </Tooltip>
                    <DropdownMenuContent
                      side="top"
                      align="start"
                      sideOffset={10}
                      className="oa-fb-menu min-w-[196px]"
                      data-tool-menu="headings"
                    >
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="paragraph"
                        onSelect={() => chain(editor).setParagraph().run()}
                      >
                        <Pilcrow
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Normal text</span>
                        {!headingActive && (
                          <Check
                            className="ml-auto size-3.5"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      {([1, 2, 3] as const).map((level) => {
                        const Icon = [Heading1, Heading2, Heading3][level - 1];
                        const active =
                          level === 1
                            ? editorState.h1
                            : level === 2
                              ? editorState.h2
                              : editorState.h3;
                        return (
                          <DropdownMenuItem
                            key={level}
                            className="oa-fb-menu-item"
                            data-tool={`h${level}`}
                            onSelect={() =>
                              chain(editor).toggleHeading({ level }).run()
                            }
                          >
                            <Icon
                              className="size-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="oa-fb-menu-lbl">
                              Heading {level}
                            </span>
                            <span className="oa-fb-menu-kbd">
                              {shortcutText(
                                { mod: true, alt: true, key: String(level) },
                                mac,
                              )}
                            </span>
                            {active && (
                              <Check
                                className="size-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`oa-fb-btn${editorState.bold ? " on" : ""}`}
                        aria-label="Bold"
                        aria-pressed={editorState.bold}
                        aria-keyshortcuts={ariaShortcut(
                          { mod: true, key: "b" },
                          mac,
                        )}
                        data-tool="bold"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).toggleBold().run()}
                      >
                        <b>B</b>
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Bold{" "}
                      <span className="oa-doc-keys">
                        {shortcutText({ mod: true, key: "b" }, mac)}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`oa-fb-btn${editorState.italic ? " on" : ""}`}
                        aria-label="Italic"
                        aria-pressed={editorState.italic}
                        aria-keyshortcuts={ariaShortcut(
                          { mod: true, key: "i" },
                          mac,
                        )}
                        data-tool="italic"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).toggleItalic().run()}
                      >
                        <i>I</i>
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Italic{" "}
                      <span className="oa-doc-keys">
                        {shortcutText({ mod: true, key: "i" }, mac)}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  <span className="oa-fb-sep" aria-hidden="true" />

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`oa-fb-btn${editorState.task ? " on" : ""}`}
                        aria-label="Checklist"
                        aria-pressed={editorState.task}
                        aria-keyshortcuts={ariaShortcut(
                          { mod: true, shift: true, key: "9" },
                          mac,
                        )}
                        data-tool="task"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).toggleTaskList().run()}
                      >
                        <ListTodo className="size-3.5" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Checklist{" "}
                      <span className="oa-doc-keys">
                        {shortcutText(
                          { mod: true, shift: true, key: "9" },
                          mac,
                        )}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`oa-fb-btn oa-mob-hide${editorState.link ? " on" : ""}`}
                        aria-label="Link"
                        aria-pressed={editorState.link}
                        aria-keyshortcuts={ariaShortcut(LINK_KEYS, mac)}
                        aria-haspopup="dialog"
                        aria-expanded={linkOpen}
                        data-tool="link"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setLinkOpen((v) => !v)}
                      >
                        <LinkIcon className="size-3.5" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Link{" "}
                      <span className="oa-doc-keys">
                        {shortcutText(LINK_KEYS, mac)}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`oa-fb-btn oa-mob-hide${editorState.blockquote ? " on" : ""}`}
                        aria-label="Blockquote"
                        aria-pressed={editorState.blockquote}
                        data-tool="blockquote"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).toggleBlockquote().run()}
                      >
                        <Quote className="size-3.5" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Blockquote
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`oa-fb-btn oa-mob-hide${editorState.code ? " on" : ""}`}
                        aria-label="Inline code"
                        aria-pressed={editorState.code}
                        aria-keyshortcuts={ariaShortcut(
                          { mod: true, key: "e" },
                          mac,
                        )}
                        data-tool="code"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).toggleCode().run()}
                      >
                        <Code className="size-3.5" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Inline code{" "}
                      <span className="oa-doc-keys">
                        {shortcutText({ mod: true, key: "e" }, mac)}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  <DropdownMenu
                    modal={false}
                    open={moreOpen}
                    onOpenChange={setMoreOpen}
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            className="oa-fb-btn"
                            aria-label="More formatting"
                            data-tool="more"
                            onMouseDown={(e) => e.preventDefault()}
                          >
                            <Ellipsis className="size-3.5" aria-hidden="true" />
                          </button>
                        </DropdownMenuTrigger>
                      </TooltipTrigger>
                      <TooltipContent side="top" sideOffset={8}>
                        More formatting
                      </TooltipContent>
                    </Tooltip>
                    <DropdownMenuContent
                      side="top"
                      align="end"
                      sideOffset={10}
                      className="oa-fb-menu min-w-[212px]"
                      data-tool-menu="more"
                    >
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="bullet"
                        onSelect={() => chain(editor).toggleBulletList().run()}
                      >
                        <List
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Bulleted list</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText(
                            { mod: true, shift: true, key: "8" },
                            mac,
                          )}
                        </span>
                        {editorState.bullet && (
                          <Check
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="ordered"
                        onSelect={() => chain(editor).toggleOrderedList().run()}
                      >
                        <ListOrdered
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Numbered list</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText(
                            { mod: true, shift: true, key: "7" },
                            mac,
                          )}
                        </span>
                        {editorState.ordered && (
                          <Check
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="more-blockquote"
                        onSelect={() => chain(editor).toggleBlockquote().run()}
                      >
                        <Quote
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Blockquote</span>
                        {editorState.blockquote && (
                          <Check
                            className="ml-auto size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="more-code"
                        onSelect={() => chain(editor).toggleCode().run()}
                      >
                        <Code
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Inline code</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText({ mod: true, key: "e" }, mac)}
                        </span>
                        {editorState.code && (
                          <Check
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="codeBlock"
                        onSelect={() => chain(editor).toggleCodeBlock().run()}
                      >
                        <SquareCode
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Code block</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText(
                            { mod: true, alt: true, key: "c" },
                            mac,
                          )}
                        </span>
                        {editorState.codeBlock && (
                          <Check
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="strike"
                        onSelect={() => chain(editor).toggleStrike().run()}
                      >
                        <Strikethrough
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Strikethrough</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText(
                            { mod: true, shift: true, key: "s" },
                            mac,
                          )}
                        </span>
                        {editorState.strike && (
                          <Check
                            className="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="more-link"
                        onSelect={() => setLinkOpen(true)}
                      >
                        <LinkIcon
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Link</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText(LINK_KEYS, mac)}
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="hr"
                        onSelect={() => chain(editor).setHorizontalRule().run()}
                      >
                        <Minus
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Divider</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="undo"
                        disabled={!editorState.canUndo}
                        onSelect={() => chain(editor).undo().run()}
                      >
                        <Undo2
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Undo</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText({ mod: true, key: "z" }, mac)}
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="oa-fb-menu-item"
                        data-tool="redo"
                        disabled={!editorState.canRedo}
                        onSelect={() => chain(editor).redo().run()}
                      >
                        <Redo2
                          className="size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="oa-fb-menu-lbl">Redo</span>
                        <span className="oa-fb-menu-kbd">
                          {shortcutText(
                            { mod: true, shift: true, key: "z" },
                            mac,
                          )}
                        </span>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  {canAsk && <span className="oa-fb-sep" aria-hidden="true" />}
                </span>
              )}

              {!directEditing && editable && (
                <span className="oa-fb-group">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="oa-fb-btn"
                        aria-label="Undo"
                        disabled={!editorState.canUndo}
                        data-tool="undo"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).undo().run()}
                      >
                        <Undo2 className="size-3.5" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Undo{" "}
                      <span className="oa-doc-keys">
                        {shortcutText({ mod: true, key: "z" }, mac)}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="oa-fb-btn"
                        aria-label="Redo"
                        disabled={!editorState.canRedo}
                        data-tool="redo"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).redo().run()}
                      >
                        <Redo2 className="size-3.5" aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Redo{" "}
                      <span className="oa-doc-keys">
                        {shortcutText(
                          { mod: true, shift: true, key: "z" },
                          mac,
                        )}
                      </span>
                    </TooltipContent>
                  </Tooltip>

                  {canAsk && <span className="oa-fb-sep" aria-hidden="true" />}
                </span>
              )}

              {canAsk && (
                <button
                  ref={askTriggerRef}
                  type="button"
                  className={`oa-ask-trigger${askOpen ? "" : " inactive"}`}
                  data-ask-trigger=""
                  aria-expanded={askOpen}
                  aria-keyshortcuts={ariaShortcut(ASK_KEYS, mac)}
                  onClick={toggleAsk}
                >
                  <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Ask Agent</span>
                  <span className="oa-fb-kbd oa-fb-kbd-ask" aria-hidden="true">
                    {askShortcut}
                  </span>
                </button>
              )}
            </div>
          </PopoverAnchor>
          {linkOpen && directEditing && (
            <PopoverContent
              side="top"
              align="center"
              sideOffset={10}
              collisionPadding={8}
              className="w-72 p-2"
            >
              <BottomLinkForm
                editor={editor}
                on={editorState.link}
                onClose={() => setLinkOpen(false)}
              />
            </PopoverContent>
          )}
        </Popover>
      </div>
    </TooltipProvider>
  );
}
