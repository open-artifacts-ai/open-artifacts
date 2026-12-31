import {
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
  type ByokFallbackReason,
  HOSTED_AI_AGENT_HANDLE,
  hostedAiModelIdOf,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useState } from "react";
import {
  getHostedAiModelOption,
  isCreditsExhaustedError,
  isSelfHostedAiLimitError,
  useAssistantDefaultModel,
  useHostedAiAsk,
} from "../api/ai";
import { useEffectiveAssistantIdentity } from "../api/assistantIdentity";
import { byokComposerCueText, byokFallbackNoticeText } from "../api/byok";
import { errorCopy } from "../api/errorCopy";
import { useLibraryAvailability } from "../api/libraryAssistant";
import { useTurnCredits, useTurnRefusal } from "../api/personalCredits";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import {
  HostedAiCreditsExhaustedCard,
  HostedAiMark,
  HostedAiModelBadge,
  HostedAiModelPicker,
  HostedAiStreamLine,
} from "./HostedAiBits";
import { TurnCreditNotice } from "./TurnCreditNotice";
import "./hostedAi.css";

/**
 * Auto-dismissing inline prompt rendered on newly created blank Live Docs
 * (DoR v8 Section 2 right panel). Hides immediately once the user types in title or body.
 */
export function BlankDocAssistantPrompt({
  artifactId,
  visible,
  onDraftDone,
}: {
  artifactId: string;
  /** True only while both title and body are empty. */
  visible: boolean;
  onDraftDone?: (threadId: string) => void;
}) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const planTier = me?.instance.billing?.tier ?? "free";
  const isPaidPlan =
    planTier === "solo" || planTier === "team" || planTier === "business";

  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const byokAvail = useLibraryAvailability(byokFlagOn && visible && hosted);
  const byok =
    byokFlagOn && visible && hosted ? (byokAvail?.byok ?? null) : null;
  const creditsQ = useTurnCredits(me, canManageBilling, visible && !byok);
  const defaultModel = useAssistantDefaultModel(
    visible && hosted && frontierOn && !byok,
  );
  const [overrideModel, setOverrideModel] =
    useState<AiModelCreditFamily | null>(null);
  const ask = useHostedAiAsk(artifactId);
  const identity = useEffectiveAssistantIdentity(visible);

  const [prompt, setPrompt] = useState("");
  const turnRefused = useTurnRefusal(creditsQ, ask, prompt);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState(false);
  const [byokFallbackNotice, setByokFallbackNotice] = useState<{
    reason?: ByokFallbackReason;
  } | null>(null);

  if (!visible && !ask.isPending && !exhausted) return null;

  const atHandle = identity?.displayHandle ?? HOSTED_AI_AGENT_HANDLE;
  const candidateModel =
    frontierOn && hosted && !byok
      ? (overrideModel ?? defaultModel.family)
      : "deepseek";
  const modelKey: AiModelCreditFamily =
    !frontierOn ||
    (!isPaidPlan && getHostedAiModelOption(candidateModel).paidOnly)
      ? "deepseek"
      : candidateModel;
  const creditBlocked = !byok && creditsQ.blocked;
  const knownExhausted =
    hosted &&
    !byok &&
    creditsQ.data !== undefined &&
    !creditsQ.data.unmetered &&
    creditsQ.data.totalRemainingCredits <= 0;
  const showExhausted =
    !byok && creditsQ.personal.scoped ? false : exhausted || knownExhausted;

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || creditBlocked || ask.isPending) return;
    setErrorText(null);
    setExhausted(false);
    setByokFallbackNotice(null);
    try {
      const result = await ask.mutateAsync({
        prompt: trimmed,
        anchor: { kind: "note" },
        ...(overrideModel !== null && frontierOn && hosted && !byok
          ? { model: hostedAiModelIdOf(modelKey) }
          : {}),
      });
      setPrompt("");
      setOverrideModel(null);
      if (result.payer === "oa_fallback" && hosted) {
        setByokFallbackNotice({ reason: result.fallbackReason });
      } else {
        setByokFallbackNotice(null);
      }
      onDraftDone?.(result.threadId);
    } catch (err) {
      if (
        isCreditsExhaustedError(err) ||
        (!hosted && !byok && isSelfHostedAiLimitError(err))
      ) {
        if (byok || !creditsQ.personal.scoped) setExhausted(true);
      } else {
        setErrorText(errorCopy(err, "Couldn't draft into this doc."));
      }
    }
  };

  return (
    <div data-blank-doc-ai-prompt="">
      {!showExhausted && (
        <form
          className="oa-ai-quiet-prompt"
          onSubmit={(e) => void submit(e)}
          aria-label="Draft this page with your assistant"
        >
          <HostedAiMark size="xs" avatar={identity?.avatar} />
          <input
            type="text"
            value={prompt}
            disabled={ask.isPending}
            placeholder={`Ask ${atHandle} to draft this page…`}
            aria-label="Ask assistant to draft this page"
            onChange={(e) => {
              setPrompt(e.target.value);
              setErrorText(null);
            }}
          />
          {byok ? (
            <span className="oa-byok-cue" data-byok-composer-cue="">
              {byokFallbackNotice
                ? "Open Artifacts credits · DeepSeek v4.1 Flash"
                : byokComposerCueText(byok)}
            </span>
          ) : hosted ? (
            <HostedAiModelPicker
              model={modelKey}
              onChange={setOverrideModel}
              isPaidPlan={isPaidPlan}
              canManageBilling={canManageBilling}
              turnCredits={creditsQ}
              creditsRemaining={creditsQ.data?.totalRemainingCredits}
              weights={creditsQ.data?.modelCreditWeights}
              ariaLabel="Choose model for this draft"
            />
          ) : (
            <HostedAiModelBadge hosted={false} model={modelKey} />
          )}
          <Button
            type="submit"
            size="sm"
            className="h-7 px-2.5"
            disabled={!prompt.trim() || creditBlocked || ask.isPending}
          >
            Draft
          </Button>
        </form>
      )}

      {!ask.isPending && !byok && (
        <TurnCreditNotice credits={creditsQ} refused={turnRefused} />
      )}
      {byokFallbackNotice && (
        <p
          role="status"
          data-byok-fallback-notice=""
          className="mt-1.5 mb-0 text-[length:var(--oa-text-xs)] text-[var(--oa-fg-muted)]"
        >
          {byokFallbackNoticeText(byokFallbackNotice.reason)}
        </p>
      )}
      {ask.isPending && (
        <div className="mt-2">
          <HostedAiStreamLine
            label={`${atHandle} is writing v1 directly into this doc…`}
          />
        </div>
      )}

      {errorText && (
        <p
          role="alert"
          className="mt-1.5 mb-0 text-[length:var(--oa-text-xs)] text-[var(--oa-danger)]"
        >
          {errorText}
        </p>
      )}

      {showExhausted && (
        <div className="mt-2">
          <HostedAiCreditsExhaustedCard
            hosted={hosted}
            compact
            planTier={creditsQ.data?.planTier ?? planTier}
            canTopUp={canManageBilling}
            canUpgrade={canManageBilling}
            onRetry={() => {
              setExhausted(false);
              void submit();
            }}
          />
        </div>
      )}
    </div>
  );
}
