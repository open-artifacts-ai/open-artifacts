// Landing Worker: serves /videos/* from an optional Cloudflare R2 bucket
// (VIDEOS_BUCKET) with byte-range 206 support, exact MIME types, strict key
// sanitization, and same-origin CSP compatibility. Static ./dist assets
// bypass this Worker unless matched by assets.run_worker_first.

export interface LandingAssetFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface VideoR2Object {
  key: string;
  size: number;
  httpEtag?: string;
  etag?: string;
  body?: ReadableStream<Uint8Array> | null;
}

export interface VideoR2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
}

export interface VideoR2Bucket {
  head(key: string): Promise<VideoR2Object | null>;
  get(
    key: string,
    options?: {
      range?: { offset?: number; length?: number; suffix?: number };
      onlyIf?: VideoR2Conditional;
    },
  ): Promise<VideoR2Object | null>;
}

export interface LandingWorkerEnv {
  ASSETS?: LandingAssetFetcher;
  VIDEOS_BUCKET?: VideoR2Bucket;
}

const VIDEOS_PREFIX = "/videos/";
const MAX_KEY_LENGTH = 256;
const VIDEO_KEY_RE =
  /^(?:[a-z0-9][a-z0-9_-]*\/)*[a-z0-9][a-z0-9._-]*\.(mp4|vtt|png|webp|json)$/;
const DOCS_ORIGIN = "https://docs.open-artifacts.com";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  vtt: "text/vtt; charset=utf-8",
  png: "image/png",
  webp: "image/webp",
  json: "application/json",
};

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const MANIFEST_CACHE = "public, max-age=300";

export type ByteRange =
  | { ok: true; start: number; end: number }
  | { ok: false };

/**
 * Extract and strictly validate an R2 object key from a `/videos/...` pathname.
 * Rejects percent-encoding, `..`, leading/double slashes, backslashes, hidden
 * files, and any extension outside `.mp4`, `.vtt`, `.png`, `.webp`, `.json`.
 */
export function parseVideoKey(rawPathname: string): string | null {
  if (!rawPathname.startsWith(VIDEOS_PREFIX)) return null;
  if (rawPathname.includes("%") || rawPathname.includes("\\")) return null;
  const key = rawPathname.slice(VIDEOS_PREFIX.length);
  if (
    !key ||
    key.length > MAX_KEY_LENGTH ||
    key.startsWith("/") ||
    key.endsWith("/") ||
    key.includes("//") ||
    key.includes("..")
  ) {
    return null;
  }
  if (!VIDEO_KEY_RE.test(key)) return null;
  return key;
}

export function contentTypeForKey(key: string): string | null {
  const dot = key.lastIndexOf(".");
  if (dot < 0) return null;
  return MIME_BY_EXT[key.slice(dot + 1)] ?? null;
}

export function cacheControlForKey(key: string): string {
  return key.endsWith(".json") ? MANIFEST_CACHE : IMMUTABLE_CACHE;
}

/**
 * Parse a single HTTP `Range: bytes=...` header against an object's total size.
 * Multiple ranges, malformed syntax, zero-byte objects, or out-of-bounds
 * offsets return `{ ok: false }` (caller responds with 416).
 */
export function parseByteRange(header: string, size: number): ByteRange {
  if (!Number.isInteger(size) || size <= 0) return { ok: false };
  const match = header.trim().match(/^bytes=(?:(\d+)-(\d*)|-(\d+))$/);
  if (!match) return { ok: false };

  if (match[3] !== undefined) {
    const suffix = Number(match[3]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    const start = Math.max(0, size - suffix);
    return { ok: true, start, end: size - 1 };
  }

  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
    return { ok: false };
  }
  if (!match[2]) {
    return { ok: true, start, end: size - 1 };
  }
  const requestedEnd = Number(match[2]);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { ok: false };
  }
  return { ok: true, start, end: Math.min(requestedEnd, size - 1) };
}

function errorResponse(
  status: number,
  extra?: Record<string, string>,
): Response {
  return new Response(null, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      ...extra,
    },
  });
}

function mediaHeaders(
  request: Request,
  key: string,
  contentType: string,
  etag?: string,
): Headers {
  const headers = new Headers({
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControlForKey(key),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cross-Origin-Resource-Policy": "same-site",
    Vary: "Origin",
  });
  if (etag) headers.set("ETag", etag);
  if (request.headers.get("Origin") === DOCS_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", DOCS_ORIGIN);
  }
  return headers;
}

function rawEtag(
  obj: Pick<VideoR2Object, "etag" | "httpEtag">,
): string | undefined {
  const raw = obj.etag ?? obj.httpEtag;
  if (!raw) return undefined;
  return raw.trim().replace(/^W\//, "").replace(/^"|"$/g, "") || undefined;
}

function isR2RangeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("(10039)") ||
    /\b10039\b/.test(message) ||
    /range\s+not\s+satisfiable/i.test(message)
  );
}

function matchesIfRange(header: string, etag?: string): boolean {
  if (!etag) return false;
  const trimmed = header.trim();
  // RFC 9110 §13.1.5 requires strong comparison; weak ETags never match If-Range.
  if (!trimmed || trimmed.startsWith("W/") || etag.trim().startsWith("W/")) {
    return false;
  }
  const normalizedTarget = etag.trim().startsWith('"')
    ? etag.trim()
    : `"${etag.trim()}"`;
  return trimmed === normalizedTarget;
}

function matchesIfNoneMatch(header: string | null, etag?: string): boolean {
  if (!header || !etag) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const stripWeak = (value: string) => value.trim().replace(/^W\//, "");
  const target = stripWeak(etag);
  return trimmed
    .split(",")
    .some((candidate) => stripWeak(candidate) === target);
}

export async function handleVideoRequest(
  request: Request,
  env: LandingWorkerEnv,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, { Allow: "GET, HEAD" });
  }

  const url = new URL(request.url);
  const key = parseVideoKey(url.pathname);
  if (!key) return errorResponse(404);

  const contentType = contentTypeForKey(key);
  if (!contentType) return errorResponse(404);

  const bucket = env.VIDEOS_BUCKET;
  if (!bucket) return errorResponse(404);

  if (request.method === "HEAD") {
    const head = await bucket.head(key);
    if (!head) return errorResponse(404);
    const etag = head.httpEtag ?? head.etag;
    if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
      return new Response(null, {
        status: 304,
        headers: mediaHeaders(request, key, contentType, etag),
      });
    }
    const headers = mediaHeaders(request, key, contentType, etag);
    headers.set("Content-Length", String(head.size));
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader !== null) {
    const head = await bucket.head(key);
    if (!head) return errorResponse(404);
    const headEtag = head.httpEtag ?? head.etag;
    const ifRange = request.headers.get("If-Range");
    const rangeAllowed = ifRange === null || matchesIfRange(ifRange, headEtag);

    if (rangeAllowed) {
      const parsed = parseByteRange(rangeHeader, head.size);
      if (!parsed.ok) {
        return errorResponse(416, {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${head.size}`,
        });
      }
      const length = parsed.end - parsed.start + 1;
      const expectedEtag = rawEtag(head);
      let obj: VideoR2Object | null;
      try {
        obj = await bucket.get(key, {
          range: { offset: parsed.start, length },
          ...(expectedEtag ? { onlyIf: { etagMatches: expectedEtag } } : {}),
        });
      } catch (error) {
        if (isR2RangeError(error)) {
          const latest = await bucket.head(key);
          const total = latest?.size ?? head.size;
          return errorResponse(416, {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${total}`,
          });
        }
        throw error;
      }
      if (!obj) return errorResponse(404);

      const objEtag = rawEtag(obj);
      const drifted =
        !obj.body ||
        obj.size !== head.size ||
        (expectedEtag !== undefined &&
          objEtag !== undefined &&
          objEtag !== expectedEtag);
      if (drifted) {
        await obj.body?.cancel();
      } else {
        const headers = mediaHeaders(
          request,
          key,
          contentType,
          obj.httpEtag ?? obj.etag ?? headEtag,
        );
        headers.set("Content-Length", String(length));
        headers.set(
          "Content-Range",
          `bytes ${parsed.start}-${parsed.end}/${head.size}`,
        );
        return new Response(obj.body, { status: 206, headers });
      }
    }
  }

  const obj = await bucket.get(key);
  if (!obj) return errorResponse(404);

  const etag = obj.httpEtag ?? obj.etag;
  if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) {
    await obj.body?.cancel();
    return new Response(null, {
      status: 304,
      headers: mediaHeaders(request, key, contentType, etag),
    });
  }

  const headers = mediaHeaders(request, key, contentType, etag);
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body ?? null, { status: 200, headers });
}

export default {
  async fetch(request: Request, env: LandingWorkerEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/videos" || pathname.startsWith(VIDEOS_PREFIX)) {
      return handleVideoRequest(request, env);
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return errorResponse(404);
  },
};
