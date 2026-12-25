import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  type AdminTelemetryAiFeature,
  type AdminTelemetrySnapshot,
  AdminTelemetrySnapshotSchema,
  ERROR_CODES,
  parseTier,
  RUNTIME_FLAGS,
  workerPlanOf,
} from "@oa/shared";
import { HTTPException } from "hono/http-exception";
import { authConfig } from "../auth/config.js";
import { creatorCount, monthOf } from "../billing/creators.js";
import { stmt } from "../db/stmt.js";
import { readHealth } from "../directory/health.js";
import { emailEnabled } from "../email/send.js";
import type { Env } from "../env.js";
import { runtimeFlagsDetailed } from "../flags/index.js";
import { ApiError, isD1QuotaError, isStorageFailure } from "../http/errors.js";
import { readTelemetryPageMetrics } from "../page-reads/index.js";
import { VERSION } from "../version.gen.js";
import { getSettingsKv, toSettings } from "./members.js";
import { OUTSIDE_SHARING_KEY, outsideSharingOn } from "./outside.js";
import { directoryMode } from "./spaces.js";
import { RECALL_DIMENSIONS } from "./user-word-recall.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DAYS_30 = 30 * DAY_MS;
const ERROR_RETENTION_HOURS = 14 * 24;
const ERROR_TOP_CODES_LIMIT = 25;
const SUPPORT_MEMBERS_LIMIT = 200;
const MASKED_EMAIL_MAX = 120;

const ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set(ERROR_CODES);
const ALLOWED_AI_FEATURES: ReadonlySet<string> =
  new Set<AdminTelemetryAiFeature>(["assistant", "memory", "capture", "other"]);
const ALLOWED_MEMBER_ROLES: ReadonlySet<string> = new Set([
  "owner",
  "admin",
  "member",
  "guest",
]);
const CODE_FOR_HTTP_STATUS: Readonly<Record<number, string>> = {
  400: "bad_request",
  401: "unauthorized",
  413: "too_large",
};
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function emptyDays30(): number[] {
  return Array.from({ length: 30 }, () => 0);
}

/**
 * Maps a thrown error to a strictly cardinality-bounded telemetry error code:
 * an allowlisted `ERROR_CODES` member (with unhandled 5xx normalized to
 * `"internal"` to match `toErrorResponse`).
 */
export function telemetryErrorCodeOf(e: unknown): string {
  if (e instanceof ApiError) {
    return ALLOWED_ERROR_CODES.has(e.code) ? e.code : "internal";
  }
  if (isD1QuotaError(e)) return "quota_exceeded";
  if (e instanceof HTTPException) {
    return CODE_FOR_HTTP_STATUS[e.status] ?? "internal";
  }
  if (isStorageFailure(e)) return "storage_unavailable";
  return "internal";
}

/**
 * Increments the hourly allowlisted error counter for hosted platform telemetry
 * (open-artifacts-cloud#1132). Self-hosted installs skip writes completely.
 * Intended to run inside `waitUntil(...).catch(() => {})` so it never adds
 * latency to error responses and never throws.
 */
export async function recordApiErrorCount(
  env: Env,
  e: unknown,
  now = Date.now(),
): Promise<void> {
  if (env.HOSTED !== "1") return;
  const code = telemetryErrorCodeOf(e);
  const bucketHour = Math.floor(now / HOUR_MS);
  await stmt(
    env.DB,
    `INSERT INTO api_error_counts (bucket_hour, error_code, count, last_seen_at)
     VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(bucket_hour, error_code) DO UPDATE SET
       count = count + 1,
       last_seen_at = max(api_error_counts.last_seen_at, excluded.last_seen_at)`,
  )
    .bind(bucketHour, code, now)
    .run();
}

/** Daily maintenance: prunes hourly error counter buckets older than 14 days. */
export async function sweepApiErrorCounts(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const cutoffHour = Math.floor(now / HOUR_MS) - ERROR_RETENTION_HOURS;
  await stmt(env.DB, `DELETE FROM api_error_counts WHERE bucket_hour < ?1`)
    .bind(cutoffHour)
    .run();
}

/**
 * Extracts ONLY the normalized domain part after `@` from a configured sender
 * address (`EMAIL_FROM`), returning `null` if unset or invalid. Never emits any
 * local-part.
 */
export function emailFromDomainOf(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const angle = /<[^<>@\s]+@([^<>@\s]+)>/i.exec(trimmed);
  const candidate = angle?.[1]
    ? angle[1].trim().toLowerCase()
    : (() => {
        const at = trimmed.lastIndexOf("@");
        if (at <= 0 || at >= trimmed.length - 1) return "";
        return trimmed
          .slice(at + 1)
          .trim()
          .toLowerCase();
      })();
  if (!candidate || candidate.length > 253 || !DOMAIN_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Masks an email address for support-access telemetry directory listings
 * (e.g. `maria@acme.com` -> `m***@acme.com`, `a@acme.com` -> `***@acme.com`).
 * Never emits a raw email address and always clamps length to <= 120 chars.
 */
export function maskEmailForTelemetry(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at >= trimmed.length - 1) return "***";
  const localChars = Array.from(trimmed.slice(0, at));
  const domainChars = Array.from(trimmed.slice(at + 1));
  if (domainChars.length === 0) return "***";
  const prefix = localChars.length <= 1 ? "***@" : `${localChars[0]}***@`;
  let out = prefix;
  for (const ch of domainChars) {
    if (out.length + ch.length > MASKED_EMAIL_MAX) break;
    out += ch;
  }
  return out;
}

/**
 * Collects a strictly metadata-only observability snapshot for Cloud Admin
 * (open-artifacts-cloud#1132).
 *
 * Privacy invariant:
 * - Returns ONLY counts, bytes, booleans, enums, versions, timestamps, opaque
 *   IDs, sender domain (never local-part), and pre-masked member emails for
 *   support-access matching.
 * - NEVER returns raw emails, artifact titles, bodies, comments, Memory text,
 *   display names, handles, tokens, or secrets.
 */
export async function collectAdminTelemetry(
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
): Promise<AdminTelemetrySnapshot> {
  const since30d = now - DAYS_30;
  const currentHour = Math.floor(now / HOUR_MS);
  const since24hHour = currentHour - 23;
  const since7dHour = currentHour - 167;
  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const sparkStart = todayStart - 29 * DAY_MS;
  const currentMonth = monthOf(now);

  const [
    pageMetrics,
    userRow,
    activeMemberBuckets,
    auditRow,
    busRow,
    tokenRow,
    oauthRow,
    streamKeyRow,
    byokRow,
    aiAccountRow,
    aiAllowanceRow,
    aiUsed30dRow,
    aiByFeatureRows,
    errorCountRows,
    sqlitePageCountRow,
    sqlitePageSizeRow,
    creatorsThisMonth,
    kv,
    resolvedFlags,
    dirHealth,
  ] = await Promise.all([
    readTelemetryPageMetrics(env, now),
    stmt(
      env.DB,
      `select
         count(*) as total,
         sum(case when status = 'active' then 1 else 0 end) as active,
         sum(case when status = 'suspended' then 1 else 0 end) as suspended,
         sum(case when status = 'active' and role = 'guest' then 1 else 0 end) as guests,
         sum(case when last_seen_at >= ?1 then 1 else 0 end) as active30d,
         max(last_seen_at) as lastSeenAt
       from users
       where erased_at is null`,
    )
      .bind(since30d)
      .first<{
        total: number;
        active: number | null;
        suspended: number | null;
        guests: number | null;
        active30d: number | null;
        lastSeenAt: number | null;
      }>(),
    stmt(
      env.DB,
      `select cast((last_seen_at - ?1) / ?2 as integer) as dayIdx, count(*) as cnt
       from users
       where erased_at is null and last_seen_at >= ?1
       group by dayIdx`,
    )
      .bind(sparkStart, DAY_MS)
      .all<{ dayIdx: number; cnt: number }>(),
    stmt(
      env.DB,
      `select count(*) as total, max(at) as lastAt from audit_events`,
    ).first<{ total: number; lastAt: number | null }>(),
    stmt(
      env.DB,
      `select
         count(*) as total,
         sum(case when revoked_at is null then 1 else 0 end) as active
       from bus_machines`,
    ).first<{ total: number; active: number | null }>(),
    stmt(
      env.DB,
      `select count(*) as active from tokens
       where revoked_at is null and (expires_at is null or expires_at > ?1)`,
    )
      .bind(now)
      .first<{ active: number }>(),
    stmt(env.DB, `select count(*) as active from agent_grants`).first<{
      active: number;
    }>(),
    stmt(
      env.DB,
      `select count(*) as active from stream_keys where revoked_at is null`,
    ).first<{ active: number }>(),
    stmt(
      env.DB,
      `select count(*) as cnt from ai_byok_credentials where tombstone = 0`,
    )
      .first<{ cnt: number }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select prepaid_balance_micro_usd as balance from ai_credit_accounts where scope_id = 'workspace'`,
    )
      .first<{ balance: number }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select granted_micro_usd as granted, used_micro_usd as used
       from ai_credit_allowances
       where scope_id = 'workspace' and period_key = ?1`,
    )
      .bind(currentMonth)
      .first<{ granted: number; used: number }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select coalesce(sum(-amount_micro_usd), 0) as usedMicro
       from ai_credit_ledger
       where scope_id = 'workspace' and kind = 'turn_usage' and created_at >= ?1`,
    )
      .bind(since30d)
      .first<{ usedMicro: number }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select
         coalesce(json_extract(metadata_json, '$.feature'), 'assistant') as feature,
         coalesce(sum(-amount_micro_usd), 0) as usedMicro,
         count(*) as turns
       from ai_credit_ledger
       where scope_id = 'workspace' and kind = 'turn_usage' and created_at >= ?1
       group by feature`,
    )
      .bind(since30d)
      .all<{ feature: string | null; usedMicro: number; turns: number }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select
         error_code as code,
         sum(case when bucket_hour >= ?1 then count else 0 end) as count24h,
         sum(count) as count7d,
         max(last_seen_at) as lastSeenAt
       from api_error_counts
       where bucket_hour >= ?2
       group by error_code
       having sum(count) > 0
       order by count7d desc, count24h desc, error_code asc`,
    )
      .bind(since24hHour, since7dHour)
      .all<{
        code: string;
        count24h: number;
        count7d: number;
        lastSeenAt: number;
      }>()
      .catch(() => null),
    stmt(env.DB, "pragma page_count")
      .first<{ page_count: number }>()
      .catch(() => null),
    stmt(env.DB, "pragma page_size")
      .first<{ page_size: number }>()
      .catch(() => null),
    creatorCount(env, currentMonth).catch(() => 0),
    getSettingsKv(env),
    runtimeFlagsDetailed(env, { id: "system", role: "owner", email: "" }, ctx, {
      allowStale: false,
    }),
    directoryMode(env) === "off"
      ? Promise.resolve(null)
      : readHealth(env).catch(() => null),
  ]);

  const supportEnabled =
    env.HOSTED === "1" &&
    resolvedFlags.flags[ADMIN_SUPPORT_ACCESS_FLAG] === true;

  const [supportGrants, supportMemberRows] = supportEnabled
    ? await Promise.all([
        stmt(
          env.DB,
          `select id as grantId, user_id as userId, status,
                  created_at as createdAt, expires_at as expiresAt,
                  impersonation_expires_at as impersonationExpiresAt
           from support_access_grants
           where (status = 'active' and revoked_at is null and redeemed_at is null and expires_at > ?1)
              or (status = 'live' and revoked_at is null and impersonation_ended_at is null and impersonation_expires_at > ?1)
           order by created_at desc
           limit 100`,
        )
          .bind(now)
          .all<{
            grantId: string;
            userId: string;
            status: "active" | "live";
            createdAt: number;
            expiresAt: number;
            impersonationExpiresAt: number | null;
          }>()
          .then((r) => r.results ?? []),
        stmt(
          env.DB,
          `with live_grants as (
             select
               id,
               user_id,
               status,
               expires_at,
               impersonation_expires_at,
               row_number() over (
                 partition by user_id
                 order by case when status = 'live' then 0 else 1 end, created_at desc
               ) as rn
             from support_access_grants
             where (status = 'active' and revoked_at is null and redeemed_at is null and expires_at > ?1)
                or (status = 'live' and revoked_at is null and impersonation_ended_at is null and impersonation_expires_at > ?1)
           )
           select
             u.id as userId,
             u.email as email,
             u.role as role,
             g.id as grantId,
             g.status as grantStatus,
             g.expires_at as grantExpiresAt,
             g.impersonation_expires_at as impersonationExpiresAt
           from users u
           left join live_grants g on g.user_id = u.id and g.rn = 1
           where u.status = 'active' and u.erased_at is null
           order by
             case when g.id is not null then 0 else 1 end asc,
             u.created_at asc
           limit ?2`,
        )
          .bind(now, SUPPORT_MEMBERS_LIMIT)
          .all<{
            userId: string;
            email: string;
            role: string;
            grantId: string | null;
            grantStatus: "active" | "live" | null;
            grantExpiresAt: number | null;
            impersonationExpiresAt: number | null;
          }>()
          .then((r) => r.results ?? []),
      ])
    : [[], []];

  const aiFeatureTotals = new Map<
    AdminTelemetryAiFeature,
    { usedMicro: number; turns: number }
  >();
  for (const row of aiByFeatureRows?.results ?? []) {
    const rawFeature =
      typeof row.feature === "string" ? row.feature.trim() : "assistant";
    const feature: AdminTelemetryAiFeature = ALLOWED_AI_FEATURES.has(rawFeature)
      ? (rawFeature as AdminTelemetryAiFeature)
      : "other";
    const cur = aiFeatureTotals.get(feature) ?? { usedMicro: 0, turns: 0 };
    cur.usedMicro += Math.max(0, Number(row.usedMicro ?? 0));
    cur.turns += Math.max(0, Number(row.turns ?? 0));
    aiFeatureTotals.set(feature, cur);
  }
  const aiByFeature = Array.from(aiFeatureTotals.entries())
    .map(([feature, agg]) => ({
      feature,
      used30dCents: Math.max(0, Math.round(agg.usedMicro / 10_000)),
      turns30d: Math.max(0, agg.turns),
    }))
    .sort(
      (a, b) =>
        b.used30dCents - a.used30dCents ||
        b.turns30d - a.turns30d ||
        a.feature.localeCompare(b.feature),
    );

  const errorEntries = (errorCountRows?.results ?? []).map((r) => ({
    code: r.code,
    count24h: Math.max(0, Number(r.count24h ?? 0)),
    count7d: Math.max(0, Number(r.count7d ?? 0)),
    lastSeenAt: new Date(
      typeof r.lastSeenAt === "number" && Number.isFinite(r.lastSeenAt)
        ? r.lastSeenAt
        : now,
    ).toISOString(),
  }));
  const errorsTotal24h = errorEntries.reduce((s, r) => s + r.count24h, 0);
  const errorsTotal7d = errorEntries.reduce((s, r) => s + r.count7d, 0);
  const errorsByCode = errorEntries.slice(0, ERROR_TOP_CODES_LIMIT);

  const nextPurgeAt =
    pageMetrics.earliestTrashDeletedAt !== null
      ? new Date(
          pageMetrics.earliestTrashDeletedAt +
            pageMetrics.trashRetentionDays * DAY_MS,
        ).toISOString()
      : null;

  const activeMembers30d = emptyDays30();
  for (const r of activeMemberBuckets.results ?? []) {
    if (r.dayIdx >= 0 && r.dayIdx < 30) {
      activeMembers30d[r.dayIdx] = Number(r.cnt ?? 0);
    }
  }

  const lastTimestamps = [
    userRow?.lastSeenAt ?? null,
    pageMetrics.lastContentAt,
    auditRow?.lastAt ?? null,
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const lastActiveAt =
    lastTimestamps.length > 0
      ? new Date(Math.max(...lastTimestamps)).toISOString()
      : null;

  const settings = toSettings(kv);
  const cfg = authConfig(env);
  const outsideSharingEnabled = kv.has(OUTSIDE_SHARING_KEY)
    ? kv.get(OUTSIDE_SHARING_KEY) === "true"
    : await outsideSharingOn(env).catch(() => false);

  const pageCount =
    typeof sqlitePageCountRow?.page_count === "number"
      ? sqlitePageCountRow.page_count
      : null;
  const pageSize =
    typeof sqlitePageSizeRow?.page_size === "number"
      ? sqlitePageSizeRow.page_size
      : null;
  const sizeAfter =
    typeof activeMemberBuckets.meta?.size_after === "number" &&
    Number.isFinite(activeMemberBuckets.meta.size_after) &&
    activeMemberBuckets.meta.size_after >= 0
      ? activeMemberBuckets.meta.size_after
      : null;
  const sqliteBytes =
    pageCount !== null && pageSize !== null ? pageCount * pageSize : sizeAfter;

  const flagsOut: AdminTelemetrySnapshot["config"]["flags"] = {};
  for (const key of RUNTIME_FLAGS) {
    flagsOut[key] = {
      enabled: resolvedFlags.flags[key] === true,
      source: resolvedFlags.source[key],
    };
  }

  const active30d = Number(userRow?.active30d ?? 0);
  const viewersOnly30d = Math.max(0, active30d - pageMetrics.creators30d);

  const rawDirMode = directoryMode(env);
  const dirMode: AdminTelemetrySnapshot["config"]["directoryMode"] =
    rawDirMode === "google"
      ? "sync_google"
      : rawDirMode === "frozen"
        ? "sync_frozen"
        : "off";
  const dirStatus = dirHealth
    ? dirHealth.customerMismatch
      ? "customer_mismatch"
      : dirHealth.staleAt !== null
        ? "stale"
        : dirHealth.unhealthySince !== null
          ? dirHealth.state
          : dirHealth.lastSuccessAt !== null
            ? "healthy"
            : dirHealth.state
    : null;

  const snapshot: AdminTelemetrySnapshot = {
    schemaVersion: 1,
    collectedAt: new Date(now).toISOString(),
    version: VERSION,
    plan: workerPlanOf(env),
    hosted: env.HOSTED === "1",
    tier: env.HOSTED === "1" ? parseTier(env.TIER) : null,
    lastActiveAt,
    members: {
      total: Number(userRow?.total ?? 0),
      active: Number(userRow?.active ?? 0),
      suspended: Number(userRow?.suspended ?? 0),
      guests: Number(userRow?.guests ?? 0),
      creatorsThisMonth,
      creators30d: pageMetrics.creators30d,
      viewersOnly30d,
      active30d,
    },
    content: {
      artifactsTotal: pageMetrics.artifactsTotal,
      artifactsLive: pageMetrics.artifactsLive,
      artifactsInTrash: pageMetrics.artifactsInTrash,
      artifacts7d: pageMetrics.artifacts7d,
      artifacts30d: pageMetrics.artifacts30d,
      versionsTotal: pageMetrics.versionsTotal,
      versions7d: pageMetrics.versions7d,
      versions30d: pageMetrics.versions30d,
      commentsTotal: pageMetrics.commentsTotal,
      comments7d: pageMetrics.comments7d,
      comments30d: pageMetrics.comments30d,
      asksTotal: pageMetrics.asksTotal,
      asksAnsweredTotal: pageMetrics.asksAnsweredTotal,
      asksAnswered7d: pageMetrics.asksAnswered7d,
      asksAnswered30d: pageMetrics.asksAnswered30d,
      auditEventsTotal: Number(auditRow?.total ?? 0),
      spacesShared: pageMetrics.spacesShared,
      foldersTotal: pageMetrics.foldersTotal,
    },
    agents: {
      active7d: pageMetrics.agentsActive7d,
      active30d: pageMetrics.agentsActive30d,
      activeAllTime: pageMetrics.agentsActiveAllTime,
      busMachinesTotal: Number(busRow?.total ?? 0),
      busMachinesActive: Number(busRow?.active ?? 0),
      oauthGrantsActive: Number(oauthRow?.active ?? 0),
      patsActive: Number(tokenRow?.active ?? 0),
      streamKeysActive: Number(streamKeyRow?.active ?? 0),
    },
    storage: {
      storedBytesTotal: pageMetrics.storedBytesTotal,
      trashBytesTotal: pageMetrics.trashBytesTotal,
      trashItemCount: pageMetrics.trashItemCount,
      trashRetentionDays: pageMetrics.trashRetentionDays,
      nextPurgeAt,
      byFormat: pageMetrics.byFormat,
      sqlitePageCount: pageCount,
      sqlitePageSize: pageSize,
      sqliteBytes,
      vectorCount: pageMetrics.vectorCount,
      vectorPendingCount: pageMetrics.vectorPendingCount,
      vectorDimensions: RECALL_DIMENSIONS,
      lastIndexedAt:
        pageMetrics.lastIndexedAt !== null
          ? new Date(pageMetrics.lastIndexedAt).toISOString()
          : null,
    },
    config: {
      defaultVisibility: settings.defaultVisibility,
      publicSharingEnabled: !env.FEATURES?.includes("public_links_off"),
      anonymousCommentsEnabled: kv.get("comments_default") === "true",
      domainJoinEnabled: cfg.domainJoin === "member",
      outsideSharingEnabled,
      directoryMode: dirMode,
      directoryStatus: dirStatus,
      emailEnabled: emailEnabled(env),
      emailFromDomain: emailFromDomainOf(env.EMAIL_FROM),
      byokConfiguredCount: Number(byokRow?.cnt ?? 0),
      connectorsCount: 0,
      flags: flagsOut,
    },
    aiCredits: {
      configured: Boolean(aiAccountRow || aiAllowanceRow),
      balanceCents: Math.round(Number(aiAccountRow?.balance ?? 0) / 10_000),
      monthlyLimitCents: aiAllowanceRow
        ? Math.round(Number(aiAllowanceRow.granted ?? 0) / 10_000)
        : null,
      used30dCents: Math.max(
        0,
        Math.round(Number(aiUsed30dRow?.usedMicro ?? 0) / 10_000),
      ),
      byFeature: aiByFeature,
    },
    errors: {
      total24h: errorsTotal24h,
      total7d: errorsTotal7d,
      byCode: errorsByCode,
    },
    sparklines30d: {
      publishes: pageMetrics.publishes30d,
      activeMembers: activeMembers30d,
      agentActivity: pageMetrics.agentActivity30d,
    },
    supportAccess: {
      enabled: supportEnabled,
      activeGrantCount: supportGrants.filter((g) => g.status === "active")
        .length,
      liveSessionCount: supportGrants.filter((g) => g.status === "live").length,
      grants: supportGrants.map((g) => ({
        grantId: g.grantId,
        userId: g.userId,
        status: g.status,
        createdAt: new Date(g.createdAt).toISOString(),
        expiresAt: new Date(g.expiresAt).toISOString(),
        impersonationExpiresAt:
          g.impersonationExpiresAt !== null
            ? new Date(g.impersonationExpiresAt).toISOString()
            : null,
      })),
      members: supportMemberRows.map((m) => {
        const hasGrant =
          m.grantId !== null &&
          (m.grantStatus === "active" || m.grantStatus === "live");
        const role = ALLOWED_MEMBER_ROLES.has(m.role)
          ? (m.role as "owner" | "admin" | "member" | "guest")
          : "member";
        return {
          userId: m.userId,
          maskedEmail: maskEmailForTelemetry(m.email),
          role,
          hasGrant,
          grantId: hasGrant ? m.grantId : null,
          grantStatus: hasGrant ? (m.grantStatus as "active" | "live") : "none",
          grantExpiresAt:
            hasGrant && m.grantExpiresAt !== null
              ? new Date(m.grantExpiresAt).toISOString()
              : null,
          impersonationExpiresAt:
            hasGrant && m.impersonationExpiresAt !== null
              ? new Date(m.impersonationExpiresAt).toISOString()
              : null,
        };
      }),
    },
  };

  return AdminTelemetrySnapshotSchema.parse(snapshot);
}
