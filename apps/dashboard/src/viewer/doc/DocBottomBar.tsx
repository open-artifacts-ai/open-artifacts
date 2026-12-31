import { isAllowedExternalImageUrl } from "@oa/doc-schema";
import {
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
  ANCHOR_LIMITS,
  type AnchorInput,
  type ArtifactAgent,
  type ByokFallbackReason,
  COMMENT_BODY_MAX,
  type Comment as CommentRecord,
  type CommentThread,
  DOCS_IMAGES_FLAG,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_FLAG,
  hostedAiModelIdOf,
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
import type { Node as PMNode } from "@tiptap/pm/model";
import { useEditorState } from "@tiptap/react";
import {
  Check,
  ChevronDown,
  Code,
  Ellipsis,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  Image as ImageIcon,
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
  Users,
} from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  HostedAiCreditsExhaustedCard,
  HostedAiMark,
  HostedAiModelBadge,
  HostedAiModelPicker,
  HostedAiStreamLine,
} from "../../ai/HostedAiBits";
import { TurnCreditNotice } from "../../ai/TurnCreditNotice";
import {
  getHostedAiModelOption,
  isCreditsExhaustedError,
  isHostedAiAgent,
  isSelfHostedAiLimitError,
  modelWeightOf,
  parseCreditsExhaustedError,
  useAssistantDefaultModel,
  useHostedAiAsk,
} from "../../api/ai";
import { byokComposerCueText, byokFallbackNoticeText } from "../../api/byok";
import { useArtifactAgents, useCreateThread } from "../../api/comments";
import { errorCopy } from "../../api/errorCopy";
import { useLibraryAvailability } from "../../api/libraryAssistant";
import { useTurnCredits, useTurnRefusal } from "../../api/personalCredits";
import { BUS_POLL_MS, useArtifact } from "../../api/queries";
import { useFlag, useMePassiveQuery } from "../../api/useFlag";
import { AppMark } from "../../bus/AgentApp";
import { usePaletteEnabled } from "../../layout/shortcuts";
import { editorKeepsLinkKey } from "../../palette/shortcut";
import {
  type AskSelection,
  liveAgentsOf,
  resolveAskTarget,
  useAskAgentChoice,
} from "../askAgentSelection";
import { HostedAiStatusesContext } from "../comments/CommentsBody";
import {
  trackViewportVar,
  useKeyboardOpen,
  visualCollisionPadding,
} from "../comments/viewport";

const TARGET_COLLISION_PADDING = visualCollisionPadding(8);

import { InsertCodeBlockButton } from "./DocCodeBlockPopover";
import {
  DOC_ASK_AGENT_EVENT,
  docImageSource,
  insertDocImage,
} from "./DocImageNode";
import { InsertTableButton } from "./DocTableToolbar";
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
 * Slice a passage into contiguous `prefix + exact + suffix` within ANCHOR_LIMITS.
 * When `rawTarget` exceeds `ANCHOR_LIMITS.exact`, `suffix` starts immediately
 * after the truncated `exact` slice so repeated long passages stay unambiguous.
 */
function sliceAnchoredPassage(
  beforeText: string,
  rawTarget: string,
  afterText: string,
): { exact: string; prefix: string; suffix: string } | null {
  const trimmedStart = rawTarget.trimStart();
  const leadCount = rawTarget.length - trimmedStart.length;
  const trimmed = trimmedStart.trimEnd();
  if (trimmed.length === 0) return null;
  const trailWs = trimmedStart.slice(trimmed.length);
  const exact = trimmed.slice(0, ANCHOR_LIMITS.exact);
  const remainder = trimmed.slice(exact.length) + trailWs;
  const prefix = (beforeText + rawTarget.slice(0, leadCount)).slice(
    -ANCHOR_LIMITS.context,
  );
  const suffix = (remainder + afterText).slice(0, ANCHOR_LIMITS.context);
  return { exact, prefix, suffix };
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

  // A selected image anchors on its doc.md line, like a block of text (#4400, #6161).
  const picked = (state.selection as { node?: PMNode }).node;
  if (
    picked?.type.name === "docImage" &&
    (picked.attrs.imageId || isAllowedExternalImageUrl(picked.attrs.src))
  ) {
    const exact = docImageSource(
      picked.attrs.alt || picked.attrs.caption || null,
      picked.attrs.imageId,
      picked.attrs.src,
    );
    const before = state.doc.textBetween(
      Math.max(0, from - ANCHOR_LIMITS.context),
      from,
      " ",
    );
    const after = state.doc.textBetween(
      to,
      Math.min(docSize, to + ANCHOR_LIMITS.context),
      " ",
    );
    return {
      kind: "block",
      label: `Image: "${truncateLabel(picked.attrs.caption || picked.attrs.alt || "Untitled image")}"`,
      exact: exact.slice(0, ANCHOR_LIMITS.exact),
      prefix: before.slice(-ANCHOR_LIMITS.context),
      suffix: after.slice(0, ANCHOR_LIMITS.context),
    };
  }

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
    const rawTarget = state.doc.textBetween(from, to, " ");
    const beforeText = state.doc.textBetween(
      Math.max(0, from - ANCHOR_LIMITS.context),
      from,
      " ",
    );
    const afterText = state.doc.textBetween(
      to,
      Math.min(docSize, to + ANCHOR_LIMITS.context),
      " ",
    );
    const sliced = sliceAnchoredPassage(beforeText, rawTarget, afterText);
    if (sliced) {
      return {
        kind: "selection",
        label: `Selection: "${truncateLabel(sliced.exact)}"`,
        exact: sliced.exact,
        prefix: sliced.prefix,
        suffix: sliced.suffix,
      };
    }
  }

  const $from = state.selection.$from;
  const blockRaw = $from.parent.textContent;
  if (blockRaw.trim().length > 0) {
    const blockStart = $from.start();
    const blockEnd = $from.end();
    const beforeText = state.doc.textBetween(
      Math.max(0, blockStart - ANCHOR_LIMITS.context),
      blockStart,
      " ",
    );
    const afterText = state.doc.textBetween(
      blockEnd,
      Math.min(docSize, blockEnd + ANCHOR_LIMITS.context),
      " ",
    );
    const sliced = sliceAnchoredPassage(beforeText, blockRaw, afterText);
    if (sliced) {
      return {
        kind: "block",
        label: `Block: "${truncateLabel(sliced.exact)}"`,
        exact: sliced.exact,
        prefix: sliced.prefix,
        suffix: sliced.suffix,
      };
    }
  }

  return { kind: "whole", label: "Whole doc" };
}

export { liveAgentsOf, pickDefaultAgent } from "../askAgentSelection";
/** Q1 framing suffix appended to agent-targeted Ask Agent comments. */
export function askFramingFor(isEmptyDoc: boolean): string {
  return isEmptyDoc
    ? "\n\n_(Doc is empty — draft directly.)_"
    : "\n\n_(Please make edits as tracked suggestions.)_";
}

/** Exact character overhead added by the @mention prefix and Q1 framing suffix. */
export function askPromptOverhead(opts: {
  prompt: string;
  targetName: string | null;
  isEmptyDoc: boolean;
}): number {
  if (!opts.targetName) return 0;
  const trimmed = opts.prompt.trim();
  const mentionPrefix = `@${opts.targetName}`;
  const alreadyMentions = trimmed
    .toLowerCase()
    .startsWith(mentionPrefix.toLowerCase());
  const prefixOverhead = alreadyMentions ? 0 : mentionPrefix.length + 1;
  return prefixOverhead + askFramingFor(opts.isEmptyDoc).length;
}

/** Maximum user prompt length that fits within COMMENT_BODY_MAX with zero truncation. */
export function maxAskPromptLength(opts: {
  prompt?: string;
  targetName: string | null;
  isEmptyDoc: boolean;
}): number {
  const overhead = askPromptOverhead({
    prompt: opts.prompt ?? "",
    targetName: opts.targetName,
    isEmptyDoc: opts.isEmptyDoc,
  });
  return Math.max(1, COMMENT_BODY_MAX - overhead);
}

/**
 * Build the comment body for a comment-backed Ask Agent submission.
 * Implements Leo's settled Q1 decision (`suggest_on_existing`):
 * - Existing prose: instruct the targeted agent to make tracked suggestions (`suggest: true`)
 * - Empty doc: allow direct drafting without suggestion noise
 * Never silently truncates the user's prompt.
 */
export function buildAskAgentBody(opts: {
  prompt: string;
  targetName: string | null;
  isEmptyDoc: boolean;
}): string {
  const trimmed = opts.prompt.trim();
  if (!trimmed) return "";
  if (!opts.targetName) {
    return trimmed;
  }
  const mentionPrefix = `@${opts.targetName}`;
  const alreadyMentions = trimmed
    .toLowerCase()
    .startsWith(mentionPrefix.toLowerCase());
  const lead = alreadyMentions ? trimmed : `${mentionPrefix} ${trimmed}`;
  return `${lead}${askFramingFor(opts.isEmptyDoc)}`;
}

/**
 * Status copy for a submitted Ask Agent thread, honoring exact server-reported
 * requestFacts / mention delivery states first before falling back to cached
 * askState when the server reported no explicit status.
 */
export function askSubmitNotice(
  created: CommentThread | CommentRecord,
  targetAgent: ArtifactAgent | null,
): string {
  if (!targetAgent) return "Posted to Comments";
  const first = "comments" in created ? created.comments[0] : created;
  const factStatus: string | undefined = first?.requestFacts?.find(
    (f) => f.key === targetAgent.key,
  )?.status;
  const mentionDelivery: string | undefined = first?.mentions?.find(
    (m) => m.key === targetAgent.key,
  )?.delivery;

  // 1. Inspect exact server-returned requestFacts / delivery state FIRST.
  if (factStatus === "lapsed") {
    return "Posted to Comments · Request lapsed";
  }
  if (
    factStatus === "offline" ||
    factStatus === "gone" ||
    factStatus === "unreachable" ||
    mentionDelivery === "offline" ||
    mentionDelivery === "gone" ||
    mentionDelivery === "unreachable"
  ) {
    return "Posted to Comments · Agent is offline";
  }
  if (factStatus === "waiting_owner" || factStatus === "held") {
    return "Posted to Comments · Waiting for owner approval";
  }
  if (mentionDelivery === "withdrawn") {
    return "Posted to Comments · Mention withdrawn";
  }

  // 2. Only fall back to cached askState when server response has no explicit status/delivery.
  const hasExplicitServerState = Boolean(factStatus || mentionDelivery);
  if (!hasExplicitServerState && targetAgent.askState === "held") {
    return "Posted to Comments · Waiting for owner approval";
  }
  return `Posted to Comments · routed to @${targetAgent.name}`;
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
  /** True once the Yjs room has completed initial sync so doc emptiness is known. */
  synced?: boolean;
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
export function AskAgentComposer({
  selection,
  artifactId,
  title,
  version,
  isEmptyDoc,
  capturedAnchor,
  canMention,
  synced,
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
  selection: AskSelection;
  capturedAnchor: AskAnchorContext;
  canMention: boolean;
  synced: boolean;
  guest: boolean;
  mac: boolean;
  composerRef: React.RefObject<HTMLElement | null>;
  askInputRef: React.RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onAskPosted?: (threadId: string) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const { choice: agentChoice, setChoice: setAgentChoice } = selection;
  const [submitError, setSubmitError] = useState<{
    text: string;
    mayMentionAgent: boolean;
  } | null>(null);
  const [submitNotice, setSubmitNotice] = useState<{
    text: string;
    mentionsAgent: boolean;
  } | null>(null);

  // Reuse the comment composer's exact live agent roster & pageAgent data (matching ACL 100%).
  // Trigger a fresh fetch on open and poll live presence while the composer stays open.
  const mentionAllowed = canMention && !guest;
  const mentionAllowedRef = useRef(mentionAllowed);
  mentionAllowedRef.current = mentionAllowed;
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const agentsQ = useArtifactAgents(artifactId, mentionAllowed, {
    livePollMs: BUS_POLL_MS,
    refetchOnMountAlways: true,
  });
  const artifactQ = useArtifact(artifactId);
  const pageAgent = !mentionAllowed
    ? null
    : (artifactQ.data?.pageAgent ?? null);

  const agentsError = mentionAllowed && agentsQ.isError;
  // Never expose cached agents once canMention is revoked or the latest roster fetch failed.
  const liveAgents = useMemo(
    () =>
      mentionAllowed && !agentsError
        ? liveAgentsOf(agentsQ.data, hostedAiOn)
        : [],
    [mentionAllowed, agentsError, agentsQ.data, hostedAiOn],
  );
  const agentsSettled = !mentionAllowed || agentsQ.isSuccess || agentsQ.isError;

  // useAskAgentChoice resets the target on revocation. Clear the notice and error here.
  useEffect(() => {
    if (!mentionAllowed) {
      setSubmitNotice((prev) => (prev?.mentionsAgent ? null : prev));
      setSubmitError(null);
    }
  }, [mentionAllowed]);

  const { targetAgent, pickedOffline } = resolveAskTarget(
    selection,
    liveAgents,
    pageAgent?.key,
    agentsSettled,
    !mentionAllowed || agentsError,
  );
  const rosterUnavailable = agentsError && agentChoice.kind !== "teammates";
  const rosterLoading =
    mentionAllowed &&
    agentChoice.kind !== "teammates" &&
    (agentsQ.isPending || (agentsQ.isError && agentsQ.isFetching));
  const explicitTargetMissing =
    mentionAllowed && agentChoice.kind === "agent" && !targetAgent;
  const emptyBus =
    agentsSettled &&
    !agentsError &&
    liveAgents.length === 0 &&
    !pickedOffline &&
    agentChoice.kind !== "teammates";

  const trimmedPrompt = prompt.trim();
  const maxPromptLen = maxAskPromptLength({
    prompt,
    targetName: targetAgent?.name ?? null,
    isEmptyDoc,
  });
  const overBy = trimmedPrompt.length - maxPromptLen;
  const promptTooLong = overBy > 0;
  const showCharCount =
    promptTooLong || trimmedPrompt.length >= Math.max(0, maxPromptLen - 200);

  const meQ = useMePassiveQuery();
  const me = meQ.data ?? null;
  const isHostedInstance = me?.instance.hosted === true;
  const canManageAiBilling =
    hostedAiOn &&
    isHostedInstance &&
    (me?.user.role === "owner" || me?.user.role === "admin");
  const planTier = me?.instance.billing?.tier ?? "free";
  const isPaidPlan =
    planTier === "solo" || planTier === "team" || planTier === "business";
  const hostedAsk = useHostedAiAsk(artifactId);
  const askAbortRef = useRef<AbortController | null>(null);
  const aiStatuses = useContext(HostedAiStatusesContext);
  const livePageAiStatus = useMemo(() => {
    if (!hostedAiOn) return undefined;
    const pageLevel = aiStatuses.get("__page__");
    if (pageLevel?.active) return pageLevel;
    let latestActive: typeof pageLevel;
    for (const st of aiStatuses.values()) {
      if (st.active) latestActive = st;
    }
    return latestActive;
  }, [hostedAiOn, aiStatuses]);
  useEffect(() => {
    return () => {
      askAbortRef.current?.abort();
      askAbortRef.current = null;
    };
  }, []);
  const [hostedExhausted, setHostedExhausted] = useState<{
    planTier: typeof planTier;
    canTopUp: boolean;
    canUpgrade: boolean;
  } | null>(null);
  const [byokFallbackNotice, setByokFallbackNotice] = useState<{
    reason?: ByokFallbackReason;
  } | null>(null);

  const targetOpenedByTouchRef = useRef(false);
  const createThread = useCreateThread(artifactId, guest);
  const isHostedTarget = hostedAiOn && isHostedAiAgent(targetAgent);
  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const byokAvail = useLibraryAvailability(byokFlagOn && isHostedTarget);
  const byok = byokFlagOn && isHostedTarget ? (byokAvail?.byok ?? null) : null;
  const defaultModel = useAssistantDefaultModel(
    isHostedTarget && isHostedInstance && !byok && frontierOn,
  );
  const [overrideModel, setOverrideModel] =
    useState<AiModelCreditFamily | null>(null);
  const assistantCreditsQ = useTurnCredits(
    me,
    canManageAiBilling,
    isHostedTarget && !byok,
  );
  const turnRefused = useTurnRefusal(assistantCreditsQ, hostedAsk, prompt);
  const creditBlocked = isHostedTarget && !byok && assistantCreditsQ.blocked;
  const isAskPending = createThread.isPending || hostedAsk.isPending;
  const candidateModel =
    frontierOn && isHostedInstance && !byok
      ? (overrideModel ?? defaultModel.family)
      : "deepseek";
  const effectiveModel: AiModelCreditFamily =
    !frontierOn ||
    (!isPaidPlan && getHostedAiModelOption(candidateModel).paidOnly)
      ? "deepseek"
      : candidateModel;
  const effectiveWeight = modelWeightOf(
    effectiveModel,
    assistantCreditsQ.data?.modelCreditWeights,
  );
  const hasLocalAgents = liveAgents.some((a) => !isHostedAiAgent(a));

  const cancelHostedAsk = () => {
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    hostedAsk.reset();
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (
      creditBlocked ||
      !trimmedPrompt ||
      isAskPending ||
      !synced ||
      pickedOffline ||
      explicitTargetMissing ||
      rosterUnavailable ||
      rosterLoading
    ) {
      return;
    }
    if (promptTooLong) {
      setSubmitError({
        text: `Prompt exceeds maximum length by ${overBy} ${overBy === 1 ? "character" : "characters"} (${trimmedPrompt.length.toLocaleString("en")}/${maxPromptLen.toLocaleString("en")}). Shorten it to send.`,
        mayMentionAgent: false,
      });
      return;
    }
    setSubmitError(null);
    setSubmitNotice(null);
    setHostedExhausted(null);
    setByokFallbackNotice(null);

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

    if (isHostedTarget) {
      askAbortRef.current?.abort();
      const ctrl = new AbortController();
      askAbortRef.current = ctrl;
      try {
        const result = await hostedAsk.mutateAsync({
          prompt: trimmedPrompt,
          anchor,
          ...(overrideModel !== null && frontierOn && isHostedInstance && !byok
            ? { model: hostedAiModelIdOf(effectiveModel) }
            : {}),
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted || askAbortRef.current !== ctrl) return;
        askAbortRef.current = null;
        setPrompt("");
        setOverrideModel(null);
        if (result.payer === "oa_fallback" && isHostedInstance) {
          setByokFallbackNotice({ reason: result.fallbackReason });
        } else {
          setByokFallbackNotice(null);
        }
        setSubmitNotice({
          text: `${targetAgent?.name || HOSTED_AI_AGENT_NAME} replied.`,
          mentionsAgent: true,
        });
        if (result.threadId) onAskPosted?.(result.threadId);
      } catch (err) {
        if (
          ctrl.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          if (askAbortRef.current === ctrl) askAbortRef.current = null;
          return;
        }
        if (askAbortRef.current === ctrl) askAbortRef.current = null;
        if (isCreditsExhaustedError(err)) {
          if (!byok && assistantCreditsQ.personal.scoped) return;
          const d = parseCreditsExhaustedError(err);
          setHostedExhausted({
            planTier: d?.planTier ?? planTier,
            canTopUp: canManageAiBilling && (d?.canTopUp ?? true),
            canUpgrade: canManageAiBilling && (d?.canUpgrade ?? true),
          });
        } else if (
          !isHostedInstance &&
          !byok &&
          isSelfHostedAiLimitError(err)
        ) {
          setHostedExhausted({
            planTier,
            canTopUp: false,
            canUpgrade: false,
          });
        } else {
          setSubmitError({
            text: errorCopy(err, "Couldn't reach your assistant."),
            mayMentionAgent: true,
          });
        }
      }
      return;
    }

    const body = buildAskAgentBody({
      prompt: trimmedPrompt,
      targetName: targetAgent?.name ?? null,
      isEmptyDoc,
    });
    if (body.length > COMMENT_BODY_MAX) {
      const excess = body.length - COMMENT_BODY_MAX;
      setSubmitError({
        text: `Prompt exceeds maximum length by ${excess} ${excess === 1 ? "character" : "characters"}. Shorten it to send.`,
        mayMentionAgent: false,
      });
      return;
    }

    try {
      const created = await createThread.mutateAsync({
        anchor,
        body,
        ...(targetAgent
          ? { mentions: [{ key: targetAgent.key }] }
          : agentChoice.kind === "teammates" || pageAgent
            ? { notifyPageAgent: false }
            : {}),
      });
      setPrompt("");
      const stillAllowed = mentionAllowedRef.current;
      const noticeTarget = stillAllowed ? targetAgent : null;
      setSubmitNotice({
        text: askSubmitNotice(created, noticeTarget),
        mentionsAgent: Boolean(noticeTarget),
      });
      if ("id" in created && created.id) {
        onAskPosted?.(created.id);
      }
    } catch (err) {
      const stillAllowed = mentionAllowedRef.current;
      setSubmitError({
        text: stillAllowed
          ? errorCopy(err, "Couldn't post comment")
          : "Could not post comment",
        mayMentionAgent: stillAllowed,
      });
    }
  };

  const visibleSubmitError =
    submitError && (mentionAllowed || !submitError.mayMentionAgent)
      ? submitError.text
      : null;

  const starters = starterPromptsFor(title);
  const submitShortcut = mac ? "⌘↵" : "Ctrl+↵";
  const showTargetDropdown =
    mentionAllowed &&
    (Boolean(targetAgent) ||
      (pickedOffline && liveAgents.length > 0) ||
      (agentChoice.kind === "teammates" && liveAgents.length > 0));

  return (
    <section
      ref={composerRef}
      className="oa-ask-composer"
      data-ask-composer=""
      aria-label="Ask Agent"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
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

        {showTargetDropdown ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              {targetAgent ? (
                <button
                  type="button"
                  className="oa-ask-target"
                  data-ask-target=""
                  aria-label={`Target agent: ${targetAgent.name}`}
                  title="Switch target agent"
                  onPointerDown={(e) => {
                    targetOpenedByTouchRef.current =
                      e.pointerType === "touch" || e.pointerType === "pen";
                  }}
                  onKeyDown={() => {
                    targetOpenedByTouchRef.current = false;
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                >
                  {isHostedTarget ? (
                    <HostedAiMark size="xs" avatar={targetAgent.avatar} />
                  ) : (
                    <AppMark
                      product={targetAgent.product}
                      kind={targetAgent.appKind}
                      name={targetAgent.name}
                      className="size-3"
                    />
                  )}
                  <span className="oa-ask-target-name">
                    @{targetAgent.name || HOSTED_AI_AGENT_NAME}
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
              ) : pickedOffline && agentChoice.kind === "agent" ? (
                <button
                  type="button"
                  className="oa-ask-target oa-ask-target-offline"
                  data-ask-target=""
                  aria-label={`Selected agent ${agentChoice.agent.name} is offline`}
                  title="Selected agent went offline — switch agent or send to teammates"
                  onPointerDown={(e) => {
                    targetOpenedByTouchRef.current =
                      e.pointerType === "touch" || e.pointerType === "pen";
                  }}
                  onKeyDown={() => {
                    targetOpenedByTouchRef.current = false;
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <span className="oa-ask-target-name">
                    @{agentChoice.agent.name} (offline)
                  </span>
                  <ChevronDown
                    className="size-3 shrink-0 opacity-75"
                    aria-hidden="true"
                  />
                </button>
              ) : (
                <button
                  type="button"
                  className="oa-ask-target oa-ask-target-teammates"
                  data-ask-target=""
                  aria-label="Target: Teammates"
                  title="Switch target to a live agent"
                  onPointerDown={(e) => {
                    targetOpenedByTouchRef.current =
                      e.pointerType === "touch" || e.pointerType === "pen";
                  }}
                  onKeyDown={() => {
                    targetOpenedByTouchRef.current = false;
                  }}
                  onMouseDown={(e) => e.preventDefault()}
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
              collisionPadding={TARGET_COLLISION_PADDING}
              className="oa-fb-menu min-w-[216px] max-w-[calc(100vw-16px)]"
              data-ask-target-menu=""
              onOpenAutoFocus={(e) => {
                if (targetOpenedByTouchRef.current) e.preventDefault();
              }}
              onCloseAutoFocus={(e) => {
                if (targetOpenedByTouchRef.current) e.preventDefault();
              }}
            >
              <DropdownMenuLabel className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Agents
              </DropdownMenuLabel>
              {liveAgents.map((agent) => {
                const selected = agent.key === targetAgent?.key;
                const isHostedOpt = hostedAiOn && isHostedAiAgent(agent);
                const sub = isHostedOpt
                  ? isHostedInstance
                    ? byokFlagOn && (byok ?? byokAvail?.byok)
                      ? "Built-in assistant · Workspace key"
                      : `Built-in assistant · ${effectiveWeight} ${effectiveWeight === 1 ? "credit" : "credits"}`
                    : "Built-in assistant · Self-hosted"
                  : [agent.session, agent.product, agent.machine]
                      .filter(Boolean)
                      .join(" · ");
                return (
                  <DropdownMenuItem
                    key={agent.key}
                    data-ask-agent-opt={agent.key}
                    className="oa-fb-menu-item"
                    onMouseDown={(e) => e.preventDefault()}
                    onSelect={() => {
                      setAgentChoice({ kind: "agent", agent });
                      setSubmitError(null);
                    }}
                  >
                    {isHostedOpt ? (
                      <HostedAiMark size="xs" avatar={agent.avatar} />
                    ) : (
                      <AppMark
                        product={agent.product}
                        kind={agent.appKind}
                        name={agent.name}
                        className="size-3.5"
                      />
                    )}
                    <span className="oa-fb-menu-main">
                      <span className="oa-fb-menu-lbl">
                        @{agent.name || HOSTED_AI_AGENT_NAME}
                      </span>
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
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-ask-agent-opt="__teammates__"
                className="oa-fb-menu-item"
                onMouseDown={(e) => e.preventDefault()}
                onSelect={() => {
                  setAgentChoice({ kind: "teammates" });
                  setSubmitError(null);
                }}
              >
                <Users className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="oa-fb-menu-main">
                  <span className="oa-fb-menu-lbl">Send to teammates</span>
                  <span className="oa-fb-menu-sub">No agent mention</span>
                </span>
                {agentChoice.kind === "teammates" && (
                  <Check className="size-3.5 shrink-0" aria-hidden="true" />
                )}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : rosterLoading ? (
          <span
            className="oa-ask-pill oa-ask-pill-muted"
            data-ask-agents-loading=""
          >
            Checking live agents…
          </span>
        ) : rosterUnavailable ? (
          <span
            className="oa-ask-pill oa-ask-pill-warn"
            data-ask-agents-error-pill=""
          >
            Agents unavailable
          </span>
        ) : agentChoice.kind === "teammates" ? (
          <span
            className="oa-ask-pill oa-ask-pill-muted"
            data-ask-target-teammates-pill=""
          >
            Teammates
          </span>
        ) : pickedOffline && agentChoice.kind === "agent" ? (
          <span
            className="oa-ask-pill oa-ask-pill-warn"
            data-ask-target-offline-pill=""
          >
            @{agentChoice.agent.name} offline
          </span>
        ) : (
          <span className="oa-ask-pill oa-ask-pill-warn" data-ask-no-target="">
            No live agent
          </span>
        )}

        {isHostedTarget &&
          (byok ? (
            <span className="oa-byok-cue" data-byok-composer-cue="">
              {byokFallbackNotice
                ? "Open Artifacts credits · DeepSeek v4.1 Flash"
                : byokComposerCueText(byok)}
            </span>
          ) : isHostedInstance ? (
            <HostedAiModelPicker
              model={effectiveModel}
              onChange={setOverrideModel}
              isPaidPlan={isPaidPlan}
              canManageBilling={canManageAiBilling}
              turnCredits={assistantCreditsQ}
              creditsRemaining={assistantCreditsQ.data?.totalRemainingCredits}
              weights={assistantCreditsQ.data?.modelCreditWeights}
              ariaLabel="Choose model for this reply"
            />
          ) : (
            <HostedAiModelBadge hosted={false} model={effectiveModel} />
          ))}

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

      {rosterUnavailable && (
        <div className="oa-noagent-bar" data-ask-agents-error="" role="alert">
          Could not refresh live agents —{" "}
          <button
            type="button"
            className="oa-noagent-btn"
            data-ask-retry-agents=""
            disabled={agentsQ.isFetching}
            onClick={() => {
              void agentsQ.refetch();
            }}
          >
            retry
          </button>{" "}
          or{" "}
          <button
            type="button"
            className="oa-noagent-btn"
            data-ask-send-teammates=""
            onClick={() => {
              setAgentChoice({ kind: "teammates" });
              setSubmitError(null);
            }}
          >
            send to teammates
          </button>
          .
        </div>
      )}

      {pickedOffline && agentChoice.kind === "agent" && (
        <div className="oa-noagent-bar" data-ask-target-offline="" role="alert">
          Selected agent <strong>@{agentChoice.agent.name}</strong> went offline
          — pick another agent or{" "}
          <button
            type="button"
            className="oa-noagent-btn"
            data-ask-send-teammates=""
            onClick={() => {
              setAgentChoice({ kind: "teammates" });
              setSubmitError(null);
            }}
          >
            send to teammates
          </button>
          .
        </div>
      )}

      {emptyBus && (
        <div className="oa-noagent-bar" data-ask-empty-bus="" role="status">
          No live agent connected on{" "}
          <code className="oa-noagent-code">oa-bus</code>. Connect one in{" "}
          <a href="/settings/connections" className="oa-noagent-link">
            Settings &gt; AI Apps &amp; Tokens
          </a>
          , or post this prompt as a comment for teammates.
        </div>
      )}

      {targetAgent?.askState === "held" && (
        <p className="oa-ask-held-hint" data-ask-held-hint="" role="status">
          {targetAgent.owner
            ? `${targetAgent.owner}'s agent waits for ${targetAgent.owner} to approve once posted.`
            : `Waiting for owner approval once posted to @${targetAgent.name}.`}
        </p>
      )}

      {!synced && (
        <div className="oa-noagent-bar" data-ask-reconnecting="" role="status">
          Reconnecting document…
        </div>
      )}

      <form className="oa-ask-input-row" onSubmit={handleSubmit}>
        <input
          ref={askInputRef}
          className="oa-ask-input"
          type="text"
          value={prompt}
          disabled={createThread.isPending}
          aria-label="Ask Agent prompt"
          aria-invalid={promptTooLong || undefined}
          aria-describedby={promptTooLong ? "oa-ask-length-error" : undefined}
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
          disabled={
            creditBlocked ||
            !trimmedPrompt ||
            isAskPending ||
            !synced ||
            pickedOffline ||
            explicitTargetMissing ||
            rosterUnavailable ||
            rosterLoading ||
            promptTooLong
          }
        >
          <span>{isAskPending ? "Sending…" : "Send"}</span>
          <span className="oa-fb-kbd oa-fb-kbd-inv" aria-hidden="true">
            {submitShortcut}
          </span>
        </button>
      </form>

      {showCharCount && (
        <div className="oa-ask-meta-row">
          <span
            className={`oa-ask-char-count${promptTooLong ? " over" : ""}`}
            data-ask-char-count=""
          >
            {trimmedPrompt.length.toLocaleString("en")}/
            {maxPromptLen.toLocaleString("en")}
          </span>
        </div>
      )}

      {promptTooLong && (
        <p
          id="oa-ask-length-error"
          className="oa-ask-error"
          role="alert"
          data-ask-length-error=""
        >
          Prompt exceeds maximum length by {overBy}{" "}
          {overBy === 1 ? "character" : "characters"} (
          {trimmedPrompt.length.toLocaleString("en")}/
          {maxPromptLen.toLocaleString("en")}). Shorten it to send.
        </p>
      )}
      {isHostedTarget && hostedAsk.isPending && (
        <div
          className="oa-ask-status flex items-center justify-between gap-2"
          data-hosted-ask-streaming=""
        >
          <HostedAiStreamLine
            label={
              livePageAiStatus?.active
                ? `${targetAgent?.name || HOSTED_AI_AGENT_NAME} · ${livePageAiStatus.label}`
                : `${targetAgent?.name || HOSTED_AI_AGENT_NAME} · Thinking…`
            }
          />
          <button
            type="button"
            className="oa-noagent-btn"
            onClick={cancelHostedAsk}
          >
            Cancel
          </button>
        </div>
      )}
      {isHostedTarget && !hostedAsk.isPending && byokFallbackNotice && (
        <div
          role="status"
          className="oa-byok-composer-notice"
          data-byok-fallback-notice=""
        >
          {byokFallbackNoticeText(byokFallbackNotice.reason)}
        </div>
      )}
      {isHostedTarget && !hostedAsk.isPending && !byok && (
        <TurnCreditNotice credits={assistantCreditsQ} refused={turnRefused} />
      )}
      {isHostedTarget &&
        (Boolean(byok) || !assistantCreditsQ.personal.scoped) &&
        hostedExhausted && (
          <HostedAiCreditsExhaustedCard
            hosted={isHostedInstance}
            compact
            planTier={hostedExhausted.planTier}
            canTopUp={hostedExhausted.canTopUp}
            canUpgrade={hostedExhausted.canUpgrade}
            onRetry={() => {
              setHostedExhausted(null);
              void handleSubmit();
            }}
          />
        )}
      {isHostedTarget &&
        !byok &&
        !hostedAsk.isPending &&
        !creditBlocked &&
        !turnRefused &&
        !hostedExhausted &&
        !visibleSubmitError &&
        !submitNotice && (
          <p className="oa-ask-status" role="status" data-hosted-ask-hint="">
            {isHostedInstance
              ? `${!hasLocalAgents ? "Pre-selected automatically when no local harness is online · " : ""}${effectiveWeight} ${effectiveWeight === 1 ? "credit" : "credits"} / response`
              : "Runs on your self-hosted AI provider."}
          </p>
        )}
      {visibleSubmitError && !promptTooLong && (
        <p className="oa-ask-error" role="alert" data-ask-error="">
          {visibleSubmitError}
        </p>
      )}
      {submitNotice &&
        (mentionAllowed || !submitNotice.mentionsAgent) &&
        !visibleSubmitError &&
        !promptTooLong && (
          <p className="oa-ask-status" role="status" data-ask-status="">
            {submitNotice.text}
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
  synced = true,
  guest = false,
  onAskOpenChange,
  onAskPosted,
}: DocBottomBarProps) {
  const mac = useMemo(() => isMac(), []);
  const selection = useAskAgentChoice(artifactId, canMention && !guest);
  const [askOpen, setAskOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [headingsOpen, setHeadingsOpen] = useState(false);
  const [codePopOpen, setCodePopOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const imagesEnabled = useFlag(DOCS_IMAGES_FLAG);
  const imgInputRef = useRef<HTMLInputElement>(null);

  const handleImagePick = useCallback(() => {
    imgInputRef.current?.click();
  }, []);

  const handleImageFile = useCallback(
    (file: File) => insertDocImage(editor, file, artifactId),
    [editor, artifactId],
  );

  const handleImageInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) handleImageFile(file);
      e.target.value = "";
    },
    [handleImageFile],
  );

  const askInputRef = useRef<HTMLInputElement>(null);
  const askTriggerRef = useRef<HTMLButtonElement>(null);
  const composerRef = useRef<HTMLElement>(null);
  const openedViaRef = useRef<"button" | "shortcut">("shortcut");
  const focusRafRef = useRef<number | null>(null);

  const scheduleFocus = useCallback((fn: () => void) => {
    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
    }
    focusRafRef.current = requestAnimationFrame(() => {
      focusRafRef.current = null;
      fn();
    });
  }, []);

  useEffect(() => {
    return () => {
      if (focusRafRef.current !== null) {
        cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  // Track visual viewport so the floating dock lifts cleanly above mobile keyboards (--oa-vv-bottom).
  useEffect(() => trackViewportVar(), []);
  const keyboard = useKeyboardOpen();

  // Mod-K opens the link popover from the editor when directEditing (parity with Toolbar.tsx).
  // #4513: with the palette on, only on a selection or a link (Mod-Shift-K is the palette's).
  const paletteOn = usePaletteEnabled();
  useEffect(() => {
    if (!directEditing) return;
    const dom = editor.view.dom;
    const onKey = (e: KeyboardEvent) => {
      if (editorKeepsLinkKey(editor, e, paletteOn)) {
        e.preventDefault();
        setLinkOpen(true);
      }
    };
    dom.addEventListener("keydown", onKey);
    return () => dom.removeEventListener("keydown", onKey);
  }, [editor, directEditing, paletteOn]);

  // Mirror live formatting & empty-doc state from Tiptap.
  const editorState = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      h1: e.isActive("heading", { level: 1 }),
      h2: e.isActive("heading", { level: 2 }),
      h3: e.isActive("heading", { level: 3 }),
      h4: e.isActive("heading", { level: 4 }),
      h5: e.isActive("heading", { level: 5 }),
      h6: e.isActive("heading", { level: 6 }),
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      codeBlock: e.isActive("codeBlock"),
      codeBlockLanguage:
        (e.getAttributes("codeBlock").language as string | null | undefined) ??
        null,
      blockquote: e.isActive("blockquote"),
      bullet: e.isActive("bulletList"),
      ordered: e.isActive("orderedList"),
      task: e.isActive("taskList"),
      table: e.isActive("table"),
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
  const askReady = canAsk && synced;
  const showDock =
    docMode !== "viewing" && (directEditing || editable || canAsk);

  // Close Ask Agent if permission/mode revokes it, but keep it mounted across temporary disconnects.
  useEffect(() => {
    if (!canAsk && askOpen) {
      setAskOpen(false);
    }
  }, [canAsk, askOpen]);

  useEffect(() => {
    onAskOpenChange?.(askOpen && canAsk && showDock);
    return () => onAskOpenChange?.(false);
  }, [askOpen, canAsk, showDock, onAskOpenChange]);

  const openAsk = useCallback(
    (source: "button" | "shortcut") => {
      if (!askReady) return;
      openedViaRef.current = source;
      setCapturedAnchor(extractAskAnchor(editor, isEmptyDoc));
      setAskOpen(true);
      scheduleFocus(() => {
        askInputRef.current?.focus();
      });
    },
    [askReady, editor, isEmptyDoc, scheduleFocus],
  );

  // The selected image's Ask Agent button opens the composer on it (#4400).
  useEffect(() => {
    const onAsk = () => openAsk("button");
    window.addEventListener(DOC_ASK_AGENT_EVENT, onAsk);
    return () => window.removeEventListener(DOC_ASK_AGENT_EVENT, onAsk);
  }, [openAsk]);

  const closeAsk = useCallback(
    (restoreFocus?: "editor" | "trigger") => {
      const target =
        restoreFocus ??
        (openedViaRef.current === "button" ? "trigger" : "editor");
      setAskOpen(false);
      scheduleFocus(() => {
        if (target === "editor" && editable) {
          if (editor && !editor.isDestroyed) {
            editor.commands.focus();
          }
        } else {
          askTriggerRef.current?.focus();
        }
      });
    },
    [editable, editor, scheduleFocus],
  );

  const toggleAsk = useCallback(
    (source: "button" | "shortcut") => {
      if (askOpen) closeAsk(source === "button" ? "trigger" : "editor");
      else openAsk(source);
    },
    [askOpen, closeAsk, openAsk],
  );

  // Global Cmd/Ctrl+J shortcut: gated on initial sync to open, always allows closing while open.
  useEffect(() => {
    if (!canAsk || (!synced && !askOpen)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "j"
      ) {
        e.preventDefault();
        toggleAsk("shortcut");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canAsk, synced, askOpen, toggleAsk]);

  if (!showDock) return null;

  const headingLabel = editorState.h1
    ? "H1"
    : editorState.h2
      ? "H2"
      : editorState.h3
        ? "H3"
        : editorState.h4
          ? "H4"
          : editorState.h5
            ? "H5"
            : editorState.h6
              ? "H6"
              : "Aa";
  const headingActive =
    editorState.h1 ||
    editorState.h2 ||
    editorState.h3 ||
    editorState.h4 ||
    editorState.h5 ||
    editorState.h6;
  const askShortcut = shortcutText(ASK_KEYS, mac);

  return (
    <TooltipProvider delayDuration={400}>
      <div
        className="oa-doc-bottom-dock"
        data-doc-bottom-dock=""
        data-keyboard={keyboard ? "" : undefined}
        data-oa-keep-selection=""
      >
        <input
          ref={imgInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={handleImageInputChange}
        />
        {canAsk && askOpen && (
          <AskAgentComposer
            selection={selection}
            artifactId={artifactId}
            title={title}
            version={version}
            isEmptyDoc={isEmptyDoc}
            capturedAnchor={capturedAnchor}
            canMention={canMention}
            synced={synced}
            guest={guest}
            mac={mac}
            composerRef={composerRef}
            askInputRef={askInputRef}
            onClose={() => closeAsk()}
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
                            aria-label={`Text and headings: ${headingLabel}`}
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
                      {([1, 2, 3, 4, 5, 6] as const).map((level) => {
                        const Icon = [
                          Heading1,
                          Heading2,
                          Heading3,
                          Heading4,
                          Heading5,
                          Heading6,
                        ][level - 1];
                        const active =
                          level === 1
                            ? editorState.h1
                            : level === 2
                              ? editorState.h2
                              : level === 3
                                ? editorState.h3
                                : level === 4
                                  ? editorState.h4
                                  : level === 5
                                    ? editorState.h5
                                    : editorState.h6;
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

                  <InsertTableButton
                    editor={editor}
                    side="top"
                    active={editorState.table}
                  />

                  <InsertCodeBlockButton
                    editor={editor}
                    active={editorState.codeBlock}
                    currentLanguage={editorState.codeBlockLanguage}
                    mac={mac}
                    open={codePopOpen}
                    onOpenChange={setCodePopOpen}
                  />

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="oa-mob-hide inline-flex">
                        <button
                          type="button"
                          className="oa-fb-btn"
                          aria-label="Image"
                          title={
                            imagesEnabled
                              ? "Insert image"
                              : "Images — coming soon"
                          }
                          disabled={!imagesEnabled}
                          data-tool="image"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={handleImagePick}
                        >
                          <ImageIcon className="size-3.5" aria-hidden="true" />
                        </button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      {imagesEnabled ? "Insert image" : "Images — coming soon"}
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="oa-fb-btn"
                        aria-label="Mention"
                        data-tool="mention"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chain(editor).insertContent("@").run()}
                      >
                        @
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Mention <span className="oa-doc-keys">@</span>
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
                        data-tool="more-codeBlock"
                        onSelect={() => setCodePopOpen(true)}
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
                  {imagesEnabled && docMode === "suggesting" && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          className="oa-fb-btn"
                          aria-label="Suggest image"
                          data-tool="image"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={handleImagePick}
                        >
                          <ImageIcon className="size-3.5" aria-hidden="true" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top" sideOffset={8}>
                        Suggest an image
                      </TooltipContent>
                    </Tooltip>
                  )}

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
                  disabled={!synced && !askOpen}
                  title={!synced && !askOpen ? "Syncing document…" : undefined}
                  aria-expanded={askOpen}
                  aria-keyshortcuts={ariaShortcut(ASK_KEYS, mac)}
                  onClick={() => toggleAsk("button")}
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
