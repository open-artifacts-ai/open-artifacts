import { type ArtifactAgent, COMMENT_BODY_MAX } from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { Check, ChevronDown, Users } from "lucide-react";
import { type RefObject, useMemo, useState } from "react";
import { useArtifactAgents, useCreateThread } from "../api/comments";
import { errorCopy } from "../api/errorCopy";
import { BUS_POLL_MS, useArtifact } from "../api/queries";
import { AppMark } from "../bus/AgentApp";
import {
  askSubmitNotice,
  liveAgentsOf,
  pickDefaultAgent,
} from "./doc/DocBottomBar";

export type AskAgentChoice =
  | { kind: "default" }
  | { kind: "agent"; key: string; name: string }
  | { kind: "teammates" };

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

  const agentsQ = useArtifactAgents(artifactId, mentionAllowed, {
    livePollMs: BUS_POLL_MS,
    refetchOnMountAlways: true,
  });
  const agentsError = mentionAllowed && agentsQ.isError;
  const liveAgents = useMemo(
    () => (mentionAllowed && !agentsError ? liveAgentsOf(agentsQ.data) : []),
    [mentionAllowed, agentsError, agentsQ.data],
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
  artifactId,
  guest,
  canMention,
  open,
  buildBody,
  threadAnchor,
  onAskPosted,
}: {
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
  const [choice, setChoice] = useState<AskAgentChoice>({ kind: "default" });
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

  const { targetAgent, pickedOffline } = useMemo(() => {
    if (!mentionAllowed || choice.kind === "teammates" || agentsError) {
      return {
        targetAgent: null as ArtifactAgent | null,
        pickedOffline: false,
      };
    }
    if (choice.kind === "agent") {
      const picked = liveAgents.find((a) => a.key === choice.key);
      if (picked) return { targetAgent: picked, pickedOffline: false };
      return {
        targetAgent: null as ArtifactAgent | null,
        pickedOffline: settled,
      };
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
              className="oa-fb-menu min-w-[216px]"
            >
              <DropdownMenuLabel className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Live oa-bus agents
              </DropdownMenuLabel>
              {liveAgents.map((agent) => (
                <DropdownMenuItem
                  key={agent.key}
                  className="oa-fb-menu-item"
                  onSelect={() =>
                    setChoice({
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
