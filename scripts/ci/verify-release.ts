// After a release deploys: prod /healthz and the landing's oa-version meta must
// both show the released version, else open a `blocker` issue and fail.
// Read-only deploy step: --tag vX.Y.Z --health-url https://<prod or demo>/healthz
// Usage: node --experimental-strip-types scripts/ci/verify-release.ts --tag vX.Y.Z --repo owner/name [--demo-url URL] [--skip-prod] [--skip-landing]

import { pathToFileURL } from "node:url";
import { type Exec, execWith } from "./gh-read.ts";
import { httpError, readWithRetry } from "./provider-read.ts";
import { releaseBlockers } from "./release-blockers.ts";
import { cmpSemver } from "./release-versions.ts";

export type { Exec, ExecResult } from "./gh-read.ts";

type Destination = "prod" | "landing" | "demo";

const PROD = "https://artifacts.leourbina.com";
const DEMO = "https://demo.open-artifacts.com";
const SITE = "https://open-artifacts.com/";
const TIMEOUT_MS = 180_000;
const INTERVAL_MS = 10_000;

const SEMVER = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z]+(?:\\.[0-9A-Za-z]+)*)?";
const SEMVER_RE = new RegExp(`^${SEMVER}$`);
const TAG_RE = new RegExp(`^v${SEMVER}$`);
const NOT_LIVE_RE = new RegExp(`^Release v(${SEMVER}) not live(?::|$)`);

/** Remote text may only enter a message as a validated semver. */
const safeVersion = (v: unknown): string =>
  typeof v === "string" && SEMVER_RE.test(v) ? v : "no valid version";

type Deps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

/** The `oa-version` meta tag's content, whatever the attribute order. */
function metaVersion(html: string): string | null {
  let version: string | null = null;
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\sname\s*=\s*["']oa-version["']/i.test(tag)) continue;
    if (version !== null) return "";
    version = tag.match(/\scontent\s*=\s*["']([^"']*)["']/i)?.[1] ?? "";
  }
  return version;
}

type Problem = { message: string; stale?: boolean };

// Propagation of a valid older version can take minutes. A broken read gets
// only the short provider budget and never re-enters the propagation loop.
async function check(
  d: Deps,
  destination: Destination,
  url: string,
  want: string,
): Promise<Problem | undefined> {
  const landing = destination === "landing";
  const label = landing ? "landing" : `${destination} healthz`;
  let version: unknown;
  try {
    version = await readWithRetry(async (signal) => {
      const res = await d.fetch(url, {
        signal,
        redirect: "error",
        cache: "no-store",
      });
      if (res.status !== 200) throw httpError(res, label);
      if (landing) return metaVersion(await res.text());
      const data = (await res.json()) as {
        ok?: boolean;
        version?: unknown;
        errors?: unknown;
      };
      if (data?.ok !== true || "errors" in data) throw new Error("unhealthy");
      return data.version;
    }, d);
  } catch (e) {
    const status = (e as { status?: number })?.status;
    const failure = status
      ? `answered HTTP ${status}`
      : e instanceof SyntaxError
        ? "did not answer JSON"
        : "unreachable or unhealthy";
    return { message: `${label} ${failure}` };
  }
  if (version === want) return;
  if (landing && version === null)
    return { message: "landing has no oa-version meta tag" };
  const observed = safeVersion(version);
  const subject = landing ? "landing oa-version is" : `${label} reports`;
  return {
    message: `${subject} ${observed}, expected ${want}`,
    stale: SEMVER_RE.test(observed),
  };
}

/** Polls valid stale versions for up to 3 minutes. Skips yield no proof. */
export async function verifyRelease(
  o: Deps & {
    tag: string;
    demoUrl?: string;
    skipProd?: boolean;
    skipLanding?: boolean;
    timeoutMs?: number;
    intervalMs?: number;
  },
): Promise<{ ok: boolean; problems: string[]; verified: Destination[] }> {
  if (!TAG_RE.test(o.tag))
    throw new Error(`tag must look like vX.Y.Z, got ${JSON.stringify(o.tag)}`);
  const want = o.tag.slice(1);
  const checks: [Destination, string][] = [];
  if (!o.skipProd) checks.push(["prod", `${PROD}/healthz`]);
  if (!o.skipLanding) checks.push(["landing", SITE]);
  if (o.demoUrl) checks.push(["demo", `${o.demoUrl}/healthz`]);
  const start = o.now();
  const deadline = start + (o.timeoutMs ?? TIMEOUT_MS);
  const interval = o.intervalMs ?? INTERVAL_MS;
  const last = new Map<Destination, string>();
  const verified: Destination[] = [];
  let pending = checks;
  for (;;) {
    const next: typeof checks = [];
    for (const [destination, url] of pending) {
      const problem = await check(o, destination, url, want);
      if (problem) {
        last.set(destination, problem.message);
        if (problem.stale) next.push([destination, url]);
      } else {
        last.delete(destination);
        verified.push(destination);
      }
    }
    if (!next.length || o.now() + interval > deadline)
      return { ok: !last.size, problems: [...last.values()], verified };
    pending = next;
    await o.sleep(interval);
  }
}

// Legacy titles may contain more than one problem. Require positive proof
// for every named destination. Unrecognized or truncated text stays open.
const PROBLEM = new RegExp(
  `^(?:(?:prod|demo) healthz|landing) (?:unreachable(?: or unhealthy)?|answered HTTP [1-5][0-9]{2}|did not answer JSON|has no oa-version meta tag|(?:reports|oa-version is) (?:${SEMVER}|no valid version), expected ${SEMVER})$`,
);
function destinations(title: string): string[] {
  return title
    .slice(title.indexOf(": ") + 2)
    .split("; ")
    .map((p) => (PROBLEM.test(p) ? p.split(" ")[0] : "unknown"))
    .sort();
}

export async function reportNotLive(o: {
  exec: Exec;
  repo: string;
  tag: string;
  problems: string[];
}): Promise<void> {
  if (!TAG_RE.test(o.tag))
    throw new Error(`tag must look like vX.Y.Z, got ${JSON.stringify(o.tag)}`);
  const prefix = `Release ${o.tag} not live:`;
  const clean = (p: string) => p.replace(/[^\w .,;:()'-]/g, "?").slice(0, 200);
  const title = `${prefix} ${o.problems.map(clean).join("; ")}`;
  const body = [
    `${o.tag} was released, but the live checks do not show it:`,
    "",
    ...o.problems.map((p) => `- ${clean(p)}`),
  ].join("\n");
  const blockers = releaseBlockers(o.repo, o.exec);
  const same = blockers
    .list()
    .find(
      (i) =>
        i.title.startsWith(prefix) &&
        destinations(i.title).join() === destinations(title).join(),
    );
  if (same) blockers.comment(same.number, `Still not live:\n\n${body}`);
  else blockers.open(title, body);
}

export async function closeNotLive(o: {
  exec: Exec;
  repo: string;
  tag: string;
  verified: readonly Destination[];
}): Promise<number[]> {
  if (!TAG_RE.test(o.tag))
    throw new Error(`tag must look like vX.Y.Z, got ${JSON.stringify(o.tag)}`);
  if (!o.verified.length) return [];
  const blockers = releaseBlockers(o.repo, o.exec);
  const closed: number[] = [];
  const version = o.tag.slice(1);
  for (const i of blockers.list()) {
    const v = NOT_LIVE_RE.exec(i.title)?.[1];
    if (
      !v ||
      (v !== version &&
        (v.includes("-") ||
          version.includes("-") ||
          cmpSemver(v, version) >= 0))
    )
      continue;
    const targets = destinations(i.title);
    const covered = (d: string) => o.verified.some((t) => t === d);
    if (!targets.every(covered)) continue;
    // The old deduplication key was just the tag. A later reply could add
    // failures from destinations absent from the title.
    const reports = blockers.reports(i.number);
    if (!reports) continue;
    const replies = reports.flatMap((body) => {
      const [intro, ...problems] = body.split("\n- ");
      if (
        !intro.startsWith(`Still not live:\n\nv${v} was released`) ||
        !problems.length
      )
        return ["unknown"];
      return destinations(`reply: ${problems.join("; ")}`);
    });
    if (!replies.every(covered)) continue;
    blockers.close(
      i.number,
      `${o.tag} verified live on ${[...new Set([...targets, ...replies])].join(", ")}.`,
    );
    closed.push(i.number);
  }
  return closed;
}

// Only a successful deployment with an actual serving check can supersede an
// earlier alert. A held, skipped or failed job supplies no proof.
export function deployed(
  verified: Destination[],
  env: NodeJS.ProcessEnv,
): Destination[] {
  return verified.filter((d) => env[`DEPLOYED_${d.toUpperCase()}`] === "true");
}

const realExec = execWith();

async function main(argv: string[]) {
  const arg = (f: string) => {
    const i = argv.indexOf(f);
    return i > -1 ? argv[i + 1] : undefined;
  };
  const tag = arg("--tag");
  const repo = arg("--repo");
  const health = arg("--health-url");
  if (!tag || (!repo && !health)) {
    console.error(
      "usage: verify-release.ts --tag vX.Y.Z --repo owner/name [--demo-url URL] [--skip-prod] [--skip-landing]",
    );
    return 2;
  }
  const deps = {
    fetch,
    sleep: (ms: number) => new Promise<void>((res) => setTimeout(res, ms)),
    now: Date.now,
  };
  if (health) {
    if (health !== `${PROD}/healthz` && health !== `${DEMO}/healthz`)
      throw new Error("unexpected release host");
    const demo = health === `${DEMO}/healthz`;
    const r = await verifyRelease({
      ...deps,
      tag,
      skipProd: demo,
      skipLanding: true,
      demoUrl: demo ? DEMO : undefined,
    });
    if (!r.ok) throw new Error(r.problems.join("; "));
    console.log(`${health} serves ${tag}`);
    return 0;
  }
  if (!repo) return 2;
  const skipLanding = argv.includes("--skip-landing");
  if (skipLanding)
    console.log(
      "skipping the open-artifacts.com check: deploy-landing did not succeed (it reports that itself)",
    );
  const r = await verifyRelease({
    tag,
    demoUrl: arg("--demo-url"),
    skipProd: argv.includes("--skip-prod"),
    skipLanding,
    ...deps,
  });
  if (r.verified.length)
    console.log(`${tag} verified on ${r.verified.join(", ")}`);
  if (!r.ok) {
    for (const p of r.problems) console.error(`not live: ${p}`);
    await reportNotLive({ exec: realExec, repo, tag, problems: r.problems });
  }
  const closed = await closeNotLive({
    exec: realExec,
    repo,
    tag,
    verified: deployed(r.verified, process.env),
  });
  if (closed.length)
    console.log(`closed not-live issues: ${closed.join(", ")}`);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(String(e instanceof Error ? e.message : e));
      process.exit(1);
    },
  );
