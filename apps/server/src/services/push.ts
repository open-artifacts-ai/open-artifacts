// #2512 S5, #3024: browser push for what needs a member. One set of account
// choices (notification prefs: what interrupts them, a pause, quiet hours, lock
// screen). A subscription row is one enrolled device (an address, keys, a
// label); an endpoint belongs to one member at a time. A new Needs-you item (or
// one back from Later) is queued for a member whose account interrupts for it
// and who has a device, and its delivery event sends what is due to every
// device: held for the 10-minute bundle, for quiet hours and for a pause, one
// notification for everything due. Replies in your threads and shares interrupt
// only at the "everything" level. The text is written here and never taken from
// a client. The question shows only with lockScreenDetail.
import {
  BUS_PERMISSION_WAIT_LABELS,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  newId,
  type PushPayload,
  type PushSubscribeBody,
  type PushSubscriptionPatchBody,
  type PushSubscriptions,
  type PushTestResult,
  roleCardPath,
  stripNameControls,
  viewerPath,
} from "@oa/shared";
import {
  accessCtx,
  accessLevels,
  callerOf,
  capOfCaller,
  meetsLevel,
} from "../auth/authz.js";
import { can, capsReads, isGuestRole } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { SystemRow } from "../db/system-asks.js";
import { orgName } from "../email/templates.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import { readHeldAskStates } from "../page-reads/index.js";
import type { StoredActor } from "../runtime/comments-store.js";
import {
  agentFace,
  cleanName,
  plainAgentName,
  productOf,
} from "./agent-display.js";
import { apnsDeviceUsers, apnsTargets, sendApnsRecorded } from "./apns.js";
import { itemExcerpt } from "./inbox-items.js";
import { laterRows } from "./inbox-later.js";
import { mutedSet } from "./inbox-mutes.js";
import { getSettings } from "./members.js";
import { getPrefs, pauseState, quietState } from "./notification-prefs.js";
import { deliverTo } from "./push-devices.js";
import { pendingBindings, systemAsksOn } from "./system-ask-bindings.js";
import { standaloneSources, systemHref } from "./system-ask-inbox.js";
import { getUser } from "./users.js";
import { pushEndpointOk, pushKeysOk, pushOn, sendPush } from "./web-push.js";

/** Items within this long of the last real notification wait and go as one. */
export const BUNDLE_MS = 10 * 60_000;
/** Browsers one member may have; the oldest is dropped past it. */
export const MAX_SUBSCRIPTIONS = 10;
/** Max rows per delivery event. Remaining due rows get an immediate continuation. */
const DELIVERY_ROWS = 500;
/** A pending row older than this is stale and dropped unsent. */
const STALE_MS = 24 * 3600_000;

export const DEFAULT_BODY = "An agent is waiting for your answer";

// ---------------------------------------------------------- subscriptions

export async function listSubscriptions(
  env: Env,
  userId: string,
): Promise<PushSubscriptions> {
  const { results } = await stmt(
    env.DB,
    "select id, label, created_at, last_sent_at, last_provider_status, last_provider_reason from push_subscriptions where user_id = ?1 order by created_at, id",
  )
    .bind(userId)
    .all<{
      id: string;
      label: string | null;
      created_at: number;
      last_sent_at: number | null;
      last_provider_status: number | null;
      last_provider_reason: string | null;
    }>();
  return {
    items: results.map((r) => ({
      id: r.id,
      label: r.label,
      lastProviderStatus: r.last_provider_status,
      lastProviderReason: r.last_provider_reason,
      createdAt: new Date(r.created_at).toISOString(),
      lastSentAt: r.last_sent_at
        ? new Date(r.last_sent_at).toISOString()
        : null,
      // Projected for the existing client: an enrolled device is on for
      // Needs you; Updates are list-only and never push.
      needsYou: true,
      updates: false,
    })),
  };
}

/**
 * Registers a browser for the member. The endpoint must be a known push
 * service (SSRF). If it was another member's, it is theirs no more: one
 * browser, one member. The same member subscribing again keeps their row and
 * takes the new keys. Resolves to the subscription's id.
 */
export async function addSubscription(
  env: Env,
  userId: string,
  body: PushSubscribeBody,
): Promise<string> {
  if (!pushEndpointOk(body.endpoint))
    throw new ApiError("bad_request", "That push service isn't supported", {
      path: "endpoint",
      reason: "unsupported",
    });
  if (!(await pushKeysOk(body.keys.p256dh, body.keys.auth)))
    throw new ApiError("bad_request", "Those push keys can't be used", {
      path: "keys",
      reason: "invalid",
    });
  const label = body.label
    ? stripNameControls(body.label).trim() || null
    : null;
  const id = newId();
  const now = Date.now();
  // Enrolling a device never touches the member's account choices.
  const [, , , row] = await env.DB.batch([
    // Axe 1: gone from anyone else.
    stmt(
      env.DB,
      "delete from push_subscriptions where endpoint = ?1 and user_id <> ?2",
    ).bind(body.endpoint, userId),
    // Replace the previous endpoint atomically, including legacy rows remembered by this browser.
    stmt(
      env.DB,
      `delete from push_subscriptions where user_id = ?1 and endpoint <> ?2
      and (installation_id = ?3 or id = ?4)`,
    ).bind(
      userId,
      body.endpoint,
      body.installationId ?? null,
      body.previousSubscriptionId ?? null,
    ),
    stmt(
      env.DB,
      `insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at, installation_id)
       values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       on conflict (endpoint) do update set
         p256dh = excluded.p256dh, auth = excluded.auth,
         installation_id = coalesce(excluded.installation_id, installation_id),
         label = coalesce(excluded.label, label)`,
    ).bind(
      id,
      userId,
      body.endpoint,
      body.keys.p256dh,
      body.keys.auth,
      label,
      now,
      body.installationId ?? null,
    ),
    stmt(env.DB, "select id from push_subscriptions where endpoint = ?1").bind(
      body.endpoint,
    ),
  ]);
  // Past the cap the oldest go.
  await stmt(
    env.DB,
    `delete from push_subscriptions where user_id = ?1 and id not in (
       select id from push_subscriptions where user_id = ?1 order by created_at desc, id limit ?2)`,
  )
    .bind(userId, MAX_SUBSCRIPTIONS)
    .run();
  return (row?.results[0] as { id: string } | undefined)?.id ?? id;
}

/**
 * The existing client's per-device switch (kept for it until its own UI change).
 * A device has no switches of its own: `needsYou: false` removes this caller's
 * device (and only it); anything else changes nothing. Resolves to the
 * projected switches (an enrolled device: Needs you on, Updates off), or
 * Needs you off once removed; null when the subscription isn't the member's.
 */
export async function patchSubscription(
  env: Env,
  userId: string,
  id: string,
  body: PushSubscriptionPatchBody,
): Promise<{ needsYou: boolean; updates: boolean } | null> {
  if (body.needsYou === false)
    return (await removeSubscription(env, userId, id))
      ? { needsYou: false, updates: false }
      : null;
  const mine = await stmt(
    env.DB,
    "select 1 as x from push_subscriptions where id = ?1 and user_id = ?2",
  )
    .bind(id, userId)
    .first();
  return mine ? { needsYou: true, updates: false } : null;
}

/** Removes the member's own subscription; false when it isn't theirs or isn't there. */
export async function removeSubscription(
  env: Env,
  userId: string,
  id: string,
): Promise<boolean> {
  const r = await stmt(
    env.DB,
    "delete from push_subscriptions where id = ?1 and user_id = ?2",
  )
    .bind(id, userId)
    .run();
  return (r.meta.changes ?? 0) > 0;
}

/** #3024 step 3: the one test notification: it proves the whole path and says nothing else. */
export function testPayload(title: string): PushPayload {
  return {
    v: 1,
    title,
    body: "Test notification. It works.",
    href: "/settings/notifications",
    tag: "push-test",
  };
}

/**
 * #3024 step 3: "Send a test". One notification to every enrolled device of
 * the caller, through the same send path as an ask (never queued, so a pause or
 * quiet hours does not hold it: the person is asking right now). A device the
 * push service refuses with 404 or 410 is removed; any other refusal is
 * recorded on the device row for the settings page to show.
 */
export async function sendTestPush(
  env: Env,
  userId: string,
  now = Date.now(),
): Promise<PushTestResult> {
  const settings = await getSettings(env).catch(() => null);
  const payload = testPayload(orgName(settings?.name, env.APP_HOST));
  const { results: subs } = await stmt(
    env.DB,
    "select id, endpoint, p256dh, auth from push_subscriptions where user_id = ?1",
  )
    .bind(userId)
    .all<Sub>();
  let sent = 0;
  let removed = 0;
  for (const s of subs) {
    let r: Awaited<ReturnType<typeof sendPush>>;
    try {
      r = await sendPush(env, s, payload, now);
    } catch (e) {
      logWarn("push_test_failed", e, { subscription: s.id });
      continue;
    }
    if (r === "unusable" || r === "failed") continue;
    if (r.status === 404 || r.status === 410) {
      await stmt(env.DB, "delete from push_subscriptions where id = ?1")
        .bind(s.id)
        .run();
      removed++;
      continue;
    }
    if (r.providerBody === null) sent++;
    // #4941: record the diagnostic, leaving the account's bundle clock alone.
    const preview = r.providerBody ?? "";
    const reason = /"reason"\s*:\s*"([^"]*)"/u.exec(preview)?.[1] ?? preview;
    await stmt(
      env.DB,
      "update push_subscriptions set last_provider_status = ?1, last_provider_reason = ?2 where id = ?3",
    )
      .bind(r.status, reason || null, s.id)
      .run();
  }
  // #4453: the member's iPhones, when APNs is on for them (none otherwise).
  const phones = await apnsTargets(env, userId);
  for (const d of phones) {
    const r = await sendApnsRecorded(env, d, payload, now, "test");
    if (r.sent) sent++;
    if (r.removed) removed++;
  }
  if (sent > 0) logInfo("push_sent", { userId, ok: sent, removed, test: true });
  return { sent, devices: subs.length + phones.length };
}

// ------------------------------------------------------------------ queue

/**
 * #2921: what a mute of the asking agent matches, space-separated: its proven
 * identity, and the connection it came through (`g:<grantId>`). Null for a person.
 */
export function agentMuteKeys(
  actor: StoredActor | null | undefined,
): string | null {
  const a = actor?.agent;
  if (!a) return null;
  const keys = [
    a.identity?.identityId,
    a.via?.startsWith("g:") ? a.via : undefined,
  ].filter((k): k is string => !!k);
  return keys.length > 0 ? keys.join(" ") : null;
}

export type PushItem = {
  /** One row per (member, key): "ask:<comment id>", "later:<item id>:<until>". */
  key: string;
  /** Both are Needs-you: "ask" is new, "later" is back from Later. Updates never push. */
  kind: "ask" | "later";
  artifactId: string;
  threadId: string;
  askerName: string;
  /** The question, shown only when the member chose lock screen details. */
  excerpt: string;
  /** The asker, when it is an agent of the member: who waits on whom. */
  askerRef?: string | null;
  /** What a mute of the asking agent matches (agentMuteKeys). */
  agentKey?: string | null;
};

const IN_CHUNK = 90;

type Recipient = { id: string; waiting: number | null; last: number | null };
type LaterRow = { user_id: string; item_id: string; until: number };

/** #3024 step 3: a reply in my threads or a share is the "Everything for me" level; asks and mentions are not. */
const isInboxUpdate = (r: { key: string }): boolean =>
  r.key.startsWith("reply:") || r.key.startsWith("share:");

async function recipients(
  env: Env,
  ids: string[],
  everything = false,
): Promise<Recipient[]> {
  const marks = ids.map((_, i) => `?${i + 1}`).join(",");
  const level = `coalesce(n.interrupt, case when n.needs_you_browser = 0 then 'none' else 'mentions' end) ${everything ? "= 'everything'" : "<> 'none'"}`;
  // #4453: members with an iPhone and APNs on count as having a device, and an
  // iPhone's last send counts toward the bundle. Empty (no extra query) when
  // the flag is off or the secrets are missing: the statement below is then
  // exactly today's.
  const phones = [...(await apnsDeviceUsers(env, ids))];
  const withPhones = phones.length > 0;
  const { results } = await env.DB.prepare(
    `select p.user_id as id,
       (select max(send_after) from push_pending q where q.user_id = p.user_id and q.kind <> 'update') as waiting,
       ${
         withPhones
           ? "(select max(t) from (select max(last_sent_at) as t from push_subscriptions s where s.user_id = p.user_id union all select max(last_sent_at) from apns_devices a where a.user_id = p.user_id and (a.token_id is null or exists (select 1 from tokens tk where tk.id = a.token_id and tk.revoked_at is null))))"
           : "(select max(last_sent_at) from push_subscriptions s where s.user_id = p.user_id)"
       } as last
     from (${
       withPhones
         ? `select user_id from push_subscriptions where user_id in (${marks}) union select value from json_each(?${ids.length + 1})`
         : `select distinct user_id from push_subscriptions where user_id in (${marks})`
     }) p
     left join notification_prefs n on n.user_id = p.user_id
     where ${level}`,
  )
    .bind(...ids, ...(withPhones ? [JSON.stringify(phones)] : []))
    .all<Recipient>();
  return results;
}

async function pendingInsert(
  env: Env,
  to: Recipient,
  item: PushItem,
  now: number,
  later?: LaterRow,
): Promise<D1PreparedStatement> {
  const next = Math.max(
    now,
    to.waiting ?? now,
    to.last === null ? now : to.last + BUNDLE_MS,
  );
  const prefs = await getPrefs(env, to.id);
  const quiet = quietState(prefs, now);
  const paused = pauseState(prefs, now);
  const due = quiet.quiet
    ? Math.max(next, quiet.until)
    : paused.paused
      ? Math.max(next, paused.until)
      : next;
  return stmt(
    env.DB,
    `insert into push_pending
       (id, user_id, key, kind, artifact_id, thread_id, asker_name, excerpt, asker_ref, agent_key, send_after, created_at)
     select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
     where coalesce(
             (select interrupt from notification_prefs where user_id = ?2),
             case
               when (select needs_you_browser from notification_prefs where user_id = ?2) = 0 then 'none'
               else 'mentions'
             end)
           ${isInboxUpdate(item) ? "= 'everything'" : "<> 'none'"}
       and (?13 is null or exists (
         select 1 from inbox_later where user_id = ?2 and item_id = ?13 and until = ?14 and pushed_at is null))
     on conflict (user_id, key) do nothing`,
  ).bind(
    newId(),
    to.id,
    item.key,
    item.kind,
    item.artifactId,
    item.threadId,
    stripNameControls(item.askerName).slice(0, 80),
    itemExcerpt(item.excerpt),
    item.askerRef ?? null,
    item.agentKey ?? null,
    due,
    now,
    later?.item_id ?? null,
    later?.until ?? null,
  );
}

/**
 * Queues `item` for each of `userIds` whose account Needs you is on and who has
 * a device. Held for the bundle (a push in the last 10 minutes, or items
 * already waiting, set the time) and for quiet hours. Best effort: never throws.
 */
export async function queuePush(
  env: Env,
  userIds: string[],
  item: PushItem,
  now = Date.now(),
): Promise<void> {
  if (!pushOn(env) || userIds.length === 0) return;
  // Only Needs-you ever queues; a row of any other kind (an old caller) is refused.
  if (item.kind !== "ask" && item.kind !== "later") return;
  try {
    for (let i = 0; i < userIds.length; i += IN_CHUNK) {
      const chunk = userIds.slice(i, i + IN_CHUNK);
      for (const to of await recipients(env, chunk, isInboxUpdate(item))) {
        const insert = await pendingInsert(env, to, item, now);
        await insert.run();
      }
    }
  } catch (e) {
    logWarn("push_queue_failed", e);
  }
}

/** Serialize creation and delivery for a member, so concurrent asks share a bundle. */
export async function deliverPushEvent(
  env: Env,
  people: string[],
  item: Omit<PushItem, "askerName"> & {
    askerName: string | ((userId: string) => string);
  },
) {
  if (!pushOn(env)) return;
  for (let i = 0; i < people.length; i += IN_CHUNK) {
    for (const member of await recipients(
      env,
      people.slice(i, i + IN_CHUNK),
      isInboxUpdate(item),
    )) {
      try {
        await env.ARTIFACT_RUNTIME.getByName(`push:${member.id}`).pushEvent(
          member.id,
          {
            ...item,
            askerName:
              typeof item.askerName === "function"
                ? item.askerName(member.id)
                : item.askerName,
          },
        );
      } catch (error) {
        logWarn("push_queue_failed", error, { userId: member.id });
      }
    }
  }
}

/** No user code, label, namespace, submitted words or secret on a lock
 * screen. System pushes always open review and never offer one-tap approval. */
export function systemPushItem(row: SystemRow): PushItem {
  return {
    key: row.askRef,
    kind: "ask",
    artifactId: "",
    threadId: "",
    askerName: "Open Artifacts",
    excerpt: "Review a workspace request.",
  };
}

/**
 * A new ask: queue it for each person it waits on, except the person who just
 * wrote it (a human's own ask). Held asks (#2577) are not queued.
 */
export async function queueAskPush(
  env: Env,
  people: string[],
  held: ReadonlySet<string>,
  artifactId: string,
  threadId: string,
  commentId: string,
  info: { question: string; asker: string },
): Promise<void> {
  if (!pushOn(env)) return;
  let actor: StoredActor;
  try {
    actor = JSON.parse(info.asker) as StoredActor;
  } catch {
    return;
  }
  const to = people.filter(
    (u) => !held.has(u) && !(u === actor.ref && !actor.agent),
  );
  await deliverPushEvent(env, to, {
    key: `ask:${commentId}`,
    kind: "ask",
    artifactId,
    threadId,
    askerName: (userId) => pushSenderName(actor, userId),
    excerpt: info.question,
    askerRef: actor.agent ? actor.ref : null,
    agentKey: agentMuteKeys(actor),
  });
}

// ------------------------------------------------------------------ drain

export type Pending = {
  id: string;
  user_id: string;
  key: string;
  /** "update" only on a row queued before Updates stopped pushing: dropped unsent. */
  kind: "ask" | "later" | "update";
  artifact_id: string;
  thread_id: string;
  asker_name: string;
  excerpt: string;
  asker_ref: string | null;
  agent_key: string | null;
  created_at: number;
  /** Set at send time: the ask is an open approval (artifact_asks.confirm). */
  approval?: boolean;
  canDecide?: boolean;
};

type Sub = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

/** #2781: a person's @-mention of the member (Needs you), without lock-screen detail. */
export const DEFAULT_MENTION_BODY = "Someone mentioned you";

/** #2577: a request held for the member to allow: its key is "held:<request id>". Fixed text, never the words. */
export const HELD_PUSH_PREFIX = "held:";
export const DEFAULT_HELD_BODY = "A request is waiting for you to allow it";
const isHeldPush = (r: { key: string }): boolean =>
  r.key.startsWith(HELD_PUSH_PREFIX) || r.key.startsWith("later:request:");

/** #3363: an agent waiting on a permission prompt for 5+ min: key is "permission:<agent id>:<since>". */
export const PERMISSION_PUSH_PREFIX = "permission:";
export const DEFAULT_PERMISSION_BODY = "An agent is waiting for your OK";
export const isPermissionPush = (r: { key: string }): boolean =>
  r.key.startsWith(PERMISSION_PUSH_PREFIX);

/** #3314: a role takeover waiting for the member because the previous holder is away: key is "role:<proposal id>". */
export const ROLE_PUSH_PREFIX = "role:";
export const DEFAULT_ROLE_BODY = "An agent wants to take over a role";
export const isRolePush = (r: { key: string }): boolean =>
  r.key.startsWith(ROLE_PUSH_PREFIX) || r.key.startsWith("later:role:");
const isSystemPush = (r: { key: string }) =>
  r.key.startsWith("system:") || r.key.startsWith("later:system:");

// New and returned items have the same Inbox id. Held pushes predate the
// request: prefix. Never use a later reminder after another snooze or undo.
function workspaceId({ key }: { key: string }) {
  if (key.startsWith("later:"))
    return key.slice("later:".length, key.lastIndexOf(":"));
  if (key.startsWith(HELD_PUSH_PREFIX))
    return `request:${key.slice(HELD_PUSH_PREFIX.length)}`;
  return key;
}

const ALLOWED_PERMISSION_LABELS = new Set<string>(BUS_PERMISSION_WAIT_LABELS);

/**
 * #3363: formats the stuck-agent push body strictly from agent name, machine
 * label, and the fixed permission-wait enum (never prompt text or arguments).
 */
export function permissionPushBody(
  agentName: string,
  machineLabel: string,
  label?: string | null,
): string {
  const name = busPushName(agentName);
  const machine = stripNameControls(machineLabel).trim() || "your machine";
  const safeLabel =
    typeof label === "string" && ALLOWED_PERMISSION_LABELS.has(label)
      ? label
      : undefined;
  return safeLabel
    ? `${name} is waiting for your OK on ${machine} (${safeLabel})`
    : `${name} is waiting for your OK on ${machine}`;
}

/** A Needs-you item of a person @mentioned (#2770, #2781): its key is "person:<comment id>". */
const isPersonMention = (r: { key: string }): boolean =>
  r.key.startsWith("person:");

/** #3024: a mention put off with Later and back: "later:mention:<inbox item id>:<until>". */
const LATER_MENTION = "later:mention:";
const isLaterMention = (r: { key: string }): boolean =>
  r.key.startsWith(LATER_MENTION);

/** Any person's mention, new or back from Later. */
const isMention = (r: { key: string }): boolean =>
  isPersonMention(r) || isLaterMention(r);

/**
 * The one notification for everything due to one device: fixed text, a link to
 * the latest item. The count is everything in it. Needs-you only.
 */
export function pushPayload(
  items: Pick<
    Pending,
    "kind" | "key" | "artifact_id" | "thread_id" | "asker_name" | "excerpt"
  >[],
  detail: boolean,
  title: string,
): PushPayload {
  const n = items.length;
  const lead = items[n - 1] as (typeof items)[number];
  let body: string;
  let heading = title;
  const mentions = items.filter(isMention).length;
  const waiting = items.filter(isPermissionPush).length;
  const roles = items.filter(isRolePush).length;
  const replies = items.filter((r) => r.key.startsWith("reply:")).length;
  const shares = items.filter((r) => r.key.startsWith("share:")).length;
  if (n > 1) {
    // Design v10, "Several at once": counts only, safe on a lock screen too.
    const asks = n - mentions - waiting - roles - replies - shares;
    const parts = [
      waiting > 0 ? `${waiting} waiting for OK` : "",
      roles > 0 ? `${roles} ${roles === 1 ? "handover" : "handovers"}` : "",
      asks > 0 ? `${asks} ${asks === 1 ? "ask" : "asks"}` : "",
      mentions > 0
        ? `${mentions} ${mentions === 1 ? "mention" : "mentions"}`
        : "",
      replies > 0 ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "",
      shares > 0 ? `${shares} ${shares === 1 ? "share" : "shares"}` : "",
    ].filter(Boolean);
    heading = `${n} things need you`;
    body = parts.join(", ");
  } else if (isInboxUpdate(lead)) {
    // #3024 step 3: a reply in my thread or a share, only at "Everything for me".
    const what = lead.key.startsWith("reply:")
      ? "replied in your thread"
      : "shared a page with you";
    body = detail
      ? `${lead.asker_name} ${what}: ${lead.excerpt}`
      : `${lead.asker_name} ${what}`;
  } else {
    const mention = isMention(lead);
    const asks = detail
      ? mention
        ? `${lead.asker_name} mentioned you: ${lead.excerpt}`
        : `${lead.asker_name} asks: ${lead.excerpt}`
      : "";
    const sender = lead.asker_name.trim();
    const waitingBody =
      sender &&
      sender !== "Someone" &&
      sender !== "An agent" &&
      sender !== "Agent"
        ? `${sender} is waiting for your answer`
        : DEFAULT_BODY;
    // One item (several are the counts above).
    body = isPermissionPush(lead)
      ? detail
        ? lead.excerpt
        : DEFAULT_PERMISSION_BODY
      : isRolePush(lead)
        ? detail && lead.excerpt
          ? lead.excerpt
          : DEFAULT_ROLE_BODY
        : isHeldPush(lead)
          ? DEFAULT_HELD_BODY
          : detail
            ? asks
            : mention
              ? DEFAULT_MENTION_BODY
              : waitingBody;
  }
  const href = isSystemPush(lead)
    ? systemHref(workspaceId(lead).slice("system:".length))
    : isPermissionPush(lead)
      ? "/agents"
      : isRolePush(lead)
        ? roleCardPath(workspaceId(lead).slice(ROLE_PUSH_PREFIX.length))
        : lead.thread_id
          ? `${viewerPath(lead.artifact_id)}?thread=${encodeURIComponent(lead.thread_id)}`
          : viewerPath(lead.artifact_id);
  return {
    v: 1,
    title: heading,
    body: [...body].slice(0, 200).join(""),
    href,
    tag: "needs-you",
    ...(n > 1 ? { count: n } : {}),
  };
}

/** Drain this recipient only and return their next actual deadline, if any. */
export async function deliverMemberPush(env: Env, userId: string, now: number) {
  await queueLaterReturns(env, now, userId);
  const stale = await stmt(
    env.DB,
    "delete from push_pending where user_id = ?1 and created_at < ?2",
  )
    .bind(userId, now - STALE_MS)
    .run();
  if (stale.meta.changes) logDrops(userId, { stale: stale.meta.changes });
  const { results } = await stmt(
    env.DB,
    `select id, user_id, key, kind, artifact_id, thread_id, asker_name, excerpt, asker_ref, agent_key, created_at
    from push_pending where user_id = ?1 and send_after <= ?2 order by created_at limit ?3`,
  )
    .bind(userId, now, DELIVERY_ROWS)
    .all<Pending>();
  let sent = 0;
  if (results.length) {
    const settings = await getSettings(env).catch(() => null);
    sent = await drainMember(
      env,
      userId,
      results,
      orgName(settings?.name, env.APP_HOST),
      now,
    );
  }
  const next = await stmt(
    env.DB,
    `select min(due) as due from (
    select min(send_after) as due from push_pending where user_id = ?1
    union all select min(until) from inbox_later where user_id = ?1 and pushed_at is null and until > ?2
  )`,
  )
    .bind(userId, now - LATER_WINDOW_MS)
    .first<number>("due");
  return { sent, next };
}

/** One structured line per member per tick for rows dropped unsent; nothing when none. */
function logDrops(userId: string, counts: Record<string, number>): void {
  const reasons = Object.fromEntries(
    Object.entries(counts).filter(([, n]) => n > 0),
  );
  if (Object.keys(reasons).length === 0) return;
  logInfo("push_dropped", { userId, ...reasons });
}

const dropRows = (env: Env, rows: Pending[]) =>
  env.DB.batch(
    rows.map((r) =>
      stmt(env.DB, "delete from push_pending where id = ?1").bind(r.id),
    ),
  );

/**
 * What is still true at send time (the queue may be minutes or hours old): the
 * member can still read the page, the ask is still open for them, a mention's
 * item still exists for them, is unread and (for a new one) not put off, and
 * the words are the current ones (an edited comment or question), never the
 * words queued. Rows that fail any are dropped. Rows of an ask carry
 * `approval` when it is an open confirm.
 */
async function stillWanted(
  env: Env,
  userId: string,
  rows: Pending[],
  now: number,
): Promise<Pending[]> {
  const user = await getUser(env, userId);
  if (!user || isGuestRole(user.role) || capsReads(capOfCaller(callerOf(user))))
    return [];
  const caller = callerOf(user);
  const readable = new Set<string>();
  const commentsReadable = new Set<string>();
  const editable = new Set<string>();
  for (const id of new Set(rows.map((r) => r.artifact_id).filter(Boolean))) {
    const [lvl] = await accessLevels(env, [caller], id);
    if (lvl?.artifact) {
      readable.add(id);
      if (meetsLevel(lvl.level, "editor")) editable.add(id);
      if (
        lvl.artifact.comments === 1 &&
        can(lvl.level, "comments.read", accessCtx(caller, lvl))
      )
        commentsReadable.add(id);
    }
  }
  const kept = rows.filter(
    (r) =>
      isPermissionPush(r) ||
      isRolePush(r) ||
      isSystemPush(r) ||
      (r.key.startsWith("share:")
        ? readable.has(r.artifact_id)
        : commentsReadable.has(r.artifact_id)),
  );
  // "ask:<comment id>" and "later:ask:<comment id>:<until>" both wait on an open ask.
  const cid = (r: Pending): string =>
    r.kind === "later" ? (r.key.split(":")[2] ?? "") : r.key.slice(4);
  const asks = kept.filter(
    (r) =>
      (r.kind === "ask" || r.kind === "later") &&
      !isMention(r) &&
      !isHeldPush(r) &&
      !isPermissionPush(r) &&
      !isRolePush(r) &&
      !isSystemPush(r) &&
      !isInboxUpdate(r),
  );
  const workspace = kept.filter(
    (r) => isHeldPush(r) || isRolePush(r) || isSystemPush(r),
  );
  const later = workspace.length
    ? await laterRows(env, userId, workspace.map(workspaceId))
    : new Map<string, number>();
  const active = new Set<string>();
  const heldRows = kept.filter(isHeldPush);
  if (heldRows.length) {
    for (const r of await readHeldAskStates(env, userId, undefined, now)) {
      if (r.quiet_until === null || r.quiet_until <= now)
        active.add(`request:${r.id}`);
    }
  }
  if (kept.some(isSystemPush) && (await systemAsksOn(env, user))) {
    const sources = await standaloneSources(env, user, now);
    const bindings = await pendingBindings(env, userId, sources);
    for (const row of bindings.values()) active.add(row.askRef);
  }
  const open = new Map<string, { question: string; approval: boolean }>();
  if (asks.length > 0) {
    const { results } = await stmt(
      env.DB,
      `select comment_id, question, confirm, l.until from artifact_asks a
        left join inbox_later l on l.user_id = a.addressee and l.item_id = 'ask:' || a.comment_id
        where addressee = ?1 and open = 1 and comment_id in (select value from json_each(?2))`,
    )
      .bind(userId, JSON.stringify(asks.map(cid)))
      .all<{
        comment_id: string;
        question: string | null;
        confirm: number | null;
        until: number | null;
      }>();
    // Snoozing supersedes the original push and any earlier reminder still
    // held for quiet hours, a pause or the bundle.
    for (const r of results) {
      const key = `ask:${r.comment_id}`;
      open.set(r.until === null ? key : `later:${key}:${r.until}`, {
        question: r.question ?? "",
        approval: r.confirm === 1,
      });
    }
  }
  // A mention waits on its own item (#2781): it must still exist for this member,
  // be an unread personal mention and, if new, not be put off (its return is
  // what tells them then). A back-from-Later one is found by the original
  // per-member item id, and must still be on the same page and thread.
  const byKey = new Map<string, MentionItem>();
  const byId = new Map<string, MentionItem>();
  const mentionRows = kept.filter(isMention);
  if (mentionRows.length > 0) {
    const { results } = await stmt(
      env.DB,
      `select i.id as id, i.key as key, i.excerpt as excerpt, i.artifact_id as artifact_id, i.thread_id as thread_id,
              exists (select 1 from inbox_later l where l.user_id = i.user_id and l.item_id = 'mention:' || i.id) as deferred
         from inbox_items i
        where i.user_id = ?1 and i.kind = 'mention' and i.key like 'person:%' and i.read_at is null
          and (i.key in (select value from json_each(?2)) or i.id in (select value from json_each(?3)))`,
    )
      .bind(
        userId,
        JSON.stringify(mentionRows.filter(isPersonMention).map((r) => r.key)),
        JSON.stringify(mentionRows.filter(isLaterMention).map(laterMentionId)),
      )
      .all<MentionItem>();
    for (const r of results) {
      byKey.set(r.key, r);
      byId.set(r.id, r);
    }
  }
  const out: Pending[] = [];
  // #3024 step 3: a reply or a share waits on its own item: still there, still
  // unread, on the same page (and thread, for a reply).
  const updateRows = kept.filter(isInboxUpdate);
  const liveUpdates = new Set<string>();
  if (updateRows.length > 0) {
    const { results } = await stmt(
      env.DB,
      `select key, artifact_id, thread_id from inbox_items
        where user_id = ?1 and read_at is null and kind in ('reply', 'share')
          and key in (select value from json_each(?2))`,
    )
      .bind(userId, JSON.stringify(updateRows.map((r) => r.key)))
      .all<{ key: string; artifact_id: string; thread_id: string | null }>();
    for (const r of results)
      liveUpdates.add(
        JSON.stringify([r.key, r.artifact_id, r.thread_id ?? ""]),
      );
  }
  // #3363: revalidate permission pushes against the member's BusHub at send
  // time so a wait cleared or closed during quiet hours/bundling never sends,
  // and a later wait (different `since`) cannot revive an old notice.
  const permRows = kept.filter(isPermissionPush);
  const activePerm = new Set<string>();
  if (permRows.length > 0 && env.BUS_HUB) {
    try {
      const hub = env.BUS_HUB.get(env.BUS_HUB.idFromName(`bus:${userId}`));
      const keys = await hub.activeWaitingKeys(permRows.map((r) => r.key));
      for (const k of keys) activePerm.add(k);
    } catch (e) {
      logWarn("push_waiting_revalidate_failed", e, { userId });
    }
  }
  // #3314: revalidate role handover pushes against BusHub at send time so an
  // answered/expired proposal or a holder that came back live never sends.
  const roleRows = kept.filter(isRolePush);
  if (roleRows.length > 0 && env.BUS_HUB) {
    try {
      const hub = env.BUS_HUB.get(env.BUS_HUB.idFromName(`bus:${userId}`));
      const { proposals, holders } = await hub.listRoleProposals();
      for (const p of proposals) {
        if (
          p.status === "pending" &&
          Date.parse(p.expiresAt) > now &&
          (p.action !== "repoint" ||
            !p.priorAgentId ||
            !holders[p.priorAgentId]?.live)
        ) {
          active.add(`${ROLE_PUSH_PREFIX}${p.id}`);
        }
      }
    } catch (e) {
      logWarn("push_role_revalidate_failed", e, { userId });
    }
  }
  for (const r of kept) {
    if (r.kind === "update") continue;
    if (isPermissionPush(r)) {
      if (activePerm.has(r.key)) out.push(r);
    } else if (isInboxUpdate(r)) {
      if (liveUpdates.has(JSON.stringify([r.key, r.artifact_id, r.thread_id])))
        out.push(r);
    } else if (isRolePush(r) || isHeldPush(r) || isSystemPush(r)) {
      const id = workspaceId(r);
      const until = later.get(id);
      if (
        active.has(id) &&
        (until === undefined
          ? r.kind === "ask"
          : r.key === `later:${id}:${until}`)
      )
        out.push(r);
    } else if (isPersonMention(r)) {
      const m = byKey.get(r.key);
      if (!m || m.deferred === 1 || m.artifact_id !== r.artifact_id) continue;
      out.push({ ...r, excerpt: m.excerpt });
    } else if (isLaterMention(r)) {
      const m = byId.get(laterMentionId(r));
      if (!m || m.artifact_id !== r.artifact_id) continue;
      out.push({ ...r, excerpt: m.excerpt, thread_id: m.thread_id ?? "" });
    } else if (r.kind === "ask" || r.kind === "later") {
      const a = open.get(r.key);
      if (a === undefined) continue;
      out.push({
        ...r,
        excerpt: a.question ? itemExcerpt(a.question) : r.excerpt,
        approval: a.approval,
        canDecide: editable.has(r.artifact_id),
      });
    }
  }
  return out;
}

type MentionItem = {
  id: string;
  key: string;
  excerpt: string;
  artifact_id: string;
  thread_id: string | null;
  deferred: number;
};

/** The inbox item id in "later:mention:<id>:<until>". */
const laterMentionId = (r: { key: string }): string =>
  r.key.split(":")[2] ?? "";

async function drainMember(
  env: Env,
  userId: string,
  rows: Pending[],
  title: string,
  now: number,
): Promise<number> {
  const prefs = await getPrefs(env, userId);
  // The account's level is the one switch: Nothing drops the rows. A reply or a
  // share only interrupts at "everything". An Update never sends, even one
  // queued before Updates stopped pushing.
  const wanted = (r: Pending): boolean =>
    r.kind !== "update" &&
    prefs.interrupt !== "none" &&
    (!isInboxUpdate(r) || prefs.interrupt === "everything");
  const live = rows.filter(wanted);
  const off = rows.filter((r) => !wanted(r));
  if (off.length > 0) await dropRows(env, off);
  const updates = off.filter((r) => r.kind === "update").length;
  const drops: Record<string, number> = {
    needs_you_off: prefs.interrupt === "none" ? off.length - updates : 0,
    interrupt_filtered:
      prefs.interrupt === "mentions" ? off.length - updates : 0,
    update: updates,
  };
  if (live.length === 0) {
    logDrops(userId, drops);
    return 0;
  }
  // A pause holds everything to when it ends, like quiet hours: nothing is lost.
  const paused = pauseState(prefs, now);
  if (paused.paused) {
    await env.DB.batch(
      live.map((r) =>
        stmt(
          env.DB,
          "update push_pending set send_after = max(send_after, ?1) where id = ?2",
        ).bind(paused.until, r.id),
      ),
    );
    logDrops(userId, drops);
    return 0;
  }
  const q = quietState(prefs, now);
  if (q.quiet) {
    // Nothing breaks through: held to when quiet hours end.
    await env.DB.batch(
      live.map((r) =>
        stmt(
          env.DB,
          "update push_pending set send_after = ?1 where id = ?2",
        ).bind(q.until, r.id),
      ),
    );
    logDrops(userId, drops);
    return 0;
  }
  const { results: subs } = await stmt(
    env.DB,
    "select id, endpoint, p256dh, auth from push_subscriptions where user_id = ?1",
  )
    .bind(userId)
    .all<Sub>();
  // Overlapping ticks may read the same rows. Only the tick that removes a
  // still-due row may send it.
  const claimed = await stmt(
    env.DB,
    `delete from push_pending where user_id = ?1 and send_after <= ?2
       and id in (select value from json_each(?3)) returning id`,
  )
    .bind(userId, now, JSON.stringify(live.map((r) => r.id)))
    .all<{ id: string }>();
  const claimedIds = new Set(claimed.results.map((r) => r.id));
  // #4453: the member's iPhones, when APNs is on for them (none otherwise).
  const phones = await apnsTargets(env, userId);
  if (subs.length + phones.length === 0 || claimedIds.size === 0) {
    drops.no_device = subs.length + phones.length === 0 ? claimedIds.size : 0;
    logDrops(userId, drops);
    return 0;
  }
  // A mute stops push: its agent's and its page's items are not sent.
  const muted = await mutedSet(env, userId);
  const claimedRows = live.filter((r) => claimedIds.has(r.id));
  let due = claimedRows.filter(
    (r) =>
      !muted.pages.has(r.artifact_id) &&
      !r.agent_key?.split(" ").some((k) => muted.agents.has(k)),
  );
  drops.muted = claimedRows.length - due.length;
  const muteKept = due.length;
  let ok = 0;
  let removed = 0;
  const devices = [
    ...subs.map((s) => ({ web: s }) as const),
    ...phones.map((p) => ({ phone: p }) as const),
  ];
  for (const [idx, device] of devices.entries()) {
    // #4201: recheck live eligibility before every device send so a downgrade
    // or comments-off switch (initial or mid-drain) stops further deliveries.
    due = await stillWanted(env, userId, due, now);
    if (idx === 0) drops.no_longer_wanted = muteKept - due.length;
    if (due.length === 0) {
      if (idx === 0) {
        logDrops(userId, drops);
        return 0;
      }
      break;
    }
    // Every enrolled device gets it; one device's failure never stops the others.
    const s = "web" in device ? device.web : undefined;
    let r: Awaited<ReturnType<typeof deliverTo>>;
    try {
      r = await deliverTo(
        env,
        device,
        pushPayload(due, prefs.lockScreenDetail, title),
        now,
        prefs.lockScreenDetail && due.length === 1 ? due[0] : undefined,
      );
    } catch (e) {
      logWarn("push_send_failed", e, { subscription: s?.id });
      continue;
    }
    // An iPhone: Apple's answer is already recorded on its row (APNs never throws).
    if (typeof r === "object" && "phone" in r) {
      if (r.phone.sent) ok++;
      if (r.phone.removed) removed++;
      continue;
    }
    if (!s) continue;
    if (typeof r === "object" && r.providerBody === null) {
      ok++;
      await stmt(
        env.DB,
        "update push_subscriptions set last_sent_at = ?1, last_provider_status = ?3, last_provider_reason = null where id = ?2",
      )
        .bind(now, s.id, r.status)
        .run();
      continue;
    }
    if (typeof r === "object") {
      logWarn("push_send_failed", undefined, {
        subscription: s.id,
        status: r.status,
        providerBody: r.providerBody,
      });
      if (r.status !== 404 && r.status !== 410) {
        // Prefer the APNs reason code, retaining only the already sanitized preview for other providers.
        const preview = r.providerBody ?? "";
        const reason =
          /"reason"\s*:\s*"([^"]*)"/u.exec(preview)?.[1] ?? preview;
        await stmt(
          env.DB,
          "update push_subscriptions set last_provider_status = ?1, last_provider_reason = ?2 where id = ?3",
        )
          .bind(r.status, reason || null, s.id)
          .run();
        continue;
      }
    } else if (r === "failed") {
      logWarn("push_send_failed", undefined, { subscription: s.id });
      continue;
    }
    await stmt(env.DB, "delete from push_subscriptions where id = ?1")
      .bind(s.id)
      .run();
    removed++;
  }
  if (ok > 0) {
    logInfo("push_sent", { userId, ok, removed });
  } else {
    // No device took it: the notification is gone, so say so in the same line.
    drops.send_failed = due.length;
    drops.devices_removed = removed;
  }
  logDrops(userId, drops);
  return ok > 0 ? 1 : 0;
}

/** A put-off item returns no later than this after its time, or its push is skipped (a long outage). */
const LATER_WINDOW_MS = 6 * 3600_000;

/** Load the original item for this recipient. A read mention or closed ask cannot return. */
async function returningItem(
  env: Env,
  row: LaterRow,
): Promise<PushItem | null> {
  if (/^(system|role|request):/.test(row.item_id)) {
    if (!(await systemAsksOn(env, row.user_id))) return null;
    // The underlying request, access and latest reminder are checked again
    // in stillWanted, after any quiet hours or pause.
    let artifactId = "";
    if (row.item_id.startsWith("request:")) {
      const [held] = await readHeldAskStates(
        env,
        row.user_id,
        row.item_id.slice("request:".length),
      );
      if (!held) return null;
      artifactId = held.artifact_id;
    }
    return {
      kind: "later",
      key: `later:${row.item_id}:${row.until}`,
      artifactId,
      threadId: "",
      askerName: "Open Artifacts",
      excerpt: row.item_id.startsWith("role:")
        ? DEFAULT_ROLE_BODY
        : "Review a workspace request.",
    };
  }
  const mention = row.item_id.startsWith("mention:");
  if (!mention && !row.item_id.startsWith("ask:")) return null;
  const source = await stmt(
    env.DB,
    mention
      ? `select artifact_id, thread_id, excerpt, actor from inbox_items
        where id = ?1 and user_id = ?2 and kind = 'mention' and level = 'needs_you'
          and key like 'person:%' and read_at is null`
      : `select artifact_id, thread_id, question as excerpt, asker as actor from artifact_asks
        where comment_id = ?1 and addressee = ?2 and open = 1 limit 1`,
  )
    .bind(
      row.item_id.slice(mention ? "mention:".length : "ask:".length),
      row.user_id,
    )
    .first<{
      artifact_id: string;
      thread_id: string | null;
      excerpt: string | null;
      actor: string | null;
    }>();
  if (!source) return null;
  let actor: StoredActor | null = null;
  if (source.actor) {
    try {
      actor = JSON.parse(source.actor) as StoredActor;
    } catch {
      /* old rows may have no actor */
    }
  }
  return {
    kind: "later",
    key: `later:${row.item_id}:${row.until}`,
    artifactId: source.artifact_id,
    threadId: source.thread_id ?? "",
    askerName: pushSenderName(actor, row.user_id),
    excerpt: source.excerpt ?? "",
    askerRef: !mention && actor?.agent ? actor.ref : null,
    agentKey: agentMuteKeys(actor),
  };
}

/** Mark each due return in the same transaction that queues it. A failed write can retry on the next alarm. */
export async function queueLaterReturns(
  env: Env,
  now: number,
  member?: string,
): Promise<void> {
  try {
    const { results } = await stmt(
      env.DB,
      `select user_id, item_id, until from inbox_later
        where pushed_at is null and until <= ?1 and until > ?2 ${member ? "and user_id = ?3" : ""} order by until limit 50`,
    )
      .bind(now, now - LATER_WINDOW_MS, ...(member ? [member] : []))
      .all<LaterRow>();
    for (const row of results) {
      const finish = stmt(
        env.DB,
        `update inbox_later set pushed_at = ?1 where user_id = ?2 and item_id = ?3 and until = ?4 and pushed_at is null`,
      ).bind(now, row.user_id, row.item_id, row.until);
      const item = await returningItem(env, row);
      const [to] = item ? await recipients(env, [row.user_id]) : [];
      if (item && to) {
        // The insert also checks pushed_at, so a second tick cannot queue an already delivered return.
        const insert = await pendingInsert(env, to, item, now, row);
        await env.DB.batch([insert, finish]);
      } else {
        await finish.run();
      }
    }
  } catch (e) {
    logWarn("push_later_failed", e);
    if (member) throw e;
  }
}

// The hub already supplies a verified role or session for permission and role pushes.
function busPushName(name: string, kind?: string): string {
  return plainAgentName(
    cleanName(name) ?? "An agent",
    kind ? productOf(kind) : undefined,
  );
}

// Use the comment's agent attribution for lock-screen details. Without an owner
// profile, agentFace uses a generic label for a teammate's private connection.
export function pushSenderName(
  actor: StoredActor | null,
  userId: string,
): string {
  if (!actor?.agent) return cleanName(actor?.name ?? null) ?? "Someone";
  const { identity, hosted } = actor.agent;
  if (identity) {
    const name =
      cleanName(identity.roleName ?? null) ?? cleanName(identity.name ?? null);
    if (name) return busPushName(name, identity.kind);
  }
  if (
    hosted ||
    identity?.kind === HOSTED_AI_IDENTITY_KIND ||
    identity?.identityId === HOSTED_AI_IDENTITY_ID
  )
    return HOSTED_AI_AGENT_NAME;
  const unlinked = cleanName(actor.agent.name ?? null);
  if (identity || !unlinked) return "An agent";
  return agentFace(
    { ref: actor.ref, agent: { ...actor.agent, name: unlinked } },
    { userId, guest: false },
    undefined,
    new Map(),
  ).name;
}

/** A personal mention is an Update that interrupts like an ask, including agent mutes. */
export const queueMentionPush = (
  env: Env,
  userId: string,
  item: Pick<PushItem, "key" | "artifactId" | "threadId" | "excerpt">,
  actor: StoredActor,
): Promise<void> =>
  deliverPushEvent(env, [userId], {
    ...item,
    kind: "ask",
    askerName: pushSenderName(actor, userId),
    agentKey: agentMuteKeys(actor),
  });

/**
 * #3363: queues one Needs-you browser push when an agent has been waiting for
 * permission for 5 minutes. Covered by Settings > Notifications "Needs you",
 * quiet hours, and bundling; keyed by (agentId, since) so at most one per wait.
 */
export const queuePermissionPush = (
  env: Env,
  userId: string,
  opts: {
    agentId: string;
    agentName: string;
    machineLabel: string;
    label?: string | null;
    since: number;
  },
): Promise<void> =>
  deliverPushEvent(env, [userId], {
    key: `${PERMISSION_PUSH_PREFIX}${opts.agentId}:${opts.since}`,
    kind: "ask",
    artifactId: "",
    threadId: "",
    askerName: busPushName(opts.agentName),
    excerpt: permissionPushBody(opts.agentName, opts.machineLabel, opts.label),
    askerRef: null,
    agentKey: null,
  });

/** #3363: drops a queued (e.g. quiet-hours-held) permission push once the wait clears. */
export async function dropPermissionPush(
  env: Env,
  userId: string,
  agentId: string,
  since: number,
): Promise<void> {
  try {
    await stmt(
      env.DB,
      "delete from push_pending where user_id = ?1 and key = ?2",
    )
      .bind(userId, `${PERMISSION_PUSH_PREFIX}${agentId}:${since}`)
      .run();
  } catch (e) {
    logWarn("push_drop_permission_failed", e, { userId });
  }
}

/** #3363: drops any queued permission pushes for closed/revoked sessions. */
export async function dropPermissionPushesForAgents(
  env: Env,
  userId: string,
  agentIds: readonly string[],
): Promise<void> {
  if (agentIds.length === 0) return;
  try {
    await env.DB.batch(
      agentIds.map((agentId) =>
        stmt(
          env.DB,
          "delete from push_pending where user_id = ?1 and key >= ?2 and key < ?3",
        ).bind(
          userId,
          `${PERMISSION_PUSH_PREFIX}${agentId}:`,
          `${PERMISSION_PUSH_PREFIX}${agentId};`,
        ),
      ),
    );
  } catch (e) {
    logWarn("push_drop_permission_failed", e, { userId });
  }
}

/**
 * #3314: queues one Needs-you browser push when a role takeover needs the
 * member because the previous holder is away. Covered by Settings >
 * Notifications "Needs you", quiet hours, and bundling; keyed by proposalId.
 */
export const queueRolePush = (
  env: Env,
  userId: string,
  opts: {
    proposalId: string;
    agentName: string;
    excerpt: string;
  },
): Promise<void> =>
  deliverPushEvent(env, [userId], {
    key: `${ROLE_PUSH_PREFIX}${opts.proposalId}`,
    kind: "ask",
    artifactId: "",
    threadId: "",
    askerName: busPushName(opts.agentName),
    excerpt: stripNameControls(opts.excerpt).trim() || DEFAULT_ROLE_BODY,
    askerRef: null,
    agentKey: null,
  });

/** #3314: drops a queued (e.g. quiet-hours-held) role takeover push once answered. */
export async function dropRolePush(
  env: Env,
  userId: string,
  proposalId: string,
): Promise<void> {
  try {
    await stmt(
      env.DB,
      "delete from push_pending where user_id = ?1 and key = ?2",
    )
      .bind(userId, `${ROLE_PUSH_PREFIX}${proposalId}`)
      .run();
  } catch (e) {
    logWarn("push_drop_role_failed", e, { userId });
  }
}
