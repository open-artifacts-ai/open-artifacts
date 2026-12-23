import { HOSTED_AI_DEFAULT_MODEL } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { models } from "../../src/ai/models.js";
import {
  accountTurn,
  boundedUsage,
  EMPTY_LEDGER,
  estimateTokens,
  recordStep,
  UNPRICED,
} from "../../src/ai/turn-accounting.js";
import {
  cacheEvidence,
  parseWorkersAiResponse,
} from "../../src/ai/workers-ai.js";

const rates = {
  inputMicroUsdPerMillion: 300_000,
  cachedInputMicroUsdPerMillion: 6_000,
  outputMicroUsdPerMillion: 1_200_000,
};
const use = (inputTokens: number, cachedInputTokens: number, out: number) => ({
  inputTokens,
  cachedInputTokens,
  outputTokens: out,
});

describe("turn accounting (#5664)", () => {
  it("deducts only confirmed cache reads from work and prices each part once", () => {
    expect(accountTurn(use(10_000, 8_000, 500), rates)).toEqual({
      uncachedInput: 2_000,
      cachedInput: 8_000,
      output: 500,
      workTokens: 2_500,
      costMicroUsd: 600 + 48 + 600,
    });
    expect(accountTurn(use(10_000, 0, 500), rates).workTokens).toBe(10_500);
    // A counter above its own input cannot make work negative.
    expect(accountTurn(use(100, 900, 5), rates)).toMatchObject({
      uncachedInput: 0,
      cachedInput: 100,
      workTokens: 5,
    });
  });

  it("rounds a fraction up once, applies margin and keeps unpriced models at zero", () => {
    expect(accountTurn(use(1, 0, 0), rates).costMicroUsd).toBe(1);
    expect(accountTurn(use(0, 0, 0), rates).costMicroUsd).toBe(0);
    expect(accountTurn(use(0, 0, 100_000), rates, 500).costMicroUsd).toBe(
      126_000,
    );
    expect(accountTurn(use(1_000, 0, 10), UNPRICED)).toMatchObject({
      workTokens: 1_010,
      costMicroUsd: 0,
    });
  });

  it("sums raw counters and accounts for the total like the sum of its steps", () => {
    const steps = [use(14_000, 0, 900), use(19_000, 14_000, 700)];
    const bound = { inputTokens: 50_000, outputTokens: 50_000 };
    const ledger = steps.reduce(
      (acc, usage) => recordStep(acc, { usage }, bound),
      EMPTY_LEDGER,
    );
    expect(ledger).toEqual({
      reported: use(33_000, 14_000, 1_600),
      estimated: { inputTokens: 0, outputTokens: 0 },
      cacheReported: true,
      lastInputTokens: 19_000,
    });
    expect(boundedUsage(ledger)).toEqual(ledger.reported);
    expect(accountTurn(ledger.reported, rates).workTokens).toBe(
      steps.reduce((n, s) => n + accountTurn(s, rates).workTokens, 0),
    );
  });

  it("bounds missing counters for limits without adding them to billed usage", () => {
    const bound = { inputTokens: 40_000, outputTokens: 300 };
    const first = recordStep(
      EMPTY_LEDGER,
      { usage: use(0, 0, 0), cacheUnreported: true },
      bound,
    );
    expect(first.reported).toEqual(use(0, 0, 0));
    expect(boundedUsage(first)).toEqual(use(40_000, 0, 300));
    expect(first.lastInputTokens).toBe(40_000);
    // Only the missing part is estimated, and unknown cache state sticks.
    const second = recordStep(first, { usage: use(41_000, 0, 0) }, bound);
    expect(second.reported).toEqual(use(41_000, 0, 0));
    expect(second.estimated).toEqual({
      inputTokens: 40_000,
      outputTokens: 600,
    });
    expect(second.cacheReported).toBe(false);
  });

  it.each([
    [{ prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 0 } }, true],
    [{ input_tokens: 9, input_tokens_details: { cached_tokens: 4 } }, true],
    [{ prompt_tokens: 9, cached_input_tokens: 0 }, true],
    [{ inputTokens: 9, cachedInputTokens: 0 }, true],
    [{ prompt_tokens: 9 }, false],
    [{ prompt_tokens: 9, prompt_tokens_details: null }, false],
    [{ prompt_tokens: 9, prompt_tokens_details: {} }, false],
    [{ prompt_tokens: 9, cached_tokens: "4" }, false],
    [{ prompt_tokens: 9, cached_tokens: -1 }, false],
    [undefined, false],
  ])("tells a missing cache counter from a zero in %j", (usage, reported) => {
    expect(cacheEvidence(usage)).toEqual(
      reported ? {} : { cacheUnreported: true },
    );
    for (const envelope of [
      { choices: [{ message: { content: "Hi" } }], usage },
      { response: "Hi", usage },
    ])
      expect(parseWorkersAiResponse(envelope).cacheUnreported).toBe(
        reported ? undefined : true,
      );
  });

  it("sizes schemas, non-Latin text and images on the high side", () => {
    expect(estimateTokens("a".repeat(998))).toBe(400);
    expect(estimateTokens("中".repeat(1_000))).toBeGreaterThan(1_000);
    const image = {
      type: "image",
      mediaType: "image/png",
      image: "A".repeat(4_000_000),
    };
    const tokens = estimateTokens([{ role: "user", content: [image] }]);
    expect(tokens).toBeGreaterThanOrEqual(10_000);
    expect(tokens).toBeLessThan(11_000);
    // A schema property that happens to be called image is ordinary text.
    expect(
      estimateTokens({ image: { type: "string", description: "x" } }),
    ).toBeLessThan(100);
    // So is a string under that name anywhere but in an image part.
    const text = "a".repeat(100_000);
    for (const value of [{ image: text }, { type: "text", image: text }])
      expect(estimateTokens(value)).toBeGreaterThan(40_000);
    expect(estimateTokens({ image: "x" })).toBeLessThan(100);
  });

  it("leaves every model room for a whole work budget in one request", () => {
    for (const m of Object.values(models))
      expect(m.contextTokens - m.outputTokens).toBeGreaterThan(256_000);
    expect(models[HOSTED_AI_DEFAULT_MODEL].contextTokens).toBe(1_048_576);
  });
});
