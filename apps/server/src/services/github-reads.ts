import {
  GITHUB_READ_MAX_BYTES,
  GITHUB_SHA_RE,
  GITHUB_UNTRUSTED_CONTENT_NOTICE,
  type GithubCheckRunSummary,
  type GithubChecksView,
  type GithubDiffView,
  type GithubFileView,
  type GithubGetChecksInput,
  type GithubGetDiffInput,
  type GithubGetFileInput,
  type GithubGetPrInput,
  type GithubListReleasesInput,
  type GithubPrStatusView,
  type GithubReleasesView,
  githubPrUrl,
  parseGithubFilePath,
  parseGithubRef,
  parseGithubRepoFullName,
  RATE_PREFIX,
} from "@oa/shared";
import { assistantGithubRevision } from "../ai/github-grant.js";
import { canConnect } from "../auth/agents.js";
import { type Caller, capOfCaller } from "../auth/authz.js";
import { type Cred, currentCred } from "../auth/cred.js";
import { orgCan } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import { type Cap, refundAll, takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import type { MemoryCredential } from "../mcp/memory-auth.js";
import { sha256Hex } from "../util/crypto.js";
import { audit, credOf, userActor, withRequestCred } from "./audit.js";
import {
  canAccessGithubRepo,
  enforceGithubRepoPrivate,
  type GithubRepoRow,
  getGithubRepo,
} from "./github.js";
import {
  assertGithubReadsEnabled,
  getPrivateReadMemory,
  getRepoInstallationToken,
  githubApiFetch,
  setPrivateReadMemory,
} from "./github-app.js";
import { getUserWithEpoch } from "./users.js";

export const GITHUB_READ_USER_HOURLY_LIMIT = 300;
export const GITHUB_READ_AGENT_HOURLY_LIMIT = 150;
/** Hard instance ceiling below GitHub's 5,000 req/hr installation allowance. */
export const GITHUB_READ_INSTANCE_HOURLY_LIMIT = 4_000;

const MUTABLE_CACHE_TTL_MS = 30_000;
const IMMUTABLE_CACHE_TTL_MS = 3_600_000;
const JSON_MAX_BYTES = 1_048_576; // 1 MiB ceiling on upstream JSON metadata responses
const TITLE_MAX_CHARS = 300;
const BODY_EXCERPT_MAX_CHARS = 1500;
const textDec = new TextDecoder("utf-8", { fatal: true });

export type GithubReadContext = {
  assistant?: {
    revision?: string;
    credential: Extract<MemoryCredential, { kind: "assistant_read" }>;
  };
  now?: number;
  exec?: Pick<ExecutionContext, "waitUntil">;
  limits?: {
    userHourly?: number;
    agentHourly?: number;
    instanceHourly?: number;
  };
};

type AuthorizedReadCtx = {
  repoRow: GithubRepoRow;
  installationId: number;
  actorUserId: string;
  now: number;
  instanceLimit: number;
  hourBucket: string;
};

const clipText = (raw: unknown, max: number): string => {
  if (typeof raw !== "string") return "";
  return raw.length > max ? `${raw.slice(0, max)}...` : raw;
};

const strOrNull = (v: unknown, max = 300): string | null =>
  typeof v === "string" && v.length > 0 ? clipText(v, max) : null;

async function readCappedBytes(
  res: Response,
  maxBytes: number,
  truncateInsteadOfError: boolean,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!truncateInsteadOfError && total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ApiError(
          "github_unavailable",
          "GitHub response exceeded size limit",
        );
      }
      if (total + value.byteLength > maxBytes) {
        const keep = maxBytes - total;
        if (keep > 0) chunks.push(value.subarray(0, keep));
        total = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { bytes: out, truncated };
}

/** Per-connection grant opt-in (#2619 Step 2): default OFF for PATs & OAuth grants. */
async function grantAllowsGithubReads(
  env: Env,
  userId: string,
  cred: Cred | null,
): Promise<boolean> {
  if (!cred) return false;
  if (cred.kind === "session") return true;
  if (cred.kind === "pat") {
    if (!cred.id) return false;
    const row = await stmt(
      env.DB,
      `select github_reads as githubReads from tokens
       where id = ?1 and user_id = ?2 and revoked_at is null`,
    )
      .bind(cred.id, userId)
      .first<{ githubReads: number }>();
    return row?.githubReads === 1;
  }
  if (cred.kind === "oauth_grant") {
    if (!cred.id) return false;
    const row = await stmt(
      env.DB,
      `select github_reads as githubReads from agent_grants
       where grant_id = ?1 and user_id = ?2`,
    )
      .bind(cred.id, userId)
      .first<{ githubReads: number }>();
    return row?.githubReads === 1;
  }
  return false;
}

/**
 * Verifies GitHub's own `repository.private` metadata (cached briefly in D1
 * as a boolean — zero source content) BEFORE serving any read. If GitHub
 * reports `private: true` on a repo configured as `public`, flips D1 to
 * `private` and re-checks membership ACLs immediately.
 */
async function verifyUpstreamRepoPrivacy(
  env: Env,
  repoRow: GithubRepoRow,
  now: number,
  instanceLimit: number,
  hourBucket: string,
): Promise<GithubRepoRow> {
  if (repoRow.installationId === null) return repoRow;
  const ctx: AuthorizedReadCtx = {
    repoRow,
    installationId: repoRow.installationId,
    actorUserId: "",
    now,
    instanceLimit,
    hourBucket,
  };
  const [owner = "", name = ""] = repoRow.repo.split("/");
  const { data } = await cachedGithubGet<{ private: boolean }>(
    env,
    ctx,
    "repo_meta",
    "meta",
    MUTABLE_CACHE_TTL_MS,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    "application/vnd.github+json",
    async (res) => {
      const raw = await parseJsonCapped<Record<string, unknown>>(res);
      if (typeof raw.private !== "boolean") {
        throw new ApiError(
          "github_unavailable",
          "GitHub repository metadata missing privacy flag",
        );
      }
      return { private: raw.private };
    },
  );
  if (data.private && repoRow.visibility !== "private") {
    if (await enforceGithubRepoPrivate(env, repoRow.repo, now)) {
      logWarn("github_repo_privacy_corrected", undefined, {
        repo: repoRow.repo,
      });
    }
    return { ...repoRow, visibility: "private" };
  }
  return repoRow;
}

async function authorizeGithubRead(
  env: Env,
  caller: Caller,
  rawRepo: string,
  opts: GithubReadContext = {},
): Promise<AuthorizedReadCtx> {
  if (caller.kind !== "user") {
    throw new ApiError("not_found", "Not found");
  }
  const user = caller.user;
  if (
    !orgCan(user, "github.read", { cap: capOfCaller(caller) }) ||
    !canConnect(user)
  ) {
    throw new ApiError("not_found", "Not found");
  }
  if (opts.assistant) {
    const { revision, credential } = opts.assistant;
    const live = await getUserWithEpoch(env, user.id);
    if (
      !revision ||
      credential.userId !== user.id ||
      !live ||
      live.sessionEpoch !== credential.sessionEpoch ||
      (await assistantGithubRevision(
        env,
        live.user,
        await runtimeFlags(env, live.user, undefined, { allowStale: false }),
      )) !== revision
    )
      throw new ApiError(
        "forbidden",
        "Assistant repository access is unavailable.",
      );
  } else if (!(await grantAllowsGithubReads(env, user.id, currentCred()))) {
    throw new ApiError(
      "forbidden",
      "GitHub repo reads are not enabled for this agent grant or token",
    );
  }
  const repo = parseGithubRepoFullName(rawRepo);
  if (!repo) {
    throw new ApiError("bad_request", "Invalid GitHub repository");
  }
  let repoRow = await getGithubRepo(env, repo);
  if (!(await canAccessGithubRepo(env, user, repoRow)) || !repoRow) {
    throw new ApiError("not_found", "Not found");
  }
  if (repoRow.installationId === null) {
    throw new ApiError(
      "github_unavailable",
      "GitHub App installation is not linked for this repository",
    );
  }
  const installationId = repoRow.installationId;

  const now = opts.now ?? Date.now();
  const instanceLimit =
    opts.limits?.instanceHourly ?? GITHUB_READ_INSTANCE_HOURLY_LIMIT;
  const hourBucket = new Date(now).toISOString().slice(0, 13);

  repoRow = await verifyUpstreamRepoPrivacy(
    env,
    repoRow,
    now,
    instanceLimit,
    hourBucket,
  );
  if (!(await canAccessGithubRepo(env, user, repoRow))) {
    throw new ApiError("not_found", "Not found");
  }

  if (env.RL_GITHUB_READ) {
    const rl = await env.RL_GITHUB_READ.limit({
      key: RATE_PREFIX.githubRead + user.id,
    });
    if (!rl.success) {
      throw new ApiError("rate_limited", "Too many GitHub read requests");
    }
  }

  const actor = withRequestCred(userActor(user.id));
  const cred = credOf(actor);
  const credKey = opts.assistant
    ? `assistant:${user.id}`
    : cred?.id
      ? `${cred.kind}:${cred.id}`
      : `user:${user.id}`;

  const agentLimit = opts.limits?.agentHourly ?? GITHUB_READ_AGENT_HOURLY_LIMIT;
  const userLimit = opts.limits?.userHourly ?? GITHUB_READ_USER_HOURLY_LIMIT;

  const refused = await takeAll(env, [
    [`ghr:a:${credKey}`, agentLimit, hourBucket],
    [`ghr:u:${user.id}`, userLimit, hourBucket],
  ]);
  if (refused !== -1) {
    throw new ApiError(
      "rate_limited",
      "GitHub shared read hourly limit exceeded for this agent or member",
    );
  }

  return {
    repoRow,
    installationId,
    actorUserId: user.id,
    now,
    instanceLimit,
    hourBucket,
  };
}

function recordGithubReadAudit(
  env: Env,
  actorUserId: string,
  repo: string,
  kind: string,
  cached: boolean,
  ctx: GithubReadContext,
): Promise<void> {
  const { exec } = ctx;
  const actor = ctx.assistant
    ? {
        ...userActor(actorUserId),
        cred: { kind: "system" as const, id: "assistant" },
      }
    : withRequestCred(userActor(actorUserId));
  const p = audit(
    env,
    "github.read",
    { type: "github_repo", id: repo },
    actor,
    {
      detail: {
        repo,
        kind,
        cached,
        ...(ctx.assistant ? { via: "assistant" } : {}),
      },
    },
  )
    .run()
    .then(() => undefined)
    .catch((e) => logWarn("github_read_audit_failed", e));
  if (exec) {
    exec.waitUntil(p);
    return Promise.resolve();
  }
  return p;
}

type CacheRow = {
  etag: string | null;
  payloadJson: string;
  fetchedAt: number;
  expiresAt: number;
};

async function cachedGithubGet<T>(
  env: Env,
  auth: AuthorizedReadCtx,
  kind: string,
  cacheKeyRaw: string,
  ttlMs: number,
  apiPath: string,
  accept: string,
  parseResponse: (res: Response) => Promise<T>,
): Promise<{ data: T; cached: boolean }> {
  await assertGithubReadsEnabled(env, auth.now);

  const cacheKey = await sha256Hex(
    `${kind}:${auth.repoRow.repo}:${cacheKeyRaw}`,
  );
  // Private file and diff bodies must never land in D1 (D1 Time Travel retains
  // deleted/overwritten rows for weeks): keep them in isolate memory only.
  const memoryOnly =
    auth.repoRow.visibility === "private" &&
    (kind === "file" || kind === "diff");

  const mem = memoryOnly ? getPrivateReadMemory(cacheKey, env) : undefined;
  const row = memoryOnly
    ? null
    : await stmt(
        env.DB,
        `select etag, payload_json as payloadJson, fetched_at as fetchedAt, expires_at as expiresAt
         from github_read_cache where cache_key = ?1`,
      )
        .bind(cacheKey)
        .first<CacheRow>();

  if (mem && mem.expiresAt > auth.now) {
    return { data: mem.data as T, cached: true };
  }
  if (row && row.expiresAt > auth.now) {
    try {
      return { data: JSON.parse(row.payloadJson) as T, cached: true };
    } catch {
      // Corrupt cache entry: fall through and re-fetch cleanly.
    }
  }

  const token = await getRepoInstallationToken(
    env,
    auth.installationId,
    auth.repoRow.repo,
    auth.now,
  );

  const instCaps: Cap[] = [["ghr:inst", auth.instanceLimit, auth.hourBucket]];
  if ((await takeAll(env, instCaps)) !== -1) {
    throw new ApiError(
      "rate_limited",
      "Instance GitHub hourly read budget reached",
    );
  }

  const res = await githubApiFetch(apiPath, {
    method: "GET",
    bearer: token,
    accept,
    etag: (memoryOnly ? mem?.etag : row?.etag) ?? null,
  });

  if (res.status === 304 && mem) {
    await res.body?.cancel().catch(() => {});
    await refundAll(env, instCaps);
    setPrivateReadMemory(
      cacheKey,
      {
        repo: auth.repoRow.repo,
        etag: mem.etag,
        data: mem.data,
        expiresAt: auth.now + ttlMs,
      },
      env,
    );
    return { data: mem.data as T, cached: true };
  }

  if (res.status === 304 && row) {
    await res.body?.cancel().catch(() => {});
    // 304 Not Modified spends 0 requests from GitHub's primary rate limit.
    await refundAll(env, instCaps);
    await stmt(
      env.DB,
      `update github_read_cache set fetched_at = ?2, expires_at = ?3 where cache_key = ?1`,
    )
      .bind(cacheKey, auth.now, auth.now + ttlMs)
      .run();
    try {
      return { data: JSON.parse(row.payloadJson) as T, cached: true };
    } catch {
      // Re-fetch uncached if corrupt.
    }
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) {
      throw new ApiError("not_found", "GitHub resource not found");
    }
    if (res.status === 403) {
      throw new ApiError(
        "forbidden",
        "GitHub denied read access for this installation",
      );
    }
    throw new ApiError("github_unavailable", "GitHub API read failed");
  }

  const data = await parseResponse(res);
  const etag = strOrNull(res.headers.get("etag"), 256);
  if (memoryOnly) {
    setPrivateReadMemory(
      cacheKey,
      {
        repo: auth.repoRow.repo,
        etag,
        data,
        expiresAt: auth.now + ttlMs,
      },
      env,
    );
  } else {
    await stmt(
      env.DB,
      `insert into github_read_cache (cache_key, repo, kind, etag, payload_json, fetched_at, expires_at)
       values (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       on conflict(cache_key) do update set
         etag = excluded.etag,
         payload_json = excluded.payload_json,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at`,
    )
      .bind(
        cacheKey,
        auth.repoRow.repo,
        kind,
        etag,
        JSON.stringify(data),
        auth.now,
        auth.now + ttlMs,
      )
      .run();
  }

  return { data, cached: false };
}

async function parseJsonCapped<T>(res: Response): Promise<T> {
  const { bytes } = await readCappedBytes(res, JSON_MAX_BYTES, false);
  try {
    return JSON.parse(textDec.decode(bytes)) as T;
  } catch {
    throw new ApiError("github_unavailable", "Invalid JSON from GitHub API");
  }
}

function summarizeCheckRuns(raw: unknown): GithubCheckRunSummary[] {
  const obj = raw as { check_runs?: unknown[] } | null;
  const list = Array.isArray(obj?.check_runs) ? obj.check_runs : [];
  const out: GithubCheckRunSummary[] = [];
  for (const item of list.slice(0, 50)) {
    const r = item as Record<string, unknown> | null;
    if (!r || typeof r.name !== "string") continue;
    out.push({
      name: clipText(r.name, 160),
      status: strOrNull(r.status, 40) ?? "unknown",
      conclusion: strOrNull(r.conclusion, 40),
      startedAt: strOrNull(r.started_at, 40),
      completedAt: strOrNull(r.completed_at, 40),
    });
  }
  return out;
}

// ------------------------------------------------------------ Public read operations

export async function readGithubPullRequest(
  env: Env,
  caller: Caller,
  input: GithubGetPrInput,
  ctx: GithubReadContext = {},
): Promise<GithubPrStatusView> {
  const auth = await authorizeGithubRead(env, caller, input.repo, ctx);
  const repo = auth.repoRow.repo;

  const prRes = await cachedGithubGet<{
    number: number;
    state: string;
    draft: boolean;
    merged: boolean;
    mergeableState: string | null;
    headSha: string;
    baseRef: string;
    headRef: string;
    title: string;
  }>(
    env,
    auth,
    "pr",
    `pr:${input.prNumber}`,
    MUTABLE_CACHE_TTL_MS,
    `/repos/${repo}/pulls/${input.prNumber}`,
    "application/vnd.github+json",
    async (res) => {
      const b = await parseJsonCapped<Record<string, unknown>>(res);
      const head = (b.head ?? {}) as Record<string, unknown>;
      const base = (b.base ?? {}) as Record<string, unknown>;
      return {
        number: input.prNumber,
        state: strOrNull(b.state, 32) ?? "unknown",
        draft: b.draft === true,
        merged: b.merged === true,
        mergeableState: strOrNull(b.mergeable_state, 32),
        headSha: strOrNull(head.sha, 40) ?? "",
        baseRef: strOrNull(base.ref, 200) ?? "",
        headRef: strOrNull(head.ref, 200) ?? "",
        title: clipText(b.title, TITLE_MAX_CHARS),
      };
    },
  );

  const checkSha =
    input.sha && GITHUB_SHA_RE.test(input.sha) ? input.sha : prRes.data.headSha;
  let checksState = "unknown";
  let checkRuns: GithubCheckRunSummary[] = [];
  let checksCached = true;

  if (GITHUB_SHA_RE.test(checkSha)) {
    const [crRes, stRes] = await Promise.all([
      cachedGithubGet<GithubCheckRunSummary[]>(
        env,
        auth,
        "checks",
        `cr:${checkSha}`,
        MUTABLE_CACHE_TTL_MS,
        `/repos/${repo}/commits/${checkSha}/check-runs?per_page=50`,
        "application/vnd.github+json",
        async (res) => summarizeCheckRuns(await parseJsonCapped(res)),
      ),
      cachedGithubGet<{ state: string }>(
        env,
        auth,
        "checks",
        `st:${checkSha}`,
        MUTABLE_CACHE_TTL_MS,
        `/repos/${repo}/commits/${checkSha}/status`,
        "application/vnd.github+json",
        async (res) => {
          const b = await parseJsonCapped<{ state?: unknown }>(res);
          return { state: strOrNull(b.state, 32) ?? "unknown" };
        },
      ),
    ]);
    checkRuns = crRes.data;
    checksState = stRes.data.state;
    checksCached = crRes.cached && stRes.cached;
  }

  const cached = prRes.cached && checksCached;
  await recordGithubReadAudit(env, auth.actorUserId, repo, "pr", cached, ctx);

  return {
    repo,
    prNumber: input.prNumber,
    state: prRes.data.state,
    draft: prRes.data.draft,
    merged: prRes.data.merged,
    mergeableState: prRes.data.mergeableState,
    headSha: prRes.data.headSha,
    baseRef: prRes.data.baseRef,
    headRef: prRes.data.headRef,
    title: prRes.data.title,
    url: githubPrUrl(repo, input.prNumber),
    checks: {
      totalCount: checkRuns.length,
      state: checksState,
      runs: checkRuns,
    },
    cached,
    untrusted: true,
    notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
  };
}

export async function readGithubChecks(
  env: Env,
  caller: Caller,
  input: GithubGetChecksInput,
  ctx: GithubReadContext = {},
): Promise<GithubChecksView> {
  const auth = await authorizeGithubRead(env, caller, input.repo, ctx);
  const repo = auth.repoRow.repo;

  if (input.runId !== undefined) {
    // Actions run metadata + job summary only; NEVER fetches logs or artifacts!
    const [runRes, jobsRes] = await Promise.all([
      cachedGithubGet<GithubChecksView["workflowRuns"][number]>(
        env,
        auth,
        "checks",
        `run:${input.runId}`,
        MUTABLE_CACHE_TTL_MS,
        `/repos/${repo}/actions/runs/${input.runId}`,
        "application/vnd.github+json",
        async (res) => {
          const b = await parseJsonCapped<Record<string, unknown>>(res);
          return {
            id: input.runId as number,
            name: clipText(b.name, 160) || "workflow",
            status: strOrNull(b.status, 40) ?? "unknown",
            conclusion: strOrNull(b.conclusion, 40),
            event: strOrNull(b.event, 40) ?? "unknown",
            headSha: strOrNull(b.head_sha, 40),
            updatedAt: strOrNull(b.updated_at, 40),
          };
        },
      ),
      cachedGithubGet<NonNullable<GithubChecksView["jobs"]>>(
        env,
        auth,
        "checks",
        `runjobs:${input.runId}`,
        MUTABLE_CACHE_TTL_MS,
        `/repos/${repo}/actions/runs/${input.runId}/jobs?per_page=50`,
        "application/vnd.github+json",
        async (res) => {
          const b = await parseJsonCapped<{ jobs?: unknown[] }>(res);
          const list = Array.isArray(b.jobs) ? b.jobs : [];
          const jobs: NonNullable<GithubChecksView["jobs"]> = [];
          for (const item of list.slice(0, 50)) {
            const j = item as Record<string, unknown> | null;
            if (!j || typeof j.name !== "string") continue;
            jobs.push({
              name: clipText(j.name, 160),
              status: strOrNull(j.status, 40) ?? "unknown",
              conclusion: strOrNull(j.conclusion, 40),
            });
          }
          return jobs;
        },
      ),
    ]);
    const cached = runRes.cached && jobsRes.cached;
    await recordGithubReadAudit(
      env,
      auth.actorUserId,
      repo,
      "checks_run",
      cached,
      ctx,
    );
    return {
      repo,
      target: `run:${input.runId}`,
      headSha: runRes.data.headSha,
      checkRuns: [],
      workflowRuns: [runRes.data],
      jobs: jobsRes.data,
      cached,
      untrusted: true,
      notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
    };
  }

  let ref = input.sha;
  let refCached = true;
  if (!ref && input.prNumber !== undefined) {
    const prRes = await cachedGithubGet<{ headSha: string }>(
      env,
      auth,
      "pr",
      `prhead:${input.prNumber}`,
      MUTABLE_CACHE_TTL_MS,
      `/repos/${repo}/pulls/${input.prNumber}`,
      "application/vnd.github+json",
      async (res) => {
        const b = await parseJsonCapped<{ head?: { sha?: unknown } }>(res);
        return { headSha: strOrNull(b.head?.sha, 40) ?? "" };
      },
    );
    ref = prRes.data.headSha;
    refCached = prRes.cached;
  } else if (!ref && input.ref !== undefined) {
    const parsedRef = parseGithubRef(input.ref);
    if (!parsedRef) throw new ApiError("bad_request", "Invalid GitHub ref");
    ref = parsedRef;
  }
  if (!ref) throw new ApiError("bad_request", "Missing SHA or ref");

  const encodedRef = encodeURIComponent(ref);
  const crPromise = cachedGithubGet<GithubCheckRunSummary[]>(
    env,
    auth,
    "checks",
    `cr:${ref}`,
    MUTABLE_CACHE_TTL_MS,
    `/repos/${repo}/commits/${encodedRef}/check-runs?per_page=50`,
    "application/vnd.github+json",
    async (res) => summarizeCheckRuns(await parseJsonCapped(res)),
  );
  const isSha = GITHUB_SHA_RE.test(ref);
  const wfPromise = isSha
    ? cachedGithubGet<GithubChecksView["workflowRuns"]>(
        env,
        auth,
        "checks",
        `wfruns:${ref}`,
        MUTABLE_CACHE_TTL_MS,
        `/repos/${repo}/actions/runs?head_sha=${ref}&per_page=20`,
        "application/vnd.github+json",
        async (res) => {
          const b = await parseJsonCapped<{ workflow_runs?: unknown[] }>(res);
          const list = Array.isArray(b.workflow_runs) ? b.workflow_runs : [];
          const out: GithubChecksView["workflowRuns"] = [];
          for (const item of list.slice(0, 20)) {
            const w = item as Record<string, unknown> | null;
            if (!w || typeof w.id !== "number") continue;
            out.push({
              id: w.id,
              name: clipText(w.name, 160) || "workflow",
              status: strOrNull(w.status, 40) ?? "unknown",
              conclusion: strOrNull(w.conclusion, 40),
              event: strOrNull(w.event, 40) ?? "unknown",
              headSha: strOrNull(w.head_sha, 40),
              updatedAt: strOrNull(w.updated_at, 40),
            });
          }
          return out;
        },
      )
    : Promise.resolve({
        data: [] as GithubChecksView["workflowRuns"],
        cached: true,
      });

  const [crRes, wfRes] = await Promise.all([crPromise, wfPromise]);
  const cached = refCached && crRes.cached && wfRes.cached;
  await recordGithubReadAudit(
    env,
    auth.actorUserId,
    repo,
    "checks",
    cached,
    ctx,
  );

  return {
    repo,
    target: ref,
    headSha: isSha ? ref : null,
    checkRuns: crRes.data,
    workflowRuns: wfRes.data,
    cached,
    untrusted: true,
    notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
  };
}

export async function readGithubReleases(
  env: Env,
  caller: Caller,
  input: GithubListReleasesInput,
  ctx: GithubReadContext = {},
): Promise<GithubReleasesView> {
  const auth = await authorizeGithubRead(env, caller, input.repo, ctx);
  const repo = auth.repoRow.repo;
  const limit = Math.max(1, Math.min(input.limit ?? 10, 30));

  if (input.kind === "tags") {
    const res = await cachedGithubGet<
      { name: string; commitSha: string | null }[]
    >(
      env,
      auth,
      "tags",
      `tags:${limit}`,
      MUTABLE_CACHE_TTL_MS,
      `/repos/${repo}/tags?per_page=${limit}`,
      "application/vnd.github+json",
      async (r) => {
        const list = await parseJsonCapped<unknown[]>(r);
        if (!Array.isArray(list)) return [];
        const out: { name: string; commitSha: string | null }[] = [];
        for (const item of list.slice(0, limit)) {
          const t = item as {
            name?: unknown;
            commit?: { sha?: unknown };
          } | null;
          if (!t || typeof t.name !== "string") continue;
          out.push({
            name: clipText(t.name, 160),
            commitSha: strOrNull(t.commit?.sha, 40),
          });
        }
        return out;
      },
    );
    await recordGithubReadAudit(
      env,
      auth.actorUserId,
      repo,
      "tags",
      res.cached,
      ctx,
    );
    return {
      repo,
      kind: "tags",
      items: res.data,
      cached: res.cached,
      untrusted: true,
      notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
    };
  }

  const res = await cachedGithubGet<
    {
      tagName: string;
      name: string;
      draft: boolean;
      prerelease: boolean;
      publishedAt: string | null;
      targetCommitish: string | null;
      url: string;
      bodyExcerpt: string | null;
    }[]
  >(
    env,
    auth,
    "releases",
    `rel:${limit}`,
    MUTABLE_CACHE_TTL_MS,
    `/repos/${repo}/releases?per_page=${limit}`,
    "application/vnd.github+json",
    async (r) => {
      const list = await parseJsonCapped<unknown[]>(r);
      if (!Array.isArray(list)) return [];
      const out: {
        tagName: string;
        name: string;
        draft: boolean;
        prerelease: boolean;
        publishedAt: string | null;
        targetCommitish: string | null;
        url: string;
        bodyExcerpt: string | null;
      }[] = [];
      for (const item of list.slice(0, limit)) {
        const rel = item as Record<string, unknown> | null;
        if (!rel || typeof rel.tag_name !== "string") continue;
        const tag = clipText(rel.tag_name, 160);
        out.push({
          tagName: tag,
          name: clipText(rel.name, TITLE_MAX_CHARS) || tag,
          draft: rel.draft === true,
          prerelease: rel.prerelease === true,
          publishedAt: strOrNull(rel.published_at, 40),
          targetCommitish: strOrNull(rel.target_commitish, 160),
          url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
          bodyExcerpt: strOrNull(rel.body, BODY_EXCERPT_MAX_CHARS),
        });
      }
      return out;
    },
  );
  await recordGithubReadAudit(
    env,
    auth.actorUserId,
    repo,
    "releases",
    res.cached,
    ctx,
  );
  return {
    repo,
    kind: "releases",
    items: res.data,
    cached: res.cached,
    untrusted: true,
    notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
  };
}

export async function readGithubFile(
  env: Env,
  caller: Caller,
  input: GithubGetFileInput,
  ctx: GithubReadContext = {},
): Promise<GithubFileView> {
  if (!GITHUB_SHA_RE.test(input.sha)) {
    throw new ApiError("bad_request", "Commit SHA must be 40-char hex");
  }
  const cleanPath = parseGithubFilePath(input.path);
  if (!cleanPath) {
    throw new ApiError("bad_request", "Invalid repository file path");
  }
  const auth = await authorizeGithubRead(env, caller, input.repo, ctx);
  const repo = auth.repoRow.repo;
  const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");

  const res = await cachedGithubGet<{
    content: string;
    bytes: number;
    truncated: boolean;
  }>(
    env,
    auth,
    "file",
    `file:${input.sha}:${cleanPath}`,
    IMMUTABLE_CACHE_TTL_MS,
    `/repos/${repo}/contents/${encodedPath}?ref=${input.sha}`,
    "application/vnd.github.raw+json",
    async (r) => {
      const { bytes, truncated } = await readCappedBytes(
        r,
        GITHUB_READ_MAX_BYTES,
        true,
      );
      if (bytes.includes(0)) {
        throw new ApiError("unsupported_format", "Binary files cannot be read");
      }
      try {
        return {
          content: textDec.decode(bytes),
          bytes: bytes.byteLength,
          truncated,
        };
      } catch {
        throw new ApiError(
          "unsupported_format",
          "Non-UTF-8 files cannot be read",
        );
      }
    },
  );

  await recordGithubReadAudit(
    env,
    auth.actorUserId,
    repo,
    "file",
    res.cached,
    ctx,
  );
  return {
    repo,
    sha: input.sha,
    path: cleanPath,
    content: res.data.content,
    bytes: res.data.bytes,
    truncated: res.data.truncated,
    cached: res.cached,
    untrusted: true,
    notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
  };
}

export async function readGithubDiff(
  env: Env,
  caller: Caller,
  input: GithubGetDiffInput,
  ctx: GithubReadContext = {},
): Promise<GithubDiffView> {
  const auth = await authorizeGithubRead(env, caller, input.repo, ctx);
  const repo = auth.repoRow.repo;

  let apiPath: string;
  let cacheKeyRaw: string;
  let target: string;
  let ttlMs: number;
  if (input.prNumber !== undefined) {
    apiPath = `/repos/${repo}/pulls/${input.prNumber}`;
    cacheKeyRaw = `diff:pr:${input.prNumber}`;
    target = `pr:${input.prNumber}`;
    ttlMs = MUTABLE_CACHE_TTL_MS;
  } else if (input.sha !== undefined && GITHUB_SHA_RE.test(input.sha)) {
    apiPath = `/repos/${repo}/commits/${input.sha}`;
    cacheKeyRaw = `diff:sha:${input.sha}`;
    target = `sha:${input.sha}`;
    ttlMs = IMMUTABLE_CACHE_TTL_MS;
  } else {
    throw new ApiError("bad_request", "Provide prNumber or 40-hex sha");
  }

  const res = await cachedGithubGet<{
    diff: string;
    bytes: number;
    truncated: boolean;
  }>(
    env,
    auth,
    "diff",
    cacheKeyRaw,
    ttlMs,
    apiPath,
    "application/vnd.github.diff",
    async (r) => {
      const { bytes, truncated } = await readCappedBytes(
        r,
        GITHUB_READ_MAX_BYTES,
        true,
      );
      try {
        return {
          diff: textDec.decode(bytes),
          bytes: bytes.byteLength,
          truncated,
        };
      } catch {
        throw new ApiError("unsupported_format", "Binary diff cannot be read");
      }
    },
  );

  await recordGithubReadAudit(
    env,
    auth.actorUserId,
    repo,
    "diff",
    res.cached,
    ctx,
  );
  return {
    repo,
    target,
    diff: res.data.diff,
    bytes: res.data.bytes,
    truncated: res.data.truncated,
    cached: res.cached,
    untrusted: true,
    notice: GITHUB_UNTRUSTED_CONTENT_NOTICE,
  };
}
