// Run only the trusted default-branch copy on workflow_run. Reads may retry,
// but issue mutations are one-shot and only follow a complete classification.
import { pathToFileURL } from "node:url";
import { type Exec, execWith, ghReads, ghWrite, type Wait } from "./gh-read.ts";

const TITLE = "release-please failed";
const RED = new Set(["failure", "timed_out", "startup_failure"]);
type Issue = { number: number; title: string };
type Job = { name: string; conclusion: string | null };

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
  const { read } = ghReads(exec, wait);
  const issues: Issue[] = JSON.parse(
    read([
      "issue",
      "list",
      "--repo",
      REPO,
      "--state",
      "open",
      "--label",
      "blocker",
      "--limit",
      "100",
      "--json",
      "number,title",
    ]),
  );
  if (
    !Array.isArray(issues) ||
    issues.some(
      (i) => !Number.isSafeInteger(i?.number) || typeof i?.title !== "string",
    )
  )
    throw new Error("could not list the open blocker issues");
  const find = (title: string) => issues.find((i) => i.title === title)?.number;
  if (CONCLUSION === "success") {
    for (const title of [TITLE, `${TITLE} at ${SHA}`]) {
      const n = find(title);
      if (!n) continue;
      ghWrite(exec, [
        "issue",
        "close",
        String(n),
        "--repo",
        REPO,
        "--comment",
        `Green again: ${RUN} at ${SHA}`,
      ]);
      log(`Closed #${n}.`);
    }
    return;
  }

  if (
    !JOBS_URL?.startsWith(`https://api.github.com/repos/${REPO}/actions/runs/`)
  )
    throw new Error("could not identify the jobs URL");
  const { jobs, total_count }: { jobs: Job[]; total_count?: number } =
    JSON.parse(
      read([
        "api",
        `${JOBS_URL.slice("https://api.github.com/".length)}?per_page=100`,
      ]),
    );
  if (
    !Array.isArray(jobs) ||
    !jobs.some((j) => j?.name === "release-please") ||
    (total_count !== undefined && total_count !== jobs.length) ||
    jobs.some((j) => !j?.name || !j.conclusion)
  )
    throw new Error(`could not read the jobs of ${RUN}`);
  const other = jobs
    .filter(
      (j) =>
        j.name !== "release-please" &&
        (RED.has(j.conclusion ?? "") || j.conclusion === "cancelled"),
    )
    .map((j) => j.name)
    .join(", ");
  const title = other ? `${TITLE} at ${SHA}` : TITLE;
  const kind = other ? `a downstream job (${other})` : "the release-please job";
  const n = find(title);
  if (n) {
    ghWrite(exec, [
      "issue",
      "comment",
      String(n),
      "--repo",
      REPO,
      "--body",
      `Failed again (${CONCLUSION}, ${kind}): ${RUN} at ${SHA}`,
    ]);
    log(`Commented on #${n}.`);
    return;
  }
  const extra = other
    ? " A later job failed. A green rerun of this same commit closes this issue. A person may close it if a newer release replaced it."
    : "";
  const body = `The release-please workflow ended ${CONCLUSION} on main in ${REPO} (${kind} failed). Run: ${RUN} Commit: ${SHA} Conclusion: ${CONCLUSION}.${extra}`;
  log(
    ghWrite(exec, [
      "issue",
      "create",
      "--repo",
      REPO,
      "--title",
      title,
      "--label",
      "blocker",
      "--body",
      body,
    ]),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  report(process.env, execWith(), console.log);
