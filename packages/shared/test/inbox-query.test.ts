import { describe, expect, it } from "vitest";
import {
  formatInboxQuery,
  INBOX_QUERY_IS_VALUES,
  INBOX_QUERY_MAX_LENGTH,
  INBOX_QUERY_MAX_TOKENS,
  INBOX_QUERY_TYPE_VALUES,
  InboxFacetsQuerySchema,
  InboxFacetsResponseSchema,
  InboxSearchQuerySchema,
  InboxSearchResponseSchema,
  matchesDateBounds,
  normalizeInboxHarness,
  parseInboxQuery,
  resolveInboxDateFilter,
  resolveInboxDateValue,
} from "../src/inbox-query.js";

describe("parseInboxQuery (#4145)", () => {
  it("handles empty and whitespace-only input cleanly", () => {
    for (const raw of ["", "   ", "\t\n  "]) {
      const p = parseInboxQuery(raw);
      expect(p.tokens).toEqual([]);
      expect(p.canonical).toBe("");
      expect(p.warnings).toEqual([]);
      expect(p.truncated).toBe(false);
      expect(p.filters.text).toEqual([]);
    }
  });

  it("parses unquoted and quoted free text including escaped quotes and negation", () => {
    const p = parseInboxQuery(
      `deploy "auth bug" 'rate limit' -draft -"old \\"v1\\" spec"`,
    );
    expect(p.warnings).toEqual([]);
    expect(p.filters.text).toEqual(["deploy", "auth bug", "rate limit"]);
    expect(p.filters.notText).toEqual(["draft", 'old "v1" spec']);
    expect(p.canonical).toBe(
      `deploy "auth bug" "rate limit" -draft -"old \\"v1\\" spec"`,
    );
  });

  it("parses all is: values and negated -is: values case-insensitively", () => {
    const allPos = INBOX_QUERY_IS_VALUES.map((v) => `IS:${v.toUpperCase()}`);
    const p = parseInboxQuery(allPos.join(" "));
    expect(p.warnings).toEqual([]);
    expect(p.filters.is).toEqual([...INBOX_QUERY_IS_VALUES]);
    expect(p.filters.notIs).toEqual([]);

    const neg = parseInboxQuery("-is:read -is:snoozed -is:done");
    expect(neg.warnings).toEqual([]);
    expect(neg.filters.notIs).toEqual(["read", "snoozed", "done"]);
  });

  it("parses type: and its alias reason: for all supported values", () => {
    const p = parseInboxQuery(
      "type:ask reason:mention type:reply reason:share type:role reason:request -type:comment",
    );
    expect(p.warnings).toEqual([]);
    expect(p.filters.type).toEqual([
      "ask",
      "mention",
      "reply",
      "share",
      "role",
      "request",
    ]);
    expect(p.filters.notType).toEqual(["comment"]);
    // Canonicalizes alias reason: -> type:
    expect(p.canonical).toBe(
      "type:ask type:mention type:reply type:share type:role type:request -type:comment",
    );
    for (const t of INBOX_QUERY_TYPE_VALUES) {
      expect(parseInboxQuery(`reason:${t}`).filters.type).toEqual([t]);
    }
  });

  it("parses from:/author:, page:/artifact:, and folder: including quoted values and special keywords", () => {
    const p = parseInboxQuery(
      `from:AGENT author:Me from:"OA Platform" -author:human page:"Q4 Launch Plan" artifact:abc123 folder:"Product Specs" -folder:NONE`,
    );
    expect(p.warnings).toEqual([]);
    expect(p.filters.from).toEqual(["agent", "me", "OA Platform"]);
    expect(p.filters.notFrom).toEqual(["human"]);
    expect(p.filters.page).toEqual(["Q4 Launch Plan", "abc123"]);
    expect(p.filters.folder).toEqual(["Product Specs"]);
    expect(p.filters.notFolder).toEqual(["none"]);
    expect(p.canonical).toBe(
      `from:agent from:me from:"OA Platform" -from:human page:"Q4 Launch Plan" page:abc123 folder:"Product Specs" -folder:none`,
    );
  });

  it("parses agent: live/away and normalizes harness kinds", () => {
    const p = parseInboxQuery(
      `agent:live -agent:away agent:"Claude Code" agent:antigravity agent:codex agent:"T3 Code" agent:freehand agent:pi`,
    );
    expect(p.warnings).toEqual([]);
    expect(p.filters.agent).toEqual([
      "live",
      "claude-code",
      "antigravity",
      "codex",
      "t3code",
      "freehand",
      "pi",
    ]);
    expect(p.filters.notAgent).toEqual(["away"]);
    expect(normalizeInboxHarness("Claude Code")).toBe("claude-code");
    expect(normalizeInboxHarness("T3-Code")).toBe("t3code");
    expect(normalizeInboxHarness("oh-my-pi")).toBe("omp");
    expect(normalizeInboxHarness("Kimi Work")).toBe("kimi-work");
    for (const name of ["Kimi Code", "kimicode", "kimi-code"])
      expect(normalizeInboxHarness(name)).toBe("kimi-code");
    expect(normalizeInboxHarness("Gemini CLI")).toBe("gemini-cli");
    expect(normalizeInboxHarness("Gemini")).toBe("gemini");
  });

  it("parses updated:, before:, after: relative durations, ISO dates, timestamps, comparisons, and ranges", () => {
    const p = parseInboxQuery(
      "updated:24h updated:7d updated:today updated:2026-12-01..2026-12-09 updated:>=2026-12-01 updated:*..2026-12-09 after:7d before:2026-12-10 -before:2026-11-01",
    );
    expect(p.warnings).toEqual([]);
    expect(p.filters.updated).toHaveLength(6);
    expect(p.filters.updated[0]).toEqual({
      kind: "single",
      value: { kind: "relative", unit: "h", amount: 24, raw: "24h" },
      raw: "24h",
    });
    expect(p.filters.updated[3]).toEqual({
      kind: "range",
      from: { kind: "date", date: "2026-12-01", raw: "2026-12-01" },
      to: { kind: "date", date: "2026-12-09", raw: "2026-12-09" },
      raw: "2026-12-01..2026-12-09",
    });
    expect(p.filters.updated[4]).toEqual({
      kind: "compare",
      op: ">=",
      value: { kind: "date", date: "2026-12-01", raw: "2026-12-01" },
      raw: ">=2026-12-01",
    });
    expect(p.filters.after).toEqual([
      { kind: "relative", unit: "d", amount: 7, raw: "7d" },
    ]);
    expect(p.filters.before).toEqual([
      { kind: "date", date: "2026-12-10", raw: "2026-12-10" },
    ]);
    expect(p.filters.notBefore).toEqual([
      { kind: "date", date: "2026-11-01", raw: "2026-11-01" },
    ]);
  });

  it("resolves relative and calendar date filters deterministically", () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");

    const f24h = parseInboxQuery("updated:24h").filters.updated[0];
    expect(f24h).toBeDefined();
    if (!f24h) throw new Error("missing updated:24h filter");
    const last24h = resolveInboxDateFilter(f24h, nowMs);
    expect(
      matchesDateBounds(Date.parse("2026-12-09T00:00:00.000Z"), last24h),
    ).toBe(true);
    expect(
      matchesDateBounds(Date.parse("2026-12-08T11:59:59.000Z"), last24h),
    ).toBe(false);

    const fToday = parseInboxQuery("updated:today").filters.updated[0];
    expect(fToday).toBeDefined();
    if (!fToday) throw new Error("missing updated:today filter");
    const today = resolveInboxDateFilter(fToday, nowMs);
    expect(
      matchesDateBounds(Date.parse("2026-12-09T00:00:00.000Z"), today),
    ).toBe(true);
    expect(
      matchesDateBounds(Date.parse("2026-12-08T23:59:59.999Z"), today),
    ).toBe(false);

    const fRange = parseInboxQuery("updated:2026-12-01..2026-12-05").filters
      .updated[0];
    expect(fRange).toBeDefined();
    if (!fRange) throw new Error("missing updated range filter");
    const range = resolveInboxDateFilter(fRange, nowMs);
    expect(
      matchesDateBounds(Date.parse("2026-12-01T00:00:00.000Z"), range),
    ).toBe(true);
    expect(
      matchesDateBounds(Date.parse("2026-12-05T23:59:59.999Z"), range),
    ).toBe(true);
    expect(
      matchesDateBounds(Date.parse("2026-12-06T00:00:00.000Z"), range),
    ).toBe(false);

    const fBefore = parseInboxQuery("before:2026-12-05").filters.before[0];
    expect(fBefore).toBeDefined();
    if (!fBefore) throw new Error("missing before filter");
    const beforeVal = resolveInboxDateValue(fBefore, nowMs);
    expect(beforeVal.startMs).toBe(Date.parse("2026-12-05T00:00:00.000Z"));
  });

  it("evaluates relative duration comparisons (<7d, <=7d, >7d, >=7d) and ranges consistently around the cutoff", () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const cutoff7d = Date.parse("2026-12-02T12:00:00.000Z");
    const older = cutoff7d - 1;
    const newer = cutoff7d + 1;
    const today = nowMs - 60_000;

    const resolve = (q: string) => {
      const f = parseInboxQuery(q).filters.updated[0];
      if (!f) throw new Error(`missing filter for ${q}`);
      return resolveInboxDateFilter(f, nowMs);
    };

    const lt7d = resolve("updated:<7d");
    expect(matchesDateBounds(older, lt7d)).toBe(true);
    expect(matchesDateBounds(cutoff7d, lt7d)).toBe(false);
    expect(matchesDateBounds(newer, lt7d)).toBe(false);
    expect(matchesDateBounds(today, lt7d)).toBe(false);

    const lte7d = resolve("updated:<=7d");
    expect(matchesDateBounds(older, lte7d)).toBe(true);
    expect(matchesDateBounds(cutoff7d, lte7d)).toBe(true);
    expect(matchesDateBounds(newer, lte7d)).toBe(false);
    expect(matchesDateBounds(today, lte7d)).toBe(false);

    const gt7d = resolve("updated:>7d");
    expect(matchesDateBounds(older, gt7d)).toBe(false);
    expect(matchesDateBounds(cutoff7d, gt7d)).toBe(false);
    expect(matchesDateBounds(newer, gt7d)).toBe(true);
    expect(matchesDateBounds(today, gt7d)).toBe(true);

    const gte7d = resolve("updated:>=7d");
    expect(matchesDateBounds(older, gte7d)).toBe(false);
    expect(matchesDateBounds(cutoff7d, gte7d)).toBe(true);
    expect(matchesDateBounds(newer, gte7d)).toBe(true);
    expect(matchesDateBounds(today, gte7d)).toBe(true);

    // Open-ended and bounded relative ranges use the cutoff (not nowMs) as upper bound.
    const upto7d = resolve("updated:*..7d");
    expect(matchesDateBounds(older, upto7d)).toBe(true);
    expect(matchesDateBounds(cutoff7d, upto7d)).toBe(true);
    expect(matchesDateBounds(today, upto7d)).toBe(false);

    const window14to7 = resolve("updated:14d..7d");
    const cutoff14d = Date.parse("2026-11-25T12:00:00.000Z");
    expect(matchesDateBounds(cutoff14d - 1, window14to7)).toBe(false);
    expect(matchesDateBounds(cutoff14d, window14to7)).toBe(true);
    expect(matchesDateBounds(cutoff7d, window14to7)).toBe(true);
    expect(matchesDateBounds(today, window14to7)).toBe(false);

    // Calendar day relative keywords (yesterday) keep full-day boundaries for <= and >.
    const lteYesterday = resolve("updated:<=yesterday");
    const gtYesterday = resolve("updated:>yesterday");
    expect(
      matchesDateBounds(Date.parse("2026-12-08T23:59:59.999Z"), lteYesterday),
    ).toBe(true);
    expect(
      matchesDateBounds(Date.parse("2026-12-09T00:00:00.000Z"), lteYesterday),
    ).toBe(false);
    expect(
      matchesDateBounds(Date.parse("2026-12-08T23:59:59.999Z"), gtYesterday),
    ).toBe(false);
    expect(
      matchesDateBounds(Date.parse("2026-12-09T00:00:00.000Z"), gtYesterday),
    ).toBe(true);
  });

  it("returns typed warnings on malformed inputs and never throws", () => {
    const cases = [
      {
        q: "is:bogus",
        code: "invalid_qualifier_value",
      },
      {
        q: "type:unknown_kind",
        code: "invalid_qualifier_value",
      },
      {
        q: "bogus:val",
        code: "unknown_qualifier",
      },
      {
        q: "is:",
        code: "empty_qualifier_value",
      },
      {
        q: 'page:""',
        code: "empty_qualifier_value",
      },
      {
        q: "updated:not-a-date",
        code: "invalid_date",
      },
      {
        q: "updated:2026-02-29", // 2026 is not a leap year
        code: "invalid_date",
      },
      {
        q: "updated:2026-12-10..2026-12-01", // reversed range
        code: "invalid_date",
      },
      {
        q: "updated:*..*",
        code: "invalid_date",
      },
      {
        q: "before:2026-13-40",
        code: "invalid_date",
      },
      {
        q: "after:0d",
        code: "invalid_date",
      },
      {
        q: 'page:"unclosed title',
        code: "unterminated_quote",
      },
    ] as const;

    for (const c of cases) {
      const p = parseInboxQuery(c.q);
      expect(
        p.warnings.some((w) => w.code === c.code),
        `${c.q} -> ${JSON.stringify(p.warnings)}`,
      ).toBe(true);
    }

    // URLs and timestamps with colons stay free text rather than unknown qualifiers
    const urlAndTime = parseInboxQuery("https://example.com 10:30 -");
    expect(urlAndTime.warnings).toEqual([]);
    expect(urlAndTime.filters.text).toEqual([
      "https://example.com",
      "10:30",
      "-",
    ]);

    // SQL injection / weird payloads never throw and stay inert text
    const weird = parseInboxQuery(`'; DROP TABLE artifacts; -- \u0000\u0007`);
    expect(weird.raw).not.toContain("\u0000");
    expect(weird.filters.text.length).toBeGreaterThan(0);
  });

  it("enforces strict max length (500 chars) and max token (20 tokens) caps", () => {
    const oversized = "a".repeat(INBOX_QUERY_MAX_LENGTH + 150);
    const pLen = parseInboxQuery(oversized);
    expect(pLen.truncated).toBe(true);
    expect(pLen.raw.length).toBeLessThanOrEqual(INBOX_QUERY_MAX_LENGTH);
    expect(pLen.warnings.some((w) => w.code === "query_too_long")).toBe(true);

    const manyTokens = Array.from(
      { length: INBOX_QUERY_MAX_TOKENS + 5 },
      (_, i) => `t${i}`,
    ).join(" ");
    const pTok = parseInboxQuery(manyTokens);
    expect(pTok.truncated).toBe(true);
    expect(pTok.tokens).toHaveLength(INBOX_QUERY_MAX_TOKENS);
    expect(pTok.filters.text).toHaveLength(INBOX_QUERY_MAX_TOKENS);
    expect(pTok.warnings.some((w) => w.code === "too_many_tokens")).toBe(true);
  });

  it("round-trips deterministically through formatInboxQuery", () => {
    const queries = [
      `is:unread type:ask from:agent agent:live page:"Q4 Plan" folder:none updated:7d deploy`,
      `reason:mention author:"OA Platform" artifact:abc123 -is:read -folder:"Old Archive" -"wip draft"`,
      `updated:2026-12-01..2026-12-09 after:24h before:today is:decided is:changed`,
      `is:open -agent:away "hello \\"world\\""`,
    ];

    for (const q of queries) {
      const first = parseInboxQuery(q);
      const formatted = formatInboxQuery(first);
      const second = parseInboxQuery(formatted);
      expect(second.warnings).toEqual([]);
      expect(second.filters).toEqual(first.filters);
      expect(second.canonical).toBe(formatted);
      expect(formatInboxQuery(second)).toBe(formatted);
    }
  });

  it("validates search and facets API query and response schemas", () => {
    expect(InboxSearchQuerySchema.parse({})).toEqual({
      q: "",
      scope: "all",
      group: "date",
      sort: "newest",
      page: 1,
      limit: 25,
      splitLiveAway: undefined,
    });
    expect(
      InboxSearchQuerySchema.parse({
        q: "is:unread",
        scope: "needs_you",
        group: "page",
        page: "2",
        limit: "10",
        splitLiveAway: "true",
      }),
    ).toEqual({
      q: "is:unread",
      scope: "needs_you",
      group: "page",
      sort: "newest",
      page: 2,
      limit: 10,
      splitLiveAway: true,
    });
    expect(InboxSearchQuerySchema.safeParse({ limit: "500" }).success).toBe(
      false,
    );
    expect(
      InboxFacetsQuerySchema.safeParse({ kind: "page", q: "road" }).success,
    ).toBe(true);
    expect(InboxFacetsQuerySchema.safeParse({ kind: "bogus" }).success).toBe(
      false,
    );

    const parsed = parseInboxQuery("is:unread");
    expect(
      InboxSearchResponseSchema.safeParse({
        items: [],
        total: 0,
        page: 1,
        pageSize: 25,
        hasMore: false,
        scope: "needs_you",
        group: "date",
        parsed,
        splitLiveAway: {
          enabled: true,
          staleDays: 7,
          liveCount: 0,
          awayCount: 0,
        },
      }).success,
    ).toBe(true);

    expect(
      InboxFacetsResponseSchema.safeParse({
        kind: "folder",
        q: "",
        facets: [{ value: "none", label: "No folder", count: 3 }],
      }).success,
    ).toBe(true);
  });
});
