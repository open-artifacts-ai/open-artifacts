import {
  AI_CREDIT_PACKS,
  type AiCreditPackUsd,
  type AiModelCreditFamily,
  type BillingTier,
  GRANDFATHERED_PRICING_FLAG,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { QueryClientContext } from "@tanstack/react-query";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  formatModelBadge,
  HOSTED_AI_MODEL_OPTIONS,
  modelWeightOf,
  useAiCreditsCheckout,
} from "../api/ai";
import { ApiClientError } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import type { TurnCredits } from "../api/personalCredits";
import { qk } from "../api/queries";
import { useMePassiveQuery } from "../api/useFlag";
import { useRedirect } from "../auth/redirect";
import { toast } from "../layout/toast";
import { AppLink } from "../library/AppLink";
import { money } from "../settings/pricing";
import { PersonalModelFooter } from "./TurnCreditNotice";
import "./hostedAi.css";
import "./personalPicker.css";

const PLAN_LABELS: Record<BillingTier, string> = {
  free: "Free",
  solo: "Solo",
  trial: "Team trial",
  team: "Team",
  business: "Business",
};

const PLAN_ALLOWANCE_CREDITS: Record<BillingTier, number> = {
  free: 10,
  trial: 10,
  solo: 200,
  team: 400,
  business: 1000,
};

/** Exact Open Artifacts built-in assistant mark tile from DoR v8. */
export function HostedAiMark({
  size = "md",
  presenceDot = false,
  className = "",
}: {
  size?: "xs" | "sm" | "md" | "lg" | "xl";
  presenceDot?: boolean;
  className?: string;
}) {
  const iconSize =
    size === "xs"
      ? 9
      : size === "sm"
        ? 11
        : size === "lg"
          ? 15
          : size === "xl"
            ? 16
            : 13;
  const sizeCls = size === "md" ? "" : ` oa-ai-face-${size}`;
  return (
    <span
      className={`oa-ai-face${sizeCls}${className ? ` ${className}` : ""}`}
      data-hosted-ai-mark=""
      aria-hidden="true"
    >
      <svg
        width={iconSize}
        height={iconSize}
        viewBox="0 0 32 32"
        aria-hidden="true"
      >
        <path
          fill="currentColor"
          d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
        />
        {(size === "md" || size === "lg" || size === "xl") && (
          <path
            fill="currentColor"
            opacity="0.65"
            d="M12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
          />
        )}
      </svg>
      {presenceDot && (
        <span className="oa-ai-presence-dot" aria-hidden="true" />
      )}
    </span>
  );
}

/** Product-native model attribution badge (never exposes infra vendor names). */
export function HostedAiModelBadge({
  hosted,
  model,
  tone,
}: {
  hosted: boolean;
  model?: string | null;
  tone?: "ok" | "acc" | "warn";
}) {
  return (
    <span
      className={`oa-ai-model-tag${tone ? ` ${tone}` : ""}`}
      data-hosted-ai-badge=""
    >
      <span className="min-w-0 truncate">
        {formatModelBadge(hosted, model)}
      </span>
    </span>
  );
}

/** Live streaming status line (`role="status"`) while the assistant runs. */
export function HostedAiStreamLine({
  label,
  className = "",
}: {
  label: string;
  className?: string;
}) {
  return (
    <div
      className={`oa-ai-stream-line${className ? ` ${className}` : ""}`}
      role="status"
      data-hosted-ai-stream=""
    >
      <span className="oa-ai-pulse-dot" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

/** Inline per-turn model picker (`DeepSeek v4.1 Flash ▾`) for Ask bar & Blank doc prompt. */
export function HostedAiModelPicker({
  model: _model,
  onChange,
  isPaidPlan,
  canManageBilling = false,
  creditsRemaining,
  turnCredits,
  weights,
  menuDirection = "up",
  ariaLabel = "Choose model for this reply",
}: {
  model: AiModelCreditFamily;
  onChange: (next: AiModelCreditFamily) => void;
  isPaidPlan: boolean;
  /** True only for hosted workspace owners/admins who can open Settings -> Plan & Billing. */
  canManageBilling?: boolean;
  creditsRemaining?: number | null;
  turnCredits?: TurnCredits;
  weights?: Partial<Record<AiModelCreditFamily, number>>;
  menuDirection?: "up" | "down";
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const scoped = turnCredits?.personal.scoped;
  // The prompt may be near the top of a blank page or the bottom of a
  // document. Keep the larger private menu inside the visible viewport.
  useLayoutEffect(() => {
    const menu = menuRef.current,
      trigger = wrapRef.current;
    if (!open || !scoped || !menu || !trigger) return;
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const left = Math.max(
        12,
        Math.min(rect.left, window.innerWidth - menu.offsetWidth - 12),
      );
      const above = rect.top - 18,
        below = window.innerHeight - rect.bottom - 18;
      const down =
        menuDirection === "up"
          ? above < menu.scrollHeight && below > above
          : below >= menu.scrollHeight || below > above;
      menu.style.left = `${left - rect.left}px`;
      menu.style.maxHeight = `${Math.max(0, down ? below : above)}px`;
      menu.classList.toggle("down", down);
    };
    position();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(position);
    observer?.observe(menu);
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
    };
  }, [open, scoped, menuDirection]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const effectiveKey: AiModelCreditFamily = "deepseek";
  const current =
    HOSTED_AI_MODEL_OPTIONS.find((m) => m.key === effectiveKey) ??
    HOSTED_AI_MODEL_OPTIONS[0];
  const exhausted =
    typeof creditsRemaining === "number" && creditsRemaining <= 0;

  return (
    <div ref={wrapRef} className="oa-ai-mp-wrap" data-hosted-ai-model-picker="">
      <button
        type="button"
        className="oa-ai-mp-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{current.shortName}</span>
        <span aria-hidden="true" style={{ fontSize: 9, opacity: 0.75 }}>
          ▾
        </span>
      </button>
      {open && (
        <div
          key={scoped ? "personal" : "legacy"}
          ref={menuRef}
          data-personal={scoped || undefined}
          className={`oa-ai-mp-menu${menuDirection === "down" ? " down" : ""}`}
          role="menu"
          aria-label="Select model"
        >
          {HOSTED_AI_MODEL_OPTIONS.map((opt) => {
            const disabled =
              Boolean(opt.comingSoon) || (!isPaidPlan && opt.paidOnly);
            const checked = opt.key === effectiveKey;
            const w = modelWeightOf(opt.key, weights);
            return (
              <button
                key={opt.key}
                type="button"
                className="oa-ai-mp-opt"
                role="menuitemradio"
                aria-checked={checked}
                disabled={disabled}
                onClick={() => {
                  if (disabled) return;
                  onChange(opt.key);
                  setOpen(false);
                }}
              >
                <span className="oa-ai-mp-opt-l">
                  <span className="oa-ai-mp-check" aria-hidden="true">
                    {checked ? "✓" : ""}
                  </span>
                  <span>
                    {opt.name}
                    {opt.comingSoon && (
                      <span className="ml-1.5 inline-flex whitespace-nowrap text-[10px] font-medium text-[var(--oa-text-muted)]">
                        Coming soon
                      </span>
                    )}
                  </span>
                </span>
                <span className="oa-ai-mp-cost">{w} cr</span>
              </button>
            );
          })}
          {turnCredits?.personal.scoped ? (
            <PersonalModelFooter credits={turnCredits} />
          ) : isPaidPlan ? (
            <div className="oa-ai-mp-foot">
              <span
                style={exhausted ? { color: "var(--oa-warning)" } : undefined}
              >
                {typeof creditsRemaining === "number"
                  ? `AI credits: ${creditsRemaining.toLocaleString("en-US")} left`
                  : "Shared AI credit pool"}
              </span>
              {canManageBilling ? (
                <AppLink href="/settings/plan">Billing →</AppLink>
              ) : (
                <span>Admin billing</span>
              )}
            </div>
          ) : (
            <div className="oa-ai-mp-foot">
              <span>10 starter credits</span>
              {canManageBilling ? (
                <AppLink href="/settings/plan">Upgrade →</AppLink>
              ) : (
                <span>Ask an admin</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Inline recovery card rendered on `402 hosted_ai_credits_exhausted` (hosted)
 * or provider quota/rate refusal (self-hosted).
 */
export function HostedAiCreditsExhaustedCard({
  hosted,
  compact = false,
  planTier = "solo",
  canTopUp = false,
  canUpgrade = true,
  resetLabel = "next month",
  onRetry,
}: {
  hosted: boolean;
  compact?: boolean;
  planTier?: BillingTier;
  canTopUp?: boolean;
  canUpgrade?: boolean;
  resetLabel?: string;
  onRetry?: () => void;
}) {
  const checkout = useAiCreditsCheckout();
  const redirect = useRedirect();

  // #5702: with the flag on, only the packs billing offers are sold, at its
  // price and with its quote; with none, Plan and billing is the way on. The
  // server reads the offers again after a refusal, so the next press is a fresh
  // confirmation of the price on the button.
  const client = useContext(QueryClientContext);
  const me = useMePassiveQuery().data;
  const packs: {
    packUsd: AiCreditPackUsd;
    credits: number;
    price: string;
    quote?: string;
  }[] = me?.flags[GRANDFATHERED_PRICING_FLAG]
    ? (me.instance.billing?.offers?.packs ?? []).map((o) => ({
        packUsd: o.packUsd,
        credits: o.credits,
        price: money(o),
        quote: o.quote,
      }))
    : AI_CREDIT_PACKS.map((p) => ({
        packUsd: p.packUsd,
        credits: p.packCredits,
        price: `$${p.packUsd}`,
      }));

  const buyPack = ({ packUsd, quote }: (typeof packs)[number]) => {
    checkout.mutate(
      { packUsd, ...(quote ? { quote } : {}) },
      {
        onSuccess: ({ url }) => redirect(url),
        onError: (e) => {
          if (e instanceof ApiClientError && e.code === "quote_mismatch")
            void client?.invalidateQueries({ queryKey: qk.me });
          toast({
            title: errorCopy(e, "Couldn't open credit pack checkout."),
            tone: "danger",
          });
        },
      },
    );
  };

  if (!hosted) {
    return (
      <div
        className={`oa-ai-exhausted${compact ? " compact" : ""}`}
        role="alert"
        data-hosted-ai-exhausted="selfhosted"
      >
        <div className="oa-ai-exhausted-h">
          <strong>Self-hosted AI limit reached</strong>
        </div>
        {!compact && (
          <p>
            Your self-hosted AI provider returned a rate or quota error. Check
            your provider account or connect a local harness.
          </p>
        )}
        <div className="oa-ai-exhausted-actions">
          {onRetry && (
            <Button size="sm" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          )}
          <Button size="sm" variant="ghost" asChild>
            <AppLink href="/settings/connections">
              Connect local harness →
            </AppLink>
          </Button>
        </div>
      </div>
    );
  }

  const planName = PLAN_LABELS[planTier] ?? "Solo";
  const included = PLAN_ALLOWANCE_CREDITS[planTier] ?? 200;

  return (
    <div
      className={`oa-ai-exhausted${compact ? " compact" : ""}`}
      role="alert"
      data-hosted-ai-exhausted="hosted"
    >
      <div className="oa-ai-exhausted-h">
        <strong>
          {compact ? "Out of AI credits (0 left)" : "You’re out of AI credits"}
        </strong>
        {!compact && (
          <span className="oa-ai-model-tag warn">0 credits left</span>
        )}
      </div>
      {!compact && (
        <p>
          You’ve used all {included.toLocaleString("en-US")} AI credits included
          this month on {planName} (resets {resetLabel}).{" "}
          {packs.length ? "Buy a credit pack, upgrade" : "Upgrade"} for more
          monthly credits, or connect your own local AI app for free.
        </p>
      )}
      <div className="oa-ai-exhausted-actions">
        {canTopUp ? (
          <>
            {packs.map((pack, idx) => (
              <Button
                key={pack.packUsd}
                size="sm"
                variant={idx === 0 ? "default" : "outline"}
                disabled={checkout.isPending}
                onClick={() => buyPack(pack)}
              >
                {compact
                  ? `Buy ${pack.credits.toLocaleString("en-US")} (${pack.price})`
                  : `Buy ${pack.credits.toLocaleString("en-US")} credits (${pack.price})`}
              </Button>
            ))}
            {(canUpgrade || !packs.length) && (
              <Button size="sm" variant="outline" asChild>
                <AppLink href="/settings/plan">
                  {!packs.length
                    ? "Plan and billing"
                    : compact
                      ? "Upgrade"
                      : "Upgrade plan"}
                </AppLink>
              </Button>
            )}
          </>
        ) : (
          <span className="text-[length:var(--oa-text-xs)] text-[var(--oa-text-2)]">
            Ask a workspace admin to add credits or upgrade.
          </span>
        )}
        {compact && (
          <Button size="sm" variant="ghost" asChild>
            <AppLink href="/settings/connections">
              Connect harness free →
            </AppLink>
          </Button>
        )}
      </div>
      {!compact && (
        <div className="oa-ai-exhausted-free">
          <span>Have Claude Code, Codex, or Antigravity?</span>
          <AppLink href="/settings/connections">
            Connect your own harness for free →
          </AppLink>
        </div>
      )}
    </div>
  );
}
