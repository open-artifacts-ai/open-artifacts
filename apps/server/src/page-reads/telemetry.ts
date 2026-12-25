import { LIMITS } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_7 = 7 * DAY_MS;
const DAYS_30 = 30 * DAY_MS;

export interface TelemetryPageMetrics {
  lastContentAt: number | null;
  creators30d: number;
  artifactsTotal: number;
  artifactsLive: number;
  artifactsInTrash: number;
  artifacts7d: number;
  artifacts30d: number;
  versionsTotal: number;
  versions7d: number;
  versions30d: number;
  commentsTotal: number;
  comments7d: number;
  comments30d: number;
  asksTotal: number;
  asksAnsweredTotal: number;
  asksAnswered7d: number;
  asksAnswered30d: number;
  spacesShared: number;
  foldersTotal: number;
  agentsActive7d: number;
  agentsActive30d: number;
  agentsActiveAllTime: number;
  storedBytesTotal: number;
  trashBytesTotal: number;
  trashItemCount: number;
  trashRetentionDays: number;
  earliestTrashDeletedAt: number | null;
  byFormat: Record<string, { count: number; bytes: number }>;
  vectorCount: number;
  vectorPendingCount: number;
  lastIndexedAt: number | null;
  publishes30d: number[];
  agentActivity30d: number[];
}

function formatBucketKey(
  format: string | null,
  doc: number,
  slides: number,
): string {
  if (doc === 1) return "doc";
  if (slides === 1) return "slides";
  switch (format) {
    case "html":
    case "markdown":
    case "code":
    case "pdf":
    case "image":
    case "design":
      return format;
    default:
      return "other";
  }
}

function emptyDays30(): number[] {
  return Array.from({ length: 30 }, () => 0);
}

/**
 * Metadata-only aggregate counts, byte totals, timestamps, and 30-day daily
 * activity sparklines over page-linked D1 tables (open-artifacts-cloud#1132).
 *
 * Privacy invariant: NEVER selects or returns artifact titles, bodies,
 * descriptions, comments, Memory text, emails, names, handles, or tokens.
 */
export async function readTelemetryPageMetrics(
  env: Env,
  now = Date.now(),
): Promise<TelemetryPageMetrics> {
  const since7d = now - DAYS_7;
  const since30d = now - DAYS_30;
  // Align 30-day buckets to UTC midnight so index 29 is today.
  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const sparkStart = todayStart - 29 * DAY_MS;

  const [
    artRow,
    verRow,
    creatorsRow,
    commentRow,
    askRow,
    spacesRow,
    folderRow,
    agentRow,
    formatRows,
    vectorRow,
    pendingRow,
    publishBuckets,
    agentBuckets,
  ] = await Promise.all([
    stmt(
      env.DB,
      `select
         count(*) as total,
         sum(case when deleted_at is null then 1 else 0 end) as live,
         sum(case when deleted_at is not null then 1 else 0 end) as trash,
         sum(case when created_at >= ?1 then 1 else 0 end) as created7d,
         sum(case when created_at >= ?2 then 1 else 0 end) as created30d,
         max(updated_at) as lastAt,
         min(case when deleted_at is not null then deleted_at end) as earliestDeletedAt
       from artifacts`,
    )
      .bind(since7d, since30d)
      .first<{
        total: number;
        live: number | null;
        trash: number | null;
        created7d: number | null;
        created30d: number | null;
        lastAt: number | null;
        earliestDeletedAt: number | null;
      }>(),
    stmt(
      env.DB,
      `select
         count(*) as total,
         sum(case when created_at >= ?1 then 1 else 0 end) as v7d,
         sum(case when created_at >= ?2 then 1 else 0 end) as v30d,
         max(created_at) as lastAt
       from versions`,
    )
      .bind(since7d, since30d)
      .first<{
        total: number;
        v7d: number | null;
        v30d: number | null;
        lastAt: number | null;
      }>(),
    stmt(
      env.DB,
      `select count(distinct created_by) as creators30d
       from versions
       where created_at >= ?1`,
    )
      .bind(since30d)
      .first<{ creators30d: number }>(),
    stmt(
      env.DB,
      `select
         count(distinct coalesce(comment_id, id)) as total,
         count(distinct case when created_at >= ?1 then coalesce(comment_id, id) end) as c7d,
         count(distinct case when created_at >= ?2 then coalesce(comment_id, id) end) as c30d
       from inbox_items
       where kind in ('comment', 'reply', 'mention')`,
    )
      .bind(since7d, since30d)
      .first<{
        total: number;
        c7d: number | null;
        c30d: number | null;
      }>(),
    stmt(
      env.DB,
      `select
         count(*) as total,
         sum(case when answered = 1 then 1 else 0 end) as answeredTotal,
         sum(case when answered = 1 and asked_at is not null and asked_at >= ?1 then 1 else 0 end) as answered7d,
         sum(case when answered = 1 and asked_at is not null and asked_at >= ?2 then 1 else 0 end) as answered30d
       from artifact_asks`,
    )
      .bind(new Date(since7d).toISOString(), new Date(since30d).toISOString())
      .first<{
        total: number;
        answeredTotal: number | null;
        answered7d: number | null;
        answered30d: number | null;
      }>(),
    stmt(
      env.DB,
      `select count(*) as total from spaces where kind = 'shared' and deleted_at is null`,
    ).first<{ total: number }>(),
    stmt(
      env.DB,
      `select count(*) as total from folders where deleted_at is null`,
    ).first<{ total: number }>(),
    stmt(
      env.DB,
      `select
         count(distinct case when agent_via is not null and created_at >= ?1 then agent_via end) as a7d,
         count(distinct case when agent_via is not null and created_at >= ?2 then agent_via end) as a30d,
         count(distinct case when agent_via is not null then agent_via end) as aAll
       from versions`,
    )
      .bind(since7d, since30d)
      .first<{
        a7d: number;
        a30d: number;
        aAll: number;
      }>(),
    stmt(
      env.DB,
      `select
         coalesce(v.format, a.format) as fmt,
         a.doc as doc,
         coalesce(v.slides, a.slides, 0) as slides,
         a.deleted_at is not null as isTrash,
         count(*) as cnt,
         coalesce(sum(
           (select coalesce(sum(cast(json_extract(j.value, '$.size') as integer)), 0)
            from json_each(v.manifest) j)
         ), 0) as bytes
       from versions v
       join artifacts a on a.id = v.artifact_id
       group by fmt, a.doc, coalesce(v.slides, a.slides, 0), isTrash`,
    ).all<{
      fmt: string | null;
      doc: number;
      slides: number;
      isTrash: number;
      cnt: number;
      bytes: number;
    }>(),
    stmt(
      env.DB,
      `select count(*) as total, max(write_at) as lastAt
       from recall_vectors
       where delete_at is null`,
    )
      .first<{ total: number; lastAt: number | null }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select
         (select count(*) from library_search_state where indexed_seq < source_seq) +
         (select count(*) from library_search_changes) as pending`,
    )
      .first<{ pending: number }>()
      .catch(() => null),
    stmt(
      env.DB,
      `select cast((created_at - ?1) / ?2 as integer) as dayIdx, count(*) as cnt
       from versions
       where created_at >= ?1
       group by dayIdx`,
    )
      .bind(sparkStart, DAY_MS)
      .all<{ dayIdx: number; cnt: number }>(),
    stmt(
      env.DB,
      `select cast((created_at - ?1) / ?2 as integer) as dayIdx, count(*) as cnt
       from versions
       where created_at >= ?1 and agent_via is not null
       group by dayIdx`,
    )
      .bind(sparkStart, DAY_MS)
      .all<{ dayIdx: number; cnt: number }>(),
  ]);

  let storedBytesTotal = 0;
  let trashBytesTotal = 0;
  const byFormat: Record<string, { count: number; bytes: number }> = {};
  for (const row of formatRows.results ?? []) {
    const bytes = Math.max(0, Number(row.bytes ?? 0));
    const cnt = Math.max(0, Number(row.cnt ?? 0));
    storedBytesTotal += bytes;
    if (row.isTrash) trashBytesTotal += bytes;
    const key = formatBucketKey(
      row.fmt,
      Number(row.doc ?? 0),
      Number(row.slides ?? 0),
    );
    const bucket = byFormat[key] ?? { count: 0, bytes: 0 };
    bucket.count += cnt;
    bucket.bytes += bytes;
    byFormat[key] = bucket;
  }

  const publishes30d = emptyDays30();
  for (const r of publishBuckets.results ?? []) {
    if (r.dayIdx >= 0 && r.dayIdx < 30) {
      publishes30d[r.dayIdx] = Number(r.cnt ?? 0);
    }
  }
  const agentActivity30d = emptyDays30();
  for (const r of agentBuckets.results ?? []) {
    if (r.dayIdx >= 0 && r.dayIdx < 30) {
      agentActivity30d[r.dayIdx] = Number(r.cnt ?? 0);
    }
  }

  const lastCandidates = [
    artRow?.lastAt ?? null,
    verRow?.lastAt ?? null,
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const lastContentAt =
    lastCandidates.length > 0 ? Math.max(...lastCandidates) : null;

  return {
    lastContentAt,
    creators30d: Number(creatorsRow?.creators30d ?? 0),
    artifactsTotal: Number(artRow?.total ?? 0),
    artifactsLive: Number(artRow?.live ?? 0),
    artifactsInTrash: Number(artRow?.trash ?? 0),
    artifacts7d: Number(artRow?.created7d ?? 0),
    artifacts30d: Number(artRow?.created30d ?? 0),
    versionsTotal: Number(verRow?.total ?? 0),
    versions7d: Number(verRow?.v7d ?? 0),
    versions30d: Number(verRow?.v30d ?? 0),
    commentsTotal: Number(commentRow?.total ?? 0),
    comments7d: Number(commentRow?.c7d ?? 0),
    comments30d: Number(commentRow?.c30d ?? 0),
    asksTotal: Number(askRow?.total ?? 0),
    asksAnsweredTotal: Number(askRow?.answeredTotal ?? 0),
    asksAnswered7d: Number(askRow?.answered7d ?? 0),
    asksAnswered30d: Number(askRow?.answered30d ?? 0),
    spacesShared: Number(spacesRow?.total ?? 0),
    foldersTotal: Number(folderRow?.total ?? 0),
    agentsActive7d: Number(agentRow?.a7d ?? 0),
    agentsActive30d: Number(agentRow?.a30d ?? 0),
    agentsActiveAllTime: Number(agentRow?.aAll ?? 0),
    storedBytesTotal,
    trashBytesTotal,
    trashItemCount: Number(artRow?.trash ?? 0),
    trashRetentionDays: LIMITS.softDeleteDays,
    earliestTrashDeletedAt:
      typeof artRow?.earliestDeletedAt === "number" &&
      Number.isFinite(artRow.earliestDeletedAt)
        ? artRow.earliestDeletedAt
        : null,
    byFormat,
    vectorCount: Number(vectorRow?.total ?? 0),
    vectorPendingCount: Number(pendingRow?.pending ?? 0),
    lastIndexedAt:
      typeof vectorRow?.lastAt === "number" && Number.isFinite(vectorRow.lastAt)
        ? vectorRow.lastAt
        : null,
    publishes30d,
    agentActivity30d,
  };
}
