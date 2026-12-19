import { HOSTED_AI_AGENT_HANDLE, HOSTED_AI_AGENT_NAME } from "@oa/shared";
import {
  HOSTED_AI_MODEL_OPTIONS,
  modelWeightOf,
  useAiCredits,
} from "../api/ai";
import { useMe } from "../auth/useMe";
import { AppLink } from "../library/AppLink";
import { SettingsCard } from "../settings/ui";
import { HostedAiMark } from "./HostedAiBits";
import "./hostedAi.css";

/**
 * Settings -> Agents / Assistant configuration card ported from DoR v8 Section 3.
 * Phase 1 runs DeepSeek v4.1 Flash under @Assistant; custom handles, frontier models,
 * instructions, and outbound connectors are displayed honestly as Coming soon.
 */
export function HostedAssistantSettingsCard() {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const planTier = me?.instance.billing?.tier ?? "free";
  const isPaidPlan =
    planTier === "solo" || planTier === "team" || planTier === "business";

  const creditsQ = useAiCredits(canManageBilling);
  const creditsLeft = creditsQ.data?.totalRemainingCredits;
  const exhausted = typeof creditsLeft === "number" && creditsLeft <= 0;

  return (
    <SettingsCard id="oa-assistant-settings" title="Your built-in assistant">
      <div
        className="flex flex-wrap items-start justify-between gap-2"
        data-hosted-ai-settings=""
      >
        <p className="m-0 text-[12.5px] text-[var(--oa-text-muted)]">
          Each workspace member has their own personal assistant using their own
          permissions and Private Memory.
        </p>
        {!hosted ? (
          <span className="oa-ai-model-tag ok">Self-hosted AI active</span>
        ) : isPaidPlan ? (
          <span className="oa-ai-model-tag acc">
            Paid tier · DeepSeek active
          </span>
        ) : (
          <span className="oa-ai-model-tag">Free tier · DeepSeek default</span>
        )}
      </div>

      <div className="oa-ai-assistant-card">
        <div className="oa-ai-asst-top">
          <div className="oa-ai-asst-id">
            <HostedAiMark size="lg" presenceDot />
            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor="oa-assistant-handle"
                className="text-[12px] font-semibold text-[var(--oa-text-2)]"
              >
                Handle
              </label>
              <input
                id="oa-assistant-handle"
                className="oa-ai-asst-name-inp"
                type="text"
                readOnly
                value={HOSTED_AI_AGENT_NAME}
                aria-describedby="oa-assistant-handle-note"
              />
              <span className="oa-ai-model-tag ok">Default</span>
              <span
                id="oa-assistant-handle-note"
                className="text-[11.5px] text-[var(--oa-text-muted)]"
              >
                Custom handles coming soon
              </span>
            </div>
          </div>
          <span className="text-[12px] text-[var(--oa-text-muted)]">
            Summon with{" "}
            <b className="text-[var(--oa-text)]">{HOSTED_AI_AGENT_HANDLE}</b>
          </span>
        </div>

        {hosted && (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[12.5px] font-semibold text-[var(--oa-text)]">
                Model{" "}
                <span className="font-normal text-[var(--oa-text-muted)]">
                  · All models draw from one shared credit pool
                  {typeof creditsLeft === "number" && (
                    <>
                      {" ("}
                      <span
                        style={
                          exhausted ? { color: "var(--oa-warning)" } : undefined
                        }
                      >
                        {creditsLeft.toLocaleString("en-US")} left
                      </span>
                      {")"}
                    </>
                  )}
                </span>
              </span>
              {!isPaidPlan && canManageBilling && (
                <span className="text-[12px] text-[var(--oa-text-muted)]">
                  Upgrade to Solo, Team, or Business for higher allowances ·{" "}
                  <AppLink
                    href="/settings/plan"
                    className="text-[var(--oa-accent-fg)] hover:underline"
                  >
                    Compare plans →
                  </AppLink>
                </span>
              )}
            </div>

            <div
              className="oa-ai-model-grid"
              role="radiogroup"
              aria-label="Assistant model"
            >
              {HOSTED_AI_MODEL_OPTIONS.map((opt) => {
                const disabled = Boolean(opt.comingSoon);
                const checked = opt.key === "deepseek";
                const weight = modelWeightOf(
                  opt.key,
                  creditsQ.data?.modelCreditWeights,
                );
                return (
                  <label
                    key={opt.key}
                    className="oa-ai-model-opt"
                    data-checked={checked ? "true" : undefined}
                    data-disabled={disabled ? "true" : undefined}
                  >
                    <input
                      type="radio"
                      name="oa-assistant-model"
                      className="sr-only"
                      value={opt.key}
                      checked={checked}
                      disabled={disabled}
                      onChange={() => {}}
                    />
                    <div>
                      <b>
                        {opt.name}
                        {opt.comingSoon && (
                          <span className="ml-1.5 rounded-full bg-[var(--oa-sunken)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--oa-text-muted)]">
                            Coming soon
                          </span>
                        )}
                      </b>
                      <small>{opt.description}</small>
                    </div>
                    <span className="oa-ai-credit-pill">
                      {weight} {weight === 1 ? "credit" : "credits"} / reply
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        <div className="oa-ai-conn-strip" data-hosted-ai-connectors="">
          <div className="oa-ai-conn-head">
            <span className="text-[12.5px] font-semibold text-[var(--oa-text)]">
              Connectors
            </span>
            <span className="oa-ai-model-tag">Coming soon</span>
          </div>
          <p className="m-0 text-[12px] text-[var(--oa-text-muted)]">
            Outbound app connectors (such as issue trackers and repositories)
            will appear here soon.
          </p>
        </div>

        <div className="oa-ai-inst-field">
          <label htmlFor="oa-assistant-instructions">
            Instructions (optional)
          </label>
          <input
            id="oa-assistant-instructions"
            type="text"
            disabled
            value=""
            placeholder="Custom instructions coming soon"
          />
        </div>
      </div>
    </SettingsCard>
  );
}
