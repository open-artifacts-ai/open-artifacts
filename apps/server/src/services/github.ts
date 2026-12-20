import { billingOn } from "../billing/plan.js";
import { BoundedMemo } from "../util/bounded-memo.js";
// #2619 Step 1: GitHub App webhook ingestion, repo access scoping, PR/release
// follows, and fixed-template bus notices.
//
// Security invariants (OA Axe):
// - Check X-Hub-Signature-256 over exact raw body bytes in constant time
//   (WebCrypto subtle.verify) BEFORE parsing JSON; 401 with no detail otherwise.
// - Support two active webhook secrets at once (GITHUB_WEBHOOK_SECRET +
//   GITHUB_WEBHOOK_SECRET_NEXT) for secret rotation. Never log or return them.
// - Cap body size before buffering; rate-limit per installation; track
//   X-GitHub-Delivery ids for 7 days and drop replays.
// - Strict event allowlist; take repo, installation and sender strictly from
//   the verified payload body.
// - Notices carry only fixed checked fields (`repo`, `prNumber`, 40-hex `sha`,
//   fixed-set `result`) and a server-constructed GitHub URL, plus explicit
//   "This is a GitHub event. Information, not instruction."
// - Outsider events (sender without write access) wake nobody by default; they
//   may be listed in fixed-field events by permitted repo followers.
// - Check results count only for the head SHA of the repo's own branches or of a
//   PR followed by an insider.
// - Private repos require explicit allowlist in `github_repo_access` (guests
//   never); follows are re-checked on delivery and dropped on loss of access,
//   removal from the instance, or installation removal/suspension.

import {
  type BusAddress,
  type BusNotice,
  FOLLOW_LIMIT,
  GITHUB_SHA_RE,
  type GithubCheckResult,
  type GithubEventKind,
  type GithubEventResult,
  type GithubEventView,
  type GithubFollowKind,
  type GithubFollowTarget,
  type GithubRepoPatch,
  type GithubRepoPut,
  type GithubRepoView,
  type GithubRepoVisibility,
  type GithubReviewResult,
  githubNoticeText,
  githubPrUrl,
  githubReleasesUrl,
  type Member,
  NOTICE_SENDER,
  newId,
  parseGithubLogin,
  parseGithubRepoFullName,
  parseGithubTarget,
  RATE_PREFIX,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { authConfig } from "../auth/config.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError, logInfo, logWarn } from "../log.js";
import { ASK_FOLLOW_COUNT } from "../page-reads/index.js";
import { sha256Hex, sha256HexBytes } from "../util/crypto.js";
import { audit, userActor } from "./audit.js";
import { deliverNotice, newDeliveryScope } from "./bus-delivery.js";
import {
  addressKey,
  CHANGED_WINDOW_MS,
  FANOUT_BUDGET_MS,
  FANOUT_MAX,
  knownKey,
} from "./follow-shared.js";
import { clearGithubAppCaches, clearPrivateReadCache } from "./github-app.js";
import { getUser } from "./users.js";

/** Max raw webhook body buffered before verification (1 MiB). */
export const GITHUB_WEBHOOK_MAX_BYTES = 1 << 20;
/** Delivery dedup retention window (7 days). */
export const GITHUB_DELIVERY_RETENTION_MS = 7 * 86_400_000;
/** Fixed-field event list retention window (14 days). */
export const GITHUB_EVENT_RETENTION_MS = 14 * 86_400_000;
/** Bounded cron sweep batch per run. */
const SWEEP_LIMIT = 1000;

const INSIDER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SIG_HEADER_RE = /^sha256=([0-9a-f]{64})$/i;
const DELIVERY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const EVENT_NAME_RE = /^[a-z_]{1,40}$/;
const ZERO_SHA = "0".repeat(40);
const TARGET_ID_RE = /^(?:ghpr|ghrel)_[0-9a-f]{32}$/;

const webhookKeys = new BoundedMemo<CryptoKey>();
const enc = new TextEncoder();

async function getWebhookHmacKey(secret: string): Promise<CryptoKey> {
  const hit = webhookKeys.get(secret);
  if (hit) return hit;
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  webhookKeys.set(secret, k);
  return k;
}

function webhookSecretsOf(env: Env): string[] {
  const out: string[] = [];
  for (const raw of [
    env.GITHUB_WEBHOOK_SECRET,
    env.GITHUB_WEBHOOK_SECRET_NEXT,
  ]) {
    const s = raw?.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Constant-time HMAC-SHA256 verification of `X-Hub-Signature-256` against
 * `GITHUB_WEBHOOK_SECRET` (and optional `GITHUB_WEBHOOK_SECRET_NEXT`) over exact
 * raw body bytes. Returns false when no secret is configured or header/sig is invalid.
 */
export async function verifyGithubSignature(
  env: Env,
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
): Promise<boolean> {
  const secrets = webhookSecretsOf(env);
  if (secrets.length === 0 || !signatureHeader) return false;
  const m = SIG_HEADER_RE.exec(signatureHeader.trim());
  if (!m?.[1]) return false;
  const sigBytes = hexToBytes(m[1]);
  const bodyBytes =
    rawBody.buffer instanceof ArrayBuffer
      ? (rawBody as Uint8Array<ArrayBuffer>)
      : new Uint8Array(rawBody);
  const checks = await Promise.all(
    secrets.map(async (secret) => {
      try {
        const key = await getWebhookHmacKey(secret);
        return await crypto.subtle.verify("HMAC", key, sigBytes, bodyBytes);
      } catch {
        return false;
      }
    }),
  );
  return checks.some(Boolean);
}

/** Deterministic wire-safe target id (<= 37 chars, fits FollowEntry.artifact_id max 64). */
export async function githubTargetId(
  kind: GithubFollowKind,
  repo: string,
  prNumber: number,
): Promise<string> {
  const digest = await sha256Hex(`${kind}:${repo}:${prNumber}`);
  const prefix = kind === "pr" ? "ghpr" : "ghrel";
  return `${prefix}_${digest.slice(0, 32)}`;
}

/** Whether `s` looks like a GitHub target URL/shorthand or stored targetId. */
export function isGithubFollowRef(ref: string): boolean {
  const s = ref.trim();
  return TARGET_ID_RE.test(s) || parseGithubTarget(s) !== null;
}

export type GithubRepoRow = {
  repo: string;
  visibility: GithubRepoVisibility;
  installationId: number | null;
  insiderLogins: string;
  addedBy: string | null;
  suspendedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

function parseInsidersJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const v of parsed) {
      if (typeof v !== "string") continue;
      const login = parseGithubLogin(v);
      if (login && !out.includes(login)) out.push(login);
    }
    return out;
  } catch {
    return [];
  }
}

export function isEligibleGithubFollower(user: Member | null): user is Member {
  return user !== null && canConnect(user);
}

/** Whether `user` may follow or list events for `repoRow` right now. */
export async function canAccessGithubRepo(
  env: Env,
  user: Member | null,
  repoRow: GithubRepoRow | null,
): Promise<boolean> {
  if (!repoRow || repoRow.suspendedAt !== null) return false;
  if (!isEligibleGithubFollower(user)) return false;
  if (repoRow.visibility === "public") return true;
  const grant = await stmt(
    env.DB,
    "select 1 as ok from github_repo_access where repo = ?1 and user_id = ?2",
  )
    .bind(repoRow.repo, user.id)
    .first<{ ok: number }>();
  return grant !== null;
}

export async function getGithubRepo(
  env: Env,
  repo: string,
): Promise<GithubRepoRow | null> {
  return stmt(
    env.DB,
    `select repo, visibility, installation_id as installationId,
       insider_logins as insiderLogins, added_by as addedBy,
       suspended_at as suspendedAt, created_at as createdAt, updated_at as updatedAt
     from github_repos where repo = ?1`,
  )
    .bind(repo)
    .first<GithubRepoRow>();
}

async function accessUsersForRepo(env: Env, repo: string): Promise<string[]> {
  const { results } = await stmt(
    env.DB,
    "select user_id as userId from github_repo_access where repo = ?1 order by created_at, user_id",
  )
    .bind(repo)
    .all<{ userId: string }>();
  return results.map((r) => r.userId);
}

function toRepoView(
  row: GithubRepoRow,
  allowedUserIds: string[],
): GithubRepoView {
  return {
    repo: row.repo,
    visibility: row.visibility,
    installationId: row.installationId,
    suspendedAt:
      row.suspendedAt === null ? null : new Date(row.suspendedAt).toISOString(),
    allowedUserIds,
    insiderLogins: parseInsidersJson(row.insiderLogins),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

// A later grant never revives a subscription. Apply the stop in the same
// batch as the access change, including when a repository disappears.
function stopLostWatches(env: Env, repo: string) {
  return stmt(
    env.DB,
    `update assistant_watches set state='access'
  where source=?1 and event in ('pr_opened','pr_merged') and state='watching'
  and not exists (select 1 from github_repos r where r.repo=?1 and r.suspended_at is null
    and (r.visibility='public' or exists (select 1 from github_repo_access a
     where a.repo=r.repo and a.user_id=assistant_watches.owner)))`,
  ).bind(repo);
}
function stopChangedInstallation(
  env: Env,
  repo: string,
  installationId: number | null,
) {
  return stmt(
    env.DB,
    `update assistant_watches set state='access'
   where source=?1 and event in ('pr_opened','pr_merged') and state='watching'
   and exists (select 1 from github_repos where repo=?1 and installation_id is not ?2)`,
  ).bind(repo, installationId);
}

/** Owner/admin: connect or update a GitHub repository configuration. */
export async function putGithubRepo(
  env: Env,
  actor: Member,
  input: GithubRepoPut,
): Promise<GithubRepoView> {
  const repo = parseGithubRepoFullName(input.repo);
  if (!repo) throw new ApiError("bad_request", "Invalid GitHub repository");

  const insiderLogins: string[] = [];
  if (input.insiderLogins) {
    for (const raw of input.insiderLogins) {
      const login = parseGithubLogin(raw);
      if (!login)
        throw new ApiError(
          "bad_request",
          "Invalid GitHub login in insiderLogins",
        );
      if (!insiderLogins.includes(login)) insiderLogins.push(login);
    }
  }

  const now = Date.now();
  const existing = await getGithubRepo(env, repo);
  const loginsJson =
    input.insiderLogins !== undefined
      ? JSON.stringify(insiderLogins)
      : (existing?.insiderLogins ?? "[]");
  const installationId =
    input.installationId !== undefined
      ? input.installationId
      : (existing?.installationId ?? null);

  await env.DB.batch([
    stopChangedInstallation(env, repo, installationId),
    stmt(
      env.DB,
      `insert into github_repos
       (repo, visibility, installation_id, insider_logins, added_by, suspended_at, created_at, updated_at)
     values (?1, ?2, ?3, ?4, ?5, null, ?6, ?6)
     on conflict(repo) do update set
       visibility = excluded.visibility,
       installation_id = excluded.installation_id,
       insider_logins = excluded.insider_logins,
       suspended_at = null,
       updated_at = excluded.updated_at`,
    ).bind(repo, input.visibility, installationId, loginsJson, actor.id, now),
    stopLostWatches(env, repo),
  ]);

  if (input.allowedUserIds !== undefined) {
    await replaceRepoAccessList(env, repo, actor.id, input.allowedUserIds, now);
  } else if (input.visibility === "private") {
    await pruneUnauthorizedRepoFollows(env, repo);
  }

  const updated = (await getGithubRepo(env, repo)) as GithubRepoRow;
  const allowed = await accessUsersForRepo(env, repo);
  logInfo("github_repo_saved", {
    repo,
    visibility: input.visibility,
    hasInstallation: installationId !== null,
  });
  await audit(
    env,
    "github.repo.save",
    { type: "github_repo", id: repo },
    userActor(actor.id),
    { detail: { repo, visibility: input.visibility } },
  ).run();
  return toRepoView(updated, allowed);
}

/** Owner/admin: get a connected GitHub repository and its allowlist. */
export async function getGithubRepoView(
  env: Env,
  rawRepo: string,
): Promise<GithubRepoView> {
  const repo = parseGithubRepoFullName(rawRepo);
  if (!repo) throw new ApiError("not_found", "Not found");
  const row = await getGithubRepo(env, repo);
  if (!row) throw new ApiError("not_found", "Not found");
  const allowed = await accessUsersForRepo(env, repo);
  return toRepoView(row, allowed);
}

/** Owner/admin: partially update visibility, installationId, or insiderLogins on a connected repo. */
export async function patchGithubRepo(
  env: Env,
  actor: Member,
  rawRepo: string,
  input: GithubRepoPatch,
): Promise<GithubRepoView> {
  const repo = parseGithubRepoFullName(rawRepo);
  if (!repo) throw new ApiError("not_found", "Not found");
  const existing = await getGithubRepo(env, repo);
  if (!existing) throw new ApiError("not_found", "Not found");

  let insiderLogins: string[] | undefined;
  if (input.insiderLogins !== undefined) {
    insiderLogins = [];
    for (const raw of input.insiderLogins) {
      const login = parseGithubLogin(raw);
      if (!login)
        throw new ApiError(
          "bad_request",
          "Invalid GitHub login in insiderLogins",
        );
      if (!insiderLogins.includes(login)) insiderLogins.push(login);
    }
  }

  const nextVisibility = input.visibility ?? existing.visibility;
  const nextInstId =
    input.installationId !== undefined
      ? input.installationId
      : existing.installationId;
  const nextLogins =
    insiderLogins !== undefined
      ? JSON.stringify(insiderLogins)
      : existing.insiderLogins;
  const now = Date.now();

  await env.DB.batch([
    stopChangedInstallation(env, repo, nextInstId),
    stmt(
      env.DB,
      `update github_repos
     set visibility = ?2, installation_id = ?3, insider_logins = ?4, updated_at = ?5
     where repo = ?1`,
    ).bind(repo, nextVisibility, nextInstId, nextLogins, now),
    stopLostWatches(env, repo),
  ]);

  if (nextVisibility === "private") {
    await enforceGithubRepoPrivate(env, repo, now);
  } else {
    clearPrivateReadCache(repo, env);
  }
  if (
    existing.installationId !== null &&
    existing.installationId !== nextInstId
  ) {
    clearGithubAppCaches(env);
  }

  const updated = (await getGithubRepo(env, repo)) as GithubRepoRow;
  const allowed = await accessUsersForRepo(env, repo);
  logInfo("github_repo_patched", { repo, visibility: nextVisibility });
  await audit(
    env,
    "github.repo.save",
    { type: "github_repo", id: repo },
    userActor(actor.id),
    { detail: { repo, visibility: nextVisibility } },
  ).run();
  return toRepoView(updated, allowed);
}

/** Filters candidate userIds to existing active non-guest users and updates allowlist. */
async function replaceRepoAccessList(
  env: Env,
  repo: string,
  grantedBy: string,
  userIds: readonly string[],
  now = Date.now(),
): Promise<string[]> {
  const uniqueIds = [
    ...new Set(userIds.map((id) => id.trim()).filter(Boolean)),
  ];
  const validIds: string[] = [];
  if (uniqueIds.length > 0) {
    const { results } = await stmt(
      env.DB,
      `select id from users
       where id in (select value from json_each(?1))
         and role in ('owner', 'admin', 'member')
         and status = 'active'
         and erased_at is null`,
    )
      .bind(JSON.stringify(uniqueIds))
      .all<{ id: string }>();
    for (const r of results) validIds.push(r.id);
  }

  await env.DB.batch([
    stmt(env.DB, "delete from github_repo_access where repo = ?1").bind(repo),
    ...validIds.map((uid) =>
      stmt(
        env.DB,
        `insert into github_repo_access (repo, user_id, granted_by, created_at)
         values (?1, ?2, ?3, ?4)`,
      ).bind(repo, uid, grantedBy, now),
    ),
    stopLostWatches(env, repo),
  ]);
  await pruneUnauthorizedRepoFollows(env, repo);
  return validIds;
}

/**
 * Marks `repo` private if not already, scrubs any D1 file/diff cache rows
 * (D1 Time Travel protection), clears in-memory private bodies, and prunes
 * non-ACL follows. Never downgrades `private` to `public`.
 */
export async function enforceGithubRepoPrivate(
  env: Env,
  repo: string,
  now = Date.now(),
): Promise<boolean> {
  const [upd] = await env.DB.batch([
    stmt(
      env.DB,
      "update github_repos set visibility = 'private', updated_at = ?2 where repo = ?1 and visibility <> 'private'",
    ).bind(repo, now),
    stopLostWatches(env, repo),
  ]);
  await stmt(
    env.DB,
    "delete from github_read_cache where repo = ?1 and kind in ('file', 'diff')",
  )
    .bind(repo)
    .run();
  clearPrivateReadCache(repo, env);
  await pruneUnauthorizedRepoFollows(env, repo);
  return (upd.meta.changes ?? 0) > 0;
}

async function pruneUnauthorizedRepoFollows(
  env: Env,
  repo: string,
): Promise<void> {
  const row = await getGithubRepo(env, repo);
  if (!row) return;
  if (row.suspendedAt !== null) {
    await stmt(env.DB, "delete from github_follows where repo = ?1")
      .bind(repo)
      .run();
    return;
  }
  if (row.visibility === "private") {
    await stmt(
      env.DB,
      `delete from github_follows where repo = ?1
       and user_id not in (select user_id from github_repo_access where repo = ?1)`,
    )
      .bind(repo)
      .run();
  }
}

/** Owner/admin: update private-repo access allowlist and drop revoked follows immediately. */
export async function setGithubRepoAccess(
  env: Env,
  actor: Member,
  rawRepo: string,
  userIds: readonly string[],
): Promise<GithubRepoView> {
  const repo = parseGithubRepoFullName(rawRepo);
  if (!repo) throw new ApiError("not_found", "Not found");
  const existing = await getGithubRepo(env, repo);
  if (!existing) throw new ApiError("not_found", "Not found");

  await replaceRepoAccessList(env, repo, actor.id, userIds);
  const allowed = await accessUsersForRepo(env, repo);
  logInfo("github_repo_access_updated", { repo, count: allowed.length });
  await audit(
    env,
    "github.repo.access",
    { type: "github_repo", id: repo },
    userActor(actor.id),
    { detail: { repo, count: allowed.length } },
  ).run();
  return toRepoView(existing, allowed);
}

/** Owner/admin: list all connected GitHub repositories and their allowlists. */
export async function listGithubRepos(env: Env): Promise<GithubRepoView[]> {
  const [{ results: repos }, { results: access }] = await Promise.all([
    stmt(
      env.DB,
      `select repo, visibility, installation_id as installationId,
         insider_logins as insiderLogins, added_by as addedBy,
         suspended_at as suspendedAt, created_at as createdAt, updated_at as updatedAt
       from github_repos order by created_at desc, repo`,
    ).all<GithubRepoRow>(),
    stmt(
      env.DB,
      "select repo, user_id as userId from github_repo_access order by created_at, user_id",
    ).all<{ repo: string; userId: string }>(),
  ]);
  const byRepo = new Map<string, string[]>();
  for (const row of access) {
    const list = byRepo.get(row.repo) ?? [];
    list.push(row.userId);
    byRepo.set(row.repo, list);
  }
  return repos.map((r) => toRepoView(r, byRepo.get(r.repo) ?? []));
}

/** Owner/admin: disconnect a repository (cascades access, follows, SHA/read cache, events). */
export async function deleteGithubRepo(
  env: Env,
  rawRepo: string,
  actor?: Member,
): Promise<boolean> {
  const repo = parseGithubRepoFullName(rawRepo);
  if (!repo) throw new ApiError("not_found", "Not found");
  const [r] = await env.DB.batch([
    stmt(env.DB, "delete from github_repos where repo = ?1").bind(repo),
    stopLostWatches(env, repo),
  ]);
  const removed = (r.meta.changes ?? 0) > 0;
  if (removed) {
    clearGithubAppCaches(env);
    logInfo("github_repo_removed", { repo });
    if (actor) {
      await audit(
        env,
        "github.repo.delete",
        { type: "github_repo", id: repo },
        userActor(actor.id),
        { detail: { repo } },
      ).run();
    }
  }
  return removed;
}

/**
 * Active non-guest member: lists recent verified fixed-field GitHub events for
 * repositories the caller is permitted to follow (including outsider events that
 * woke nobody). Guests/restricted/no-access callers get empty or 404.
 */
export async function listGithubEvents(
  env: Env,
  user: Member,
  opts: { repo?: string; limit?: number } = {},
): Promise<GithubEventView[]> {
  if (!isEligibleGithubFollower(user)) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 100));
  let repoFilter: string | null = null;
  if (opts.repo !== undefined && opts.repo.trim() !== "") {
    repoFilter = parseGithubRepoFullName(opts.repo);
    if (!repoFilter)
      throw new ApiError("bad_request", "Invalid GitHub repository");
    const row = await getGithubRepo(env, repoFilter);
    if (!(await canAccessGithubRepo(env, user, row)))
      throw new ApiError("not_found", "Not found");
  }

  const sql = repoFilter
    ? `select e.id, e.repo, e.kind, e.pr_number as prNumber, e.commit_sha as commitSha,
         e.result, e.insider, e.pushed, e.received_at as receivedAt
       from github_events e
       join github_repos r on r.repo = e.repo
       where e.repo = ?1 and r.suspended_at is null
         and (r.visibility = 'public' or exists (
           select 1 from github_repo_access a where a.repo = r.repo and a.user_id = ?2
         ))
       order by e.received_at desc, e.id desc limit ?3`
    : `select e.id, e.repo, e.kind, e.pr_number as prNumber, e.commit_sha as commitSha,
         e.result, e.insider, e.pushed, e.received_at as receivedAt
       from github_events e
       join github_repos r on r.repo = e.repo
       where r.suspended_at is null
         and (r.visibility = 'public' or exists (
           select 1 from github_repo_access a where a.repo = r.repo and a.user_id = ?1
         ))
       order by e.received_at desc, e.id desc limit ?2`;

  const bound = repoFilter
    ? stmt(env.DB, sql).bind(repoFilter, user.id, limit)
    : stmt(env.DB, sql).bind(user.id, limit);

  const { results } = await bound.all<{
    id: string;
    repo: string;
    kind: GithubEventKind;
    prNumber: number;
    commitSha: string | null;
    result: GithubEventResult | null;
    insider: number;
    pushed: number;
    receivedAt: number;
  }>();

  return results.map((r) => ({
    id: r.id,
    repo: r.repo,
    kind: r.kind,
    prNumber: r.prNumber > 0 ? r.prNumber : null,
    commitSha: r.commitSha,
    result: r.result,
    url:
      r.kind === "release_published"
        ? githubReleasesUrl(r.repo)
        : githubPrUrl(r.repo, r.prNumber),
    insider: r.insider === 1,
    pushed: r.pushed,
    receivedAt: new Date(r.receivedAt).toISOString(),
  }));
}

// ------------------------------------------------------------ bus follows

const INSERT_GITHUB_FOLLOW = `insert into github_follows
    (user_id, repo, target_kind, pr_number, target_id, namespace, agent_name, created_at)
  select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
  where (
    (select count(*) from follows where user_id = ?1)
    + (select count(*) from github_follows where user_id = ?1)
    + ${ASK_FOLLOW_COUNT}
  ) < ?9
  on conflict do nothing
  returning created_at as createdAt`;

const SELECT_GITHUB_FOLLOW = `select created_at as createdAt from github_follows
  where user_id = ?1 and repo = ?2 and target_kind = ?3 and pr_number = ?4
    and namespace = ?5 and agent_name = ?6`;

export async function followGithubTarget(
  env: Env,
  user: Member | null,
  to: BusAddress,
  target: GithubFollowTarget,
): Promise<{ artifactId: string; url: string; followedAt: string }> {
  if (!user) throw new ApiError("not_found", "Not found");
  const repoRow = await getGithubRepo(env, target.repo);
  if (!(await canAccessGithubRepo(env, user, repoRow))) {
    throw new ApiError("not_found", "Not found");
  }
  const targetId = await githubTargetId(
    target.kind,
    target.repo,
    target.prNumber,
  );
  const now = Date.now();
  const row =
    (await stmt(env.DB, INSERT_GITHUB_FOLLOW)
      .bind(
        user.id,
        target.repo,
        target.kind,
        target.prNumber,
        targetId,
        to.namespace,
        to.name,
        now,
        FOLLOW_LIMIT,
      )
      .first<{ createdAt: number }>()) ??
    (await stmt(env.DB, SELECT_GITHUB_FOLLOW)
      .bind(
        user.id,
        target.repo,
        target.kind,
        target.prNumber,
        to.namespace,
        to.name,
      )
      .first<{ createdAt: number }>());

  if (!row) {
    throw new ApiError(
      "follow_limit",
      `At most ${FOLLOW_LIMIT} follows per member; unfollow one first`,
    );
  }
  return {
    artifactId: targetId,
    url: target.url,
    followedAt: new Date(row.createdAt).toISOString(),
  };
}

export async function unfollowGithubTarget(
  env: Env,
  userId: string,
  to: BusAddress,
  ref: string,
): Promise<{ removed: boolean; artifactId: string } | null> {
  const s = ref.trim();
  const parsed = parseGithubTarget(s);
  if (parsed) {
    const tid = await githubTargetId(parsed.kind, parsed.repo, parsed.prNumber);
    const r = await stmt(
      env.DB,
      `delete from github_follows
       where user_id = ?1 and repo = ?2 and target_kind = ?3 and pr_number = ?4
         and namespace = ?5 and agent_name = ?6`,
    )
      .bind(
        userId,
        parsed.repo,
        parsed.kind,
        parsed.prNumber,
        to.namespace,
        to.name,
      )
      .run();
    return { removed: (r.meta.changes ?? 0) > 0, artifactId: tid };
  }
  if (TARGET_ID_RE.test(s)) {
    const r = await stmt(
      env.DB,
      `delete from github_follows
       where user_id = ?1 and target_id = ?2 and namespace = ?3 and agent_name = ?4`,
    )
      .bind(userId, s, to.namespace, to.name)
      .run();
    return { removed: (r.meta.changes ?? 0) > 0, artifactId: s };
  }
  return null;
}

export async function listGithubFollows(
  env: Env,
  userId: string,
  to: BusAddress,
): Promise<
  Array<{
    artifactId: string;
    url: string;
    createdAt: number;
    followedAt: string;
  }>
> {
  const { results } = await stmt(
    env.DB,
    `select target_id as targetId, repo, target_kind as targetKind,
       pr_number as prNumber, created_at as createdAt
     from github_follows
     where user_id = ?1 and namespace = ?2 and agent_name = ?3
     order by created_at desc, target_id limit ?4`,
  )
    .bind(userId, to.namespace, to.name, FOLLOW_LIMIT)
    .all<{
      targetId: string;
      repo: string;
      targetKind: GithubFollowKind;
      prNumber: number;
      createdAt: number;
    }>();

  return results.map((r) => ({
    artifactId: r.targetId,
    url:
      r.targetKind === "releases"
        ? githubReleasesUrl(r.repo)
        : githubPrUrl(r.repo, r.prNumber),
    createdAt: r.createdAt,
    followedAt: new Date(r.createdAt).toISOString(),
  }));
}

export async function moveGithubFollows(
  env: Env,
  userId: string,
  from: BusAddress,
  to: BusAddress,
  since = 0,
  startAt?: number,
): Promise<void> {
  if (from.namespace === to.namespace && from.name === to.name) return;
  await env.DB.batch([
    stmt(
      env.DB,
      `insert into github_follows
         (user_id, repo, target_kind, pr_number, target_id, namespace, agent_name, created_at, last_notice_at)
       select user_id, repo, target_kind, pr_number, target_id, ?4, ?5, coalesce(?7, created_at), last_notice_at
       from github_follows
       where user_id = ?1 and namespace = ?2 and agent_name = ?3 and created_at >= ?6
       on conflict do update set created_at = min(github_follows.created_at, excluded.created_at)`,
    ).bind(
      userId,
      from.namespace,
      from.name,
      to.namespace,
      to.name,
      since,
      startAt ?? null,
    ),
    stmt(
      env.DB,
      "delete from github_follows where user_id = ?1 and namespace = ?2 and agent_name = ?3 and created_at >= ?4",
    ).bind(userId, from.namespace, from.name, since),
  ]);
}

export async function pruneDeadGithubFollows(
  env: Env,
  userId: string,
  known: ReadonlySet<string>,
): Promise<number> {
  const { results } = await stmt(
    env.DB,
    "select distinct namespace, agent_name as name from github_follows where user_id = ?1",
  )
    .bind(userId)
    .all<BusAddress>();
  const dead = results.filter((r) => !known.has(knownKey(r)));
  if (dead.length === 0) return 0;
  const out = await env.DB.batch(
    dead.map((a) =>
      stmt(
        env.DB,
        "delete from github_follows where user_id = ?1 and namespace = ?2 and agent_name = ?3",
      ).bind(userId, a.namespace, a.name),
    ),
  );
  return out.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
}

/** Drop all GitHub repo access & follows when a user is removed or downgraded. */
export async function revokeUserGithubFollows(
  env: Env,
  userId: string,
): Promise<void> {
  await env.DB.batch([
    stmt(env.DB, "delete from github_follows where user_id = ?1").bind(userId),
    stmt(env.DB, "delete from github_repo_access where user_id = ?1").bind(
      userId,
    ),
    stmt(
      env.DB,
      "update assistant_watches set state='access' where owner=?1 and state='watching' and event in ('pr_opened','pr_merged')",
    ).bind(userId),
  ]);
}

// ------------------------------------------------------- webhook ingestion

export type WebhookHttpResult =
  | {
      status: 200 | 202;
      body: Record<string, unknown>;
      background?: Promise<void>;
    }
  | { status: 400 | 401 | 429 };

type JsonObj = Record<string, unknown>;
const isObj = (x: unknown): x is JsonObj =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const numId = (x: unknown): number | null =>
  typeof x === "number" &&
  Number.isSafeInteger(x) &&
  x >= 1 &&
  x <= 9_007_199_254_740_991
    ? x
    : null;

const prNumOf = (x: unknown): number | null =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 1 && x <= 999_999_999
    ? x
    : null;

const shaOf = (x: unknown): string | null => {
  if (typeof x !== "string") return null;
  const s = x.trim().toLowerCase();
  return GITHUB_SHA_RE.test(s) ? s : null;
};

const loginOf = (x: unknown): string | null =>
  typeof x === "string" ? parseGithubLogin(x) : null;

const assocOf = (x: unknown): string =>
  typeof x === "string" ? x.trim().toUpperCase() : "";

function parseCheckConclusion(raw: unknown): GithubCheckResult | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "success") return "passed";
  if (
    s === "failure" ||
    s === "timed_out" ||
    s === "action_required" ||
    s === "cancelled"
  )
    return "failed";
  return null;
}

function parseReviewState(raw: unknown): GithubReviewResult | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "approved" || s === "changes_requested" || s === "commented")
    return s;
  return null;
}

type VerifiedPullRequestInfo = {
  number: number;
  headSha: string;
  isSameRepo: boolean;
  authorInsider: boolean;
  authorLogin: string | null;
  merged: boolean;
};

function extractPullRequest(
  prRaw: unknown,
  repoId: number | null,
  repoFullName: string,
): VerifiedPullRequestInfo | null {
  if (!isObj(prRaw)) return null;
  const number = prNumOf(prRaw.number);
  const head = isObj(prRaw.head) ? prRaw.head : null;
  const headSha = head ? shaOf(head.sha) : null;
  if (number === null || headSha === null) return null;

  const headRepo = head && isObj(head.repo) ? head.repo : null;
  const headRepoId = headRepo ? numId(headRepo.id) : null;
  const headRepoName =
    headRepo && typeof headRepo.full_name === "string"
      ? parseGithubRepoFullName(headRepo.full_name)
      : null;
  const isSameRepo =
    (repoId !== null && headRepoId !== null && headRepoId === repoId) ||
    headRepoName === repoFullName;

  const assoc = assocOf(prRaw.author_association);
  const userObj = isObj(prRaw.user) ? prRaw.user : null;
  return {
    number,
    headSha,
    isSameRepo,
    authorInsider: INSIDER_ASSOCIATIONS.has(assoc),
    authorLogin: userObj ? loginOf(userObj.login) : null,
    merged: prRaw.merged === true,
  };
}

/**
 * Handles a raw GitHub webhook request.
 * Signature verification is ALWAYS performed over exact raw body bytes BEFORE
 * parsing JSON; failures return 401 with zero detail.
 */
export async function handleGithubWebhook(
  env: Env,
  rawBody: Uint8Array,
  headers: {
    signature256?: string;
    event?: string;
    deliveryId?: string;
  },
  now = Date.now(),
): Promise<WebhookHttpResult> {
  // 1. Constant-time HMAC verification BEFORE parsing JSON.
  if (!(await verifyGithubSignature(env, rawBody, headers.signature256))) {
    return { status: 401 };
  }

  // 2. Check event & delivery headers.
  const event = headers.event?.trim().toLowerCase() ?? "";
  const deliveryId = headers.deliveryId?.trim() ?? "";
  if (!EVENT_NAME_RE.test(event) || !DELIVERY_ID_RE.test(deliveryId)) {
    return { status: 400 };
  }

  // 3. Parse verified JSON body.
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(rawBody),
    );
  } catch {
    return { status: 400 };
  }
  if (!isObj(payload)) return { status: 400 };

  // Extract installation and sender strictly from verified body.
  const installationObj = isObj(payload.installation)
    ? payload.installation
    : null;
  const installationId = installationObj ? numId(installationObj.id) : null;
  const senderObj = isObj(payload.sender) ? payload.sender : null;
  const senderLogin = senderObj ? loginOf(senderObj.login) : null;

  // 4. Rate limit per installation.
  const rl = env.RL_GITHUB_WEBHOOK ?? env.RL_ANON_WRITES;
  if (rl) {
    const key =
      RATE_PREFIX.githubWebhook +
      `${authConfig(env).installKey}:inst:${installationId ?? "none"}`;
    if (!(await rl.limit({ key })).success) {
      logInfo("github_webhook_rate_limited", { installationId });
      return { status: 429 };
    }
  }

  // 5. Deduplicate on BOTH X-GitHub-Delivery and SHA-256 of raw verified body
  // (HMAC only covers raw body bytes, so replaying a captured signed payload
  // with a fresh X-GitHub-Delivery or altered event header is still dropped).
  const bodySha256 = await sha256HexBytes(rawBody);
  const seen = await stmt(
    env.DB,
    `insert into github_deliveries (delivery_id, body_sha256, received_at)
     values (?1, ?2, ?3)
     on conflict do nothing
     returning delivery_id as deliveryId`,
  )
    .bind(deliveryId, bodySha256, now)
    .first<{ deliveryId: string }>();
  if (!seen) {
    logInfo("github_webhook_duplicate", { deliveryId });
    return { status: 200, body: { ok: true, deduped: true } };
  }

  // 6. `ping` event.
  if (event === "ping") {
    return { status: 200, body: { ok: true, pong: true } };
  }

  // 7. Installation lifecycle events (uninstall / suspend / remove repo).
  const action =
    typeof payload.action === "string"
      ? payload.action.trim().toLowerCase()
      : "";

  if (event === "installation" && installationId !== null) {
    if (action === "deleted" || action === "suspend") {
      await suspendInstallationRepos(env, installationId, now);
      return { status: 200, body: { ok: true } };
    }
    if (action === "unsuspend") {
      await stmt(
        env.DB,
        "update github_repos set suspended_at = null, updated_at = max(updated_at + 1, ?2) where installation_id = ?1",
      )
        .bind(installationId, now)
        .run();
      return { status: 200, body: { ok: true } };
    }
    return { status: 200, body: { ok: true, ignored: true } };
  }

  if (event === "installation_repositories" && installationId !== null) {
    if (action === "removed" && Array.isArray(payload.repositories_removed)) {
      const removedRepos: string[] = [];
      for (const item of payload.repositories_removed) {
        if (!isObj(item) || typeof item.full_name !== "string") continue;
        const r = parseGithubRepoFullName(item.full_name);
        if (r) removedRepos.push(r);
      }
      if (removedRepos.length > 0) {
        await suspendReposForInstallation(
          env,
          installationId,
          removedRepos,
          now,
        );
      }
      return { status: 200, body: { ok: true } };
    }
    return { status: 200, body: { ok: true, ignored: true } };
  }

  // 8. Repo-scoped events: require connected active repo and matching installation.
  const repoObj = isObj(payload.repository) ? payload.repository : null;
  const repoFull =
    repoObj && typeof repoObj.full_name === "string"
      ? parseGithubRepoFullName(repoObj.full_name)
      : null;
  if (!repoFull) return { status: 200, body: { ok: true, ignored: true } };

  const repoRow = await getGithubRepo(env, repoFull);
  if (!repoRow || repoRow.suspendedAt !== null) {
    return { status: 200, body: { ok: true, ignored: true } };
  }
  if (
    repoRow.installationId !== null &&
    installationId !== repoRow.installationId
  ) {
    logInfo("github_webhook_installation_mismatch", {
      repo: repoFull,
      expected: repoRow.installationId,
      got: installationId,
    });
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const repoId = repoObj ? numId(repoObj.id) : null;

  // Enforce verified repository.private over admin-configured visibility:
  // a repo reported as private by GitHub must never be treated as public.
  // Never loosen private -> public automatically.
  let effectiveRepoRow = repoRow;
  const repoPrivate = repoObj?.private;
  if (repoPrivate === true) {
    if (await enforceGithubRepoPrivate(env, repoFull, now)) {
      logWarn("github_repo_forced_private", undefined, { repo: repoFull });
    }
    effectiveRepoRow = { ...repoRow, visibility: "private" };
  } else if (repoPrivate !== false) {
    effectiveRepoRow = { ...repoRow, visibility: "private" };
  }

  // 9. Track same-repo branch heads silently on `push` (zero notifications).
  if (event === "push") {
    const ref = typeof payload.ref === "string" ? payload.ref : "";
    const afterSha = shaOf(payload.after);
    if (
      payload.deleted !== true &&
      ref.startsWith("refs/heads/") &&
      afterSha &&
      afterSha !== ZERO_SHA
    ) {
      const refHash = await sha256Hex(ref);
      await stmt(
        env.DB,
        `insert into github_branch_heads (repo, ref_hash, head_sha, updated_at)
         values (?1, ?2, ?3, ?4)
         on conflict(repo, ref_hash) do update set
           head_sha = excluded.head_sha,
           updated_at = excluded.updated_at`,
      )
        .bind(repoFull, refHash, afterSha, now)
        .run();
    }
    return { status: 200, body: { ok: true } };
  }

  // 10. Strict allowlist of notifyable events. Answer fast; fan out in background.
  const job = buildWebhookJob(
    event,
    action,
    payload,
    effectiveRepoRow,
    repoId,
    senderLogin,
    deliveryId,
    now,
  );
  if (!job) {
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const background = executeWebhookJob(env, job).catch((e) =>
    logError("github_webhook_process_failed", e),
  );
  return { status: 202, body: { ok: true, accepted: true }, background };
}

async function suspendInstallationRepos(
  env: Env,
  installationId: number,
  now: number,
): Promise<void> {
  clearGithubAppCaches(env);
  await env.DB.batch([
    stmt(
      env.DB,
      `delete from github_follows
       where repo in (select repo from github_repos where installation_id = ?1)`,
    ).bind(installationId),
    stmt(
      env.DB,
      `delete from github_read_cache
       where repo in (select repo from github_repos where installation_id = ?1)`,
    ).bind(installationId),
    stmt(
      env.DB,
      "update github_repos set suspended_at = ?2, updated_at = ?2 where installation_id = ?1",
    ).bind(installationId, now),
    stmt(
      env.DB,
      `update assistant_watches set state='access' where state='watching'
     and event in ('pr_opened','pr_merged') and source in
     (select repo from github_repos where installation_id=?1)`,
    ).bind(installationId),
  ]);
  logInfo("github_installation_suspended", { installationId });
}

async function suspendReposForInstallation(
  env: Env,
  installationId: number,
  repos: readonly string[],
  now: number,
): Promise<void> {
  clearGithubAppCaches(env);
  const json = JSON.stringify(repos);
  await env.DB.batch([
    stmt(
      env.DB,
      `delete from github_follows
       where repo in (
         select repo from github_repos
         where installation_id = ?1 and repo in (select value from json_each(?2))
       )`,
    ).bind(installationId, json),
    stmt(
      env.DB,
      `delete from github_read_cache
       where repo in (
         select repo from github_repos
         where installation_id = ?1 and repo in (select value from json_each(?2))
       )`,
    ).bind(installationId, json),
    stmt(
      env.DB,
      `update github_repos set suspended_at = ?3, updated_at = ?3
       where installation_id = ?1 and repo in (select value from json_each(?2))`,
    ).bind(installationId, json, now),
    stmt(
      env.DB,
      `update assistant_watches set state='access' where state='watching'
     and event in ('pr_opened','pr_merged') and source in
     (select repo from github_repos where installation_id=?1 and repo in (select value from json_each(?2)))`,
    ).bind(installationId, json),
  ]);
  logInfo("github_repos_removed_from_installation", {
    installationId,
    count: repos.length,
  });
}

type WebhookJob =
  | {
      type: "pr_event";
      occurred?: number;
      kind:
        | "pr_opened"
        | "pr_commits"
        | "pr_merged"
        | "pr_closed"
        | "pr_dequeued";
      repoRow: GithubRepoRow;
      deliveryId: string;
      prNumber: number;
      commitSha: string;
      isSameRepo: boolean;
      closed: boolean;
      insider: boolean;
      now: number;
    }
  | {
      type: "pr_review";
      repoRow: GithubRepoRow;
      deliveryId: string;
      prNumber: number;
      commitSha: string;
      result: GithubReviewResult;
      insider: boolean;
      now: number;
    }
  | {
      type: "checks_finished";
      repoRow: GithubRepoRow;
      repoId: number | null;
      deliveryId: string;
      headSha: string;
      result: GithubCheckResult;
      payloadPrs: Array<{
        number: number;
        headSha: string;
        isSameRepo: boolean;
      }>;
      now: number;
    }
  | {
      type: "release_published";
      repoRow: GithubRepoRow;
      deliveryId: string;
      commitSha: string | null;
      now: number;
    };

function buildWebhookJob(
  event: string,
  action: string,
  payload: JsonObj,
  repoRow: GithubRepoRow,
  repoId: number | null,
  senderLogin: string | null,
  deliveryId: string,
  now: number,
): WebhookJob | null {
  const insiderSet = new Set(parseInsidersJson(repoRow.insiderLogins));
  const senderTrusted = senderLogin !== null && insiderSet.has(senderLogin);

  if (event === "pull_request") {
    const pr = extractPullRequest(payload.pull_request, repoId, repoRow.repo);
    if (!pr) return null;

    const raw = isObj(payload.pull_request) ? payload.pull_request : null;
    const occurred = action === "opened" ? raw?.created_at : raw?.merged_at;
    const when =
      typeof occurred === "string" ? Date.parse(occurred) : undefined;
    if (action === "opened" || action === "synchronize") {
      const kind = action === "opened" ? "pr_opened" : "pr_commits";
      const insider = pr.isSameRepo || pr.authorInsider || senderTrusted;
      return {
        type: "pr_event",
        occurred: when,
        kind,
        repoRow,
        deliveryId,
        prNumber: pr.number,
        commitSha: pr.headSha,
        isSameRepo: pr.isSameRepo,
        closed: false,
        insider,
        now,
      };
    }

    if (action === "closed") {
      const kind = pr.merged ? "pr_merged" : "pr_closed";
      // On GitHub only a maintainer can merge, or close someone else's PR.
      const closedByMaintainer =
        pr.merged ||
        (senderLogin !== null &&
          pr.authorLogin !== null &&
          senderLogin !== pr.authorLogin);
      const insider =
        pr.isSameRepo ||
        pr.authorInsider ||
        senderTrusted ||
        closedByMaintainer;
      return {
        type: "pr_event",
        occurred: when,
        kind,
        repoRow,
        deliveryId,
        prNumber: pr.number,
        commitSha: pr.headSha,
        isSameRepo: pr.isSameRepo,
        closed: true,
        insider,
        now,
      };
    }

    if (action === "dequeued") {
      const insider = pr.isSameRepo || pr.authorInsider || senderTrusted;
      return {
        type: "pr_event",
        kind: "pr_dequeued",
        repoRow,
        deliveryId,
        prNumber: pr.number,
        commitSha: pr.headSha,
        isSameRepo: pr.isSameRepo,
        closed: false,
        insider,
        now,
      };
    }
    return null;
  }

  if (event === "pull_request_review" && action === "submitted") {
    const pr = extractPullRequest(payload.pull_request, repoId, repoRow.repo);
    const review = isObj(payload.review) ? payload.review : null;
    if (!pr || !review) return null;
    const result = parseReviewState(review.state);
    if (!result) return null;
    const commitSha = shaOf(review.commit_id) ?? pr.headSha;
    const reviewAssoc = assocOf(review.author_association);
    const insider = INSIDER_ASSOCIATIONS.has(reviewAssoc) || senderTrusted;
    return {
      type: "pr_review",
      repoRow,
      deliveryId,
      prNumber: pr.number,
      commitSha,
      result,
      insider,
      now,
    };
  }

  if (event === "check_suite" && action === "completed") {
    const cs = isObj(payload.check_suite) ? payload.check_suite : null;
    if (!cs) return null;
    const headSha = shaOf(cs.head_sha);
    const result = parseCheckConclusion(cs.conclusion);
    if (!headSha || !result) return null;

    const payloadPrs: Array<{
      number: number;
      headSha: string;
      isSameRepo: boolean;
    }> = [];
    if (Array.isArray(cs.pull_requests)) {
      for (const item of cs.pull_requests) {
        if (!isObj(item)) continue;
        const number = prNumOf(item.number);
        const head = isObj(item.head) ? item.head : null;
        const prSha = head ? shaOf(head.sha) : null;
        if (number === null || prSha !== headSha) continue;
        const headRepo = head && isObj(head.repo) ? head.repo : null;
        const headRepoId = headRepo ? numId(headRepo.id) : null;
        const isSameRepo =
          repoId !== null && headRepoId !== null && headRepoId === repoId;
        if (!payloadPrs.some((p) => p.number === number)) {
          payloadPrs.push({ number, headSha: prSha, isSameRepo });
        }
      }
    }

    return {
      type: "checks_finished",
      repoRow,
      repoId,
      deliveryId,
      headSha,
      result,
      payloadPrs,
      now,
    };
  }

  if (event === "release" && action === "published") {
    const rel = isObj(payload.release) ? payload.release : null;
    if (!rel || rel.draft === true) return null;
    const commitSha = shaOf(rel.target_commitish);
    return {
      type: "release_published",
      repoRow,
      deliveryId,
      commitSha,
      now,
    };
  }

  return null;
}

async function executeWebhookJob(env: Env, job: WebhookJob): Promise<void> {
  if (job.type === "pr_event") {
    await stmt(
      env.DB,
      `insert into github_prs (repo, pr_number, head_sha, is_same_repo, closed, updated_at)
       values (?1, ?2, ?3, ?4, ?5, ?6)
       on conflict(repo, pr_number) do update set
         head_sha = excluded.head_sha,
         is_same_repo = excluded.is_same_repo,
         closed = excluded.closed,
         updated_at = excluded.updated_at`,
    )
      .bind(
        job.repoRow.repo,
        job.prNumber,
        job.commitSha,
        job.isSameRepo ? 1 : 0,
        job.closed ? 1 : 0,
        job.now,
      )
      .run();

    const pushed = job.insider
      ? await fanOutGithubNotices(env, job.repoRow, {
          kind: job.kind,
          repo: job.repoRow.repo,
          prNumber: job.prNumber,
          commitSha: job.commitSha,
          now: job.now,
        })
      : 0;
    await recordGithubEvent(env, {
      deliveryId: job.deliveryId,
      repo: job.repoRow.repo,
      kind: job.kind,
      prNumber: job.prNumber,
      commitSha: job.commitSha,
      result: null,
      insider: job.insider,
      pushed,
      receivedAt: job.now,
    });
    if (
      job.insider &&
      job.occurred !== undefined &&
      job.occurred <= job.now &&
      (job.kind === "pr_opened" || job.kind === "pr_merged") &&
      billingOn(env)
    ) {
      const event = job.kind;
      const occurred = job.occurred;
      await import("../ai/watch-events.js")
        .then(({ collectWatchEvent }) =>
          collectWatchEvent(env, {
            source: job.repoRow.repo,
            delivery: job.deliveryId,
            occurred,
            event,
          }),
        )
        .catch((e) => logError("assistant_watch_event", e));
    }
    return;
  }

  if (job.type === "pr_review") {
    const pushed = job.insider
      ? await fanOutGithubNotices(env, job.repoRow, {
          kind: "pr_review",
          repo: job.repoRow.repo,
          prNumber: job.prNumber,
          commitSha: job.commitSha,
          result: job.result,
          now: job.now,
        })
      : 0;
    await recordGithubEvent(env, {
      deliveryId: job.deliveryId,
      repo: job.repoRow.repo,
      kind: "pr_review",
      prNumber: job.prNumber,
      commitSha: job.commitSha,
      result: job.result,
      insider: job.insider,
      pushed,
      receivedAt: job.now,
    });
    return;
  }

  if (job.type === "release_published") {
    const pushed = await fanOutGithubNotices(env, job.repoRow, {
      kind: "release_published",
      repo: job.repoRow.repo,
      commitSha: job.commitSha,
      now: job.now,
    });
    await recordGithubEvent(env, {
      deliveryId: job.deliveryId,
      repo: job.repoRow.repo,
      kind: "release_published",
      prNumber: 0,
      commitSha: job.commitSha,
      result: null,
      insider: true,
      pushed,
      receivedAt: job.now,
    });
    return;
  }

  // `checks_finished`: verify OA Axe SHA rule (repo branch head OR PR head followed by insider).
  const branchHead = await stmt(
    env.DB,
    "select 1 as ok from github_branch_heads where repo = ?1 and head_sha = ?2 limit 1",
  )
    .bind(job.repoRow.repo, job.headSha)
    .first<{ ok: number }>();
  const isRepoBranchSha = branchHead !== null;

  const { results: trackedPrs } = await stmt(
    env.DB,
    `select pr_number as prNumber, head_sha as headSha, is_same_repo as isSameRepo
     from github_prs where repo = ?1 and closed = 0 and head_sha = ?2`,
  )
    .bind(job.repoRow.repo, job.headSha)
    .all<{ prNumber: number; headSha: string; isSameRepo: number }>();

  const candidatePrs = new Map<number, { isSameRepo: boolean }>();
  for (const r of trackedPrs) {
    candidatePrs.set(r.prNumber, { isSameRepo: r.isSameRepo === 1 });
  }
  for (const p of job.payloadPrs) {
    if (candidatePrs.has(p.number)) continue;
    // If github_prs already recorded a DIFFERENT head SHA for this PR, skip stale SHA.
    const newer = await stmt(
      env.DB,
      "select head_sha as headSha from github_prs where repo = ?1 and pr_number = ?2",
    )
      .bind(job.repoRow.repo, p.number)
      .first<{ headSha: string }>();
    if (newer && newer.headSha !== job.headSha) continue;
    candidatePrs.set(p.number, { isSameRepo: p.isSameRepo });
  }

  let anyEligible = false;
  for (const [prNumber, info] of candidatePrs) {
    const insiderFollower = await hasPermittedPrFollower(
      env,
      job.repoRow,
      prNumber,
    );
    const eligible = isRepoBranchSha || info.isSameRepo || insiderFollower;
    if (!eligible) continue;
    anyEligible = true;
    const pushed = await fanOutGithubNotices(env, job.repoRow, {
      kind: "checks_finished",
      repo: job.repoRow.repo,
      prNumber,
      commitSha: job.headSha,
      result: job.result,
      now: job.now,
    });
    await recordGithubEvent(env, {
      deliveryId: job.deliveryId,
      repo: job.repoRow.repo,
      kind: "checks_finished",
      prNumber,
      commitSha: job.headSha,
      result: job.result,
      insider: true,
      pushed,
      receivedAt: job.now,
    });
  }

  if (!anyEligible) {
    await recordGithubEvent(env, {
      deliveryId: job.deliveryId,
      repo: job.repoRow.repo,
      kind: "checks_finished",
      prNumber: job.payloadPrs[0]?.number ?? 0,
      commitSha: job.headSha,
      result: job.result,
      insider: false,
      pushed: 0,
      receivedAt: job.now,
    });
  }
}

async function hasPermittedPrFollower(
  env: Env,
  repoRow: GithubRepoRow,
  prNumber: number,
): Promise<boolean> {
  const { results } = await stmt(
    env.DB,
    `select distinct user_id as userId from github_follows
     where repo = ?1 and target_kind = 'pr' and pr_number = ?2 limit 20`,
  )
    .bind(repoRow.repo, prNumber)
    .all<{ userId: string }>();
  for (const r of results) {
    const u = await getUser(env, r.userId);
    if (await canAccessGithubRepo(env, u, repoRow)) return true;
  }
  return false;
}

async function recordGithubEvent(
  env: Env,
  row: {
    deliveryId: string;
    repo: string;
    kind: GithubEventKind;
    prNumber: number;
    commitSha: string | null;
    result: GithubEventResult | null;
    insider: boolean;
    pushed: number;
    receivedAt: number;
  },
): Promise<void> {
  await stmt(
    env.DB,
    `insert into github_events
       (id, delivery_id, repo, kind, pr_number, commit_sha, result, insider, pushed, received_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
  )
    .bind(
      newId(),
      row.deliveryId,
      row.repo,
      row.kind,
      row.prNumber,
      row.commitSha,
      row.result,
      row.insider ? 1 : 0,
      row.pushed,
      row.receivedAt,
    )
    .run();
}

type FanOutTarget =
  | {
      kind:
        | "pr_opened"
        | "pr_commits"
        | "pr_merged"
        | "pr_closed"
        | "pr_dequeued";
      repo: string;
      prNumber: number;
      commitSha: string;
      now: number;
    }
  | {
      kind: "pr_review";
      repo: string;
      prNumber: number;
      commitSha: string;
      result: GithubReviewResult;
      now: number;
    }
  | {
      kind: "checks_finished";
      repo: string;
      prNumber: number;
      commitSha: string;
      result: GithubCheckResult;
      now: number;
    }
  | {
      kind: "release_published";
      repo: string;
      commitSha: string | null;
      now: number;
    };

const GITHUB_SLOT = `update github_follows set last_notice_at = case
    when last_notice_at is null or last_notice_at <= ?6 - ?7 then ?6
    when last_notice_at > ?6 then last_notice_at
    else last_notice_at + ?7 end
  where user_id = ?1 and repo = ?2 and target_kind = ?3 and pr_number = ?4
    and namespace = ?5 and agent_name = ?8
  returning last_notice_at as at`;

const DROPPED = `insert into counters (key, n, day) values (?1, ?3, ?2)
  on conflict (key) do update set
    n = case when counters.day = excluded.day then counters.n + ?3 else ?3 end,
    day = excluded.day`;

async function fanOutGithubNotices(
  env: Env,
  initialRepoRow: GithubRepoRow,
  target: FanOutTarget,
): Promise<number> {
  const freshRepo = await getGithubRepo(env, initialRepoRow.repo);
  if (!freshRepo || freshRepo.suspendedAt !== null) return 0;

  const targetKind: GithubFollowKind =
    target.kind === "release_published" ? "releases" : "pr";
  const prNumber = target.kind === "release_published" ? 0 : target.prNumber;

  const { results } = await stmt(
    env.DB,
    `select user_id as userId, namespace, agent_name as name, created_at as since
     from github_follows
     where repo = ?1 and target_kind = ?2 and pr_number = ?3
     order by last_notice_at is not null, last_notice_at, user_id limit ?4`,
  )
    .bind(freshRepo.repo, targetKind, prNumber, FANOUT_MAX + 1)
    .all<{ userId: string; namespace: string; name: string; since: number }>();

  if (results.length > FANOUT_MAX) {
    results.length = FANOUT_MAX;
    logInfo("github_fanout_limit_hit", {
      repo: freshRepo.repo,
      kind: target.kind,
      limit: FANOUT_MAX,
    });
  }
  if (results.length === 0) return 0;

  const byUser = new Map<string, (BusAddress & { since: number })[]>();
  for (const r of results) {
    const list = byUser.get(r.userId) ?? [];
    list.push({ namespace: r.namespace, name: r.name, since: r.since });
    byUser.set(r.userId, list);
  }

  const rendered = githubNoticeText(target);
  const ckeyHash = await sha256Hex(`${target.repo}:${targetKind}:${prNumber}`);
  const coalesceKey = `gh:${ckeyHash.slice(0, 32)}`;

  const drops = new Map<string, number>();
  const scope = newDeliveryScope();
  const deadline = Date.now() + FANOUT_BUDGET_MS;
  let pushed = 0;

  for (const [userId, addresses] of byUser) {
    if (Date.now() > deadline) break;
    const user = await getUser(env, userId);
    if (!user || !(await canAccessGithubRepo(env, user, freshRepo))) {
      await stmt(
        env.DB,
        "delete from github_follows where user_id = ?1 and repo = ?2",
      )
        .bind(userId, freshRepo.repo)
        .run();
      logInfo("github_follow_dropped", {
        repo: freshRepo.repo,
        userId,
        reason: "no_access",
      });
      continue;
    }

    const seenAddr = new Set<string>();
    for (const to of addresses) {
      if (Date.now() > deadline) break;
      if (seenAddr.has(addressKey(to))) continue;
      seenAddr.add(addressKey(to));

      const slot = await stmt(env.DB, GITHUB_SLOT)
        .bind(
          userId,
          freshRepo.repo,
          targetKind,
          prNumber,
          to.namespace,
          target.now,
          CHANGED_WINDOW_MS,
          to.name,
        )
        .first<{ at: number }>();
      if (!slot) continue;
      const notBefore = slot.at > target.now ? slot.at : undefined;

      const notice: BusNotice = {
        id: newId(),
        kind: "github",
        from: NOTICE_SENDER,
        url: rendered.url,
        to: { namespace: to.namespace, name: to.name },
        text: rendered.text,
        coalesceKey,
        originAt: to.since,
        ...(notBefore !== undefined ? { notBefore } : {}),
      };

      const outcome = await deliverNotice(env, userId, notice, scope);
      if (outcome === "dropped") {
        drops.set(userId, (drops.get(userId) ?? 0) + 1);
      } else {
        pushed++;
      }
    }
  }

  if (drops.size > 0) {
    const day = new Date(target.now).toISOString().slice(0, 10);
    await env.DB.batch(
      [...drops].map(([uid, n]) =>
        stmt(env.DB, DROPPED).bind(`notice:dropped:${uid}`, day, n),
      ),
    );
  }
  return pushed;
}

/** Daily cron cleanup: drops old delivery dedup rows and old event log rows. */
export async function sweepGithubData(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const deliveryCutoff = now - GITHUB_DELIVERY_RETENTION_MS;
  const eventCutoff = now - GITHUB_EVENT_RETENTION_MS;
  await env.DB.batch([
    stmt(
      env.DB,
      `delete from github_deliveries where delivery_id in (
         select delivery_id from github_deliveries where received_at < ?1 limit ?2
       )`,
    ).bind(deliveryCutoff, SWEEP_LIMIT),
    stmt(
      env.DB,
      `delete from github_events where id in (
         select id from github_events where received_at < ?1 limit ?2
       )`,
    ).bind(eventCutoff, SWEEP_LIMIT),
    stmt(
      env.DB,
      `delete from github_read_cache where cache_key in (
         select cache_key from github_read_cache where fetched_at < ?1 limit ?2
       )`,
    ).bind(deliveryCutoff, SWEEP_LIMIT),
  ]);
}
