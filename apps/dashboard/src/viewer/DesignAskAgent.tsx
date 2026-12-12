import { type ArtifactAgent, COMMENT_BODY_MAX } from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { Check, ChevronDown, Sparkles, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useArtifactAgents, useCreateThread } from "../api/comments";
import { errorCopy } from "../api/errorCopy";
import { BUS_POLL_MS, useArtifact } from "../api/queries";
import { AppMark } from "../bus/AgentApp";
import {
  askSubmitNotice,
  liveAgentsOf,
  pickDefaultAgent,
} from "./doc/DocBottomBar";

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

type AgentChoice =
  | { kind: "default" }
  | { kind: "agent"; key: string }
  | { kind: "teammates" };

/**
 * The anchored Ask Agent composer for Design. A Design copy of the Slides
 * composer: extracting it into a shared component would touch about 400 lines
 * of Slides code, so this stays a copy until a follow-up unifies them.
 */
export function DesignAskComposer({
  artifactId,
  guest,
  canMention,
  anchor,
  onClose,
  onAskPosted,
}: {
  artifactId: string;
  guest: boolean;
  canMention: boolean;
  anchor: DesignAskAnchor;
  onClose: () => void;
  onAskPosted?: (threadId: string) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [choice, setChoice] = useState<AgentChoice>({ kind: "default" });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const mac = useMemo(() => isMac(), []);

  useEffect(() => input.current?.focus(), []);

  const mentionAllowed = canMention && !guest;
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
  const settled = !mentionAllowed || agentsQ.isSuccess || agentsQ.isError;

  const { targetAgent, pickedOffline } = useMemo(() => {
    if (!mentionAllowed || choice.kind === "teammates" || agentsError) {
      return {
        targetAgent: null as ArtifactAgent | null,
        pickedOffline: false,
      };
    }
    if (choice.kind === "agent") {
      const picked = liveAgents.find((a) => a.key === choice.key);
      return picked
        ? { targetAgent: picked, pickedOffline: false }
        : { targetAgent: null as ArtifactAgent | null, pickedOffline: settled };
    }
    return {
      targetAgent: pickDefaultAgent(liveAgents, pageAgent?.key ?? null),
      pickedOffline: false,
    };
  }, [
    mentionAllowed,
    choice,
    agentsError,
    liveAgents,
    settled,
    pageAgent?.key,
  ]);

  const createThread = useCreateThread(artifactId, guest);
  const label = anchor.elementLabel?.trim()
    ? `Element: ${anchor.elementLabel.trim()}`
    : `Artboard: ${anchor.artboardName.trim() || "Untitled"}`;
  const showTarget =
    mentionAllowed &&
    (Boolean(targetAgent) ||
      (pickedOffline && liveAgents.length > 0) ||
      (choice.kind === "teammates" && liveAgents.length > 0));

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || createThread.isPending || pickedOffline) return;
    const body = buildDesignAskBody({
      prompt: trimmed,
      anchor,
      targetName: targetAgent?.name ?? null,
    });
    if (body.length > COMMENT_BODY_MAX) {
      setError(
        `Prompt exceeds the ${COMMENT_BODY_MAX.toLocaleString("en")}-character limit.`,
      );
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const created = await createThread.mutateAsync({
        anchor: { kind: "note" },
        body,
        ...(targetAgent
          ? { mentions: [{ key: targetAgent.key }] }
          : choice.kind === "teammates" || pageAgent
            ? { notifyPageAgent: false }
            : {}),
      });
      setPrompt("");
      setNotice(askSubmitNotice(created, targetAgent));
      if ("id" in created && created.id) onAskPosted?.(created.id);
    } catch (err) {
      setError(errorCopy(err, "Couldn't post comment"));
    }
  };

  return (
    <section
      className="oa-ask-composer absolute bottom-16 left-1/2 z-30 -translate-x-1/2"
      data-design-ask-composer=""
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
          data-design-ask-anchor=""
          data-design-ask-artboard-id={anchor.artboardId}
          data-design-ask-element-id={anchor.elementId || undefined}
          title={label}
        >
          {label}
        </span>
        {showTarget ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={`oa-ask-target${targetAgent ? "" : " oa-ask-target-teammates"}`}
                data-design-ask-target=""
                aria-label={
                  targetAgent
                    ? `Target agent: ${targetAgent.name}`
                    : "Target: Teammates"
                }
              >
                {targetAgent ? (
                  <AppMark
                    product={targetAgent.product}
                    kind={targetAgent.appKind}
                    name={targetAgent.name}
                    className="size-3"
                  />
                ) : (
                  <Users className="size-3 shrink-0" aria-hidden="true" />
                )}
                <span className="oa-ask-target-name">
                  {targetAgent ? `@${targetAgent.name}` : "Teammates"}
                </span>
                <ChevronDown
                  className="size-3 shrink-0 opacity-75"
                  aria-hidden="true"
                />
              </button>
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
              {liveAgents.map((agent) => (
                <DropdownMenuItem
                  key={agent.key}
                  className="oa-fb-menu-item"
                  onSelect={() => setChoice({ kind: "agent", key: agent.key })}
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
                  {agent.key === targetAgent?.key && (
                    <Check className="size-3.5 shrink-0" aria-hidden="true" />
                  )}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="oa-fb-menu-item"
                onSelect={() => setChoice({ kind: "teammates" })}
              >
                <Users className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="oa-fb-menu-main">
                  <span className="oa-fb-menu-lbl">Send to teammates</span>
                </span>
                {choice.kind === "teammates" && (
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
      <form className="oa-ask-input-row" onSubmit={(e) => void submit(e)}>
        <input
          ref={input}
          type="text"
          className="oa-ask-input"
          data-design-ask-input=""
          aria-label={`Ask about ${label}`}
          placeholder={
            targetAgent
              ? `Ask @${targetAgent.name} to refine this artboard…`
              : "Leave a note anchored to this artboard…"
          }
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button
          type="submit"
          className="oa-ask-send"
          data-design-ask-send=""
          disabled={!prompt.trim() || createThread.isPending || pickedOffline}
        >
          <span>Send</span>
          <span className="oa-ask-kbd">{mac ? "⌘↵" : "Ctrl+↵"}</span>
        </button>
      </form>
      {error && (
        <p className="oa-ask-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="oa-ask-status" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
