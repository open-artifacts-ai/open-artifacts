import { readCappedRequest } from "../http/body.js";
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
