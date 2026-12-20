import {
  HOSTED_AI_ATTRIBUTION_PRODUCT,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { assistant } from "../../src/ai/assistant-stub.js";
import {
  bodyMentionsHostedAi,
  hostedAiAttributionLabel,
  hostedAiRosterEntry,
} from "../../src/ai/identity.js";
import {
  extractTokenUsage,
  parseWorkersAiResponse,
} from "../../src/ai/workers-ai.js";
import type { Env } from "../../src/env.js";

describe("Hosted AI unit helpers (#5211)", () => {
  it("extracts normalized token usage from OpenAI and native envelopes", () => {
    expect(
      extractTokenUsage({
        prompt_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens: 120,
      }),
    ).toEqual({
      inputTokens: 1000,
      cachedInputTokens: 400,
      outputTokens: 120,
    });

    expect(
      extractTokenUsage({
        input_tokens: 500,
        cached_input_tokens: 999,
        output_tokens: 50,
      }),
    ).toEqual({
      inputTokens: 500,
      cachedInputTokens: 500,
      outputTokens: 50,
    });

    expect(extractTokenUsage(null)).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
  });

  it("parses both OpenAI chat-completions and native Workers AI tool_calls", () => {
    const native = parseWorkersAiResponse({
      response: "Checking page...",
      tool_calls: [{ name: "get_artifact", arguments: { id: "abc" } }],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    });
    expect(native.content).toBe("Checking page...");
    expect(native.toolCalls).toEqual([
      { id: "call_1", name: "get_artifact", arguments: { id: "abc" } },
    ]);
    expect(native.usage).toEqual({
      inputTokens: 50,
      cachedInputTokens: 0,
      outputTokens: 10,
    });
  });

  it("detects @Assistant mentions cleanly without matching emails or substrings", () => {
    expect(bodyMentionsHostedAi("@Assistant please summarize")).toBe(true);
    expect(bodyMentionsHostedAi("Hey @assistant, can you edit this?")).toBe(
      true,
    );
    expect(bodyMentionsHostedAi("(@Assistant)")).toBe(true);
    expect(bodyMentionsHostedAi("email foo@assistant.example.com")).toBe(false);
    expect(bodyMentionsHostedAi("@assistant2 hello")).toBe(false);
  });

  it("keeps user-facing attribution free of infrastructure brand names and matches hosted mode (#5216, #5246)", () => {
    const hostedLabel = hostedAiAttributionLabel(HOSTED_AI_DEFAULT_MODEL, true);
    expect(hostedLabel).toBe(HOSTED_AI_ATTRIBUTION_PRODUCT);
    expect(hostedLabel).not.toMatch(/cloudflare|workers ai|\bd1\b|\br2\b/i);

    const selfHostedLabel = hostedAiAttributionLabel(
      HOSTED_AI_DEFAULT_MODEL,
      false,
    );
    expect(selfHostedLabel).toBe(HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT);
    expect(selfHostedLabel).not.toMatch(/cloudflare|workers ai|\bd1\b|\br2\b/i);

    expect(hostedAiAttributionLabel("custom/my-model", true)).toBe(
      "Hosted · my-model",
    );
    expect(hostedAiAttributionLabel("custom/my-model", false)).toBe(
      "Self-hosted · my-model",
    );

    expect(hostedAiRosterEntry(HOSTED_AI_DEFAULT_MODEL, true).product).toBe(
      HOSTED_AI_ATTRIBUTION_PRODUCT,
    );
    expect(hostedAiRosterEntry(HOSTED_AI_DEFAULT_MODEL, false).product).toBe(
      HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT,
    );
  });
});

it("loads the Assistant stub in Node and fails closed when unbound", () => {
  expect(() =>
    assistant({ ASSISTANT_AGENT: undefined } as Env, "member"),
  ).toThrow(expect.objectContaining({ code: "ai_unavailable" }));
});
