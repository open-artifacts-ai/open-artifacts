import {
  CONTEXT_CHARS,
  DESIGN_PREVIEW,
  DESIGN_SOURCE,
  DesignSourceSchema,
  planOf,
  projectDesignComponents,
} from "@oa/shared";
import { decodeHTML } from "entities";
import {
  decodeVersionFormat,
  VERSION_FORMAT_STORAGE,
  type VersionFormatStorage,
} from "../db/artifact-format.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { sha256Sink } from "../util/digest.js";

// Quote verification for comment anchors (#682). The html page's own code is
// untrusted and receives anchors in the frame, so a text anchor on an html
// version is checked against that version's static visible text before it is
// stored. A quote found there keeps its context (re-derived when off). A quote
// not found is still accepted (#1735): the page's own script may have rendered
// it, which the static text never holds. Its prefix and suffix are kept as
// the live page sent them, cut to CONTEXT_CHARS each side (the client resolver
// needs them to place a short quote that occurs many times), and checkAnchor
// drops the block hint. The context is as unchecked as `exact` itself.

/** Visible text past this many characters is not read (a degenerate page). */
export const MAX_VISIBLE_CHARS = 4 * 1024 * 1024;

/** Runs of whitespace become one space; trimmed. */
export const normalizeText = (s: string): string =>
  s.replace(/\s+/g, " ").trim();

/**
 * Decodes the character references of one text node the way a browser does:
 * every HTML5 named entity, the legacy forms without a semicolon (&copy),
 * and numeric references (U+0000, surrogates and values past U+10FFFF become
 * U+FFFD; &#128; to &#159; use the windows-1252 table). An unknown name stays
 * as written. The client quote comes from the rendered page, so the two
 * sides must agree on every entity (#1735).
 */
export function decodeEntities(s: string): string {
  return s.includes("&") ? decodeHTML(s) : s;
}

/** Elements whose text is never visible (iframe, noembed and noframes fallback text is not shown either). */
const HIDDEN =
  "script, style, template, noscript, title, iframe, noembed, noframes";
/** Raw text a browser shows as written: no character references are decoded (#1738). */
const RAW = "xmp, plaintext";
/** Elements that break a line: a space on both sides, so words don't fuse. */
export const BLOCKS =
  "p, div, li, ul, ol, dl, dt, dd, h1, h2, h3, h4, h5, h6, br, hr, tr, td, th, table, section, article, header, footer, nav, aside, main, blockquote, pre, figure, figcaption, form, fieldset, address";

/**
 * Registers an end tag handler. False for a void or self-closed element
 * (br, hr, img, svg/): workerd has no canHaveContent or selfClosing to ask
 * and onEndTag throws "No end tag" there.
 */
function onEnd(e: Element, fn: () => void): boolean {
  try {
    e.onEndTag(fn);
    return true;
  } catch {
    return false;
  }
}

/**
 * The visible text of an html document: script, style, template, noscript,
 * title, iframe, noembed and noframes skipped, entities decoded except in xmp
 * and plaintext, blocks separated by a space. Not normalised: pass it through
 * normalizeText. A CDATA section in svg or math is still decoded: the
 * rewriter hands its text over like any other (#1738).
 */
export async function visibleText(
  html: ReadableStream<Uint8Array> | string,
): Promise<string> {
  const parts: string[] = [];
  let size = 0;
  let hidden = 0;
  let raw = 0;
  let node = "";
  const push = (s: string) => {
    if (size >= MAX_VISIBLE_CHARS) return;
    parts.push(s);
    size += s.length;
  };
  const rewriter = new HTMLRewriter()
    .on(HIDDEN, {
      element(e) {
        hidden++;
        // A void or self-closed element has no end tag: onEndTag throws.
        if (!onEnd(e, () => void hidden--)) hidden--;
      },
    })
    .on(RAW, {
      element(e) {
        raw++;
        // plaintext never ends: everything after it stays raw.
        if (!onEnd(e, () => void raw--)) raw--;
      },
    })
    .on(BLOCKS, {
      element(e) {
        push(" ");
        onEnd(e, () => push(" "));
      },
    })
    // Document text, not "*": a fragment page's top-level text sits in no
    // element, and the rewriter adds no implied body (#1895).
    .onDocument({
      text(t) {
        // A text node can arrive in pieces: decode it whole. Hidden text
        // (a huge script) and text past the cap are never buffered.
        if (hidden === 0 && size + node.length < MAX_VISIBLE_CHARS)
          node += t.text;
        if (!t.lastInTextNode) return;
        if (node !== "") push(raw ? node : decodeEntities(node));
        node = "";
      },
    });
  const res = rewriter.transform(new Response(html));
  await res.arrayBuffer();
  return parts.join("");
}

export type Quote = { exact: string; prefix?: string; suffix?: string };

/** Moves an offset off the middle of a surrogate pair (toward `dir`). */
function snap(text: string, i: number, dir: 1 | -1): number {
  if (i <= 0 || i >= text.length) return i;
  const low = text.charCodeAt(i);
  const high = text.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? i + dir
    : i;
}

/**
 * Finds the quote in `text` (already normalised). The prefix + exact + suffix
 * must occur together; when they don't but `exact` does, the context is
 * re-derived (CONTEXT_CHARS each side) around the first occurrence. Both
 * sides are whitespace-normalised first. Null when `exact` is not in the text.
 */
export function findQuote(
  text: string,
  q: Quote,
): { prefix: string; suffix: string } | null {
  const exact = normalizeText(q.exact);
  if (exact === "") return null;
  const prefix = q.prefix ?? "";
  const suffix = q.suffix ?? "";
  const whole = normalizeText(prefix + q.exact + suffix);
  if (text.includes(whole))
    return {
      prefix: normalizeText(prefix),
      suffix: normalizeText(suffix),
    };
  const at = text.indexOf(exact);
  if (at < 0) return null;
  const end = at + exact.length;
  return {
    prefix: text.slice(snap(text, Math.max(0, at - CONTEXT_CHARS), 1), at),
    suffix: text.slice(end, snap(text, end + CONTEXT_CHARS, -1)),
  };
}

/**
 * The client's context for a quote we cannot check: the last CONTEXT_CHARS of
 * the prefix and the first CONTEXT_CHARS of the suffix, never splitting a
 * surrogate pair.
 */
export function capContext(q: Quote): { prefix: string; suffix: string } {
  const prefix = q.prefix ?? "";
  const suffix = q.suffix ?? "";
  return {
    prefix: prefix.slice(
      snap(prefix, Math.max(0, prefix.length - CONTEXT_CHARS), 1),
    ),
    suffix: suffix.slice(0, snap(suffix, CONTEXT_CHARS, -1)),
  };
}

const notIn = () =>
  new ApiError(
    "anchor_not_in_version",
    "The quoted text is not in that version",
  );

/** An entry over this is never parsed for verification (the quote is accepted with its context capped, not checked). */
export const MAX_VERIFY_BYTES = 5 * 1024 * 1024;

/**
 * Whether version `version` of the artifact exists; when its format is html,
 * its entry's static visible text is searched for the quote. Returns the
 * (possibly re-derived) context when the quote is found. When it is not found,
 * or the entry is over MAX_VERIFY_BYTES and so not parsed, the quote is
 * accepted with the prefix and suffix as sent, cut to the last and first
 * CONTEXT_CHARS characters: the text may be rendered by the page's script, so
 * the context cannot be checked, and the client resolver needs it. Returns null
 * when the version is not html (schema checks only). 422 anchor_not_in_version
 * for a version that does not exist or an html entry file that is missing. The
 * MCP comment tools call this with the quote and version = current.
 */
export async function verifyQuote(
  env: Pick<Env, "DB" | "FILES">,
  artifactId: string,
  version: number,
  q: Quote & { elementId?: string },
): Promise<{ prefix: string; suffix: string } | null> {
  const row = await env.DB.prepare(
    `select v.manifest, v.entry, ${VERSION_FORMAT_STORAGE}
     from versions v join artifacts a on a.id = v.artifact_id
     where v.artifact_id = ? and v.version = ?`,
  )
    .bind(artifactId, version)
    .first<VersionFormatStorage & { manifest: string; entry: string }>();
  if (!row) throw notIn();
  const format = decodeVersionFormat(row);
  if (format === "slides")
    throw new ApiError(
      "invalid_anchor",
      "Slides support whole-deck notes only.",
    );
  if (q.elementId && format !== "design") throw notIn();
  if (format !== "html" && format !== "design") return null;
  const unchecked = capContext(q);
  const path = q.elementId
    ? DESIGN_SOURCE
    : format === "design"
      ? DESIGN_PREVIEW
      : row.entry;
  const entry = (
    JSON.parse(row.manifest) as { path: string; key: string; size?: number }[]
  ).find((e) => e.path === path);
  if (entry && (entry.size ?? 0) > MAX_VERIFY_BYTES) {
    if (format === "design") throw notIn();
    return unchecked;
  }
  const body = entry ? await env.FILES.get(entry.key) : null;
  if (body && body.size > MAX_VERIFY_BYTES) {
    if (format === "design") throw notIn();
    return unchecked;
  }
  if (!body) throw notIn();
  if (q.elementId) {
    const source = DesignSourceSchema.parse(await body.json());
    const value =
      source.native &&
      projectDesignComponents(source.native).layer(q.elementId)?.label;
    if (value && normalizeText(value) === normalizeText(q.exact))
      return { prefix: "", suffix: "" };
    throw notIn();
  }
  const text = normalizeText(await visibleText(body.body));
  const found = findQuote(text, q);
  if (!found && format === "design") throw notIn();
  return found ?? unchecked;
}

/**
 * #4540: true when the version's Design source has an artboard with this id;
 * false for a missing source, one too big to parse, or no such board.
 */
export async function designBoardInVersion(
  env: Pick<Env, "DB" | "FILES">,
  artifactId: string,
  version: number,
  artboardId: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = ?",
  )
    .bind(artifactId, version)
    .first<{ manifest: string }>();
  if (!row) return false;
  const entry = (
    JSON.parse(row.manifest) as { path: string; key: string; size?: number }[]
  ).find((e) => e.path === DESIGN_SOURCE);
  if (!entry || (entry.size ?? 0) > MAX_VERIFY_BYTES) return false;
  const body = await env.FILES.get(entry.key);
  if (!body || body.size > MAX_VERIFY_BYTES) return false;
  const source = DesignSourceSchema.safeParse(await body.json());
  if (!source.success) return false;
  return (source.data.native?.layout.value ?? []).some(({ boards }) =>
    boards.some(({ id }) => id === artboardId),
  );
}

/** The format of a version, or null when it does not exist. */
export async function versionFormat(
  env: Pick<Env, "DB">,
  artifactId: string,
  version: number,
): Promise<string | null> {
  const row = await env.DB.prepare(
    `select ${VERSION_FORMAT_STORAGE}
     from versions v join artifacts a on a.id = v.artifact_id
     where v.artifact_id = ? and v.version = ?`,
  )
    .bind(artifactId, version)
    .first<VersionFormatStorage>();
  return row ? decodeVersionFormat(row) : null;
}

/** The pin hash lookup's answer: the version's entry sha256, null (unknown), or missing version. */
export type EntryHash = { hash: string | null } | null;

/**
 * SHA-256 (hex) of a version's entry file; null when the version does not
 * exist. The hash is the manifest digest when recorded, including an upload's
 * R2-verified client checksum on any plan. Without a digest (an upload without
 * a checksum on Free, or a version from before digests), a paid instance
 * streams the bytes from R2 every time (manifests stay immutable: a written
 * digest would split STORED_BYTES' count of a kept file). Free (10 ms CPU)
 * answers `hash: null` (unknown) with no R2 read only when the digest is absent.
 */
export async function versionEntryHash(
  env: Pick<Env, "DB" | "FILES" | "PLAN">,
  artifactId: string,
  version: number,
): Promise<EntryHash> {
  const row = await env.DB.prepare(
    "select entry, manifest from versions where artifact_id = ? and version = ?",
  )
    .bind(artifactId, version)
    .first<{ entry: string; manifest: string }>();
  if (!row) return null;
  const list = JSON.parse(row.manifest) as {
    path: string;
    key: string;
    digest?: string;
  }[];
  const e = list.find((m) => m.path === row.entry);
  if (!e) return null;
  if (e.digest) return { hash: e.digest };
  if (planOf(env.PLAN) !== "paid") return { hash: null };
  const obj = await env.FILES.get(e.key);
  if (!obj) return null;
  const sink = sha256Sink();
  await obj.body.pipeTo(sink.writable);
  return { hash: await sink.hex() };
}
