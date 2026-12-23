// The one place that turns model usage into work, context and cost (#5664).
// The turn loop's stop-guard and the credit ledger both call accountTurn, so
// they cannot disagree about what a token counts for. Pure: no I/O, no env.
import type { HostedAiTokenUsage } from "@oa/shared";
import type { WorkersAiChatResult } from "./workers-ai.js";

/** Integer micro-USD per 1,000,000 tokens. */
export interface TokenRates {
  readonly inputMicroUsdPerMillion: number;
  readonly cachedInputMicroUsdPerMillion: number;
  readonly outputMicroUsdPerMillion: number;
}

/** For models without a tariff, which only self-hosted installs can run. */
export const UNPRICED: TokenRates = {
  inputMicroUsdPerMillion: 0,
  cachedInputMicroUsdPerMillion: 0,
  outputMicroUsdPerMillion: 0,
};

export interface TurnAccount {
  uncachedInput: number;
  cachedInput: number;
  output: number;
  /** Tokens the model really processed: uncached input plus output. */
  workTokens: number;
  costMicroUsd: number;
}

/**
 * Split raw counters and price them. `inputTokens` is the provider's total and
 * includes `cachedInputTokens`. Only cache reads the provider confirmed are
 * deducted, and never more than the input they belong to. Cost is exact
 * BigInt arithmetic, rounded up once to a whole micro-USD.
 */
export function accountTurn(
  usage: HostedAiTokenUsage,
  rates: TokenRates,
  marginBps = 0,
): TurnAccount {
  const cachedInput = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const uncachedInput = usage.inputTokens - cachedInput;
  const output = usage.outputTokens;
  const scaled =
    (BigInt(uncachedInput) * BigInt(rates.inputMicroUsdPerMillion) +
      BigInt(cachedInput) * BigInt(rates.cachedInputMicroUsdPerMillion) +
      BigInt(output) * BigInt(rates.outputMicroUsdPerMillion)) *
    BigInt(10_000 + marginBps);
  const denom = 1_000_000n * 10_000n;
  return {
    uncachedInput,
    cachedInput,
    output,
    workTokens: uncachedInput + output,
    costMicroUsd: Number((scaled + denom - 1n) / denom),
  };
}

/** Add up raw counters, such as what is spent and what a request may cost. */
export function sumUsage(
  parts: readonly HostedAiTokenUsage[],
): HostedAiTokenUsage {
  const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const part of parts) {
    total.inputTokens += part.inputTokens;
    total.cachedInputTokens += part.cachedInputTokens;
    total.outputTokens += part.outputTokens;
  }
  return total;
}

export type TurnLedger = {
  /** Exactly what providers reported. The only figures that are ever billed. */
  reported: HostedAiTokenUsage;
  /** Bounds for counters a provider left out. They limit the turn, never bill. */
  estimated: { inputTokens: number; outputTokens: number };
  /** False once any step omitted its cache counter, which is not a zero. */
  cacheReported: boolean;
  /** Prompt size of the latest step, cached or not. */
  lastInputTokens: number;
};

export const EMPTY_LEDGER: TurnLedger = {
  reported: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
  estimated: { inputTokens: 0, outputTokens: 0 },
  cacheReported: true,
  lastInputTokens: 0,
};

/**
 * Add one model step. `bound` sizes the request and response for a counter that
 * is missing. A prompt is never empty, and a response with text is not either,
 * so an adapter's zero in those places is a missing counter too.
 */
export function recordStep(
  ledger: TurnLedger,
  step: Pick<WorkersAiChatResult, "usage" | "cacheUnreported">,
  bound: { inputTokens: number; outputTokens: number },
): TurnLedger {
  const { inputTokens, outputTokens } = step.usage;
  const cachedInputTokens = Math.min(step.usage.cachedInputTokens, inputTokens);
  const extraInput = inputTokens === 0 ? bound.inputTokens : 0;
  const extraOutput = outputTokens === 0 ? bound.outputTokens : 0;
  return {
    reported: {
      inputTokens: ledger.reported.inputTokens + inputTokens,
      cachedInputTokens: ledger.reported.cachedInputTokens + cachedInputTokens,
      outputTokens: ledger.reported.outputTokens + outputTokens,
    },
    estimated: {
      inputTokens: ledger.estimated.inputTokens + extraInput,
      outputTokens: ledger.estimated.outputTokens + extraOutput,
    },
    cacheReported: ledger.cacheReported && !step.cacheUnreported,
    lastInputTokens: inputTokens + extraInput,
  };
}

/** Reported counters plus bounds for the missing ones, for limits only. */
export function boundedUsage({
  reported,
  estimated,
}: TurnLedger): HostedAiTokenUsage {
  return {
    inputTokens: reported.inputTokens + estimated.inputTokens,
    cachedInputTokens: reported.cachedInputTokens,
    outputTokens: reported.outputTokens + estimated.outputTokens,
  };
}

// Current tokenizers average about 2.5 characters per token on prose and JSON.
// Counting UTF-8 bytes keeps non-Latin text on the high side as well.
const BYTES_PER_TOKEN = 2.5;
// An allowance above what the supported models charge for one large picture.
const TOKENS_PER_IMAGE = 10_000;

/** Size messages, tool schemas or a response without a tokenizer. Rounds high. */
export function estimateTokens(value: unknown): number {
  let images = 0;
  const text = JSON.stringify(value, function (key, part) {
    // `this` holds the key. Only an image part's own data counts as a picture.
    const holder = this as { type?: unknown } | null;
    if (key !== "image" || typeof part !== "string" || holder?.type !== "image")
      return part;
    images += 1;
    return undefined;
  });
  return (
    Math.ceil(new TextEncoder().encode(text ?? "").length / BYTES_PER_TOKEN) +
    images * TOKENS_PER_IMAGE
  );
}
