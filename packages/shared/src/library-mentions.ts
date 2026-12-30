// #6043: Single shared tokenizer, code masker, and auto-named handle filter
// used by BOTH server outbound routing and Library composer preview/selection.
import { HOSTED_AI_AGENT_NAME } from "./ai.js";

/** Maximum distinct peer agent targets a single Library message may route to. */
export const MAX_LIBRARY_MENTION_TARGETS = 5;

const ASSISTANT_LNAME = HOSTED_AI_AGENT_NAME.toLowerCase();

const FALLBACK_BUS_NAME = "agent";
const KIND_DEFAULT_NAMES: Readonly<Record<string, string>> = {
  antigravity: "agy",
  cyberstrike: "opencode",
};

/**
 * Canonical predicate for unnamed or harness-default bus agent handles.
 * Matches `isFallbackName` (packages/bus-protocol) + `isDefaultAgentName` (server)
 * so preview and server eligibility never diverge.
 */
export function isAutoNamedLibraryAgent(a: {
  name: string;
  kind?: string;
  unnamed?: boolean;
}): boolean {
  if (a.unnamed === true) return true;
  const lname = a.name.toLowerCase();
  const kind = (a.kind ?? "").toLowerCase();
  const kindDefault =
    kind && Object.hasOwn(KIND_DEFAULT_NAMES, kind)
      ? KIND_DEFAULT_NAMES[kind]
      : undefined;
  return (
    lname === FALLBACK_BUS_NAME ||
    /^agent(-\d+)*$/.test(lname) ||
    /^claude-\d+$/.test(lname) ||
    (kind !== "" &&
      (lname === kind ||
        lname.startsWith(`${kind}-`) ||
        (kindDefault !== undefined &&
          (lname === kindDefault || lname.startsWith(`${kindDefault}-`))) ||
        ((kind === "pi" || kind === "omp") &&
          /^(pi|omp)(-\d+)*$/.test(lname)) ||
        (kind === "codex" && /^codex(-\d+)*$/.test(lname)) ||
        ((kind === "kimi-work" ||
          kind === "kimi-code" ||
          kind === "gemini-cli") &&
          lname.startsWith(kind) &&
          /^(-\d+)+$/.test(lname.slice(kind.length))) ||
        (/^[a-z0-9_]+-\d+$/.test(lname) &&
          lname.slice(0, lname.lastIndexOf("-")) === kind)))
  );
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}([`~]+)[ \t]*$/;

/**
 * Masks fenced code blocks (both backtick and tilde fences, including unclosed
 * fences extending to EOF) and inline code spans (arbitrary N-backtick runs)
 * with same-length spaces while preserving line endings so character offsets
 * stay 1:1 with the source string.
 */
export function maskLibraryCodeSpans(text: string): string {
  if (!text.includes("`") && !text.includes("~")) return text;
  // Work in UTF-16 code units so indices match string.slice / selectionStart.
  const units = text.split("");

  // 1. Mask fenced code blocks line by line (handles unclosed fences to EOF).
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let lineStart = 0;
  while (lineStart < text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    const hasNl = lineEnd !== -1;
    if (!hasNl) lineEnd = text.length;
    const rawLine = text.slice(lineStart, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (fenceChar === null) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        const marker = m[1] ?? "";
        const info = m[2] ?? "";
        const ch = marker[0] as "`" | "~";
        // Per CommonMark, backtick fence info strings cannot contain backticks.
        if (ch === "~" || !info.includes("`")) {
          fenceChar = ch;
          fenceLen = marker.length;
          for (let k = lineStart; k < lineEnd; k++) {
            if (units[k] !== "\r") units[k] = " ";
          }
        }
      }
    } else {
      for (let k = lineStart; k < lineEnd; k++) {
        if (units[k] !== "\r") units[k] = " ";
      }
      const close = FENCE_CLOSE_RE.exec(line);
      if (close) {
        const marker = close[1] ?? "";
        if (marker[0] === fenceChar && marker.length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
    }
    lineStart = hasNl ? lineEnd + 1 : text.length;
  }

  // 2. Mask inline code spans (exact matching N-backtick runs) outside fences.
  let i = 0;
  while (i < units.length) {
    if (units[i] !== "`") {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < units.length && units[runEnd] === "`") runEnd += 1;
    const runLen = runEnd - i;

    let closeStart = -1;
    let j = runEnd;
    while (j < units.length) {
      if (units[j] !== "`") {
        j += 1;
        continue;
      }
      let end = j;
      while (end < units.length && units[end] === "`") end += 1;
      if (end - j === runLen) {
        closeStart = j;
        break;
      }
      j = end;
    }

    if (closeStart !== -1) {
      const closeEnd = closeStart + runLen;
      for (let k = i; k < closeEnd; k++) {
        if (units[k] !== "\n" && units[k] !== "\r") units[k] = " ";
      }
      i = closeEnd;
    } else {
      i = runEnd;
    }
  }

  return units.join("");
}

// Opening boundary before `@`: start of string, whitespace, or opening/CJK punctuation.
const BEFORE_MENTION_RE = /[\s([{"'‘“（【「『:;,，。！？、；：]/;
// Closing boundary after a mention token: end of string, whitespace, or closing/CJK punctuation.
const AFTER_MENTION_RE =
  /^(?:\.+)?(?=$|[\s)\]}"'’”.,!?:;，。！？、；：）】」』])/;
const QUOTED_DOUBLE_RE =
  /^"([^"\r\n]{1,64})"(?=$|[\s)\]}"'’”.,!?:;，。！？、；：）】」』])/;
const QUOTED_SINGLE_RE =
  /^'([^'\r\n]{1,64})'(?=$|[\s)\]}"'’”.,!?:;，。！？、；：）】」』])/;
const UNQUOTED_TOKEN_RE =
  /^([\p{L}\p{N}][\p{L}\p{N}._-]*)(?=$|[\s)\]}"'’”.,!?:;，。！？、；：）】」』])/u;

export type LibraryMentionToken = {
  kind: "quoted" | "unquoted";
  /** Character start index of `@` in the original string. */
  start: number;
  /** Exclusive character end index of the mention token in the original string. */
  end: number;
  /** Extracted name without `@` or surrounding quotes/trailing periods. */
  name: string;
  /** Remaining masked text after `@` (for longest-first multi-word matching). */
  rest: string;
  /** True when the extracted name is `@Assistant` (case-insensitive). */
  isAssistant: boolean;
};

function matchMultiWordCandidate(
  rest: string,
  candidates: readonly string[],
): string | null {
  const restLower = rest.toLowerCase();
  for (const cand of candidates) {
    if (rest.length < cand.length) continue;
    if (!restLower.startsWith(cand.toLowerCase())) continue;
    if (AFTER_MENTION_RE.test(rest.slice(cand.length))) return cand;
  }
  return null;
}

export type LibraryMentionCandidateRole = {
  name: string;
  autoName?: boolean;
};

export type LibraryMentionCandidateAgent = {
  name: string;
  kind?: string;
  unnamed?: boolean;
  handedOver?: boolean;
  pendingRole?: string;
  privateSessionName?: boolean;
};

/**
 * Returns the canonical longest-first multi-word candidate names used by BOTH
 * client preview and server routing when scanning unquoted `@Multi Word` mentions.
 *
 * Includes ALL non-auto-named explicit roles (live, away, AND vacant) and ALL
 * non-auto-named, non-hidden agents (live AND offline/away) so a vacant or
 * offline longer name like `@Product Ops` never partially matches a shorter
 * live prefix `@Product`.
 */
export function collectLibraryMultiWordCandidates(
  roles: readonly LibraryMentionCandidateRole[] | undefined,
  agents: readonly LibraryMentionCandidateAgent[] | undefined,
): string[] {
  const names = new Set<string>();
  for (const r of roles ?? []) {
    if (!r.autoName && r.name.includes(" ")) names.add(r.name);
  }
  for (const a of agents ?? []) {
    if (
      a.name.includes(" ") &&
      !isAutoNamedLibraryAgent(a) &&
      a.handedOver !== true &&
      a.pendingRole === undefined &&
      a.privateSessionName !== true
    ) {
      names.add(a.name);
    }
  }
  return [...names].sort((a, b) => b.length - a.length);
}

/**
 * Scans all `@mention` tokens in `text` (including `@Assistant` when
 * `includeAssistant` is true) with exact UTF-16 start/end character offsets.
 *
 * Pass `multiWordCandidates` (sorted longest-first or unsorted) so unquoted
 * multi-word roster names like `@OA Design` resolve to one exact span on BOTH
 * client preview and server routing.
 */
export function scanLibraryMentions(
  text: string,
  opts: {
    multiWordCandidates?: readonly string[];
    includeAssistant?: boolean;
    /** #6108: caller's own custom assistant handle (without `@`), treated as `isAssistant: true` alongside `@Assistant`. */
    assistantHandle?: string | null;
  } = {},
): LibraryMentionToken[] {
  if (!text.includes("@")) return [];
  const customAssistantLower = opts.assistantHandle
    ? opts.assistantHandle.trim().replace(/^@/, "").toLowerCase()
    : "";
  const isAssistantName = (name: string): boolean => {
    const lower = name.toLowerCase();
    return (
      lower === ASSISTANT_LNAME ||
      (customAssistantLower.length > 0 && lower === customAssistantLower)
    );
  };
  const masked = maskLibraryCodeSpans(text);
  const multiWord = opts.multiWordCandidates?.length
    ? [...new Set(opts.multiWordCandidates)]
        .filter((n) => n.includes(" "))
        .sort((a, b) => b.length - a.length)
    : [];

  const out: LibraryMentionToken[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== "@") continue;
    if (i > 0 && !BEFORE_MENTION_RE.test(masked[i - 1] ?? "")) continue;
    const rest = masked.slice(i + 1);

    const quoted = QUOTED_DOUBLE_RE.exec(rest) ?? QUOTED_SINGLE_RE.exec(rest);
    if (quoted) {
      const start = i;
      const name = (quoted[1] ?? "").trim();
      const end = start + 1 + quoted[0].length;
      i = end - 1;
      if (!name) continue;
      const isAssistant = isAssistantName(name);
      if (isAssistant && !opts.includeAssistant) continue;
      out.push({ kind: "quoted", start, end, name, rest, isAssistant });
      continue;
    }

    if (multiWord.length > 0) {
      const multi = matchMultiWordCandidate(rest, multiWord);
      if (multi) {
        const end = i + 1 + multi.length;
        const isAssistant = isAssistantName(multi);
        if (!isAssistant || opts.includeAssistant) {
          out.push({
            kind: "unquoted",
            start: i,
            end,
            name: multi,
            rest,
            isAssistant,
          });
        }
        i = end - 1;
        continue;
      }
    }

    const tokenMatch = UNQUOTED_TOKEN_RE.exec(rest);
    if (!tokenMatch) continue;
    const rawToken = tokenMatch[1] ?? "";
    const name = rawToken.replace(/\.+$/, "");
    const start = i;
    const end = start + 1 + name.length;
    i = start + rawToken.length;
    if (!name) continue;
    const isAssistant = isAssistantName(name);
    if (isAssistant && !opts.includeAssistant) continue;
    out.push({ kind: "unquoted", start, end, name, rest, isAssistant });
  }
  return out;
}

/**
 * Atomic backspace helper matching the shared Library mention scanner:
 * when the caret sits right at the end of a matched mention (or one trailing
 * space after it), returns the exact `[start, end)` range to remove in one stroke.
 */
export function libraryAtomicBackspace(
  text: string,
  selStart: number,
  selEnd: number,
  matchedSpans: readonly { start: number; end: number }[],
): { start: number; end: number } | null {
  if (selStart !== selEnd || selStart <= 0) return null;
  for (const s of matchedSpans) {
    if (selStart === s.end) return { start: s.start, end: s.end };
    if (selStart === s.end + 1 && text[s.end] === " ") {
      return { start: s.start, end: s.end + 1 };
    }
  }
  return null;
}
