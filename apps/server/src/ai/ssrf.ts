import { readCappedRequest } from "../http/body.js";
import { ApiError } from "../http/errors.js";

function blocked(): never {
  throw new ApiError("ssrf_blocked", "This network address is not allowed.");
}

/**
 * Shared SSRF host/IP blocklist. Expects a WHATWG URL-normalized hostname
 * (which already canonicalizes legacy decimal, hex, octal, and short IPv4
 * literals and compresses IPv6 addresses).
 */
export function assertPublicHostname(hostname: string): void {
  const raw = hostname.toLowerCase();
  if (!raw || raw.startsWith(".") || raw.includes("..")) blocked();
  // Strip at most a single trailing FQDN root dot AFTER rejecting `..` so
  // WHATWG fallback domain strings like `0177.0.0.1..` or `127.1..` cannot bypass.
  const h = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (!h) blocked();
  if (h.startsWith("[")) {
    // Only global unicast IPv6 (2000::/3). Excludes loopback (::1),
    // unspecified (::), mapped IPv4 (::ffff:*), ULA (fc00::/7), link-local
    // (fe80::/10), NAT64 (64:ff9b::/96), Teredo (2001:0::/32), docs
    // (2001:db8::/32), 6to4 (2002::/16), and multicast (ff00::/8).
    if (!/^\[[23][\da-f]{3}:/.test(h) || /^\[(2002:|2001:(0:|:|db8:))/.test(h))
      blocked();
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const parts = h.split(".").map(Number);
    const a = parts[0] ?? -1;
    const b = parts[1] ?? -1;
    const c = parts[2] ?? -1;
    if (
      parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    )
      blocked();
  } else if (
    !h.includes(".") ||
    h === "localhost" ||
    /\.(localhost|local|internal|localdomain|home\.arpa)$/.test(h) ||
    h === "metadata.google.internal" ||
    h === "metadata.goog" ||
    // Reject bare numeric/hex/octal host tokens or dotted hosts ending in numeric/hex labels.
    /^(0x[\da-f]+|\d+)$/i.test(h) ||
    /\.(?:\d+|0x[\da-f]+)$/i.test(h)
  )
    blocked();
}

/**
 * Validate a public URL for URL Quick Capture (#5722).
 * Allows only `http:` and `https:`, rejects embedded credentials, and enforces
 * strict SSRF blocking on loopback, link-local, RFC1918, IPv6 ULA/mapped/etc.,
 * metadata endpoints, and numeric/hex/octal IP aliases.
 */
export function captureUrl(raw: string): URL {
  const trimmed = raw.trim();
  const u = URL.parse(trimmed);
  if (!u || u.username || u.password) {
    throw new ApiError(
      "bad_request",
      "Enter a valid public HTTP or HTTPS URL.",
    );
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ApiError("ssrf_blocked", "Only HTTP and HTTPS URLs are allowed.");
  }
  assertPublicHostname(u.hostname);
  // Strip fragment before server-side fetch.
  u.hash = "";
  return u;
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
  assertPublicHostname(h);
  return u;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
async function boundedResponse(response: Response) {
  if (!response.body) return response;
  const tooLarge = () =>
    new ApiError("connector_unreachable", "The response is too large.");
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body.cancel().catch(() => {});
    throw tooLarge();
  }
  // JSON must fit before handing it to the SDK. Count the bytes as they
  // arrive, even with no (or an inaccurate) Content-Length.
  if (
    !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")
  ) {
    try {
      return new Response(
        (await readCappedRequest(response, MAX_RESPONSE_BYTES)).slice(),
        response,
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "too_large") throw tooLarge();
      throw e;
    }
  }
  // An SSE stream must deliver its endpoint before the first POST.
  let remaining = MAX_RESPONSE_BYTES;
  const reader = response.body.getReader();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        remaining -= value.byteLength;
        if (remaining < 0) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }),
    response,
  );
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
    if (![301, 302, 303, 307, 308].includes(res.status))
      return await boundedResponse(res);
    const target = res.headers.get("location");
    await res.body?.cancel();
    if (!target) blocked();
    const next = connectorUrl(new URL(target, url).href);
    if (next.origin !== url.origin || res.status === 303) blocked();
    url = next;
  }
  return blocked();
}
