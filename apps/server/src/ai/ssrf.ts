import { ApiError } from "../http/errors.js";

function blocked(): never {
  throw new ApiError("ssrf_blocked", "This network address is not allowed.");
}

/** URL parsing normalizes legacy decimal, hex and octal IPv4 and compresses IPv6. */
export function connectorUrl(raw: string, allowLocalDev = false): URL {
  const u = URL.parse(raw);
  if (!u || u.username || u.password || u.hash)
    throw new ApiError("invalid_connector_url", "Enter a valid server URL.");
  const h = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    allowLocalDev &&
    u.protocol === "http:" &&
    (h === "localhost" || h === "127.0.0.1")
  )
    return u;
  if (u.protocol !== "https:")
    throw new ApiError("invalid_connector_url", "Use an HTTPS server URL.");
  if (h.startsWith("[")) {
    // Only global unicast. Excludes mapped IPv4, ULA, loopback, NAT64, link local and multicast.
    if (!/^\[[23][\da-f]{3}:/.test(h) || /^\[(2002:|2001:(0:|:|db8:))/.test(h))
      blocked();
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    )
      blocked();
  } else if (
    !h.includes(".") ||
    /\.(localhost|local|internal|localdomain|home\.arpa)$/.test(h) ||
    h === "metadata.google.internal"
  )
    blocked();
  return u;
}

// The SDK uses the same fetch for discovery, registration, token exchange and
// MCP. Never carry a payload, session or custom headers across origins.
export async function guardedFetch(
  raw: string,
  init: RequestInit = {},
  send: typeof fetch = fetch,
): Promise<Response> {
  let url = connectorUrl(raw);
  for (let hops = 0; hops <= 4; hops++) {
    const res = await send(url, {
      ...init,
      redirect: "manual",
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const target = res.headers.get("location");
    await res.body?.cancel();
    if (!target) blocked();
    const next = connectorUrl(new URL(target, url).href);
    if (next.origin !== url.origin || res.status === 303) blocked();
    url = next;
  }
  return blocked();
}
