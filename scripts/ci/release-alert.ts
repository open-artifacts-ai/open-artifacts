// Trusted default branch code on workflow_run. A green run is not evidence
// for any particular release destination. Require its checks on that SHA.
import { pathToFileURL } from "node:url";
import { type Exec, execWith, type Read, type Wait } from "./gh-read.ts";
import { type Blocker, releaseBlockers } from "./release-blockers.ts";
import { cmpSemver, SEMVER } from "./release-versions.ts";

const TITLE = "release-please failed";
const RED = new Set(["failure", "timed_out", "startup_failure"]);
const NPM = new Set([
  "bus-scope",
  "pack-npm",
  "publish-npm",
  "plan-npm-recovery",
  "recover-npm",
  "verify-npm",
]);
const destination = (name: string) => (NPM.has(name) ? "npm" : name);
type Step = { name: string; conclusion: string };
type Job = Step & { head_sha: string; run_id: number; steps?: Step[] };

function runJobs(
  read: Read,
  repo: string,
  run: string,
  sha: string,
  url?: string,
) {
  const id = run.split("/").at(-1);
  const path = `repos/${repo}/actions/runs/${id}/jobs`;
  if (
    !id ||
    !/^[1-9]\d*$/.test(id) ||
    run !== `https://github.com/${repo}/actions/runs/${id}` ||
    url !== `https://api.github.com/${path}`
  )
    throw new Error("could not identify the jobs URL");
  const {
    jobs,
    total_count,
    errors,
  }: { jobs: Job[]; total_count: number; errors?: unknown } = JSON.parse(
    read(["api", `${path}?per_page=100`]),
  );
  if (
    errors !== undefined ||
    !Array.isArray(jobs) ||
    total_count !== jobs.length ||
    jobs.some(
      (j) =>
        !/^[a-z][a-z0-9-]*$/.test(j?.name ?? "") ||
        typeof j.conclusion !== "string" ||
        !j.conclusion ||
        j.head_sha !== sha ||
        String(j.run_id) !== id,
    ) ||
    new Set(jobs.map((j) => j.name)).size !== jobs.length ||
    !jobs.some((j) => j.name === "release-please")
  )
    throw new Error(`could not read the jobs of ${run}`);
  return new Map(jobs.map((j) => [j.name, j]));
}

function proven(jobs: Map<string, Job>, name: string, same: boolean): boolean {
  const passed = (job: string, step?: string) => {
    const j = jobs.get(job);
    return (
      j?.conclusion === "success" &&
      (!step ||
        (Array.isArray(j.steps) &&
          j.steps.some((s) => s.name === step && s.conclusion === "success")))
    );
  };
  if (!passed("release-please")) return false;
  const live =
    passed("verify-release", "Verify the release is live") ||
    passed("verify-release", "Verify the release is live (with the demo)");
  switch (name) {
    case "npm":
      return (
        same &&
        passed("pack-npm") &&
        passed("publish-npm") &&
        passed("verify-npm", "Verify exact npm bytes and Sigstore provenance")
      );
    case "deploy-prod":
      return (
        passed(name, "Upgrade prod (deploy + selftest, CI token)") &&
        passed(name, "Check prod serves the released version")
      );
    case "deploy-demo":
      return (
        passed(name, "Upgrade the demo") &&
        passed(name, "Check the demo serves the released version")
      );
    case "deploy-landing":
      return (
        passed(name, "Deploy landing to production (open-artifacts.com)") &&
        live
      );
    case "cloud-pin-bump":
      return (
        passed(name, "Observe cloud pin progress") &&
        (same || passed(name, "Confirm cloud main pin"))
      );
    case "verify-release":
      // The aggregate does not say which checks were required, so require
      // all of them. A successor may supply them: an old release can never be
      // verified live again once a newer one is serving.
      return (
        live &&
        proven(jobs, "deploy-prod", true) &&
        proven(jobs, "deploy-landing", true) &&
        proven(jobs, "deploy-demo", true)
      );
    default:
      return false;
  }
}

// Both releases must have a stable package version whose tag resolves to
// that exact commit. Version order alone does not establish ancestry.
function successors(read: Read, repo: string, sha: string) {
  const versions = new Map<string, string>();
  const version = (commit: string) => {
    const cached = versions.get(commit);
    if (cached) return cached;
    const value = read([
      "api",
      `repos/${repo}/contents/package.json?ref=${commit}`,
      "--jq",
      ".content | @base64d | fromjson | .version",
    ]).trim();
    if (
      !SEMVER.test(value) ||
      read([
        "api",
        `repos/${repo}/commits/v${value}`,
        "--jq",
        ".sha",
      ]).trim() !== commit
    )
      throw new Error(`unverified release tag for ${commit}`);
    versions.set(commit, value);
    return value;
  };
  return (previous: string) => {
    const [before, after] = [version(previous), version(sha)];
    if (cmpSemver(after, before) <= 0) return;
    const comparison = JSON.parse(
      read([
        "api",
        `repos/${repo}/compare/${previous}...${sha}`,
        "--jq",
        "{status, base: .merge_base_commit.sha}",
      ]),
    );
    if (
      !comparison.errors &&
      comparison.status === "ahead" &&
      comparison.base === previous
    )
      return `v${after} supersedes v${before}`;
  };
}

// Older alerts shared one issue per SHA, including mixed deployment and
// missing-package incidents. Never guess a destination from a green rerun.
function target(issue: Blocker) {
  const match =
    /^release-please failed at ([0-9a-f]{40})(?: \(([a-z-]+)\))?$/.exec(
      issue.title,
    );
  if (!match) return;
  if (match[2]) return { sha: match[1], name: match[2], legacy: false };
  const job = /a downstream job \(([a-z-]+)\) failed/.exec(issue.body)?.[1];
  if (job && issue.body.includes(`Commit: ${match[1]}`))
    return { sha: match[1], name: destination(job), legacy: true };
}

export function report(
  env: NodeJS.ProcessEnv,
  exec: Exec,
  log: (line: string) => void,
  wait?: Wait,
) {
  const { REPO, EVENT, CONCLUSION, RUN, SHA, JOBS_URL } = env;
  if (
    EVENT !== "push" ||
    !CONCLUSION ||
    (!RED.has(CONCLUSION) && CONCLUSION !== "success")
  ) {
    log(
      `Run ${RUN} (${EVENT}, ${CONCLUSION}) is not counted, nothing changed.`,
    );
    return;
  }
  if (!REPO || !RUN || !SHA || !/^[0-9a-f]{40}$/.test(SHA))
    throw new Error("could not identify the release run");
  const blockers = releaseBlockers(REPO, exec, wait);
  const issues = blockers.list();
  const jobs = runJobs(blockers.read, REPO, RUN, SHA, JOBS_URL);
  const failed = new Set<string>();
  for (const job of jobs.values())
    if (RED.has(job.conclusion) || job.conclusion === "cancelled")
      failed.add(destination(job.name));
  if (CONCLUSION === "success" && failed.size)
    throw new Error("run and job conclusions disagree");
  if (RED.has(CONCLUSION) && !failed.size)
    throw new Error("missing failed job");
  const stable = jobs
    .get("release-please")
    ?.steps?.some(
      (s) =>
        s.name === "Record stable release destinations" &&
        s.conclusion === "success",
    );
  // An intentional skip is evidence for this run only. It can never
  // resolve a missing publication on another SHA.
  const scope = jobs.get("bus-scope");
  const unchanged =
    scope?.conclusion === "success" &&
    scope.steps?.some(
      (s) => s.name === "Record unchanged bus" && s.conclusion === "success",
    ) &&
    jobs.get("pack-npm")?.conclusion === "skipped";
  if (
    !unchanged &&
    (stable || jobs.get("pack-npm")?.conclusion === "success") &&
    !proven(jobs, "npm", true)
  )
    failed.add("npm");
  if (stable && !proven(jobs, "cloud-pin-bump", true))
    failed.add("cloud-pin-bump");

  for (const name of failed) {
    const title =
      name === "release-please" ? TITLE : `${TITLE} at ${SHA} (${name})`;
    const n = issues.find((i) => i.title === title)?.number;
    const action =
      name === "npm"
        ? "Verify this exact version and its provenance or explicitly disposition the gap. A newer deployment cannot resolve it."
        : "Requires a successful check of this destination.";
    const body = `${name} failed or lacks proof in ${REPO}. Run: ${RUN} Commit: ${SHA} Conclusion: ${CONCLUSION}. ${action}`;
    if (n) blockers.comment(n, body);
    else blockers.open(title, body);
    log(`Reported ${title}.`);
  }

  const successor = successors(blockers.read, REPO, SHA);
  for (const issue of issues) {
    if (
      issue.title === TITLE &&
      CONCLUSION === "success" &&
      jobs.get("release-please")?.conclusion === "success"
    ) {
      blockers.close(issue.number, `Green again: ${RUN} at ${SHA}`);
      continue;
    }
    const t = target(issue);
    if (!t || failed.has(t.name) || !proven(jobs, t.name, t.sha === SHA))
      continue;
    if (t.legacy) {
      // A retry could have added a different failure to the shared issue.
      const comments = blockers.reports(issue.number);
      if (
        !comments?.every(
          (body) =>
            destination(
              /a downstream job \(([a-z-]+)\)/.exec(body)?.[1] ?? "",
            ) === t.name,
        )
      )
        continue;
    }
    const proof = t.sha === SHA ? "same release" : successor(t.sha);
    if (!proof) continue;
    blockers.close(
      issue.number,
      `Verified ${t.name} (${proof}) in ${RUN} at ${SHA}.`,
    );
    log(`Closed #${issue.number}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  report(process.env, execWith(), console.log);
