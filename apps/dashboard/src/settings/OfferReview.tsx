// #5702: the confirmation before any Checkout. It holds the offer as it was
// when Review was clicked (its amount and its quote), so the price confirmed is
// the price charged. A quote billing no longer honors shows "Offer expired":
// nothing was charged, and buying again takes a fresh Review.
import type { BillingUrl } from "@oa/shared";
import { Button, Dialog, DialogContent, DialogTitle } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiClientError } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { useRedirect } from "../auth/redirect";
import { refreshMePlan } from "../auth/useMe";
import { toast } from "../layout/toast";

export type Review = {
  title: "Review plan change" | "Review credit purchase";
  /** The amount being confirmed. */
  lead: string;
  body: string;
  /** ISO; the quote is refused after this. */
  expiresAt: string;
  /** Opens Checkout with this offer's own quote. */
  buy: () => Promise<BillingUrl>;
};

/**
 * The drawn button: 13px type, and on phones 28px high with a taller hit area.
 * OUTLINE sits on the card's own surface with the card's hairline.
 */
export const TOUCH =
  "relative px-[9px] text-[length:var(--oa-text-sm)] max-[600px]:h-7 max-[600px]:after:absolute max-[600px]:after:inset-x-0 max-[600px]:after:-inset-y-2 max-[600px]:after:content-['']";
export const OUTLINE = `${TOUCH} border-[var(--oa-divider)] bg-card shadow-none dark:border-[var(--oa-divider)] dark:bg-card`;
/** The drawn dialog: 420px, 20px padding (16 on a phone), 12px rhythm. */
export const DIALOG =
  "gap-[var(--oa-space-3)] p-[var(--oa-space-5)] sm:max-w-[420px] max-[600px]:p-[var(--oa-space-4)]";
export const DIALOG_TITLE = "text-[length:var(--oa-text-md)] tracking-normal";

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
  const [expired, setExpired] = useState(
    () => Date.parse(review.expiresAt) <= Date.now(),
  );
  const buy = useMutation({
    mutationFn: review.buy,
    onSuccess: ({ url }) => {
      onClose();
      redirect(url);
    },
    onError: (e: unknown) => {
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
    if (Date.parse(review.expiresAt) <= Date.now()) setExpired(true);
    else buy.mutate();
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className={DIALOG}
        showCloseButton={false}
        aria-describedby="offer-review-body"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        <DialogTitle className={DIALOG_TITLE}>
          {expired ? "Offer expired" : review.title}
        </DialogTitle>
        {!expired && (
          <strong className="text-[length:var(--oa-text-lg)] font-semibold tabular-nums">
            {review.lead}
          </strong>
        )}
        <p
          id="offer-review-body"
          role={expired ? "alert" : undefined}
          className="m-0 text-[length:var(--oa-text-sm)] text-muted-foreground"
        >
          {expired
            ? "No charge was made. Get a fresh quote and confirm it before continuing."
            : review.body}
        </p>
        {expired ? (
          <Button
            size="sm"
            className={TOUCH}
            disabled={refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            Refresh offer
          </Button>
        ) : (
          <div className="flex flex-wrap items-center gap-[var(--oa-space-2)] max-[600px]:my-[var(--oa-space-2)]">
            <Button
              size="sm"
              variant="outline"
              className={OUTLINE}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className={TOUCH}
              disabled={buy.isPending}
              onClick={confirm}
            >
              Continue to checkout
            </Button>
          </div>
        )}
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
      <Button
        size="sm"
        variant="outline"
        className={OUTLINE}
        aria-label={label}
        onClick={(e) => onReview(e.currentTarget)}
      >
        Review
      </Button>
    </div>
  );
}
export const OFFER_ROW =
  "flex items-center justify-between gap-[var(--oa-space-3)] border-t border-[var(--oa-divider)] pt-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] max-[600px]:pt-[14px] max-[600px]:pb-[6px]";
