import { z } from "zod";
import { CommentAuthorSchema } from "./comments.js";
import { DecisionWasSchema } from "./decisions.js";
import { InboxItemSchema } from "./inbox.js";

/** Maximum accepted raw query length (characters) before deterministic truncation (#4145). */
export const INBOX_QUERY_MAX_LENGTH = 500;
/** Maximum accepted parsed tokens before deterministic truncation (#4145). */
export const INBOX_QUERY_MAX_TOKENS = 20;
/** Default page size for GET /api/v1/inbox/search (Q2: 25/page). */
export const INBOX_SEARCH_DEFAULT_LIMIT = 25;
/** Maximum page size for GET /api/v1/inbox/search. */
export const INBOX_SEARCH_MAX_LIMIT = 100;
/** Maximum page number for GET /api/v1/inbox/search. */
export const INBOX_SEARCH_MAX_PAGE = 100;
/** Maximum facet matches returned by GET /api/v1/inbox/facets. */
export const INBOX_FACETS_LIMIT = 10;
/** Stale ask threshold in days for Q4 split_live_away. */
export const INBOX_STALE_DAYS = 7;

export const INBOX_QUERY_IS_VALUES = [
  "unread",
  "read",
  "open",
  "decided",
  "changed",
  "snoozed",
  "done",
  "waiting",
  "approval",
] as const;
export const InboxQueryIsValueSchema = z.enum(INBOX_QUERY_IS_VALUES);
export type InboxQueryIsValue = z.infer<typeof InboxQueryIsValueSchema>;

export const INBOX_QUERY_TYPE_VALUES = [
  "ask",
  "mention",
  "reply",
  "share",
  "role",
  "request",
  "comment",
] as const;
export const InboxQueryTypeValueSchema = z.enum(INBOX_QUERY_TYPE_VALUES);
export type InboxQueryTypeValue = z.infer<typeof InboxQueryTypeValueSchema>;

export const INBOX_QUERY_QUALIFIERS = [
  "is",
  "type",
  "from",
  "agent",
  "page",
  "folder",
  "project",
  "updated",
  "before",
  "after",
] as const;
export const InboxQueryQualifierSchema = z.enum(INBOX_QUERY_QUALIFIERS);
export type InboxQueryQualifier = z.infer<typeof InboxQueryQualifierSchema>;

const QUALIFIER_ALIASES: Readonly<Record<string, InboxQueryQualifier>> = {
  is: "is",
  type: "type",
  reason: "type",
  from: "from",
  author: "from",
  agent: "agent",
  page: "page",
  artifact: "page",
  folder: "folder",
  project: "project",
  ns: "project",
  namespace: "project",
  repo: "project",
  updated: "updated",
  before: "before",
  after: "after",
};

/** Known harness product/alias -> canonical lowercase harness key. */
const HARNESS_ALIASES: Readonly<Record<string, string>> = {
  "claude-code": "claude-code",
  "claude code": "claude-code",
  claude: "claude-code",
  antigravity: "antigravity",
  agy: "antigravity",
  codex: "codex",
  "codex cli": "codex",
  t3code: "t3code",
  "t3-code": "t3code",
  "t3 code": "t3code",
  freehand: "freehand",
  "kimi work": "kimi-work",
  "kimi code": "kimi-code",
  kimicode: "kimi-code",
  "gemini cli": "gemini-cli",
  pi: "pi",
  opencode: "opencode",
  "open code": "opencode",
  omp: "omp",
  "oh-my-pi": "omp",
  hermes: "hermes",
  openclaw: "openclaw",
  cyberstrike: "cyberstrike",
};

const AGENT_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Normalize a harness product name or user token to a canonical lowercase harness slug. */
export function normalizeInboxHarness(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return HARNESS_ALIASES[cleaned] ?? cleaned;
}

export const INBOX_QUERY_WARNING_CODES = [
  "query_too_long",
  "too_many_tokens",
  "unterminated_quote",
  "unknown_qualifier",
  "empty_qualifier_value",
  "invalid_qualifier_value",
  "invalid_date",
] as const;
export const InboxQueryWarningCodeSchema = z.enum(INBOX_QUERY_WARNING_CODES);
export type InboxQueryWarningCode = z.infer<typeof InboxQueryWarningCodeSchema>;

export const InboxQueryWarningSchema = z.object({
  code: InboxQueryWarningCodeSchema,
  message: z.string(),
  token: z.string().optional(),
});
export type InboxQueryWarning = z.infer<typeof InboxQueryWarningSchema>;

export const InboxDateValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("relative"),
    unit: z.enum(["today", "yesterday", "h", "d", "w"]),
    amount: z.number().int().min(0),
    raw: z.string(),
  }),
  z.object({
    kind: z.literal("date"),
    date: z.string(),
    raw: z.string(),
  }),
  z.object({
    kind: z.literal("datetime"),
    iso: z.string(),
    raw: z.string(),
  }),
]);
export type InboxDateValue = z.infer<typeof InboxDateValueSchema>;

export const InboxDateFilterSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("single"),
    value: InboxDateValueSchema,
    raw: z.string(),
  }),
  z.object({
    kind: z.literal("compare"),
    op: z.enum([">=", ">", "<=", "<"]),
    value: InboxDateValueSchema,
    raw: z.string(),
  }),
  z.object({
    kind: z.literal("range"),
    from: InboxDateValueSchema.nullable(),
    to: InboxDateValueSchema.nullable(),
    raw: z.string(),
  }),
]);
export type InboxDateFilter = z.infer<typeof InboxDateFilterSchema>;

export const InboxQueryTokenSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("qualifier"),
    qualifier: InboxQueryQualifierSchema,
    value: z.string(),
    negated: z.boolean(),
    raw: z.string(),
  }),
  z.object({
    kind: z.literal("text"),
    value: z.string(),
    negated: z.boolean(),
    quoted: z.boolean(),
    raw: z.string(),
  }),
]);
export type InboxQueryToken = z.infer<typeof InboxQueryTokenSchema>;

export const ParsedInboxFiltersSchema = z.object({
  is: z.array(InboxQueryIsValueSchema),
  notIs: z.array(InboxQueryIsValueSchema),
  type: z.array(InboxQueryTypeValueSchema),
  notType: z.array(InboxQueryTypeValueSchema),
  from: z.array(z.string()),
  notFrom: z.array(z.string()),
  agent: z.array(z.string()),
  notAgent: z.array(z.string()),
  page: z.array(z.string()),
  notPage: z.array(z.string()),
  folder: z.array(z.string()),
  notFolder: z.array(z.string()),
  project: z.array(z.string()),
  notProject: z.array(z.string()),
  updated: z.array(InboxDateFilterSchema),
  notUpdated: z.array(InboxDateFilterSchema),
  before: z.array(InboxDateValueSchema),
  notBefore: z.array(InboxDateValueSchema),
  after: z.array(InboxDateValueSchema),
  notAfter: z.array(InboxDateValueSchema),
  text: z.array(z.string()),
  notText: z.array(z.string()),
});
export type ParsedInboxFilters = z.infer<typeof ParsedInboxFiltersSchema>;

export const ParsedInboxQuerySchema = z.object({
  raw: z.string(),
  canonical: z.string(),
  tokens: z.array(InboxQueryTokenSchema),
  filters: ParsedInboxFiltersSchema,
  warnings: z.array(InboxQueryWarningSchema),
  truncated: z.boolean(),
});
export type ParsedInboxQuery = z.infer<typeof ParsedInboxQuerySchema>;

// --------------------------------------------------------------- date parsing

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/i;
const RELATIVE_RE = /^(\d+)([hdw])$/i;

const RELATIVE_MAX: Readonly<Record<"h" | "d" | "w", number>> = {
  h: 87_600, // 10 years
  d: 3_650,
  w: 520,
};

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (y < 1970 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function parseDateValue(rawInput: string): InboxDateValue | null {
  const v = rawInput.trim();
  if (!v) return null;
  const lower = v.toLowerCase();
  if (lower === "today") {
    return { kind: "relative", unit: "today", amount: 0, raw: "today" };
  }
  if (lower === "yesterday") {
    return { kind: "relative", unit: "yesterday", amount: 1, raw: "yesterday" };
  }
  const rel = RELATIVE_RE.exec(lower);
  if (rel) {
    const amount = Number.parseInt(rel[1] ?? "", 10);
    const unit = (rel[2] ?? "").toLowerCase() as "h" | "d" | "w";
    if (!Number.isFinite(amount) || amount < 1 || amount > RELATIVE_MAX[unit]) {
      return null;
    }
    return { kind: "relative", unit, amount, raw: `${amount}${unit}` };
  }
  const dateMatch = ISO_DATE_RE.exec(v);
  if (dateMatch) {
    const y = Number.parseInt(dateMatch[1] ?? "", 10);
    const m = Number.parseInt(dateMatch[2] ?? "", 10);
    const d = Number.parseInt(dateMatch[3] ?? "", 10);
    if (!isValidCalendarDate(y, m, d)) return null;
    return { kind: "date", date: v, raw: v };
  }
  const dtMatch = ISO_DATETIME_RE.exec(v);
  if (dtMatch) {
    const y = Number.parseInt(dtMatch[1] ?? "", 10);
    const m = Number.parseInt(dtMatch[2] ?? "", 10);
    const d = Number.parseInt(dtMatch[3] ?? "", 10);
    if (!isValidCalendarDate(y, m, d)) return null;
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) return null;
    const iso = new Date(ms).toISOString();
    return { kind: "datetime", iso, raw: iso };
  }
  return null;
}

function fixedStartMs(v: InboxDateValue): number | null {
  if (v.kind === "date") return Date.parse(`${v.date}T00:00:00.000Z`);
  if (v.kind === "datetime") return Date.parse(v.iso);
  return null;
}

function fixedEndMs(v: InboxDateValue): number | null {
  if (v.kind === "date") return Date.parse(`${v.date}T23:59:59.999Z`);
  if (v.kind === "datetime") return Date.parse(v.iso);
  return null;
}

function parseDateFilter(rawInput: string): InboxDateFilter | null {
  const v = rawInput.trim();
  if (!v) return null;

  const rangeIdx = v.indexOf("..");
  if (rangeIdx !== -1) {
    // Reject multiple ".." separators.
    if (v.indexOf("..", rangeIdx + 2) !== -1) return null;
    const leftRaw = v.slice(0, rangeIdx).trim();
    const rightRaw = v.slice(rangeIdx + 2).trim();
    if (!leftRaw || !rightRaw) return null;
    if (leftRaw === "*" && rightRaw === "*") return null;
    const from = leftRaw === "*" ? null : parseDateValue(leftRaw);
    const to = rightRaw === "*" ? null : parseDateValue(rightRaw);
    if (leftRaw !== "*" && !from) return null;
    if (rightRaw !== "*" && !to) return null;
    if (from && to) {
      const fMs = fixedStartMs(from);
      const tMs = fixedEndMs(to);
      if (fMs !== null && tMs !== null && fMs > tMs) return null;
    }
    return {
      kind: "range",
      from,
      to,
      raw: `${from ? from.raw : "*"}..${to ? to.raw : "*"}`,
    };
  }

  for (const op of [">=", "<=", ">", "<"] as const) {
    if (v.startsWith(op)) {
      const val = parseDateValue(v.slice(op.length));
      if (!val) return null;
      return { kind: "compare", op, value: val, raw: `${op}${val.raw}` };
    }
  }

  const single = parseDateValue(v);
  if (!single) return null;
  return { kind: "single", value: single, raw: single.raw };
}

export type ResolvedDateBounds = {
  startMs?: number;
  startInclusive?: boolean;
  endMs?: number;
  endInclusive?: boolean;
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Resolve an `InboxDateValue` to its `[startMs, endMs]` window at `nowMs`. */
export function resolveInboxDateValue(
  v: InboxDateValue,
  nowMs: number,
): { startMs: number; endMs: number; pointMs: number } {
  if (v.kind === "date") {
    const startMs = Date.parse(`${v.date}T00:00:00.000Z`);
    const endMs = Date.parse(`${v.date}T23:59:59.999Z`);
    return { startMs, endMs, pointMs: startMs };
  }
  if (v.kind === "datetime") {
    const ms = Date.parse(v.iso);
    return { startMs: ms, endMs: ms, pointMs: ms };
  }
  if (v.unit === "today") {
    const startMs = startOfUtcDay(nowMs);
    return { startMs, endMs: startMs + DAY_MS - 1, pointMs: startMs };
  }
  if (v.unit === "yesterday") {
    const todayStart = startOfUtcDay(nowMs);
    const startMs = todayStart - DAY_MS;
    return { startMs, endMs: todayStart - 1, pointMs: startMs };
  }
  const delta =
    v.unit === "h"
      ? v.amount * HOUR_MS
      : v.unit === "d"
        ? v.amount * DAY_MS
        : v.amount * 7 * DAY_MS;
  const startMs = nowMs - delta;
  return { startMs, endMs: nowMs, pointMs: startMs };
}

function isRelativeDuration(v: InboxDateValue): boolean {
  return (
    v.kind === "relative" &&
    (v.unit === "h" || v.unit === "d" || v.unit === "w")
  );
}

/** Resolve an `updated:` filter into concrete millisecond bounds at `nowMs`. */
export function resolveInboxDateFilter(
  f: InboxDateFilter,
  nowMs: number,
): ResolvedDateBounds {
  if (f.kind === "single") {
    const r = resolveInboxDateValue(f.value, nowMs);
    if (f.value.kind === "relative") {
      if (f.value.unit === "yesterday") {
        return {
          startMs: r.startMs,
          startInclusive: true,
          endMs: r.endMs,
          endInclusive: true,
        };
      }
      // `updated:today`, `updated:24h`, `updated:7d` mean within that recent window.
      return { startMs: r.startMs, startInclusive: true };
    }
    return {
      startMs: r.startMs,
      startInclusive: true,
      endMs: r.endMs,
      endInclusive: true,
    };
  }
  if (f.kind === "compare") {
    const r = resolveInboxDateValue(f.value, nowMs);
    const pointOnly =
      isRelativeDuration(f.value) || f.value.kind === "datetime";
    switch (f.op) {
      case ">=":
        return { startMs: r.startMs, startInclusive: true };
      case ">":
        return {
          startMs: pointOnly ? r.pointMs : r.endMs,
          startInclusive: false,
        };
      case "<=":
        return {
          endMs: isRelativeDuration(f.value) ? r.pointMs : r.endMs,
          endInclusive: true,
        };
      case "<":
        return { endMs: r.startMs, endInclusive: false };
    }
  }
  // range
  const bounds: ResolvedDateBounds = {};
  if (f.from) {
    bounds.startMs = resolveInboxDateValue(f.from, nowMs).startMs;
    bounds.startInclusive = true;
  }
  if (f.to) {
    const rTo = resolveInboxDateValue(f.to, nowMs);
    bounds.endMs = isRelativeDuration(f.to) ? rTo.pointMs : rTo.endMs;
    bounds.endInclusive = true;
  }
  return bounds;
}

/** Test whether timestamp `atMs` satisfies `bounds`. */
export function matchesDateBounds(
  atMs: number,
  bounds: ResolvedDateBounds,
): boolean {
  if (!Number.isFinite(atMs)) return false;
  if (bounds.startMs !== undefined) {
    if (bounds.startInclusive !== false) {
      if (atMs < bounds.startMs) return false;
    } else if (atMs <= bounds.startMs) {
      return false;
    }
  }
  if (bounds.endMs !== undefined) {
    if (bounds.endInclusive !== false) {
      if (atMs > bounds.endMs) return false;
    } else if (atMs >= bounds.endMs) {
      return false;
    }
  }
  return true;
}

// --------------------------------------------------------------- tokenizer

type RawToken = {
  raw: string;
  negated: boolean;
  qualifier?: string;
  value: string;
  quoted: boolean;
  unterminated: boolean;
};

function sanitizeRaw(input: string): { text: string; truncated: boolean } {
  // Replace ASCII control characters (except spaces) cleanly.
  const cleaned = input
    .replace(/[\r\n\t]+/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char stripping for safe query parsing
    .replace(/[\u0000-\u001f\u007f]/g, "");
  if (cleaned.length <= INBOX_QUERY_MAX_LENGTH) {
    return { text: cleaned, truncated: false };
  }
  let end = INBOX_QUERY_MAX_LENGTH;
  // Avoid splitting a UTF-16 surrogate pair at the boundary.
  const last = cleaned.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: cleaned.slice(0, end), truncated: true };
}

function readQuoted(
  s: string,
  start: number,
): { value: string; next: number; unterminated: boolean } {
  const quote = s[start];
  let i = start + 1;
  let out = "";
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) {
      const nextCh = s[i + 1];
      if (nextCh === quote || nextCh === "\\") {
        out += nextCh;
        i += 2;
        continue;
      }
    }
    if (ch === quote) {
      return { value: out, next: i + 1, unterminated: false };
    }
    out += ch;
    i += 1;
  }
  return { value: out, next: i, unterminated: true };
}

const QUALIFIER_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

function tokenize(input: string): RawToken[] {
  const out: RawToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    while (i < n && input[i] === " ") i += 1;
    if (i >= n) break;

    const tokenStart = i;
    let negated = false;
    if (input[i] === "-" && i + 1 < n && input[i + 1] !== " ") {
      negated = true;
      i += 1;
    }

    // Quoted free text (e.g. "auth bug" or -"old draft")
    if (input[i] === '"' || input[i] === "'") {
      const q = readQuoted(input, i);
      i = q.next;
      out.push({
        raw: input.slice(tokenStart, i),
        negated,
        value: q.value,
        quoted: true,
        unterminated: q.unterminated,
      });
      continue;
    }

    // Read until space or quote to check for qualifier prefix.
    const wordStart = i;
    while (
      i < n &&
      input[i] !== " " &&
      input[i] !== '"' &&
      input[i] !== "'" &&
      input[i] !== ":"
    ) {
      i += 1;
    }

    if (
      i < n &&
      input[i] === ":" &&
      input.slice(i, i + 3) !== "://" &&
      QUALIFIER_PREFIX_RE.test(input.slice(wordStart, i))
    ) {
      const qualifier = input.slice(wordStart, i);
      i += 1; // skip ':'
      if (i < n && (input[i] === '"' || input[i] === "'")) {
        const q = readQuoted(input, i);
        i = q.next;
        out.push({
          raw: input.slice(tokenStart, i),
          negated,
          qualifier,
          value: q.value,
          quoted: true,
          unterminated: q.unterminated,
        });
      } else {
        const valStart = i;
        while (i < n && input[i] !== " ") i += 1;
        out.push({
          raw: input.slice(tokenStart, i),
          negated,
          qualifier,
          value: input.slice(valStart, i),
          quoted: false,
          unterminated: false,
        });
      }
      continue;
    }

    // Ordinary unquoted text token (consume until next whitespace).
    while (i < n && input[i] !== " ") i += 1;
    const raw = input.slice(tokenStart, i);
    const value = negated ? input.slice(tokenStart + 1, i) : raw;
    out.push({
      raw,
      negated,
      value,
      quoted: false,
      unterminated: false,
    });
  }

  return out;
}

// --------------------------------------------------------------- formatter

function quoteValue(val: string, forceQuote = false): string {
  const needsQuote =
    forceQuote || val.length === 0 || /[\s"']/.test(val) || val.includes("\\");
  if (!needsQuote) return val;
  return `"${val.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function quoteTextValue(
  val: string,
  negated: boolean,
  wasQuoted: boolean,
): string {
  const looksLikeQualifier =
    !val.includes("://") &&
    val.includes(":") &&
    QUALIFIER_PREFIX_RE.test(val.slice(0, val.indexOf(":")));
  const startsWithDash = !negated && val.startsWith("-") && val.length > 1;
  const needsQuote =
    wasQuoted ||
    looksLikeQualifier ||
    startsWithDash ||
    /[\s"']/.test(val) ||
    val.includes("\\");
  if (!needsQuote) return val;
  return `"${val.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Format a parsed inbox query back into its canonical deterministic GitHub-style string. */
export function formatInboxQuery(
  parsed: Pick<ParsedInboxQuery, "tokens">,
): string {
  return parsed.tokens
    .map((tok) => {
      const prefix = tok.negated ? "-" : "";
      if (tok.kind === "qualifier") {
        return `${prefix}${tok.qualifier}:${quoteValue(tok.value)}`;
      }
      return `${prefix}${quoteTextValue(tok.value, tok.negated, tok.quoted)}`;
    })
    .join(" ");
}

// --------------------------------------------------------------- parser

function emptyFilters(): ParsedInboxFilters {
  return {
    is: [],
    notIs: [],
    type: [],
    notType: [],
    from: [],
    notFrom: [],
    agent: [],
    notAgent: [],
    page: [],
    notPage: [],
    folder: [],
    notFolder: [],
    project: [],
    notProject: [],
    updated: [],
    notUpdated: [],
    before: [],
    notBefore: [],
    after: [],
    notAfter: [],
    text: [],
    notText: [],
  };
}

const IS_SET = new Set<string>(INBOX_QUERY_IS_VALUES);
const TYPE_SET = new Set<string>(INBOX_QUERY_TYPE_VALUES);
const FROM_SPECIALS = new Set(["agent", "human", "me"]);

/**
 * Pure deterministic GitHub-style inbox query parser (#4145).
 * Never throws on malformed or oversized input: enforces strict length and token
 * caps and returns structured warnings alongside parsed filters and tokens.
 */
export function parseInboxQuery(input: string): ParsedInboxQuery {
  const safeInput = typeof input === "string" ? input : "";
  const { text, truncated: lenTruncated } = sanitizeRaw(safeInput);
  const warnings: InboxQueryWarning[] = [];
  let truncated = lenTruncated;

  if (lenTruncated) {
    warnings.push({
      code: "query_too_long",
      message: `Query exceeded ${INBOX_QUERY_MAX_LENGTH} characters and was truncated.`,
    });
  }

  const allRaw = tokenize(text);
  let rawTokens = allRaw;
  if (allRaw.length > INBOX_QUERY_MAX_TOKENS) {
    rawTokens = allRaw.slice(0, INBOX_QUERY_MAX_TOKENS);
    truncated = true;
    warnings.push({
      code: "too_many_tokens",
      message: `Query exceeded ${INBOX_QUERY_MAX_TOKENS} tokens; extra tokens were ignored.`,
    });
  }

  const filters = emptyFilters();
  const tokens: InboxQueryToken[] = [];

  for (const rt of rawTokens) {
    if (rt.unterminated) {
      warnings.push({
        code: "unterminated_quote",
        message: `Unterminated quote in token ${rt.raw}.`,
        token: rt.raw,
      });
    }

    if (rt.qualifier !== undefined) {
      const qualLower = rt.qualifier.toLowerCase();
      const canonical = QUALIFIER_ALIASES[qualLower];
      if (!canonical) {
        warnings.push({
          code: "unknown_qualifier",
          message: `Unknown qualifier "${rt.qualifier}:".`,
          token: rt.raw,
        });
        continue;
      }

      const trimmedVal = rt.value.trim();
      if (!trimmedVal) {
        warnings.push({
          code: "empty_qualifier_value",
          message: `Qualifier "${canonical}:" requires a value.`,
          token: rt.raw,
        });
        continue;
      }

      switch (canonical) {
        case "is": {
          const val = trimmedVal.toLowerCase();
          if (!IS_SET.has(val)) {
            warnings.push({
              code: "invalid_qualifier_value",
              message: `Unknown value "${trimmedVal}" for is:. Expected one of: ${INBOX_QUERY_IS_VALUES.join(", ")}.`,
              token: rt.raw,
            });
            continue;
          }
          const typed = val as InboxQueryIsValue;
          if (rt.negated) filters.notIs.push(typed);
          else filters.is.push(typed);
          tokens.push({
            kind: "qualifier",
            qualifier: "is",
            value: typed,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "type": {
          const val = trimmedVal.toLowerCase();
          if (!TYPE_SET.has(val)) {
            warnings.push({
              code: "invalid_qualifier_value",
              message: `Unknown value "${trimmedVal}" for type:. Expected one of: ${INBOX_QUERY_TYPE_VALUES.join(", ")}.`,
              token: rt.raw,
            });
            continue;
          }
          const typed = val as InboxQueryTypeValue;
          if (rt.negated) filters.notType.push(typed);
          else filters.type.push(typed);
          tokens.push({
            kind: "qualifier",
            qualifier: "type",
            value: typed,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "from": {
          const lower = trimmedVal.toLowerCase();
          const val = FROM_SPECIALS.has(lower) ? lower : trimmedVal;
          if (rt.negated) filters.notFrom.push(val);
          else filters.from.push(val);
          tokens.push({
            kind: "qualifier",
            qualifier: "from",
            value: val,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "agent": {
          const val = normalizeInboxHarness(trimmedVal);
          if (!AGENT_TOKEN_RE.test(val)) {
            warnings.push({
              code: "invalid_qualifier_value",
              message: `Invalid agent qualifier value "${trimmedVal}".`,
              token: rt.raw,
            });
            continue;
          }
          if (rt.negated) filters.notAgent.push(val);
          else filters.agent.push(val);
          tokens.push({
            kind: "qualifier",
            qualifier: "agent",
            value: val,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "page": {
          if (rt.negated) filters.notPage.push(trimmedVal);
          else filters.page.push(trimmedVal);
          tokens.push({
            kind: "qualifier",
            qualifier: "page",
            value: trimmedVal,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "folder": {
          const val = trimmedVal.toLowerCase() === "none" ? "none" : trimmedVal;
          if (rt.negated) filters.notFolder.push(val);
          else filters.folder.push(val);
          tokens.push({
            kind: "qualifier",
            qualifier: "folder",
            value: val,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "project": {
          if (rt.negated) filters.notProject.push(trimmedVal);
          else filters.project.push(trimmedVal);
          tokens.push({
            kind: "qualifier",
            qualifier: "project",
            value: trimmedVal,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "updated": {
          const df = parseDateFilter(trimmedVal);
          if (!df) {
            warnings.push({
              code: "invalid_date",
              message: `Invalid date or range "${trimmedVal}" for updated:.`,
              token: rt.raw,
            });
            continue;
          }
          if (rt.negated) filters.notUpdated.push(df);
          else filters.updated.push(df);
          tokens.push({
            kind: "qualifier",
            qualifier: "updated",
            value: df.raw,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "before": {
          const dv = parseDateValue(trimmedVal);
          if (!dv) {
            warnings.push({
              code: "invalid_date",
              message: `Invalid date "${trimmedVal}" for before:.`,
              token: rt.raw,
            });
            continue;
          }
          if (rt.negated) filters.notBefore.push(dv);
          else filters.before.push(dv);
          tokens.push({
            kind: "qualifier",
            qualifier: "before",
            value: dv.raw,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
        case "after": {
          const dv = parseDateValue(trimmedVal);
          if (!dv) {
            warnings.push({
              code: "invalid_date",
              message: `Invalid date "${trimmedVal}" for after:.`,
              token: rt.raw,
            });
            continue;
          }
          if (rt.negated) filters.notAfter.push(dv);
          else filters.after.push(dv);
          tokens.push({
            kind: "qualifier",
            qualifier: "after",
            value: dv.raw,
            negated: rt.negated,
            raw: rt.raw,
          });
          break;
        }
      }
      continue;
    }

    // Free text token.
    const val = rt.value.trim();
    if (!val) continue;
    if (rt.negated) filters.notText.push(val);
    else filters.text.push(val);
    tokens.push({
      kind: "text",
      value: val,
      negated: rt.negated,
      quoted: rt.quoted,
      raw: rt.raw,
    });
  }

  return {
    raw: text,
    canonical: formatInboxQuery({ tokens }),
    tokens,
    filters,
    warnings,
    truncated,
  };
}

// --------------------------------------------------------------- API schemas

export const InboxSearchScopeSchema = z.enum([
  "needs_you",
  "updates",
  "decisions",
  "all",
]);
export type InboxSearchScope = z.infer<typeof InboxSearchScopeSchema>;

export const InboxSearchGroupSchema = z.enum(["date", "page"]);
export type InboxSearchGroup = z.infer<typeof InboxSearchGroupSchema>;

export const INBOX_SEARCH_SORT_VALUES = [
  "newest",
  "oldest",
  "priority",
  "unread",
] as const;
export const InboxSearchSortSchema = z.enum(INBOX_SEARCH_SORT_VALUES);
export type InboxSearchSort = z.infer<typeof InboxSearchSortSchema>;

export const InboxFacetKindSchema = z.enum([
  "page",
  "folder",
  "from",
  "project",
]);
export type InboxFacetKind = z.infer<typeof InboxFacetKindSchema>;

const QueryInt = (fallback: number, min: number, max: number) =>
  z.preprocess(
    (v) => (v === undefined || v === "" ? fallback : Number(v)),
    z.number().int().min(min).max(max),
  );

const QueryOptionalBool = z.preprocess((v) => {
  if (v === undefined || v === "") return undefined;
  if (v === true || v === "true" || v === "1") return true;
  if (v === false || v === "false" || v === "0") return false;
  return v;
}, z.boolean().optional());

export const InboxSearchQuerySchema = z.object({
  q: z.string().default(""),
  scope: InboxSearchScopeSchema.default("all"),
  group: InboxSearchGroupSchema.default("date"),
  sort: InboxSearchSortSchema.default("newest"),
  page: QueryInt(1, 1, INBOX_SEARCH_MAX_PAGE),
  limit: QueryInt(INBOX_SEARCH_DEFAULT_LIMIT, 1, INBOX_SEARCH_MAX_LIMIT),
  splitLiveAway: QueryOptionalBool,
  /**
   * #5708: hydrate the whole match set so `total` is exact. Without it, a
   * `decisions` search may count unhydrated rows that hydration would drop.
   */
  exactTotal: QueryOptionalBool,
});
export type InboxSearchQuery = z.infer<typeof InboxSearchQuerySchema>;

export const InboxFacetsQuerySchema = z.object({
  kind: InboxFacetKindSchema,
  q: z.string().max(200).default(""),
  scope: InboxSearchScopeSchema.default("all"),
});
export type InboxFacetsQuery = z.infer<typeof InboxFacetsQuerySchema>;

export const InboxSearchFolderRefSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type InboxSearchFolderRef = z.infer<typeof InboxSearchFolderRefSchema>;

export const InboxSearchDecisionMetaSchema = z.object({
  status: z.enum(["open", "decided"]),
  threadId: z.string(),
  commentId: z.string(),
  question: z.string(),
  answer: z.string().nullable(),
  ownWords: z.boolean().optional(),
  decidedByMe: z.boolean(),
  changed: z.boolean(),
  was: DecisionWasSchema.optional(),
});
export type InboxSearchDecisionMeta = z.infer<
  typeof InboxSearchDecisionMetaSchema
>;

export const InboxSearchProjectRefSchema = z.object({
  namespace: z.string(),
  label: z.string(),
});
export type InboxSearchProjectRef = z.infer<typeof InboxSearchProjectRefSchema>;

export const InboxSearchItemSchema = InboxItemSchema.safeExtend({
  scope: z.enum(["needs_you", "updates", "decisions"]),
  folder: InboxSearchFolderRefSchema.nullable(),
  project: InboxSearchProjectRefSchema.nullable(),
  snoozed: z.boolean(),
  snoozedUntil: z.string().nullable().optional(),
  canWithdraw: z.boolean().optional(),
  withdrawTarget: z
    .object({
      threadId: z.string(),
      commentId: z.string(),
    })
    .optional(),
  /** Current bus presence for filters and badges. Null means unknown or not an agent. */
  agentState: z.enum(["live", "away"]).nullable(),
  /** When the session closed or its machine disconnected, if known. */
  awaySince: z.string().datetime({ offset: true }).optional(),
  agentHarness: z.string().nullable(),
  /** Needs-you drawer membership, independent of current presence. */
  liveBucket: z.enum(["live", "away"]).optional(),
  decision: InboxSearchDecisionMetaSchema.optional(),
});
export type InboxSearchItem = z.infer<typeof InboxSearchItemSchema>;

// Keep the Worker and optimistic Read edits in the same order, including ties.
export function compareInboxNewest(
  a: InboxSearchItem,
  b: InboxSearchItem,
): number {
  if (a.createdAt !== b.createdAt)
    return b.createdAt.localeCompare(a.createdAt);
  return a.id.localeCompare(b.id);
}

export function compareInboxUnreadFirst(
  a: InboxSearchItem,
  b: InboxSearchItem,
): number {
  return (
    Number(a.readAt !== null) - Number(b.readAt !== null) ||
    compareInboxNewest(a, b)
  );
}

export const InboxSearchPageGroupSchema = z.object({
  key: z.string(),
  artifact: z.object({ id: z.string(), title: z.string() }).nullable(),
  folder: InboxSearchFolderRefSchema.nullable(),
  count: z.number().int().min(0),
  totalInGroup: z.number().int().min(0),
  latestAt: z.string(),
  items: z.array(InboxSearchItemSchema),
});
export type InboxSearchPageGroup = z.infer<typeof InboxSearchPageGroupSchema>;

export const InboxSplitLiveAwaySchema = z.object({
  enabled: z.boolean(),
  staleDays: z.number().int().min(1),
  liveCount: z.number().int().min(0),
  awayCount: z.number().int().min(0),
});
export type InboxSplitLiveAway = z.infer<typeof InboxSplitLiveAwaySchema>;

export const InboxSearchResponseSchema = z.object({
  items: z.array(InboxSearchItemSchema),
  groups: z.array(InboxSearchPageGroupSchema).optional(),
  total: z.number().int().min(0),
  /**
   * #5708: false when `total` includes rows not yet hydrated (a `decisions`
   * search windows hydration), so it can overcount. Send `exactTotal=1` to
   * make it exact. Absent from older servers: treat as exact.
   */
  totalExact: z.boolean().optional(),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  hasMore: z.boolean(),
  scope: InboxSearchScopeSchema,
  group: InboxSearchGroupSchema,
  sort: InboxSearchSortSchema.optional(),
  parsed: ParsedInboxQuerySchema,
  splitLiveAway: InboxSplitLiveAwaySchema.optional(),
});
export type InboxSearchResponse = z.infer<typeof InboxSearchResponseSchema>;

export const InboxFacetItemSchema = z.object({
  value: z.string(),
  label: z.string(),
  count: z.number().int().min(1),
  id: z.string().optional(),
  actorKind: CommentAuthorSchema.shape.kind.optional(),
  /** #4358: `page` facets only. Folder name of the page, or null when unfiled. */
  folder: z.string().nullable().optional(),
  /** #4358: `page` facets only. Newest matching item's timestamp on the page. */
  latestAt: z.string().optional(),
});
export type InboxFacetItem = z.infer<typeof InboxFacetItemSchema>;

export const InboxFacetsResponseSchema = z.object({
  kind: InboxFacetKindSchema,
  q: z.string(),
  facets: z.array(InboxFacetItemSchema).max(INBOX_FACETS_LIMIT),
  /** #4358: `page` facets only. Distinct pages in scope before the needle filter. */
  indexed: z.number().int().min(0).optional(),
});
export type InboxFacetsResponse = z.infer<typeof InboxFacetsResponseSchema>;
