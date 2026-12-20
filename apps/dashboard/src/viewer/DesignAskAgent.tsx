import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { AskAgentComposer, useAskAgent } from "./AskAgentComposer";
import type { AskSelection } from "./askAgentSelection";

const isMac = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export interface DesignAskAnchor {
  artboardId: string;
  artboardName: string;
  elementId?: string | null;
  elementLabel?: string | null;
}

/** Comment body for a Design Ask Agent note: `[artboard:<id> · <name>]`, plus the selected layer. */
export function buildDesignAskBody(opts: {
  prompt: string;
  anchor: DesignAskAnchor;
  targetName: string | null;
}): string {
  const prompt = opts.prompt.trim();
  if (!prompt) return "";
  const { artboardId, artboardName, elementId, elementLabel } = opts.anchor;
  const parts = [`artboard:${artboardId} · ${artboardName.trim()}`];
  if (elementLabel?.trim()) {
    parts.push(
      `Element: ${elementLabel.trim()}${elementId ? ` (${elementId})` : ""}`,
    );
  }
  const tag = `[${parts.join(" · ")}]`;
  if (!opts.targetName) return `${tag} ${prompt}`;
  const mention = `@${opts.targetName}`;
  return prompt.toLowerCase().startsWith(mention.toLowerCase())
    ? `${tag} ${prompt}`
    : `${mention} ${tag} ${prompt}`;
}

/** The Ask Agent button for the Design float pill (DoR Section 2). */
export function DesignAskTrigger({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  const mac = useMemo(() => isMac(), []);
  return (
    <button
      type="button"
      className="oa-ask-trigger"
      data-design-ask-trigger=""
      aria-expanded={open}
      aria-keyshortcuts={mac ? "Meta+J" : "Control+J"}
      onClick={onToggle}
    >
      <Sparkles className="size-3.5" aria-hidden="true" />
      <span>Ask Agent</span>
      <kbd className="oa-ask-kbd">{mac ? "⌘J" : "Ctrl+J"}</kbd>
    </button>
  );
}

/**
 * The anchored Ask Agent composer for Design: the shared `AskAgentComposer`
 * with the artboard anchor and Design copy.
 */
export function DesignAskComposer({
  selection,
  artifactId,
  guest,
  canMention,
  anchor,
  onClose,
  onAskPosted,
}: {
  selection: AskSelection;
  artifactId: string;
  guest: boolean;
  canMention: boolean;
  anchor: DesignAskAnchor;
  onClose: () => void;
  onAskPosted?: (threadId: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const mac = useMemo(() => isMac(), []);

  useEffect(() => input.current?.focus(), []);

  const ask = useAskAgent({
    selection,
    artifactId,
    guest,
    canMention,
    open: true,
    buildBody: ({ prompt, targetName }) =>
      buildDesignAskBody({ prompt, anchor, targetName }),
    threadAnchor: { kind: "note" },
    onAskPosted,
  });
  const label = anchor.elementLabel?.trim()
    ? `Element: ${anchor.elementLabel.trim()}`
    : `Artboard: ${anchor.artboardName.trim() || "Untitled"}`;

  return (
    <AskAgentComposer
      hook="design"
      className="oa-ask-composer absolute bottom-16 left-1/2 z-30 -translate-x-1/2"
      anchorLabel={label}
      anchorTitle={label}
      anchorData={{
        "artboard-id": anchor.artboardId,
        "element-id": anchor.elementId || undefined,
      }}
      ask={ask}
      inputRef={input}
      inputLabel={`Ask about ${label}`}
      placeholder={
        ask.targetAgent
          ? `Ask @${ask.targetAgent.name} to refine this artboard…`
          : "Leave a note anchored to this artboard…"
      }
      submitShortcut={mac ? "⌘↵" : "Ctrl+↵"}
      showAgentDot={false}
      onClose={onClose}
    />
  );
}
