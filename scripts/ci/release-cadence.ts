// Release cadence. Jump the queue when possible. The required merge-group
// check verifies what would land, regardless of the granted position.
// Usage: release-cadence.ts <plan|arm|edit|blocker> --repo owner/name
// The App token is for writes. Reads in arm use the job token.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  type Exec,
  execWith,
  ghReads,
  ghWrite,
  type Read,
  type Wait,
} from "./gh-read.ts";
import {
  type Change,
  cmpSemver,
  fileProblems,
  jsonField,
  missingChanges,
  RELEASE_BRANCH,
  SEMVER,
  titleVersion,
} from "./release-versions.ts";

export type { Exec, ExecResult } from "./gh-read.ts";
export { RELEASE_BRANCH } from "./release-versions.ts";

const BLOCKED = "Release blocked:";
const DAY_MS = 24 * 3600_000;
const SHA = /^[0-9a-f]{40}$/;

const CHECKS = `statusCheckRollup {
  state
  contexts(first: 100) {
    pageInfo { hasNextPage }
    nodes {
      __typename
      ... on CheckRun {
        databaseId name conclusion status detailsUrl startedAt completedAt
        checkSuite { app { databaseId } workflowRun { workflow { id } } }
      }
      ... on StatusContext { context state targetUrl createdAt }
    }
  }
}`;

// The App's pre-edit check needs no access to CI.
const query = (
  checks: boolean,
) => `query($owner: String!, $name: String!, $head: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: "refs/heads/main") { target { oid } }
    pullRequests(states: OPEN, baseRefName: $branch, headRefName: $head, first: 2) {
      nodes {
        id
        number
        url
        title
        createdAt
        isDraft
        isCrossRepository
        isInMergeQueue
        mergeQueueEntry { position }
        headRefOid
        commits(last: 1) {
          nodes {
            commit {
              oid
              parents(first: 2) { nodes { oid } }
              ${checks ? CHECKS : ""}
            }
          }
        }
      }
    }
    mergeQueue(branch: $branch) {
      entries(first: 100) {
        totalCount
        nodes { pullRequest { number headRefName } }
      }
    }
  }
}`;

type Context = {
  __typename?: string;
  databaseId?: number;
  name?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  checkSuite?: {
    app?: { databaseId?: number } | null;
    workflowRun?: { workflow?: { id?: string } | null } | null;
  } | null;
  context?: string;
  state?: string;
  targetUrl?: string;
  createdAt?: string | null;
};
export type ReleasePr = {
  /** The GraphQL node id, for enqueuePullRequest. */
  id: string;
  number: number;
  url: string;
  title: string;
  createdAt: string;
  queued: boolean;
  draft: boolean;
  /** The head branch is in a fork (a PR that merely shares the branch name). */
  fork: boolean;
  rollup: string;
  contexts: Context[];
  /** True when GraphQL contexts(first: 100) had more pages (fail closed to raw rollup). */
  contextsTruncated?: boolean;
  oid: string;
  parent: string;
  main: string;
};
type Snapshot = {
  main: string;
  pr?: ReleasePr;
  others: number;
  queued: boolean;
};

function rawFile(read: Read, repo: string, file: string, ref: string): string {
  return read([
    "api",
    "-H",
    "Accept: application/vnd.github.raw",
    `repos/${repo}/contents/${file}?ref=${ref}`,
  ]);
}

function snapshot(read: Read, repo: string, checks = true): Snapshot {
  const [owner, name] = repo.split("/");
  const out = read([
    "api",
    "graphql",
    "-f",
    `query=${query(checks)}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-f",
    `head=${RELEASE_BRANCH}`,
    "-f",
    "branch=main",
  ]);
  const result = JSON.parse(out);
  const repository = result?.data?.repository;
  const nodes = repository?.pullRequests?.nodes;
  const main = repository?.ref?.target?.oid;
  if (
    result?.errors?.length ||
    !Array.isArray(nodes) ||
    nodes.length > 1 ||
    !SHA.test(main)
  )
    throw new Error("could not identify main and the open release PR");
  const queue = repository.mergeQueue;
  const entries: { pullRequest: { headRefName: string } }[] =
    queue === null ? [] : queue?.entries?.nodes;
  if (
    !Array.isArray(entries) ||
    (queue !== null && entries.length !== queue.entries.totalCount)
  )
    throw new Error("could not read the full merge queue");
  const others = entries.filter(
    (e) => !e.pullRequest.headRefName.startsWith("release-please--"),
  ).length;
  const listed = entries.some(
    (e) => e.pullRequest.headRefName === RELEASE_BRANCH,
  );
  if (!nodes.length) return { main, others, queued: listed };
  const n = nodes[0];
  const commit = n?.commits?.nodes?.[0]?.commit;
  const oid = n?.headRefOid;
  const parents = commit?.parents?.nodes;
  if (
    !Number.isSafeInteger(n?.number) ||
    typeof n?.isInMergeQueue !== "boolean" ||
    typeof n.isCrossRepository !== "boolean" ||
    typeof n.isDraft !== "boolean" ||
    !SHA.test(oid) ||
    commit?.oid !== oid ||
    parents?.length !== 1 ||
    !SHA.test(parents[0].oid)
  )
    throw new Error("incomplete or inconsistent release head or queue state");
  const queued = listed || n.isInMergeQueue || !!n.mergeQueueEntry;
  const rollup = commit.statusCheckRollup;
  const contexts: Context[] = rollup?.contexts?.nodes ?? [];
  return {
    main,
    others,
    queued,
    pr: {
      id: String(n.id ?? ""),
      number: n.number,
      url: n.url,
      title: n.title,
      createdAt: n.createdAt,
      queued,
      draft: Boolean(n.isDraft),
      fork: Boolean(n.isCrossRepository),
      rollup: rollup?.state ?? "NONE",
      contexts,
      contextsTruncated: Boolean(rollup?.contexts?.pageInfo?.hasNextPage),
      oid,
      parent: parents[0].oid,
      main,
    },
  };
}

export type ArmResult =
  | { action: "none" }
  | { action: "already"; pr: number }
  | { action: "draft"; pr: number }
  | { action: "not-green"; pr: number; state: string }
  | { action: "untested"; pr: number }
  | { action: "landed"; pr: number }
  | { action: "refused"; pr: number; reasons: string[] }
  | { action: "regenerate"; pr: number }
  | { action: "enqueued"; pr: number };

/**
 * The checks main requires today, all ci.yml jobs from GitHub Actions: the
 * ruleset's five plus the two branch protection adds (no-test-hooks,
 * authz-matrix). A floor: what main's rules say at plan time is added to it,
 * never taken from it.
 */
export const REQUIRED_CHECKS = [
  "lint",
  "typecheck",
  "test",
  "build",
  "e2e",
  "no-test-hooks",
  "authz-matrix",
];
/** GitHub Actions' app id, as main's rules name it for those checks. */
export const ACTIONS_APP_ID = 15368;

export type Required = { name: string; app: number };

/**
 * Every check main requires: the floor, plus whatever the rules that apply
 * to main (its rulesets) list right now. That endpoint is public for a public
 * repo (it answers without a token), and ci.yml's cadence-rules-read job
 * reads it with a contents-read job token on every run. Classic branch protection is
 * not read: it needs admin, and the floor already holds the two checks only
 * it lists. A failed read throws, so the plan fails closed.
 */
export function requiredChecks(read: Read, repo: string): Required[] {
  // Every page (a failed page fails the whole read), one rule per line.
  const rules = read([
    "api",
    "--paginate",
    `repos/${repo}/rules/branches/main?per_page=100`,
    "--jq",
    ".[] | @json",
  ])
    .split("\n")
    .filter((l) => l.trim())
    .map(
      (l) =>
        JSON.parse(l) as {
          type?: string;
          parameters?: {
            required_status_checks?: {
              context?: string;
              integration_id?: number;
            }[];
          };
        },
    );
  const out = new Map<string, Required>();
  const add = (name: string | undefined, app: number | null | undefined) => {
    if (!name) return;
    const r = { name, app: app ?? ACTIONS_APP_ID };
    out.set(`${r.app}/${r.name}`, r);
  };
  for (const n of REQUIRED_CHECKS) add(n, ACTIONS_APP_ID);
  for (const r of rules)
    if (r.type === "required_status_checks")
      for (const c of r.parameters?.required_status_checks ?? [])
        add(c.context, c.integration_id);
  return [...out.values()];
}

type CheckRow = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: number;
  head_sha: string;
};

/**
 * Whether CI passed on this exact head: each check main requires
 * (requiredChecks), reported by its app on this SHA, in its newest run,
 * completed with success. Read through the check-runs API (checks: read) on every event, so
 * any later event (another PR's CI completing, release-please finishing, a
 * dispatch) recovers a release PR whose own CI event was dropped or replaced
 * in the concurrency queue, and still only a head CI passed is queued.
 * Returns the checks that are missing or not green ([] means passed).
 */
export function ciProblems(read: Read, repo: string, sha: string): string[] {
  const out = read([
    "api",
    "--paginate",
    `repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100`,
    "--jq",
    ".check_runs[] | {id, name, status, conclusion, app: .app.id, head_sha} | @json",
  ]);
  const required = requiredChecks(read, repo);
  const rows = out
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as CheckRow)
    .filter((r) => r.head_sha === sha);
  const problems: string[] = [];
  for (const { name, app } of required) {
    const named = rows.filter((r) => r.name === name && r.app === app);
    // Any run of this check still queued or running (a rerun) means CI has
    // not finished on this head, whatever an older run said. A queued run has
    // no start time, so order never decides this.
    const open = named.find((r) => r.status !== "completed");
    // Otherwise the newest completed run, by check-run id (ids only grow).
    const newest = named
      .filter((r) => r.status === "completed")
      .sort((a, b) => a.id - b.id)
      .at(-1);
    if (open) problems.push(`${name} is ${open.status}`);
    else if (!newest) problems.push(`${name} has not reported`);
    else if (newest.conclusion !== "success")
      problems.push(`${name} is ${newest.conclusion}`);
  }
  return problems;
}

type Opts = { exec: Exec; repo: string; wait?: Wait };
type Plan =
  | { do: "none"; result: ArmResult; msg: string }
  | { do: "regenerate"; pr: ReleasePr; msg: string }
  | { do: "enqueue"; pr: ReleasePr; sha: string; ahead: number };

/** The highest stable tag. An empty successful response is not a read error. */
function latestTag(read: Read, repo: string): string {
  const out = read([
    "api",
    "--paginate",
    `repos/${repo}/git/matching-refs/tags/v`,
    "--jq",
    ".[].ref",
  ]);
  const vs = out
    .split("\n")
    .map((r) => r.trim().replace(/^refs\/tags\/v/, ""))
    .filter((v) => SEMVER.test(v));
  return vs.sort(cmpSemver).at(-1) ?? "";
}

/** A change between generating the PR and merging it can invalidate its notes
 * without changing the version. Never decide freshness from a partial range. */
function changesSince(
  read: Read,
  repo: string,
  parent: string,
  main: string,
): Change[] {
  if (parent === main) return [];
  const result = JSON.parse(
    read([
      "api",
      `repos/${repo}/compare/${parent}...${main}`,
      "--jq",
      "{status, total_commits, commits: [.commits[] | {sha, message: .commit.message}]}",
    ]),
  );
  const changes: Change[] = result.commits;
  if (
    result.status !== "ahead" ||
    !Array.isArray(changes) ||
    changes.length !== result.total_commits ||
    changes.at(-1)?.sha !== main ||
    changes.some((c) => !SHA.test(c.sha) || typeof c.message !== "string")
  )
    throw new Error(
      `could not verify the full release base range ${parent}...${main}`,
    );
  return changes;
}

function plan(read: Read, repo: string): Plan {
  const { pr, others } = snapshot(read, repo);
  if (!pr)
    return {
      do: "none",
      result: { action: "none" },
      msg: "no open release PR",
    };
  if (pr.queued)
    return {
      do: "none",
      result: { action: "already", pr: pr.number },
      msg: `release PR #${pr.number} is already queued`,
    };
  if (pr.draft || pr.fork)
    return {
      do: "none",
      result: { action: "draft", pr: pr.number },
      msg: `release PR #${pr.number} is ${pr.draft ? "a draft" : "from a fork"}, not queueing`,
    };
  const mainPkg = jsonField(
    rawFile(read, repo, "package.json", pr.main),
    "version",
  );
  const pkg = rawFile(read, repo, "package.json", pr.oid);
  // GitHub can still read a landed release PR as open (#2379): queueing it again
  // made the queue build an empty commit that got tagged. Leave it alone.
  if (mainPkg && mainPkg === jsonField(pkg, "version"))
    return {
      do: "none",
      result: { action: "landed", pr: pr.number },
      msg: `release PR #${pr.number} already landed (main carries its version), not queueing`,
    };
  const rollup = effectiveRollup(pr);
  const pending: Plan = {
    do: "none",
    result: { action: "not-green", pr: pr.number, state: rollup },
    msg: `release PR #${pr.number} checks are ${rollup}, not queueing`,
  };
  if (pr.parent === pr.main && rollup !== "SUCCESS") return pending;
  const sha = pr.oid;
  const changelog = rawFile(read, repo, "CHANGELOG.md", sha);
  const manifest = rawFile(read, repo, ".release-please-manifest.json", sha);
  const reasons = fileProblems(pr.title, { manifest, pkg, changelog });
  const tag = latestTag(read, repo);
  const mainManifest = jsonField(
    rawFile(read, repo, ".release-please-manifest.json", pr.main),
    ".",
  );
  const onMain = [
    ["main's .release-please-manifest.json", mainManifest],
    ["main's package.json", mainPkg],
  ];
  if (!tag) reasons.push("no vX.Y.Z tag readable");
  for (const [where, m] of onMain)
    if (!SEMVER.test(m)) reasons.push(`no version readable from ${where}`);
  if (!reasons.length) {
    const v = titleVersion(pr.title);
    if (cmpSemver(v, tag) <= 0)
      reasons.push(`version ${v} is not above the latest tag v${tag}`);
    for (const [where, m] of onMain)
      if (cmpSemver(v, m) <= 0)
        reasons.push(`version ${v} is not above ${where} (${m})`);
  }
  if (reasons.length)
    return {
      do: "none",
      result: { action: "refused", pr: pr.number, reasons },
      msg: `release PR #${pr.number} not queued: ${reasons.join("; ")}`,
    };
  const changes = changesSince(read, repo, pr.parent, pr.main);
  const missing = missingChanges(changelog, changes);
  if (missing.length) return { do: "regenerate", pr, msg: missing.join("; ") };
  if (rollup !== "SUCCESS") return pending;
  // Only a head CI passed is queued: the required checks on that exact SHA,
  // looked up on every event, not taken from this event.
  const ci = ciProblems(read, repo, sha);
  if (ci.length)
    return {
      do: "none",
      result: { action: "untested", pr: pr.number },
      msg: `release PR #${pr.number} head ${sha}: CI has not passed (${ci.join(", ")}), not queueing`,
    };
  return { do: "enqueue", pr, sha, ahead: others };
}

/** True when `arm` would change the release PR (so it needs the App token). Read-only. */
export async function willWrite(o: Opts): Promise<boolean> {
  return (await planStep(o)).write;
}

/**
 * The read-only plan step: whether arm needs the App token, and why the
 * release PR was refused, if it was (the step fails and says so).
 */
export async function planStep(
  o: Opts,
): Promise<{ write: boolean; msg: string; refused: string[] }> {
  const { read } = ghReads(o.exec, o.wait);
  const p = plan(read, o.repo);
  if (p.do !== "none")
    return {
      write: true,
      msg:
        p.do === "regenerate"
          ? `regenerating release PR #${p.pr.number}: ${p.msg}`
          : `queueing release PR #${p.pr.number}`,
      refused: [],
    };
  return {
    write: false,
    msg: p.msg,
    refused: p.result.action === "refused" ? p.result.reasons : [],
  };
}

const ENQUEUE = `mutation($id: ID!, $oid: GitObjectID!) {
  enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $oid, jump: true}) {
    mergeQueueEntry { position jump }
  }
}`;

/** Used under the same release-please job lock as arm. A stale open-PR list
 * cannot authorize an edit when the queue still names the release branch. */
export function canEdit(o: Opts, expectedMain?: string): boolean {
  const { read } = ghReads(o.exec, o.wait);
  const { main, queued, pr } = snapshot(read, o.repo, false);
  // A delayed push can acquire the shared write lock after a newer run.
  // Leave tag creation enabled, but let only current main edit the branch.
  if (expectedMain !== undefined && main !== expectedMain) return false;
  if (queued || pr?.fork || pr?.draft) return false;
  if (!pr) return true;
  const now = current(read, o.repo, pr);
  return (
    now.main === main &&
    now.state === "OPEN" &&
    !now.queued &&
    !now.isDraft &&
    now.headRefOid === pr.oid
  );
}

// Read the PR itself, including after a lost response. An open-PR list can
// lag, and can even describe a different PR on this reused branch.
function current(read: Read, repo: string, pr: ReleasePr) {
  const [owner, name] = repo.split("/");
  const result = JSON.parse(
    read([
      "api",
      "graphql",
      "-f",
      `query=query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        ref(qualifiedName: "refs/heads/main") { target { oid } }
        pullRequest(number: $number) {
          id state headRefOid headRefName baseRefName title isDraft isCrossRepository
          isInMergeQueue mergeQueueEntry { position }
        }
      }
    }`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${pr.number}`,
    ]),
  );
  const now = result?.data?.repository?.pullRequest;
  const main = result?.data?.repository?.ref?.target?.oid;
  if (
    result?.errors?.length ||
    now?.id !== pr.id ||
    !SHA.test(now.headRefOid) ||
    now.headRefName !== RELEASE_BRANCH ||
    now.baseRefName !== "main" ||
    now.isCrossRepository !== false ||
    typeof now.isInMergeQueue !== "boolean" ||
    typeof now.isDraft !== "boolean" ||
    !SHA.test(main)
  )
    throw new Error(
      `could not confirm release PR #${pr.number} head and queue membership`,
    );
  return { ...now, main, queued: now.isInMergeQueue || !!now.mergeQueueEntry };
}

export async function arm(
  o: Opts & {
    log: (line: string) => void;
    /** Runs the enqueue (the release App's token); reads use `exec`. */
    writeExec?: Exec;
  },
): Promise<ArmResult> {
  const { read } = ghReads(o.exec, o.wait);
  const p = plan(read, o.repo);
  if (p.do === "none") {
    if (p.result.action === "refused") throw new Error(p.msg);
    o.log(p.msg);
    return p.result;
  }
  if (!p.pr.id) throw new Error(`release PR #${p.pr.number}: no node id`);
  const pr = p.pr.number;
  const now = current(read, o.repo, p.pr);
  if (now.state === "MERGED") return { action: "landed", pr };
  if (now.queued) return { action: "already", pr };
  if (now.headRefOid !== p.pr.oid) {
    o.log(
      `release PR #${pr} head moved to ${now.headRefOid} after CI tested ${p.pr.oid}: not queueing`,
    );
    return { action: "untested", pr };
  }
  if (
    now.state !== "OPEN" ||
    now.isDraft ||
    now.title !== p.pr.title ||
    now.main !== p.pr.main
  ) {
    o.log(
      `release PR #${pr} or main changed during the run, deferring to a fresh plan`,
    );
    return { action: "untested", pr };
  }
  if (p.do === "regenerate") {
    o.log(
      `regenerating off-queue release PR #${pr} from main ${now.main}: ${p.msg}`,
    );
    return { action: "regenerate", pr };
  }
  let reason: string;
  try {
    const result = JSON.parse(
      ghWrite(o.writeExec ?? o.exec, [
        "api",
        "graphql",
        "-f",
        `query=${ENQUEUE}`,
        "-f",
        `id=${p.pr.id}`,
        "-f",
        `oid=${p.sha}`,
      ]),
    );
    const entry = result?.data?.enqueuePullRequest?.mergeQueueEntry;
    if (!result?.errors?.length && entry?.position === 1) {
      o.log(
        `queued release PR #${pr} at the front of the merge queue (position 1, jump: ${entry.jump}), ahead of ${p.ahead} code PRs`,
      );
      return { action: "enqueued", pr };
    }
    reason = entry
      ? `returned position ${entry.position}`
      : "returned no queue entry";
  } catch (e) {
    reason = e instanceof Error ? e.message : String(e);
  }
  // A timeout, malformed reply or unexpected position can all follow a
  // successful write. Reconcile *before* any further action. Never retry it.
  const after = current(read, o.repo, p.pr);
  if (after.headRefOid !== p.sha)
    throw new Error(
      `release PR #${pr} head moved after enqueue of ${p.sha}, not retrying`,
    );
  if (after.state === "MERGED") return { action: "landed", pr };
  if (after.state !== "OPEN" || !after.queued)
    throw new Error(
      `release PR #${pr}: enqueuePullRequest ${reason}, membership unconfirmed for ${p.sha}`,
    );
  const position = after.mergeQueueEntry?.position;
  o.log(
    `::warning::release PR #${pr}: enqueuePullRequest ${reason}. Confirmed ${p.sha} queued${position ? ` at position ${position}` : ""}. Merge-group CI verifies the release.`,
  );
  return { action: "enqueued", pr };
}

const PASSING = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const isCompletedCheckRun = (c: Context): boolean =>
  c.status !== undefined ? c.status === "COMPLETED" : Boolean(c.conclusion);
const contextTime = (c: Context): number =>
  Date.parse(c.completedAt ?? c.startedAt ?? c.createdAt ?? "") || 0;

/**
 * Newer of two contexts for the same check identity: an open/in-progress
 * CheckRun always beats a completed one (an active rerun holds the verdict),
 * then higher databaseId (ids only grow, immune to clock skew), then timestamp.
 */
function newerContext(prev: Context, next: Context): Context {
  if (
    prev.__typename !== "StatusContext" &&
    next.__typename !== "StatusContext"
  ) {
    const prevDone = isCompletedCheckRun(prev);
    const nextDone = isCompletedCheckRun(next);
    if (!prevDone && nextDone) return prev;
    if (prevDone && !nextDone) return next;
    if (
      typeof prev.databaseId === "number" &&
      Number.isFinite(prev.databaseId) &&
      typeof next.databaseId === "number" &&
      Number.isFinite(next.databaseId) &&
      prev.databaseId !== next.databaseId
    )
      return next.databaseId > prev.databaseId ? next : prev;
  }
  const prevAt = contextTime(prev);
  const nextAt = contextTime(next);
  if (prevAt !== nextAt) return nextAt > prevAt ? next : prev;
  // Equal or missing ordering fails closed: never let a passing run clear a failing one.
  if (isContextFailed(prev) && !isContextFailed(next)) return prev;
  return next;
}

/**
 * Latest run per check identity: `(app, workflow, name)` for GitHub Actions
 * CheckRun (another workflow or unavailable workflow identity never supersedes),
 * `(app, name)` for non-Actions CheckRun (unknown app never supersedes), and
 * `context` for StatusContext.
 */
function latestContexts(contexts: Context[]): Context[] {
  const byKey = new Map<string, Context>();
  for (const [idx, c] of contexts.entries()) {
    const appId = c.checkSuite?.app?.databaseId;
    let key: string;
    if (c.__typename === "StatusContext") {
      key = `status:${String(c.context ?? "")}`;
    } else if (typeof appId !== "number" || !Number.isFinite(appId)) {
      key = `check:unknown:${idx}:${String(c.name ?? "")}`;
    } else if (appId === ACTIONS_APP_ID) {
      const wfId = c.checkSuite?.workflowRun?.workflow?.id;
      key =
        typeof wfId === "string" && wfId.length > 0
          ? `check:${appId}:${wfId}:${String(c.name ?? "")}`
          : `check:${appId}:unknown:${idx}:${String(c.name ?? "")}`;
    } else {
      key = `check:${appId}:${String(c.name ?? "")}`;
    }
    const prev = byKey.get(key);
    byKey.set(key, prev ? newerContext(prev, c) : c);
  }
  return [...byKey.values()];
}

const ERROR_CONCLUSIONS = new Set([
  "STARTUP_FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
]);

const isContextFailed = (c: Context): boolean =>
  c.__typename === "StatusContext"
    ? c.state === "FAILURE" || c.state === "ERROR"
    : isCompletedCheckRun(c) &&
      Boolean(c.conclusion && FAILED.has(c.conclusion));

const explainsRollup = (c: Context, rollup: string): boolean => {
  if (rollup === "ERROR") {
    return c.__typename === "StatusContext"
      ? c.state === "ERROR"
      : isCompletedCheckRun(c) &&
          Boolean(c.conclusion && ERROR_CONCLUSIONS.has(c.conclusion));
  }
  return isContextFailed(c);
};

const isContextPassing = (c: Context): boolean =>
  c.__typename === "StatusContext"
    ? c.state === "SUCCESS"
    : isCompletedCheckRun(c) &&
      Boolean(c.conclusion && PASSING.has(c.conclusion));

/**
 * Effective rollup state for a PR head: GitHub's aggregate statusCheckRollup
 * stays FAILURE when an older check suite was cancelled or failed on the same
 * SHA (e.g. release-please editing a PR right after opening, #3391). When the
 * full context list is present and actually contains a negative run matching
 * the aggregate, judge each check by its latest run per app/(workflow)/name;
 * unexplained negative rollups, truncated contexts, or empty contexts fail
 * closed to the raw rollup.
 */
export function effectiveRollup(
  pr: Pick<ReleasePr, "rollup" | "contexts" | "contextsTruncated">,
): string {
  if (pr.rollup !== "FAILURE" && pr.rollup !== "ERROR") return pr.rollup;
  if (pr.contextsTruncated || pr.contexts.length === 0) return pr.rollup;
  if (!pr.contexts.some((c) => explainsRollup(c, pr.rollup))) return pr.rollup;
  const latest = latestContexts(pr.contexts);
  if (latest.some(isContextFailed)) return pr.rollup;
  if (latest.every(isContextPassing)) return "SUCCESS";
  return "PENDING";
}

function failing(contexts: Context[]): { name: string; url?: string }[] {
  const out: { name: string; url?: string }[] = [];
  for (const c of latestContexts(contexts)) {
    if (c.__typename === "StatusContext") {
      if (c.state === "FAILURE" || c.state === "ERROR")
        out.push({ name: String(c.context), url: c.targetUrl });
    } else if (
      isCompletedCheckRun(c) &&
      c.conclusion &&
      FAILED.has(c.conclusion)
    )
      out.push({ name: String(c.name), url: c.detailsUrl });
  }
  return out;
}

export type BlockerResult =
  | { action: "none" }
  | { action: "opened" }
  | { action: "refreshed"; issue: number }
  | { action: "closed"; issues: number[] };

/** Keeps one `blocker` issue in step with a stuck release PR, and closes it once the release shipped. */
export async function blocker(
  o: Opts & {
    now: () => number;
    log: (line: string) => void;
  },
): Promise<BlockerResult> {
  const { read } = ghReads(o.exec, o.wait);
  const { pr } = snapshot(read, o.repo);
  let issues: {
    number: number;
    title: string;
    createdAt: string;
    body?: string;
  }[] = JSON.parse(
    read([
      "issue",
      "list",
      "--repo",
      o.repo,
      "--label",
      "blocker",
      "--state",
      "open",
      "--json",
      "number,title,createdAt,body",
      "--limit",
      "50",
    ]),
  ).filter((i: { title: string }) => i.title.startsWith(BLOCKED));

  // Close stale blockers on every run: a release newer than the issue means it shipped.
  const closed: number[] = [];
  if (issues.length) {
    let latest: string | undefined;
    try {
      latest = read(["api", `repos/${o.repo}/releases/latest`]);
    } catch (e) {
      // A repository with no releases has no evidence to close anything.
      if (!(e instanceof Error && /HTTP 404\b/.test(e.message))) throw e;
    }
    if (latest !== undefined) {
      const rel: { tag_name?: string; published_at?: string } =
        JSON.parse(latest);
      const shipped = Date.parse(rel.published_at ?? "");
      for (const i of issues) {
        if (!(shipped > Date.parse(i.createdAt))) continue;
        ghWrite(o.exec, [
          "issue",
          "close",
          String(i.number),
          "--repo",
          o.repo,
          "--comment",
          `Released ${rel.tag_name}. Closing.`,
        ]);
        closed.push(i.number);
      }
      issues = issues.filter((i) => !closed.includes(i.number));
    }
  }

  if (pr) {
    const rollup = effectiveRollup(pr);
    const bad = rollup === "FAILURE" || rollup === "ERROR";
    const old = o.now() - Date.parse(pr.createdAt) > DAY_MS;
    if (!bad && !old)
      return closed.length
        ? { action: "closed", issues: closed }
        : { action: "none" };
    const reasons = [
      ...(bad ? [`release PR #${pr.number} has failing checks`] : []),
      ...(old
        ? [`release PR #${pr.number} has been open for over 24 hours`]
        : []),
    ];
    const lines = [
      `${pr.title}: ${pr.url}`,
      "",
      ...reasons.map((r) => `- ${r}`),
      ...(bad
        ? [
            "",
            "Failing checks:",
            ...failing(pr.contexts).map((f) =>
              f.url ? `- [${f.name}](${f.url})` : `- ${f.name}`,
            ),
          ]
        : []),
      "",
      "This issue closes itself when the release ships.",
    ];
    const title = `${BLOCKED} ${reasons[0]}`;
    const body = lines.join("\n");
    const existing = issues[0];
    if (existing) {
      if (existing.title === title && existing.body === body)
        return closed.length
          ? { action: "closed", issues: closed }
          : { action: "none" };
      ghWrite(o.exec, [
        "issue",
        "edit",
        String(existing.number),
        "--repo",
        o.repo,
        "--title",
        title,
        "--body",
        body,
      ]);
      return { action: "refreshed", issue: existing.number };
    }
    ghWrite(o.exec, [
      "label",
      "create",
      "blocker",
      "--repo",
      o.repo,
      "--force",
      "--color",
      "B60205",
      "--description",
      "A release or deploy is stuck",
    ]);
    ghWrite(o.exec, [
      "issue",
      "create",
      "--repo",
      o.repo,
      "--title",
      title,
      "--body",
      body,
      "--label",
      "blocker",
    ]);
    return { action: "opened" };
  }

  return closed.length
    ? { action: "closed", issues: closed }
    : { action: "none" };
}

const realExec = execWith();

async function main(argv: string[]) {
  const [mode, flag, repo] = argv;
  if (
    !["arm", "blocker", "plan", "edit"].includes(mode) ||
    flag !== "--repo" ||
    !repo
  ) {
    console.error(
      "usage: release-cadence.ts <arm|blocker|plan|edit> --repo owner/name",
    );
    return 2;
  }
  if (mode === "edit") {
    const edit = canEdit({ exec: realExec, repo }, process.env.GITHUB_SHA);
    console.log(`can_edit=${edit}`);
    if (!edit)
      console.error(
        "deferring release PR edits while queued, held or superseded",
      );
    return 0;
  }
  if (mode === "plan") {
    const p = await planStep({ exec: realExec, repo });
    // stdout is appended to $GITHUB_OUTPUT: `write=true` when arm needs the App token
    console.log(`write=${p.write}`);
    console.error(p.msg);
    if (p.refused.length) {
      summary([`Release not queued: ${p.msg}`]);
      return 1;
    }
    return 0;
  }
  const log = (s: string) => console.log(s);
  const r =
    mode === "arm"
      ? await arm({
          exec: execWith(process.env.READ_GH_TOKEN),
          writeExec: realExec,
          repo,
          log,
        })
      : await blocker({ exec: realExec, repo, now: Date.now, log });
  if (r.action === "regenerate" && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, "regenerate=true\n");
  console.log(JSON.stringify(r));
  return 0;
}

/** Appends lines to the run summary, as plain text (no markdown from titles). */
function summary(lines: string[]) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const text = lines.join("\n");
  const fence = "`".repeat(
    Math.max(3, ...(text.match(/`+/g) ?? []).map((r) => r.length + 1)),
  );
  appendFileSync(file, `${fence}\n${text}\n${fence}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      const m = String(e instanceof Error ? e.message : e);
      console.error(m);
      summary([`release-cadence ${process.argv[2] ?? ""} failed: ${m}`]);
      process.exit(1);
    },
  );
