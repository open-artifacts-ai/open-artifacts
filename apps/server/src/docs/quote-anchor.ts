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

/** True when `i` sits in the middle of a UTF-16 surrogate pair in `text`. */
function splitsSurrogate(text: string, i: number): boolean {
  if (i <= 0 || i >= text.length) return false;
  const low = text.charCodeAt(i);
  const high = text.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
}

/** True when `s` contains any unpaired high or low UTF-16 surrogate code unit. */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Moves an offset off the middle of a UTF-16 surrogate pair toward `dir`. */
function snap(text: string, i: number, dir: 1 | -1): number {
  return splitsSurrogate(text, i) ? i + dir : i;
}

function tail16(s: string): string {
  return s.slice(snap(s, Math.max(0, s.length - 16), 1));
}

function head16(s: string): string {
  return s.slice(0, snap(s, Math.min(s.length, 16), -1));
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
    !hasLoneSurrogate(prefix) &&
    matchStart >= prefix.length &&
    !splitsSurrogate(text, matchStart - prefix.length) &&
    text.slice(matchStart - prefix.length, matchStart) === prefix;
  const afterExact =
    suffix.length > 0 &&
    suffix.length <= ANCHOR_LIMITS.context &&
    !hasLoneSurrogate(suffix) &&
    matchEnd + suffix.length <= text.length &&
    !splitsSurrogate(text, matchEnd + suffix.length) &&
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

function matchesWsBoundary(
  text: string,
  boundaryIdx: number,
  wantsNewline: boolean,
): boolean {
  if (boundaryIdx < 0 || boundaryIdx >= text.length) return false;
  const ch = text.charAt(boundaryIdx);
  return wantsNewline ? ch === "\n" : /\s/.test(ch);
}

/**
 * Locate `{ exact, prefix, suffix }` in a ProseMirror Doc, matching client
 * `findQuoteRange` scoring (Pass 1: exact substring; Pass 2: whitespace-
 * normalized fallback for cross-paragraph `\n\n` or CRLF quotes) and
 * returning canonical `exact`, `prefix`, and `suffix` context.
 *
 * Rejects malformed lone-surrogate `exact` quotes, never splits UTF-16
 * surrogate boundaries, preserves whitespace-only context constraints, uses
 * bounded direct contextual searches before bare scans, and refuses unresolved
 * truncated scans rather than silently stamping an unrelated earlier match.
 */
export function findDocQuote(
  doc: PMNode,
  quote: DocQuoteInput,
  flattened?: FlattenedDocText,
): DocQuoteMatch | null {
  const exact = quote.exact;
  if (
    !exact ||
    exact.length > ANCHOR_LIMITS.exact ||
    !exact.trim() ||
    hasLoneSurrogate(exact)
  ) {
    return null;
  }
  const rawPrefix = quote.prefix ?? "";
  const rawSuffix = quote.suffix ?? "";
  const hasPrefix = rawPrefix.length > 0;
  const hasSuffix = rawSuffix.length > 0;
  const prefix = hasLoneSurrogate(rawPrefix) ? "" : rawPrefix;
  const suffix = hasLoneSurrogate(rawSuffix) ? "" : rawSuffix;
  const normPrefix = prefix.replace(/\s+/g, " ").trim();
  const normSuffix = suffix.replace(/\s+/g, " ").trim();
  const wsOnlyPrefix = prefix.length > 0 && normPrefix === "";
  const wsOnlySuffix = suffix.length > 0 && normSuffix === "";
  const prefixWantsNewline = wsOnlyPrefix && prefix.includes("\n");
  const suffixWantsNewline = wsOnlySuffix && suffix.includes("\n");
  const prefixCollapse = wsOnlyPrefix ? (prefixWantsNewline ? "\n" : " ") : "";
  const suffixCollapse = wsOnlySuffix ? (suffixWantsNewline ? "\n" : " ") : "";

  const { text, posAtText } = flattened ?? flattenDocText(doc);
  if (!text) return null;

  // Pass 1: exact substring match (parity with dashboard `findQuoteRange`,
  // plus direct contextual needle searches — including collapsed separator
  // lookups for whitespace-only `\n\n` / space contexts — and a lower-weight
  // normalized context tie-breaker for Markdown `\n\n` prefixes/suffixes).
  {
    const prefixTail = prefix && !wsOnlyPrefix ? tail16(prefix) : "";
    const suffixHead = suffix && !wsOnlySuffix ? head16(suffix) : "";
    const maxScore = (hasPrefix ? 4 : 0) + (hasSuffix ? 4 : 0);

    type ExactCandidate = {
      idx: number;
      end: number;
      from: number;
      to: number;
      preScore: number;
      sufScore: number;
      score: number;
    };
    const state: { best: ExactCandidate | null } = { best: null };

    const consider = (idx: number): boolean => {
      const end = idx + exact.length;
      if (splitsSurrogate(text, idx) || splitsSurrogate(text, end)) {
        return false;
      }
      const from = posAtText(idx);
      const lastPos = posAtText(end - 1);
      if (from === undefined || lastPos === undefined) return false;
      const to = lastPos + 1;
      if (
        from >= to ||
        to > doc.content.size ||
        to - from > ANCHOR_LIMITS.exact * 2
      ) {
        return false;
      }
      let preScore = 0;
      if (prefix) {
        const before = text.slice(Math.max(0, idx - prefix.length), idx);
        if (before === prefix) preScore = 4;
        else if (wsOnlyPrefix) {
          if (matchesWsBoundary(text, idx - 1, prefixWantsNewline)) {
            preScore = 3;
          }
        } else if (prefixTail && before.endsWith(prefixTail)) {
          preScore = 2;
        } else if (normPrefix) {
          const wide = text
            .slice(Math.max(0, idx - prefix.length * 2 - 16), idx)
            .replace(/\s+/g, " ")
            .trimEnd();
          if (wide.endsWith(normPrefix)) preScore = 1;
        }
      }
      let sufScore = 0;
      if (suffix) {
        const after = text.slice(end, end + suffix.length);
        if (after === suffix) sufScore = 4;
        else if (wsOnlySuffix) {
          if (matchesWsBoundary(text, end, suffixWantsNewline)) {
            sufScore = 3;
          }
        } else if (suffixHead && after.startsWith(suffixHead)) {
          sufScore = 2;
        } else if (normSuffix) {
          const wide = text
            .slice(end, end + suffix.length * 2 + 16)
            .replace(/\s+/g, " ")
            .trimStart();
          if (wide.startsWith(normSuffix)) sufScore = 1;
        }
      }
      const score = preScore + sufScore;
      if (state.best === null || score > state.best.score) {
        if (doc.textBetween(from, to, "\n") !== exact) return false;
        state.best = { idx, end, from, to, preScore, sufScore, score };
      }
      return state.best !== null && state.best.score === maxScore;
    };

    const scanNeedle = (needle: string, quoteOffset: number): boolean => {
      if (!needle || needle.length > text.length) return false;
      let searchFrom = 0;
      let matches = 0;
      while (
        searchFrom <= text.length - needle.length &&
        matches < MAX_QUOTE_CANDIDATES
      ) {
        const hit = text.indexOf(needle, searchFrom);
        if (hit === -1) return false;
        matches++;
        searchFrom = hit + 1;
        if (consider(hit + quoteOffset)) return false;
      }
      return (
        matches >= MAX_QUOTE_CANDIDATES && text.indexOf(needle, searchFrom) >= 0
      );
    };

    // Direct contextual lookups locate exact matches past MAX_QUOTE_CANDIDATES
    // repeated bare `exact` occurrences in O(1) bounded work.
    let literalTruncated = false;
    if (prefix && suffix) {
      literalTruncated ||= scanNeedle(prefix + exact + suffix, prefix.length);
    }
    if ((state.best === null || state.best.score < maxScore) && prefix) {
      literalTruncated ||= scanNeedle(prefix + exact, prefix.length);
    }
    if ((state.best === null || state.best.score < maxScore) && suffix) {
      literalTruncated ||= scanNeedle(exact + suffix, 0);
    }

    // Collapsed-separator direct lookups for whitespace-only contexts (e.g.
    // Markdown `\n\n` matching ProseMirror `\n`, or spaces matching `" "`).
    if (
      (wsOnlyPrefix || wsOnlySuffix) &&
      (state.best === null || state.best.score < maxScore)
    ) {
      const pNeedle = wsOnlyPrefix ? prefixCollapse : prefix;
      const sNeedle = wsOnlySuffix ? suffixCollapse : suffix;
      if (pNeedle && sNeedle) {
        scanNeedle(pNeedle + exact + sNeedle, pNeedle.length);
      }
      if ((state.best === null || state.best.score < maxScore) && pNeedle) {
        scanNeedle(pNeedle + exact, pNeedle.length);
      }
      if ((state.best === null || state.best.score < maxScore) && sNeedle) {
        scanNeedle(exact + sNeedle, 0);
      }
    }

    const strongCollapsedMatch =
      (wsOnlyPrefix || wsOnlySuffix) &&
      !literalTruncated &&
      state.best !== null &&
      (!hasPrefix || state.best.preScore >= 3) &&
      (!hasSuffix || state.best.sufScore >= 3);

    let truncated = false;
    if (
      !strongCollapsedMatch &&
      (state.best === null || state.best.score < maxScore)
    ) {
      truncated = scanNeedle(exact, 0);
    }
    if (
      state.best !== null &&
      (!truncated || strongCollapsedMatch || state.best.score === maxScore)
    ) {
      const hit = state.best;
      const ctx = canonicalContext(text, hit.idx, hit.end, prefix, suffix);
      return {
        from: hit.from,
        to: hit.to,
        exact,
        prefix: ctx.prefix,
        suffix: ctx.suffix,
      };
    }
  }

  // Pass 2: whitespace-normalized fallback (handles Markdown `\n\n` across
  // paragraphs, `\r\n`, and collapsed/trimmed whitespace) while returning the
  // doc's canonical `doc.textBetween(from, to, "\n")` as `exact`. Non-empty
  // contexts (including whitespace-only or malformed ones) always remain part
  // of `maxScore` so a truncated scan can never silently pick occurrence #1.
  const normQuote = exact.replace(/\s+/g, " ").trim();
  if (!normQuote) return null;
  const { norm, origIndex } = buildNormalizedView(text);
  if (!norm || normQuote.length > norm.length) return null;

  const normPrefixTail = normPrefix ? tail16(normPrefix) : "";
  const normSuffixHead = normSuffix ? head16(normSuffix) : "";
  const maxScore = (hasPrefix ? 2 : 0) + (hasSuffix ? 2 : 0);

  type NormCandidate = {
    origStart: number;
    origEnd: number;
    from: number;
    to: number;
    canonicalExact: string;
    score: number;
  };
  const state: { best: NormCandidate | null } = { best: null };

  const considerNorm = (idx: number): boolean => {
    const end = idx + normQuote.length;
    const origStart = origIndex[idx];
    const origLast = origIndex[end - 1];
    if (origStart === undefined || origLast === undefined) return false;
    const origEnd = origLast + 1;
    if (splitsSurrogate(text, origStart) || splitsSurrogate(text, origEnd)) {
      return false;
    }
    const from = posAtText(origStart);
    const lastPos = posAtText(origLast);
    if (from === undefined || lastPos === undefined) return false;
    const to = lastPos + 1;
    if (
      from >= to ||
      to > doc.content.size ||
      to - from > ANCHOR_LIMITS.exact * 2
    ) {
      return false;
    }
    let score = 0;
    if (wsOnlyPrefix) {
      if (matchesWsBoundary(text, origStart - 1, prefixWantsNewline)) {
        score += 2;
      }
    } else if (normPrefix) {
      const before = norm
        .slice(Math.max(0, idx - normPrefix.length - 1), idx)
        .trimEnd();
      if (before.endsWith(normPrefix)) score += 2;
      else if (normPrefixTail && before.endsWith(normPrefixTail)) score += 1;
    }
    if (wsOnlySuffix) {
      if (matchesWsBoundary(text, origEnd, suffixWantsNewline)) {
        score += 2;
      }
    } else if (normSuffix) {
      const after = norm.slice(end, end + normSuffix.length + 1).trimStart();
      if (after.startsWith(normSuffix)) score += 2;
      else if (normSuffixHead && after.startsWith(normSuffixHead)) score += 1;
    }
    if (state.best === null || score > state.best.score) {
      const canonicalExact = doc.textBetween(from, to, "\n");
      if (
        !canonicalExact ||
        canonicalExact.length > ANCHOR_LIMITS.exact ||
        hasLoneSurrogate(canonicalExact)
      ) {
        return false;
      }
      state.best = {
        origStart,
        origEnd,
        from,
        to,
        canonicalExact,
        score,
      };
    }
    return state.best !== null && state.best.score === maxScore;
  };

  const scanNormNeedle = (needle: string, quoteOffset: number): boolean => {
    if (!needle || needle.length > norm.length) return false;
    let searchFrom = 0;
    let matches = 0;
    while (
      searchFrom <= norm.length - needle.length &&
      matches < MAX_QUOTE_CANDIDATES
    ) {
      const hit = norm.indexOf(needle, searchFrom);
      if (hit === -1) return false;
      matches++;
      searchFrom = hit + 1;
      if (considerNorm(hit + quoteOffset)) return false;
    }
    return (
      matches >= MAX_QUOTE_CANDIDATES && norm.indexOf(needle, searchFrom) >= 0
    );
  };

  // Direct contextual normalized lookups (including space-separator tokens
  // for whitespace-only prefix/suffix contexts).
  const preTokens = wsOnlyPrefix
    ? [" "]
    : normPrefix
      ? [`${normPrefix} `, normPrefix]
      : [];
  const sufTokens = wsOnlySuffix
    ? [" "]
    : normSuffix
      ? [` ${normSuffix}`, normSuffix]
      : [];

  if (preTokens.length > 0 && sufTokens.length > 0) {
    for (const pre of preTokens) {
      for (const suf of sufTokens) {
        if (state.best !== null && state.best.score === maxScore) break;
        scanNormNeedle(pre + normQuote + suf, pre.length);
      }
    }
  }
  if (
    (state.best === null || state.best.score < maxScore) &&
    preTokens.length > 0
  ) {
    for (const pre of preTokens) {
      if (state.best !== null && state.best.score === maxScore) break;
      scanNormNeedle(pre + normQuote, pre.length);
    }
  }
  if (
    (state.best === null || state.best.score < maxScore) &&
    sufTokens.length > 0
  ) {
    for (const suf of sufTokens) {
      if (state.best !== null && state.best.score === maxScore) break;
      scanNormNeedle(normQuote + suf, 0);
    }
  }
  let truncated = false;
  if (state.best === null || state.best.score < maxScore) {
    truncated = scanNormNeedle(normQuote, 0);
  }
  if (state.best === null || (truncated && state.best.score < maxScore))
    return null;
  const hit = state.best;
  const ctx = canonicalContext(
    text,
    hit.origStart,
    hit.origEnd,
    prefix,
    suffix,
  );
  return {
    from: hit.from,
    to: hit.to,
    exact: hit.canonicalExact,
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
