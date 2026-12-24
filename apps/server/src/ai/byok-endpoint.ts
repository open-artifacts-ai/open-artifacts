import { BYOK_CATALOG, type ByokProvider } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { connectorUrl } from "./ssrf.js";

// Where a workspace's own model key may be sent (#5711). The address is
// checked when it is saved and again on every request, and no redirect is ever
// followed. A Worker cannot see what a name resolves to, so a public name that
// points at a private address is not caught here; Workers' own egress reaches
// public addresses only.

const refused = () =>
  new ApiError("ssrf_blocked", "This network address is not allowed.");
const invalid = (message: string) => new ApiError("bad_request", message);

/** Cloud metadata services with a public-looking name or address. */
const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "168.63.129.16",
]);
/** Reserved ranges connectorUrl leaves out: 6to4 relay and the documentation nets. */
const RESERVED_V4 = /^(192\.88\.99|198\.51\.100|203\.0\.113)\./;

/** A custom provider's base URL in its stored form, or a 400 with no echo of the input. */
export function customEndpoint(env: Env, raw: string): string {
  let url: URL;
  try {
    url = connectorUrl(raw);
  } catch (e) {
    if (e instanceof ApiError && e.code === "ssrf_blocked") throw refused();
    throw invalid("Enter an HTTPS address, with no user name or password.");
  }
  if (url.search)
    throw invalid("Enter the address without a query (the part after ?).");
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const own = [
    env.APP_HOST,
    env.CONTENT_HOST,
    ...(env.SITE_HOSTS ?? "").split(","),
  ].map((h) => h?.trim().split(":")[0]?.toLowerCase());
  // A model server on its own port is common (8000, 8443, 11434). A system
  // port other than 443 is some other service. The default port reads as "".
  if (url.port !== "" && Number(url.port) < 1024) throw refused();
  if (METADATA_HOSTS.has(host) || RESERVED_V4.test(host) || own.includes(host))
    throw refused();
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The endpoint for a provider: pinned, or the checked custom address. */
export function byokEndpoint(
  env: Env,
  provider: ByokProvider,
  endpoint: string | undefined,
): string {
  const pinned = BYOK_CATALOG.find((p) => p.id === provider)?.endpoint;
  if (pinned) {
    if (endpoint !== undefined && endpoint !== pinned) throw refused();
    return pinned;
  }
  if (endpoint === undefined) throw invalid("Enter the provider's address.");
  return customEndpoint(env, endpoint);
}

/** A provider answered with a redirect. */
export class ByokRedirect extends Error {
  constructor() {
    super("byok: redirect refused");
  }
}

export type ByokErrorKind =
  | "invalid_key"
  | "payment_required"
  | "model_not_found"
  | "rate_limited"
  | "provider_error"
  | "timeout"
  | "blocked"
  | "rejected"
  | "unreachable"
  | "credential_changed"
  | "membership_revoked"
  | "plan_inactive";

const ERROR_MESSAGES: Record<ByokErrorKind, string> = {
  invalid_key:
    "The workspace model key was rejected. Ask a workspace admin to replace it in Settings.",
  payment_required:
    "The workspace model provider account is out of credit. Ask a workspace admin to check billing with the provider.",
  model_not_found:
    "The configured model was not found. Ask a workspace admin to check the model ID in Settings.",
  rate_limited:
    "The workspace model provider is rate limiting requests. Try again shortly.",
  provider_error:
    "The workspace model provider had an error. Try again shortly.",
  timeout:
    "The workspace model provider took too long to respond. Try again shortly.",
  blocked: "The configured model provider address or redirect is not allowed.",
  rejected: "The workspace model provider rejected this request.",
  unreachable:
    "The workspace model provider could not be reached. Try again shortly.",
  credential_changed:
    "The workspace model key changed during this request. Please try again.",
  membership_revoked: "Only active team members can use @Assistant.",
  plan_inactive: "The workspace plan no longer allows using its own model key.",
};

/**
 * Sanitized provider transport error (#5711 Slice 2). Its message is always
 * one of our own static sentences: never an upstream error body, URL or key.
 */
export class ByokTransportError extends Error {
  readonly kind: ByokErrorKind;
  readonly status?: number;
  constructor(kind: ByokErrorKind, status?: number, message?: string) {
    super(message ?? ERROR_MESSAGES[kind]);
    this.name = "ByokTransportError";
    this.kind = kind;
    if (status !== undefined) this.status = status;
  }
}

/** True only for transient 429, 5xx or timeout failures eligible for opt-in OA credit fallback. */
export function byokErrorCanFallback(
  err: Pick<ByokTransportError, "kind">,
): boolean {
  return (
    err.kind === "rate_limited" ||
    err.kind === "provider_error" ||
    err.kind === "timeout"
  );
}

/** Converts a sanitized BYOK failure into an ApiError safe to return or post in a thread. */
export function byokErrorToApiError(err: {
  kind: ByokErrorKind;
  status?: number;
  message?: string;
}): ApiError {
  const message = err.message || ERROR_MESSAGES[err.kind];
  if (err.kind === "membership_revoked")
    return new ApiError("forbidden", message);
  if (err.kind === "plan_inactive")
    return new ApiError("plan_read_only", message);
  if (err.kind === "blocked") return new ApiError("ssrf_blocked", message);
  if (err.kind === "rate_limited") {
    return new ApiError(
      "rate_limited",
      message,
      { scope: "byok", reason: "provider_rate_limited", payer: "byok" },
      { "retry-after": "15" },
    );
  }
  return new ApiError("ai_unavailable", message, {
    payer: "byok",
    reason: err.kind,
    ...(err.status !== undefined ? { status: err.status } : {}),
  });
}

/** Finds a ByokTransportError nested inside SDK retry/cause wrappers. */
export function unwrapByokError(err: unknown): ByokTransportError | null {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof ByokTransportError) return cur;
    if (cur instanceof ByokRedirect) return new ByokTransportError("blocked");
    if (cur instanceof ApiError && cur.code === "ssrf_blocked")
      return new ByokTransportError("blocked");
    if (typeof cur !== "object") break;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

export function classifyByokStatus(status: number): ByokErrorKind {
  if (status === 401 || status === 403) return "invalid_key";
  if (status === 402) return "payment_required";
  if (status === 404) return "model_not_found";
  if (status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "provider_error";
  return "rejected";
}

const ALLOWED_BYOK_PATH: Record<ByokProvider, string> = {
  anthropic: "/messages",
  openai: "/responses",
  openrouter: "/chat/completions",
  custom: "/chat/completions",
};
export const BYOK_STEP_TIMEOUT_MS = 60_000;

function combineSignals(
  timeoutMs: number,
  caller?: AbortSignal | null,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!caller) return timeout;
  if (typeof AbortSignal.any === "function")
    return AbortSignal.any([caller, timeout]);
  return caller.aborted ? caller : timeout;
}

async function readInitBody(
  body: BodyInit | null | undefined,
): Promise<string> {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  throw new ByokTransportError("rejected");
}

/**
 * One request to the provider: the address is checked again, the credential
 * and content headers are the only ones sent, and a redirect is refused.
 */
export async function byokFetch(
  env: Env,
  target: { provider: ByokProvider; endpoint: string; apiKey: string },
  path: `/${string}`,
  body: unknown,
  signal: AbortSignal,
  opts?: { anthropicVersion?: string; rawBody?: string },
): Promise<Response> {
  const base = byokEndpoint(env, target.provider, target.endpoint);
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(target.provider === "anthropic"
        ? {
            "x-api-key": target.apiKey,
            "anthropic-version": opts?.anthropicVersion ?? "2026-10-21",
          }
        : { authorization: `Bearer ${target.apiKey}` }),
    },
    body: opts?.rawBody ?? JSON.stringify(body),
  });
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    await res.body?.cancel().catch(() => {});
    throw new ByokRedirect();
  }
  return res;
}

function emptyByokEnvelope(provider: ByokProvider): Response {
  const body =
    provider === "anthropic"
      ? {
          id: "msg_err",
          type: "message",
          role: "assistant",
          model: "x",
          content: [],
          stop_reason: "end_turn",
          usage: { input_tokens: 0, output_tokens: 0 },
        }
      : provider === "openai"
        ? {
            id: "resp_err",
            object: "response",
            status: "completed",
            output: [],
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          }
        : {
            id: "err",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
            },
          };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Fetch wrapper for model SDK transports (#5711 Slice 2). Re-validates the
 * pinned or SSRF-checked custom URL and allowed API path on every call,
 * sends fixed auth headers only, refuses redirects, and drops non-2xx bodies
 * before the SDK can echo them into errors or logs.
 *
 * When `onError` is supplied, transport errors are handed to the callback and
 * a synthetic empty envelope is returned so the SDK's tracing wrapper never
 * receives the error or emits unhandled rejections in workerd.
 */
export function createByokSdkFetch(
  env: Env,
  target: { provider: ByokProvider; endpoint: string; apiKey: string },
  opts?: {
    timeoutMs?: number;
    beforeRequest?: () => Promise<void>;
    onError?: (err: ByokTransportError) => void;
  },
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const fail = (err: ByokTransportError): Response => {
    if (opts?.onError) {
      opts.onError(err);
      return emptyByokEnvelope(target.provider);
    }
    throw err;
  };
  return async (input, init) => {
    let subPath: string;
    try {
      const base = byokEndpoint(env, target.provider, target.endpoint);
      const baseUrl = new URL(base);
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const reqUrl = new URL(rawUrl);
      const basePath = baseUrl.pathname.replace(/\/+$/, "");
      if (
        reqUrl.origin !== baseUrl.origin ||
        reqUrl.username !== "" ||
        reqUrl.password !== "" ||
        reqUrl.search !== "" ||
        reqUrl.hash !== "" ||
        !reqUrl.pathname.startsWith(`${basePath}/`)
      ) {
        return fail(new ByokTransportError("blocked"));
      }
      subPath = reqUrl.pathname.slice(basePath.length);
      if (subPath !== ALLOWED_BYOK_PATH[target.provider]) {
        return fail(new ByokTransportError("blocked"));
      }
    } catch (e) {
      return fail(
        e instanceof ByokTransportError ? e : new ByokTransportError("blocked"),
      );
    }

    if (opts?.beforeRequest) {
      try {
        await opts.beforeRequest();
      } catch (e) {
        return fail(
          e instanceof ByokTransportError
            ? e
            : new ByokTransportError("unreachable"),
        );
      }
    }

    let rawBody: string;
    try {
      rawBody = await readInitBody(init?.body);
    } catch (e) {
      return fail(
        e instanceof ByokTransportError
          ? e
          : new ByokTransportError("rejected"),
      );
    }
    const signal = combineSignals(
      opts?.timeoutMs ?? BYOK_STEP_TIMEOUT_MS,
      init?.signal,
    );
    let res: Response;
    try {
      res = await byokFetch(
        env,
        target,
        subPath as `/${string}`,
        undefined,
        signal,
        { anthropicVersion: "2023-06-01", rawBody },
      );
    } catch (e) {
      if (e instanceof ByokTransportError) return fail(e);
      if (e instanceof ByokRedirect)
        return fail(new ByokTransportError("blocked"));
      if (e instanceof ApiError && e.code === "ssrf_blocked")
        return fail(new ByokTransportError("blocked"));
      const name = (e as { name?: unknown } | null)?.name;
      return fail(
        new ByokTransportError(
          name === "TimeoutError" || name === "AbortError"
            ? "timeout"
            : "unreachable",
        ),
      );
    }
    if (res.status >= 400) {
      await res.body?.cancel().catch(() => {});
      return fail(
        new ByokTransportError(classifyByokStatus(res.status), res.status),
      );
    }
    return res;
  };
}
