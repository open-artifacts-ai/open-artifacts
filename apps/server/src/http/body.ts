import { LIMITS } from "@oa/shared";
import type { Context } from "hono";
import { utf8Decoder } from "../util/text.js";
import { ApiError } from "./errors.js";

export type Parser<T> = {
  safeParse(
    x: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: unknown } };
};

/** Parse a JSON request body against a (strict) schema; 400 bad_request otherwise. */
export async function jsonBody<T>(c: Context, schema: Parser<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError("bad_request", "Invalid JSON body");
  }
  const r = schema.safeParse(raw);
  if (!r.success)
    throw new ApiError("bad_request", "Invalid request body", r.error.issues);
  return r.data;
}

/** A declared Content-Length in [0, max], or null (absent or malformed). */
function declaredLength(c: Context, max: number): number | null {
  const h = c.req.header("content-length");
  if (h === undefined || !/^\d{1,16}$/.test(h)) return null;
  const n = Number(h);
  return n <= max ? n : null;
}

const tooLargeError = (max: number, message?: string) =>
  new ApiError("too_large", message ?? `Request body exceeds ${max} bytes`);

/** A body read ahead of the handler: its bytes, or null when over the cap. */
const guardRead = new WeakMap<Request, { buf: Uint8Array | null }>();

/**
 * The cap on a small JSON request body (comments, uploads, sites, the guard).
 * Every handler of a route whose body names a memory target (#1218) must read
 * with this cap through readCapped or cappedJson: the guard reads that body
 * once with this cap, so a handler with a larger cap would answer 413 for a
 * body it should accept.
 */
export const JSON_BODY_MAX = 32 * 1024;
/** The cap on POST /api/v1/artifacts publish bodies (shared by route-policy guard & routes/artifacts.ts). */
export const PUBLISH_BODY_MAX = 2 * LIMITS.inlineBytes + 64 * 1024;

/**
 * Reads the body once, with `max`, for a gate that runs before the handler
 * (the memory guard). Never throws: the bytes, or null when over the cap
 * (the handler's own readCapped then answers 413 from this same read).
 */
export async function readCappedAhead(
  c: Context,
  max: number,
): Promise<Uint8Array | null> {
  const buf = await readCapped(c, max).catch((e) => {
    if (e instanceof ApiError && e.code === "too_large") return null;
    throw e;
  });
  guardRead.set(c.req.raw, { buf });
  return buf;
}

/**
 * Reads the body with a running cap: 413 as soon as `max` is exceeded.
 * With a Content-Length ≤ max (the HTTP framing bounds the body to it) the
 * body is read natively in one call; otherwise chunk by chunk. A JS read loop
 * over a 2 MB body costs ~3 ms CPU on workerd (one promise per chunk).
 * `message` replaces the default 413 text.
 */
export async function readCapped(
  c: Context,
  max: number,
  message?: string,
): Promise<Uint8Array> {
  // #1218: the memory guard may have read this request's body already (with
  // the same cap); the stream is spent, so answer from that read.
  const early = guardRead.get(c.req.raw);
  if (early) {
    if (!early.buf || early.buf.byteLength > max)
      throw tooLargeError(max, message);
    return early.buf;
  }
  if (Number(c.req.header("content-length") ?? 0) > max)
    throw tooLargeError(max, message);
  if (!c.req.raw.body) return new Uint8Array(0);
  if (declaredLength(c, max) !== null) {
    const out = new Uint8Array(await c.req.raw.arrayBuffer());
    if (out.byteLength > max) throw tooLargeError(max, message);
    return out;
  }
  return readStreamCapped(c.req.raw.body, max, message);
}

/**
 * readCapped over a plain Request (consumes its body; pass a clone to keep it).
 * Always a running cap, with or without Content-Length.
 */
export async function readCappedRequest(
  req: Pick<Request, "headers" | "body">,
  max: number,
): Promise<Uint8Array> {
  if (Number(req.headers.get("content-length") ?? 0) > max)
    throw tooLargeError(max);
  if (!req.body) return new Uint8Array(0);
  return readStreamCapped(req.body, max);
}

async function readStreamCapped(
  body: ReadableStream<Uint8Array>,
  max: number,
  message?: string,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLargeError(max, message);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

/**
 * Reads a body the route ignores to its end, before it answers. Behind the
 * shared gateway the body streams over RPC, and a response sent with it
 * unread fails the request (#5694). Never throws.
 */
export async function drainBody(c: Context): Promise<void> {
  await readCapped(c, JSON_BODY_MAX).catch(() =>
    c.req.raw.body?.cancel().catch(() => {}),
  );
}

/** readCapped + JSON.parse + schema; 413 past `max`, 400 on bad JSON or schema. */
export async function cappedJson<T>(
  c: Context,
  schema: Parser<T>,
  max: number,
): Promise<T> {
  const buf = await readCapped(c, max);
  let raw: unknown;
  try {
    raw = JSON.parse(utf8Decoder.decode(buf));
  } catch {
    throw new ApiError("bad_request", "Invalid JSON body");
  }
  const r = schema.safeParse(raw);
  if (!r.success)
    throw new ApiError("bad_request", "Invalid request body", r.error.issues);
  return r.data;
}
