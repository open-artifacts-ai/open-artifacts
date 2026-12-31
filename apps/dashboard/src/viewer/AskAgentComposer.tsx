import { COMMENT_BODY_MAX, HOSTED_AI_FLAG } from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { Check, ChevronDown, Users } from "lucide-react";
import { type RefObject, useMemo, useRef, useState } from "react";
import { HostedAiMark } from "../ai/HostedAiBits";
import { isHostedAiAgent } from "../api/ai";
import { useArtifactAgents, useCreateThread } from "../api/comments";
import { errorCopy } from "../api/errorCopy";
import { BUS_POLL_MS, useArtifact } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { AppMark } from "../bus/AgentApp";
import {
  type AskSelection,
  liveAgentsOf,
  resolveAskTarget,
} from "./askAgentSelection";
import { visualCollisionPadding } from "./comments/viewport";

const TARGET_COLLISION_PADDING = visualCollisionPadding(8);

import { askSubmitNotice } from "./doc/DocBottomBar";

type NewThreadAnchor = Parameters<
  ReturnType<typeof useCreateThread>["mutateAsync"]
>[0]["anchor"];

/** Shared draft and live roster. Artifact actions must never post a comment
 * or silently substitute the first live agent for the reviewed recipient. */
export function useAskAgentDraft(
  artifactId: string,
  mentionAllowed: boolean,
  initialPrompt = "",
) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const agentsQ = useArtifactAgents(artifactId, mentionAllowed, {
    livePollMs: BUS_POLL_MS,
    refetchOnMountAlways: true,
  });
  const agentsError = mentionAllowed && agentsQ.isError;
  const liveAgents = useMemo(
    () =>
      mentionAllowed && !agentsError
        ? liveAgentsOf(agentsQ.data, hostedAiOn)
        : [],
    [mentionAllowed, agentsError, agentsQ.data, hostedAiOn],
  );
  const settled = !mentionAllowed || agentsQ.isSuccess || agentsQ.isError;

  return {
    prompt,
    setPrompt,
    liveAgents,
    agentsError,
    settled,
    error,
    setError,
    notice,
    setNotice,
  };
}

/**
 * State and submit flow shared by the Slides and Design Ask Agent composers:
 * live-agent targeting, the offline-pick guard, the length cap and the thread
 * post. The caller owns the anchor, the body format and the thread anchor.
 */
export function useAskAgent({
  selection,
  artifactId,
  guest,
  canMention,
  open,
  buildBody,
  threadAnchor,
  onAskPosted,
}: {
  selection: AskSelection;
  artifactId: string;
  guest: boolean;
  canMention: boolean;
  /** Agent lookups run only while the composer is open. */
  open: boolean;
  buildBody: (opts: { prompt: string; targetName: string | null }) => string;
  threadAnchor: NewThreadAnchor;
  onAskPosted?: (threadId: string) => void;
}) {
  const mentionAllowed = canMention && !guest && open;
  const { choice, setChoice } = selection;
  const artifactQ = useArtifact(artifactId);
  const pageAgent = mentionAllowed ? (artifactQ.data?.pageAgent ?? null) : null;
  const {
    prompt,
    setPrompt,
    liveAgents,
    agentsError,
    settled,
    error,
    setError,
    notice,
    setNotice,
  } = useAskAgentDraft(artifactId, mentionAllowed);

  const { targetAgent, pickedOffline } = resolveAskTarget(
    selection,
    liveAgents,
    pageAgent?.key,
    settled,
    !mentionAllowed || agentsError,
  );
  const createThread = useCreateThread(artifactId, guest);
  const showTarget =
    mentionAllowed &&
    (Boolean(targetAgent) ||
      (pickedOffline && liveAgents.length > 0) ||
      (choice.kind === "teammates" && liveAgents.length > 0));
  const sendDisabled =
    !prompt.trim() || createThread.isPending || pickedOffline;

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || createThread.isPending || pickedOffline) return;

    const body = buildBody({
      prompt: trimmed,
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
        anchor: threadAnchor,
        body,
        ...(targetAgent
          ? { mentions: [{ key: targetAgent.key }] }
          : choice.kind === "teammates" || pageAgent
            ? { notifyPageAgent: false }
            : {}),
      });
      setPrompt("");
      setNotice(askSubmitNotice(created, targetAgent));
      if ("id" in created && created.id) {
        onAskPosted?.(created.id);
      }
    } catch (err) {
      setError(errorCopy(err, "Couldn't post comment"));
    }
  };

  return {
    prompt,
    setPrompt,
    choice,
    setChoice,
    error,
    setError,
    notice,
    setNotice,
    liveAgents,
    targetAgent,
    showTarget,
    sendDisabled,
    submit,
  };
}

/**
 * The anchored Ask Agent composer shared by Slides and Design. `hook` picks the
 * `data-<hook>-ask-*` attribute prefix; `anchorData` adds the surface's own
 * anchor attributes (for example `slide-id`) to the anchor pill.
 */
export function AskAgentComposer({
  hook,
  className,
  anchorLabel,
  anchorTitle,
  anchorData,
  ask,
  inputRef,
  inputLabel,
  placeholder,
  submitShortcut,
  showAgentDot,
  onClose,
}: {
  hook: "slides" | "design";
  className: string;
  anchorLabel: string;
  anchorTitle: string;
  anchorData: Record<string, string | undefined>;
  ask: ReturnType<typeof useAskAgent>;
  inputRef: RefObject<HTMLInputElement | null>;
  inputLabel: string;
  placeholder: string;
  submitShortcut: string;
  /** Slides shows a green "live" dot after the agent name; Design does not. */
  showAgentDot: boolean;
  onClose: () => void;
}) {
  const {
    prompt,
    setPrompt,
    choice,
    setChoice,
    error,
    setError,
    notice,
    liveAgents,
    targetAgent,
    showTarget,
    sendDisabled,
    submit,
  } = ask;
  const targetOpenedByTouchRef = useRef(false);
  const attr = (name: string) => `data-${hook}-ask-${name}`;
  const hooks = (name: string) => ({ [attr(name)]: "" });
  const anchorAttrs = Object.fromEntries(
    Object.entries(anchorData).map(([k, v]) => [attr(k), v]),
  );

  return (
    <section
      className={className}
      {...hooks("composer")}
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
          {...hooks("anchor")}
          {...anchorAttrs}
          title={anchorTitle}
        >
          {anchorLabel}
        </span>

        {showTarget ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={`oa-ask-target${targetAgent ? "" : " oa-ask-target-teammates"}`}
                {...hooks("target")}
                aria-label={
                  targetAgent
                    ? `Target agent: ${targetAgent.name}`
                    : "Target: Teammates"
                }
                onPointerDown={(e) => {
                  targetOpenedByTouchRef.current =
                    e.pointerType === "touch" || e.pointerType === "pen";
                }}
                onKeyDown={() => {
                  targetOpenedByTouchRef.current = false;
                }}
                onMouseDown={(e) => e.preventDefault()}
              >
                {targetAgent ? (
                  isHostedAiAgent(targetAgent) ? (
                    <HostedAiMark size="xs" avatar={targetAgent.avatar} />
                  ) : (
                    <AppMark
                      product={targetAgent.product}
                      kind={targetAgent.appKind}
                      name={targetAgent.name}
                      className="size-3"
                    />
                  )
                ) : (
                  <Users className="size-3 shrink-0" aria-hidden="true" />
                )}
                <span className="oa-ask-target-name">
                  {targetAgent ? `@${targetAgent.name}` : "Teammates"}
                </span>
                {targetAgent && showAgentDot && (
                  <span
                    className="oa-ask-dot oa-ask-dot-ok"
                    aria-hidden="true"
                  />
                )}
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
              collisionPadding={TARGET_COLLISION_PADDING}
              className="oa-fb-menu min-w-[216px] max-w-[calc(100vw-16px)]"
              onOpenAutoFocus={(e) => {
                if (targetOpenedByTouchRef.current) e.preventDefault();
              }}
              onCloseAutoFocus={(e) => {
                if (targetOpenedByTouchRef.current) e.preventDefault();
              }}
            >
              <DropdownMenuLabel className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Live oa-bus agents
              </DropdownMenuLabel>
              {liveAgents.map((agent) => (
                <DropdownMenuItem
                  key={agent.key}
                  className="oa-fb-menu-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onSelect={() => setChoice({ kind: "agent", agent })}
                >
                  {isHostedAiAgent(agent) ? (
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
                onMouseDown={(e) => e.preventDefault()}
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
          ref={inputRef}
          type="text"
          className="oa-ask-input"
          {...hooks("input")}
          aria-label={inputLabel}
          placeholder={placeholder}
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
          {...hooks("send")}
          disabled={sendDisabled}
        >
          <span>Send</span>
          <span className="oa-ask-kbd">{submitShortcut}</span>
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
