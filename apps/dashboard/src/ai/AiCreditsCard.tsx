import {
  AI_CREDIT_PACK_USD_VALUES,
  type AiCreditPackUsd,
  type AiCreditsLedgerEntry,
  type AiPackOffer,
  type BillingTier,
  GRANDFATHERED_PRICING_FLAG,
  getAiCreditPack,
  isAiCreditPackUsd,
  MICRO_USD_PER_AI_CREDIT,
  MICRO_USD_PER_USD,
  microUsdToCredits,
} from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { AlertCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  formatCreditCount,
  resolveHostedAiModelName,
  useAiCredits,
  useAiCreditsAutoReload,
  useAiCreditsCheckout,
  useAiCreditsSync,
} from "../api/ai";
import { ApiClientError } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useRedirect } from "../auth/redirect";
import { useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { OfferReview, type Review } from "../settings/OfferReview";
import { packText, soloState } from "../settings/pricing";
import { SettingsCard } from "../settings/ui";
import { CreditAssignments } from "./CreditAssignments";
import { HostedAiModelBadge } from "./HostedAiBits";
import "./hostedAi.css";
import "../settings/plan-invites.css";

const PLAN_TILES: readonly {
  tier: BillingTier;
  name: string;
  price: string;
  allowance: string;
  includedNote?: string;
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
    price: "$5 / mo",
    allowance: "200 credits / mo",
    includedNote: "GDPR DPA · $0 overage cap",
  },
  {
    tier: "team",
    name: "Team",
    price: "$10 / creator / mo",
    allowance: "400 credits / creator / mo",
    includedNote: "GDPR DPA · $0 overage cap",
  },
  {
    tier: "business",
    name: "Business",
    price: "$25 / creator / mo",
    allowance: "1,000 credits / creator / mo",
    includedNote: "GDPR DPA · $0 overage cap",
  },
] as const;

const CAP_OPTIONS: readonly { microUsd: number; label: string }[] = [
  { microUsd: 24 * MICRO_USD_PER_USD, label: "$24/mo" },
  { microUsd: 48 * MICRO_USD_PER_USD, label: "$48/mo" },
  { microUsd: 100 * MICRO_USD_PER_USD, label: "$100/mo" },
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
export function AiCreditsCard({
  pricingUnavailable = false,
}: {
  /** #5702 / #6077: hide purchase actions while billing rate or offers are unverified. */
  pricingUnavailable?: boolean;
} = {}) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const redirect = useRedirect();

  const hostedAi = useFlag("agents.hosted_ai");
  const memberCredits = useFlag("ai.member_credits");
  // #5702: packs are sold as the offers billing sent, each with its own quote.
  const priced = useFlag(GRANDFATHERED_PRICING_FLAG);
  const [review, setReview] = useState<Review | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const creditsQ = useAiCredits(canManageBilling);
  const client = useQueryClient();
  const checkout = useAiCreditsCheckout();
  const syncCredits = useAiCreditsSync();
  const syncCreditsMutate = syncCredits.mutate;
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
    syncCreditsMutate(undefined, {
      onSuccess: () => {
        toast({ title: "AI credits updated." });
      },
      onError: (e) => {
        toast({
          title: errorCopy(e, "Couldn't refresh AI credits right now."),
          tone: "danger",
        });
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
  }, [canManageBilling, searchStr, syncCreditsMutate]);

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
  if (!me || !hosted) return null;

  const buyPack = (packUsd: AiCreditPackUsd) => {
    checkout.mutate(
      { packUsd },
      {
        onSuccess: ({ url }) => redirect(url),
        onError: (e) => {
          // The flag came on under this page: show what is on sale now (#5702).
          if (e instanceof ApiClientError && e.code === "quote_mismatch")
            void client.invalidateQueries({ queryKey: qk.me });
          toast({
            title: errorCopy(e, "Couldn't open credit pack checkout."),
            tone: "danger",
          });
        },
      },
    );
  };

  const billing = me.instance.billing;
  const paused = !!billing && soloState(billing) === "paused";
  const reviewPack = (offer: AiPackOffer, from: HTMLElement) => {
    if (!billing?.offers) return;
    opener.current = from;
    const { credits, price } = packText(offer);
    setReview({
      title: "Review credit purchase",
      lead: `${credits} · ${price}`,
      body: "One-time purchase. Your subscription stays the same.",
      expiresAt: billing.offers.expiresAt,
      buy: () =>
        checkout.mutateAsync({ packUsd: offer.packUsd, quote: offer.quote }),
    });
  };

  const data =
    canManageBilling && !creditsQ.isError ? creditsQ.data : undefined;
  // A paused or lapsed plan grants nothing, so nothing resets either (#5702).
  const noAllowance = priced && data?.includedCredits === 0;
  const tier = me.instance.billing?.tier;
  const scoped =
    hostedAi &&
    memberCredits &&
    (tier === "team" || tier === "business") &&
    tier === data?.planTier;
  const owner =
    scoped && !me.instance.billing?.readOnly && me.user.role === "owner";
  const isLegacyAutoReloadPack = data
    ? !isAiCreditPackUsd(data.autoReload.packUsd)
    : false;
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
    if (!data || !isAiCreditPackUsd(data.autoReload.packUsd)) return;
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
    if (!data || !isAiCreditPackUsd(data.autoReload.packUsd)) return;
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
    <SettingsCard
      id="ai-credits-card"
      title="AI credits"
      subtitle="Monthly allowance and optional top-up balance"
      action={
        owner ? (
          <span className="oa-assign-tag">Workspace totals</span>
        ) : undefined
      }
    >
      <div className="grid min-w-0 gap-4" data-ai-credits-card="hosted">
        {priced && pricingUnavailable ? (
          <div className="oa-plan-notice" data-tone="warning" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              Credit balance and top-up offers could not be verified right now.
              Purchase buttons are hidden until billing responds.
            </span>
          </div>
        ) : (
          <>
            {!owner && (
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
                  1 credit = 1 DeepSeek v4.1 Flash response. Frontier models use
                  more credits per response. All paid plans include a Standard
                  GDPR DPA and a default $0-overage hard spend cap. Connected
                  local harnesses are always free.
                </p>
                <HostedAiModelBadge hosted model="deepseek" />
              </div>
            )}

            {creditsQ.isPending && (
              <div className="oa-ai-meters" aria-busy="true">
                <Skeleton className="h-[92px] rounded-lg" />
                <Skeleton className="h-[92px] rounded-lg" />
              </div>
            )}

            {creditsQ.isError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] p-3 text-[length:var(--oa-text-xs)]"
              >
                <span>
                  {errorCopy(
                    creditsQ.error,
                    "Couldn't load AI credits right now.",
                  )}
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
                {owner ? (
                  <CreditAssignments
                    key={me.user.id}
                    owner={me.user.id}
                    view={data}
                    reset={nextResetDateLabel(data.periodKey)}
                  />
                ) : (
                  <div className="oa-ai-meters">
                    <div className="oa-ai-meter-box">
                      <div className="oa-ai-meter-top">
                        <span className="oa-ai-meter-lbl">
                          Monthly included ({PLAN_DISPLAY_NAME[data.planTier]})
                        </span>
                        {!noAllowance && (
                          <span
                            className={`oa-ai-meter-val${data.includedRemainingCredits === 0 ? " zero" : ""}`}
                            data-ai-credits-included=""
                          >
                            {data.includedRemainingCredits.toLocaleString(
                              "en-US",
                            )}{" "}
                            / {data.includedCredits.toLocaleString("en-US")}{" "}
                            credits
                          </span>
                        )}
                      </div>
                      {noAllowance ? (
                        <div className="oa-ai-meter-sub">
                          No monthly allowance
                        </div>
                      ) : (
                        <>
                          <div className="oa-ai-bar-track">
                            <div
                              className={`oa-ai-bar-fill${data.includedRemainingCredits === 0 ? " zero" : ""}`}
                              style={{ width: `${includedPct}%` }}
                            />
                          </div>
                          <div className="oa-ai-meter-sub">
                            {formatCreditCount(data.includedRemainingCredits)}{" "}
                            remaining · Resets{" "}
                            {nextResetDateLabel(data.periodKey)}
                          </div>
                        </>
                      )}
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
                          style={{
                            width: data.prepaidCredits > 0 ? "100%" : "0%",
                          }}
                        />
                      </div>
                      <div className="oa-ai-meter-sub">
                        {scoped
                          ? "Workspace total · Never expires"
                          : "Never expires · Used automatically after monthly credits"}
                      </div>
                    </div>
                  </div>
                )}

                {priced ? (
                  <div className="grid gap-[var(--oa-space-3)]">
                    {(tier === "solo" || paused) && (
                      <div className="flex flex-wrap items-center gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]">
                        {paused && (
                          <strong className="text-[length:var(--oa-text-lg)] font-semibold">
                            Paused
                          </strong>
                        )}
                        <span>
                          {paused
                            ? "Restart Solo to get 200 credits each month."
                            : "Solo includes 200 credits each month"}
                        </span>
                      </div>
                    )}
                    {!paused &&
                      billing?.offers &&
                      billing.offers.packs.length > 0 && (
                        <div className="oa-pack-list">
                          {billing.offers.packs.map((offer) => {
                            const { credits, price } = packText(offer);
                            return (
                              <div key={offer.packUsd} className="oa-pack-row">
                                <div>
                                  <div className="oa-pack-title">{credits}</div>
                                  <div className="oa-pack-sub">
                                    {price} · never expires
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="oa-plan-btn oa-plan-btn-sm"
                                  aria-label={`Review ${credits} ${price}`}
                                  onClick={(e) =>
                                    reviewPack(offer, e.currentTarget)
                                  }
                                >
                                  Buy pack
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                  </div>
                ) : (
                  <>
                    <div>
                      <div className="mb-1.5 text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-text)]">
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
                              {tile.includedNote && (
                                <span>{tile.includedNote}</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <div className="oa-ai-topup-row">
                      <div>
                        <div className="text-[length:var(--oa-text-sm)] font-semibold text-[var(--oa-text)]">
                          Prepaid AI credit packs
                        </div>
                        <div className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
                          One-time purchase · Never expire · Work across all
                          models
                        </div>
                      </div>
                      <div className="oa-ai-topup-btns">
                        {data.packs.map((pack) => (
                          <Button
                            key={pack.packUsd}
                            size="sm"
                            variant={
                              pack.packUsd === AI_CREDIT_PACK_USD_VALUES[0]
                                ? "default"
                                : "outline"
                            }
                            disabled={checkout.isPending}
                            onClick={() => buyPack(pack.packUsd)}
                          >
                            Buy {pack.packCredits.toLocaleString("en-US")}{" "}
                            credits ($
                            {pack.packUsd})
                          </Button>
                        ))}
                      </div>
                    </div>
                  </>
                )}

                <div className="oa-ai-autoreload-row">
                  <div className="oa-ai-switch-wrap">
                    <button
                      id="oa-ai-autoreload-switch"
                      type="button"
                      className="oa-ai-switch"
                      role="switch"
                      aria-checked={
                        isLegacyAutoReloadPack ? false : data.autoReload.enabled
                      }
                      aria-label="Enable auto-reload"
                      disabled={isLegacyAutoReloadPack || autoReload.isPending}
                      onClick={toggleAutoReload}
                    >
                      <span className="oa-ai-switch-track" aria-hidden="true" />
                    </button>
                    <div className="min-w-0">
                      <label
                        htmlFor="oa-ai-autoreload-switch"
                        className={`block text-[length:var(--oa-text-sm)] font-semibold text-[var(--oa-text)] ${isLegacyAutoReloadPack || autoReload.isPending ? "cursor-default" : "cursor-pointer"}`}
                      >
                        {isAiCreditPackUsd(data.autoReload.packUsd)
                          ? `Auto-reload ${getAiCreditPack(data.autoReload.packUsd).packCredits.toLocaleString("en-US")} credits ($${data.autoReload.packUsd}) below ${microUsdToCredits(data.autoReload.thresholdMicroUsd).toLocaleString("en-US")} credits`
                          : `Auto-reload paused (previous $${data.autoReload.packUsd} pack retired)`}
                      </label>
                      <div className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
                        {data.autoReload.enabled &&
                        isAiCreditPackUsd(data.autoReload.packUsd)
                          ? `On. Automatically adds ${getAiCreditPack(data.autoReload.packUsd).packCredits.toLocaleString("en-US")} credits ($${data.autoReload.packUsd}) below ${microUsdToCredits(data.autoReload.thresholdMicroUsd).toLocaleString("en-US")} credits (up to $${Math.round(data.autoReload.monthlyCapMicroUsd / MICRO_USD_PER_USD)}/mo purchase cap).`
                          : isLegacyAutoReloadPack
                            ? "A new pack selection is required. Auto-reload is unavailable here. One-time purchases won’t restart it."
                            : "Off ($0 overage cap by default). You will only spend included credits and purchased packs unless you turn this on."}
                      </div>
                    </div>
                  </div>
                  <label className="oa-ai-cap-label text-[length:var(--oa-text-xs)] text-[var(--oa-text-2)]">
                    <span>Monthly purchase cap</span>
                    <select
                      className="oa-ai-cap-select"
                      aria-label="Monthly auto-reload cap"
                      value={String(data.autoReload.monthlyCapMicroUsd)}
                      disabled={
                        isLegacyAutoReloadPack ||
                        !data.autoReload.enabled ||
                        autoReload.isPending
                      }
                      onChange={(e) => changeMonthlyCap(Number(e.target.value))}
                    >
                      {CAP_OPTIONS.map((opt) => (
                        <option key={opt.microUsd} value={String(opt.microUsd)}>
                          {opt.label}
                        </option>
                      ))}
                      {!CAP_OPTIONS.some(
                        (o) =>
                          o.microUsd === data.autoReload.monthlyCapMicroUsd,
                      ) && (
                        <option
                          value={String(data.autoReload.monthlyCapMicroUsd)}
                        >
                          $
                          {Math.round(
                            data.autoReload.monthlyCapMicroUsd /
                              MICRO_USD_PER_USD,
                          )}
                          /mo
                        </option>
                      )}
                    </select>
                  </label>
                </div>

                <div>
                  <div className="mb-1.5 text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-text)]">
                    Recent AI credit usage
                  </div>
                  <div className="oa-ai-usage-wrap">
                    {data.recentLedger.length === 0 ? (
                      <p className="m-0 p-3 text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]">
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
                                  : "-"}
                              </td>
                              <td className="num">
                                {formatLedgerCredits(entry)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </div>
      {review && (
        <OfferReview
          review={review}
          onClose={() => setReview(null)}
          onClosed={() => opener.current?.focus()}
        />
      )}
    </SettingsCard>
  );
}
