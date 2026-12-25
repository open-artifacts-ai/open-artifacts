import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  type AdminTelemetrySnapshot,
  AdminTelemetrySnapshotSchema,
  parseTier,
  RUNTIME_FLAGS,
  workerPlanOf,
} from "@oa/shared";
import { authConfig } from "../auth/config.js";
import { creatorCount, monthOf } from "../billing/creators.js";
import { stmt } from "../db/stmt.js";
import { readHealth } from "../directory/health.js";
import { emailEnabled } from "../email/send.js";
import type { Env } from "../env.js";
import { runtimeFlagsDetailed } from "../flags/index.js";
import { readTelemetryPageMetrics } from "../page-reads/index.js";
import { VERSION } from "../version.gen.js";
import { getSettingsKv, toSettings } from "./members.js";
import { OUTSIDE_SHARING_KEY, outsideSharingOn } from "./outside.js";
import { directoryMode } from "./spaces.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_30 = 30 * DAY_MS;

function emptyDays30(): number[] {
  return Array.from({ length: 30 }, () => 0);
}

/**
 * Collects a strictly metadata-only observability snapshot for Cloud Admin
 * (open-artifacts-cloud#1132).
 *
 * Privacy invariant:
 * - Returns ONLY counts, bytes, booleans, enums, versions, timestamps, and opaque IDs.
 * - NEVER returns artifact titles, bodies, comments, Memory text, emails,
 *   display names, handles, tokens, or secrets.
 */
export async function collectAdminTelemetry(
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
): Promise<AdminTelemetrySnapshot> {
  const since30d = now - DAYS_30;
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

  const supportGrants = supportEnabled
    ? ((
        await stmt(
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
      ).results ?? [])
    : [];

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
      byFormat: pageMetrics.byFormat,
      sqlitePageCount: pageCount,
      sqlitePageSize: pageSize,
      sqliteBytes,
      vectorCount: pageMetrics.vectorCount,
      vectorPendingCount: pageMetrics.vectorPendingCount,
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
    },
  };

  return AdminTelemetrySnapshotSchema.parse(snapshot);
}
