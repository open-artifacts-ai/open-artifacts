import { installCache } from "../install-cache.js";
// #2479, #2879, #5032: activation events to PostHog, server-side, hosted only.
//
// Each member earns an activation milestone once. Interactive steps can recur.
// Only hosted installs with a POSTHOG_KEY and INSTALL_ID can send events.
//
// distinct_id is an anonymous per-member id (below). Beyond instance_id,
// plan, time, $groups and $geoip_disable, onboarding sends only fixed setup
// choices and a capped duration. No $set or $set_once, never a title,
// comment text, email, name, user id, IP or user agent. An agent acting for a
// person is that person's event; an anonymous guest has none.
// Best effort: a failed or slow send never fails or delays the user's action,
// and only a warning code is logged (never the payload or the error text).
//
// The anonymous id is the first 16 bytes (hex) of
// HMAC-SHA256(deriveKey(env, "oa:analytics-member"), userId), computed on send
// and stored nowhere. Only this instance can link it to an account. If
// SESSION_SECRET is ever rotated every member gets a new id and the funnel
// restarts: that is accepted. Never "fix" it by storing the ids.

import {
  ANALYTICS_MCP_TRACKING_FLAG,
  ANALYTICS_ONBOARDING_FLAG,
  DesktopOsSchema,
  type ErrorCode,
  MCP_PATH,
  MEMORY_MCP_PATH,
  type Member,
  type MemorySearchScope,
  MemorySearchScopeSchema,
  type ParsedOnboardingEvent,
  type RuntimeFlags,
  STATUS_FOR,
  WELCOME_TITLE,
} from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import { isGuestRole } from "../auth/policy.js";
import { billingOn, readPlan } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { logInfo, logWarn } from "../log.js";
import {
  MEMORY_TOOL_NAMES,
  STAGE_MEMORY_PROPOSALS_TOOL,
  TOOL_DEFS,
} from "../mcp/tool-defs.js";
import { notSealedRaw } from "../page-reads/index.js";
import { VERSION } from "../version.gen.js";
import {
  NOT_A_WELCOME,
  SELF_TEST,
  WELCOME_KEY,
  welcomeKey,
} from "./onboarding.js";
import {
  commentedKey,
  FIRST_COMMENT_SCAN_DONE_KEY,
  FIRST_COMMENT_SCAN_STARTED_KEY,
  parseFirstComment,
  typedAtSql,
} from "./onboarding-firsts.js";
import { getUser } from "./users.js";

export type ActivationEvent =
  | "signed_up"
  | "agent_connected"
  | "agent_named"
  | "desktop_signed_in"
  | "memory_connected"
  | "first_memory_saved"
  | "onboarding_completed"
  | "first_page_published"
  | "agent_replied_to_mention"
  | "first_ask_answered"
  | "first_comment";

type Via = "desktop" | "oauth" | "token";
type ClientKind = McpClientProduct | "vscode" | "windsurf";
type FirstDetails =
  | { event: "desktop_signed_in"; os: string | null }
  | { event: "memory_connected"; via: Via }
  | { event: "agent_connected"; via: Via; clientKind?: string };
type First = Exclude<ActivationEvent, "onboarding_completed">;
type FirstStep =
  | Exclude<First, "desktop_signed_in" | "memory_connected">
  | FirstDetails;

/** Default PostHog capture host; POSTHOG_HOST overrides it (EU cloud, a proxy). */
export const POSTHOG_DEFAULT_HOST = "https://us.i.posthog.com";
const SEND_TIMEOUT_MS = 3000;

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** The install id, or null; trimmed like /healthz. */
const installId = (env: Env): string | null => env.INSTALL_ID?.trim() || null;

/**
 * Whether events would be sent: hosted, a key, and an install id. Cheap and
 * synchronous: callers gate their own D1 work on it so a self-hosted instance
 * (or a hosted one before the key exists) pays nothing.
 */
export const analyticsOn = (env: Env): boolean =>
  billingOn(env) && !!env.POSTHOG_KEY?.trim() && installId(env) !== null;

/** Separate from MCP usage tracking. Never fetch flags just for a disabled install. */
export async function onboardingAnalyticsOn(env: Env, user: Member, ctx?: Ctx) {
  return (
    analyticsOn(env) &&
    !isGuestRole(user.role) &&
    (await runtimeFlags(env, user, ctx))[ANALYTICS_ONBOARDING_FLAG] === true
  );
}

/** The capture URL for the configured host. */
function captureUrl(env: Env): string {
  const host = env.POSTHOG_HOST?.trim() || POSTHOG_DEFAULT_HOST;
  return `${host.replace(/\/+$/, "")}/capture/`;
}

const enc = new TextEncoder();

/** The anonymous id of a member (see the header): computed, never stored. */
export async function memberDistinctId(
  env: Env,
  userId: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(await deriveKey(env, "oa:analytics-member")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, enc.encode(userId)),
  );
  return [...sig.slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The enclosing sender catches network failures without logging the payload. */
async function postCapture(
  env: Env,
  payload: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(captureUrl(env), {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    body: JSON.stringify(payload),
  });
  if (!res.ok) logWarn("analytics_send_failed", { code: `http_${res.status}` });
}

/**
 * Sends one event for one member now; never throws. `at` is the original time
 * of a backfilled first (PostHog's `timestamp` and our `time` both use it).
 * Exported for the unit tests.
 */
export async function sendActivation(
  env: Env,
  event: ActivationEvent,
  userId: string,
  now = Date.now(),
  at?: number,
): Promise<void> {
  return sendMemberEvent(env, userId, { event }, now, at);
}

/** The client branch can only be constructed by OnboardingEventSchema at the route. */
async function sendMemberEvent(
  env: Env,
  userId: string,
  {
    event,
    ...properties
  }:
    | ParsedOnboardingEvent
    | {
        event: ActivationEvent;
        os?: string;
        via?: Via;
        client_kind?: ClientKind;
        time_to_complete_sec?: number;
      },
  now: number,
  at?: number,
): Promise<void> {
  if (!analyticsOn(env)) return;
  try {
    const id = installId(env) as string;
    const distinctId = await memberDistinctId(env, userId);
    const plan = (await readPlan(env, now).catch(() => null))?.tier ?? null;
    const when = new Date(at ?? now).toISOString();
    await postCapture(env, {
      api_key: env.POSTHOG_KEY?.trim(),
      event,
      distinct_id: distinctId,
      ...(at === undefined ? {} : { timestamp: when }),
      properties: {
        ...properties,
        instance_id: id,
        plan,
        time: when,
        $groups: { instance: id },
        // No location is derived from this server's IP.
        $geoip_disable: true,
      },
    });
  } catch {
    logWarn("analytics_send_failed", { code: "error" });
  }
}

/** Interactive steps can recur. They never claim a server milestone. */
export function trackOnboardingEvent(
  env: Env,
  user: Member,
  event: ParsedOnboardingEvent,
  ctx?: Ctx,
): void {
  if (!ctx || !analyticsOn(env) || isGuestRole(user.role)) return;
  ctx.waitUntil(sendMemberEvent(env, user.id, event, Date.now()));
}

/** Schedules the event after the response, or detaches it without a context. */
export async function activation(
  env: Env,
  event: ActivationEvent,
  userId: string,
  ctx?: Ctx,
): Promise<void> {
  if (!analyticsOn(env)) return;
  const p = sendActivation(env, event, userId);
  // Never awaited: a slow PostHog must not delay the caller (sendActivation never rejects).
  if (ctx) ctx.waitUntil(p);
  else void p;
}

/** One settings row per member and step: written once, its value is the first time (ms). */
export const memberFirstKey = (event: ActivationEvent, userId: string) =>
  `analytics:first:${event}:${userId}`;

const SET_FIRST = `insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing`;

/** A per-isolate memo of claimed (step, member) pairs: skips D1 once known recorded. */
const recordedFor = installCache(() => new Set<string>());
export const resetAnalyticsMemo = () => recordedFor().clear();

/**
 * Records a member's first time of a step and sends its event, once per member.
 * Touches nothing (no D1, no call) unless analytics is on. A guest or an
 * unknown user has no per-person event. Never throws.
 */
export async function noteMemberFirst(
  env: Env,
  userId: string,
  step: FirstStep,
  ctx?: Ctx,
): Promise<void> {
  const event = typeof step === "string" ? step : step.event;
  if (!analyticsOn(env) || recordedFor(env).has(`${event}:${userId}`)) return;
  // The D1 claim and the send run after the response, never inline.
  const p = claimMemberFirst(
    env,
    userId,
    event,
    typeof step === "string" ? undefined : step,
  );
  if (ctx) ctx.waitUntil(p);
  else void p;
}

async function claimMemberFirst(
  env: Env,
  userId: string,
  event: First,
  details?: FirstDetails,
): Promise<void> {
  try {
    // Measure the action before any background lookup or delivery delay.
    const now = Date.now();
    const user = await getUser(env, userId);
    if (!user || isGuestRole(user.role)) return;
    const newStep =
      event === "desktop_signed_in" ||
      event === "memory_connected" ||
      event === "first_memory_saved";
    if (newStep && !(await onboardingAnalyticsOn(env, user))) return;
    // first_page_published counts the checklist's firstArtifact: not the
    // provisioner's self-test, not the seeded Welcome (by id once recorded; by
    // its title while the seed is still being written).
    if (event === "first_page_published") {
      const mine = await stmt(
        env.DB,
        `select 1 as x from artifacts where owner_id = ?1 and deleted_at is null
           and not ${SELF_TEST} and ${NOT_A_WELCOME} and ${notSealedRaw()}
           and not (title = ?2 and exists (select 1 from settings where key in (?3, ?4) and coalesce(json_extract(value, '$.artifactId'), '') = ''))
         limit 1`,
      )
        .bind(userId, WELCOME_TITLE, welcomeKey(userId), WELCOME_KEY)
        .first();
      if (!mine) return;
    }
    // #2953: until every older page was read for typed comments, a person's
    // true first may be months old: the backfill sends it with its original
    // time (it reads the same stored first), so a live one waits. A person
    // created after the scan began has no older comment to find: theirs is
    // sent at once.
    let at: number | undefined;
    if (event === "first_comment") {
      const row = await stmt(
        env.DB,
        `select s.value from settings s join users u on u.id = ?1
         where s.key = ?2 and (
           exists (select 1 from settings where key = ?3)
           or u.created_at >= cast((select value from settings where key = ?4) as integer)
         )`,
      )
        .bind(
          userId,
          commentedKey(userId),
          FIRST_COMMENT_SCAN_DONE_KEY,
          FIRST_COMMENT_SCAN_STARTED_KEY,
        )
        .first<{ value: string }>();
      // The stored typed first (never a page id): none on record, no event.
      const fc = parseFirstComment(row?.value);
      if (!fc) return;
      at = fc.at;
    }
    const r = await stmt(env.DB, SET_FIRST)
      .bind(memberFirstKey(event, userId), String(at ?? now))
      .run();
    recordedFor(env).add(`${event}:${userId}`);
    if (!r.meta.changes) return;
    const extended =
      newStep ||
      (COMPLETION_STEPS.has(event) && (await onboardingAnalyticsOn(env, user)));
    const fields = extended && details ? firstProperties(details) : {};
    // A slow capture mustn't place the final reply after its completion.
    const timestamp = at ?? (extended ? now : undefined);
    await Promise.all([
      sendMemberEvent(env, userId, { event, ...fields }, now, timestamp),
      extended && COMPLETION_STEPS.has(event) && claimCompletion(env, userId),
    ]);
  } catch (e) {
    logWarn("analytics_first_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

function firstProperties(step: FirstDetails) {
  if (step.event === "desktop_signed_in")
    return { os: DesktopOsSchema.safeParse(step.os).data ?? "unknown" };
  const via: Via =
    step.via === "desktop" || step.via === "oauth" ? step.via : "token";
  return {
    via,
    ...(step.event === "agent_connected" && step.clientKind
      ? { client_kind: normalizeAgentClientKind(step.clientKind) }
      : {}),
  } as const;
}

// Desktop connection receipts recognize two more apps than the #4251
// per-tool product buckets. Keep the same classification for MCP sign-ins.
export function normalizeAgentClientKind(name?: string): ClientKind {
  if (name && /^(vs\s?code|visual studio code)\b/i.test(name)) return "vscode";
  if (name === "windsurf") return "windsurf";
  return normalizeMcpClientProduct(name);
}

// Use the latest of the four earned timestamps, even if the typed-comment
// scan finishes last. A checklist dismissal or client event cannot complete it.
const COMPLETION_STEPS = new Set<ActivationEvent>([
  "agent_connected",
  "first_page_published",
  "first_comment",
  "agent_replied_to_mention",
]);
const DAY_SECONDS = 86_400;

async function claimCompletion(env: Env, userId: string): Promise<void> {
  // One atomic, insert-only claim across concurrent requests and isolates.
  const row = await stmt(
    env.DB,
    `insert or ignore into settings (key, value)
    select ?1, cast(max(cast(value as integer)) as text) from settings
    where key in (?2, ?3, ?4, ?5) having count(*) = 4
    returning value, (select created_at from users where id = ?6) as createdAt`,
  )
    .bind(
      memberFirstKey("onboarding_completed", userId),
      ...Array.from(COMPLETION_STEPS, (step) => memberFirstKey(step, userId)),
      userId,
    )
    .first<{ value: string; createdAt: number }>();
  if (!row) return;
  const at = Number(row.value);
  // Round up so that a completion just over five minutes stays over 300s.
  const elapsed = Math.ceil((at - row.createdAt) / 1000);
  await sendMemberEvent(
    env,
    userId,
    {
      event: "onboarding_completed",
      time_to_complete_sec: Math.min(DAY_SECONDS, Math.max(0, elapsed)),
    },
    Date.now(),
    at,
  );
}

// ------------------------------------------------------------------ backfill

/** Written once the stored firsts have all been sent: the backfill never repeats. */
export const BACKFILL_KEY = "analytics:backfill:done";
/** At most this many events per run; the daily cron continues next day. */
export const BACKFILL_BATCH = 50;

type Candidate = { userId: string; event: ActivationEvent; at: number };

/** Each member's first times already stored, with their original times (ms). */
async function backfillCandidates(env: Env): Promise<Candidate[]> {
  const [people, signed, connected, published, firsts] = await env.DB.batch([
    stmt(
      env.DB,
      "select id from users where role <> 'guest' and status = 'active'",
    ),
    stmt(
      env.DB,
      "select id, created_at as at from users where role <> 'guest' and status = 'active' and last_seen_at is not null",
    ),
    stmt(
      env.DB,
      `select user_id as id, min(t) as at from (
         select user_id, last_used_at as t from agent_grants where last_used_at is not null
         union all select user_id, last_used_at from tokens where revoked_at is null and last_used_at is not null and desktop_client is null
       ) where not exists (
         select 1 from settings where key = 'analytics:first:memory_connected:' || user_id
       ) group by user_id`,
    ),
    stmt(
      env.DB,
      `select owner_id as id, min(created_at) as at from artifacts
        where deleted_at is null and not ${SELF_TEST} and ${NOT_A_WELCOME} and ${notSealedRaw()} group by owner_id`,
    ),
    stmt(
      env.DB,
      `select key, value from settings
        where key like 'onboarding:named:%' or key like 'onboarding:mention-replied:%'
           or key like 'onboarding:ask-answered:%'`,
    ),
  ]);
  const ok = new Set(
    ((people?.results ?? []) as { id: string }[]).map((r) => r.id),
  );
  const out: Candidate[] = [];
  const rows = (r: typeof signed, event: ActivationEvent): void => {
    for (const x of (r?.results ?? []) as { id: string; at: number }[])
      if (ok.has(x.id) && Number.isFinite(x.at))
        out.push({ userId: x.id, event, at: x.at });
  };
  rows(signed, "signed_up");
  // Legacy token/grant touch times are ambiguous for Memory users. Their
  // main connection, if any, is claimed directly at /mcp.
  rows(connected, "agent_connected");
  rows(published, "first_page_published");
  const byPrefix: [string, ActivationEvent][] = [
    ["onboarding:named:", "agent_named"],
    ["onboarding:mention-replied:", "agent_replied_to_mention"],
    ["onboarding:ask-answered:", "first_ask_answered"],
  ];
  for (const r of (firsts?.results ?? []) as { key: string; value: string }[])
    for (const [prefix, event] of byPrefix)
      if (r.key.startsWith(prefix)) {
        const userId = r.key.slice(prefix.length);
        const at = Number(r.value);
        if (ok.has(userId) && Number.isFinite(at) && at > 0)
          out.push({ userId, event, at });
      }
  return out.sort((a, b) => a.at - b.at);
}

async function sendBackfilledFirst(env: Env, { event, userId, at }: Candidate) {
  await sendActivation(env, event, userId, Date.now(), at);
  if (!COMPLETION_STEPS.has(event)) return;
  const user = await getUser(env, userId);
  if (user && (await onboardingAnalyticsOn(env, user)))
    await claimCompletion(env, userId);
}

/**
 * One-time backfill: once the PostHog key is present, sends each member's
 * stored first times with their ORIGINAL times, once per install. Each
 * (member, step) is claimed first (the same row a live first writes), so a
 * step is never sent twice, live or backfilled. At most BACKFILL_BATCH events
 * per run; when all are done the marker is written and it never runs again.
 * Best effort: never throws.
 */
export async function backfillActivation(env: Env): Promise<void> {
  if (!analyticsOn(env)) return;
  try {
    const done = await stmt(
      env.DB,
      "select 1 as x from settings where key = ?1",
    )
      .bind(BACKFILL_KEY)
      .first();
    if (done) return;
    let sent = 0;
    for (const c of await backfillCandidates(env)) {
      if (sent >= BACKFILL_BATCH) return;
      const r = await stmt(env.DB, SET_FIRST)
        .bind(memberFirstKey(c.event, c.userId), String(c.at))
        .run();
      recordedFor(env).add(`${c.event}:${c.userId}`);
      if (r.meta.changes === 0) continue;
      await sendBackfilledFirst(env, c);
      sent++;
    }
    await stmt(env.DB, SET_FIRST).bind(BACKFILL_KEY, String(Date.now())).run();
  } catch (e) {
    logWarn("analytics_backfill_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * Its own marker, so an install whose BACKFILL_KEY is already written (the
 * stored firsts of #2879 were all sent) still gets first_comment (#2953).
 */
export const BACKFILL_FIRST_COMMENT_KEY = "analytics:backfill:first_comment";
/** Events per run of the every-2-minute tick: each is a claim and a send, so it stays inside a small subrequest budget. */
export const FIRST_COMMENT_BACKFILL_BATCH = 10;

/**
 * #2953: sends first_comment for every active, non-guest member with a stored
 * first typed comment, with its ORIGINAL time, once per install. Waits until
 * the historical scan has read every page (scanFirstComments), so a person's
 * earliest comment is the one sent. Each (member, step) is claimed first with
 * the row a live first writes, so it is never sent twice. The SQL skips legacy
 * timestamps before its LIMIT (only typed metadata is a candidate), so they
 * never fill a batch. At most `batch` per run; the marker is written when none
 * is left. Only the time goes out: no page id, title or text. Never throws.
 */
export async function backfillFirstComment(
  env: Env,
  /** Events per run; injectable for tests. */
  batch: number = FIRST_COMMENT_BACKFILL_BATCH,
): Promise<void> {
  if (!analyticsOn(env)) return;
  try {
    const has = (key: string) =>
      stmt(env.DB, "select 1 as x from settings where key = ?1")
        .bind(key)
        .first();
    if (await has(BACKFILL_FIRST_COMMENT_KEY)) return;
    if (!(await has(FIRST_COMMENT_SCAN_DONE_KEY))) return;
    const { results } = await stmt(
      env.DB,
      `select substr(s.key, length(?1) + 1) as id, s.value as value from settings s
        join users u on u.id = substr(s.key, length(?1) + 1)
       where substr(s.key, 1, length(?1)) = ?1
         and ${typedAtSql("s.value")} is not null
         and u.role <> 'guest' and u.status = 'active'
         and not exists (select 1 from settings d
                          where d.key = 'analytics:first:first_comment:' || u.id)
       order by s.key limit ${batch + 1}`,
    )
      .bind(commentedKey(""))
      .all<{ id: string; value: string }>();
    let sent = 0;
    for (const r of results) {
      if (sent >= batch) return;
      const fc = parseFirstComment(r.value);
      if (!fc) continue;
      const claim = await stmt(env.DB, SET_FIRST)
        .bind(memberFirstKey("first_comment", r.id), String(fc.at))
        .run();
      recordedFor(env).add(`first_comment:${r.id}`);
      if (claim.meta.changes === 0) continue;
      await sendBackfilledFirst(env, {
        event: "first_comment",
        userId: r.id,
        at: fc.at,
      });
      sent++;
    }
    await stmt(env.DB, SET_FIRST)
      .bind(BACKFILL_FIRST_COMMENT_KEY, String(Date.now()))
      .run();
  } catch (e) {
    logWarn("analytics_backfill_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

// ------------------------------------------------------------ MCP tracking (#4251)

export type McpAnalyticsEndpoint = typeof MCP_PATH | typeof MEMORY_MCP_PATH;
export type McpAuthKind = "oauth" | "pat" | "linked_proxy";

export const MCP_ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid_input",
  "rate_limited",
  "conflict",
  "internal",
  "unknown",
] as const;
export type McpAnalyticsErrorCode = (typeof MCP_ERROR_CODES)[number];

export const MCP_CLIENT_PRODUCTS = [
  "claude_code",
  "claude_desktop",
  "codex",
  "antigravity",
  "cursor",
  "opencode",
  "freehand",
  "t3_code",
  "pi",
  "hermes",
  "other",
] as const;
export type McpClientProduct = (typeof MCP_CLIENT_PRODUCTS)[number];

const MCP_ERROR_CODE_SET: ReadonlySet<string> = new Set(MCP_ERROR_CODES);
const MCP_CLIENT_PRODUCT_SET: ReadonlySet<string> = new Set(
  MCP_CLIENT_PRODUCTS,
);
const MAIN_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  TOOL_DEFS.map((t) => t.name),
);
const MEMORY_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MEMORY_TOOL_NAMES,
  STAGE_MEMORY_PROPOSALS_TOOL,
]);
const ALL_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MAIN_MCP_TOOL_NAMES,
  ...MEMORY_MCP_TOOL_NAMES,
]);
const MCP_PROTOCOL_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLIENT_NAME_SCAN_MAX = 256;

/**
 * Synchronous fail-closed gate for MCP PostHog tracking (#4251): requires BOTH
 * `analyticsOn(env)` (hosted + POSTHOG_KEY + INSTALL_ID) AND Quonfig flag
 * `analytics.mcp_tracking === true`. When false, zero D1 or network work runs.
 */
export const mcpTrackingOn = (
  env: Env,
  flags?: Pick<RuntimeFlags, typeof ANALYTICS_MCP_TRACKING_FLAG>,
): boolean => analyticsOn(env) && flags?.[ANALYTICS_MCP_TRACKING_FLAG] === true;

/** Normalizes an MCP endpoint to the two allowed paths. */
export const normalizeMcpEndpoint = (endpoint: string): McpAnalyticsEndpoint =>
  endpoint === MEMORY_MCP_PATH ? MEMORY_MCP_PATH : MCP_PATH;

/**
 * Strict static allowlist for MCP tool names: only server-registered tools on
 * the endpoint pass through verbatim; anything unrecognized becomes "unknown".
 */
export function normalizeMcpToolName(
  name: string | null | undefined,
  endpoint?: McpAnalyticsEndpoint,
): string {
  if (typeof name !== "string" || !name) return "unknown";
  const allow =
    endpoint === MEMORY_MCP_PATH
      ? MEMORY_MCP_TOOL_NAMES
      : endpoint === MCP_PATH
        ? MAIN_MCP_TOOL_NAMES
        : ALL_MCP_TOOL_NAMES;
  return allow.has(name) ? name : "unknown";
}

/**
 * Maps any internal/API error code string to our fixed 8-value enum.
 * Never returns raw error text.
 */
export function normalizeMcpErrorCode(
  raw: string | null | undefined,
): McpAnalyticsErrorCode {
  if (typeof raw !== "string") return "unknown";
  const code = raw.trim().toLowerCase();
  if (!code) return "unknown";
  if (MCP_ERROR_CODE_SET.has(code)) return code as McpAnalyticsErrorCode;
  if (Object.hasOwn(STATUS_FOR, code)) {
    const status = STATUS_FOR[code as ErrorCode];
    if (status === 401) return "unauthorized";
    if (status === 403) return "forbidden";
    if (status === 404 || status === 410) return "not_found";
    if (status === 400 || status === 413 || status === 422)
      return "invalid_input";
    if (status === 429) return "rate_limited";
    if (status === 409) return "conflict";
    if (status >= 500) return "internal";
  }
  return "unknown";
}

/**
 * Maps any client name / harness kind / User-Agent string to the strict
 * allowlisted product bucket. Freeform strings never leave the server.
 */
export function normalizeMcpClientProduct(
  raw: string | null | undefined,
): McpClientProduct {
  if (typeof raw !== "string") return "other";
  const s = raw.slice(0, CLIENT_NAME_SCAN_MAX).trim().toLowerCase();
  if (!s) return "other";
  if (MCP_CLIENT_PRODUCT_SET.has(s)) return s as McpClientProduct;
  if (/claude[\s_-]*desktop|^claude[\s_-]*ai$/i.test(s))
    return "claude_desktop";
  if (/claude[\s_-]*code|\bclaude\b/i.test(s)) return "claude_code";
  if (/\bcodex\b|codex[-_]/i.test(s)) return "codex";
  if (/antigravity|^agy(?:$|[^a-z0-9])|\bagy\b/i.test(s)) return "antigravity";
  if (/\bcursor\b|cursor[-_]/i.test(s)) return "cursor";
  if (/opencode/i.test(s)) return "opencode";
  if (/freehand/i.test(s)) return "freehand";
  if (/t3[\s_-]*code|\bt3code\b/i.test(s)) return "t3_code";
  if (/\bhermes\b|hermes[-_]/i.test(s)) return "hermes";
  if (/^pi(?:$|[-_\s/])|\bpi[-_](?:code|mcp|agent)\b/i.test(s)) return "pi";
  return "other";
}

/** Allowlists MCP protocol versions matching YYYY-MM-DD, else "other". */
export function normalizeMcpProtocolVersion(
  raw: string | null | undefined,
): string {
  if (typeof raw !== "string") return "other";
  return MCP_PROTOCOL_VERSION_RE.test(raw) ? raw : "other";
}

/** Clamps duration to a non-negative integer millisecond value. */
export const normalizeMcpDurationMs = (durationMs: number): number =>
  Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;

/** Strict allowlist for MCP auth kinds. */
export const normalizeMcpAuthKind = (kind: string): McpAuthKind =>
  kind === "pat" || kind === "linked_proxy" || kind === "oauth"
    ? kind
    : "oauth";

const TRACKABLE_MEMBER_ROLES: ReadonlySet<string> = new Set([
  "owner",
  "admin",
  "member",
]);

export const isTrackableMember = (
  userId: string | null | undefined,
  userRole: Member["role"] | null | undefined,
): userId is string =>
  typeof userId === "string" &&
  userId.trim().length > 0 &&
  typeof userRole === "string" &&
  TRACKABLE_MEMBER_ROLES.has(userRole) &&
  !isGuestRole(userRole as Member["role"]);

export type McpToolCalledInput = {
  userId: string;
  userRole?: Member["role"];
  endpoint: McpAnalyticsEndpoint;
  toolName: string | null | undefined;
  status: "ok" | "error";
  errorCode?: string | null;
  durationMs: number;
  clientProduct: string | null | undefined;
  authKind: McpAuthKind;
  /**
   * The JSON-RPC method that was tracked (#4278). Only `tools/call` (the
   * default) also emits PostHog's `$mcp_tool_call`; a pre-dispatch rejection of
   * `initialize` / `server/discover` keeps only the legacy event.
   */
  rpcMethod?: McpTrackedRpcMethod;
  /** Negotiated MCP protocol version, when known (normalized before sending). */
  protocolVersion?: string | null;
  /** The result's `recall` and number of hits: sent only for `memory_search`. */
  recall?: string;
  hitCount?: number;
};

export type McpSessionInitializedInput = {
  userId: string;
  userRole?: Member["role"];
  endpoint: McpAnalyticsEndpoint;
  clientProduct: string | null | undefined;
  protocolVersion: string | null | undefined;
  authKind: McpAuthKind;
  /** `clientInfo.version` (#4278): sent only when it is purely numeric dotted. */
  clientVersion?: string | null;
};

export type McpResourceReadInput = {
  userId: string;
  userRole?: Member["role"];
  endpoint: McpAnalyticsEndpoint;
  /** The requested URI: sent only when it is a fixed server doc URI, else "unknown". */
  resourceUri: string | null | undefined;
  status: "ok" | "error";
  errorCode?: string | null;
  durationMs: number;
  clientProduct: string | null | undefined;
  authKind: McpAuthKind;
  protocolVersion?: string | null;
};

// ------------------------------------- PostHog MCP analytics schema (#4278)
//
// Alongside the legacy `mcp_tool_called` / `mcp_session_initialized` events
// (#4251, unchanged), each tracked request also sends PostHog's documented MCP
// analytics event (https://posthog.com/docs/mcp-analytics/events) so PostHog's
// MCP dashboards work: `$mcp_tool_call`, `$mcp_initialize`, `$mcp_resource_read`.
// Same gate, same anonymous distinct_id, same `$geoip_disable`, same fixed base
// properties. Only allowlisted enum values go out: never `$mcp_parameters`,
// `$mcp_response`, `$mcp_error_message`, a user agent, an artifact title, body,
// URL or id, or any freeform client string.

/** `$mcp_source` value PostHog's MCP analytics dashboards filter on. */
export const POSTHOG_MCP_SOURCE = "posthog_mcp_analytics" as const;

export type McpSurface = "mcp" | "memory_mcp";
export type McpTrackedRpcMethod =
  | "tools/call"
  | "initialize"
  | "server/discover";

/** The MCP surface of an endpoint: `/mcp` → "mcp", `/memory/mcp` → "memory_mcp". */
export const mcpSurfaceOf = (endpoint: string): McpSurface =>
  normalizeMcpEndpoint(endpoint) === MEMORY_MCP_PATH ? "memory_mcp" : "mcp";

/** The fixed `McpServer` name of each surface (server.ts, memory-server.ts). */
export const MCP_SERVER_NAMES: Readonly<Record<McpSurface, string>> = {
  mcp: "open-artifacts",
  memory_mcp: "open-artifacts-memory",
};

/**
 * The only resource URIs that leave the server verbatim: the fixed docs the
 * `/mcp` server registers (RUNTIME_DOC_URI, SKILL_DOC_URI, IMPORT_DOC_URI; a
 * test keeps this list in sync). Any other requested URI becomes "unknown".
 */
export const MCP_RESOURCE_URIS = [
  "openartifacts://docs/runtime",
  "openartifacts://docs/skill",
  "openartifacts://docs/import",
] as const;
const MCP_RESOURCE_URI_SET: ReadonlySet<string> = new Set(MCP_RESOURCE_URIS);

/** Allowlists a resource URI to the fixed server docs, else "unknown". */
export const normalizeMcpResourceName = (
  uri: string | null | undefined,
): string =>
  typeof uri === "string" && MCP_RESOURCE_URI_SET.has(uri) ? uri : "unknown";

const MCP_CLIENT_VERSION_RE = /^\d{1,6}(?:\.\d{1,6}){0,3}$/;

/** Allowlists a purely numeric dotted client version (e.g. "2.1.0"), else "other". */
export function normalizeMcpClientVersion(
  raw: string | null | undefined,
): string {
  if (typeof raw !== "string") return "other";
  const v = raw.trim();
  return MCP_CLIENT_VERSION_RE.test(v) ? v : "other";
}

/** The fixed base every MCP event carries (activation-identical) plus `distinct_id`. */
async function mcpBase(
  env: Env,
  userId: string,
  now: number,
): Promise<{ distinctId: string; props: Record<string, unknown> }> {
  const id = installId(env) as string;
  const distinctId = await memberDistinctId(env, userId);
  const plan = (await readPlan(env, now).catch(() => null))?.tier ?? null;
  return {
    distinctId,
    props: {
      instance_id: id,
      plan,
      time: new Date(now).toISOString(),
      $groups: { instance: id },
      // No location is derived from this server's IP.
      $geoip_disable: true,
    },
  };
}

/** PostHog MCP analytics schema properties shared by every `$mcp_*` event. */
function mcpSchemaProps(
  endpoint: McpAnalyticsEndpoint,
  clientProduct: string | null | undefined,
  authKind: McpAuthKind,
  protocolVersion: string | null | undefined,
): Record<string, unknown> {
  const surface = mcpSurfaceOf(endpoint);
  return {
    $mcp_source: POSTHOG_MCP_SOURCE,
    $mcp_interface: "mcp",
    $mcp_server_name: MCP_SERVER_NAMES[surface],
    $mcp_server_version: VERSION,
    $mcp_client_name: normalizeMcpClientProduct(clientProduct),
    ...(protocolVersion == null
      ? {}
      : {
          $mcp_protocol_version: normalizeMcpProtocolVersion(protocolVersion),
        }),
    mcp_surface: surface,
    auth_kind: normalizeMcpAuthKind(authKind),
  };
}

/** Sends several capture payloads in parallel; never throws, logs only a code. */
async function postCaptures(
  env: Env,
  payloads: Record<string, unknown>[],
): Promise<void> {
  const results = await Promise.allSettled(
    payloads.map((p) => postCapture(env, p)),
  );
  for (const r of results)
    if (r.status === "rejected")
      logWarn("analytics_send_failed", {
        code: r.reason instanceof Error ? r.reason.name : "error",
      });
}

/**
 * #5166: the two enums a successful `memory_search` adds to `$mcp_tool_call`.
 * Anything outside them is left out, never passed through.
 */
function memorySearchProps(
  toolName: string,
  status: "ok" | "error",
  { recall, hitCount }: Pick<McpToolCalledInput, "recall" | "hitCount">,
): { recall_mode?: "hybrid" | "keyword"; hit_bucket?: "0" | "1-3" | "4+" } {
  if (toolName !== "memory_search" || status !== "ok") return {};
  return {
    ...(recall === "hybrid" || recall === "keyword"
      ? { recall_mode: recall }
      : {}),
    ...(hitCount === undefined
      ? {}
      : { hit_bucket: hitCount === 0 ? "0" : hitCount <= 3 ? "1-3" : "4+" }),
  };
}

/**
 * Sends one privacy-safe `mcp_tool_called` event now; never throws.
 * Internal helper — callers must go through `trackMcpToolCalled` so
 * `mcpTrackingOn(env, flags)` and `ctx.waitUntil` can never be bypassed.
 */
async function sendMcpToolCalled(
  env: Env,
  input: McpToolCalledInput,
  now = Date.now(),
): Promise<void> {
  if (!analyticsOn(env)) return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  try {
    const { distinctId, props } = await mcpBase(env, input.userId, now);
    const endpoint = normalizeMcpEndpoint(input.endpoint);
    const status = input.status === "error" ? "error" : "ok";
    const toolName = normalizeMcpToolName(input.toolName, endpoint);
    const errorCode =
      status === "error" ? normalizeMcpErrorCode(input.errorCode) : undefined;
    const durationMs = normalizeMcpDurationMs(input.durationMs);
    const payloads: Record<string, unknown>[] = [
      {
        api_key: env.POSTHOG_KEY?.trim(),
        event: "mcp_tool_called",
        distinct_id: distinctId,
        properties: {
          ...props,
          endpoint,
          tool_name: toolName,
          status,
          ...(errorCode ? { error_code: errorCode } : {}),
          duration_ms: durationMs,
          client_product: normalizeMcpClientProduct(input.clientProduct),
          auth_kind: normalizeMcpAuthKind(input.authKind),
        },
      },
    ];
    if ((input.rpcMethod ?? "tools/call") === "tools/call")
      payloads.push({
        api_key: env.POSTHOG_KEY?.trim(),
        event: "$mcp_tool_call",
        distinct_id: distinctId,
        properties: {
          ...props,
          ...mcpSchemaProps(
            endpoint,
            input.clientProduct,
            input.authKind,
            input.protocolVersion,
          ),
          $mcp_tool_name: toolName,
          $mcp_duration_ms: durationMs,
          $mcp_is_error: status === "error",
          ...(errorCode ? { $mcp_error_type: errorCode } : {}),
          ...memorySearchProps(toolName, status, input),
        },
      });
    await postCaptures(env, payloads);
  } catch (e) {
    logWarn("analytics_send_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * Enqueues one `mcp_tool_called` event via `ctx.waitUntil` when BOTH
 * `analyticsOn(env)` and `flags["analytics.mcp_tracking"]` are on. Never blocks or throws.
 */
export function trackMcpToolCalled(
  env: Env,
  flags: Pick<RuntimeFlags, typeof ANALYTICS_MCP_TRACKING_FLAG> | undefined,
  input: McpToolCalledInput,
  ctx?: Ctx,
): void {
  if (!mcpTrackingOn(env, flags)) return;
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  ctx.waitUntil(sendMcpToolCalled(env, input));
}

/**
 * Sends one privacy-safe `mcp_session_initialized` event now; never throws.
 * Internal helper — callers must go through `trackMcpSessionInitialized` so
 * `mcpTrackingOn(env, flags)` and `ctx.waitUntil` can never be bypassed.
 */
async function sendMcpSessionInitialized(
  env: Env,
  input: McpSessionInitializedInput,
  now = Date.now(),
): Promise<void> {
  if (!analyticsOn(env)) return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  try {
    const { distinctId, props } = await mcpBase(env, input.userId, now);
    const endpoint = normalizeMcpEndpoint(input.endpoint);
    const protocolVersion = normalizeMcpProtocolVersion(input.protocolVersion);
    await postCaptures(env, [
      {
        api_key: env.POSTHOG_KEY?.trim(),
        event: "mcp_session_initialized",
        distinct_id: distinctId,
        properties: {
          ...props,
          endpoint,
          client_product: normalizeMcpClientProduct(input.clientProduct),
          protocol_version: protocolVersion,
          auth_kind: normalizeMcpAuthKind(input.authKind),
        },
      },
      {
        api_key: env.POSTHOG_KEY?.trim(),
        event: "$mcp_initialize",
        distinct_id: distinctId,
        properties: {
          ...props,
          ...mcpSchemaProps(
            endpoint,
            input.clientProduct,
            input.authKind,
            protocolVersion,
          ),
          ...(input.clientVersion == null
            ? {}
            : {
                $mcp_client_version: normalizeMcpClientVersion(
                  input.clientVersion,
                ),
              }),
        },
      },
    ]);
  } catch (e) {
    logWarn("analytics_send_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * Enqueues one `mcp_session_initialized` event via `ctx.waitUntil` when BOTH
 * `analyticsOn(env)` and `flags["analytics.mcp_tracking"]` are on. Never blocks or throws.
 */
export function trackMcpSessionInitialized(
  env: Env,
  flags: Pick<RuntimeFlags, typeof ANALYTICS_MCP_TRACKING_FLAG> | undefined,
  input: McpSessionInitializedInput,
  ctx?: Ctx,
): void {
  if (!mcpTrackingOn(env, flags)) return;
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  ctx.waitUntil(sendMcpSessionInitialized(env, input));
}

/** One Early Access change (#4308): which flag, its new state, and autoEnroll. */
export type LabsFlagToggled = {
  /** The beta flag key, or null when only autoEnroll changed. */
  flagKey: string | null;
  enabled: boolean;
  autoEnroll: boolean;
};

/**
 * Sends privacy-safe `labs_flag_toggled` events (#4308); never throws. A
 * workspace-level event: distinct_id is the install id, and the properties
 * are the flag key, its new state and autoEnroll only. No user id, email,
 * name, IP or user agent.
 */
async function sendLabsFlagToggled(
  env: Env,
  events: readonly LabsFlagToggled[],
  now = Date.now(),
): Promise<void> {
  if (!analyticsOn(env)) return;
  const id = installId(env) as string;
  const when = new Date(now).toISOString();
  for (const e of events) {
    try {
      await postCapture(env, {
        api_key: env.POSTHOG_KEY?.trim(),
        event: "labs_flag_toggled",
        distinct_id: id,
        properties: {
          instance_id: id,
          time: when,
          $groups: { instance: id },
          $geoip_disable: true,
          $process_person_profile: false,
          flagKey: e.flagKey,
          enabled: e.enabled,
          autoEnroll: e.autoEnroll,
        },
      });
    } catch (err) {
      logWarn("analytics_send_failed", {
        code: err instanceof Error ? err.name : "error",
      });
    }
  }
}

/**
 * Enqueues the `labs_flag_toggled` events after the response when PostHog is
 * configured (analyticsOn); a no-op otherwise. Never blocks or throws.
 */
export function trackLabsFlagToggled(
  env: Env,
  events: readonly LabsFlagToggled[],
  ctx?: Ctx,
): void {
  if (!events.length || !analyticsOn(env)) return;
  const p = sendLabsFlagToggled(env, events);
  if (ctx) ctx.waitUntil(p);
  else void p;
}

/** Sends one privacy-safe `$mcp_resource_read` event now (#4278); never throws. */
async function sendMcpResourceRead(
  env: Env,
  input: McpResourceReadInput,
  now = Date.now(),
): Promise<void> {
  if (!analyticsOn(env)) return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  try {
    const { distinctId, props } = await mcpBase(env, input.userId, now);
    const endpoint = normalizeMcpEndpoint(input.endpoint);
    const isError = input.status === "error";
    await postCaptures(env, [
      {
        api_key: env.POSTHOG_KEY?.trim(),
        event: "$mcp_resource_read",
        distinct_id: distinctId,
        properties: {
          ...props,
          ...mcpSchemaProps(
            endpoint,
            input.clientProduct,
            input.authKind,
            input.protocolVersion,
          ),
          $mcp_resource_name: normalizeMcpResourceName(input.resourceUri),
          $mcp_duration_ms: normalizeMcpDurationMs(input.durationMs),
          $mcp_is_error: isError,
          ...(isError
            ? { $mcp_error_type: normalizeMcpErrorCode(input.errorCode) }
            : {}),
        },
      },
    ]);
  } catch (e) {
    logWarn("analytics_send_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * Enqueues one `$mcp_resource_read` event via `ctx.waitUntil` when BOTH
 * `analyticsOn(env)` and `flags["analytics.mcp_tracking"]` are on (#4278).
 * Never blocks or throws; the resource body is never read or sent.
 */
export function trackMcpResourceRead(
  env: Env,
  flags: Pick<RuntimeFlags, typeof ANALYTICS_MCP_TRACKING_FLAG> | undefined,
  input: McpResourceReadInput,
  ctx?: Ctx,
): void {
  if (!mcpTrackingOn(env, flags)) return;
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  ctx.waitUntil(sendMcpResourceRead(env, input));
}

// -------------------------------------------- Memory recall telemetry (#5166)
//
// Lightweight, strictly allowlisted adoption telemetry for `load_memory`,
// `memory_search`, and `save_memory`. Emits a structured Workers log on every
// install (hosted and self-hosted) and an optional PostHog event when
// `mcpTrackingOn(env, flags)` is on. Never logs or sends query text (`q`),
// memory titles, summaries, bodies, snippets, project keys, IDs, or user PII.

export const MEMORY_RECALL_TOOLS = [
  "load_memory",
  "memory_search",
  "save_memory",
] as const;
export type MemoryRecallTool = (typeof MEMORY_RECALL_TOOLS)[number];

export const MEMORY_RECALL_MODES = ["hybrid", "keyword", "none"] as const;
export type MemoryRecallMode = (typeof MEMORY_RECALL_MODES)[number];

export type MemoryRecallScope = MemorySearchScope | "global" | "project";
export const MEMORY_RECALL_SCOPES: readonly MemoryRecallScope[] = [
  ...MemorySearchScopeSchema.options,
  "global",
  "project",
].sort() as MemoryRecallScope[];

const MEMORY_RECALL_TOOL_SET: ReadonlySet<string> = new Set(
  MEMORY_RECALL_TOOLS,
);
const MEMORY_RECALL_MODE_SET: ReadonlySet<string> = new Set(
  MEMORY_RECALL_MODES,
);
const MEMORY_RECALL_SCOPE_SET: ReadonlySet<string> = new Set(
  MEMORY_RECALL_SCOPES,
);

/** Strict allowlist for instrumented memory adoption tools. */
export function normalizeMemoryRecallTool(
  raw: string | null | undefined,
): MemoryRecallTool | null {
  return typeof raw === "string" && MEMORY_RECALL_TOOL_SET.has(raw)
    ? (raw as MemoryRecallTool)
    : null;
}

/** Strict allowlist for recall mode: "hybrid" | "keyword" | "none". */
export function normalizeMemoryRecallMode(
  raw: string | null | undefined,
): MemoryRecallMode {
  return typeof raw === "string" && MEMORY_RECALL_MODE_SET.has(raw)
    ? (raw as MemoryRecallMode)
    : "none";
}

/**
 * Strict allowlist for scopes: drops any unrecognized value (e.g. private
 * project keys or freeform strings), deduplicates, and sorts lexicographically.
 */
export function normalizeMemoryRecallScopes(
  raw: readonly string[] | null | undefined,
): MemoryRecallScope[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<MemoryRecallScope>();
  for (const s of raw) {
    if (typeof s === "string" && MEMORY_RECALL_SCOPE_SET.has(s)) {
      out.add(s as MemoryRecallScope);
    }
  }
  return [...out].sort();
}

/** Clamps hit count to a non-negative integer. */
export const normalizeMemoryRecallHitCount = (
  hitCount: number | null | undefined,
): number =>
  typeof hitCount === "number" && Number.isFinite(hitCount)
    ? Math.max(0, Math.round(hitCount))
    : 0;

export type MemoryRecallTelemetryInput = {
  userId: string;
  userRole?: Member["role"];
  tool: string | null | undefined;
  endpoint: McpAnalyticsEndpoint;
  recall: string | null | undefined;
  scopes: readonly string[] | null | undefined;
  hitCount: number;
  latencyMs: number;
  clientProduct: string | null | undefined;
  authKind: McpAuthKind;
};

export type MemoryRecallTelemetryPayload = {
  tool: MemoryRecallTool;
  endpoint: McpAnalyticsEndpoint;
  recall: MemoryRecallMode;
  scopes: MemoryRecallScope[];
  hitCount: number;
  latencyMs: number;
  clientProduct: McpClientProduct;
};

/** Reduces any input to strictly allowlisted metadata; returns null for non-memory tools. */
export function sanitizeMemoryRecallTelemetry(
  input: Pick<
    MemoryRecallTelemetryInput,
    | "tool"
    | "endpoint"
    | "recall"
    | "scopes"
    | "hitCount"
    | "latencyMs"
    | "clientProduct"
  >,
): MemoryRecallTelemetryPayload | null {
  const tool = normalizeMemoryRecallTool(input.tool);
  if (!tool) return null;
  return {
    tool,
    endpoint: normalizeMcpEndpoint(input.endpoint),
    recall: normalizeMemoryRecallMode(input.recall),
    scopes: normalizeMemoryRecallScopes(input.scopes),
    hitCount: normalizeMemoryRecallHitCount(input.hitCount),
    latencyMs: normalizeMcpDurationMs(input.latencyMs),
    clientProduct: normalizeMcpClientProduct(input.clientProduct),
  };
}

/**
 * Sends one privacy-safe `memory_recall_telemetry` PostHog event now; never
 * throws. Unexported so callers must go through `trackMemoryRecallTelemetry`.
 */
async function sendMemoryRecallTelemetry(
  env: Env,
  userId: string,
  userRole: Member["role"] | undefined,
  payload: MemoryRecallTelemetryPayload,
  authKind: McpAuthKind,
  now = Date.now(),
): Promise<void> {
  if (!analyticsOn(env)) return;
  if (!isTrackableMember(userId, userRole)) return;
  try {
    const { distinctId, props } = await mcpBase(env, userId, now);
    await postCaptures(env, [
      {
        api_key: env.POSTHOG_KEY?.trim(),
        event: "memory_recall_telemetry",
        distinct_id: distinctId,
        properties: {
          ...props,
          tool: payload.tool,
          endpoint: payload.endpoint,
          recall: payload.recall,
          scopes: payload.scopes,
          hitCount: payload.hitCount,
          latencyMs: payload.latencyMs,
          clientProduct: payload.clientProduct,
          auth_kind: normalizeMcpAuthKind(authKind),
        },
      },
    ]);
  } catch (e) {
    logWarn("analytics_send_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * Emits a privacy-safe structured server log (`memory_recall_telemetry`) on
 * every install and, when hosted MCP tracking (`analytics.mcp_tracking`) is
 * enabled with `ctx.waitUntil`, enqueues the matching PostHog event. Never
 * blocks or throws; never logs queries, titles, bodies, summaries, or PII.
 */
export function trackMemoryRecallTelemetry(
  env: Env,
  flags: Pick<RuntimeFlags, typeof ANALYTICS_MCP_TRACKING_FLAG> | undefined,
  input: MemoryRecallTelemetryInput,
  ctx?: Ctx,
): void {
  const payload = sanitizeMemoryRecallTelemetry(input);
  if (!payload) return;
  logInfo("memory_recall_telemetry", {
    tool: payload.tool,
    endpoint: payload.endpoint,
    recall: payload.recall,
    scopes: payload.scopes.join(","),
    hitCount: payload.hitCount,
    latencyMs: payload.latencyMs,
    clientProduct: payload.clientProduct,
  });
  if (!mcpTrackingOn(env, flags)) return;
  if (!ctx || typeof ctx.waitUntil !== "function") return;
  if (!isTrackableMember(input.userId, input.userRole)) return;
  ctx.waitUntil(
    sendMemoryRecallTelemetry(
      env,
      input.userId,
      input.userRole,
      payload,
      input.authKind,
    ),
  );
}
