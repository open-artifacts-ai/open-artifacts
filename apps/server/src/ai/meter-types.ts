import type { HostedAiStoppedReason, HostedAiTokenUsage } from "@oa/shared";

export type HostedAiEntryPoint =
  | "comment_mention"
  | "doc_ask"
  | "draft"
  | "library"
  | "bus_peer"
  | "memory_distill";

export type HostedAiMeterReserveInput = {
  userId: string;
  model: string;
  turnId: string;
  estimatedMaxTokens: number;
  entryPoint: HostedAiEntryPoint;
  artifactId?: string;
  /** Optional bounded reservation TTL in ms (clamped by the credit ledger). */
  ttlMs?: number;
};

export type HostedAiMeterReservation =
  | { allowed: true; reservationId: string; reservedMicroUsd?: number }
  | {
      allowed: false;
      reason: "insufficient_credits" | "meter_unavailable";
      message?: string;
    };

export type HostedAiMeterSettleInput = {
  reservationId: string;
  userId: string;
  model: string;
  turnId: string;
  usage: HostedAiTokenUsage;
  steps: number;
  stoppedReason: HostedAiStoppedReason;
  /** Optional payer / fallback attribution stored in ledger metadata. */
  metadata?: Record<string, unknown>;
};

/** What settling really did, as opposed to what the turn was estimated to cost. */
export type HostedAiMeterSettlement = {
  chargedMicroUsd: number;
  /** Cost the balance could not cover. The install absorbs it. */
  shortfallMicroUsd: number;
  /** This reservation was already settled. Nothing was charged again. */
  duplicate: boolean;
};

export type HostedAiMeterReleaseInput = {
  reservationId: string;
  userId: string;
  turnId: string;
  reason: string;
};

/**
 * Pluggable metering contract for hosted Workers AI turns (#5211 / #5212).
 *
 * Self-hosted installs (`HOSTED` unset) run directly on the owner's `env.AI`
 * binding with zero billing gate. Hosted installs (`HOSTED=1`) reserve before
 * invoking Workers AI, settle with exact `(inputTokens, cachedInputTokens,
 * outputTokens)` once any model call completes, and release if the turn aborts
 * before spending tokens.
 */
export interface HostedAiMeter {
  reserveTurn(
    input: HostedAiMeterReserveInput,
  ): Promise<HostedAiMeterReservation>;
  settleTurn(input: HostedAiMeterSettleInput): Promise<HostedAiMeterSettlement>;
  /**
   * The most this turn could be charged if it settled now. The hold is only an
   * admission estimate: a turn may cost more, up to this amount. Omit it, or
   * return null, when nothing limits the turn.
   */
  fundedMicroUsd?(input: {
    reservationId: string;
    userId: string;
  }): Promise<number | null>;
  releaseTurn(input: HostedAiMeterReleaseInput): Promise<void>;
}

let registeredMeter: HostedAiMeter | null = null;

/** Registers the default hosted AI credit meter (e.g. companion ledger #5212 or tests). */
export function registerHostedAiMeter(meter: HostedAiMeter | null): void {
  registeredMeter = meter;
}

/** Returns the currently registered hosted AI meter, if any. */
export function getHostedAiMeter(): HostedAiMeter | null {
  return registeredMeter;
}
