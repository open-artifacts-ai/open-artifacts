import {
  HOSTED_AI_MODEL_OPTIONS,
  modelWeightOf,
  useAiCredits,
  useAssistantPrefs,
} from "../api/ai";
import { useOAuthClients } from "../api/queries";
import { useMe } from "../auth/useMe";
import { AppLink } from "../library/AppLink";
import { SettingsCard } from "../settings/ui";
import { HostedAiMark } from "./HostedAiBits";
import "./hostedAi.css";

/**
 * Settings -> Agents / Assistant configuration card ported from DoR v8 Section 3.
 * Lets each member rename their built-in @Assistant handle, pick their preferred
 * model on paid plans, and set optional default instructions.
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

  const { prefs, setPrefs } = useAssistantPrefs(me?.user.id);
  const creditsQ = useAiCredits(canManageBilling);
  const oauthQ = useOAuthClients();
  const connectors = (oauthQ.data ?? []).map((g) => ({
    id: g.grantId,
    name: g.clientName || "Connected app",
    mode: "ask" as const,
  }));

  const toggleConnector = (id: string) => {
    const cur = prefs.enabledConnectors;
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    setPrefs({ enabledConnectors: next });
  };

  const selectedModel =
    !isPaidPlan && prefs.model !== "deepseek" ? "deepseek" : prefs.model;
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
            Paid tier · All models unlocked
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
                maxLength={24}
                value={prefs.name}
                onChange={(e) => setPrefs({ name: e.target.value })}
              />
              <span className="oa-ai-model-tag ok">Default</span>
            </div>
          </div>
          <span className="text-[12px] text-[var(--oa-text-muted)]">
            Summon with <b className="text-[var(--oa-text)]">@{prefs.name}</b>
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
              {!isPaidPlan && (
                <span className="text-[12px] text-[var(--oa-text-muted)]">
                  Upgrade to Solo, Team, or Business to switch models ·{" "}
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
                const disabled = !isPaidPlan && opt.paidOnly;
                const checked = opt.key === selectedModel;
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
                      onChange={() => {
                        if (!disabled) setPrefs({ model: opt.key });
                      }}
                    />
                    <div>
                      <b>{opt.name}</b>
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
            <AppLink href="/settings/connections">
              Manage connectors in Settings →
            </AppLink>
          </div>
          {connectors.length > 0 ? (
            <div className="oa-ai-conn-toggles">
              {connectors.map((c) => {
                const pressed = prefs.enabledConnectors.includes(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className="oa-ai-conn-chip"
                    aria-pressed={pressed}
                    onClick={() => toggleConnector(c.id)}
                  >
                    <span className="oa-ai-conn-chk" aria-hidden="true">
                      {pressed ? "✓" : ""}
                    </span>
                    <span>{c.name}</span>
                    <span className="font-[450] opacity-70">({c.mode})</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="m-0 text-[12px] text-[var(--oa-text-muted)]">
              No connectors linked yet. Connect an app in Connections to attach
              it to @{prefs.name}.
            </p>
          )}
        </div>

        <div className="oa-ai-inst-field">
          <label htmlFor="oa-assistant-instructions">
            Instructions (optional)
          </label>
          <input
            id="oa-assistant-instructions"
            type="text"
            maxLength={500}
            value={prefs.instructions}
            placeholder="e.g. Keep summaries concise and use tables for options"
            onChange={(e) => setPrefs({ instructions: e.target.value })}
          />
        </div>
      </div>
    </SettingsCard>
  );
}
