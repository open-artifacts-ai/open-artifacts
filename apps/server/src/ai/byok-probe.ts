import type { ByokProvider, ByokTestOutcome, ByokTestResult } from "@oa/shared";
import type { Env } from "../env.js";
import { readCappedRequest } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { logInfo } from "../log.js";
import { ByokRedirect, byokFetch } from "./byok-endpoint.js";

// Test Connection (#5711): one smallest-possible request, billed to the key's
// owner. The answer is one of our own sentences. What the provider said, which
// can quote the key back, is read only to classify it and then dropped.

const PROBE_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 256 * 1024;

const MESSAGES: Record<ByokTestOutcome, string> = {
  ok: "The connection works.",
  invalid_key: "The provider refused this key.",
  model_not_found:
    "The provider did not find this model. Check the model ID, and the address if you entered one.",
  rate_limited:
    "The provider is limiting this key, or its account is out of credit. Try again later.",
  rejected: "The provider refused the test request.",
  provider_error: "The provider had an error. Try again later.",
  timeout: "The provider took too long to answer.",
  blocked: "The address redirects somewhere else, which is not allowed.",
  unreachable: "The provider could not be reached.",
};

type Target = {
  provider: ByokProvider;
  endpoint: string;
  apiKey: string;
  model: string;
};

function probe({ provider, model }: Target): {
  path: `/${string}`;
  body: unknown;
  answered: (json: Record<string, unknown>) => boolean;
} {
  const messages = [{ role: "user", content: "Hi" }];
  if (provider === "anthropic")
    return {
      path: "/messages",
      body: { model, max_tokens: 1, messages },
      answered: (j) => j.type === "message",
    };
  // A reasoning model answers a tiny chat completion with a 400; the
  // Responses API returns 200 and says it stopped early. 16 is its minimum.
  if (provider === "openai")
    return {
      path: "/responses",
      body: { model, input: "Hi", max_output_tokens: 16, store: false },
      answered: (j) => j.object === "response",
    };
  return {
    path: "/chat/completions",
    body: { model, max_tokens: 16, messages },
    answered: (j) => Array.isArray(j.choices),
  };
}

const BAD_MODEL =
  /model_not_found|not a valid model|invalid model|model\b.{0,200}\b(?:not found|not exist|unknown)/is;

async function run(env: Env, target: Target): Promise<ByokTestOutcome> {
  const { path, body, answered } = probe(target);
  let status: number;
  let text: string;
  try {
    const res = await byokFetch(
      env,
      target,
      path,
      body,
      AbortSignal.timeout(PROBE_TIMEOUT_MS),
    );
    status = res.status;
    text = new TextDecoder().decode(
      await readCappedRequest(res, MAX_ANSWER_BYTES).catch(async (e) => {
        // Refused on its Content-Length: the body is still open.
        await res.body?.cancel().catch(() => {});
        throw e;
      }),
    );
  } catch (e) {
    if (e instanceof ByokRedirect) return "blocked";
    if (e instanceof ApiError) {
      if (e.code === "too_large") return "rejected";
      throw e;
    }
    const name = (e as { name?: unknown } | null)?.name;
    return name === "TimeoutError" || name === "AbortError"
      ? "timeout"
      : "unreachable";
  }
  if (status === 401 || status === 403) return "invalid_key";
  if (status === 404) return "model_not_found";
  if (status === 402 || status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "provider_error";
  if (status !== 200)
    return BAD_MODEL.test(text) ? "model_not_found" : "rejected";
  try {
    const json: unknown = JSON.parse(text);
    return json !== null &&
      typeof json === "object" &&
      answered(json as Record<string, unknown>)
      ? "ok"
      : "rejected";
  } catch {
    return "rejected";
  }
}

export async function probeByok(
  env: Env,
  target: Target,
): Promise<ByokTestResult> {
  const outcome = await run(env, target);
  logInfo("byok_test", { provider: target.provider, outcome });
  return { ok: outcome === "ok", outcome, message: MESSAGES[outcome] };
}
