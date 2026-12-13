import {
  formatInboxQuery,
  INBOX_SEARCH_MAX_PAGE,
  type InboxFacetKind,
  type InboxSavedFilter,
  type InboxSearchGroup,
  InboxSearchGroupSchema,
  type InboxSearchScope,
  InboxSearchScopeSchema,
  type InboxSearchSort,
  InboxSearchSortSchema,
  parseInboxQuery,
} from "@oa/shared";
import type { InboxTab } from "./InboxPage";

export type InboxUrlSearch = {
  tab?: InboxTab;
  q?: string;
  scope?: InboxSearchScope;
  group?: InboxSearchGroup;
  sort?: InboxSearchSort;
  page?: number;
};

export type InboxSearchState = {
  q: string;
  scope: InboxSearchScope;
  group: InboxSearchGroup;
  sort: InboxSearchSort;
  page: number;
};

export type InboxViewDef = {
  id: Extract<InboxSearchScope, "needs_you" | "updates" | "decisions">;
  label: string;
  legacyTab: InboxTab;
};

/**
 * Inbox tabs. #4358 folds the old top-level Decisions page into a third tab
 * (design of record fLCuN8YEirGdSwqj); the left rail no longer links it.
 */
export const INBOX_VIEWS: readonly InboxViewDef[] = [
  { id: "needs_you", label: "Needs you", legacyTab: "needs-you" },
  { id: "updates", label: "Updates", legacyTab: "updates" },
  { id: "decisions", label: "Decisions", legacyTab: "decisions" },
] as const;

export type InboxPresetDef = {
  id: string;
  label: string;
  query: string;
  scope: InboxSearchScope;
  liveDot?: boolean;
};

/** Built-in presets matching the Flat Studio Design of Record (3YVr4jypudJodEit v3). */
export const INBOX_PRESETS: readonly InboxPresetDef[] = [
  {
    id: "live-agents",
    label: "Live agents",
    query: "agent:live",
    scope: "needs_you",
    liveDot: true,
  },
  {
    id: "blocking-now",
    label: "Blocking now",
    query: "type:ask agent:live",
    scope: "needs_you",
  },
  {
    id: "approvals",
    label: "Approvals",
    query: "is:approval is:unread",
    scope: "needs_you",
  },
  {
    id: "snoozed",
    label: "Snoozed",
    query: "is:snoozed",
    scope: "needs_you",
  },
  { id: "unread", label: "Unread", query: "is:unread", scope: "updates" },
  {
    id: "mentions",
    label: "Mentions",
    query: "type:mention",
    scope: "updates",
  },
  { id: "replies", label: "Replies", query: "type:reply", scope: "updates" },
] as const;

// Mentions and replies only live in Updates. Use positive qualifiers so
// negated filters and quoted text leave the selected tab alone.
export function scopeForQuery(
  scope: InboxSearchScope,
  q: string,
): InboxSearchScope {
  if (scope !== "needs_you") return scope;
  const { type } = parseInboxQuery(q).filters;
  return type.includes("mention") || type.includes("reply") ? "updates" : scope;
}

// Keep the user's text and independent filters when changing tabs.
export function queryForTab(raw: string) {
  const tokens = parseInboxQuery(raw).tokens.filter(
    (t) =>
      t.kind !== "qualifier" ||
      ![
        "is:open",
        "is:decided",
        "is:changed",
        "is:approval",
        "is:snoozed",
        "is:unread",
        "type:mention",
        "type:reply",
        "type:ask",
        "agent:live",
      ].includes(`${t.qualifier}:${t.value.toLowerCase()}`),
  );
  return formatInboxQuery({ tokens });
}

export function tabToScope(tab?: InboxTab): InboxSearchScope {
  if (tab === "updates") return "updates";
  if (tab === "decisions") return "decisions";
  return "needs_you";
}

export function normalizePageParam(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(String(raw));
  if (!Number.isInteger(n) || n < 1 || n > INBOX_SEARCH_MAX_PAGE) {
    return undefined;
  }
  return n;
}

export function resolveInboxSearchState(
  search: InboxUrlSearch,
): InboxSearchState {
  const scopeParsed = InboxSearchScopeSchema.safeParse(search.scope);
  const scope: InboxSearchScope = scopeParsed.success
    ? scopeParsed.data
    : tabToScope(search.tab);
  const groupParsed = InboxSearchGroupSchema.safeParse(search.group);
  const group: InboxSearchGroup = groupParsed.success
    ? groupParsed.data
    : "date";
  const sortParsed = InboxSearchSortSchema.safeParse(search.sort);
  const sort: InboxSearchSort = sortParsed.success ? sortParsed.data : "newest";
  const page = normalizePageParam(search.page) ?? 1;
  const q = typeof search.q === "string" ? search.q : "";
  return { q, scope: scopeForQuery(scope, q), group, sort, page };
}

export function toInboxUrlSearch(
  state: Omit<InboxSearchState, "sort"> & { sort?: InboxSearchSort },
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (state.scope === "decisions") out.tab = "decisions";
  const trimmedQ = state.q.trim();
  if (trimmedQ) out.q = trimmedQ;
  if (state.scope !== "needs_you" && state.scope !== "decisions") {
    out.scope = state.scope;
  }
  if (state.group !== "date") out.group = state.group;
  if (state.sort && state.sort !== "newest") out.sort = state.sort;
  if (state.page > 1) out.page = state.page;
  return out;
}

export function activePresetId(state: InboxSearchState): string | null {
  const canonical = parseInboxQuery(state.q).canonical;
  if (!canonical) return null;
  for (const p of INBOX_PRESETS) {
    if (
      p.scope === state.scope &&
      parseInboxQuery(p.query).canonical === canonical
    ) {
      return p.id;
    }
  }
  return null;
}

/** Format a qualifier value cleanly, quoting when it contains whitespace or quotes. */
export function formatQualifierToken(
  qualifier: string,
  value: string,
  negated = false,
): string {
  const prefix = negated ? "-" : "";
  const needsQuote = /[\s"']/.test(value) || value.includes("\\");
  const safeVal = needsQuote
    ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : value;
  return `${prefix}${qualifier}:${safeVal}`;
}

/** Remove token at `index` from raw query using the shared deterministic parser. */
export function removeQueryToken(raw: string, index: number): string {
  const parsed = parseInboxQuery(raw);
  const next = parsed.tokens.filter((_, i) => i !== index);
  return formatInboxQuery({ tokens: next });
}

export type InboxQueryChip = {
  label: string;
  negated: boolean;
};

/**
 * Split a full inbox query string into inline qualifier chips and remaining free-text input.
 * Any unrecognized/invalid qualifier tokens that produced warnings stay in `freeText` so the
 * user can edit or fix them directly in the input.
 */
export function splitInboxQuery(raw: string): {
  chips: InboxQueryChip[];
  freeText: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { chips: [], freeText: "" };
  const parsed = parseInboxQuery(trimmed);
  if (
    parsed.warnings.some(
      (w) =>
        w.code === "query_too_long" ||
        w.code === "too_many_tokens" ||
        w.code === "unterminated_quote",
    )
  ) {
    return { chips: [], freeText: trimmed };
  }

  const chips: InboxQueryChip[] = [];
  const textTokens: typeof parsed.tokens = [];
  for (const tok of parsed.tokens) {
    if (tok.kind === "qualifier") {
      chips.push({
        label: formatQualifierToken(tok.qualifier, tok.value, tok.negated),
        negated: tok.negated,
      });
    } else {
      textTokens.push(tok);
    }
  }

  const warningRawTokens = parsed.warnings
    .map((w) => w.token?.trim())
    .filter((t): t is string => Boolean(t));
  const freeParts: string[] = [];
  const formattedText = formatInboxQuery({ tokens: textTokens });
  if (formattedText) freeParts.push(formattedText);
  if (warningRawTokens.length > 0) freeParts.push(...warningRawTokens);

  return {
    chips,
    freeText: freeParts.join(" "),
  };
}

/** Recombine inline qualifier chips and free-text input into a single query string. */
export function composeInboxQuery(
  chips: readonly InboxQueryChip[],
  freeText: string,
): string {
  const parts: string[] = chips.map((c) => c.label);
  const trimmed = freeText.trim();
  if (trimmed) parts.push(trimmed);
  return parts.join(" ");
}

/**
 * Promote completed valid qualifier tokens from the text input into inline chips.
 * - `"trailing-space"`: promotes only when the input ends with whitespace (so typing `page:OAuth`
 *   stays editable for autocomplete until space/selection/Enter).
 * - `"all"`: promotes all valid qualifier tokens (used on Enter, autocomplete commit, or blur).
 */
export function promoteCompletedQualifiers(
  existingChips: readonly InboxQueryChip[],
  input: string,
  mode: "trailing-space" | "all",
): { chips: InboxQueryChip[]; freeText: string; promoted: boolean } {
  if (!input.trim()) {
    return {
      chips: [...existingChips],
      freeText: mode === "all" ? "" : input,
      promoted: false,
    };
  }
  if (mode === "trailing-space" && !/\s$/.test(input)) {
    return { chips: [...existingChips], freeText: input, promoted: false };
  }
  const trailingSpace = /\s$/.test(input);
  const parsed = parseInboxQuery(input);
  if (
    parsed.warnings.some(
      (w) =>
        w.code === "unterminated_quote" ||
        w.code === "query_too_long" ||
        w.code === "too_many_tokens",
    )
  ) {
    return { chips: [...existingChips], freeText: input, promoted: false };
  }

  const split = splitInboxQuery(input);
  if (split.chips.length === 0) {
    return {
      chips: [...existingChips],
      freeText: mode === "all" ? split.freeText : input,
      promoted: false,
    };
  }

  const nextChips: InboxQueryChip[] = [...existingChips];
  for (const chip of split.chips) {
    if (!nextChips.some((c) => c.label === chip.label)) {
      nextChips.push(chip);
    }
  }
  const nextFreeText =
    mode === "trailing-space" && trailingSpace && split.freeText
      ? `${split.freeText} `
      : split.freeText;

  return {
    chips: nextChips,
    freeText: nextFreeText,
    promoted: true,
  };
}

const AGENT_STATE_VALUES = new Set(["live", "away", "stale"]);

/**
 * Remove any positive or negated agent state tokens (`live`, `away`, `stale`)
 * while preserving harness qualifiers (e.g. `agent:codex`, `-agent:claude-code`),
 * then append positive `agent:live`.
 * Prevents `-agent:away` from being rewritten into `-agent:live`.
 */
export function applyOnlyLiveQuery(raw: string): string {
  const parsed = parseInboxQuery(raw);
  const kept = parsed.tokens.filter(
    (tok) =>
      !(
        tok.kind === "qualifier" &&
        tok.qualifier === "agent" &&
        AGENT_STATE_VALUES.has(tok.value.toLowerCase())
      ),
  );
  const base = formatInboxQuery({ tokens: kept });
  return base ? `${base} agent:live` : "agent:live";
}

// --------------------------------------------------------------- autocomplete

export type AutocompleteContext =
  | {
      mode: "root";
      start: number;
      end: number;
      prefix: string;
      negated: boolean;
    }
  | {
      mode: "value";
      start: number;
      end: number;
      qualifier:
        | "is"
        | "type"
        | "from"
        | "agent"
        | "page"
        | "folder"
        | "project"
        | "updated"
        | "before"
        | "after";
      valuePrefix: string;
      negated: boolean;
      facetKind: InboxFacetKind | null;
    };

const QUALIFIER_ALIAS_MAP: Record<
  string,
  | "is"
  | "type"
  | "from"
  | "agent"
  | "page"
  | "folder"
  | "project"
  | "updated"
  | "before"
  | "after"
> = {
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

/** Inspect the token currently touching `cursorPos` to drive contextual autocomplete. */
export function getAutocompleteContext(
  input: string,
  cursorPos: number,
  foldersEnabled: boolean,
): AutocompleteContext {
  const pos = Math.max(0, Math.min(cursorPos, input.length));

  // Find token bounds around cursor, respecting quoted strings.
  let start = 0;
  let end = input.length;
  let inQuote: '"' | "'" | null = null;
  let tokStart = 0;
  for (let i = 0; i <= input.length; i += 1) {
    const ch = i < input.length ? input[i] : " ";
    if (inQuote) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      if (i === input.length && pos >= tokStart) {
        start = tokStart;
        end = input.length;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === " " || i === input.length) {
      if (pos >= tokStart && pos <= i) {
        start = tokStart;
        end = i;
        break;
      }
      tokStart = i + 1;
    }
  }

  const rawToken = input.slice(start, end);
  const negated = rawToken.startsWith("-");
  const body = negated ? rawToken.slice(1) : rawToken;
  const colonIdx = body.indexOf(":");

  if (colonIdx > 0) {
    const keyRaw = body.slice(0, colonIdx).toLowerCase();
    const mapped = QUALIFIER_ALIAS_MAP[keyRaw];
    if (mapped && (mapped !== "folder" || foldersEnabled)) {
      let val = body.slice(colonIdx + 1);
      if (val.startsWith('"') || val.startsWith("'")) val = val.slice(1);
      if (val.endsWith('"') || val.endsWith("'")) val = val.slice(0, -1);
      const facetKind: InboxFacetKind | null =
        mapped === "page" ||
        mapped === "folder" ||
        mapped === "from" ||
        mapped === "project"
          ? mapped
          : null;
      return {
        mode: "value",
        start,
        end,
        qualifier: mapped,
        valuePrefix: val,
        negated,
        facetKind,
      };
    }
  }

  return {
    mode: "root",
    start,
    end,
    prefix: body.toLowerCase(),
    negated,
  };
}

export type AutocompleteOption = {
  id: string;
  code: string;
  description: string;
  insertion: string;
  /** Keep popover open after inserting (e.g. after picking a qualifier key like `from:`). */
  keepOpen?: boolean;
  negated?: boolean;
  count?: number;
  actorKind?: "user" | "agent" | "guest";
  column: "left" | "right";
};

type StaticSpec = { value: string; description: string };

const QUALIFIER_KEY_SPECS: readonly {
  key: string;
  description: string;
  requiresFolders?: boolean;
}[] = [
  { key: "is:", description: "State (open, unread, decided, approval…)" },
  { key: "type:", description: "Kind (ask, mention, reply, share…)" },
  { key: "from:", description: "Author or agent name" },
  { key: "agent:", description: "Agent live/away or harness" },
  { key: "page:", description: "Artifact title or ID" },
  {
    key: "folder:",
    description: "Folder name or none",
    requiresFolders: true,
  },
  { key: "project:", description: "Project / namespace" },
  { key: "updated:", description: "Time window (24h, 7d, today…)" },
  { key: "-", description: "Exclude a qualifier or word" },
];

const QUICK_FILTER_SPECS: readonly {
  code: string;
  description: string;
  negated?: boolean;
}[] = [
  { code: "agent:live", description: "Actively waiting agents" },
  { code: "is:approval", description: "Approval & gate asks" },
  { code: "type:ask", description: "Open decision asks" },
  { code: "updated:24h", description: "Updated in last 24h" },
  { code: "-agent:away", description: "Exclude away agents", negated: true },
];

const STATIC_VALUES: Readonly<Record<string, readonly StaticSpec[]>> = {
  is: [
    { value: "open", description: "Open items waiting on you" },
    { value: "unread", description: "Unread items" },
    { value: "approval", description: "Approval & gate asks" },
    { value: "waiting", description: "Blocked agents waiting" },
    { value: "decided", description: "Settled decisions" },
    { value: "changed", description: "Changed decisions" },
    { value: "snoozed", description: "Snoozed for later" },
  ],
  type: [
    { value: "ask", description: "Decision asks" },
    { value: "mention", description: "@-mentions" },
    { value: "reply", description: "Thread replies" },
    { value: "share", description: "Shared artifacts" },
    { value: "role", description: "Role handovers" },
    { value: "comment", description: "Comments" },
  ],
  agent: [
    { value: "live", description: "Live connected agents" },
    { value: "away", description: "Away / offline agents" },
    { value: "antigravity", description: "Antigravity harness" },
    { value: "claude-code", description: "Claude Code harness" },
    { value: "codex", description: "Codex harness" },
  ],
  updated: [
    { value: "24h", description: "Last 24 hours" },
    { value: "7d", description: "Last 7 days" },
    { value: "today", description: "Updated today (UTC)" },
    { value: "yesterday", description: "Updated yesterday (UTC)" },
  ],
  after: [
    { value: "24h", description: "Last 24 hours" },
    { value: "7d", description: "Last 7 days" },
    { value: "today", description: "Since start of today" },
  ],
  before: [
    { value: "7d", description: "Older than 7 days" },
    { value: "24h", description: "Older than 24 hours" },
    { value: "today", description: "Before today" },
  ],
  from: [
    { value: "agent", description: "Any AI agent" },
    { value: "human", description: "Any teammate" },
    { value: "me", description: "Items from you" },
  ],
  folder: [{ value: "none", description: "Pages without a folder" }],
  project: [],
};

export function getStaticSuggestions(
  ctx: AutocompleteContext,
  foldersEnabled: boolean,
): AutocompleteOption[] {
  if (ctx.mode === "root") {
    const prefix = ctx.prefix;
    const negPrefix = ctx.negated ? "-" : "";
    const out: AutocompleteOption[] = [];

    if (!prefix && !ctx.negated) {
      for (const qf of QUICK_FILTER_SPECS) {
        out.push({
          id: `quick:${qf.code}`,
          code: qf.code,
          description: qf.description,
          insertion: qf.code,
          negated: qf.negated,
          column: "left",
        });
      }
    }

    for (const spec of QUALIFIER_KEY_SPECS) {
      if (spec.requiresFolders && !foldersEnabled) continue;
      if (spec.key === "-" && ctx.negated) continue;
      if (prefix && !spec.key.startsWith(prefix)) continue;
      const code = spec.key === "-" ? "-" : `${negPrefix}${spec.key}`;
      out.push({
        id: `key:${code}`,
        code,
        description: spec.description,
        insertion: code,
        keepOpen: true,
        negated: ctx.negated || spec.key === "-",
        column: "left",
      });
    }
    return out;
  }

  const specs = STATIC_VALUES[ctx.qualifier] ?? [];
  const needle = ctx.valuePrefix.toLowerCase();
  return specs
    .filter(
      (s) =>
        !needle ||
        s.value.toLowerCase().includes(needle) ||
        s.description.toLowerCase().includes(needle),
    )
    .map((s) => {
      const tok = formatQualifierToken(ctx.qualifier, s.value, ctx.negated);
      return {
        id: `val:${tok}`,
        code: tok,
        description: s.description,
        insertion: tok,
        negated: ctx.negated,
        column: "left" as const,
      };
    });
}

export function applyAutocompleteInsertion(
  input: string,
  ctx: Pick<AutocompleteContext, "start" | "end">,
  insertion: string,
  appendSpace: boolean,
): { nextValue: string; nextCursor: number } {
  const before = input.slice(0, ctx.start);
  const after = input.slice(ctx.end);
  const sep = appendSpace && !after.startsWith(" ") ? " " : "";
  const nextValue = `${before}${insertion}${sep}${after}`;
  const nextCursor = before.length + insertion.length + sep.length;
  return { nextValue, nextCursor };
}

/** True when keyboard focus is inside a text input, textarea, select, or contenteditable. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return target.closest('[contenteditable="true"]') !== null;
}

/** Human-friendly display name for a canonical harness slug. */
const HARNESS_DISPLAY: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  t3code: "T3 Code",
  freehand: "Freehand",
  pi: "Pi",
  opencode: "OpenCode",
  omp: "Oh My Pi",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  cyberstrike: "Cyberstrike",
};

export type BulkSnoozePreset = "1h" | "4h" | "tomorrow" | "next_week";

export const SNOOZE_PRESET_OPTIONS: readonly {
  value: BulkSnoozePreset;
  label: string;
  detail: string;
}[] = [
  { value: "1h", label: "In 1 hour", detail: "1h" },
  { value: "4h", label: "In 4 hours", detail: "4h" },
  { value: "tomorrow", label: "Tomorrow", detail: "8:00 AM" },
  { value: "next_week", label: "Next week", detail: "Mon 8:00 AM" },
] as const;

export function findActiveSavedFilter(
  q: string,
  filters: readonly InboxSavedFilter[],
  preferredId?: string | null,
): InboxSavedFilter | null {
  const canonical = parseInboxQuery(q).canonical;
  if (!canonical) return null;
  if (preferredId) {
    const preferred = filters.find((f) => f.id === preferredId);
    if (preferred && parseInboxQuery(preferred.query).canonical === canonical) {
      return preferred;
    }
  }
  for (const f of filters) {
    if (parseInboxQuery(f.query).canonical === canonical) {
      return f;
    }
  }
  return null;
}

export function harnessDisplayName(slug: string): string {
  return HARNESS_DISPLAY[slug.toLowerCase()] ?? slug;
}

const PINNED_FILTERS_KEY_PREFIX = "oa.inbox.pinnedSavedFilters.v1:";

function pinnedStorageKey(userId?: string | null): string {
  return `${PINNED_FILTERS_KEY_PREFIX}${userId || "anon"}`;
}

export function readPinnedSavedFilterIds(userId?: string | null): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(pinnedStorageKey(userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is string => typeof x === "string" && x.length > 0,
    );
  } catch {
    return [];
  }
}

export function writePinnedSavedFilterIds(
  ids: readonly string[],
  userId?: string | null,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      pinnedStorageKey(userId),
      JSON.stringify([...new Set(ids)]),
    );
  } catch {
    // Ignore restricted/quota storage failures cleanly.
  }
}

// --------------------------------------------------------------- decisions tab

/** #4358: quick status pills on Inbox > Decisions, each tied to one `is:` value. */
export type DecisionPill = "all" | "open" | "decided" | "changed";

export const DECISION_PILLS: readonly {
  id: DecisionPill;
  label: string;
  query: string;
}[] = [
  { id: "all", label: "All", query: "" },
  { id: "open", label: "Open asks", query: "is:open" },
  { id: "decided", label: "Decided", query: "is:decided" },
  { id: "changed", label: "Changed", query: "is:changed" },
] as const;

const PILL_IS_VALUES = new Set(["open", "decided", "changed"]);

function isPillToken(
  tok: ReturnType<typeof parseInboxQuery>["tokens"][number],
): boolean {
  return (
    tok.kind === "qualifier" &&
    tok.qualifier === "is" &&
    !tok.negated &&
    PILL_IS_VALUES.has(tok.value.toLowerCase())
  );
}

/** The pill a query selects: its first positive `is:open|decided|changed`, else All. */
export function decisionPillOf(q: string): DecisionPill {
  for (const tok of parseInboxQuery(q).tokens) {
    if (isPillToken(tok) && tok.kind === "qualifier") {
      return tok.value.toLowerCase() as DecisionPill;
    }
  }
  return "all";
}

/** Swap the query's status token for `pill`'s, keeping every other token. */
export function applyDecisionPill(q: string, pill: DecisionPill): string {
  const kept = parseInboxQuery(q).tokens.filter((tok) => !isPillToken(tok));
  const rest = formatInboxQuery({ tokens: kept });
  const head = DECISION_PILLS.find((p) => p.id === pill)?.query ?? "";
  return [head, rest].filter(Boolean).join(" ");
}

/** Split a chip label such as `page:"Q4 Roadmap"` into its key and value parts. */
export function chipParts(label: string): { key: string; value: string } {
  const colon = label.indexOf(":");
  if (colon <= 0) return { key: "", value: label };
  return { key: label.slice(0, colon), value: label.slice(colon + 1) };
}

const LEGACY_DECISION_FILTERS: Readonly<Record<string, string>> = {
  open: "is:open",
  mine: "is:decided",
  decided: "is:decided",
  changed: "is:changed",
};

/**
 * #4358: where an old /decisions link lands. Always the Inbox Decisions tab.
 * `q` carries over, the old `filter` pill becomes its `is:` token, and the old
 * page filter (`page`, an artifact title or id) becomes a `page:` token. The
 * Decisions tab pages with "Show more", so a numeric `page` is dropped, as is
 * anything else the Inbox does not read.
 */
export function legacyDecisionsSearch(
  raw: Record<string, unknown>,
): InboxUrlSearch {
  let q = typeof raw.q === "string" ? raw.q.trim() : "";
  const filter =
    typeof raw.filter === "string"
      ? LEGACY_DECISION_FILTERS[raw.filter.toLowerCase()]
      : undefined;
  if (filter) q = applyDecisionPill(q, decisionPillOf(filter));
  const pageFilter =
    typeof raw.page === "string" ? raw.page.trim().slice(0, 200) : "";
  if (pageFilter && !/^\d+$/.test(pageFilter)) {
    q = [q, formatQualifierToken("page", pageFilter)].filter(Boolean).join(" ");
  }
  return { tab: "decisions", ...(q && { q }) };
}
