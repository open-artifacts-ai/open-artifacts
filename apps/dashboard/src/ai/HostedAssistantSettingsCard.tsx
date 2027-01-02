import {
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
  HOSTED_AI_AGENT_HANDLE,
  hostedAiModelIdOf,
  LIBRARY_THREAD_FLAG,
} from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { Info } from "lucide-react";
import { useState } from "react";
import {
  getHostedAiModelOption,
  HOSTED_AI_MODEL_OPTIONS,
  modelWeightOf,
  useAiCredits,
  useAssistantDefaultModel,
  useUpdateAssistantDefaultModel,
} from "../api/ai";
import { useAssistantPersonalizationOn } from "../api/assistantIdentity";
import { byokProviderShortLabel, useByokSettings } from "../api/byok";
import { ApiClientError } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { useLibraryAvailabilityQuery } from "../api/libraryAssistant";
import { libraryThreadCacheScope } from "../api/libraryThreadCache";
import { usePersonalCredits } from "../api/personalCredits";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { AssistantConnectors } from "../connectors/AssistantConnectors";
import { AppLink } from "../library/AppLink";
import { SettingsCard } from "../settings/ui";
import { AssistantGithubReads } from "./AssistantGithubReads";
import { AssistantPersonalizationFrame } from "./AssistantPersonalization";
import { AssistantThreadErase } from "./AssistantThreadErase";
import { ByokSettings } from "./ByokSettings";
import { HostedAiMark } from "./HostedAiBits";
import { PersonalCredits } from "./PersonalCredits";
import "./hostedAi.css";

/**
 * Settings -> Agents / Assistant configuration card ported from DoR v8 Section 3
 * and updated for universal @Assistant identity (#5584, DoR acVK87zQ5iWutpRz).
 * Phase 1 runs DeepSeek v4.1 Flash under @Assistant; frontier models and
 * instructions are displayed as Coming soon. Connectors roll out independently.
 * Self-hosted installs also display their unmetered Built-in AI info here so admins
 * can always reach it cleanly without needing a Plan & Billing tab.
 */
export function HostedAssistantSettingsCard({
  redesigned = false,
}: {
  /** #6175: Settings > My Assistant omits Workspace BYOK admin controls and duplicate connector strip. */
  redesigned?: boolean;
} = {}) {
  const connectorsOn = useFlag("ai.connectors");
  const assistantOn = useFlag("agents.hosted_ai");
  const searchOn = useFlag("ai.tool_search");
  const readsOn = useFlag("ai.workspace_reads");
  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const threadOn = useFlag(LIBRARY_THREAD_FLAG);
  const personalizationFlagOn = useAssistantPersonalizationOn();
  const [modelSaveError, setModelSaveError] = useState<string | null>(null);
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const role = me?.user.role;
  const isAdmin = role === "owner" || role === "admin";
  const isMember = role === "member";
  const canManageBilling = hosted && isAdmin;
  const planTier = me?.instance.billing?.tier ?? "free";
  const isPaidPlan =
    planTier === "solo" || planTier === "team" || planTier === "business";

  // Derive a single explicit routing state from confirmed BYOK lookup state
  // (shared React Query keys, zero extra calls). Unknown/failed reads never
  // fall through to OA DeepSeek badges, model grids, or credit queries.
  const byokSettingsQ = useByokSettings(
    byokFlagOn && hosted && isAdmin,
    me?.user.id,
  );
  const libAvail = useLibraryAvailabilityQuery(
    byokFlagOn && hosted && isMember,
  );
  const byokSettingsData =
    byokFlagOn && hosted && isAdmin ? byokSettingsQ.data : undefined;
  const adminByokActive = Boolean(
    byokSettingsData?.configured &&
      byokSettingsData.provider &&
      byokSettingsData.model &&
      byokSettingsData.eligibility.eligible,
  );
  const memberByok =
    byokFlagOn && hosted && isMember && !libAvail.query.isError
      ? (libAvail.query.data?.byok ?? null)
      : null;

  const routing: "checking" | "unavailable" | "byok" | "oa" =
    !hosted || !byokFlagOn
      ? "oa"
      : isAdmin
        ? byokSettingsQ.isPending
          ? "checking"
          : byokSettingsQ.isError || !byokSettingsQ.data
            ? "unavailable"
            : adminByokActive
              ? "byok"
              : "oa"
        : isMember && libAvail.eligible
          ? libAvail.query.isPending
            ? "checking"
            : libAvail.query.isError || !libAvail.query.data
              ? "unavailable"
              : memberByok
                ? "byok"
                : "oa"
          : "oa";

  const byokActive = routing === "byok";
  const byokFallbackOn =
    isAdmin && byokActive && byokSettingsData?.fallbackToOaCredits === true;
  const byokProviderLabel = isAdmin
    ? byokSettingsData?.provider
      ? byokProviderShortLabel(byokSettingsData.provider, byokSettingsData)
      : ""
    : memberByok
      ? byokProviderShortLabel(memberByok.provider)
      : "";

  const needCredits = routing === "oa" || byokFallbackOn;
  const personal = usePersonalCredits(me, needCredits);
  const creditsQ = useAiCredits(
    canManageBilling && !personal.scoped && needCredits,
  );
  const defaultModelQ = useAssistantDefaultModel(
    hosted && routing === "oa" && frontierOn,
  );
  const updateDefaultModel = useUpdateAssistantDefaultModel(me?.user.id, {
    onRollbackError: (err) => {
      const msg =
        err instanceof ApiClientError &&
        err.message &&
        (err.code === "plan_required" ||
          err.code === "forbidden" ||
          err.code === "bad_request")
          ? err.message
          : errorCopy(err, "Couldn't save your default model. Try again.");
      setModelSaveError(msg);
    },
  });

  // Wait for /api/v1/me before deciding hosted vs self-hosted so hosted installs never flash Self-hosted copy.
  if (meState.status === "loading" || (meState.status === "authed" && !me)) {
    return (
      <SettingsCard id="oa-assistant-settings" title="Your built-in assistant">
        <Skeleton className="h-[140px] rounded-lg" aria-busy="true" />
      </SettingsCard>
    );
  }
  if (!me) return null;

  const workspace = personal.scoped ? undefined : creditsQ.data;
  const creditsLeft = workspace?.totalRemainingCredits;
  const exhausted = typeof creditsLeft === "number" && creditsLeft <= 0;
  const fallbackWeight = modelWeightOf(
    "deepseek",
    workspace?.modelCreditWeights,
  );

  const showPersonalization =
    personalizationFlagOn && me.canConnect === true && me.user.role !== "guest";
  const activeModelFamily: AiModelCreditFamily =
    frontierOn && hosted && routing === "oa" && isPaidPlan
      ? defaultModelQ.family
      : "deepseek";
  const activeModelOption = getHostedAiModelOption(activeModelFamily);
  const handleModelChange = (nextKey: AiModelCreditFamily) => {
    if (!frontierOn || !hosted || routing !== "oa") return;
    const opt = getHostedAiModelOption(nextKey);
    if (!isPaidPlan && opt.paidOnly) return;
    if (nextKey === activeModelFamily) return;
    setModelSaveError(null);
    updateDefaultModel.mutate(hostedAiModelIdOf(nextKey));
  };
  const previewModelLabel = !hosted
    ? "Self-hosted AI"
    : byokActive
      ? `Workspace ${byokProviderLabel} key`
      : frontierOn
        ? activeModelOption.shortName
        : "Built-in assistant";

  const middleSections = (
    <>
      {redesigned ? (
        byokActive ? (
          <div className="oa-sr-notice" data-byok-readonly-notice="">
            <Info aria-hidden="true" />
            <div>
              <strong>Workspace BYOK is active.</strong> Your organization
              supplies its own {byokProviderLabel || "provider"} API key for
              supported models.
              {byokFallbackOn
                ? " Fallback routing draws from workspace credits if the provider rate limits requests."
                : ""}
              {isAdmin && (
                <>
                  {" "}
                  <AppLink
                    href="/settings/workspace-ai"
                    className="font-medium text-[var(--oa-accent-fg)] hover:underline"
                  >
                    Manage in Workspace AI →
                  </AppLink>
                </>
              )}
            </div>
          </div>
        ) : null
      ) : (
        <ByokSettings hosted={hosted} role={me.user.role} userId={me.user.id} />
      )}

      {needCredits && personal.enabled && (
        <PersonalCredits balance={personal.balance} />
      )}
      {hosted ? (
        routing === "checking" ? (
          isMember ? (
            <div className="oa-byok" data-byok-settings="loading">
              <div role="status" className="oa-byok-copy">
                Checking workspace settings…
              </div>
            </div>
          ) : null
        ) : routing === "unavailable" ? (
          isMember ? (
            <div className="oa-byok" data-byok-settings="error">
              <div role="alert" className="oa-byok-copy oa-byok-error">
                Couldn’t load workspace settings.
              </div>
              <div className="oa-byok-line">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void libAvail.query.refetch()}
                >
                  Retry
                </Button>
              </div>
            </div>
          ) : null
        ) : byokActive ? (
          byokFallbackOn ? (
            <div className="oa-ai-topup-row" data-byok-fallback-summary="">
              <div>
                <div className="text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-text)]">
                  Fallback · Open Artifacts credits
                  {!personal.scoped && typeof creditsLeft === "number" && (
                    <span className="font-normal text-[var(--oa-text-muted)]">
                      {" "}
                      (
                      <span
                        style={
                          exhausted ? { color: "var(--oa-warning)" } : undefined
                        }
                      >
                        {creditsLeft.toLocaleString("en-US")} left
                      </span>
                      )
                    </span>
                  )}
                </div>
                <div className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
                  Only used if your workspace key hits a rate limit or outage.
                  Fallback replies run on DeepSeek v4.1 Flash ({fallbackWeight}{" "}
                  {fallbackWeight === 1 ? "credit" : "credits"} / reply).
                </div>
              </div>
            </div>
          ) : null
        ) : (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-text)]">
                Model{" "}
                {!personal.scoped && (
                  <span className="font-normal text-[var(--oa-text-muted)]">
                    · All models draw from one shared credit pool
                    {typeof creditsLeft === "number" && (
                      <>
                        {" ("}
                        <span
                          style={
                            exhausted
                              ? { color: "var(--oa-warning)" }
                              : undefined
                          }
                        >
                          {creditsLeft.toLocaleString("en-US")} left
                        </span>
                        {")"}
                      </>
                    )}
                  </span>
                )}
              </span>
              {!isPaidPlan && canManageBilling && (
                <span className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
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
                const showComingSoon = !frontierOn && Boolean(opt.comingSoon);
                const disabled =
                  showComingSoon || (frontierOn && !isPaidPlan && opt.paidOnly);
                const checked = opt.key === activeModelFamily;
                const weight = modelWeightOf(
                  opt.key,
                  workspace?.modelCreditWeights,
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
                      onChange={() => handleModelChange(opt.key)}
                    />
                    <div>
                      <b>
                        {opt.name}
                        {showComingSoon && (
                          <span className="ml-1.5 inline-flex whitespace-nowrap rounded-full bg-[var(--oa-sunken)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--oa-text-muted)]">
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
            {modelSaveError && (
              <p
                role="alert"
                className="mt-2 mb-0 text-[length:var(--oa-text-xs)] text-[var(--oa-danger)]"
                data-model-save-error=""
              >
                {modelSaveError}
              </p>
            )}
          </div>
        )
      ) : (
        <div className="oa-ai-topup-row" data-selfhosted-ai-info="">
          <div>
            <div className="text-[length:var(--oa-text-sm)] font-semibold text-[var(--oa-text)]">
              Built-in AI (Self-hosted) · DeepSeek v4.1 Flash 1214
            </div>
            <div className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
              {showPersonalization ? "Your assistant" : HOSTED_AI_AGENT_HANDLE}{" "}
              runs directly on your self-hosted AI provider. Open Artifacts does
              not meter or bill self-hosted usage.
            </div>
          </div>
          <Button size="sm" variant="outline" asChild>
            <a
              href="https://docs.open-artifacts.com/technical-details/self-hosting-run-it#costs"
              target="_blank"
              rel="noopener noreferrer"
            >
              Self-hosting docs ↗
            </a>
          </Button>
        </div>
      )}

      {!hosted &&
      assistantOn &&
      searchOn &&
      readsOn &&
      me.canConnect === true &&
      me.user.role !== "guest" &&
      !me.auth?.cap ? (
        <AssistantGithubReads key={me.user.id} owner={me.user.id} />
      ) : null}

      {!redesigned &&
        (connectorsOn && me.user.role !== "guest" ? (
          <AssistantConnectors />
        ) : (
          <div className="oa-ai-conn-strip" data-hosted-ai-connectors="">
            <div className="oa-ai-conn-head">
              <span className="text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-text)]">
                Connectors
              </span>
              <span className="oa-ai-model-tag">Coming soon</span>
            </div>
            <p className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
              Outbound app connectors (such as issue trackers and repositories)
              will appear here soon.
            </p>
          </div>
        ))}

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
    </>
  );

  return (
    <SettingsCard id="oa-assistant-settings" title="Your built-in assistant">
      <div
        className="flex flex-wrap items-start justify-between gap-2"
        data-hosted-ai-settings=""
      >
        <p
          className={`m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]${
            showPersonalization ? " min-w-[240px] flex-1 max-w-[540px]" : ""
          }`}
        >
          {showPersonalization
            ? "Each workspace member has their own personal assistant using their own permissions and Private Memory. Customize its handle and avatar below."
            : "Each workspace member has their own personal assistant using their own permissions and Private Memory."}
        </p>
        {!hosted ? (
          <span className="oa-ai-model-tag ok">Self-hosted AI active</span>
        ) : routing === "checking" ? (
          <span className="oa-ai-model-tag" data-byok-routing-badge="checking">
            Checking workspace routing…
          </span>
        ) : routing === "unavailable" ? (
          <span
            className="oa-ai-model-tag warn"
            data-byok-routing-badge="unavailable"
          >
            Routing unavailable
          </span>
        ) : byokActive ? (
          <span className="oa-ai-model-tag ok" data-byok-routing-badge="">
            Workspace {byokProviderLabel} key active
          </span>
        ) : isPaidPlan ? (
          <span className="oa-ai-model-tag acc">
            Paid tier · {frontierOn ? activeModelOption.shortName : "DeepSeek"}{" "}
            active
          </span>
        ) : (
          <span className="oa-ai-model-tag">Free tier · DeepSeek default</span>
        )}
      </div>

      {showPersonalization ? (
        <AssistantPersonalizationFrame
          key={me.user.id}
          userId={me.user.id}
          ownerName={me.user.name ?? me.user.email}
          modelLabel={previewModelLabel}
        >
          {middleSections}
        </AssistantPersonalizationFrame>
      ) : (
        <div className="oa-ai-assistant-card">
          <div className="oa-ai-asst-top">
            <div className="oa-ai-asst-id">
              <HostedAiMark size="lg" presenceDot />
              <span className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
                Summon with{" "}
                <b className="font-semibold text-[var(--oa-text)]">
                  {HOSTED_AI_AGENT_HANDLE}
                </b>
              </span>
            </div>
          </div>
          {middleSections}
        </div>
      )}

      {threadOn &&
        assistantOn &&
        me.canConnect === true &&
        me.user.role !== "guest" && (
          <AssistantThreadErase
            key={libraryThreadCacheScope(me)?.key ?? me.user.id}
          />
        )}
    </SettingsCard>
  );
}
