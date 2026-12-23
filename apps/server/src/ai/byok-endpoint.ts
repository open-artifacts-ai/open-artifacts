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
        ? { "x-api-key": target.apiKey, "anthropic-version": "2026-10-21" }
        : { authorization: `Bearer ${target.apiKey}` }),
    },
    body: JSON.stringify(body),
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
