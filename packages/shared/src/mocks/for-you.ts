/**
 * MSW mock of the For you inbox (#2512): R.meInbox and its writes, in memory
 * per createHandlers, with Design's examples. Without a variant there are no
 * handlers and /me carries no `inbox`, as on a server without it: no bell.
 */
import { type HttpHandler, HttpResponse, http } from "msw";
import type { ErrorCode } from "../errors.js";
import {
  type Inbox,
  type InboxItem,
  InboxLaterBodySchema,
  type InboxMute,
  InboxMuteBodySchema,
  type InboxMutes,
  InboxReadBodySchema,
  type NotificationPrefs,
  NotificationPrefsSchema,
  PushSubscribeBodySchema,
  type PushSubscriptions,
} from "../inbox.js";
import { InboxBulkBodySchema } from "../inbox-triage.js";
import { R } from "../routes.js";
import { MOCK_HELD_ID } from "./agent-asks.js";
import { FOR_YOU_ASK } from "./comments.js";

/**
 * mixed: two need you (a waiting ask, a mention) and two updates.
 * calm: nothing needs you; "While you were away" and two updates.
 * empty: nothing at all (first time).
 * back: the mention is back from Later.
 * handover: one role handover card (#3132; pair with bus, its proposal is the bus fixture's).
 * held: one held request of someone else asking your agent (#2577; pair with agentAsks).
 * error: as mixed, but the list itself fails to load (the bell still counts).
 */
export type ForYouVariant =
  | "mixed"
  | "calm"
  | "empty"
  | "back"
  | "held"
  | "handover"
  | "error";

type Deps = {
  variant?: ForYouVariant;
  /** The "Landing page" fixture: the ask is seeded there. */
  landingId: string;
  /** Another fixture page the updates open. */
  otherId: string;
  err: (code: ErrorCode, message: string) => Response;
  /** Whether the seeded ask still waits for the caller (answered asks leave). */
  askOpen: (id: string, thread: string) => boolean;
  now?: () => number;
};

const MIN = 60_000;
/** The role proposal the "handover" variant's card is about: the bus fixture's pending one. */
export const MOCK_ROLE_PROPOSAL_ID = "BpA1nPqRsTu4vWxY";
/** Updates per page of R.meInbox. */
export const INBOX_MOCK_PAGE = 20;

export function createForYouMock(d: Deps): {
  handlers: HttpHandler[];
  /** Me.inbox, or undefined when the variant is off. */
  counts: () => Inbox["counts"] | undefined;
  /** #3132: answers the handover card `proposalId` (it leaves Needs you); false when none such. */
  answerRole: (proposalId: string) => boolean;
} {
  if (!d.variant)
    return { handlers: [], counts: () => undefined, answerRole: () => false };
  const now = d.now ?? Date.now;
  const ago = (ms: number) => new Date(now() - ms).toISOString();
  const page = (id: string, title: string) => ({ id, title });
  /** A linked agent, as comments show one (CommentAuthor). */
  const agent = (name: string, animal: string, color: number) => ({
    kind: "agent" as const,
    name,
    for: "Ada Lovelace",
    linked: true,
    product: "Claude Code",
    animal: { id: animal, color },
    me: false,
  });
  const person = (name: string) => ({
    kind: "user" as const,
    name,
    me: false,
  });
  const ask: InboxItem = {
    id: `ask:${FOR_YOU_ASK.comment}`,
    level: "needs_you",
    kind: "ask",
    urgency: "waiting",
    waitingSince: ago(4 * MIN),
    artifact: page(d.landingId, "Open Artifacts Asks"),
    actor: agent("OA Manager", "owl", 4),
    agentKey: "agent:manager",
    text: "OA Manager asks: Ship the landing with the waitlist?",
    href: `/a/${d.landingId}?thread=${FOR_YOU_ASK.thread}`,
    createdAt: ago(4 * MIN),
    readAt: null,
  };
  /** Design v10: a mention that needs you, with Open and Later. */
  const mention = (back: boolean): InboxItem =>
    ({
      id: "itm:mention1",
      level: "needs_you",
      kind: "mention",
      artifact: page(d.otherId, "Pricing table"),
      actor: person("Sam Rivera"),
      text: "Sam Rivera mentioned you",
      // #2570 (contract v7, PROVISIONAL): the comment's quote on a mention.
      excerpt: "Can you check the yearly numbers?",
      href: `/a/${d.otherId}`,
      createdAt: ago(back ? 26 * 60 * MIN : 20 * MIN),
      readAt: null,
      ...(back
        ? {
            backFromLater: true as const,
            later: { until: ago(MIN), used: true as const },
          }
        : {}),
    }) as InboxItem;
  const update = (
    id: string,
    kind: InboxItem["kind"],
    text: string,
    title: string,
    at: number,
    read: boolean,
    actor: InboxItem["actor"],
    agentKey?: string,
  ): InboxItem => ({
    id,
    level: "update",
    kind,
    artifact: page(d.otherId, title),
    actor,
    ...(agentKey ? { agentKey } : {}),
    text,
    href: `/a/${d.otherId}`,
    createdAt: ago(at),
    readAt: read ? ago(at - MIN) : null,
  });
  const design = agent("OA Design", "fox", 1);
  let needsYou: InboxItem[] = [];
  let later: InboxItem[] = [];
  let updates: InboxItem[] = [];
  if (d.variant === "mixed" || d.variant === "error") {
    needsYou = [ask, mention(false)];
    updates = [
      update(
        "itm:reply1",
        "reply",
        "OA Design replied",
        "Landing page: direction B",
        60 * MIN,
        false,
        design,
        "agent:design",
      ),
      update(
        "itm:decided1",
        "decision",
        "Sam decided: Yearly first",
        "Pricing table",
        120 * MIN,
        true,
        person("Sam Rivera"),
      ),
    ];
  }
  if (d.variant === "calm") {
    // Since 22:00 the caller's time, the evening before.
    const since = new Date(now());
    if (since.getHours() < 22) since.setDate(since.getDate() - 1);
    since.setHours(22, 0, 0, 0);
    updates = [
      {
        id: "itm:away1",
        level: "update",
        kind: "away",
        away: { since: since.toISOString(), count: 6, pages: 3 },
        artifact: null,
        actor: null,
        text: "While you were away",
        href: "/",
        createdAt: ago(2 * MIN),
        readAt: null,
      },
      update(
        "itm:reply2",
        "reply",
        "OA Docs replied",
        "Setup guide",
        12 * MIN,
        false,
        agent("OA Docs", "otter", 5),
        "agent:docs",
      ),
      update(
        "itm:share1",
        "share",
        "Maya shared a page with you",
        "Q4 launch plan",
        26 * 60 * MIN,
        true,
        person("Maya Chen"),
      ),
    ];
  }
  if (d.variant === "back") needsYou = [mention(true)];
  if (d.variant === "handover")
    needsYou = [
      {
        id: `role:${MOCK_ROLE_PROPOSAL_ID}`,
        level: "needs_you",
        kind: "role",
        urgency: "approval",
        artifact: null,
        actor: null,
        role: {
          proposalId: MOCK_ROLE_PROPOSAL_ID,
          action: "repoint",
          name: "manager",
          namespace: "github.com/open-artifacts-ai/open-artifacts",
          agentName: "oa-design",
          priorHolderName: "oa-manager",
          priorMachine: "laptop",
          targetMachine: "workstation",
          holder: { state: "away", since: ago(40 * MIN) },
          expiresAt: new Date(now() + 23 * 60 * MIN).toISOString(),
        },
        text: "A new session on the workstation wants to take over manager from the laptop session (away 40 min).",
        href: "/agents/roles",
        createdAt: ago(5 * MIN),
        readAt: null,
      },
    ];
  if (d.variant === "held")
    needsYou = [
      {
        id: `request:${MOCK_HELD_ID}`,
        level: "needs_you",
        kind: "request",
        urgency: "approval",
        waitingSince: ago(15 * MIN),
        artifact: page(d.landingId, "Launch status"),
        actor: person("Dev Patel"),
        text: "Dev Patel wants to ask your agent",
        href: `/a/${d.landingId}`,
        createdAt: ago(15 * MIN),
        readAt: null,
      },
    ];

  const open = () =>
    needsYou.filter((x) => {
      if (x.kind !== "ask" || !x.artifact) return true;
      const thread = new URL(x.href, "https://x.invalid").searchParams.get(
        "thread",
      );
      return !thread || d.askOpen(x.artifact.id, thread);
    });
  const counts = () => ({
    needsYou: open().length,
    unreadUpdates: updates.filter((x) => x.kind !== "away" && x.readAt === null)
      .length,
  });
  // Design's screen 4: one agent and one page muted already.
  const mutes: InboxMutes["items"] =
    d.variant === "mixed"
      ? [
          { kind: "agent", id: "agent:polish", name: "OA Polish" },
          { kind: "page", id: "WeeklyNumbers001", name: "Weekly numbers" },
        ]
      : [];
  /** The server's defaults: browser off, quiet hours off, details hidden. */
  let prefs: NotificationPrefs = {
    needsYou: { inApp: true, browser: false },
    updates: { inApp: true, browser: false },
    browserAllAsks: false,
    quietHours: d.variant === "mixed" ? { start: "22:00", end: "07:30" } : null,
    timeZone: "UTC",
    lockScreenDetail: false,
  };
  /** A mute's name, as the server would know it. */
  const nameOf = (kind: string, id: string) => {
    const all = [...needsYou, ...later, ...updates];
    if (kind === "agent")
      return all.find((x) => x.agentKey === id)?.actor?.name ?? id;
    return all.find((x) => x.artifact?.id === id)?.artifact?.title ?? id;
  };
  const done = () => new HttpResponse(null, { status: 204 });
  /** This mock's push subscriptions (one per browser that turned it on). */
  const subs: PushSubscriptions["items"] = [];
  const readNow = (x: InboxItem) =>
    x.readAt === null ? { ...x, readAt: ago(0) } : x;
  return {
    counts,
    answerRole: (proposalId) => {
      const had = needsYou.some((x) => x.id === `role:${proposalId}`);
      needsYou = needsYou.filter((x) => x.id !== `role:${proposalId}`);
      return had;
    },
    handlers: [
      // Updates page by INBOX_MOCK_PAGE; the cursor is the next offset.
      http.get(`*${R.meInbox}`, ({ request }) => {
        if (d.variant === "error")
          return d.err("bad_request", "The list failed to load");
        const sp = new URL(request.url).searchParams;
        const from = Number(sp.get("cursor") ?? 0);
        const unreadOnly = sp.get("unread") === "1";
        const source = unreadOnly
          ? updates.filter((x) => x.readAt === null)
          : updates;
        const next = from + INBOX_MOCK_PAGE;
        return HttpResponse.json({
          needsYou: open(),
          later,
          updates: source.slice(from, next),
          cursor: next < source.length ? String(next) : null,
          counts: counts(),
        } satisfies Inbox);
      }),
      http.post(`*${R.meInboxRead}`, async ({ request }) => {
        const p = InboxReadBodySchema.safeParse(await request.json());
        if (!p.success) return d.err("bad_request", "Invalid body");
        let read = 0;
        if ("ids" in p.data) {
          const ids = new Set(p.data.ids);
          updates = updates.map((x) => {
            if (!ids.has(x.id)) return x;
            if (x.readAt === null) read += 1;
            return readNow(x);
          });
        } else {
          const { artifactId, threadId, threadIds, seenThrough } = p.data;
          const filterThreads =
            threadId !== undefined || threadIds !== undefined
              ? new Set([...(threadId ? [threadId] : []), ...(threadIds ?? [])])
              : null;
          const cutoff =
            seenThrough !== undefined ? Date.parse(seenThrough) : null;
          updates = updates.map((x) => {
            if (x.readAt !== null || x.artifact?.id !== artifactId) return x;
            if (filterThreads) {
              const t = new URL(x.href, "https://x.invalid").searchParams.get(
                "thread",
              );
              if (!t || !filterThreads.has(t)) return x;
            }
            if (cutoff !== null && !Number.isNaN(cutoff)) {
              const itemAt = Date.parse(x.createdAt);
              if (!Number.isNaN(itemAt) && itemAt > cutoff) return x;
            }
            read += 1;
            return readNow(x);
          });
        }
        return HttpResponse.json({ read });
      }),
      http.post(`*${R.meInboxReadAll}`, () => {
        let read = 0;
        updates = updates.map((x) => {
          if (x.readAt === null && x.kind !== "away") read += 1;
          return readNow(x);
        });
        return HttpResponse.json({ read });
      }),
      http.post("*/api/v1/me/inbox/:id/later", async ({ request, params }) => {
        const p = InboxLaterBodySchema.safeParse(await request.json());
        if (!p.success) return d.err("bad_request", "Invalid body");
        const it = needsYou.find((x) => x.id === params.id);
        if (!it) return d.err("not_found", "Not found");
        if (it.later || it.backFromLater)
          return d.err("later_used", "Already put off once");
        // "morning": 08:00 the next day (the server uses prefs.timeZone).
        const t = new Date(now());
        if (p.data.until === "hour") t.setTime(now() + 60 * MIN);
        else {
          t.setDate(t.getDate() + 1);
          t.setHours(8, 0, 0, 0);
        }
        const moved: InboxItem = {
          ...it,
          later: { until: t.toISOString(), used: true },
        };
        needsYou = needsYou.filter((x) => x !== it);
        later = [...later, moved];
        return HttpResponse.json(moved);
      }),
      // #4554 swipe left to snooze: snooze and unsnooze by id (asks, held
      // requests and mentions; the bulk route's other actions are the Inbox's).
      http.post(`*${R.inboxBulk}`, async ({ request }) => {
        const p = InboxBulkBodySchema.safeParse(await request.json());
        if (!p.success) return d.err("bad_request", "Invalid body");
        const b = p.data;
        if (b.action !== "snooze" && b.action !== "unsnooze")
          return d.err("bad_request", "Not in this mock");
        const ids = new Set(b.itemIds ?? []);
        const ok = (x: InboxItem) =>
          ids.has(x.id) &&
          (x.kind === "ask" || x.kind === "request" || x.kind === "mention");
        let updated = 0;
        if (b.action === "snooze") {
          const hour = now() + 60 * MIN;
          const t =
            b.until === "1h" || b.until === "hour"
              ? new Date(hour)
              : b.until === "4h"
                ? new Date(now() + 4 * 60 * MIN)
                : Number.isNaN(Date.parse(b.until))
                  ? (() => {
                      const x = new Date(now());
                      x.setDate(x.getDate() + 1);
                      x.setHours(8, 0, 0, 0);
                      return x;
                    })()
                  : new Date(b.until);
          const moving = needsYou.filter(
            (x) => ok(x) && !x.later && !x.backFromLater,
          );
          updated = moving.length;
          needsYou = needsYou.filter((x) => !moving.includes(x));
          later = [
            ...later,
            ...moving.map((x) => ({
              ...x,
              later: { until: t.toISOString(), used: true as const },
            })),
          ];
        } else {
          const waking = later.filter(ok);
          updated = waking.length;
          later = later.filter((x) => !waking.includes(x));
          needsYou = [
            ...waking.map(({ later: _l, ...x }) => x as InboxItem),
            ...needsYou,
          ];
        }
        return HttpResponse.json({
          ok: true,
          action: b.action,
          updated,
          skipped: ids.size - updated,
        });
      }),
      http.get(`*${R.meNotificationPrefs}`, () => HttpResponse.json(prefs)),
      http.put(`*${R.meNotificationPrefs}`, async ({ request }) => {
        const p = NotificationPrefsSchema.safeParse(await request.json());
        if (!p.success) return d.err("bad_request", "Invalid body");
        prefs = p.data;
        return HttpResponse.json(prefs);
      }),
      http.get(`*${R.meInboxMutes}`, () =>
        HttpResponse.json({ items: mutes } satisfies InboxMutes),
      ),
      // A mute stops push only: every item stays listed.
      http.post(`*${R.meInboxMutes}`, async ({ request }) => {
        const p = InboxMuteBodySchema.safeParse(await request.json());
        if (!p.success) return d.err("bad_request", "Invalid body");
        const b = p.data;
        // #2921: a thread agent or a connection, as the server would resolve them.
        const m: InboxMute =
          "grantId" in b
            ? { kind: "agent", id: `g:${b.grantId}`, name: "Connection" }
            : "agentKey" in b
              ? { kind: "agent", id: `mock:${b.agentKey}`, name: "Agent" }
              : { ...b, name: nameOf(b.kind, b.id) };
        if (!mutes.some((x) => x.kind === m.kind && x.id === m.id))
          mutes.push(m);
        return HttpResponse.json(m satisfies InboxMute);
      }),
      // #2921: unmute a thread agent by its body (the page has no id).
      http.delete(`*${R.meInboxMutes}`, async ({ request }) => {
        const p = InboxMuteBodySchema.safeParse(await request.json());
        if (!p.success || !("agentKey" in p.data))
          return d.err("bad_request", "Invalid body");
        const id = `mock:${p.data.agentKey}`;
        const i = mutes.findIndex((m) => m.kind === "agent" && m.id === id);
        if (i >= 0) mutes.splice(i, 1);
        return done();
      }),
      http.delete("*/api/v1/me/inbox/mutes/:kind/:id", ({ params }) => {
        const i = mutes.findIndex(
          (m) => m.kind === params.kind && m.id === params.id,
        );
        if (i >= 0) mutes.splice(i, 1);
        return done();
      }),
      // #2512 slice 3: web push. The key is a stand-in (65 bytes, base64url).
      http.get(`*${R.mePushKey}`, () =>
        HttpResponse.json({
          publicKey:
            "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
        }),
      ),
      http.get(`*${R.mePushSubscriptions}`, () =>
        HttpResponse.json({ items: subs }),
      ),
      http.post(`*${R.mePushSubscriptions}`, async ({ request }) => {
        const p = PushSubscribeBodySchema.safeParse(await request.json());
        if (!p.success) return d.err("bad_request", "Invalid body");
        const id = `sub_${subs.length + 1}`;
        subs.push({
          id,
          label: p.data.label ?? null,
          createdAt: ago(0),
          lastSentAt: null,
          needsYou: true,
          updates: prefs.updates.browser,
        });
        return HttpResponse.json({ id }, { status: 201 });
      }),
      http.delete("*/api/v1/me/push/subscriptions/:id", ({ params }) => {
        const i = subs.findIndex((x) => x.id === params.id);
        if (i >= 0) subs.splice(i, 1);
        return done();
      }),
    ],
  };
}
