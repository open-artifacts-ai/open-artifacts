// cloud #447: the public CI flaky tracker. The vitest fixture is an excerpt of
// run 45651408126 attempt 1, job test-shard (server); the Playwright one
// follows the list reporter's summary (lib/runner, generateSummaryMessage).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  BOT,
  bumpedBody,
  codeSpan,
  decide,
  type Exec,
  type Failure,
  inert,
  issueTitle,
  keyOf,
  LIST_MAX,
  loadRun,
  MAX_FILED_PER_RUN,
  markerBlock,
  newIssueBody,
  parseMarks,
  parsePlaywright,
  parseStore,
  parseVitest,
  pendingComment,
  progressComment,
  QUIET_DAYS,
  RECONCILE_CALLS,
  RECONCILE_LOGS,
  RECONCILE_MS,
  RERUN_DAYS,
  type Reconciled,
  type Recorded,
  type RunInfo,
  recentRuns,
  reconcile,
  reconcileLines,
  repoDir,
  type Sighting,
  STORE_MAX_COMMENTS,
  sleeper,
  storeBody,
  storeComments,
  summaryText,
  track,
  UNREADABLE_TRIES,
} from "./flaky-tracker.ts";

const E = "\u001b";
const VITEST_LOG = [
  "2026-11-25T16:10:09.0088001Z  RUN  v4.1.12 /home/runner/work/open-artifacts/open-artifacts/apps/server",
  "2026-11-25T16:16:01.8753635Z  ❯ test/comments.withdraw.test.ts (17 tests | 1 failed) 4080ms",
  "2026-11-25T16:16:01.8765054Z      × a partial failure is reported, and withdraw_ask with replacedBy finishes it 199ms",
  `2026-11-25T16:27:12.1775979Z ${E}[31m⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯${E}[39m`,
  `2026-11-25T16:27:12.1777909Z ${E}[41m${E}[1m FAIL ${E}[22m${E}[49m test/comments.withdraw.test.ts${E}[2m > ${E}[22mreplace${E}[2m > ${E}[22ma partial failure is reported, and withdraw_ask with replacedBy finishes it`,
  "2026-11-25T16:27:12.1784039Z TypeError: .toMatch() expects to receive a string, but got undefined",
  "2026-11-25T16:27:12.1978127Z  Test Files  1 failed | 334 passed (335)",
  // A second package of the same job (`pnpm -r test`), and a file that failed outside a test.
  "2026-11-25T16:33:51.1278257Z  RUN  v4.1.12 /home/runner/work/open-artifacts/open-artifacts/scripts/setup",
  "2026-11-25T16:33:58.1739952Z  FAIL  test/rebuild.test.ts [ test/rebuild.test.ts ]",
  "2026-11-25T16:34:05.1065418Z  RUN  v4.1.12 /__w/open-artifacts/open-artifacts/packages/ui",
  "2026-11-25T16:34:06.0000000Z  FAIL  |chromium| test/button.test.tsx > Button > focus ring",
].join("\n");

const PW_LOG = [
  "2026-11-25T16:33:38.0957120Z   ✘   2 e2e/doc-versions.spec.ts:87:3 › light 1280 › the doc's versions @smoke (3.0s)",
  "2026-11-25T16:34:00.0000000Z   2 failed",
  "2026-11-25T16:34:00.0000001Z     e2e/doc-versions.spec.ts:87:3 › light 1280 › the doc's versions @smoke ",
  "2026-11-25T16:34:00.0000002Z     [chromium] › e2e/real/share.spec.ts:12:1 › share › a link opens ",
  "2026-11-25T16:34:00.0000003Z   12 passed (23.6s)",
].join("\n");

describe("parseVitest", () => {
  it("names each FAIL line with its repo-relative file, per RUN root", () => {
    expect(parseVitest(VITEST_LOG)).toEqual([
      {
        suite: "vitest",
        id: "vitest:apps/server/test/comments.withdraw.test.ts:replace > a partial failure is reported, and withdraw_ask with replacedBy finishes it",
        title:
          "replace > a partial failure is reported, and withdraw_ask with replacedBy finishes it",
        file: "apps/server/test/comments.withdraw.test.ts",
      },
      {
        suite: "vitest",
        id: "vitest:scripts/setup/test/rebuild.test.ts:(file failed outside a test)",
        title: "(file failed outside a test)",
        file: "scripts/setup/test/rebuild.test.ts",
      },
      {
        suite: "vitest",
        id: "vitest:packages/ui/test/button.test.tsx:Button > focus ring",
        title: "Button > focus ring",
        file: "packages/ui/test/button.test.tsx",
      },
    ]);
  });

  it("finds nothing in a job that failed outside the tests", () => {
    expect(
      parseVitest(
        "2026-11-25T16:09:35Z ERR_PNPM_FETCH_503 GET https://registry.npmjs.org/x\n##[error]Process completed with exit code 1.",
      ),
    ).toEqual([]);
  });

  it("maps runner paths to repo-relative dirs", () => {
    expect(repoDir("/home/runner/work/open-artifacts/open-artifacts")).toBe("");
    expect(repoDir("/__w/r/r/apps/landing/")).toBe("apps/landing");
  });
});

describe("parsePlaywright", () => {
  it("names each test of the `N failed` list under apps/dashboard, with or without a project", () => {
    expect(parsePlaywright(PW_LOG).map((f) => [f.file, f.title])).toEqual([
      [
        "apps/dashboard/e2e/doc-versions.spec.ts",
        "light 1280 › the doc's versions @smoke",
      ],
      ["apps/dashboard/e2e/real/share.spec.ts", "share › a link opens"],
    ]);
  });
});

const REPO = "open-artifacts-ai/open-artifacts";
const SHA = "a".repeat(40);
const RUN: RunInfo = {
  repo: REPO,
  runId: 900,
  attempt: 2,
  sha: SHA,
  url: `https://github.com/${REPO}/actions/runs/900`,
};
const NOW = Date.parse("2026-11-26T12:00:00Z");
const F: Failure = {
  suite: "vitest",
  id: "vitest:apps/server/test/a.test.ts:x",
  title: "x",
  file: "apps/server/test/a.test.ts",
};
const S: Sighting = { at: "2026-11-26T10:00:00Z", run: 900, attempt: 1 };
const rec = (run: number, at: string, id = F.id): Recorded => ({
  key: keyOf(id),
  run,
  attempt: 1,
  at,
});
const issueBody = (seen: Sighting[], id = F.id) =>
  `hi\n\n${markerBlock([`key ${keyOf(id)}`, ...seen.map((s) => `seen ${s.at} ${s.run}/${s.attempt}`)])}`;

describe("the workflow", () => {
  const wf = parse(
    readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../.github/workflows/flaky-tracker.yml",
      ),
      "utf8",
    ),
  );

  it("serializes every tracker run in one concurrency group with no per-run part, queueing every pending run", () => {
    const jobs = Object.values(wf.jobs) as {
      concurrency?: {
        group: string;
        "cancel-in-progress": boolean;
        queue: string;
      };
    }[];
    expect(jobs).toHaveLength(1);
    expect(wf.concurrency).toBeUndefined();
    const c = jobs[0]?.concurrency;
    expect(c?.group).toBe("flaky-tracker");
    expect(c?.group).not.toContain("${{");
    // queue: max keeps up to 100 pending runs instead of only the newest; it
    // can't be combined with cancel-in-progress true.
    expect(c?.queue).toBe("max");
    expect(c?.["cancel-in-progress"]).toBe(false);
  });

  it("names the watched workflow by its file, never by workflow_run.name (the run-name)", () => {
    const text = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../.github/workflows/flaky-tracker.yml",
      ),
      "utf8",
    );
    // Only in comments: no expression or condition reads it.
    expect(text).not.toMatch(
      /\$\{\{[^}]*workflow_run\.name|workflow_run\.name\s*[!=]=/,
    );
    expect(JSON.stringify(wf.jobs)).not.toContain("workflow_run.name");
    expect(wf.jobs.track.if).toContain(
      "github.event.workflow_run.path == '.github/workflows/ci.yml'",
    );
  });

  it("counts runs from forks, but only ever runs this repo's default branch", () => {
    expect(wf.jobs.track.if).not.toContain("head_repository");
    const steps = wf.jobs.track.steps as {
      uses?: string;
      run?: string;
      with?: Record<string, unknown>;
    }[];
    // No ref or repository: on workflow_run that is the default branch, never
    // the run's head. Only scripts/ci, and no token left in the checkout.
    expect(
      steps.filter((s) => s.uses?.startsWith("actions/checkout@")),
    ).toEqual([
      {
        uses: expect.any(String),
        with: { "sparse-checkout": "scripts/ci", "persist-credentials": false },
      },
    ]);
    // A fork's values reach a script only through env, never an expression.
    for (const s of steps) if (s.run) expect(s.run).not.toContain("${{");
  });

  it("records only passing reruns and reconciles only daily or on dispatch", () => {
    expect(wf.on).toEqual({
      workflow_run: { workflows: ["CI"], types: ["completed"] },
      schedule: [{ cron: "15 4 * * *" }],
      workflow_dispatch: {
        inputs: {
          full_sweep: {
            type: "boolean",
            default: false,
            description: expect.any(String),
          },
        },
      },
    });
    expect(wf.jobs.track.if.trim()).toBe(
      "github.repository == 'open-artifacts-ai/open-artifacts' && github.ref == 'refs/heads/main' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || (github.event_name == 'workflow_run' && github.event.workflow_run.path == '.github/workflows/ci.yml' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.run_attempt > 1))",
    );
    const steps = wf.jobs.track.steps as {
      if?: string;
      run?: string;
      env?: Record<string, string>;
    }[];
    expect(steps.find((s) => s.run?.includes("--run-id"))?.if).toBe(
      "github.event_name == 'workflow_run'",
    );
    const recon = steps.find((s) => s.run?.includes("--reconcile"));
    expect(recon?.if).toBe(
      "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
    );
    expect(recon?.env?.FULL_SWEEP).toContain(
      "github.event_name == 'workflow_dispatch' && inputs.full_sweep",
    );
    expect(recon?.run).toContain("--full");
  });
});

describe("decide", () => {
  it("records a first sighting and opens nothing", () => {
    expect(decide({ f: F, sighting: S, recorded: [], open: [] }).kind).toBe(
      "record",
    );
  });

  it("opens an issue on the second run within 7 days, with both runs", () => {
    const a = decide({
      f: F,
      sighting: S,
      recorded: [rec(800, "2026-11-22T00:00:00Z")],
      open: [],
    });
    expect(a.kind).toBe("create");
    expect(a.kind === "create" && a.seen.map((s) => s.run)).toEqual([800, 900]);
  });

  it("does not count a sighting older than 7 days, another test, or the same run twice", () => {
    for (const r of [
      rec(700, "2026-11-18T00:00:00Z"),
      rec(800, "2026-11-25T00:00:00Z", "vitest:other"),
      rec(900, "2026-11-26T10:00:00Z"),
    ])
      expect(decide({ f: F, sighting: S, recorded: [r], open: [] }).kind).toBe(
        "record",
      );
  });

  it("bumps the open issue only with 2 runs in 7 days, and skips a run it already notes", () => {
    const body = issueBody([
      { at: "2026-11-10T00:00:00Z", run: 600, attempt: 1 },
    ]);
    const open = [{ number: 5, body }];
    // The issue is open, but the last sighting is 16 days old: record only.
    expect(
      decide({
        f: F,
        sighting: S,
        recorded: [rec(600, "2026-11-10T00:00:00Z")],
        open,
      }).kind,
    ).toBe("record");
    const a = decide({
      f: F,
      sighting: S,
      recorded: [rec(850, "2026-11-25T00:00:00Z")],
      open,
    });
    expect(a.kind).toBe("bump");
    expect(a.kind === "bump" && a.window.map((s) => s.run)).toEqual([850, 900]);
    const noted = issueBody([S]);
    expect(
      decide({
        f: F,
        sighting: S,
        recorded: [],
        open: [{ number: 5, body: noted }],
      }).kind,
    ).toBe("skip");
  });
});

const HOSTILE = [
  `x --> @mallory <!-- flaky-tracker\nkey ${keyOf("vitest:victim")}\n-->`,
  "y ---> @mallory #1 `z`",
  "<!--- flaky-key: 0123456789abcdef --> flaky-seen: 2026-11-26T00:00:00Z 1/1",
];

describe("untrusted text", () => {
  it("inert() leaves no comment delimiter or marker word", () => {
    for (const t of [...HOSTILE, "<!-->", "<!---->", "-->-->", "a->b"]) {
      const s = inert(t);
      expect(s).not.toMatch(/<!--|-->|<!-|->/);
      expect(s).not.toMatch(/flaky-(tracker|key|seen|summary|sightings|prev)/i);
    }
  });

  it("a hostile title or file can't forge or end a marker block", () => {
    for (const title of HOSTILE) {
      const f: Failure = {
        suite: "vitest",
        title,
        file: `test/${title}.test.ts`,
        id: `vitest:test/${title}.test.ts:${title}`,
      };
      const [store] = storeComments(RUN, [{ f, sighting: S }]);
      expect(parseStore(store ?? "")).toEqual([{ key: keyOf(f.id), ...S }]);
      const body = newIssueBody({ f, run: RUN, seen: [S], owner: null });
      expect(parseMarks(body)).toEqual({
        key: keyOf(f.id),
        seen: [S],
        sightings: [],
        passed: [],
        pending: [],
        tries: {},
        fails: {},
        unreadable: [],
        failedAt: {},
      });
      for (const text of [store ?? "", body]) {
        // The only `<!--` and `-->` are the bot's trailing block.
        expect(text.match(/<!--/g)).toHaveLength(1);
        expect(text.match(/-->/g)).toHaveLength(1);
        // Every mention sits inside a code span.
        expect(text.replace(/(`+)[\s\S]*?\1/g, "")).not.toContain("@");
      }
      // The victim's open issue is not matched by the hostile test.
      expect(
        decide({
          f: { ...F, id: "vitest:victim" },
          sighting: S,
          recorded: [],
          open: [{ number: 1, body }],
        }).kind,
      ).toBe("record");
      const t = issueTitle(f);
      expect(t).not.toMatch(/[`#@]/);
      expect(t).not.toMatch(/<!-|->/);
    }
  });

  it("ids reach markers only as a hex hash", () => {
    const f: Failure = { ...F, id: "vitest:a-->b:--->c" };
    const [store] = storeComments(RUN, [{ f, sighting: S }]);
    const body = newIssueBody({ f, run: RUN, seen: [S], owner: null });
    for (const text of [store ?? "", body]) {
      const block = text.slice(text.lastIndexOf("<!-- flaky-tracker"));
      expect(block).not.toContain("a--");
      expect(block.slice(0, -3)).not.toContain(">");
      expect(block).toContain(keyOf(f.id));
    }
    expect(keyOf(f.id)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("a marker block that is not trailing is ignored", () => {
    const block = markerBlock([`key ${keyOf(F.id)}`]);
    expect(parseMarks(`${block}\nmore text`).key).toBeUndefined();
    expect(parseMarks(`text\n${block}\n`).key).toBe(keyOf(F.id));
  });

  it("keeps titles inert in the store's text", () => {
    const [c] = storeComments(RUN, [
      { f: { ...F, title: "@someone #12 `x`" }, sighting: S },
    ]);
    expect(c).toContain(codeSpan("@someone #12 `x`"));
    expect(codeSpan("a `b`")).toBe("`` a `b` ``");
  });

  it("splits a large run's store lines under the comment limit", () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({
      f: { ...F, id: `${F.id}${i}`, title: "t".repeat(600) },
      sighting: S,
    }));
    const cs = storeComments(RUN, rows);
    expect(cs.length).toBeGreaterThan(1);
    for (const c of cs) expect(c.length).toBeLessThan(65536);
    expect(cs.flatMap(parseStore)).toHaveLength(400);
    // Only the last part marks the run, and none when marksRun is false.
    expect(cs.map((c) => parseMarks(c).passed.length)).toEqual([
      ...cs.slice(1).map(() => 0),
      1,
    ]);
    expect(
      storeComments(RUN, rows, false).flatMap((c) => parseMarks(c).passed),
    ).toEqual([]);
  });
});

describe("bumpedBody", () => {
  it("replaces only the trailing block", () => {
    const b = bumpedBody(issueBody([S]), keyOf(F.id), [S, { ...S, run: 901 }]);
    expect(b.startsWith("hi\n")).toBe(true);
    expect(parseMarks(b).seen.map((s) => s.run)).toEqual([900, 901]);
    expect(b.match(/<!--/g)).toHaveLength(1);
  });
});

type FakeIssue = {
  number: number;
  body: string;
  label: string;
  login?: string;
  comments?: number;
  created_at?: string;
  closed?: boolean;
};

type Listed = {
  id: number;
  run_attempt: number;
  conclusion: string;
  created_at: string;
  updated_at: string;
};
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
/** A CI run that passed on `attempt`, created and last updated so long before NOW. */
const rerun = (
  id: number,
  o: { attempt?: number; created?: number; updated?: number } = {},
): Listed => ({
  id,
  run_attempt: o.attempt ?? 2,
  conclusion: "success",
  created_at: iso(NOW - (o.created ?? DAY)),
  updated_at: iso(NOW - (o.updated ?? HOUR)),
});
/**
 * The runs API's list-workflow-runs, as GitHub answers it: the runs created
 * in the query's range (both ends included), newest first, the full
 * total_count, but only the first LIST_MAX of them reachable by page.
 */
function listPage(runs: Listed[], path: string): string {
  const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
  const [a, b] = (q.get("created") ?? "").split("..");
  if (!a || !b) throw new Error(`no created range in ${path}`);
  const per = Number(q.get("per_page"));
  const page = Number(q.get("page"));
  const hit = runs
    .filter(
      (r) =>
        r.created_at >= a &&
        r.created_at <= b &&
        (q.get("status") !== "success" || r.conclusion === "success"),
    )
    .sort((x, y) => y.created_at.localeCompare(x.created_at));
  const reachable = hit.slice(0, LIST_MAX);
  return JSON.stringify({
    total_count: hit.length,
    workflow_runs: reachable.slice((page - 1) * per, page * per),
  });
}
/** The created ranges the reconcile listed, in order, once per range. */
const ranges = (calls: string[][]) => [
  ...new Set(
    calls
      .map((c) => c.find((a) => a.includes("/actions/workflows/")) ?? "")
      .filter(Boolean)
      .map((p) =>
        new URLSearchParams(p.slice(p.indexOf("?") + 1)).get("created"),
      ),
  ),
];

/** A fake GitHub: one failed attempt with the given job log, then the issue API. */
function fakeGh(o: {
  log: string;
  jobConclusion?: string;
  attemptConclusion?: string;
  /** The runs of ci.yml the runs API holds, for the reconcile's listing. */
  runs?: Listed[];
  headRepo?: string;
  /** When each comment was last updated (GitHub's `since` reads by it); none: always read. */
  storeComments?: { user: string; body: string; issue?: number; at?: number }[];
  issues?: FakeIssue[];
  /** How many `flaky` issue creates fail before they work again. */
  failCreates?: number;
  /** When each run's failed test job completed, by run id. */
  jobAt?: Record<number, number>;
  /** The repo's labels; by default both of the tracker's. */
  labels?: string[];
}) {
  const labels = new Set(o.labels ?? ["flaky", "flaky-sightings"]);
  let failCreates = o.failCreates ?? 0;
  /** The fake clock: a comment written now is updated at clock.now. */
  const clock = { now: NOW };
  const calls: string[][] = [];
  const created: { title: string; body: string; label: string }[] = [];
  const comments: { n: string; body: string }[] = [];
  /** The reconcile's pending lists, kept apart from the other comments. */
  const pendings: { n: string; body: string }[] = [];
  const store = (o.storeComments ?? []).map((c) => ({
    issue: c.issue ?? 1,
    ...c,
  }));
  const issues: FakeIssue[] = (o.issues ?? []).map((i) => ({
    login: "app/github-actions",
    created_at: "2026-11-01T00:00:00Z",
    ...i,
  }));
  const val = (args: string[], k: string) => args[args.indexOf(k) + 1] ?? "";
  const exec: Exec = (_cmd, args) => {
    calls.push(args);
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    if (args[0] === "api") {
      if (/\/actions\/workflows\/ci\.yml\/runs\?/.test(path))
        return ok(listPage(o.runs ?? [], path));
      if (/\/attempts\/2$/.test(path))
        return ok(
          JSON.stringify({
            conclusion: "success",
            head_sha: SHA,
            head_repository: { full_name: o.headRepo ?? REPO },
          }),
        );
      if (/\/attempts\/1$/.test(path))
        return ok(
          JSON.stringify({
            conclusion: o.attemptConclusion ?? "failure",
            head_sha: SHA,
          }),
        );
      const jm = /\/runs\/(\d+)\/attempts\/1\/jobs/.exec(path);
      if (jm) {
        const at = o.jobAt?.[Number(jm[1])];
        return ok(
          JSON.stringify({
            jobs: [
              {
                id: 1,
                name: "test-shard (server)",
                conclusion: o.jobConclusion ?? "failure",
                completed_at:
                  at === undefined
                    ? "2026-11-26T10:00:00.123Z"
                    : new Date(at).toISOString(),
              },
              {
                id: 2,
                name: "test",
                conclusion: "failure",
                completed_at: null,
              },
              {
                id: 3,
                name: "lint",
                conclusion: "cancelled",
                completed_at: null,
              },
            ],
          }),
        );
      }
      if (path.endsWith("/jobs/1/logs")) return ok(o.log);
      if (path.endsWith("/jobs/2/logs"))
        return ok("##[error]Process completed with exit code 1.");
      if (path.endsWith("/jobs/3/logs")) return ok(o.log);
      const cm = /\/issues\/(\d+)\/comments/.exec(path);
      if (cm) {
        const since = new URLSearchParams(
          path.slice(path.indexOf("?") + 1),
        ).get("since");
        const from = since ? Date.parse(since) : -Infinity;
        return ok(
          store
            .filter(
              (c) =>
                c.user === BOT &&
                c.issue === Number(cm[1]) &&
                (c.at === undefined || c.at >= from),
            )
            .map((c) => JSON.stringify(c.body))
            .join("\n"),
        );
      }
      const im = /\/issues\/(\d+)$/.exec(path);
      if (im) {
        const i = issues.find((x) => x.number === Number(im[1]));
        if (!i) return { code: 1, stdout: "", stderr: "HTTP 404" };
        return ok(
          JSON.stringify({
            number: i.number,
            body: i.body,
            created_at: i.created_at,
            comments:
              i.comments ?? store.filter((c) => c.issue === i.number).length,
            user: { login: i.login === "app/github-actions" ? BOT : i.login },
          }),
        );
      }
      if (path.includes("/commits?"))
        return ok(JSON.stringify([{ author: { login: "dev1" } }]));
      if (path.includes("/assignees/")) return ok("");
    }
    // As gh does: no match prints nothing, not `[]`.
    if (args[0] === "label" && args[1] === "list") {
      const hit = [...labels].filter((l) => l.includes(val(args, "--search")));
      return ok(
        hit.length ? JSON.stringify(hit.map((name) => ({ name }))) : "",
      );
    }
    if (args[0] === "label" && args[1] === "create") {
      labels.add(args[2] ?? "");
      return ok("");
    }
    if (args[0] === "issue" && args[1] === "list") {
      const label = val(args, "--label");
      return ok(
        JSON.stringify(
          issues
            .filter((i) => i.label === label && !i.closed)
            .map((i) => ({
              number: i.number,
              body: i.body,
              author: { login: i.login },
            })),
        ),
      );
    }
    if (args[0] === "issue" && args[1] === "create") {
      // As GitHub does: an issue can't take a label the repo doesn't have.
      if (!labels.has(val(args, "--label")))
        return {
          code: 1,
          stdout: "",
          stderr: `could not add label: '${val(args, "--label")}' not found`,
        };
      if (val(args, "--label") === "flaky" && failCreates > 0) {
        failCreates--;
        return { code: 1, stdout: "", stderr: "HTTP 422: Validation Failed" };
      }
      const c = {
        title: val(args, "--title"),
        body: val(args, "--body"),
        label: val(args, "--label"),
      };
      created.push(c);
      issues.push({
        number: 100 + issues.length,
        body: c.body,
        label: c.label,
        login: "app/github-actions",
        created_at: "2026-11-26T11:00:00Z",
      });
      return ok("");
    }
    if (args[0] === "issue" && args[1] === "comment") {
      const c = { n: args[2] as string, body: val(args, "--body") };
      (parseMarks(c.body).pendingAt ? pendings : comments).push(c);
      store.push({
        issue: Number(args[2]),
        user: BOT,
        body: val(args, "--body"),
        at: clock.now,
      });
      return ok("");
    }
    if (args[0] === "issue" && args[1] === "edit") {
      const i = issues.find((x) => String(x.number) === args[2]);
      if (i) i.body = val(args, "--body");
      return ok("");
    }
    if (args[0] === "issue" && args[1] === "close") {
      const i = issues.find((x) => String(x.number) === args[2]);
      if (i) i.closed = true;
      comments.push({ n: args[2] as string, body: val(args, "--comment") });
      return ok("");
    }
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  return { exec, calls, created, comments, pendings, issues, clock };
}

const ONE_FAIL = VITEST_LOG.split("\n").slice(0, 7).join("\n");
const ONE = parseVitest(ONE_FAIL)[0] as Failure;
const ID = ONE.id;
const STORE: FakeIssue = {
  number: 1,
  body: storeBody(),
  label: "flaky-sightings",
};
const priorStore = (run: number, at: string, f = ONE) =>
  storeComments({ ...RUN, runId: run }, [
    { f, sighting: { at, run, attempt: 1 } },
  ])[0] as string;

describe("loadRun", () => {
  const exec =
    (o: object): Exec =>
    () => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
  it("reads the passing attempt", () => {
    expect(
      loadRun(
        exec({
          conclusion: "success",
          head_sha: SHA,
          head_repository: { full_name: REPO },
        }),
        REPO,
        900,
        2,
      ),
    ).toEqual(RUN);
  });
  it("reads a fork PR's run the same way", () => {
    expect(
      loadRun(
        exec({
          conclusion: "success",
          head_sha: SHA,
          head_repository: { full_name: "mallory/open-artifacts" },
        }),
        REPO,
        900,
        2,
      ),
    ).toEqual(RUN);
  });
  it("refuses a head sha that is not a full sha", () => {
    expect(() =>
      loadRun(
        exec({ conclusion: "success", head_sha: "main; $(x)" }),
        REPO,
        900,
        2,
      ),
    ).toThrow("bad head sha");
  });
});

describe("summaryText", () => {
  it("keeps a fork's test names plain text in the step summary", () => {
    const id = "vitest:a.test.ts:x ```` ![p](https://x.example) <!-- y";
    const out = summaryText(["Flaky tracker:", `  record ${id}`]);
    const lines = out.split("\n");
    // A fence longer than the name's longest backtick run (4) opens and
    // closes it, so nothing inside renders as markdown.
    expect(lines[0]).toBe("`````");
    expect(lines.at(-2)).toBe("`````");
    expect(out).not.toContain("<!--");
    expect(out).toContain("![p](https://x.example)");
  });
});

describe("track", () => {
  sleeper.sleep = () => {};

  it("first sighting: makes the store, records the test, files no flaky issue", () => {
    const g = fakeGh({ log: ONE_FAIL });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(g.created.map((c) => c.label)).toEqual(["flaky-sightings"]);
    expect(g.comments).toHaveLength(1);
    expect(parseStore(g.comments[0]?.body ?? "")).toEqual([
      { key: keyOf(ID), run: 900, attempt: 1, at: "2026-11-26T10:00:00Z" },
    ]);
    expect(r.done).toEqual([{ action: "record", id: ID }]);
    expect(r.notes).toEqual(["attempt 1: job test failed outside the tests"]);
  });

  it("a timed-out job counts like a failed one", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      jobConclusion: "timed_out",
      attemptConclusion: "timed_out",
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(r.done).toEqual([{ action: "record", id: ID }]);
    // The cancelled job (same log) is not read.
    expect(g.calls.some((c) => c.at(-1)?.endsWith("/jobs/3/logs"))).toBe(false);
  });

  it("second run in 7 days: opens one flaky issue with both run links, owner assigned", () => {
    const prior = priorStore(800, "2026-11-24T09:00:00Z");
    const g = fakeGh({
      log: ONE_FAIL,
      issues: [STORE],
      storeComments: [
        { user: BOT, body: prior },
        // Anyone can comment on a public issue: never counted.
        { user: "mallory", body: prior.replace("800/1", "801/1") },
      ],
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(r.done).toEqual([{ action: "create", id: ID }]);
    const issue = g.created[0];
    expect(issue?.label).toBe("flaky");
    expect(parseMarks(issue?.body ?? "").key).toBe(keyOf(ID));
    expect(issue?.body).toContain(
      `https://github.com/${REPO}/actions/runs/800/attempts/1`,
    );
    expect(issue?.body).toContain(
      `https://github.com/${REPO}/actions/runs/900/attempts/1`,
    );
    expect(issue?.body).toContain("dev1 (assigned)");
    expect(
      g.calls.some(
        (c) =>
          c[1] === "create" && c.includes("--assignee") && c.includes("dev1"),
      ),
    ).toBe(true);
    expect(g.calls.find((c) => c.includes("--jq"))?.at(-1)).toContain(
      `select(.user.login == "${BOT}")`,
    );

    // The tracker rerun for the same event changes nothing.
    const before = g.calls.filter(
      (c) => c[0] === "issue" && c[1] !== "list",
    ).length;
    const again = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(again.done).toEqual([
      { action: "skip", id: ID, issue: expect.any(Number) },
    ]);
    expect(
      g.calls.filter((c) => c[0] === "issue" && c[1] !== "list").length,
    ).toBe(before);
    // The sightings, then the run marker once the issue was filed.
    expect(
      g.comments.map((c) => [
        parseStore(c.body).length,
        parseMarks(c.body).passed,
      ]),
    ).toEqual([
      [1, []],
      [0, ["900/2"]],
    ]);
  });

  it("a failed issue create leaves the run unmarked, so the next reconcile files it", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900)],
      issues: [STORE],
      storeComments: [
        { user: BOT, body: priorStore(800, "2026-11-24T09:00:00Z") },
      ],
      failCreates: 1,
    });
    expect(() => track({ exec: g.exec, run: RUN, nowMs: NOW })).toThrow(
      /issue create/,
    );
    // The sighting is kept, with no run marker.
    expect(
      g.comments.map((c) => [
        parseStore(c.body).length,
        parseMarks(c.body).passed,
      ]),
    ).toEqual([[1, []]]);
    const [r] = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r?.result).toBe("tracked");
    expect(r?.done).toEqual([{ action: "create", id: ID }]);
    expect(g.created.filter((c) => c.label === "flaky")).toHaveLength(1);
    // Nothing stored twice; the run marked once the filing worked.
    expect(
      g.comments.map((c) => [
        parseStore(c.body).length,
        parseMarks(c.body).passed,
      ]),
    ).toEqual([
      [1, []],
      [0, ["900/2"]],
    ]);
    expect(
      reconcile({ exec: g.exec, repo: REPO, nowMs: NOW }).map((x) => x.result),
    ).toEqual(["recorded already"]);
  });

  it("bumps the open issue with the run links when seen twice in 7 days", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      issues: [
        STORE,
        {
          number: 7,
          label: "flaky",
          body: issueBody(
            [{ at: "2026-11-24T09:00:00Z", run: 800, attempt: 1 }],
            ID,
          ),
        },
      ],
      storeComments: [
        { user: BOT, body: priorStore(800, "2026-11-24T09:00:00Z") },
      ],
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(r.done).toContainEqual({ action: "bump", id: ID, issue: 7 });
    const bump = g.comments.find((c) => c.n === "7");
    expect(bump?.body).toContain("/actions/runs/900/attempts/1");
    expect(bump?.body).toContain("/actions/runs/800/attempts/1");
    expect(bump?.body).toContain("failed in 2 runs within 7 days");
    const seen = parseMarks(g.issues.find((i) => i.number === 7)?.body ?? "");
    expect(seen.seen.map((s) => s.run)).toEqual([800, 900]);
  });

  it("an open issue whose last sighting is past the window is not bumped", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      issues: [
        STORE,
        {
          number: 7,
          label: "flaky",
          body: issueBody(
            [{ at: "2026-11-10T09:00:00Z", run: 600, attempt: 1 }],
            ID,
          ),
        },
      ],
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(r.done).toEqual([{ action: "record", id: ID }]);
    expect(g.comments.map((c) => c.n)).toEqual(["1"]);
  });

  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...ONE,
      title: `case ${i}`,
      file: `test/t${i}.test.ts`,
      id: `vitest:test/t${i}.test.ts:case ${i}`,
    }));
  const log = (fs: Failure[]) =>
    fs.map((f) => ` FAIL  ${f.file} > ${f.title}`).join("\n");

  it(`more than ${MAX_FILED_PER_RUN} first sightings: all recorded, nothing filed`, () => {
    const g = fakeGh({
      log: log(many(MAX_FILED_PER_RUN + 3)),
      issues: [STORE],
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(r.done.every((d) => d.action === "record")).toBe(true);
    expect(g.created).toEqual([]);
    expect(g.comments.flatMap((c) => parseStore(c.body))).toHaveLength(
      MAX_FILED_PER_RUN + 3,
    );
  });

  it(`more than ${MAX_FILED_PER_RUN} tests to file: all recorded, one summary instead`, () => {
    const fs = many(MAX_FILED_PER_RUN + 3);
    // Six were seen before; two are first sightings.
    const seenBefore = fs.slice(0, MAX_FILED_PER_RUN + 1);
    const g = fakeGh({
      log: log(fs),
      issues: [STORE],
      storeComments: seenBefore.map((f) => ({
        user: BOT,
        body: priorStore(800, "2026-11-24T09:00:00Z", f),
      })),
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(g.comments.flatMap((c) => parseStore(c.body))).toHaveLength(
      fs.length,
    );
    expect(r.done.filter((d) => d.action === "record")).toHaveLength(2);
    expect(r.done).toContainEqual({ action: "summary", id: "summary:900" });
    expect(g.created).toHaveLength(1);
    const body = g.created[0]?.body ?? "";
    expect(parseMarks(body).summary).toBe(900);
    expect(body).toContain("/actions/runs/800/attempts/1");
    expect(body).not.toContain("case 7");
    // A rerun skips the summary it filed.
    const again = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(again.done).toContainEqual({
      action: "skip",
      id: "summary:900",
      issue: expect.any(Number),
    });
    expect(g.created).toHaveLength(1);
  });

  it(`${MAX_FILED_PER_RUN} tests to file: each filed on its own`, () => {
    const fs = many(MAX_FILED_PER_RUN + 3);
    const g = fakeGh({
      log: log(fs),
      issues: [STORE],
      storeComments: fs.slice(0, MAX_FILED_PER_RUN).map((f) => ({
        user: BOT,
        body: priorStore(800, "2026-11-24T09:00:00Z", f),
      })),
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(r.done.filter((d) => d.action === "create")).toHaveLength(
      MAX_FILED_PER_RUN,
    );
    expect(g.created).toHaveLength(MAX_FILED_PER_RUN);
  });

  it(`a store past ${STORE_MAX_COMMENTS} comments is closed and continued, and both are read`, () => {
    const g = fakeGh({
      log: ONE_FAIL,
      issues: [{ ...STORE, comments: STORE_MAX_COMMENTS + 1 }],
      storeComments: [
        { user: BOT, body: priorStore(800, "2026-11-24T09:00:00Z") },
      ],
    });
    const r = track({ exec: g.exec, run: RUN, nowMs: NOW });
    const next = g.issues.find(
      (i) => i.label === "flaky-sightings" && i.number !== 1,
    );
    expect(parseMarks(next?.body ?? "").prev).toBe(1);
    expect(g.issues.find((i) => i.number === 1)?.closed).toBe(true);
    expect(g.comments.find((c) => c.n === "1")?.body).toContain(
      `#${next?.number}`,
    );
    // This run's line, then its run marker after the filing, went to the new
    // store; the old one's sighting counted.
    expect(
      g.comments
        .filter((c) => c.n === String(next?.number))
        .map((c) => [parseStore(c.body).length, parseMarks(c.body).passed]),
    ).toEqual([
      [1, []],
      [0, ["900/2"]],
    ]);
    expect(r.done).toEqual([{ action: "create", id: ID }]);
  });

  it("a store comment names the run's passing attempt", () => {
    const g = fakeGh({ log: ONE_FAIL });
    track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(parseMarks(g.comments[0]?.body ?? "").passed).toEqual(["900/2"]);
  });

  it("a failure outside the tests files nothing, and marks the run handled so it is not read again", () => {
    const g = fakeGh({ log: "##[error]Process completed with exit code 1." });
    expect(track({ exec: g.exec, run: RUN, nowMs: NOW }).done).toEqual([]);
    expect(g.created.map((c) => c.label)).toEqual(["flaky-sightings"]);
    expect(g.comments).toHaveLength(1);
    const body = g.comments[0]?.body ?? "";
    expect(parseStore(body)).toEqual([]);
    expect(parseMarks(body).passed).toEqual(["900/2"]);
    // A tracker rerun for the same event finds the mark and writes nothing.
    track({ exec: g.exec, run: RUN, nowMs: NOW });
    expect(g.comments).toHaveLength(1);
  });
});

describe("reconcile", () => {
  sleeper.sleep = () => {};
  const writes = (g: ReturnType<typeof fakeGh>) =>
    g.calls.filter((c) => c[0] === "issue" && c[1] !== "list").length;

  it("lists passing reruns created in the last 60 days and 26 hours, forks' too, in small reads", () => {
    const g = fakeGh({ log: ONE_FAIL });
    expect(reconcile({ exec: g.exec, repo: REPO, nowMs: NOW })).toEqual([]);
    const list = g.calls.filter((c) =>
      c.some((a) => a.includes("/actions/workflows/ci.yml/runs?")),
    );
    expect(list).toHaveLength(1);
    const path = list[0]?.find((a) => a.startsWith("repos/")) ?? "";
    expect(path).toContain("status=success");
    expect(path).toContain("per_page=100&page=1");
    // Created in the last 60 days and 26 hours: a rerun up to 30 days after
    // creation, up to 30 quiet days after it, and 26 hours of slack.
    expect(RERUN_DAYS).toBe(30);
    expect(decodeURIComponent(path)).toContain(
      "created=2026-09-26T10:00:00Z..2026-11-26T12:00:00Z",
    );
    const jq = list[0]?.[list[0].indexOf("--jq") + 1] ?? "";
    expect(jq).toContain("total_count");
    expect(jq).not.toContain("head_repository");
    expect(g.pendings).toHaveLength(1);
    expect(parseMarks(g.pendings[0]?.body ?? "").pendingAt).toBe(
      "2026-11-26T12:00:00Z",
    );
  });

  it("advances an empty scan's checkpoint and honors a manual full sweep", () => {
    const g = fakeGh({ log: ONE_FAIL });
    for (const [days, full] of [
      [0, false],
      [1, false],
      [2, false],
      [3, true],
    ] as const) {
      g.clock.now = NOW + days * DAY;
      reconcile({ exec: g.exec, repo: REPO, nowMs: g.clock.now, full });
    }
    expect(ranges(g.calls)).toEqual([
      "2026-09-26T10:00:00Z..2026-11-26T12:00:00Z",
      "2026-11-25T10:00:00Z..2026-11-27T12:00:00Z",
      "2026-11-26T10:00:00Z..2026-11-28T12:00:00Z",
      "2026-09-29T10:00:00Z..2026-11-29T12:00:00Z",
    ]);
  });

  it("retries saved runs outside the incremental listing", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900, { created: 5 * DAY })],
      issues: [STORE],
      storeComments: [
        { user: BOT, body: pendingComment(["900/2"], NOW - DAY) },
      ],
    });
    const results = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(ranges(g.calls)).toEqual([
      "2026-11-24T10:00:00Z..2026-11-26T12:00:00Z",
    ]);
    expect(results.map((r) => [r.runId, r.result])).toEqual([[900, "tracked"]]);
  });

  it("finds every run created in the range that passed on a rerun, however long ago it passed", () => {
    const runs = [
      // Created 4 days ago, passed on attempt 3 two hours ago.
      rerun(901, { attempt: 3, created: 4 * DAY, updated: 2 * HOUR }),
      // Created 25 days ago: still inside GitHub's 30-day rerun period.
      rerun(902, { created: 25 * DAY, updated: 3 * HOUR }),
      // Created 61 days and 3 hours ago: past 60 days plus 26 hours.
      rerun(903, { created: 61 * DAY + 3 * HOUR, updated: 3 * HOUR }),
      // Updated 27 hours ago: still listed, as no update window applies.
      rerun(904, { created: 2 * DAY, updated: 27 * HOUR }),
      // Passed on its first attempt: nothing to track.
      rerun(905, { attempt: 1, created: 2 * DAY }),
    ];
    const g = fakeGh({ log: ONE_FAIL, runs });
    expect(recentRuns(g.exec, REPO, NOW)).toEqual([
      { runId: 901, attempt: 3 },
      { runId: 902, attempt: 2 },
      { runId: 904, attempt: 2 },
    ]);
  });

  it("finds a legal rerun that passed 29d 23h 55m after creation, scanned 10 minutes later", () => {
    const MIN = 60 * 1000;
    const late = rerun(901, {
      attempt: 3,
      created: 10 * MIN + 29 * DAY + 23 * HOUR + 55 * MIN,
      updated: 10 * MIN,
    });
    const g = fakeGh({ log: ONE_FAIL, runs: [late] });
    expect(recentRuns(g.exec, REPO, NOW)).toEqual([{ runId: 901, attempt: 3 }]);
    // Still found 25 hours later: its creation is still in the range.
    expect(recentRuns(g.exec, REPO, NOW + 25 * HOUR)).toEqual([
      { runId: 901, attempt: 3 },
    ]);
  });

  it("counts a 25-day-old run's failure by its job's completion time, not the run's creation", () => {
    // Run 900 was created 25 days ago; attempt 1's job failed at
    // 2026-11-26T10:00:00Z and attempt 2 passed an hour ago. With run 800's
    // sighting two days earlier, that is twice in 7 days.
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900, { created: 25 * DAY })],
      issues: [STORE],
      storeComments: [
        { user: BOT, body: priorStore(800, "2026-11-24T09:00:00Z") },
      ],
    });
    const [r] = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r?.result).toBe("tracked");
    expect(r?.done).toEqual([{ action: "create", id: ID }]);
    expect(parseStore(g.comments[0]?.body ?? "")).toEqual([
      { key: keyOf(ID), run: 900, attempt: 1, at: "2026-11-26T10:00:00Z" },
    ]);
  });

  it("splits a range whose listing reaches 1,000 runs, so none is missed", () => {
    // 999 runs that passed first time in the last day, and the oldest one, a
    // rerun from 20 days ago: 1,000 in the range, GitHub's limit.
    const runs = [
      ...Array.from({ length: LIST_MAX - 1 }, (_, i) =>
        rerun(10_000 + i, { attempt: 1, created: HOUR + i * 60_000 }),
      ),
      rerun(901, { created: 20 * DAY }),
    ];
    const g = fakeGh({ log: ONE_FAIL, runs });
    expect(recentRuns(g.exec, REPO, NOW)).toEqual([{ runId: 901, attempt: 2 }]);
    expect(ranges(g.calls)).toEqual([
      "2026-09-26T10:00:00Z..2026-11-26T12:00:00Z",
      "2026-09-26T10:00:00Z..2026-10-26T23:00:00Z",
      "2026-10-26T23:00:01Z..2026-11-26T12:00:00Z",
      "2026-10-26T23:00:01Z..2026-11-11T05:30:00Z",
      "2026-11-11T05:30:01Z..2026-11-26T12:00:00Z",
    ]);
  });

  it("finds the oldest of 1,145 runs, past the 1,000 one listing returns", () => {
    // As public CI had for 9 to 15 November: one query reaches only the
    // newest 1,000.
    const runs = [
      ...Array.from({ length: 1144 }, (_, i) =>
        rerun(10_000 + i, { attempt: 1, created: 2 * DAY + i * 300_000 }),
      ),
      rerun(901, { attempt: 3, created: 8 * DAY, updated: 2 * HOUR }),
    ];
    const g = fakeGh({ log: ONE_FAIL, runs });
    expect(recentRuns(g.exec, REPO, NOW)).toEqual([{ runId: 901, attempt: 3 }]);
    // The whole range held 1,145, so it was split before paging.
    expect(ranges(g.calls)[0]).toBe(
      "2026-09-26T10:00:00Z..2026-11-26T12:00:00Z",
    );
    expect(ranges(g.calls).length).toBeGreaterThan(1);
  });

  it("fails loudly when one second holds 1,000 runs", () => {
    const runs = Array.from({ length: LIST_MAX }, (_, i) =>
      rerun(10_000 + i, { created: 5 * DAY }),
    );
    const g = fakeGh({ log: ONE_FAIL, runs });
    const at = iso(NOW - 5 * DAY);
    expect(() => recentRuns(g.exec, REPO, NOW)).toThrow(
      `1000 runs created at ${at}: GitHub lists at most 1000 for one query`,
    );
    expect(() => reconcile({ exec: g.exec, repo: REPO, nowMs: NOW })).toThrow(
      /1000 runs created at/,
    );
  });

  it("records a run the event missed, through the same code", () => {
    const g = fakeGh({ log: ONE_FAIL, runs: [rerun(900)] });
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r).toEqual([
      {
        runId: 900,
        attempt: 2,
        result: "tracked",
        done: [{ action: "record", id: ID }],
        notes: ["attempt 1: job test failed outside the tests"],
      },
    ]);
    expect(g.created.map((c) => c.label)).toEqual(["flaky-sightings"]);
    const body = g.comments[0]?.body ?? "";
    expect(parseStore(body)).toEqual([
      { key: keyOf(ID), run: 900, attempt: 1, at: "2026-11-26T10:00:00Z" },
    ]);
    expect(parseMarks(body).passed).toEqual(["900/2"]);
  });

  it("a run already in the store adds nothing and bumps nothing", () => {
    // Run 800 was recorded, and run 900 filed its issue, by their events.
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(800), rerun(900)],
      issues: [STORE],
      storeComments: [
        { user: BOT, body: priorStore(800, "2026-11-24T09:00:00Z") },
      ],
    });
    expect(track({ exec: g.exec, run: RUN, nowMs: NOW }).done).toEqual([
      { action: "create", id: ID },
    ]);
    const before = writes(g);
    const reads = g.calls.length;
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r.map((x) => [x.runId, x.result])).toEqual([
      [800, "recorded already"],
      [900, "recorded already"],
    ]);
    expect(writes(g)).toBe(before + 1);
    expect(g.pendings).toHaveLength(1);
    // Neither run's attempts or logs are read again.
    expect(
      g.calls.slice(reads).some((c) => c.some((a) => a.includes("/attempts/"))),
    ).toBe(false);
  });

  it("a first sweep recovers a missed rerun from three days ago", () => {
    // Run 901 passed on a rerun 72 hours ago and its tracker event was
    // dropped; no CI run completed since. Run 800 was recorded 20 days ago,
    // past the 7-day sightings window: its mark still hides it.
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [
        rerun(800, { created: 21 * DAY, updated: 20 * DAY }),
        rerun(901, { created: 4 * DAY, updated: 72 * HOUR }),
      ],
      issues: [STORE],
      storeComments: [
        { user: BOT, body: priorStore(800, "2026-11-06T09:00:00Z") },
      ],
    });
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r.map((x) => [x.runId, x.result])).toEqual([
      [800, "recorded already"],
      [901, "tracked"],
    ]);
    expect(parseMarks(g.comments[0]?.body ?? "").passed).toEqual(["901/2"]);
    // The marks are read from the start of the whole range, not 7 days.
    const since = g.calls
      .map((c) => c.find((a) => a.includes("/issues/1/comments?")))
      .find(Boolean);
    expect(since).toContain("since=2026-09-26T10:00:00.000Z");
    // The next reconcile, another 30 hours on, has nothing left to do.
    const before = g.comments.length;
    const again = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: NOW + 30 * HOUR,
    });
    expect(again).toEqual([]);
    expect(g.comments).toHaveLength(before);
  });

  it("a rerun on day 29 followed by 3 quiet days is still tracked", () => {
    // Run 900 was created 32 days 23 hours ago. Attempt 1 failed, attempt 2
    // passed 29 days 23 hours after creation (inside GitHub's rerun period),
    // its event was dropped, and no CI run completed for 3 days.
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900, { created: 32 * DAY + 23 * HOUR, updated: 3 * DAY })],
    });
    const [r] = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r?.runId).toBe(900);
    expect(r?.result).toBe("tracked");
    expect(parseMarks(g.comments[0]?.body ?? "").passed).toEqual(["900/2"]);
  });

  it(`a rerun on the last allowed day stays listed through ${QUIET_DAYS} days with no event`, () => {
    // Created 30 days before its rerun passed, then QUIET_DAYS with no CI
    // completion at all.
    const quiet = rerun(901, {
      created: (RERUN_DAYS + QUIET_DAYS) * DAY,
      updated: QUIET_DAYS * DAY,
    });
    const g = fakeGh({ log: ONE_FAIL, runs: [quiet] });
    expect(recentRuns(g.exec, REPO, NOW)).toEqual([{ runId: 901, attempt: 2 }]);
  });

  it("a run with no failed test is read once, then skipped by every later reconcile", () => {
    const g = fakeGh({
      log: "##[error]Process completed with exit code 1.",
      runs: [rerun(900, { created: 3 * DAY, updated: 2 * DAY })],
    });
    const [first] = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(first?.result).toBe("tracked");
    expect(parseMarks(g.comments[0]?.body ?? "").passed).toEqual(["900/2"]);
    const reads = g.calls.length;
    const [second] = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: NOW + 5 * DAY,
      full: true,
    });
    expect(second?.result).toBe("recorded already");
    expect(
      g.calls.slice(reads).some((c) => c.some((a) => a.includes("/attempts/"))),
    ).toBe(false);
  });

  it("reads the marks of a store that was continued 20 days ago", () => {
    // Store #1 filled up and was closed 20 days ago; #2 continues it. Run 800
    // was marked in #1.
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(800, { created: 22 * DAY, updated: 21 * DAY })],
      issues: [
        { ...STORE, closed: true, created_at: "2026-10-28T00:00:00Z" },
        {
          number: 2,
          body: storeBody(1),
          label: "flaky-sightings",
          created_at: "2026-11-06T12:00:00Z",
        },
      ],
      storeComments: [
        { user: BOT, issue: 1, body: priorStore(800, "2026-11-05T09:00:00Z") },
      ],
    });
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r.map((x) => [x.runId, x.result])).toEqual([
      [800, "recorded already"],
    ]);
  });

  it("a forged passed line from someone else doesn't hide a run", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900)],
      issues: [STORE],
      storeComments: [{ user: "mallory", body: markerBlock(["passed 900/2"]) }],
    });
    const [r] = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r?.result).toBe("tracked");
    expect(g.comments).toHaveLength(1);
  });

  it("records a fork PR's run like any other", () => {
    const o = { log: ONE_FAIL, runs: [rerun(900)] };
    const fork = fakeGh({ ...o, headRepo: "mallory/open-artifacts" });
    const ours = fakeGh(o);
    const r = reconcile({ exec: fork.exec, repo: REPO, nowMs: NOW });
    expect(r).toEqual(reconcile({ exec: ours.exec, repo: REPO, nowMs: NOW }));
    expect(r.map((x) => x.result)).toEqual(["tracked"]);
    expect(fork.comments).toEqual(ours.comments);
    expect(parseStore(fork.comments[0]?.body ?? "")).toEqual([
      { key: keyOf(ID), run: 900, attempt: 1, at: "2026-11-26T10:00:00Z" },
    ]);
  });
});

describe("a late replay files like an immediate one", () => {
  // The same test failed in run 800 (Nov 18) and run 801 six days later
  // (Nov 24). Then no event for 49 hours. Fake clocks only.
  const A = Date.parse("2026-11-18T10:00:00Z");
  const B = A + 6 * DAY;
  const LATE = B + 49 * HOUR;
  const listed = (id: number, at: number): Listed => ({
    id,
    run_attempt: 2,
    conclusion: "success",
    created_at: iso(at - HOUR),
    updated_at: iso(at + 10 * 60 * 1000),
  });
  const runs = [listed(800, A), listed(801, B)];
  const make = () => fakeGh({ log: ONE_FAIL, runs, jobAt: { 800: A, 801: B } });
  const at = (g: ReturnType<typeof make>, ms: number) => {
    g.clock.now = ms;
    return ms;
  };
  const filed = (g: ReturnType<typeof make>) =>
    g.created.filter((c) => c.label === "flaky");

  /** Both events dropped; the next CI completion comes an hour after run 801. */
  const immediate = () => {
    const g = make();
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: at(g, B + HOUR) });
    return { g, r };
  };
  /** Both events dropped; the next CI completion comes 49 hours after run 801. */
  const delayed = () => {
    const g = make();
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: at(g, LATE) });
    return { g, r };
  };
  /** Run 800 tracked by its event; run 801's event dropped; 49 hours quiet. */
  const halfLate = () => {
    const g = make();
    const n = at(g, A + HOUR);
    const run = loadRun(g.exec, REPO, 800, 2);
    expect(track({ exec: g.exec, run, nowMs: n }).done).toEqual([
      { action: "record", id: ID },
    ]);
    reconcile({ exec: g.exec, repo: REPO, nowMs: n });
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: at(g, LATE) });
    return { g, r };
  };

  for (const [name, replay] of [
    ["an immediate replay", immediate],
    ["a replay 49 hours late", delayed],
    ["a replay 49 hours late of a run whose sighting is 8 days old", halfLate],
  ] as const)
    it(`${name} files the second run, with both run links`, () => {
      const { g, r } = replay();
      expect(r.at(-1)).toMatchObject({
        runId: 801,
        result: "tracked",
        done: [{ action: "create", id: ID }],
      });
      const issues = filed(g);
      expect(issues).toHaveLength(1);
      expect(parseMarks(issues[0]?.body ?? "").seen).toEqual([
        { at: iso(A), run: 800, attempt: 1 },
        { at: iso(B), run: 801, attempt: 1 },
      ]);
    });

  it("an immediate and a late replay leave the same store and issues", () => {
    const now = immediate().g;
    const late = delayed().g;
    const half = halfLate().g;
    expect(late.comments).toEqual(now.comments);
    expect(late.created).toEqual(now.created);
    expect(half.comments).toEqual(now.comments);
    expect(half.created).toEqual(now.created);
    // Delivered again, nothing more is written.
    for (const g of [now, late, half]) {
      const before = g.comments.length + g.created.length;
      reconcile({ exec: g.exec, repo: REPO, nowMs: at(g, LATE + HOUR) });
      const run = loadRun(g.exec, REPO, 801, 2);
      expect(track({ exec: g.exec, run, nowMs: LATE + HOUR }).done).toEqual([
        { action: "skip", id: ID, issue: 101 },
      ]);
      expect(g.comments.length + g.created.length).toBe(before);
    }
  });

  it("files a pair tracked out of order: the older run's event comes last", () => {
    const g = make();
    const late = loadRun(g.exec, REPO, 801, 2);
    expect(
      track({ exec: g.exec, run: late, nowMs: at(g, B + HOUR) }).done,
    ).toEqual([{ action: "record", id: ID }]);
    const early = loadRun(g.exec, REPO, 800, 2);
    expect(
      track({ exec: g.exec, run: early, nowMs: at(g, LATE) }).done,
    ).toEqual([{ action: "create", id: ID }]);
  });

  it("still never pairs failures more than 7 days apart", () => {
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [listed(800, A), listed(801, A + 7 * DAY + 1000)],
      jobAt: { 800: A, 801: A + 7 * DAY + 1000 },
    });
    const r = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: at(g, A + 7 * DAY + HOUR),
    });
    expect(r.map((x) => x.done)).toEqual([
      [{ action: "record", id: ID }],
      [{ action: "record", id: ID }],
    ]);
    expect(filed(g)).toEqual([]);
  });
});

describe("a backlog larger than one reconcile drains over the next events", () => {
  // Twelve runs passed on a rerun and no event tracked any of them. Each run
  // reads 2 job logs (test-shard and the `test` roll-up).
  const ids = Array.from({ length: 12 }, (_, i) => 1000 + i);
  const make = () =>
    fakeGh({
      log: ONE_FAIL,
      runs: ids.map((id, i) => rerun(id, { created: (20 - i) * HOUR })),
    });
  const marks = (g: ReturnType<typeof make>) =>
    g.comments.flatMap((c) => parseMarks(c.body).passed);
  const sightings = (g: ReturnType<typeof make>) =>
    g.comments.flatMap((c) => parseStore(c.body).map((x) => x.run));
  const at = (g: ReturnType<typeof make>, ms: number) => {
    g.clock.now = ms;
    return ms;
  };

  it("caps one reconcile well inside the job's limit", () => {
    expect(RECONCILE_MS).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(RECONCILE_CALLS).toBeLessThanOrEqual(150);
    expect(RECONCILE_LOGS).toBeLessThanOrEqual(25);
  });

  it("stops on its time budget, on a fake clock: each gh call takes 2 s", () => {
    const g = make();
    let t = 0;
    const slow: Exec = (cmd, args) => {
      t += 2000;
      return g.exec(cmd, args);
    };
    const r = reconcile({
      exec: slow,
      repo: REPO,
      nowMs: NOW,
      ms: 60_000,
      clock: () => t,
    });
    const worked = r.filter((x) => x.result === "tracked").length;
    expect(worked).toBeGreaterThan(0);
    expect(worked).toBeLessThan(ids.length);
    // No run starts after the minute: the last one began before it.
    expect(t).toBeLessThan(60_000 + 30 * 2000);
    expect(r.filter((x) => x.result === "left")).toHaveLength(
      ids.length - worked,
    );
  });

  it("stops starting runs once its log budget is spent, oldest first, and says how many are left", () => {
    const g = make();
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW, logs: 6 });
    // 2 logs a run: runs 1000-1002 spend the 6, so 1003 on are left.
    expect(r.map((x) => [x.runId, x.result])).toEqual(
      ids.map((id) => [id, id <= 1002 ? "tracked" : "left"]),
    );
    expect(marks(g)).toEqual(["1000/2", "1001/2", "1002/2"]);
    expect(reconcileLines(r).at(-1)).toBe(
      "backlog: 9 new, 0 to retry (the next reconcile carries on)",
    );
  });

  it("stops on its call budget too, but always starts one run", () => {
    const g = make();
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW, calls: 1 });
    // The listing and the store read spend it: the first run still starts.
    expect(r.filter((x) => x.result === "tracked")).toHaveLength(1);
    expect(r.filter((x) => x.result === "left")).toHaveLength(11);
  });

  it("drains over successive events with every run marked once, and no sighting twice", () => {
    const g = make();
    const left: number[] = [];
    for (let e = 0; e < 10; e++) {
      const r = reconcile({
        exec: g.exec,
        repo: REPO,
        nowMs: at(g, NOW + e * HOUR),
        logs: 6,
      });
      left.push(r.filter((x) => x.result === "left").length);
    }
    expect(left).toEqual([9, 6, 3, 0, 0, 0, 0, 0, 0, 0]);
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
    expect(sightings(g).sort()).toEqual(ids);
    // Once drained, a reconcile only reads.
    const before = g.comments.length + g.created.length;
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: at(g, NOW + DAY) });
    expect(r.every((x) => x.result === "recorded already")).toBe(true);
    expect(reconcileLines(r).at(-1)).toBe("backlog: 0 new, 0 to retry");
    expect(g.comments.length + g.created.length).toBe(before);
  });

  it("a reconcile cut off mid-run keeps what it saved, and the next one finishes without a duplicate", () => {
    const g = make();
    // The job is killed after 60 gh calls: every later call fails.
    let calls = 0;
    const dying: Exec = (cmd, args) =>
      ++calls > 60
        ? { code: 1, stdout: "", stderr: "killed" }
        : g.exec(cmd, args);
    // Its last write (the pending list) fails too, so the step fails.
    expect(() =>
      reconcile({ exec: dying, repo: REPO, nowMs: at(g, NOW) }),
    ).toThrow("killed");
    const saved = marks(g);
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.length).toBeLessThan(ids.length);
    for (let e = 1; e <= 4; e++)
      reconcile({
        exec: g.exec,
        repo: REPO,
        nowMs: at(g, NOW + e * HOUR),
        logs: 6,
      });
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
    expect(sightings(g).sort()).toEqual(ids);
  });

  it("shows each run as it is worked on, before the reconcile ends", () => {
    const g = make();
    const seen: number[] = [];
    reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: NOW,
      logs: 4,
      onRun: (r) => seen.push(r.runId),
    });
    expect(seen).toEqual([1000, 1001]);
  });
});

describe("a repo with no tracker labels yet", () => {
  it("creates both labels and the store, and saves the run (gh lists no match as nothing)", () => {
    const g = fakeGh({ log: ONE_FAIL, runs: [rerun(900)], labels: ["bug"] });
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: NOW });
    expect(r.map((x) => x.result)).toEqual(["tracked"]);
    expect(
      g.calls
        .filter((c) => c[0] === "label" && c[1] === "create")
        .map((c) => c[2]),
    ).toEqual(["flaky-sightings", "flaky"]);
    expect(parseMarks(g.comments[0]?.body ?? "").passed).toEqual(["900/2"]);
  });
});

describe("a backlog run that leaves the listing's range while it waits", () => {
  // The Prover's case: 32 runs created 60 days ago and rerun 30 days ago. The
  // first completion tracks 10 and leaves 22; the next comes 27 hours later,
  // when the listing no longer reaches them.
  const ids = Array.from({ length: 32 }, (_, i) => 2000 + i);
  const created = (RERUN_DAYS + QUIET_DAYS) * DAY;
  const make = () =>
    fakeGh({
      log: ONE_FAIL,
      runs: ids.map((id) => rerun(id, { created, updated: RERUN_DAYS * DAY })),
    });
  const marks = (g: ReturnType<typeof make>) =>
    g.comments.flatMap((c) => parseMarks(c.body).passed);

  it("is kept in the store's pending list and still tracked, every one, once", () => {
    const g = make();
    // 2 logs a run: a budget of 20 logs tracks 10.
    const first = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: NOW,
      logs: 20,
      calls: 10_000,
    });
    expect(first.filter((x) => x.result === "tracked")).toHaveLength(10);
    expect(reconcileLines(first).at(-1)).toBe(
      "backlog: 22 new, 0 to retry (the next reconcile carries on)",
    );
    const list = g.pendings.at(-1)?.body ?? "";
    expect(parseMarks(list).pending).toEqual(
      ids.slice(10).map((id) => `${id}/2`),
    );
    // 27 hours on, the listing finds none of them.
    const later = NOW + 27 * HOUR;
    g.clock.now = later;
    expect(recentRuns(g.exec, REPO, later)).toEqual([]);
    const next = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: later,
      logs: 50,
      calls: 1000,
    });
    expect(
      next.filter((x) => x.result === "tracked").map((x) => x.runId),
    ).toEqual(ids.slice(10));
    expect(reconcileLines(next).at(-1)).toBe("backlog: 0 new, 0 to retry");
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
    // The list is emptied once all are marked, and then nothing more is written.
    expect(parseMarks(g.pendings.at(-1)?.body ?? "")).toMatchObject({
      pending: [],
    });
    expect(parseMarks(g.pendings.at(-1)?.body ?? "").pendingAt).toBeDefined();
    const before = g.comments.length;
    const r = reconcile({ exec: g.exec, repo: REPO, nowMs: later + HOUR });
    expect(r).toEqual([]);
    expect(g.comments).toHaveLength(before);
  });

  it("drains on the default budgets over later completions, all past the listing's range", () => {
    const g = make();
    reconcile({ exec: g.exec, repo: REPO, nowMs: NOW, logs: 20 });
    const left: number[] = [];
    for (let e = 1; e <= 4; e++) {
      const t = NOW + 27 * HOUR + e * HOUR;
      g.clock.now = t;
      left.push(
        reconcile({ exec: g.exec, repo: REPO, nowMs: t }).filter(
          (x) => x.result === "left",
        ).length,
      );
    }
    expect(left.at(-1)).toBe(0);
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
  });

  it("a runner killed right after its first mark loses none: the next completion, 27 h later, does the other 31, each once", () => {
    const g = make();
    // The job dies as soon as the first run is marked: every later call fails.
    let dead = false;
    const dying: Exec = (cmd, args) => {
      if (dead) return { code: 1, stdout: "", stderr: "killed" };
      const r = g.exec(cmd, args);
      if (g.comments.some((c) => parseMarks(c.body).passed.length)) dead = true;
      return r;
    };
    expect(() => reconcile({ exec: dying, repo: REPO, nowMs: NOW })).toThrow(
      "killed",
    );
    expect(marks(g)).toEqual(["2000/2"]);
    // The whole list was saved before the first run started.
    expect(parseMarks(g.pendings[0]?.body ?? "").pending).toEqual(
      ids.map((id) => `${id}/2`),
    );
    const later = NOW + 27 * HOUR;
    g.clock.now = later;
    expect(recentRuns(g.exec, REPO, later)).toEqual([]);
    const next = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: later,
      logs: 100,
      calls: 10_000,
    });
    expect(
      next.filter((x) => x.result === "tracked").map((x) => x.runId),
    ).toEqual(ids.slice(1));
    expect(reconcileLines(next).at(-1)).toBe("backlog: 0 new, 0 to retry");
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
    expect(
      g.comments.flatMap((c) => parseStore(c.body).map((x) => x.run)).sort(),
    ).toEqual(ids);
  });

  it("keeps a failed run on the list until it is marked", () => {
    const g = make();
    let fail = true;
    const flaky: Exec = (cmd, args) =>
      fail && args.some((a) => a.endsWith("/runs/2000/attempts/2"))
        ? { code: 1, stdout: "", stderr: "HTTP 404: Not Found" }
        : g.exec(cmd, args);
    const r = reconcile({
      exec: flaky,
      repo: REPO,
      nowMs: NOW,
      logs: 200,
      calls: 1000,
    });
    expect(r.find((x) => x.runId === 2000)?.result).toBe("error");
    expect(parseMarks(g.pendings.at(-1)?.body ?? "").pending).toEqual([
      "2000/2",
    ]);
    fail = false;
    const later = NOW + 27 * HOUR;
    g.clock.now = later;
    const again = reconcile({ exec: g.exec, repo: REPO, nowMs: later });
    expect(again.map((x) => [x.runId, x.result])).toEqual([[2000, "tracked"]]);
    expect(parseMarks(g.pendings.at(-1)?.body ?? "").pending).toEqual([]);
  });
});

describe("a pending list while daily events go on", () => {
  // 32 runs created 2 days before day 0. Fake clock: one CI completion a day.
  const ids = Array.from({ length: 32 }, (_, i) => 3000 + i);
  const make = () =>
    fakeGh({
      log: ONE_FAIL,
      runs: ids.map((id) => rerun(id, { created: 2 * DAY, updated: DAY })),
    });
  const marks = (g: ReturnType<typeof make>) =>
    g.comments.flatMap((c) => parseMarks(c.body).passed);
  const day = (g: ReturnType<typeof make>, d: number) => {
    g.clock.now = NOW + d * DAY;
    return g.clock.now;
  };

  it("survives 40 days of daily events that each finish only part of it", () => {
    const g = make();
    const left: number[] = [];
    for (let d = 0; d < 40; d++)
      left.push(
        reconcile({
          exec: g.exec,
          repo: REPO,
          nowMs: day(g, d),
          logs: 2,
        }).filter((x) => x.result === "left").length,
      );
    // One run a day (2 logs a run; the log budget is 2).
    expect(left.slice(0, 3)).toEqual([31, 30, 29]);
    expect(left.at(-1)).toBe(0);
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
    expect(parseMarks(g.pendings.at(-1)?.body ?? "").pending).toEqual([]);
  });

  it("is still worked on day 63 after every run failed daily since day 0 and left the listing", () => {
    const g = make();
    // Each run fails daily, but not as unreadable (the read works and its
    // answer is garbage), so none is dropped.
    let broken = true;
    const exec: Exec = (cmd, args) =>
      broken && args.some((a) => /\/runs\/\d+\/attempts\/2$/.test(a))
        ? { code: 0, stdout: "<html>", stderr: "" }
        : g.exec(cmd, args);
    let last: ReturnType<typeof reconcile> = [];
    for (let d = 0; d < 63; d++)
      last = reconcile({ exec, repo: REPO, nowMs: day(g, d), calls: 10_000 });
    expect(marks(g)).toEqual([]);
    // All 32 failed and are saved to retry: the backlog says so.
    expect(reconcileLines(last).at(-1)).toBe(
      "backlog: 0 new, 32 to retry (the next reconcile carries on)",
    );
    broken = false;
    const t = day(g, 63);
    expect(recentRuns(g.exec, REPO, t)).toEqual([]);
    const r = reconcile({
      exec: g.exec,
      repo: REPO,
      nowMs: t,
      logs: 1000,
      calls: 10_000,
    });
    expect(r.filter((x) => x.result === "tracked")).toHaveLength(32);
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
  });
});

describe("runs whose logs can't be read", () => {
  // The Prover's case: 32 runs, the oldest 25 with a job log that fails, the
  // newest 7 readable. Default budgets (25 logs).
  const ids = Array.from({ length: 32 }, (_, i) => 4000 + i);
  const bad = new Set(ids.slice(0, 25));
  const setup = (error = "HTTP 404: Not Found") => {
    const g = fakeGh({
      log: ONE_FAIL,
      runs: ids.map((id, i) => rerun(id, { created: (40 - i) * HOUR })),
    });
    // Which run's jobs were listed last: its job log is read next.
    let current = 0;
    const state = { broken: true, logs: 0 };
    const exec: Exec = (cmd, args) => {
      const m = args
        .map((a) => /\/runs\/(\d+)\/attempts\/1\/jobs/.exec(a))
        .find(Boolean);
      if (m) current = Number(m[1]);
      const log = args.some((a) => /\/actions\/jobs\/\d+\/logs$/.test(a));
      if (log) state.logs++;
      if (state.broken && bad.has(current) && log)
        return { code: 1, stdout: "", stderr: error };
      return g.exec(cmd, args);
    };
    /** One completion an hour; the logs it read. */
    const completion = (e: number) => {
      g.clock.now = NOW + e * HOUR;
      state.logs = 0;
      const r = reconcile({ exec, repo: REPO, nowMs: g.clock.now });
      return { r, logs: state.logs };
    };
    return { g, exec, state, completion };
  };
  const marks = (g: ReturnType<typeof fakeGh>) =>
    g.comments.flatMap((c) => parseMarks(c.body).passed);
  const dropped = (g: ReturnType<typeof fakeGh>) =>
    g.comments.flatMap((c) => parseMarks(c.body).unreadable);

  it("never starve the readable ones, and no completion reads more than 25 logs", () => {
    const { g, completion } = setup();
    const logs: number[] = [];
    const tracked: number[][] = [];
    for (let e = 0; e < 3; e++) {
      const { r, logs: n } = completion(e);
      logs.push(n);
      tracked.push(r.filter((x) => x.result === "tracked").map((x) => x.runId));
    }
    expect(Math.max(...logs)).toBeLessThanOrEqual(RECONCILE_LOGS);
    // The first spends its 25 logs on the 25 oldest; the next tracks all 7
    // before any retry.
    expect(tracked[0]).toEqual([]);
    expect(tracked[1]).toEqual(ids.slice(25));
    expect(marks(g).sort()).toEqual(ids.slice(25).map((id) => `${id}/2`));
  });

  it("are tried after the runs not yet tried", () => {
    const { g, exec } = setup();
    // First completion: only the 25 unreadable ones exist yet.
    const first = reconcile({ exec, repo: REPO, nowMs: NOW - 16 * HOUR });
    expect(first.every((x) => x.result === "error")).toBe(true);
    // Next: the 7 readable ones are new, so they go first.
    g.clock.now = NOW;
    const order: number[] = [];
    reconcile({
      exec,
      repo: REPO,
      nowMs: NOW,
      onRun: (x) => order.push(x.runId),
    });
    expect(order.slice(0, 7)).toEqual(ids.slice(25));
  });

  it(`a run found gone (404) is dropped on its ${UNREADABLE_TRIES}rd strike, visibly, and then skipped`, () => {
    const { g, completion } = setup();
    const strikes = new Map<number, number>();
    const droppedAt = new Map<number, number>();
    let last: Reconciled[] = [];
    for (let e = 0; e < 20 && droppedAt.size < bad.size; e++) {
      const { r, logs } = completion(e);
      expect(logs).toBeLessThanOrEqual(RECONCILE_LOGS);
      for (const x of r.filter((y) => bad.has(y.runId))) {
        if (x.result === "error")
          strikes.set(x.runId, (strikes.get(x.runId) ?? 0) + 1);
        if (x.result === "unreadable") droppedAt.set(x.runId, e);
      }
      if (r.some((x) => x.result === "unreadable")) last = r;
    }
    // Every one of the 25 is dropped, each after exactly 2 earlier strikes.
    expect([...droppedAt.keys()].sort()).toEqual([...bad]);
    expect([...strikes.values()].every((n) => n === UNREADABLE_TRIES - 1)).toBe(
      true,
    );
    expect(dropped(g).sort()).toEqual([...bad].map((id) => `${id}/2`));
    expect(marks(g).sort()).toEqual(ids.slice(25).map((id) => `${id}/2`));
    // The summary names each one it drops.
    const lines = reconcileLines(last);
    expect(lines.join("\n")).toContain(
      `found gone (404 or 410) on ${UNREADABLE_TRIES} reconciles: dropped, and marked unreadable in the store`,
    );
    expect(parseMarks(g.pendings.at(-1)?.body ?? "").pending).toEqual([]);
    // Later, they are skipped like marked runs: no read of them at all.
    const reads = g.calls.length;
    const { r } = completion(30);
    expect(r.every((x) => x.result === "recorded already")).toBe(true);
    expect(
      g.calls.slice(reads).some((c) => c.some((a) => a.includes("/attempts/"))),
    ).toBe(false);
  });

  it("a 503 is never a strike: the runs wait, and are tracked once GitHub answers again", () => {
    const { g, state, completion } = setup("HTTP 503: Service Unavailable");
    for (let e = 0; e < 10; e++) {
      const { r, logs } = completion(e);
      expect(logs).toBeLessThanOrEqual(RECONCILE_LOGS);
      expect(r.some((x) => x.result === "unreadable")).toBe(false);
    }
    expect(dropped(g)).toEqual([]);
    expect(marks(g).sort()).toEqual(ids.slice(25).map((id) => `${id}/2`));
    expect(
      Object.values(parseMarks(g.pendings.at(-1)?.body ?? "").tries),
    ).toEqual(Array(25).fill(0));
    state.broken = false;
    for (let e = 10; e < 20; e++) completion(e);
    expect(marks(g).sort()).toEqual(ids.map((id) => `${id}/2`));
  });

  it("a failure that is not a read of the run never drops it", () => {
    // Run 900 files (the store holds run 800), and every issue create fails.
    const prior = { user: BOT, body: priorStore(800, "2026-11-24T09:00:00Z") };
    const h = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900)],
      failCreates: 99,
      issues: [STORE],
      storeComments: [prior],
    });
    for (let e = 0; e < UNREADABLE_TRIES + 1; e++) {
      h.clock.now = NOW + e * HOUR;
      const [r] = reconcile({ exec: h.exec, repo: REPO, nowMs: h.clock.now });
      expect(r?.result).toBe("error");
    }
    expect(h.comments.flatMap((c) => parseMarks(c.body).unreadable)).toEqual(
      [],
    );
    expect(parseMarks(h.pendings.at(-1)?.body ?? "").pending).toEqual([
      "900/2",
    ]);
  });
});

describe("a few runs that keep failing can't hide the rest", () => {
  it("the Prover's case: 4 runs keep answering 503, and the 20 that recover drain in the events that follow", () => {
    const ids = Array.from({ length: 24 }, (_, i) => 5000 + i);
    const g = fakeGh({
      log: ONE_FAIL,
      runs: ids.map((id, i) => rerun(id, { created: (30 - i) * HOUR })),
    });
    const broken = new Set(ids);
    let current = 0;
    let logs = 0;
    const exec: Exec = (cmd, args) => {
      const m = args
        .map((a) => /\/runs\/(\d+)\/attempts\/1\/jobs/.exec(a))
        .find(Boolean);
      if (m) current = Number(m[1]);
      const log = args.some((a) => /\/actions\/jobs\/\d+\/logs$/.test(a));
      if (log) logs++;
      if (log && broken.has(current))
        return { code: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" };
      return g.exec(cmd, args);
    };
    const completion = (e: number) => {
      g.clock.now = NOW + e * HOUR;
      logs = 0;
      const r = reconcile({ exec, repo: REPO, nowMs: g.clock.now });
      expect(logs).toBeLessThanOrEqual(RECONCILE_LOGS);
      return r;
    };
    // An outage: every run answers 503 until each has failed at least once.
    let e = 0;
    const failed = new Set<number>();
    for (; failed.size < ids.length && e < 20; e++)
      for (const x of completion(e))
        if (x.result === "error") failed.add(x.runId);
    expect(failed.size).toBe(ids.length);
    // The newest 20 recover; the oldest 4 keep answering 503.
    for (const id of ids.slice(4)) broken.delete(id);
    const marks = () => g.comments.flatMap((c) => parseMarks(c.body).passed);
    const want = ids.slice(4).map((id) => `${id}/2`);
    let events = 0;
    while (want.some((k) => !marks().includes(k)) && events < 6) {
      completion(e++);
      events++;
    }
    expect(want.filter((k) => !marks().includes(k))).toEqual([]);
    expect(events).toBeLessThanOrEqual(4);
    // The 4 still wait, with no strike.
    const last = parseMarks(g.pendings.at(-1)?.body ?? "");
    expect(last.pending).toEqual(ids.slice(0, 4).map((id) => `${id}/2`));
    expect(Object.values(last.tries)).toEqual([0, 0, 0, 0]);
  });
});

describe("a run with more job logs than one reconcile may read", () => {
  // Run 900's attempt 1 has 32 failed jobs, each failing its own test.
  const JOBS = 32;
  const logOf = (n: number) =>
    [
      "2026-11-25T16:10:09.0000000Z  RUN  v4.1.12 /home/runner/work/open-artifacts/open-artifacts/apps/server",
      `2026-11-25T16:27:12.0000000Z  FAIL  test/big.test.ts > case ${n}`,
    ].join("\n");
  const setup = (readLog = logOf, seedLog = ONE_FAIL) => {
    const g = fakeGh({ log: seedLog, runs: [rerun(900)] });
    let logs = 0;
    const exec: Exec = (cmd, args) => {
      if (args.some((a) => /\/runs\/900\/attempts\/1\/jobs/.test(a)))
        return {
          code: 0,
          stdout: JSON.stringify({
            jobs: Array.from({ length: JOBS }, (_, i) => ({
              id: 100 + i,
              name: `test-shard (${i})`,
              conclusion: "failure",
              completed_at: "2026-11-26T10:00:00Z",
            })),
          }),
          stderr: "",
        };
      const m = args
        .map((a) => /\/actions\/jobs\/(\d+)\/logs$/.exec(a))
        .find(Boolean);
      if (m) {
        logs++;
        return { code: 0, stdout: readLog(Number(m[1]) - 100), stderr: "" };
      }
      return g.exec(cmd, args);
    };
    return { g, exec, logs: () => logs, reset: () => (logs = 0) };
  };

  it("takes 2 reconciles, never reads more than 25 logs in one, and loses no sighting", () => {
    const { g, exec, logs, reset } = setup();
    const first = reconcile({ exec, repo: REPO, nowMs: NOW });
    expect(logs()).toBe(RECONCILE_LOGS);
    expect(first.map((x) => x.result)).toEqual(["left"]);
    expect(first[0]?.notes).toEqual([
      `read ${RECONCILE_LOGS} job logs so far; the next reconcile reads the rest`,
    ]);
    // The 25 read are recorded at once; the run is not marked yet.
    expect(g.comments.flatMap((c) => parseStore(c.body))).toHaveLength(
      RECONCILE_LOGS,
    );
    expect(g.comments.flatMap((c) => parseMarks(c.body).passed)).toEqual([]);
    reset();
    g.clock.now = NOW + HOUR;
    const second = reconcile({ exec, repo: REPO, nowMs: NOW + HOUR });
    expect(logs()).toBe(JOBS - RECONCILE_LOGS);
    expect(second.map((x) => x.result)).toEqual(["tracked"]);
    const seen = g.comments.flatMap((c) => parseStore(c.body));
    expect(seen).toHaveLength(JOBS);
    expect(new Set(seen.map((x) => x.key)).size).toBe(JOBS);
    expect(g.comments.flatMap((c) => parseMarks(c.body).passed)).toEqual([
      "900/2",
    ]);
    // Done: a later reconcile reads none of its logs.
    reset();
    g.clock.now = NOW + 2 * HOUR;
    reconcile({ exec, repo: REPO, nowMs: NOW + 2 * HOUR });
    expect(logs()).toBe(0);
  });
  it("files one summary when three tests qualify in each part", () => {
    const seed = Array.from({ length: 6 }, (_, i) => logOf(i)).join("\n");
    const { g, exec } = setup(
      (i) => logOf(i < RECONCILE_LOGS ? i % 3 : 3 + (i % 3)),
      seed,
    );
    track({ exec: g.exec, run: { ...RUN, runId: 899 }, nowMs: NOW });
    const filings = () => g.created.filter((issue) => issue.label === "flaky");
    reconcile({ exec, repo: REPO, nowMs: NOW });
    expect(filings()).toHaveLength(0);
    reconcile({ exec, repo: REPO, nowMs: NOW + HOUR });
    expect(filings()).toHaveLength(1);
    const body = filings()[0]?.body;
    for (let i = 0; i < 6; i++) expect(body).toContain(`case ${i}`);
    expect(body).toContain("/899/");
    expect(body).toContain("/900/");
  });

  it("marks a duplicate-only final part and skips its logs on the next event", () => {
    const { g, exec, logs, reset } = setup(() => logOf(0));
    for (const expected of [RECONCILE_LOGS, JOBS - RECONCILE_LOGS, 0]) {
      reset();
      reconcile({ exec, repo: REPO, nowMs: NOW });
      expect(logs()).toBe(expected);
    }
    expect(g.comments.flatMap((c) => parseStore(c.body))).toHaveLength(1);
    expect(g.comments.flatMap((c) => parseMarks(c.body).passed)).toEqual([
      "900/2",
    ]);
  });
});

describe("a run whose logs fail part way, or whose jobs span pages", () => {
  const logOf = (n: number) =>
    [
      "2026-11-25T16:10:09.0000000Z  RUN  v4.1.12 /home/runner/work/open-artifacts/open-artifacts/apps/server",
      `2026-11-25T16:27:12.0000000Z  FAIL  test/big.test.ts > case ${n}`,
    ].join("\n");
  const job = (id: number, conclusion = "failure") => ({
    id,
    name: `test-shard (${id})`,
    conclusion,
    completed_at: "2026-11-26T10:00:00Z",
  });
  /** The jobs API as GitHub pages it: 100 a page, with the full total_count. */
  const page = (jobs: ReturnType<typeof job>[], path: string) => {
    const q = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    const per = Number(q.get("per_page") ?? 30);
    const p = Number(q.get("page") ?? 1);
    return JSON.stringify({
      total_count: jobs.length,
      jobs: jobs.slice((p - 1) * per, p * per),
    });
  };

  it("resumes the newest checkpoint across a store rollover", () => {
    const jobs = Array.from({ length: 51 }, (_, i) => job(i + 1));
    const g = fakeGh({
      log: ONE_FAIL,
      runs: [rerun(900)],
      issues: [
        { ...STORE, closed: true },
        {
          ...STORE,
          number: 2,
          body: storeBody(1),
          created_at: iso(NOW - HOUR),
        },
      ],
      storeComments: [25, 50].map((n, i) => ({
        user: BOT,
        issue: i + 1,
        body: progressComment("900/2", {
          jobs: jobs.slice(0, n).map((j) => j.id),
        }),
      })),
    });
    const reads: number[] = [];
    const exec: Exec = (cmd, args) => {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path.includes("/runs/900/attempts/1/jobs?"))
        return { code: 0, stdout: page(jobs, path), stderr: "" };
      const log = /\/actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (log) {
        reads.push(Number(log[1]));
        return { code: 0, stdout: ONE_FAIL, stderr: "" };
      }
      return g.exec(cmd, args);
    };
    reconcile({ exec, repo: REPO, nowMs: NOW });
    expect(reads).toEqual([51]);
    reads.length = 0;
    reconcile({ exec, repo: REPO, nowMs: NOW + HOUR });
    expect(reads).toEqual([]);
  });

  it("a 503 on the 25th log keeps the 24 before it, lets the next run go, and resumes at the 25th", () => {
    // Run 900 has 30 failed jobs; the 25th (job 124) answers 503 for now.
    // Run 901, behind it, is healthy.
    const g = fakeGh({ log: ONE_FAIL, runs: [rerun(900), rerun(901)] });
    const jobs = Array.from({ length: 30 }, (_, i) => job(100 + i));
    let broken = true;
    const reads = new Map<number, number>();
    let logs = 0;
    const exec: Exec = (cmd, args) => {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (/\/runs\/900\/attempts\/1\/jobs\?/.test(path))
        return { code: 0, stdout: page(jobs, path), stderr: "" };
      const m = /\/actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (m) logs++;
      if (m && Number(m[1]) >= 100) {
        const id = Number(m[1]);
        reads.set(id, (reads.get(id) ?? 0) + 1);
        if (broken && id === 124)
          return {
            code: 1,
            stdout: "",
            stderr: "HTTP 503: Service Unavailable",
          };
        return { code: 0, stdout: logOf(id - 100), stderr: "" };
      }
      return g.exec(cmd, args);
    };
    const completion = (e: number) => {
      g.clock.now = NOW + e * HOUR;
      logs = 0;
      const r = reconcile({ exec, repo: REPO, nowMs: g.clock.now });
      expect(logs).toBeLessThanOrEqual(RECONCILE_LOGS);
      return r;
    };
    const marks = () => g.comments.flatMap((c) => parseMarks(c.body).passed);
    completion(0);
    // The 24 logs before the 503 are kept.
    const saved = g.comments
      .map((c) => parseMarks(c.body).progress)
      .filter(Boolean)
      .at(-1);
    expect(saved?.key).toBe("900/2");
    expect(saved?.p.jobs.sort()).toEqual(jobs.slice(0, 24).map((j) => j.id));
    // The next completion retries the 25th, then the healthy run gets its turn.
    completion(1);
    expect(marks()).toContain("901/2");
    // Once the log answers, run 900 finishes: each log read once, but the 25th.
    broken = false;
    for (let e = 2; e < 6 && !marks().includes("900/2"); e++) completion(e);
    expect(marks()).toContain("900/2");
    for (const j of jobs.slice(0, 24)) expect(reads.get(j.id)).toBe(1);
    const sightings = g.comments.flatMap((c) =>
      parseStore(c.body).filter((x) => x.run === 900),
    );
    expect(sightings).toHaveLength(30);
  });

  it("reads a failed job on the second page of the jobs listing before it marks the run", () => {
    // 101 jobs: the first 100 passed, the 101st failed.
    const g = fakeGh({ log: ONE_FAIL, runs: [rerun(900)] });
    const jobs = [
      ...Array.from({ length: 100 }, (_, i) => job(100 + i, "success")),
      job(999),
    ];
    const pages: string[] = [];
    const exec: Exec = (cmd, args) => {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (/\/runs\/900\/attempts\/1\/jobs\?/.test(path)) {
        pages.push(new URLSearchParams(path.split("?")[1]).get("page") ?? "");
        return { code: 0, stdout: page(jobs, path), stderr: "" };
      }
      if (path.endsWith("/actions/jobs/999/logs"))
        return { code: 0, stdout: logOf(1), stderr: "" };
      return g.exec(cmd, args);
    };
    const r = reconcile({ exec, repo: REPO, nowMs: NOW });
    expect(pages).toEqual(["1", "2"]);
    expect(r.map((x) => x.result)).toEqual(["tracked"]);
    const seen = g.comments.flatMap((c) => parseStore(c.body));
    expect(seen).toHaveLength(1);
    expect(g.comments.flatMap((c) => parseMarks(c.body).passed)).toEqual([
      "900/2",
    ]);
  });
});

describe("a big run with many failures per log", () => {
  it("the Prover's case: 32 jobs with 10 failures each records every sighting across reconciles, and its progress stays tiny", () => {
    const JOBS = 32;
    const PER = 10;
    const logOf = (n: number) =>
      [
        "2026-11-25T16:10:09.0000000Z  RUN  v4.1.12 /home/runner/work/open-artifacts/open-artifacts/apps/server",
        ...Array.from(
          { length: PER },
          (_, i) =>
            `2026-11-25T16:27:12.0000000Z  FAIL  test/big.test.ts > job ${n} > case ${i}`,
        ),
      ].join("\n");
    const g = fakeGh({ log: ONE_FAIL, runs: [rerun(900)] });
    let logs = 0;
    const exec: Exec = (cmd, args) => {
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (/\/runs\/900\/attempts\/1\/jobs\?/.test(path))
        return {
          code: 0,
          stdout: JSON.stringify({
            total_count: JOBS,
            jobs: Array.from({ length: JOBS }, (_, i) => ({
              id: 100 + i,
              name: `test-shard (${i})`,
              conclusion: "failure",
              completed_at: "2026-11-26T10:00:00Z",
            })),
          }),
          stderr: "",
        };
      const m = /\/actions\/jobs\/(\d+)\/logs$/.exec(path);
      if (m) {
        logs++;
        return { code: 0, stdout: logOf(Number(m[1]) - 100), stderr: "" };
      }
      return g.exec(cmd, args);
    };
    const results: string[] = [];
    for (let e = 0; e < 3; e++) {
      g.clock.now = NOW + e * HOUR;
      logs = 0;
      const [r] = reconcile({ exec, repo: REPO, nowMs: g.clock.now });
      expect(logs).toBeLessThanOrEqual(RECONCILE_LOGS);
      results.push(r?.result ?? "");
    }
    expect(results).toEqual(["left", "tracked", "recorded already"]);
    const seen = g.comments.flatMap((c) => parseStore(c.body));
    expect(seen).toHaveLength(JOBS * PER);
    expect(new Set(seen.map((x) => x.key)).size).toBe(JOBS * PER);
    expect(g.comments.flatMap((c) => parseMarks(c.body).passed)).toEqual([
      "900/2",
    ]);
    // The progress is job ids only: far under any limit.
    const progress = g.comments.filter((c) => parseMarks(c.body).progress);
    expect(progress.length).toBeGreaterThan(0);
    for (const c of progress) expect(c.body.length).toBeLessThan(2000);
    // And no comment passes GitHub's limit.
    for (const c of [...g.comments, ...g.pendings])
      expect(c.body.length).toBeLessThan(65536);
  });
});
