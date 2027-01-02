import { resolvePosition, type yXmlFragmentToDoc } from "@oa/doc-schema";
import { ANCHOR_LIMITS, CONTEXT_CHARS } from "@oa/shared";
import * as Y from "yjs";

type PMNode = ReturnType<typeof yXmlFragmentToDoc>;

/** Upper bound on candidate occurrences examined per quote lookup (DoS guard). */
const MAX_QUOTE_CANDIDATES = 512;

export interface DocQuoteInput {
  exact: string;
  prefix?: string;
  suffix?: string;
}

export interface DocQuoteMatch {
  from: number;
  to: number;
  exact: string;
  prefix: string;
  suffix: string;
}

export interface ResolvedDocQuote {
  exact: string;
  prefix: string;
  suffix: string;
  yjs: { from: string; to: string };
}

export interface FlattenedDocText {
  text: string;
  /** ProseMirror position of the text character at `i`, or `undefined` on a block-separator `\n`. */
  posAtText: (i: number) => number | undefined;
}

/** Moves an offset off the middle of a UTF-16 surrogate pair toward `dir`. */
function snap(text: string, i: number, dir: 1 | -1): number {
  if (i <= 0 || i >= text.length) return i;
  const low = text.charCodeAt(i);
  const high = text.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? i + dir
    : i;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * Flatten a ProseMirror Doc's text nodes in exact parity with
 * `doc.textBetween(0, doc.content.size, "\n")` and client `flattenDocText`.
 */
export function flattenDocText(doc: PMNode): FlattenedDocText {
  const pieces: string[] = [];
  const segments: { offset: number; pos: number; isBreak: boolean }[] = [];
  let offset = 0;
  let first = true;
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (!first) {
        pieces.push("\n");
        segments.push({ offset, pos, isBreak: true });
        offset += 1;
      }
      first = false;
    } else if (node.isText && node.text) {
      pieces.push(node.text);
      segments.push({ offset, pos, isBreak: false });
      offset += node.text.length;
    }
  });
  return {
    text: pieces.join(""),
    posAtText(i: number): number | undefined {
      if (i < 0 || i >= offset) return undefined;
      let lo = 0;
      let hi = segments.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midSeg = segments[mid];
        if (midSeg && midSeg.offset <= i) lo = mid + 1;
        else hi = mid;
      }
      const seg = segments[lo - 1];
      if (!seg || seg.isBreak) return undefined;
      return seg.pos + (i - seg.offset);
    },
  };
}

function buildNormalizedView(text: string): {
  norm: string;
  origIndex: number[];
} {
  const chars: string[] = [];
  const origIndex: number[] = [];
  let inSpace = true; // trim leading whitespace
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (/\s/.test(ch)) {
      if (!inSpace) {
        chars.push(" ");
        origIndex.push(i);
        inSpace = true;
      }
    } else {
      chars.push(ch);
      origIndex.push(i);
      inSpace = false;
    }
  }
  if (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    origIndex.pop();
  }
  return { norm: chars.join(""), origIndex };
}

function canonicalContext(
  text: string,
  matchStart: number,
  matchEnd: number,
  prefix: string,
  suffix: string,
): { prefix: string; suffix: string } {
  const beforeExact =
    prefix.length > 0 &&
    prefix.length <= ANCHOR_LIMITS.context &&
    matchStart >= prefix.length &&
    text.slice(matchStart - prefix.length, matchStart) === prefix;
  const afterExact =
    suffix.length > 0 &&
    suffix.length <= ANCHOR_LIMITS.context &&
    text.slice(matchEnd, matchEnd + suffix.length) === suffix;

  const resolvedPrefix = beforeExact
    ? prefix
    : text.slice(
        snap(text, Math.max(0, matchStart - CONTEXT_CHARS), 1),
        matchStart,
      );
  const resolvedSuffix = afterExact
    ? suffix
    : text.slice(
        matchEnd,
        snap(text, Math.min(text.length, matchEnd + CONTEXT_CHARS), -1),
      );
  return { prefix: resolvedPrefix, suffix: resolvedSuffix };
}

/**
 * Locate `{ exact, prefix, suffix }` in a ProseMirror Doc, matching client
 * `findQuoteRange` scoring (Pass 1: exact substring; Pass 2: whitespace-
 * normalized fallback for cross-paragraph `\n\n` or CRLF quotes) and
 * returning canonical `exact`, `prefix`, and `suffix` context.
 */
export function findDocQuote(
  doc: PMNode,
  quote: DocQuoteInput,
  flattened?: FlattenedDocText,
): DocQuoteMatch | null {
  const exact = quote.exact;
  if (!exact || exact.length > ANCHOR_LIMITS.exact || !exact.trim()) {
    return null;
  }
  const prefix = quote.prefix ?? "";
  const suffix = quote.suffix ?? "";
  const { text, posAtText } = flattened ?? flattenDocText(doc);
  if (!text) return null;

  // Pass 1: exact substring match (parity with dashboard `findQuoteRange`,
  // plus a lower-weight normalized context tie-breaker for Markdown `\n\n`
  // prefixes/suffixes).
  {
    const normPrefix = prefix.replace(/\s+/g, " ").trim();
    const normSuffix = suffix.replace(/\s+/g, " ").trim();
    const maxScore = (prefix ? 4 : 0) + (suffix ? 4 : 0);
    let best: {
      idx: number;
      end: number;
      from: number;
      to: number;
      score: number;
    } | null = null;
    let searchFrom = 0;
    let matches = 0;
    while (
      searchFrom <= text.length - exact.length &&
      matches++ < MAX_QUOTE_CANDIDATES
    ) {
      const idx = text.indexOf(exact, searchFrom);
      if (idx === -1) break;
      searchFrom = idx + 1;
      const end = idx + exact.length;
      const from = posAtText(idx);
      const lastPos = posAtText(end - 1);
      if (from === undefined || lastPos === undefined) continue;
      const to = lastPos + 1;
      if (
        from >= to ||
        to > doc.content.size ||
        to - from > ANCHOR_LIMITS.exact * 2
      ) {
        continue;
      }
      let score = 0;
      if (prefix) {
        const before = text.slice(Math.max(0, idx - prefix.length), idx);
        if (before === prefix) score += 4;
        else if (before.endsWith(prefix.slice(-16))) score += 2;
        else if (normPrefix) {
          const wide = text
            .slice(Math.max(0, idx - prefix.length * 2 - 16), idx)
            .replace(/\s+/g, " ")
            .trimEnd();
          if (wide.endsWith(normPrefix)) score += 1;
        }
      }
      if (suffix) {
        const after = text.slice(end, end + suffix.length);
        if (after === suffix) score += 4;
        else if (after.startsWith(suffix.slice(0, 16))) score += 2;
        else if (normSuffix) {
          const wide = text
            .slice(end, end + suffix.length * 2 + 16)
            .replace(/\s+/g, " ")
            .trimStart();
          if (wide.startsWith(normSuffix)) score += 1;
        }
      }
      if (best === null || score > best.score) {
        if (doc.textBetween(from, to, "\n") !== exact) continue;
        best = { idx, end, from, to, score };
        if (score === maxScore) break;
      }
    }
    if (best !== null) {
      const ctx = canonicalContext(text, best.idx, best.end, prefix, suffix);
      return {
        from: best.from,
        to: best.to,
        exact,
        prefix: ctx.prefix,
        suffix: ctx.suffix,
      };
    }
  }

  // Pass 2: whitespace-normalized fallback (handles Markdown `\n\n` across
  // paragraphs, `\r\n`, and collapsed/trimmed whitespace) while returning the
  // doc's canonical `doc.textBetween(from, to, "\n")` as `exact`.
  const normQuote = exact.replace(/\s+/g, " ").trim();
  if (!normQuote) return null;
  const { norm, origIndex } = buildNormalizedView(text);
  if (!norm || normQuote.length > norm.length) return null;

  const normPrefix = prefix.replace(/\s+/g, " ").trim();
  const normSuffix = suffix.replace(/\s+/g, " ").trim();
  const maxScore = (normPrefix ? 2 : 0) + (normSuffix ? 2 : 0);

  let best: {
    origStart: number;
    origEnd: number;
    from: number;
    to: number;
    canonicalExact: string;
    score: number;
  } | null = null;
  let searchFrom = 0;
  let matches = 0;
  while (
    searchFrom <= norm.length - normQuote.length &&
    matches++ < MAX_QUOTE_CANDIDATES
  ) {
    const idx = norm.indexOf(normQuote, searchFrom);
    if (idx === -1) break;
    searchFrom = idx + 1;
    const end = idx + normQuote.length;
    const origStart = origIndex[idx];
    const origLast = origIndex[end - 1];
    if (origStart === undefined || origLast === undefined) continue;
    const from = posAtText(origStart);
    const lastPos = posAtText(origLast);
    if (from === undefined || lastPos === undefined) continue;
    const to = lastPos + 1;
    if (
      from >= to ||
      to > doc.content.size ||
      to - from > ANCHOR_LIMITS.exact * 2
    ) {
      continue;
    }
    let score = 0;
    if (normPrefix) {
      const before = norm
        .slice(Math.max(0, idx - normPrefix.length - 1), idx)
        .trimEnd();
      if (before.endsWith(normPrefix)) score += 2;
      else if (before.endsWith(normPrefix.slice(-16))) score += 1;
    }
    if (normSuffix) {
      const after = norm.slice(end, end + normSuffix.length + 1).trimStart();
      if (after.startsWith(normSuffix)) score += 2;
      else if (after.startsWith(normSuffix.slice(0, 16))) score += 1;
    }
    if (best === null || score > best.score) {
      const canonicalExact = doc.textBetween(from, to, "\n");
      if (!canonicalExact || canonicalExact.length > ANCHOR_LIMITS.exact) {
        continue;
      }
      best = {
        origStart,
        origEnd: origLast + 1,
        from,
        to,
        canonicalExact,
        score,
      };
      if (score === maxScore) break;
    }
  }
  if (best === null) return null;
  const ctx = canonicalContext(
    text,
    best.origStart,
    best.origEnd,
    prefix,
    suffix,
  );
  return {
    from: best.from,
    to: best.to,
    exact: best.canonicalExact,
    prefix: ctx.prefix,
    suffix: ctx.suffix,
  };
}

/**
 * Convert a ProseMirror position inside a textblock to a `Y.XmlText`-based
 * `Y.RelativePosition` (`tname === null`), never returning a block-level
 * fragment position that `resolvePosition(..., blocks = false)` rejects.
 */
function pmPosToTextRelPos(
  pmNode: PMNode,
  yParent: Y.XmlFragment | Y.XmlElement,
  contentStart: number,
  targetPos: number,
  assoc: 0 | -1,
): Y.RelativePosition | null {
  const yChildren = yParent.toArray();
  if (pmNode.isTextblock) {
    let pos = contentStart;
    for (const child of yChildren) {
      if (child instanceof Y.XmlText) {
        if (targetPos >= pos && targetPos <= pos + child.length) {
          const offset = targetPos - pos;
          // assoc = -1 attaches to the character before `offset` (requires offset > 0).
          const effectiveAssoc = assoc === -1 && offset > 0 ? -1 : 0;
          return Y.createRelativePositionFromTypeIndex(
            child,
            offset,
            effectiveAssoc,
          );
        }
        pos += child.length;
      } else if (child instanceof Y.XmlElement) {
        const pmChild = pmNode.nodeAt(pos - contentStart);
        if (!pmChild) return null;
        pos += pmChild.nodeSize;
      } else {
        return null;
      }
    }
    return null;
  }
  let pos = contentStart;
  let yi = 0;
  for (let i = 0; i < pmNode.childCount; i++) {
    const child = pmNode.child(i);
    while (yi < yChildren.length && !(yChildren[yi] instanceof Y.XmlElement)) {
      yi++;
    }
    const yChild = yChildren[yi];
    if (yChild instanceof Y.XmlElement) {
      yi++;
      if (
        !child.isLeaf &&
        targetPos > pos &&
        targetPos < pos + child.nodeSize
      ) {
        const hit = pmPosToTextRelPos(child, yChild, pos + 1, targetPos, assoc);
        if (hit) return hit;
      }
    }
    pos += child.nodeSize;
  }
  return null;
}

/**
 * Resolve a quote-only text anchor against a live Yjs/ProseMirror Doc and
 * stamp canonical `Y.RelativePosition`s (`from` right-associated at start,
 * `to` left-associated at end) plus canonical context.
 */
export function resolveDocQuoteAnchor(
  pm: PMNode,
  ydoc: Y.Doc,
  fragment: Y.XmlFragment,
  quote: DocQuoteInput,
  flattened?: FlattenedDocText,
): ResolvedDocQuote | null {
  const match = findDocQuote(pm, quote, flattened);
  if (!match) return null;
  const relFrom = pmPosToTextRelPos(pm, fragment, 0, match.from, 0);
  const relTo = pmPosToTextRelPos(pm, fragment, 0, match.to, -1);
  if (!relFrom || !relTo) return null;
  if (relFrom.tname !== null || relTo.tname !== null) return null;
  // Round-trip verify that both relative positions resolve to the exact range.
  const resolvedFrom = resolvePosition(pm, ydoc, fragment, relFrom);
  const resolvedTo = resolvePosition(pm, ydoc, fragment, relTo);
  if (resolvedFrom !== match.from || resolvedTo !== match.to) return null;
  const from = bytesToBase64(Y.encodeRelativePosition(relFrom));
  const to = bytesToBase64(Y.encodeRelativePosition(relTo));
  if (
    from.length < 4 ||
    from.length > 256 ||
    to.length < 4 ||
    to.length > 256
  ) {
    return null;
  }
  return {
    exact: match.exact,
    prefix: match.prefix,
    suffix: match.suffix,
    yjs: { from, to },
  };
}
