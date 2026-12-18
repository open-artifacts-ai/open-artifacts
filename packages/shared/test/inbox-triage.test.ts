import { describe, expect, it } from "vitest";
import {
  INBOX_BULK_MAX_ITEMS,
  INBOX_SAVED_FILTER_NAME_MAX,
  INBOX_SAVED_FILTER_QUERY_MAX,
  InboxBulkBodySchema,
  InboxBulkResponseSchema,
  InboxSavedFilterCreateBodySchema,
  InboxSavedFilterPatchBodySchema,
  InboxSavedFiltersResponseSchema,
  R,
} from "../src/index.js";

describe("Inbox Saved Filters & Bulk Triage shared schemas (#4145 Slice 2)", () => {
  it("exposes expected route constants", () => {
    expect(R.inboxFilters).toBe("/api/v1/me/inbox/filters");
    expect(R.inboxFilter("abc_123")).toBe("/api/v1/me/inbox/filters/abc_123");
    expect(R.inboxBulk).toBe("/api/v1/me/inbox/bulk");
  });

  describe("InboxSavedFilterCreateBodySchema", () => {
    it("accepts valid trimmed name, parseable query, and optional position", () => {
      const res = InboxSavedFilterCreateBodySchema.parse({
        name: "  Urgent asks  ",
        query: '  is:open type:ask -is:snoozed "launch gate"  ',
      });
      expect(res).toEqual({
        name: "Urgent asks",
        query: 'is:open type:ask -is:snoozed "launch gate"',
      });

      const withPos = InboxSavedFilterCreateBodySchema.parse({
        name: "Claude Live",
        query: "agent:live agent:claude-code",
        position: 3,
      });
      expect(withPos.position).toBe(3);
    });

    it("rejects empty, over-cap, or control-char names", () => {
      expect(
        InboxSavedFilterCreateBodySchema.safeParse({
          name: "   ",
          query: "is:unread",
        }).success,
      ).toBe(false);
      expect(
        InboxSavedFilterCreateBodySchema.safeParse({
          name: "a".repeat(INBOX_SAVED_FILTER_NAME_MAX + 1),
          query: "is:unread",
        }).success,
      ).toBe(false);
      expect(
        InboxSavedFilterCreateBodySchema.safeParse({
          name: "bad\nname",
          query: "is:unread",
        }).success,
      ).toBe(false);
    });

    it("rejects empty, invalid, or over-cap queries via parseInboxQuery", () => {
      const invalidQueries = [
        "",
        "   ",
        "unknown:value",
        "is:bogus",
        "type:bogus",
        "updated:not-a-date",
        'is:unread "unterminated quote',
        "from:",
        "a".repeat(INBOX_SAVED_FILTER_QUERY_MAX + 1),
        Array.from({ length: 21 }, (_, i) => `term${i}`).join(" "),
        "is:unread\u0007",
      ];
      for (const query of invalidQueries) {
        expect(
          InboxSavedFilterCreateBodySchema.safeParse({ name: "Test", query })
            .success,
          `query=${JSON.stringify(query)}`,
        ).toBe(false);
      }
    });

    it("rejects unknown fields and invalid positions", () => {
      expect(
        InboxSavedFilterCreateBodySchema.safeParse({
          name: "Test",
          query: "is:unread",
          extra: true,
        }).success,
      ).toBe(false);
      expect(
        InboxSavedFilterCreateBodySchema.safeParse({
          name: "Test",
          query: "is:unread",
          position: -1,
        }).success,
      ).toBe(false);
    });
  });

  describe("InboxSavedFilterPatchBodySchema", () => {
    it("accepts partial updates and rejects empty patches", () => {
      expect(InboxSavedFilterPatchBodySchema.safeParse({}).success).toBe(false);
      expect(
        InboxSavedFilterPatchBodySchema.parse({ name: "  Renamed  " }),
      ).toEqual({ name: "Renamed" });
      expect(
        InboxSavedFilterPatchBodySchema.parse({ query: "is:unread" }),
      ).toEqual({ query: "is:unread" });
      expect(InboxSavedFilterPatchBodySchema.parse({ position: 0 })).toEqual({
        position: 0,
      });
      expect(
        InboxSavedFilterPatchBodySchema.safeParse({ query: "bogus:1" }).success,
      ).toBe(false);
    });
  });

  describe("InboxSavedFiltersResponseSchema", () => {
    it("parses well-formed saved filter list responses", () => {
      const now = new Date().toISOString();
      const parsed = InboxSavedFiltersResponseSchema.parse({
        filters: [
          {
            id: "f1",
            name: "Unread",
            query: "is:unread",
            position: 0,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
      expect(parsed.filters).toHaveLength(1);
    });
  });

  describe("InboxBulkBodySchema & InboxBulkResponseSchema", () => {
    it("accepts exactly one bounded withdrawal target and rejects unrelated fields", () => {
      const byIds = {
        action: "withdraw",
        itemIds: Array.from(
          { length: INBOX_BULK_MAX_ITEMS },
          (_, i) => `ask:${i}`,
        ),
      };
      const byPage = { action: "withdraw", artifactId: "art123" };
      expect(InboxBulkBodySchema.parse(byIds)).toEqual(byIds);
      expect(InboxBulkBodySchema.parse(byPage)).toEqual(byPage);
      for (const bad of [
        { ...byPage, ...byIds },
        { ...byIds, itemIds: [] },
        { ...byIds, itemIds: [...byIds.itemIds, "extra"] },
        { ...byPage, until: "hour" },
        { action: "withdraw" },
      ])
        expect(InboxBulkBodySchema.safeParse(bad).success).toBe(false);
    });

    it("accepts actions with either itemIds or artifactId", () => {
      expect(
        InboxBulkBodySchema.parse({ action: "done", itemIds: ["i1", "i2"] }),
      ).toEqual({ action: "done", itemIds: ["i1", "i2"] });
      expect(
        InboxBulkBodySchema.parse({ action: "read", artifactId: "art123" }),
      ).toEqual({ action: "read", artifactId: "art123" });
      for (const until of [
        "1h",
        "4h",
        "tomorrow",
        "next_week",
        "hour",
        "morning",
        "2027-01-15T09:00:00Z",
      ]) {
        expect(
          InboxBulkBodySchema.safeParse({
            action: "snooze",
            until,
            timeZone: "Europe/Paris",
            itemIds: ["ask:c1"],
          }).success,
          `until=${until}`,
        ).toBe(true);
      }
      expect(
        InboxBulkBodySchema.parse({
          action: "mute_source",
          artifactId: "art123",
        }),
      ).toEqual({ action: "mute_source", artifactId: "art123" });
      expect(
        InboxBulkBodySchema.parse({
          action: "mute_source",
          muteKind: "agent",
          itemIds: ["ask:c1"],
        }),
      ).toEqual({
        action: "mute_source",
        muteKind: "agent",
        itemIds: ["ask:c1"],
      });
    });

    it("enforces itemIds XOR artifactId and itemIds 1..50 bounds", () => {
      expect(InboxBulkBodySchema.safeParse({ action: "read" }).success).toBe(
        false,
      );
      expect(
        InboxBulkBodySchema.safeParse({
          action: "read",
          itemIds: ["a"],
          artifactId: "art1",
        }).success,
      ).toBe(false);
      expect(
        InboxBulkBodySchema.safeParse({ action: "read", itemIds: [] }).success,
      ).toBe(false);
      expect(
        InboxBulkBodySchema.safeParse({
          action: "read",
          itemIds: Array.from(
            { length: INBOX_BULK_MAX_ITEMS + 1 },
            (_, i) => `id${i}`,
          ),
        }).success,
      ).toBe(false);
      expect(
        InboxBulkBodySchema.safeParse({
          action: "read",
          itemIds: Array.from(
            { length: INBOX_BULK_MAX_ITEMS },
            (_, i) => `id${i}`,
          ),
        }).success,
      ).toBe(true);
    });

    it("rejects invalid snooze parameters and unknown actions", () => {
      expect(
        InboxBulkBodySchema.safeParse({
          action: "snooze",
          itemIds: ["ask:c1"],
        }).success,
      ).toBe(false);
      expect(
        InboxBulkBodySchema.safeParse({
          action: "snooze",
          until: "forever",
          itemIds: ["ask:c1"],
        }).success,
      ).toBe(false);
      expect(
        InboxBulkBodySchema.safeParse({
          action: "snooze",
          until: "1h",
          timeZone: "Mars/Olympus",
          itemIds: ["ask:c1"],
        }).success,
      ).toBe(false);
      expect(
        InboxBulkBodySchema.safeParse({
          action: "archive",
          itemIds: ["a"],
        }).success,
      ).toBe(false);
    });

    it("parses InboxBulkResponseSchema", () => {
      expect(
        InboxBulkResponseSchema.parse({
          ok: true,
          action: "done",
          updated: 3,
          skipped: 1,
        }),
      ).toEqual({ ok: true, action: "done", updated: 3, skipped: 1 });
    });
  });
});
