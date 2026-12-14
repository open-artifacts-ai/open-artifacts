import { describe, expect, it } from "vitest";
import {
  DESKTOP_FEED_CURSOR_MAX,
  DesktopFeedQuerySchema,
  DesktopFeedSchema,
  INBOX_READ_MAX_THREADS,
  InboxMuteBodySchema,
  InboxMutesSchema,
  InboxReadBodySchema,
  InboxSchema,
  NotificationPrefsSchema,
  PushPayloadSchema,
  PushSubscribeBodySchema,
  PushSubscriptionPatchBodySchema,
  PushSubscriptionsSchema,
} from "../src/index.js";

const item = {
  id: "i1",
  level: "needs_you",
  kind: "ask",
  urgency: "waiting",
  waitingSince: "2026-11-14T00:00:00Z",
  artifact: { id: "a1", title: "Plan" },
  actor: { kind: "agent", name: "builder", me: false },
  text: "Which one?",
  href: "/a/a1",
  createdAt: "2026-11-14T00:00:00Z",
  readAt: null,
};
const prefs = {
  needsYou: { inApp: true, browser: true },
  updates: { inApp: true, browser: false },
  browserAllAsks: false,
  quietHours: { start: "22:00", end: "07:30" },
  timeZone: "America/New_York",
  lockScreenDetail: false,
};

describe("notifications contract", () => {
  it("parses valid samples", () => {
    expect(
      InboxSchema.safeParse({
        needsYou: [item],
        later: [],
        updates: [{ ...item, level: "update", kind: "comment", actor: null }],
        cursor: null,
        counts: { needsYou: 1, unreadUpdates: 1 },
      }).success,
    ).toBe(true);
    expect(NotificationPrefsSchema.safeParse(prefs).success).toBe(true);
    expect(
      NotificationPrefsSchema.safeParse({ ...prefs, quietHours: null }).success,
    ).toBe(true);
    expect(
      PushSubscribeBodySchema.safeParse({
        endpoint: "https://push.example/abc",
        keys: { p256dh: "BAb-_1", auth: "x-_9" },
      }).success,
    ).toBe(true);
    expect(
      PushPayloadSchema.safeParse({
        v: 1,
        title: "t",
        body: "b",
        href: "/a/a1",
        tag: "x",
      }).success,
    ).toBe(true);
  });

  it.each(["//evil", "https://x", "javascript:x"])(
    "rejects href %s",
    (href) => {
      expect(
        InboxSchema.shape.needsYou.element.safeParse({ ...item, href }).success,
      ).toBe(false);
      expect(
        PushPayloadSchema.safeParse({
          v: 1,
          title: "t",
          body: "b",
          href,
          tag: "x",
        }).success,
      ).toBe(false);
    },
  );

  it("updates.browser is a switch; a browser has its own switches", () => {
    expect(
      NotificationPrefsSchema.safeParse({
        ...prefs,
        updates: { inApp: true, browser: true },
      }).success,
    ).toBe(true);
    expect(
      PushSubscriptionsSchema.safeParse({
        items: [
          {
            id: "s1",
            label: "Chrome on this Mac",
            createdAt: "2026-11-18T10:00:00Z",
            lastSentAt: null,
            needsYou: true,
            updates: false,
          },
        ],
      }).success,
    ).toBe(true);
    expect(PushSubscriptionPatchBodySchema.safeParse({}).success).toBe(false);
    expect(
      PushSubscriptionPatchBodySchema.safeParse({ updates: true }).success,
    ).toBe(true);
    expect(
      PushSubscriptionPatchBodySchema.safeParse({ x: 1, updates: true })
        .success,
    ).toBe(false);
  });

  it("rejects bad quiet hours and push endpoints", () => {
    expect(
      NotificationPrefsSchema.safeParse({
        ...prefs,
        quietHours: { start: "24:00", end: "07:00" },
      }).success,
    ).toBe(false);
    expect(
      PushSubscribeBodySchema.safeParse({
        endpoint: "http://x.example/",
        keys: { p256dh: "a", auth: "b" },
      }).success,
    ).toBe(false);
  });

  it("checks href by resolution", () => {
    const el = InboxSchema.shape.needsYou.element;
    for (const href of [
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
    ])
      expect(el.safeParse({ ...item, href }).success).toBe(false);
    const enc = "/%09/evil.example";
    expect(new URL(enc, "https://x.invalid").origin).toBe("https://x.invalid");
    expect(el.safeParse({ ...item, href: enc }).success).toBe(true);
    expect(el.safeParse({ ...item, href: "/a/x#c" }).success).toBe(true);
  });

  it("parses away, agentId and mutes", () => {
    const el = InboxSchema.shape.needsYou.element;
    expect(
      el.safeParse({
        ...item,
        kind: "away",
        away: { since: "2026-11-14T00:00:00Z", count: 3, pages: 1 },
      }).success,
    ).toBe(true);
    expect(
      el.safeParse({ ...item, away: { since: "x", count: -1 } }).success,
    ).toBe(false);
    expect(
      InboxMutesSchema.safeParse({
        items: [{ kind: "agent", id: "a", name: "A" }],
      }).success,
    ).toBe(true);
    expect(
      InboxMuteBodySchema.safeParse({ kind: "page", id: "p" }).success,
    ).toBe(true);
    expect(InboxMuteBodySchema.safeParse({ kind: "x", id: "p" }).success).toBe(
      false,
    );
  });

  it("allows a null artifact only for role, away and machine_update", () => {
    const el = InboxSchema.shape.needsYou.element;
    expect(el.safeParse({ ...item, artifact: null }).success).toBe(false);
    expect(
      el.safeParse({ ...item, kind: "mention", artifact: null }).success,
    ).toBe(false);
    expect(
      el.safeParse({
        ...item,
        kind: "role",
        artifact: null,
        role: {
          proposalId: "p1",
          action: "set",
          name: "OA Platform",
          namespace: "ns",
          agentName: "builder",
          priorHolderName: null,
          holder: null,
          expiresAt: "2026-11-14T00:00:00Z",
        },
      }).success,
    ).toBe(true);
    expect(
      el.safeParse({ ...item, kind: "away", artifact: null }).success,
    ).toBe(true);
    expect(
      el.safeParse({ ...item, kind: "machine_update", artifact: null }).success,
    ).toBe(true);
    // The kinds removed in #3024 step 5 no longer parse at all.
    expect(
      el.safeParse({ ...item, kind: "proposal", artifact: null }).success,
    ).toBe(false);
    expect(
      el.safeParse({ ...item, kind: "member_set_up", artifact: null }).success,
    ).toBe(false);
  });

  it("parses actor animal and away pages", () => {
    const el = InboxSchema.shape.needsYou.element;
    const actor = {
      kind: "agent",
      name: "b",
      me: false,
      for: "Leo",
      linked: true,
      product: "Claude Code",
      animal: { id: "fox", color: 2 },
    };
    expect(el.safeParse({ ...item, actor }).success).toBe(true);
    expect(
      el.safeParse({
        ...item,
        actor: { ...actor, animal: { id: "fox", color: -1 } },
      }).success,
    ).toBe(false);
    const away = { since: "2026-11-14T00:00:00Z", count: 3, pages: 2 };
    expect(el.safeParse({ ...item, kind: "away", away }).success).toBe(true);
    expect(
      el.safeParse({ ...item, kind: "away", away: { ...away, pages: -1 } })
        .success,
    ).toBe(false);
    expect(
      el.safeParse({
        ...item,
        kind: "away",
        away: { since: away.since, count: 1 },
      }).success,
    ).toBe(false);
  });
});

describe("InboxItem excerpt (#2570)", () => {
  const item = (excerpt: string) =>
    InboxSchema.safeParse({
      needsYou: [],
      later: [],
      updates: [
        {
          id: "itm:m",
          level: "update",
          kind: "mention",
          artifact: { id: "a1", title: "Plan" },
          actor: { kind: "user", name: "Sam", me: false },
          text: "Sam mentioned you",
          excerpt,
          href: "/a/a1",
          createdAt: "2026-11-14T10:00:00.000Z",
          readAt: null,
        },
      ],
      cursor: null,
      counts: { needsYou: 0, unreadUpdates: 1 },
    }).success;

  it("counts 120 characters as the server does: code points, not UTF-16 units", () => {
    expect(item("🎉".repeat(120))).toBe(true);
    expect(item("🎉".repeat(121))).toBe(false);
    expect(item("a".repeat(120))).toBe(true);
    expect(item("a".repeat(121))).toBe(false);
  });
});

describe("InboxReadBodySchema thread limit", () => {
  const ids = (n: number, prefix = "th") =>
    Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}`);

  it("caps combined deduplicated threadId + threadIds at INBOX_READ_MAX_THREADS", () => {
    const maxIds = ids(INBOX_READ_MAX_THREADS);
    // 500 distinct threadIds alone: valid.
    expect(
      InboxReadBodySchema.safeParse({ artifactId: "a1", threadIds: maxIds })
        .success,
    ).toBe(true);
    // 500 distinct threadIds + threadId already present in threadIds (500 distinct total): valid.
    expect(
      InboxReadBodySchema.safeParse({
        artifactId: "a1",
        threadId: maxIds[0],
        threadIds: maxIds,
      }).success,
    ).toBe(true);
    // 499 distinct threadIds + 1 distinct threadId (500 distinct total): valid.
    expect(
      InboxReadBodySchema.safeParse({
        artifactId: "a1",
        threadId: "th-extra",
        threadIds: ids(INBOX_READ_MAX_THREADS - 1),
      }).success,
    ).toBe(true);
    // 500 distinct threadIds + 1 new distinct threadId (501 distinct total): rejected.
    expect(
      InboxReadBodySchema.safeParse({
        artifactId: "a1",
        threadId: "th-501",
        threadIds: maxIds,
      }).success,
    ).toBe(false);
  });
});

describe("desktop feed contract (#4270)", () => {
  const ask = {
    id: "ask:c1",
    kind: "ask",
    artifact: { id: "a1", title: "Plan" },
    actor: { kind: "agent", name: "scout", me: false },
    text: "Ship it today?",
    href: "/a/a1?thread=t1",
    createdAt: "2026-11-14T00:00:00Z",
  };
  const feed = { items: [ask], cursor: "abc", counts: { asks: 1 } };

  it("parses an ask, a reply and a mention", () => {
    for (const kind of ["ask", "reply", "mention"])
      expect(
        DesktopFeedSchema.safeParse({ ...feed, items: [{ ...ask, kind }] })
          .success,
        kind,
      ).toBe(true);
    expect(DesktopFeedSchema.safeParse({ ...feed, items: [] }).success).toBe(
      true,
    );
  });

  it("refuses another kind, a page-less item, an off-site link and a missing cursor", () => {
    const bad = [
      { ...feed, items: [{ ...ask, kind: "share" }] },
      { ...feed, items: [{ ...ask, artifact: null }] },
      {
        ...feed,
        items: [{ ...ask, href: "https://artifacts.example.com/a/a1" }],
      },
      { ...feed, items: [{ ...ask, href: "//artifacts.example.com/a/a1" }] },
      { items: [ask], counts: { asks: 1 } },
      { ...feed, counts: { asks: -1 } },
    ];
    for (const b of bad)
      expect(DesktopFeedSchema.safeParse(b).success).toBe(false);
  });

  it("the query takes no cursor or one of bounded length", () => {
    expect(DesktopFeedQuerySchema.safeParse({}).success).toBe(true);
    expect(DesktopFeedQuerySchema.safeParse({ since: "abc" }).success).toBe(
      true,
    );
    expect(DesktopFeedQuerySchema.safeParse({ since: "" }).success).toBe(false);
    expect(
      DesktopFeedQuerySchema.safeParse({
        since: "a".repeat(DESKTOP_FEED_CURSOR_MAX + 1),
      }).success,
    ).toBe(false);
  });
});
