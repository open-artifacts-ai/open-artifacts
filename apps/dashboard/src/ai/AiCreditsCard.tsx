import {
  type AiCreditPackUsd,
  type AiCreditsLedgerEntry,
  type BillingTier,
  MICRO_USD_PER_AI_CREDIT,
  MICRO_USD_PER_USD,
  microUsdToCredits,
} from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import {
  formatCreditCount,
  resolveHostedAiModelName,
  useAiCredits,
  useAiCreditsAutoReload,
  useAiCreditsCheckout,
  useAiCreditsSync,
} from "../api/ai";
import { errorCopy } from "../api/errorCopy";
import { useRedirect } from "../auth/redirect";
import { useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { SettingsCard } from "../settings/ui";
import { HostedAiModelBadge } from "./HostedAiBits";
import "./hostedAi.css";

const PLAN_TILES: readonly {
  tier: BillingTier;
  name: string;
  price: string;
  allowance: string;
}[] = [
  {
    tier: "free",
    name: "Free",
    price: "$0 · Starter",
    allowance: "10 credits",
  },
  {
    tier: "solo",
    name: "Solo",
    price: "$1 / mo",
    allowance: "40 credits / mo",
  },
  {
    tier: "team",
    name: "Team",
    price: "$10 / member / mo",
    allowance: "400 credits / mo",
  },
  {
    tier: "business",
    name: "Business",
    price: "$25 / member / mo",
    allowance: "1,000 credits / mo",
  },
] as const;

const CAP_OPTIONS: readonly { microUsd: number; label: string }[] = [
  { microUsd: 20 * MICRO_USD_PER_USD, label: "4,000 credits ($20/mo)" },
  { microUsd: 50 * MICRO_USD_PER_USD, label: "10,000 credits ($50/mo)" },
  { microUsd: 100 * MICRO_USD_PER_USD, label: "20,000 credits ($100/mo)" },
] as const;

const PLAN_DISPLAY_NAME: Record<BillingTier, string> = {
  free: "Free",
  trial: "Trial",
  solo: "Solo",
  team: "Team",
  business: "Business",
};

function nextResetDateLabel(periodKey: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(periodKey);
  if (!m) return "next month";
  const year = Number(m[1]);
  const monthIdx = Number(m[2]); // 0-indexed next month directly
  const d = new Date(Date.UTC(year, monthIdx, 1));
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatLedgerKind(kind: AiCreditsLedgerEntry["kind"]): string {
  switch (kind) {
    case "turn_usage":
      return "Assistant reply";
    case "prepaid_topup":
      return "Credit pack";
    case "auto_reload":
      return "Auto-reload";
    case "allowance_grant":
      return "Monthly allowance";
    case "adjustment":
      return "Adjustment";
  }
}

function formatLedgerTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatLedgerCredits(entry: AiCreditsLedgerEntry): string {
  const mag = Math.round(
    Math.abs(entry.amountMicroUsd) / MICRO_USD_PER_AI_CREDIT,
  );
  const sign =
    entry.amountMicroUsd > 0 ? "+" : entry.amountMicroUsd < 0 ? "-" : "";
  return `${sign}${mag.toLocaleString("en-US")}`;
}

/**
 * Settings -> Plan & Billing -> AI credits card ported from DoR v8 Section 4.
 * Wired to GET /api/v1/billing/ai-credits, POST .../checkout, and PATCH .../auto-reload
 * (with optimistic auto-reload updates and clean rollback on server error).
 * Renders the calm unmetered card when self-hosted.
 */
export function AiCreditsCard() {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const redirect = useRedirect();

  const creditsQ = useAiCredits(canManageBilling);
  const checkout = useAiCreditsCheckout();
  const syncCredits = useAiCreditsSync();
  const autoReload = useAiCreditsAutoReload();
  const syncedReturnRef = useRef(false);
  const searchStr = useRouterState({
    select: (s) => s.location.searchStr ?? "",
  });

  // Sync confirmed prepaid credit grants when returning from Stripe top-up checkout.
  useEffect(() => {
    if (!canManageBilling || syncedReturnRef.current) return;
    if (typeof window === "undefined") return;
    const rawSearch = searchStr || window.location.search;
    const params = new URLSearchParams(rawSearch);
    const returnedFromTopup =
      params.get("ai_topup") === "success" ||
      params.get("ai_credits") === "success" ||
      params.get("topup") === "success";
    if (!returnedFromTopup) return;
    syncedReturnRef.current = true;
    syncCredits.mutate(undefined, {
      onSuccess: () => {
        toast({ title: "AI credits updated." });
      },
      onSettled: () => {
        params.delete("ai_topup");
        params.delete("ai_credits");
        params.delete("topup");
        const nextQs = params.toString();
        const nextUrl = `${window.location.pathname}${nextQs ? `?${nextQs}` : ""}${window.location.hash}`;
        window.history.replaceState(window.history.state, "", nextUrl);
      },
    });
  }, [canManageBilling, searchStr, syncCredits]);

  // Wait for /api/v1/me before deciding hosted vs self-hosted so hosted installs never flash Self-hosted copy.
  if (meState.status === "loading" || (meState.status === "authed" && !me)) {
    return (
      <SettingsCard id="ai-credits-card" title="AI credits">
        <div className="oa-ai-meters" aria-busy="true">
          <Skeleton className="h-[92px] rounded-lg" />
          <Skeleton className="h-[92px] rounded-lg" />
        </div>
      </SettingsCard>
    );
  }
  if (!me) return null;

  if (!hosted) {
    return (
      <SettingsCard id="ai-credits-card" title="Built-in AI (Self-hosted)">
        <div
          className="flex flex-wrap items-start justify-between gap-2"
          data-ai-credits-card="selfhosted"
        >
          <p className="m-0 text-[12.5px] text-[var(--oa-text-muted)]">
            @Assistant runs directly on your self-hosted AI provider. Open
            Artifacts does not meter or bill self-hosted usage.
          </p>
          <span className="oa-ai-model-tag ok">Self-hosted AI active</span>
        </div>
        <div className="oa-ai-topup-row">
          <div>
            <div className="text-[13px] font-semibold text-[var(--oa-text)]">
              Default model: DeepSeek v4.1 Flash 1214
            </div>
            <div className="text-[12px] text-[var(--oa-text-muted)]">
              High reasoning effort · Managed and billed directly on your own
              account
            </div>
          </div>
          <Button size="sm" variant="outline" asChild>
            <a
              href="https://open-artifacts.com/docs/self-hosting-costs/"
              target="_blank"
              rel="noopener noreferrer"
            >
              Self-hosting docs ↗
            </a>
          </Button>
        </div>
      </SettingsCard>
    );
  }

  const buyPack = (packUsd: AiCreditPackUsd) => {
    checkout.mutate(
      { packUsd },
      {
        onSuccess: ({ url }) => redirect(url),
        onError: (e) =>
          toast({
            title: errorCopy(e, "Couldn't open credit pack checkout."),
            tone: "danger",
          }),
      },
    );
  };

  const data = creditsQ.data;
  const includedPct =
    data && data.includedCredits > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (data.includedRemainingCredits / data.includedCredits) * 100,
            ),
          ),
        )
      : 0;

  const toggleAutoReload = () => {
    if (!data) return;
    const nextEnabled = !data.autoReload.enabled;
    const monthlyCapMicroUsd = Math.max(
      data.autoReload.monthlyCapMicroUsd,
      data.autoReload.packUsd * MICRO_USD_PER_USD,
    );
    autoReload.mutate(
      {
        enabled: nextEnabled,
        monthlyCapMicroUsd,
      },
      {
        onError: (e) =>
          toast({
            title: errorCopy(e, "Couldn't update auto-reload settings."),
            tone: "danger",
          }),
      },
    );
  };

  const changeMonthlyCap = (monthlyCapMicroUsd: number) => {
    if (!data) return;
    autoReload.mutate(
      {
        enabled: data.autoReload.enabled,
        monthlyCapMicroUsd,
      },
      {
        onError: (e) =>
          toast({
            title: errorCopy(e, "Couldn't update auto-reload cap."),
            tone: "danger",
          }),
      },
    );
  };

  return (
    <SettingsCard id="ai-credits-card" title="AI credits">
      <div className="grid min-w-0 gap-4" data-ai-credits-card="hosted">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="m-0 text-[12.5px] text-[var(--oa-text-muted)]">
            1 credit = 1 DeepSeek v4.1 Flash response. Frontier models use more
            credits per response. Connected local harnesses are always free.
          </p>
          <HostedAiModelBadge hosted model="deepseek" />
        </div>

        {creditsQ.isPending && (
          <div className="oa-ai-meters" aria-busy="true">
            <Skeleton className="h-[92px] rounded-lg" />
            <Skeleton className="h-[92px] rounded-lg" />
          </div>
        )}

        {creditsQ.isError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] p-3 text-[12.5px]"
          >
            <span>
              {errorCopy(creditsQ.error, "Couldn't load AI credits right now.")}
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void creditsQ.refetch()}
            >
              Retry
            </Button>
          </div>
        )}

        {data && (
          <>
            <div className="oa-ai-meters">
              <div className="oa-ai-meter-box">
                <div className="oa-ai-meter-top">
                  <span className="oa-ai-meter-lbl">
                    Monthly included ({PLAN_DISPLAY_NAME[data.planTier]})
                  </span>
                  <span
                    className={`oa-ai-meter-val${data.includedRemainingCredits === 0 ? " zero" : ""}`}
                    data-ai-credits-included=""
                  >
                    {data.includedRemainingCredits.toLocaleString("en-US")} /{" "}
                    {data.includedCredits.toLocaleString("en-US")} credits
                  </span>
                </div>
                <div className="oa-ai-bar-track">
                  <div
                    className={`oa-ai-bar-fill${data.includedRemainingCredits === 0 ? " zero" : ""}`}
                    style={{ width: `${includedPct}%` }}
                  />
                </div>
                <div className="oa-ai-meter-sub">
                  {formatCreditCount(data.includedRemainingCredits)} remaining ·
                  Resets {nextResetDateLabel(data.periodKey)}
                </div>
              </div>

              <div className="oa-ai-meter-box">
                <div className="oa-ai-meter-top">
                  <span className="oa-ai-meter-lbl">
                    Prepaid credit balance
                  </span>
                  <span
                    className={`oa-ai-meter-val${data.prepaidCredits === 0 ? " zero" : ""}`}
                    data-ai-credits-prepaid=""
                  >
                    {formatCreditCount(data.prepaidCredits)}
                  </span>
                </div>
                <div className="oa-ai-bar-track">
                  <div
                    className={`oa-ai-bar-fill${data.prepaidCredits === 0 ? " zero" : " ok"}`}
                    style={{ width: data.prepaidCredits > 0 ? "100%" : "0%" }}
                  />
                </div>
                <div className="oa-ai-meter-sub">
                  Never expires · Used automatically after monthly credits
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[12.5px] font-semibold text-[var(--oa-text)]">
                Monthly AI credits included by plan
              </div>
              <div className="oa-ai-tier-strip">
                {PLAN_TILES.map((tile) => {
                  const isCurrent =
                    tile.tier === data.planTier ||
                    (data.planTier === "trial" && tile.tier === "free");
                  return (
                    <div
                      key={tile.tier}
                      className={`oa-ai-tier-tile${isCurrent ? " cur" : ""}`}
                    >
                      <b>{tile.name}</b>
                      <span>
                        {tile.price}
                        {isCurrent ? " · Current" : ""}
                      </span>
                      <strong>{tile.allowance}</strong>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="oa-ai-topup-row">
              <div>
                <div className="text-[13px] font-semibold text-[var(--oa-text)]">
                  Prepaid AI credit packs
                </div>
                <div className="text-[12px] text-[var(--oa-text-muted)]">
                  One-time purchase · Never expire · Work across all models
                </div>
              </div>
              <div className="oa-ai-topup-btns">
                {data.packs.map((pack) => (
                  <Button
                    key={pack.packUsd}
                    variant={pack.packUsd === 5 ? "default" : "outline"}
                    disabled={checkout.isPending}
                    onClick={() => buyPack(pack.packUsd)}
                  >
                    Buy {pack.packCredits.toLocaleString("en-US")} credits ($
                    {pack.packUsd})
                  </Button>
                ))}
              </div>
            </div>

            <div className="oa-ai-autoreload-row">
              <div className="oa-ai-switch-wrap">
                <button
                  type="button"
                  className="oa-ai-switch"
                  role="switch"
                  aria-checked={data.autoReload.enabled}
                  aria-label="Enable auto-reload"
                  disabled={autoReload.isPending}
                  onClick={toggleAutoReload}
                />
                <div>
                  <div className="text-[13px] font-semibold text-[var(--oa-text)]">
                    Auto-reload{" "}
                    {data.autoReload.packUsd === 20 ? "4,000" : "1,000"} credits
                    (${data.autoReload.packUsd}) below{" "}
                    {microUsdToCredits(
                      data.autoReload.thresholdMicroUsd,
                    ).toLocaleString("en-US")}{" "}
                    credits
                  </div>
                  <div className="text-[12px] text-[var(--oa-text-muted)]">
                    {data.autoReload.enabled
                      ? `On. Automatically adds ${data.autoReload.packUsd === 20 ? "4,000" : "1,000"} credits ($${data.autoReload.packUsd}) below ${microUsdToCredits(data.autoReload.thresholdMicroUsd).toLocaleString("en-US")} credits (up to ${microUsdToCredits(data.autoReload.monthlyCapMicroUsd).toLocaleString("en-US")} credits / $${Math.round(data.autoReload.monthlyCapMicroUsd / MICRO_USD_PER_USD)}/mo).`
                      : "Off. You will see an inline prompt if credits run out."}
                  </div>
                </div>
              </div>
              <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--oa-text-2)]">
                Monthly cap
                <select
                  className="oa-ai-cap-select"
                  aria-label="Monthly auto-reload cap"
                  value={String(data.autoReload.monthlyCapMicroUsd)}
                  disabled={!data.autoReload.enabled || autoReload.isPending}
                  onChange={(e) => changeMonthlyCap(Number(e.target.value))}
                >
                  {CAP_OPTIONS.map((opt) => (
                    <option key={opt.microUsd} value={String(opt.microUsd)}>
                      {opt.label}
                    </option>
                  ))}
                  {!CAP_OPTIONS.some(
                    (o) => o.microUsd === data.autoReload.monthlyCapMicroUsd,
                  ) && (
                    <option value={String(data.autoReload.monthlyCapMicroUsd)}>
                      {microUsdToCredits(
                        data.autoReload.monthlyCapMicroUsd,
                      ).toLocaleString("en-US")}{" "}
                      credits ($
                      {Math.round(
                        data.autoReload.monthlyCapMicroUsd / MICRO_USD_PER_USD,
                      )}
                      /mo)
                    </option>
                  )}
                </select>
              </label>
            </div>

            <div>
              <div className="mb-1.5 text-[12.5px] font-semibold text-[var(--oa-text)]">
                Recent AI credit usage
              </div>
              <div className="oa-ai-usage-wrap">
                {data.recentLedger.length === 0 ? (
                  <p className="m-0 p-3 text-[12px] text-[var(--oa-text-muted)]">
                    No AI credit activity yet.
                  </p>
                ) : (
                  <table className="oa-ai-usage">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Event</th>
                        <th>Model</th>
                        <th className="num">Credits</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.recentLedger.map((entry) => (
                        <tr key={entry.id}>
                          <td>{formatLedgerTime(entry.createdAt)}</td>
                          <td>{formatLedgerKind(entry.kind)}</td>
                          <td>
                            {entry.model
                              ? resolveHostedAiModelName(entry.model)
                              : "—"}
                          </td>
                          <td className="num">{formatLedgerCredits(entry)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </SettingsCard>
  );
}
