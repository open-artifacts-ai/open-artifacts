import { HOSTED_AI_AGENT_HANDLE } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useState } from "react";
import {
  isCreditsExhaustedError,
  isSelfHostedAiLimitError,
  modelWeightOf,
  parseCreditsExhaustedError,
  resolveHostedAiModelName,
  useHostedAiAsk,
  useHostedAiDraft,
} from "../api/ai";
import { errorCopy } from "../api/errorCopy";
import { useTurnCredits, useTurnRefusal } from "../api/personalCredits";
import { useMe } from "../auth/useMe";
import { AppLink } from "../library/AppLink";
import {
  HostedAiCreditsExhaustedCard,
  HostedAiMark,
  HostedAiModelBadge,
  HostedAiModelPicker,
  HostedAiStreamLine,
} from "./HostedAiBits";
import { TurnCreditNotice } from "./TurnCreditNotice";
import "./hostedAi.css";

const EMPTY_STARTERS = [
  {
    label: "Q1 launch plan",
    prompt: "Q1 launch plan with milestones and an Ask card (Live Doc)",
  },
  {
    label: "Weekly status brief",
    prompt: "Weekly team status brief with highlights and blockers",
  },
  {
    label: "Compare two options",
    prompt:
      "Side-by-side comparison of two vendor proposals with a decision Ask",
  },
] as const;

/**
 * Empty Library onboarding card ported faithfully from DoR v8 Section 2 (left panel).
 * Shown strictly when `agents.hosted_ai` is ON and the user's Library root is empty.
 */
export function HostedAiEmptyLibraryCard({
  spaceId,
  onDraftCreated,
}: {
  spaceId?: string;
  onDraftCreated: (artifactId: string) => void;
}) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const planTier = me?.instance.billing?.tier ?? "free";

  const creditsQ = useTurnCredits(me, canManageBilling);
  const draft = useHostedAiDraft();

  const [prompt, setPrompt] = useState("");
  const turnRefused = useTurnRefusal(creditsQ, draft, prompt);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState<{
    planTier: typeof planTier;
    canTopUp: boolean;
    canUpgrade: boolean;
  } | null>(null);

  const atHandle = HOSTED_AI_AGENT_HANDLE;
  const modelKey = "deepseek" as const;
  const weight = modelWeightOf(modelKey, creditsQ.data?.modelCreditWeights);
  const knownExhausted =
    hosted &&
    creditsQ.data !== undefined &&
    !creditsQ.data.unmetered &&
    creditsQ.data.totalRemainingCredits <= 0;

  const showExhausted =
    !creditsQ.personal.scoped && (exhausted !== null || knownExhausted);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || creditsQ.blocked || draft.isPending) return;
    setErrorText(null);
    setExhausted(null);
    try {
      const result = await draft.mutateAsync({
        prompt: trimmed,
        format: "doc",
        visibility: "private",
        ...(spaceId ? { spaceId } : {}),
      });
      onDraftCreated(result.artifact.id);
    } catch (err) {
      if (isCreditsExhaustedError(err)) {
        if (creditsQ.personal.scoped) return;
        const d = parseCreditsExhaustedError(err);
        setExhausted({
          planTier: d?.planTier ?? planTier,
          canTopUp: canManageBilling && (d?.canTopUp ?? true),
          canUpgrade: canManageBilling && (d?.canUpgrade ?? true),
        });
      } else if (!hosted && isSelfHostedAiLimitError(err)) {
        setExhausted({
          planTier,
          canTopUp: false,
          canUpgrade: false,
        });
      } else {
        setErrorText(errorCopy(err, "Couldn't draft your first page."));
      }
    }
  };

  return (
    <section
      className="oa-ai-draft-card"
      data-hosted-ai-empty-library=""
      aria-label="Start your first page with your built-in assistant"
    >
      <div className="oa-ai-draft-top">
        <HostedAiMark size="xl" />
        <div className="min-w-0 flex-1">
          <h3>Start your first page with {atHandle}</h3>
          <p>
            Your personal built-in assistant. Draft a first Live Doc right here,
            or create any blank page from <b>+ New</b>.
          </p>
        </div>
      </div>

      {!showExhausted && (
        <>
          <form className="oa-ai-draft-form" onSubmit={(e) => void submit(e)}>
            <input
              type="text"
              value={prompt}
              disabled={draft.isPending}
              placeholder="Describe a doc, plan, or brief to draft…"
              aria-label="Describe a doc, plan, or brief to draft"
              onChange={(e) => {
                setPrompt(e.target.value);
                setErrorText(null);
              }}
            />
            <Button
              type="submit"
              size="sm"
              disabled={!prompt.trim() || creditsQ.blocked || draft.isPending}
              className="h-[30px] px-3"
            >
              Ask {atHandle}
            </Button>
          </form>

          {!draft.isPending && (
            <TurnCreditNotice credits={creditsQ} refused={turnRefused} />
          )}
          <div className="oa-ai-starters">
            {EMPTY_STARTERS.map((s) => (
              <button
                key={s.label}
                type="button"
                className="oa-ai-starter-chip"
                onClick={() => {
                  setPrompt(s.prompt);
                  setErrorText(null);
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
        </>
      )}

      {draft.isPending && (
        <HostedAiStreamLine
          label={`Drafting v1 with ${atHandle} (${resolveHostedAiModelName(modelKey)})…`}
        />
      )}

      {errorText && (
        <p
          role="alert"
          className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-danger)]"
        >
          {errorText}
        </p>
      )}

      {showExhausted && (
        <HostedAiCreditsExhaustedCard
          hosted={hosted}
          planTier={exhausted?.planTier ?? creditsQ.data?.planTier ?? planTier}
          canTopUp={canManageBilling && (exhausted?.canTopUp ?? true)}
          canUpgrade={canManageBilling && (exhausted?.canUpgrade ?? true)}
          onRetry={() => {
            setExhausted(null);
            void submit();
          }}
        />
      )}

      <div className="oa-ai-draft-foot">
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>{atHandle}</span>
          <span aria-hidden="true">·</span>
          <HostedAiModelBadge hosted={hosted} model={modelKey} />
          {hosted && !turnRefused && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {planTier === "free"
                  ? "10 starter credits included"
                  : `${weight} ${weight === 1 ? "credit" : "credits"} / response`}
              </span>
            </>
          )}
        </span>
        <AppLink href="/settings/connections">
          Connect your own AI app for free →
        </AppLink>
      </div>
    </section>
  );
}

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
  const ask = useHostedAiAsk(artifactId);

  const [prompt, setPrompt] = useState("");
  const turnRefused = useTurnRefusal(creditsQ, ask, prompt);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exhausted, setExhausted] = useState(false);

  if (!visible && !ask.isPending && !exhausted) return null;

  const atHandle = HOSTED_AI_AGENT_HANDLE;
  const modelKey = "deepseek" as const;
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
          <HostedAiMark size="xs" />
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
              onChange={() => {}}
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
