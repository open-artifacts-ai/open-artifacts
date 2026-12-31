import {
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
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
import { errorCopy } from "../api/errorCopy";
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

  const creditsQ = useTurnCredits(me, canManageBilling, visible);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const defaultModel = useAssistantDefaultModel(
    visible && hosted && frontierOn,
  );
  const [overrideModel, setOverrideModel] =
    useState<AiModelCreditFamily | null>(null);
  const ask = useHostedAiAsk(artifactId);
  const identity = useEffectiveAssistantIdentity(visible);

  const [prompt, setPrompt] = useState("");
  const turnRefused = useTurnRefusal(creditsQ, ask, prompt);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState(false);

  if (!visible && !ask.isPending && !exhausted) return null;

  const atHandle = identity?.displayHandle ?? HOSTED_AI_AGENT_HANDLE;
  const candidateModel =
    frontierOn && hosted ? (overrideModel ?? defaultModel.family) : "deepseek";
  const modelKey: AiModelCreditFamily =
    !frontierOn ||
    (!isPaidPlan && getHostedAiModelOption(candidateModel).paidOnly)
      ? "deepseek"
      : candidateModel;
  const knownExhausted =
    hosted &&
    creditsQ.data !== undefined &&
    !creditsQ.data.unmetered &&
    creditsQ.data.totalRemainingCredits <= 0;
  const showExhausted =
    !creditsQ.personal.scoped && (exhausted || knownExhausted);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || creditsQ.blocked || ask.isPending) return;
    setErrorText(null);
    setExhausted(false);
    try {
      const result = await ask.mutateAsync({
        prompt: trimmed,
        anchor: { kind: "note" },
        ...(frontierOn && hosted ? { model: hostedAiModelIdOf(modelKey) } : {}),
      });
      setPrompt("");
      onDraftDone?.(result.threadId);
    } catch (err) {
      if (
        isCreditsExhaustedError(err) ||
        (!hosted && isSelfHostedAiLimitError(err))
      ) {
        if (!creditsQ.personal.scoped) setExhausted(true);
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
          {hosted ? (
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
            disabled={!prompt.trim() || creditsQ.blocked || ask.isPending}
          >
            Draft
          </Button>
        </form>
      )}

      {!ask.isPending && (
        <TurnCreditNotice credits={creditsQ} refused={turnRefused} />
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
