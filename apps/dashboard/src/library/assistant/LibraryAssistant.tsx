import {
  AI_BYOK_FLAG,
  AI_CONNECTORS_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
  type AssistantAvatar,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_ASK_PROMPT_MAX,
  hostedAiModelIdOf,
  type LibraryAudience,
  type LibraryDraftFormat,
  viewerPath,
} from "@oa/shared";
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  ChevronsUpDown,
  CircleAlert,
  CircleHelp,
  Clock,
  FileText,
  Pencil,
  Presentation,
  X,
} from "lucide-react";
import { Dialog } from "radix-ui";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  HostedAiMark,
  type HostedAiMarkSize,
  HostedAiModelBadge,
  HostedAiModelPicker,
} from "../../ai/HostedAiBits";
import { TurnCreditNotice } from "../../ai/TurnCreditNotice";
import { getHostedAiModelOption, useAssistantDefaultModel } from "../../api/ai";
import { useEffectiveAssistantIdentity } from "../../api/assistantIdentity";
import { byokComposerCueText, byokFallbackNoticeText } from "../../api/byok";
import {
  useForgetLibraryAvailability,
  useLibraryAudience,
  useLibraryAvailability,
  useRecheckLibraryAvailability,
} from "../../api/libraryAssistant";
import { useTurnCredits, useTurnRefusal } from "../../api/personalCredits";
import { useFlag } from "../../api/useFlag";
import { useMe } from "../../auth/useMe";
import { ConnectorRecovery } from "../../connectors/Thread";
import { Markdown } from "../../viewer/comments/Markdown";
import {
  onViewportResize,
  syncViewportVar,
  trackViewportVar,
  useKeyboardOpen,
} from "../../viewer/comments/viewport";
import { AppLink } from "../AppLink";
import { FORMAT_LABEL, LibraryDraftPreview } from "./LibraryDraftPreview";
import { useComposerAutoGrow } from "./useComposerAutoGrow";
import { useLibraryConversation } from "./useLibraryConversation";
import "./libraryAssistant.css";

export type LibraryDestination = {
  label: string;
  spaceId?: string;
  folderId?: string;
  /** The member can read here but can't make pages. */
  readOnly: boolean;
};

export const AUDIENCE_WORDS: Record<LibraryAudience, [string, string]> = {
  private: ["Only me", ""],
  space: ["Shared space", "space"],
  folder: ["Shared folder", "folder"],
  space_folder: ["Shared space and folder", "space and folder"],
};

export function AssistantMark({
  avatar,
  size,
  presenceDot = false,
}: {
  avatar?: AssistantAvatar | null;
  size?: HostedAiMarkSize;
  presenceDot?: boolean;
} = {}) {
  if ((avatar && avatar.kind !== "default") || presenceDot || size) {
    return (
      <HostedAiMark
        size={size ?? "md"}
        avatar={avatar}
        presenceDot={presenceDot}
      />
    );
  }
  return (
    <span className="oa-lib-face" aria-hidden="true">
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <path
          fill="currentColor"
          d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
        />
        <path
          fill="currentColor"
          opacity=".65"
          d="M12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
        />
      </svg>
    </span>
  );
}

/** The empty Library's starter: it opens the same panel as the pill. */
export function LibraryAssistantStarter({ onOpen }: { onOpen: () => void }) {
  const identity = useEffectiveAssistantIdentity();
  const label = identity?.handle ? identity.displayHandle : "Assistant";
  return (
    <div className="oa-lib-empty" data-library-assistant-starter="">
      <AssistantMark avatar={identity?.avatar} />
      <h3>Start with {label}</h3>
      <p>Ask a question or describe a page to create.</p>
      <button type="button" className="oa-lib-btn" onClick={onOpen}>
        Open {label}
      </button>
    </div>
  );
}

/**
 * The pill and panel sit over the Library column, not the window. Measure that
 * column: the sidebar beside it changes width.
 */
export function useColumn() {
  const [column, setColumn] = useState<{
    left: number;
    width: number;
    gap: number;
  } | null>(null);
  useLayoutEffect(() => {
    const shell = document.querySelector<HTMLElement>(".oa-shell");
    if (!shell) return;
    const measure = () => {
      const r = shell.getBoundingClientRect();
      setColumn({
        left: r.left,
        width: r.width,
        gap: Math.max(0, window.innerHeight - r.bottom),
      });
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(shell);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return column
    ? ({
        "--oa-lib-left": `${column.left}px`,
        "--oa-lib-width": `${column.width}px`,
        "--oa-lib-gap": `${column.gap}px`,
      } as React.CSSProperties)
    : undefined;
}

/**
 * #5709: a phone keyboard shrinks only the visual viewport. While the panel is
 * open, publish the viewer's keyboard metrics and, with the keyboard up, keep
 * the newest turn and the focused prompt in the room that is left.
 */
export function useKeyboardRoom(
  open: boolean,
  trail: React.RefObject<HTMLDivElement | null>,
  prompt: React.RefObject<HTMLTextAreaElement | null>,
) {
  const keyboard = useKeyboardOpen();
  // Layout effects: tracking must hear the focus that opens the keyboard, and
  // the scroll must read the panel after its new height applies.
  useLayoutEffect(() => (open ? trackViewportVar() : undefined), [open]);
  useLayoutEffect(() => {
    if (!open || !keyboard) return;
    const pin = () => {
      const el = trail.current;
      if (el) el.scrollTop = el.scrollHeight;
      // Too short for everything (landscape): the inner panel body scrolls.
      const field = prompt.current;
      const body = field?.closest(".oa-lib-body");
      if (body && document.activeElement === field)
        body.scrollTop = body.scrollHeight;
    };
    pin();
    // Registered after the tracker, so the new metrics are already published.
    return onViewportResize(pin);
  }, [open, keyboard, trail, prompt]);
  return open && keyboard;
}

export function LibraryAssistant({
  destination,
  docs,
  slides,
  open,
  onOpenChange,
  hidden,
  onCreated,
}: {
  destination: LibraryDestination;
  docs: boolean;
  slides: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Bulk selection owns the bottom of the Library. */
  hidden: boolean;
  /** Opens the page Create just made. */
  onCreated: (id: string) => void;
}) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const tier = me?.instance.billing?.tier ?? "free";
  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const avail = useLibraryAvailability();
  const byok = byokFlagOn ? (avail?.byok ?? null) : null;
  const identity = useEffectiveAssistantIdentity();
  const displayHandle = identity?.displayHandle ?? HOSTED_AI_AGENT_HANDLE;
  const ownerFirst = (me?.user.name ?? "").trim().split(/\s+/)[0] || "you";
  const headerSubLabel = byok
    ? byokComposerCueText(byok)
    : hosted
      ? "Built-in assistant"
      : "Self-hosted AI";
  const forget = useForgetLibraryAvailability();
  const column = useColumn();
  const recheck = useRecheckLibraryAvailability();

  // The preview id and audience the member accepted. Anything else unchecks it.
  const [agreed, setAgreed] = useState<string | null>(null);
  const audienceRetry = useRef<() => void>(() => {});
  const chat = useLibraryConversation({
    hosted,
    byok: Boolean(byok),
    onAccessGone: () => {
      onOpenChange(false);
      void forget();
    },
    onCreated: (id) => {
      onOpenChange(false);
      onCreated(id);
    },
    onAudienceChanged: () => {
      setAgreed(null);
      audienceRetry.current();
    },
    onRefused: () => void recheck(),
  });
  const { turns, lastTurnPayer, preview, q, setQ, pending, create, failure } =
    chat;

  const dest = {
    spaceId: destination.spaceId,
    folderId: destination.folderId,
  };
  const who = useLibraryAudience(
    dest,
    open && preview && !destination.readOnly ? preview.draft.id : undefined,
  );
  audienceRetry.current = who.retry;

  const credits = useTurnCredits(me, canManageBilling, open && !byok);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const isPaidPlan = tier === "solo" || tier === "team" || tier === "business";
  const defaultModel = useAssistantDefaultModel(
    open && hosted && !byok && frontierOn,
  );
  const [overrideModel, setOverrideModel] =
    useState<AiModelCreditFamily | null>(null);
  const candidateModel =
    frontierOn && hosted && !byok
      ? (overrideModel ?? defaultModel.family)
      : "deepseek";
  const selectedModelFamily: AiModelCreditFamily =
    !frontierOn ||
    (!isPaidPlan && getHostedAiModelOption(candidateModel).paidOnly)
      ? "deepseek"
      : candidateModel;
  const sendModel =
    overrideModel !== null && frontierOn && hosted && !byok
      ? hostedAiModelIdOf(selectedModelFamily)
      : undefined;
  const submitTurn = async (text: string, format?: LibraryDraftFormat) => {
    const ok = await chat.send(text, format, sendModel);
    if (ok) setOverrideModel(null);
  };
  const fallbackUsed = hosted && lastTurnPayer?.payer === "oa_fallback";
  const refused = useTurnRefusal(
    credits,
    {
      error: chat.refusal?.error,
      variables: chat.refusal ?? undefined,
      reset: chat.clearRefusal,
    },
    q,
  );

  // A format picked but not asked for yet. Only Redraft runs a turn.
  const [picked, setPicked] = useState<{
    id: string;
    format: LibraryDraftFormat;
  } | null>(null);
  const redraftTo =
    picked && picked.id === preview?.draft.id ? picked.format : null;
  const formatSelect = useRef<HTMLSelectElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const redrafting = useRef(false);
  useEffect(() => {
    if (redraftTo) keep.current?.focus({ preventScroll: true });
  }, [redraftTo]);

  const trail = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const [promptShown, setPromptShown] = useState(false);
  const setPrompt = useCallback((el: HTMLTextAreaElement | null) => {
    prompt.current = el;
    setPromptShown(!!el);
  }, []);
  const close = useRef<HTMLButtonElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const keyboard = useKeyboardRoom(open, trail, prompt);
  const composerAutoGrow = useComposerAutoGrow({
    textareaRef: prompt,
    mounted: open && promptShown,
    value: q,
    keyboard,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll to the newest part when the conversation changes
  useEffect(() => {
    const el = trail.current;
    if (el) el.scrollTop = el.scrollHeight;
    const body = el?.closest(".oa-lib-body");
    if (body && body.scrollHeight > body.clientHeight) {
      body.scrollTop = body.scrollHeight;
    }
  }, [open, turns.length, preview?.draft.id, pending, create, failure]);

  // As the design does: the prompt when it is there to type in, else Close.
  // biome-ignore lint/correctness/useExhaustiveDependencies: move focus when the panel changes state
  useEffect(() => {
    if (!open) return;
    // After a redraft, however it ended, the format picker has focus again.
    if (redrafting.current && preview && pending === null) {
      redrafting.current = false;
      formatSelect.current?.focus({ preventScroll: true });
      return;
    }
    (prompt.current ?? close.current)?.focus({ preventScroll: true });
  }, [pending, preview?.draft.id, failure, create]);

  const qRef = useRef(q);
  qRef.current = q;
  const starterDraftRef = useRef<{
    starterText: string;
    priorDraft: string;
  } | null>(null);
  const clearUnsentStarter = useCallback(() => {
    const active = starterDraftRef.current;
    if (active !== null && qRef.current === active.starterText) {
      qRef.current = active.priorDraft;
      setQ(active.priorDraft);
    }
    starterDraftRef.current = null;
  }, [setQ]);

  useEffect(() => {
    if (!open) clearUnsentStarter();
  }, [open, clearUnsentStarter]);

  const setOpen = (next: boolean) => {
    if (!next) {
      clearUnsentStarter();
      chat.dismiss();
      setAgreed(null);
      setPicked(null);
      redrafting.current = false;
    }
    onOpenChange(next);
  };

  const latest = turns.at(-1);
  const connectorsOn = useFlag(AI_CONNECTORS_FLAG);
  const libraryReturnTo =
    typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}` || "/"
      : "/";
  const started = turns.length > 0 || preview !== null || pending !== null;
  // A member with a private allowance keeps the prompt and sees their own
  // notice (#5579). Everyone else gets the plain limit state.
  // Keep !byok strictly for pre-flight OA credit gating; never hide a
  // server-returned 402 fallback exhaustion or provider error.
  const limit =
    (failure?.kind === "limit" &&
      (Boolean(byok) || !credits.personal.scoped)) ||
    (!byok &&
      !credits.personal.scoped &&
      hosted &&
      credits.data !== undefined &&
      !credits.data.unmetered &&
      credits.data.totalRemainingCredits <= 0);
  const busy = pending !== null;
  const agreeKey =
    preview && who.audience ? `${preview.draft.id}:${who.audience}` : null;
  const needsAgreement = !!who.audience && who.audience !== "private";
  const checked = agreeKey !== null && agreed === agreeKey;
  const follow = slides ? "Make slides from that" : "Make a page from that";
  const suggestSlides = slides
    ? "Create slides about recent changes"
    : "Make a page about recent changes";
  // A starter chip must not take focus from the composer: the blur would close
  // the keyboard and can move the panel out from under the tap (#5709).
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const fill = (text: string) => {
    starterDraftRef.current = null;
    qRef.current = text;
    setQ(text);
    prompt.current?.focus({ preventScroll: true });
    syncViewportVar();
  };
  const fillStarter = (text: string) => {
    const active = starterDraftRef.current;
    const priorDraft =
      active !== null && qRef.current === active.starterText
        ? active.priorDraft
        : qRef.current;
    starterDraftRef.current = { starterText: text, priorDraft };
    qRef.current = text;
    setQ(text);
    prompt.current?.focus({ preventScroll: true });
    syncViewportVar();
  };

  const viewOnly = `${
    destination.folderId
      ? "This folder"
      : destination.spaceId
        ? "This space"
        : "Your Library"
  } is view only.`;
  const footerAudience = destination.readOnly
    ? "View only"
    : who.failed
      ? `${destination.label} · Access unavailable`
      : who.audience
        ? `${destination.label} · ${AUDIENCE_WORDS[who.audience][0]}`
        : destination.label;

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      {!open && (
        <div className="oa-lib-space" style={column} data-library-assistant="">
          {!hidden && (
            <button
              ref={pill}
              type="button"
              className="oa-lib-open"
              aria-haspopup="dialog"
              aria-label={
                identity?.handle ? `Open ${displayHandle}` : "Open Assistant"
              }
              onClick={() => onOpenChange(true)}
            >
              <AssistantMark
                avatar={identity?.avatar}
                size={identity ? "22" : undefined}
              />
              {displayHandle}
              <ArrowUpRight aria-hidden="true" />
              <span className="oa-lib-rim" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className="oa-lib-veil" />
        <Dialog.Content
          className="oa-lib-panel"
          style={column}
          data-keyboard={keyboard || undefined}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (prompt.current ?? close.current)?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            pill.current?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(e) => {
            // Escape closes the model menu first.
            if (document.querySelector(".oa-lib-panel .oa-ai-mp-menu"))
              e.preventDefault();
          }}
        >
          <div className="oa-lib-body">
            <header>
              {identity ? (
                <>
                  <div className="oa-lib-header-id">
                    <AssistantMark
                      avatar={identity.avatar}
                      size="lg"
                      presenceDot
                    />
                    <div className="oa-lib-header-title">
                      <Dialog.Title asChild>
                        <h3>{displayHandle}</h3>
                      </Dialog.Title>
                      <small>
                        for {ownerFirst} · {headerSubLabel}
                      </small>
                    </div>
                  </div>
                  <div className="oa-lib-header-actions">
                    <AppLink
                      href="/settings/agents#assistant"
                      className="oa-lib-personalize-link"
                      title="Customize @handle and avatar"
                      onClick={() => onOpenChange(false)}
                    >
                      <Pencil aria-hidden="true" className="size-[11px]" />
                      <span>Personalize</span>
                    </AppLink>
                    <Dialog.Close asChild>
                      <button
                        ref={close}
                        type="button"
                        className="oa-lib-quiet"
                        aria-label="Close"
                      >
                        <X aria-hidden="true" />
                      </button>
                    </Dialog.Close>
                  </div>
                </>
              ) : (
                <>
                  <AssistantMark />
                  <Dialog.Title asChild>
                    <h3>{HOSTED_AI_AGENT_HANDLE}</h3>
                  </Dialog.Title>
                  <small>Library</small>
                  <Dialog.Close asChild>
                    <button
                      ref={close}
                      type="button"
                      className="oa-lib-quiet oa-lib-push"
                      aria-label="Close"
                    >
                      <X aria-hidden="true" />
                    </button>
                  </Dialog.Close>
                </>
              )}
            </header>
            <div className="oa-lib-trail" ref={trail} aria-live="polite">
              {turns.map((t, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: turns are only appended
                <div key={i}>
                  <div className="oa-lib-bubble">{t.request}</div>
                  {(identity || (frontierOn && hosted && !byok && t.model)) && (
                    <div className="oa-lib-asst-turn-h">
                      {identity && (
                        <>
                          <AssistantMark avatar={identity.avatar} size="sm" />
                          <b>{displayHandle}</b>
                        </>
                      )}
                      {frontierOn && hosted && !byok && t.model && (
                        <HostedAiModelBadge hosted={hosted} model={t.model} />
                      )}
                    </div>
                  )}
                  <div className="oa-lib-reply">
                    <Markdown body={t.reply} />
                    {t.sources.map((s) => (
                      <a
                        key={s.id}
                        href={viewerPath(s.id)}
                        target="_blank"
                        rel="noopener"
                      >
                        <BookOpen aria-hidden="true" />
                        <span>{s.title}</span>
                        <ArrowUpRight aria-hidden="true" />
                      </a>
                    ))}
                  </div>
                  {connectorsOn && t.connectorPrompt && (
                    <ConnectorRecovery
                      prompt={t.connectorPrompt}
                      returnTo={libraryReturnTo}
                    />
                  )}
                </div>
              ))}
              {!busy && !preview && !create && !failure && latest?.saveable && (
                <>
                  <button
                    type="button"
                    className="oa-lib-btn oa-lib-save"
                    disabled={destination.readOnly}
                    onClick={() =>
                      latest.saveable && chat.previewAnswer(latest.saveable)
                    }
                  >
                    <FileText aria-hidden="true" /> Save as page
                  </button>
                  {destination.readOnly && (
                    <div className="oa-lib-meta">{viewOnly}</div>
                  )}
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fill(follow)}
                  >
                    <Presentation aria-hidden="true" />
                    <span>{follow}</span>
                  </button>
                </>
              )}
              {!started && !failure && !limit && (
                <>
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fillStarter("What changed recently?")}
                  >
                    <CircleHelp aria-hidden="true" />
                    <span>What changed recently?</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fillStarter(suggestSlides)}
                  >
                    <Presentation aria-hidden="true" />
                    <span>{suggestSlides}</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                </>
              )}
              {busy && (
                <>
                  <div className="oa-lib-bubble">{pending}</div>
                  <div className="oa-lib-meta" role="status">
                    <i className="oa-lib-spin" /> Working on it…
                  </div>
                </>
              )}
              {preview && !create && (
                <>
                  <div className="oa-lib-bubble">{preview.request}</div>
                  <LibraryDraftPreview
                    key={preview.draft.id}
                    draft={preview.draft}
                    formats={[
                      ...(docs ? (["doc"] as const) : []),
                      "html",
                      ...(slides ? (["slides"] as const) : []),
                    ]}
                    disabled={destination.readOnly}
                    selected={redraftTo ?? preview.draft.format}
                    selectRef={formatSelect}
                    onFormat={(format) => {
                      // A different page is a new thing to agree to.
                      setAgreed(null);
                      setPicked(
                        format === preview.draft.format
                          ? null
                          : { id: preview.draft.id, format },
                      );
                    }}
                  />
                </>
              )}
              {failure?.kind === "error" && (
                <Result bad>
                  {failure.message ??
                    "Assistant couldn’t connect. Your prompt is still here."}
                </Result>
              )}
              {failure?.kind === "create" && (
                <Result bad>{failure.message}</Result>
              )}
              {limit && !busy && (!preview || failure?.kind === "limit") && (
                <Result bad>
                  {hosted
                    ? "No credits left. Check Plan & Billing."
                    : "Provider limit reached. Check the connected provider."}
                </Result>
              )}
              {create === "writing" && preview && (
                <Result>
                  Creating {FORMAT_LABEL[preview.draft.format]} in{" "}
                  {destination.label}…
                </Result>
              )}
              {create === "lost" && (
                <Result>
                  The save response was lost. Check status before trying again.
                </Result>
              )}
            </div>
            {!busy && !create && fallbackUsed && (
              <div className="oa-lib-notice">
                <div
                  role="status"
                  className="oa-byok-composer-notice"
                  data-byok-fallback-notice=""
                >
                  {byokFallbackNoticeText(lastTurnPayer?.fallbackReason)}
                </div>
              </div>
            )}
            {!busy && !create && !byok && (
              <div className="oa-lib-notice">
                <TurnCreditNotice credits={credits} refused={refused} />
              </div>
            )}
            {preview && !create && redraftTo ? (
              <div className="oa-lib-controls">
                <small className="oa-lib-cost">
                  {hosted
                    ? byok
                      ? "Redrafting sends another request to your workspace key."
                      : "Redrafting uses another Assistant turn and may spend credits."
                    : "Redrafting sends another request to your configured model."}
                </small>
                <button
                  ref={keep}
                  type="button"
                  className="oa-lib-btn"
                  onClick={() => {
                    setPicked(null);
                    formatSelect.current?.focus({ preventScroll: true });
                  }}
                >
                  Keep {FORMAT_LABEL[preview.draft.format]}
                </button>
                <button
                  type="button"
                  className="oa-lib-btn oa-lib-solid oa-lib-push"
                  disabled={!byok && credits.blocked}
                  onClick={() => {
                    redrafting.current = true;
                    setPicked(null);
                    void submitTurn(preview.request, redraftTo);
                  }}
                >
                  Redraft as {FORMAT_LABEL[redraftTo]}
                </button>
              </div>
            ) : preview && !create ? (
              <div className="oa-lib-controls">
                <small>{footerAudience}</small>
                {!destination.readOnly && who.failed && (
                  <div className="oa-lib-access" role="alert">
                    Couldn’t verify who can access this page.{" "}
                    <button
                      type="button"
                      className="oa-lib-btn"
                      onClick={who.retry}
                    >
                      Retry
                    </button>
                  </div>
                )}
                {!destination.readOnly && needsAgreement && who.audience && (
                  <label className="oa-lib-access">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setAgreed(e.target.checked ? agreeKey : null)
                      }
                    />
                    I understand all {AUDIENCE_WORDS[who.audience][1]} members
                    can access this page.
                  </label>
                )}
                <button
                  type="button"
                  className="oa-lib-btn"
                  onClick={() => {
                    setAgreed(null);
                    chat.revise();
                  }}
                >
                  Revise
                </button>
                <button
                  type="button"
                  className="oa-lib-btn oa-lib-solid oa-lib-push"
                  disabled={
                    destination.readOnly ||
                    !who.audience ||
                    (needsAgreement && !checked)
                  }
                  onClick={() =>
                    who.audience &&
                    chat.save({ ...dest, audience: who.audience })
                  }
                >
                  Create {FORMAT_LABEL[preview.draft.format]}
                </button>
              </div>
            ) : busy || create || limit ? (
              <div className="oa-lib-controls">
                <button
                  type="button"
                  className="oa-lib-btn oa-lib-push"
                  disabled={create === "writing"}
                  onClick={() => {
                    if (busy) chat.stop();
                    else if (create === "lost") chat.checkStatus();
                    else setOpen(false);
                  }}
                >
                  {busy
                    ? "Stop"
                    : create === "lost"
                      ? "Check status"
                      : create === "writing"
                        ? "Saving…"
                        : "Close"}
                </button>
              </div>
            ) : (
              <form
                className="oa-lib-compose"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (byok || !credits.blocked) {
                    starterDraftRef.current = null;
                    void submitTurn(q);
                  }
                }}
              >
                <div
                  className="oa-lib-field-wrap"
                  data-scroll-top={
                    composerAutoGrow.overflow.scrollTop ? "1" : "0"
                  }
                  data-scroll-bottom={
                    composerAutoGrow.overflow.scrollBottom ? "1" : "0"
                  }
                  data-overflowing={
                    composerAutoGrow.overflow.overflowing ? "1" : "0"
                  }
                >
                  <textarea
                    ref={setPrompt}
                    rows={1}
                    aria-label="Prompt"
                    placeholder={
                      started
                        ? "Ask a follow-up…"
                        : identity
                          ? `Ask ${displayHandle} or describe a page to create…`
                          : "Ask or create something…"
                    }
                    maxLength={HOSTED_AI_ASK_PROMPT_MAX}
                    value={q}
                    // #5658: iOS can snap a pan back with no event, after the
                    // tracker's settle window. Typing and focus re-read it.
                    onFocus={() => syncViewportVar()}
                    onScroll={composerAutoGrow.handleScroll}
                    onChange={(e) => {
                      starterDraftRef.current = null;
                      qRef.current = e.target.value;
                      setQ(e.target.value);
                      syncViewportVar();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        e.currentTarget.form?.requestSubmit();
                      }
                    }}
                  />
                </div>
                <div className="oa-lib-overflow-hint" aria-live="polite">
                  <ChevronsUpDown aria-hidden="true" />
                  <span>{composerAutoGrow.overflow.label}</span>
                </div>
                <footer>
                  {byok ? (
                    <span
                      className="oa-byok-composer-cue"
                      data-byok-composer-cue=""
                    >
                      {fallbackUsed
                        ? "Open Artifacts credits · DeepSeek v4.1 Flash"
                        : byokComposerCueText(byok)}
                    </span>
                  ) : hosted ? (
                    <HostedAiModelPicker
                      model={selectedModelFamily}
                      onChange={setOverrideModel}
                      isPaidPlan={isPaidPlan}
                      canManageBilling={canManageBilling}
                      turnCredits={credits}
                      creditsRemaining={credits.data?.totalRemainingCredits}
                      weights={credits.data?.modelCreditWeights}
                    />
                  ) : (
                    <HostedAiModelBadge hosted={false} model="deepseek" />
                  )}
                  <button
                    type="submit"
                    className="oa-lib-btn oa-lib-solid oa-lib-push"
                    disabled={!q.trim() || (!byok && credits.blocked)}
                  >
                    {failure?.kind === "error" ? (
                      "Retry"
                    ) : (
                      <>
                        Send
                        <ArrowUp aria-hidden="true" />
                      </>
                    )}
                  </button>
                </footer>
              </form>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Result({
  bad,
  children,
}: {
  bad?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="oa-lib-result" role={bad ? "alert" : "status"}>
      {bad ? <CircleAlert aria-hidden="true" /> : <Clock aria-hidden="true" />}
      <span>{children}</span>
    </div>
  );
}
