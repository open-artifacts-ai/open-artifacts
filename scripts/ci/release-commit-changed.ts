// Run on the exact merge-group head before any fast path, and again on the
// release push before tagging. The push checkout needs only HEAD and HEAD^1.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { execWith, ghReads, type Read } from "./gh-read.ts";
import {
  cmpSemver,
  fileProblems,
  jsonField,
  missingChanges,
  RELEASE_BRANCH,
  type ReleaseFiles,
  SEMVER,
  section,
  titleVersion,
} from "./release-versions.ts";

const SHA = /^[0-9a-f]{40}$/;
const MANIFEST = ".release-please-manifest.json";
type Git = (...args: string[]) => string;
const git: Git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

function filesAt(run: Git, rev: string): ReleaseFiles {
  return {
    pkg: run("show", `${rev}:package.json`),
    manifest: run("show", `${rev}:${MANIFEST}`),
    changelog: run("show", `${rev}:CHANGELOG.md`),
  };
}

export function check(run: Git, sha: string, title: string) {
  const files = filesAt(run, sha);
  const before = jsonField(run("show", `${sha}^1:package.json`), "version");
  const now = jsonField(files.pkg, "version");
  if (now && now === before)
    throw new Error(
      `version did not change in ${sha}, refusing an empty release (#2379)`,
    );
  const problems = fileProblems(title, files);
  if (problems.length) throw new Error(problems.join("; "));
  if (
    !SEMVER.test(before) ||
    cmpSemver(now, before) <= 0 ||
    jsonField(run("show", `${sha}^1:${MANIFEST}`), ".") !== before
  )
    throw new Error(
      `invalid release base or non-increasing version ${before} -> ${now}`,
    );
  return files;
}

/** Release Please tags from the merged PR's title and publishes its body.
 * Neither three mutually consistent files nor a bump alone proves that tag. */
function verifyRelease(
  run: Git,
  read: Read,
  repo: string,
  sha: string,
  subject: string,
  tagging: boolean,
) {
  const match = /^(.+) \(#(\d+)\)$/.exec(subject);
  if (!match)
    throw new Error(`expected a release commit with a PR number at ${sha}`);
  const [, title, number] = match;
  const pr = JSON.parse(read(["api", `repos/${repo}/pulls/${number}`]));
  const pending = pr?.labels?.some(
    (l: { name: string }) => l.name === "autorelease: pending",
  );
  // A normal repair PR can touch the manifest (#3246). Check its identity
  // so editing a release's squash subject cannot turn off this guard.
  if (!titleVersion(title)) {
    if (
      !tagging &&
      pr?.number === Number(number) &&
      pr.title === title &&
      pr.base?.ref === "main" &&
      pr.head?.ref &&
      pr.head.ref !== RELEASE_BRANCH &&
      !pending
    )
      return;
    throw new Error(`expected a release commit at ${sha}`);
  }
  const files = check(run, sha, title);
  if (
    pr?.number !== Number(number) ||
    pr.title !== title ||
    pr.base?.ref !== "main" ||
    pr.head?.ref !== RELEASE_BRANCH ||
    pr.head?.repo?.full_name !== repo ||
    !SHA.test(pr.head?.sha) ||
    typeof pr.body !== "string"
  )
    throw new Error(
      `release commit ${sha} does not match release PR #${number}`,
    );
  const notes = section(pr.body).split("\n---\n")[0].trim();
  if (!notes || notes !== section(files.changelog))
    throw new Error(
      `CHANGELOG.md for ${titleVersion(title)} disagrees with PR #${number}'s release notes`,
    );
  if (tagging) {
    if (pr.merged !== true || pr.merge_commit_sha !== sha || !pending)
      throw new Error(`#${number} is not a pending release merged as ${sha}`);
    // A previous attempt can have created the tag before swapping the PR
    // label. A prefix lookup returns [] on absence, unlike a failed GET.
    const tag = `v${titleVersion(title)}`;
    const refs = JSON.parse(
      read(["api", `repos/${repo}/git/matching-refs/tags/${tag}`]),
    );
    if (!Array.isArray(refs) || refs.some((r) => typeof r?.ref !== "string"))
      throw new Error(`could not check existing tag ${tag}`);
    if (refs.some((r) => r.ref === `refs/tags/${tag}`))
      throw new Error(
        `tag ${tag} already exists, refusing to publish it again`,
      );
    return;
  }

  // With fetch-depth: 0 the release branch is present alongside the synthetic
  // squash. Use its immutable head, never origin/main or the moving PR ref.
  const head = pr.head.sha;
  if (run("show", "-s", "--format=%s", head).trim() !== title)
    throw new Error(
      `release head ${head} does not match PR #${number}'s title`,
    );
  const intended = filesAt(run, head);
  const problems = fileProblems(title, intended);
  if (problems.length) throw new Error(problems.join("; "));
  // A change on main may have corrected an older entry. Only the new
  // release section comes from this PR (see #4688).
  if (
    section(intended.changelog) !== section(files.changelog) ||
    intended.manifest !== files.manifest
  )
    throw new Error(`release files differ from PR #${number} head ${head}`);

  const parent = run("rev-parse", `${sha}^1`).trim();
  const generated = run("rev-parse", `${head}^1`).trim();
  if (run("merge-base", generated, parent).trim() !== generated)
    throw new Error(
      `release PR base ${generated} is not an ancestor of candidate base ${parent}`,
    );
  if (generated === parent) return;
  const changes = run(
    "log",
    "--first-parent",
    "--format=%H%x00%B",
    "-z",
    `${generated}..${parent}`,
  ).split("\0");
  const commits = [];
  for (let i = 0; i + 1 < changes.length; i += 2)
    commits.push({ sha: changes[i], message: changes[i + 1] });
  const missing = missingChanges(files.changelog, commits);
  if (missing.length)
    throw new Error(
      `stale release #${number} on ${parent}: ${missing.join("; ")}. Regenerate off-queue from main.`,
    );
}

export function verify(
  run: Git,
  read: Read,
  repo: string,
  head: string,
  base?: string,
) {
  if (!SHA.test(head) || run("rev-parse", "HEAD").trim() !== head)
    throw new Error("checkout is not the exact candidate commit");
  if (base === undefined) {
    verifyRelease(
      run,
      read,
      repo,
      head,
      run("show", "-s", "--format=%s", head).trim(),
      true,
    );
    return;
  }
  if (!SHA.test(base)) throw new Error("missing merge group base");
  // Check every squash, including a release inside a multi-PR group. Ordinary
  // code groups need no GitHub reads and cannot bypass a missing base.
  const chain = run(
    "rev-list",
    "--first-parent",
    "--reverse",
    `${base}..${head}`,
  )
    .trim()
    .split("\n");
  if (
    chain.at(-1) !== head ||
    run("rev-parse", `${chain[0]}^1`).trim() !== base
  )
    throw new Error("merge group does not descend from its declared base");
  for (const sha of chain) {
    const subject = run("show", "-s", "--format=%s", sha).trim();
    if (
      /^chore\(main\): release\b/.test(subject) ||
      run("diff", "--name-only", `${sha}^1`, sha, "--", MANIFEST).trim()
    )
      verifyRelease(run, read, repo, sha, subject, false);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { read } = ghReads(execWith());
    const { GITHUB_REPOSITORY, GITHUB_SHA, BASE_SHA, HEAD_SHA } = process.env;
    const group = process.argv[2] === "--merge-group";
    if (!GITHUB_REPOSITORY || !GITHUB_SHA || (group && HEAD_SHA !== GITHUB_SHA))
      throw new Error("missing or inconsistent GitHub event commit");
    verify(
      git,
      read,
      GITHUB_REPOSITORY,
      GITHUB_SHA,
      group ? (BASE_SHA ?? "") : undefined,
    );
    console.log(`release check passed at ${GITHUB_SHA}`);
  } catch (e) {
    console.error(`::error::${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
