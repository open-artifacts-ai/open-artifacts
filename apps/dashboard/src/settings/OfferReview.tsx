// #5702 & #6077: the verified-quote confirmation modal before any Checkout.
// Ported from Design of Record JdYjVtvwyDxKe9Ms v2: shows the from -> to
// change bar, optional inline yearly creator seat input (never a separate
// dialog), verified destination rate / billed / credits / quote status box,
// and expired-quote refresh handling so the price confirmed is always the
// price charged.
import type { BillingUrl } from "@oa/shared";
import { Dialog, DialogContent, DialogTitle } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiClientError } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { useRedirect } from "../auth/redirect";
import { refreshMePlan } from "../auth/useMe";
import { toast } from "../layout/toast";
import { money } from "./pricing";
import "./plan-invites.css";

const SEATS_MAX = 10_000;

/**
 * Single in-flight checkout guard shared across dialog mounts so closing,
 * reopening, or double-clicking Review can never issue concurrent checkout
 * POSTs or let a stale response hijack a newer review dialog.
 */
let checkoutInFlight = false;
let checkoutGeneration = 0;
const checkoutListeners = new Set<() => void>();

function setCheckoutInFlight(next: boolean) {
  checkoutInFlight = next;
  for (const fn of checkoutListeners) fn();
}

function subscribeCheckoutInFlight(cb: () => void) {
  checkoutListeners.add(cb);
  return () => {
    checkoutListeners.delete(cb);
  };
}

function getCheckoutInFlight() {
  return checkoutInFlight;
}

const parseSeats = (raw: string): number | null => {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= SEATS_MAX ? n : null;
};

export type PlanChangeDetails = {
  /** Current subscription label, e.g. "Solo (Legacy rate) · $1/month". */
  fromLabel: string;
  /** Destination label, e.g. "Team · Yearly". */
  toLabel: string;
  /** Verified destination rate line, e.g. "$8.33 per creator a month". */
  destinationRate: string;
  /** Billed amount line (computed dynamically when seatInput is present). */
  billedText: (seats?: number) => string;
  /** AI credits allowance for the destination plan. */
  creditsAllowance: string;
  /** Optional legacy/trial/restart notice. */
  noticeTone?: "info" | "warning";
  /** Monthly per-creator info note (no manual seat input). */
  monthlyCreatorNote?: string;
  /** Inline yearly seat count input (replaces the two-step SeatStep jump). */
  seatInput?: {
    initial: number;
    amountCents: number;
    currency: string;
  };
};

export type Review = {
  title:
    | "Review your plan change"
    | "Review plan change"
    | "Review credit purchase";
  /** The amount being confirmed (always shown for credit packs and test readability). */
  lead: string;
  body: string;
  /** ISO; the quote is refused after this. */
  expiresAt: string;
  /** Opens Checkout with this offer's own quote (receives validated seat count when seatInput is active). */
  buy: (seats?: number) => Promise<BillingUrl>;
  /** Rich breakdown for plan changes (DoR JdYjVtvwyDxKe9Ms v2). */
  planChange?: PlanChangeDetails;
};

/**
 * The drawn button: 13px type, and on phones 28px high with a taller hit area.
 * OUTLINE sits on the card's own surface with the card's hairline.
 */
export const TOUCH =
  "relative px-[9px] text-[length:var(--oa-text-sm)] max-[600px]:h-7 max-[600px]:after:absolute max-[600px]:after:inset-x-0 max-[600px]:after:-inset-y-2 max-[600px]:after:content-['']";
export const OUTLINE = `${TOUCH} border-[var(--oa-divider)] bg-card shadow-none dark:border-[var(--oa-divider)] dark:bg-card`;
/** The drawn dialog: 460px, 20px padding (16 on a phone), 14px rhythm. */
export const DIALOG =
  "gap-[14px] p-[var(--oa-space-5)] sm:max-w-[460px] max-[600px]:p-[var(--oa-space-4)]";
export const DIALOG_TITLE =
  "text-[length:var(--oa-text-lg)] font-semibold tracking-normal";

function quoteValidityLabel(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "Expired · refresh required";
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins <= 60) return `Verified · valid ${mins} min`;
  return "Verified";
}

export function OfferReview({
  review,
  onClose,
  onClosed,
}: {
  review: Review;
  onClose: () => void;
  /** After it closes: put focus back on the button that opened it. */
  onClosed: () => void;
}) {
  const client = useQueryClient();
  const redirect = useRedirect();
  const seatConfig = review.planChange?.seatInput;
  const [rawSeats, setRawSeats] = useState(() =>
    String(Math.max(1, seatConfig?.initial ?? 1)),
  );
  const [seatInvalid, setSeatInvalid] = useState(false);
  const seatInputRef = useRef<HTMLInputElement>(null);
  const [expired, setExpired] = useState(
    () => Date.parse(review.expiresAt) <= Date.now(),
  );
  const mountedRef = useRef(true);
  const activeAttemptRef = useRef<number | null>(null);
  const globalBusy = useSyncExternalStore(
    subscribeCheckoutInFlight,
    getCheckoutInFlight,
    getCheckoutInFlight,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeAttemptRef.current = null;
    };
  }, []);

  const parsedSeats = seatConfig ? parseSeats(rawSeats) : undefined;
  const effectiveSeats = seatConfig ? (parsedSeats ?? 1) : undefined;
  const showSeatError = Boolean(
    seatConfig && seatInvalid && parsedSeats === null,
  );

  const buy = useMutation({
    mutationFn: async (vars: { seats?: number; attempt: number }) => {
      try {
        return await review.buy(vars.seats);
      } finally {
        if (checkoutGeneration === vars.attempt) setCheckoutInFlight(false);
      }
    },
    onSuccess: ({ url }, vars) => {
      if (!mountedRef.current || activeAttemptRef.current !== vars.attempt)
        return;
      onClose();
      redirect(url);
    },
    onError: (e: unknown, vars) => {
      if (!mountedRef.current || activeAttemptRef.current !== vars.attempt)
        return;
      if (e instanceof ApiClientError && e.code === "quote_mismatch") {
        setExpired(true);
        void client.invalidateQueries({ queryKey: qk.me });
        return;
      }
      if (e instanceof ApiClientError && e.code === "subscription_exists") {
        void client.invalidateQueries({ queryKey: qk.me });
        onClose();
      }
      toast({
        title: errorCopy(e, "Billing isn't reachable right now."),
        tone: "danger",
      });
    },
  });
  const submitting = buy.isPending || globalBusy;

  const refresh = useMutation({
    mutationFn: () => refreshMePlan(client),
    onSuccess: onClose,
    onError: (e: unknown) =>
      toast({
        title: errorCopy(e, "Billing isn't reachable right now."),
        tone: "danger",
      }),
  });
  const confirm = () => {
    if (submitting || checkoutInFlight) return;
    if (Date.parse(review.expiresAt) <= Date.now()) {
      setExpired(true);
      return;
    }
    if (seatConfig) {
      if (parsedSeats === null || parsedSeats === undefined) {
        setSeatInvalid(true);
        seatInputRef.current?.focus();
        return;
      }
      const attempt = ++checkoutGeneration;
      activeAttemptRef.current = attempt;
      setCheckoutInFlight(true);
      buy.mutate({ seats: parsedSeats, attempt });
      return;
    }
    const attempt = ++checkoutGeneration;
    activeAttemptRef.current = attempt;
    setCheckoutInFlight(true);
    buy.mutate({ attempt });
  };

  const pc = review.planChange;

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !submitting) onClose();
      }}
    >
      <DialogContent
        className={`${DIALOG} max-sm:top-4 max-sm:translate-y-0`}
        showCloseButton={!submitting}
        aria-describedby="offer-review-body"
        onEscapeKeyDown={(e) => {
          if (submitting) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (submitting) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (submitting) e.preventDefault();
        }}
        onOpenAutoFocus={(e) => {
          if (seatConfig && seatInputRef.current) {
            e.preventDefault();
            seatInputRef.current.focus();
          }
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        <div className="grid gap-[3px] pr-6">
          <DialogTitle className={DIALOG_TITLE}>
            {expired ? "Offer expired" : review.title}
          </DialogTitle>
          {!expired && pc && (
            <p className="m-0 text-[12.5px] text-muted-foreground">
              Verify the exact quote before confirming.
            </p>
          )}
        </div>

        {pc && (
          <div className="oa-review-change-bar">
            <span>{pc.fromLabel}</span>
            <span className="oa-review-arrow" aria-hidden="true">
              →
            </span>
            <strong>{pc.toLabel}</strong>
          </div>
        )}

        {expired ? (
          <div
            id="offer-review-body"
            role="alert"
            className="oa-plan-notice"
            data-tone="warning"
          >
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              No charge was made. Get a fresh quote and confirm it before
              continuing.
            </span>
          </div>
        ) : pc ? (
          <>
            {seatConfig && (
              <div className="oa-review-seat-box">
                <label
                  htmlFor="modal-seat-input"
                  className="oa-review-seat-label"
                >
                  Creators on Team (billed yearly)
                </label>
                <div className="oa-review-seat-row">
                  <input
                    id="modal-seat-input"
                    ref={seatInputRef}
                    type="number"
                    inputMode="numeric"
                    className="oa-review-seat-input"
                    min={1}
                    max={SEATS_MAX}
                    step={1}
                    disabled={submitting}
                    aria-label="Creators"
                    aria-invalid={showSeatError}
                    aria-describedby="modal-seat-calc"
                    value={rawSeats}
                    onChange={(e) => {
                      setRawSeats(e.target.value);
                      setSeatInvalid(false);
                    }}
                  />
                  <span
                    id="modal-seat-calc"
                    role={showSeatError ? "alert" : undefined}
                    className={
                      showSeatError
                        ? "text-[length:var(--oa-text-xs)] text-[var(--oa-danger)]"
                        : "oa-plan-muted"
                    }
                  >
                    {showSeatError
                      ? `Enter a whole number from 1 to ${SEATS_MAX.toLocaleString("en-US")}.`
                      : parsedSeats !== null && parsedSeats !== undefined
                        ? `${parsedSeats.toLocaleString("en-US")} ${parsedSeats === 1 ? "creator" : "creators"} × ${money(seatConfig)} = ${money(
                            {
                              amountCents: parsedSeats * seatConfig.amountCents,
                              currency: seatConfig.currency,
                            },
                          )} a year`
                        : "Whole numbers from 1 to 10,000."}
                  </span>
                </div>
              </div>
            )}

            {pc.monthlyCreatorNote && (
              <div className="oa-plan-notice" data-tone="info">
                <AlertCircle size={15} aria-hidden="true" />
                <span>{pc.monthlyCreatorNote}</span>
              </div>
            )}

            <div className="oa-review-quote-box">
              <div className="oa-review-quote-row">
                <span>Verified destination rate</span>
                <strong>{pc.destinationRate}</strong>
              </div>
              <div className="oa-review-quote-row">
                <span>Billed</span>
                <strong>{pc.billedText(effectiveSeats)}</strong>
              </div>
              <div className="oa-review-quote-row">
                <span>AI credits allowance</span>
                <strong>{pc.creditsAllowance}</strong>
              </div>
              <div className="oa-review-quote-row">
                <span>Quote status</span>
                <strong className="oa-review-quote-status-ok">
                  {quoteValidityLabel(review.expiresAt)}
                </strong>
              </div>
            </div>

            {review.body && (
              <p
                id="offer-review-body"
                className={
                  pc.noticeTone
                    ? "oa-plan-notice m-0"
                    : "m-0 text-[12.5px] text-muted-foreground"
                }
                data-tone={pc.noticeTone}
              >
                {pc.noticeTone && <AlertCircle size={15} aria-hidden="true" />}
                <span>{review.body}</span>
              </p>
            )}
          </>
        ) : (
          <>
            <strong className="text-[length:var(--oa-text-lg)] font-semibold tabular-nums">
              {review.lead}
            </strong>
            <p
              id="offer-review-body"
              className="m-0 text-[length:var(--oa-text-sm)] text-muted-foreground"
            >
              {review.body}
            </p>
          </>
        )}

        <div className="oa-review-foot">
          {expired ? (
            <>
              <button
                type="button"
                className="oa-plan-btn"
                disabled={refresh.isPending}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="oa-plan-btn oa-plan-btn-primary"
                disabled={refresh.isPending}
                onClick={() => refresh.mutate()}
              >
                Refresh offer
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="oa-plan-btn"
                disabled={submitting}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="oa-plan-btn oa-plan-btn-primary"
                disabled={submitting}
                onClick={confirm}
              >
                Continue to checkout
              </button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** One row on sale: its name, its price and Review. */
export function OfferRow({
  name,
  price,
  label,
  onReview,
}: {
  name: string;
  price: string;
  /** Review's accessible name says which offer it opens. */
  label: string;
  onReview: (opener: HTMLElement) => void;
}) {
  return (
    <div className={OFFER_ROW}>
      <div className="min-w-0">
        <b className="font-semibold">{name}</b>
        <p className="m-0 text-muted-foreground tabular-nums">{price}</p>
      </div>
      <button
        type="button"
        className="oa-plan-btn oa-plan-btn-sm"
        aria-label={label}
        onClick={(e) => onReview(e.currentTarget)}
      >
        Review
      </button>
    </div>
  );
}
export const OFFER_ROW =
  "flex items-center justify-between gap-[var(--oa-space-3)] border-t border-[var(--oa-divider)] pt-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] max-[600px]:pt-[14px] max-[600px]:pb-[6px]";
