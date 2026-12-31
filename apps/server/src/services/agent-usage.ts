import {
  type AgentBrowser,
  type AgentOs,
  type AgentRef,
  type ApprovedFrom,
  type RedirectKind,
  stripNameControls,
} from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { installCache } from "../install-cache.js";

// Agent identity cards: what a grant or token is, where it was approved, and
// how it is used. Approval facts live in the grant's KV metadata (written
// once by completeAuthorization); usage lives in D1 (agent_grants, tokens).

/** The grant, token, or bus machine a request authenticated with. */
export type Via = { kind: "grant" | "token" | "machine"; id: string };

/** #1822: the bus session a request's proof resolved to, in the credential owner's own hub. */
export type AgentIdentity = {
  identityId: string;
  namespace: string;
  name: string;
  kind: string;
  /** Short machine name at proof time. Never infer it from a later session. */
  machine?: string;
};

/** The short machine name: a host label loses its domain ("laptop.tail.ts.net" is "laptop"). */
export const shortMachine = (label: string): string | null =>
  label.split(".")[0]?.trim() || null;

/** #1889: most identity ids one names lookup reads on a member's hub. */
export const NAMES_OF_MAX = 100;

/** An agent ref plus the grant or token behind it, and the bus session it proved (server-internal; never serialized). */
export const lateVersion = Symbol("late version attribution");
export type LateVersion = {
  ticket: string;
  settle(target: { artifactId: string; version: number } | null): void;
};
export type AgentAttr = AgentRef & {
  [lateVersion]?: LateVersion;
  via?: Via;
  identity?: AgentIdentity;
  /** Why this call carried no link (#2688): a fixed word, never an id or a hash. Server-internal; only a tool result's note reads it. */
  unlinked?: UnlinkedWhy;
  /** #3593: this credential has linked before, so a proof-less write is refused (not_linked). Server-internal. */
  mustLink?: boolean;
  /** #3593: the hub could not say whether this credential is must-link: an unproven write is refused as retryable. */
  linkUnknown?: boolean;
  /** #5211: server-verified hosted built-in agent attribution. */
  hosted?: true;
  /** #5211: server-verified Workers AI model identifier. */
  model?: string;
};

/** Why an MCP call is unlinked: the proof lookup's miss reasons (#2810, #2826), plus no_proof (none sent). */
export type UnlinkedWhy =
  | "refused"
  | "rate_limited"
  | "no_proof"
  | "unbound"
  | "closed"
  | "unlinked"
  | "revoked"
  | "other"
  | "no_hub"
  | "malformed"
  | "timeout"
  | "no_machine"
  | "not_added"
  | "daemon_offline"
  | "error";

/** `versions.agent_via` for a publish: `g:<grantId>`, `t:<tokenId>`, or `m:<machineId>` (a scrubbed row: SCRUBBED_VIA). */
export const viaKey = (v: Via) =>
  `${v.kind === "grant" ? "g" : v.kind === "token" ? "t" : "m"}:${v.id}`;

export const USE_WRITE_MS = 60_000;

/** What the consent handler records in the grant's metadata. */
export type GrantIdentity = {
  /** Absent when the redirect URI can't be parsed. */
  redirectKind?: RedirectKind;
  redirectHost?: string;
  approvedFrom: ApprovedFrom;
};

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Where a redirect URI points, from the validated redirect_uri of this
 * authorization (never client metadata such as client_uri or logo_uri).
 * The card shows both as verified, so each needs proof:
 * - `computer` only for a loopback host (127.0.0.0/8, [::1], localhost):
 *   only loopback proves a local program;
 * - `hosted` with its host for https (or http) to any other host, except a
 *   `*.localhost` name, which is neither;
 * - neither field for a custom scheme (any app can claim one) or an
 *   unparseable URI.
 */
export function redirectInfo(
  uri: string,
): Pick<GrantIdentity, "redirectKind" | "redirectHost"> {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return {};
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return {};
  if (LOOPBACK.test(u.hostname)) return { redirectKind: "computer" };
  if (u.hostname.toLowerCase().endsWith(".localhost") || !u.hostname) return {};
  return { redirectKind: "hosted", redirectHost: u.hostname.toLowerCase() };
}

/** Longest User-Agent prefix looked at (bounds the regex work). */
const UA_MAX = 512;

/** Coarse browser and OS families from a User-Agent. Nothing else is kept. */
export function uaFamily(ua: string | null | undefined): ApprovedFrom {
  const s = (ua ?? "").slice(0, UA_MAX);
  let browser: AgentBrowser = "other";
  if (/\bEdg(e|A|iOS)?\//.test(s)) browser = "edge";
  else if (/\b(OPR|Opera|SamsungBrowser|YaBrowser|Vivaldi)\//.test(s))
    browser = "other";
  else if (/\b(Firefox|FxiOS)\//.test(s)) browser = "firefox";
  else if (/\b(Chrome|CriOS|Chromium)\//.test(s)) browser = "chrome";
  else if (/\bVersion\/[\d.]+.*\bSafari\//.test(s)) browser = "safari";
  let os: AgentOs = "other";
  if (/\b(iPhone|iPad|iPod)\b/.test(s)) os = "ios";
  else if (/\bAndroid\b/.test(s)) os = "android";
  else if (/\bCrOS\b/.test(s)) os = "chromeos";
  else if (/\b(Macintosh|Mac OS X)\b/.test(s)) os = "macos";
  else if (/\bWindows\b/.test(s)) os = "windows";
  else if (/\bLinux\b/.test(s)) os = "linux";
  return { browser, os };
}

// ------------------------------------------------------------- grant usage

/**
 * The first Artifacts handshake must get through both throttles even if a
 * probe just touched this grant. A later request (including Memory) cannot
 * undo the handshake, even when writes from different isolates race.
 * An ordinary request (?5 NULL) starts a new row at zero but leaves older
 * grants alone: clients can keep calling tools across a server upgrade.
 */
const TOUCH_GRANT = `insert into agent_grants (grant_id, user_id, last_used_at, client_version, artifacts_connected)
  values (?1, ?2, ?3, ?4, coalesce(?5, 0))
  on conflict (grant_id) do update set
    last_used_at = max(coalesce(agent_grants.last_used_at, 0), excluded.last_used_at),
    client_version = coalesce(excluded.client_version, agent_grants.client_version),
    artifacts_connected = case when ?5 is null then agent_grants.artifacts_connected
      else max(coalesce(agent_grants.artifacts_connected, 0), ?5) end
  where agent_grants.user_id = excluded.user_id
    and (agent_grants.last_used_at is null
      or ?5 > coalesce(agent_grants.artifacts_connected, -1)
      or agent_grants.last_used_at <= excluded.last_used_at - ${USE_WRITE_MS})`;

/**
 * Per isolate: when the last touch was sent per grant (so most requests skip
 * D1 entirely) and the latest version seen since, sent with the next write.
 */
const touchedFor = installCache(
  () =>
    new Map<
      string,
      { at: number; version: string | null; evidence: number | null }
    >(),
);
const TOUCHED_MAX = 1000;

/** Forget the per-isolate memo (tests). */
export const resetTouchMemo = () => touchedFor().clear();

/**
 * Record use in waitUntil, at most once per minute plus a connection change.
 * True for an Artifacts handshake, false for Memory or a probe, null when the
 * request alone can't tell. Returns D1 rows written (0 when skipped).
 */
export async function touchGrant(
  env: Env,
  grantId: string,
  userId: string,
  clientVersion: string | null,
  now = Date.now(),
  connected: boolean | null = null,
): Promise<number> {
  const touched = touchedFor(env);
  const seen = touched.get(grantId);
  const version = clientVersion ?? seen?.version ?? null;
  // Same order as the SQL guard: unclassified < Memory/probe < Artifacts.
  const evidence = connected === null ? null : Number(connected);
  const previous = seen?.evidence ?? null;
  const changed = evidence !== null && evidence > (previous ?? -1);
  if (seen && seen.at > now - USE_WRITE_MS && !changed) {
    seen.version = version;
    return 0;
  }
  if (touched.size >= TOUCHED_MAX) touched.clear();
  touched.set(grantId, {
    at: now,
    version,
    evidence: changed ? evidence : previous,
  });
  const res = await stmt(env.DB, TOUCH_GRANT)
    .bind(grantId, userId, now, version, evidence)
    .run();
  return res.meta.rows_written;
}

/**
 * The client version as stored and shown: control, bidi and zero-width
 * characters stripped (a U+202E can't fake text on the card), trimmed,
 * bounded like AgentRef.version.
 */
export const clientVersionOf = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  return stripNameControls(v).trim().slice(0, 100) || null;
};

// ---------------------------------------------------------- publish count

/**
 * +1 published version for the grant or token, in the publish batch, only if
 * the version row it follows was written (this batch's current_version carries
 * this agent_via and timestamp: a PK lookup). A lost race writes nothing.
 */
export function countVersionStmt(
  db: D1Database,
  via: Via | undefined,
  userId: string,
  artifactId: string,
  now: number,
  nativeAllocation = false,
): D1PreparedStatement[] {
  if (!via || via.kind === "machine") return [];
  const wrote = `${nativeAllocation ? "changes() > 0 and " : ""}exists (select 1 from versions v join artifacts a
      on v.artifact_id = a.id and v.version = a.current_version
    where a.id = ? and v.agent_via = ? and v.created_at = ?)`;
  if (via.kind === "token")
    return [
      db
        .prepare(
          `update tokens set versions_published = versions_published + 1
         where id = ? and user_id = ? and ${wrote}`,
        )
        .bind(via.id, userId, artifactId, viaKey(via), now),
    ];
  return [
    db
      .prepare(
        `insert into agent_grants (grant_id, user_id, versions_published, artifacts_connected)
       select ?, ?, 1, 0 where ${wrote}
       on conflict (grant_id) do update set
         versions_published = agent_grants.versions_published + 1
       where agent_grants.user_id = excluded.user_id`,
      )
      .bind(via.id, userId, artifactId, viaKey(via), now),
  ];
}

// -------------------------------------------------------------- list reads

export type GrantUsage = {
  grantId: string;
  label: string | null;
  lastUsedAt: number | null;
  clientVersion: string | null;
  versionsPublished: number;
  githubReads: number;
  disabledAt: number | null;
};

/** The usage rows of these grants of `userId` (one PK-driven read). */
export async function grantUsage(
  env: Env,
  userId: string,
  grantIds: string[],
): Promise<Map<string, GrantUsage>> {
  const out = new Map<string, GrantUsage>();
  if (grantIds.length === 0) return out;
  const { results } = await stmt(
    env.DB,
    `select grant_id as grantId, label, last_used_at as lastUsedAt,
       client_version as clientVersion, versions_published as versionsPublished,
       github_reads as githubReads, disabled_at as disabledAt
     from agent_grants
     where grant_id in (select value from json_each(?)) and user_id = ?`,
  )
    .bind(JSON.stringify(grantIds), userId)
    .all<GrantUsage>();
  for (const r of results) out.set(r.grantId, r);
  return out;
}

/** True when the owner paused this OAuth grant via the Settings ON/OFF switch (#6135). */
export async function isGrantDisabled(
  env: Env,
  grantId: string,
  userId: string,
): Promise<boolean> {
  const row = await stmt(
    env.DB,
    "select disabled_at as disabledAt from agent_grants where grant_id = ? and user_id = ?",
  )
    .bind(grantId, userId)
    .first<{ disabledAt: number | null }>();
  return row?.disabledAt != null;
}

/** Statement to pause (`disabledAt !== null`) or re-enable (`null`) an OAuth grant (#6135). */
export function grantDisabledStmt(
  env: Env,
  grantId: string,
  userId: string,
  disabledAt: number | null,
): D1PreparedStatement {
  return stmt(
    env.DB,
    `insert into agent_grants (grant_id, user_id, disabled_at, artifacts_connected) values (?1, ?2, ?3, 0)
     on conflict (grant_id) do update set disabled_at = excluded.disabled_at
     where agent_grants.user_id = excluded.user_id`,
  ).bind(grantId, userId, disabledAt);
}

/**
 * Bulk statement to pause (`disabledAt !== null`) or re-enable (`null`) any
 * number of owned OAuth grants in one SQL statement (3 bound params via
 * `json_each`, safe for 1,001+ grants under D1's 100-parameter limit, #6135).
 */
export function grantsDisabledBulkStmt(
  env: Env,
  userId: string,
  grantIds: readonly string[],
  disabledAt: number | null,
): D1PreparedStatement {
  // SQLite requires `where true` between `from json_each(...)` and
  // `on conflict (...)` so `on` is parsed as UPSERT rather than a JOIN clause.
  return stmt(
    env.DB,
    `insert into agent_grants (grant_id, user_id, disabled_at, artifacts_connected)
     select value, ?1, ?2, 0 from json_each(?3)
     where true
     on conflict (grant_id) do update set disabled_at = excluded.disabled_at
     where agent_grants.user_id = excluded.user_id`,
  ).bind(userId, disabledAt, JSON.stringify(grantIds));
}

/** Pauses (`disabledAt !== null`) or re-enables (`null`) an OAuth grant (#6135). */
export async function setGrantDisabled(
  env: Env,
  grantId: string,
  userId: string,
  disabledAt: number | null,
  extra: D1PreparedStatement[] = [],
): Promise<void> {
  const write = grantDisabledStmt(env, grantId, userId, disabledAt);
  if (extra.length > 0) {
    await env.DB.batch([write, ...extra]);
  } else {
    await write.run();
  }
}

/** Sets (or, with null, clears) a grant's label. The caller checked ownership. */
export async function setGrantLabel(
  env: Env,
  grantId: string,
  userId: string,
  label: string | null,
): Promise<void> {
  await stmt(
    env.DB,
    `insert into agent_grants (grant_id, user_id, label, artifacts_connected) values (?1, ?2, ?3, 0)
     on conflict (grant_id) do update set label = excluded.label
     where agent_grants.user_id = excluded.user_id`,
  )
    .bind(grantId, userId, label)
    .run();
}

/** Enables or disables shared GitHub repo reads for an OAuth grant. The caller checked ownership + session. */
export async function setGrantGithubReads(
  env: Env,
  grantId: string,
  userId: string,
  enabled: boolean,
): Promise<void> {
  await stmt(
    env.DB,
    `insert into agent_grants (grant_id, user_id, github_reads, artifacts_connected) values (?1, ?2, ?3, 0)
     on conflict (grant_id) do update set github_reads = excluded.github_reads
     where agent_grants.user_id = excluded.user_id`,
  )
    .bind(grantId, userId, enabled ? 1 : 0)
    .run();
}

/**
 * How long a usage row outlives its grant's absence from the KV listing:
 * a grant used within it may just be missing from a lagging list (review
 * item 40). Rows with no recorded use (labels, counts) carry no time and go.
 */
export const PRUNE_GRACE_MS = 3600_000;

/**
 * Deletes the user's usage rows whose grant is no longer in KV (revoked by
 * revokeAllGrants, expired, or removed elsewhere), except rows used within
 * PRUNE_GRACE_MS and paused rows (`disabled_at is not null`, #6135: a delayed
 * GET cleanup must never erase an active pause). Only call it with the user's
 * complete grant list.
 */
export async function pruneGrantUsage(
  env: Env,
  userId: string,
  liveGrantIds: string[],
  now = Date.now(),
): Promise<void> {
  await stmt(
    env.DB,
    `delete from agent_grants where user_id = ?
       and grant_id not in (select value from json_each(?))
       and disabled_at is null
       and (last_used_at is null or last_used_at < ?)`,
  )
    .bind(userId, JSON.stringify(liveGrantIds), now - PRUNE_GRACE_MS)
    .run();
}

/** Drops a revoked grant's usage row. */
export async function dropGrantUsage(
  env: Env,
  grantId: string,
  userId: string,
  /** Statements to commit in the same batch (an audit row). */
  extra: D1PreparedStatement[] = [],
): Promise<void> {
  await env.DB.batch([
    stmt(
      env.DB,
      "delete from agent_grants where grant_id = ? and user_id = ?",
    ).bind(grantId, userId),
    ...extra,
  ]);
}
