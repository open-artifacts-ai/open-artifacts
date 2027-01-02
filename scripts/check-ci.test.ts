import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { report } from "./ci/release-alert.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = (name: string): any => parse(read(`.github/workflows/${name}`));
// `on` is a plain key in YAML 1.2 (yaml package), so no boolean coercion.
const triggers = (w: { on: Record<string, unknown> }) => Object.keys(w.on);

/*
 * Invariants instead of pinned values (what changed and why):
 * - ci.yml triggers/jobs: exact lists -> "contains at least" (extra triggers
 *   or jobs, e.g. an audit job, must not break the suite). The five required
 *   check names stay mandatory.
 * - deploy-staging.yml: exact job list / trigger list -> contains; smoke
 *   `needs` must include deploy. Curl `--retry N --retry-delay N
 *   --retry-max-time N` numbers are tuning knobs -> matched by shape.
 * - landing-preview.yml: exact paths/types lists -> contains.
 * - release-please.yml: exact trigger list / permissions -> contains / at
 *   least write on these scopes; action pinned `@v4` -> any `@vN`.
 * - release-please-config: Manifest version: semver validity + equal to or ahead of the
 *   latest local v* git tag (skipped when no tags exist).
 * - package.json engines: exact ">=22" -> any ">=N" with N >= 22.
 * - ops-staging-access inputs: exact -> contains.
 * Kept as contracts: required check names, release-type node,
 * include-component-in-tag false, initial-version 0.1.0,
 * bump-minor-pre-major true (false would release 1.0.0), dispatch-only ops
 * workflow, shared "staging" concurrency, secret names/scoping, no tracing,
 * redirect/robots/CSP-style smoke assertions.
 */
const semver = (v: string) =>
  v.split(".").map(Number) as [number, number, number];
const cmp = (a: string, b: string) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i++)
    if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return 0;
};
// Tags this checkout contains: worktrees share .git, so a plain list would
// hold a branch behind a release that was tagged after it forked.
const latestTag = (): string | undefined => {
  const tags = execFileSync(
    "git",
    ["tag", "--merged", "HEAD", "--list", "v*"],
    {
      cwd: root,
      encoding: "utf8",
    },
  )
    .split("\n")
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
    .map((t) => t.slice(1))
    .sort(cmp);
  return tags.at(-1);
};
const ci = (n: string) => read(`scripts/ci/${n}`);
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
const A_TOK = "${{ secrets.ANALYTICS_TOKEN }}";
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
const Q_KEY = "${{ secrets.QUONFIG_SDK_KEY }}";
const secretRef = (names: string) =>
  new RegExp(
    `secrets(?:\\.(?:${names})\\b|\\[\\s*(?:\\\\?["'])?(?:${names})(?:\\\\?["'])?\\s*\\])`,
  );
const RETRY_FLAGS = /--retry \d+ --retry-delay \d+ --retry-max-time \d+/;

describe("ci.yml", () => {
  const w = wf("ci.yml");
  it("triggers on pull_request, merge_group and dispatch, never on push (#965)", () => {
    expect(triggers(w)).toEqual(
      expect.arrayContaining([
        "pull_request",
        "merge_group",
        "workflow_dispatch",
      ]),
    );
    // Main moves only through the merge queue, which already ran CI on the
    // same commit; a push run would only retest it and take runners.
    expect("push" in w.on).toBe(false);
  });
  it("no workflow waits on a push-to-main CI run (#965)", () => {
    const dir = join(root, ".github/workflows");
    const onCi: string[] = [];
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      const x = wf(f);
      const wr = x.on?.workflow_run;
      if (wr && (wr.workflows ?? []).includes("CI")) {
        onCi.push(f);
        // No branch filter: it still fires on pull request and merge-queue
        // CI runs (the release PR's own checks are what it reads).
        expect(wr.branches).toBeUndefined();
        expect(wr["branches-ignore"]).toBeUndefined();
      }
    }
    // flaky-tracker reads a finished run's own attempts and logs (cloud #447),
    // never a check on main's commit.
    expect(onCi).toEqual(["flaky-tracker.yml", "release-cadence.yml"]);
    // release-cadence reads the release PR's check rollup and the merge
    // queue, never a check on main's commit.
    const cadence = ci("release-cadence.ts");
    expect(cadence).toContain("statusCheckRollup");
    expect(cadence).toContain("mergeQueue(branch: $branch)");
  });
  it("test: six server shards, both dashboard shards, the remaining packages and isolated CPU budgets", () => {
    const job = w.jobs["test-shard"];
    expect(Object.keys(job.strategy.matrix)).toEqual(["shard"]);
    expect(JSON.stringify(job)).not.toContain("continue-on-error");
    expect(job.strategy.matrix.shard).toEqual([
      "server-1",
      "server-2",
      "server-3",
      "server-4",
      "server-5",
      "server-6",
      "dashboard-1",
      "dashboard-2",
      "rest",
      "cpu",
    ]);
    expect(job.strategy["fail-fast"]).toBe(false);
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = job.steps;
    const suite = steps.find((s) => s.id === "suite");
    expect(suite.run).toBe("bash scripts/ci/test-affected.sh");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(suite.env.BASE_SHA).toBe(
      "${{ github.event.pull_request.base.sha }}",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(suite.env.TEST_SHARD).toBe("${{ matrix.shard }}");
    expect(suite.if).toContain("steps.ro.outputs.release_only != 'true'");
    const hermes = steps.find((s) => s.id === "hermes");
    expect(hermes.if).toContain("matrix.shard == 'rest'");
    expect(hermes.if).toContain("steps.ro.outputs.release_only != 'true'");
    expect(steps.some((s) => s.run === "pnpm test")).toBe(false);
    // test:cpu runs only in its own shard, never after another suite.
    expect(JSON.stringify(steps)).not.toContain("test:cpu");
    const sh = ci("test-affected.sh");
    expect(sh).toContain(
      '[ "${GITHUB_EVENT_NAME:-}" = pull_request ] || everything',
    );
    expect(sh).toContain('--filter "...[$BASE_SHA]"');
    expect(sh).toContain("pnpm --filter @oa/server test:cpu");
  });
  it("e2e fails only when a shard did: the report is its own job", () => {
    // Run 45756613297 attempt 1: every shard passed, but one shard's blob zip
    // was truncated and the report merge failed the required check. Nothing
    // but the shard result may decide e2e, so the report has its own job.
    const steps = w.jobs.e2e.steps as { name?: string }[];
    expect(steps.map((s) => s.name)).toEqual(["Every shard passed"]);
    const report = w.jobs["e2e-report"];
    expect(report.needs).toEqual(["e2e-shard", "e2e-hosted"]);
    expect(report.if).toBe("${{ !cancelled() }}");
    const reportSteps = report.steps as {
      id?: string;
      if?: string;
      run?: string;
      uses?: string;
      with?: { path?: string };
    }[];
    expect(
      reportSteps.some((s) => s.run === "bash scripts/ci/e2e.sh merge"),
    ).toBe(true);
    // #3414: download into a staging dir, validate ZIPs, and retry once on
    // partial download so truncated archives never reach playwright merge-reports.
    const dl = reportSteps.find((s) => s.id === "blobs");
    expect(dl?.with?.path).toContain("blob-stage");
    const retry = reportSteps.find((s) => s.id === "blobs_retry");
    expect(retry?.if).toContain("steps.blobs.outcome != 'success'");
    expect(
      reportSteps.filter((s) => s.run?.includes("e2e.sh stage-blobs")).length,
    ).toBe(2);
  });
  it("e2e.sh stage-blobs keeps intact ZIPs, drops truncated ones, and merges across retries (#3414)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oa-e2e-stage-"));
    const blobs = join(tmp, "blobs");
    const src1 = join(tmp, "stage1");
    const src2 = join(tmp, "stage2");
    const payload = join(tmp, "a.txt");
    writeFileSync(payload, "ok\n");
    const makeZip = (dest: string) => {
      execFileSync("mkdir", ["-p", dirname(dest)]);
      execFileSync("zip", ["-q", dest, payload]);
    };
    // Attempt 1: shard-1 intact, shard-2 truncated (missing EOCD).
    makeZip(join(src1, "real", "shard-1.zip"));
    makeZip(join(src1, "real", "shard-2.zip"));
    const full = readFileSync(join(src1, "real", "shard-2.zip"));
    writeFileSync(
      join(src1, "real", "shard-2.zip"),
      full.subarray(0, Math.floor(full.length / 2)),
    );
    const r1 = spawnSync(
      "bash",
      [join(root, "scripts/ci/e2e.sh"), "stage-blobs", src1],
      {
        env: { ...process.env, E2E_BLOB_DIR: blobs },
        encoding: "utf8",
      },
    );
    expect(r1.status).toBe(0);
    expect(existsSync(join(blobs, "real", "shard-1.zip"))).toBe(true);
    expect(existsSync(join(blobs, "real", "shard-2.zip"))).toBe(false);
    expect(existsSync(src1)).toBe(false);
    expect(r1.stderr).toContain("skipping incomplete archive real/shard-2.zip");

    // Retry: shard-2 is now intact and joins shard-1.
    makeZip(join(src2, "real", "shard-2.zip"));
    const r2 = spawnSync(
      "bash",
      [join(root, "scripts/ci/e2e.sh"), "stage-blobs", src2],
      {
        env: { ...process.env, E2E_BLOB_DIR: blobs },
        encoding: "utf8",
      },
    );
    expect(r2.status).toBe(0);
    expect(existsSync(join(blobs, "real", "shard-1.zip"))).toBe(true);
    expect(existsSync(join(blobs, "real", "shard-2.zip"))).toBe(true);
    expect(existsSync(src2)).toBe(false);
  });
  it("e2e.sh merge filters out truncated ZIPs before calling playwright merge-reports (#3414)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oa-e2e-merge-"));
    const blobs = join(tmp, "blobs");
    const bin = join(tmp, "bin");
    const log = join(tmp, "seen.txt");
    const payload = join(tmp, "a.txt");
    writeFileSync(payload, "ok\n");
    execFileSync("mkdir", [
      "-p",
      bin,
      join(blobs, "mock"),
      join(blobs, "real"),
    ]);
    execFileSync("zip", ["-q", join(blobs, "mock", "shard-1.zip"), payload]);
    writeFileSync(
      join(blobs, "mock", "shard-2.zip"),
      Buffer.from("PK\x03\x04truncated"),
    );
    writeFileSync(join(blobs, "real", "shard-1.zip"), Buffer.from("not-a-zip"));
    // Stub pnpm: record the exact zip filenames passed to merge-reports.
    const fakePnpm = join(bin, "pnpm");
    writeFileSync(
      fakePnpm,
      `#!/usr/bin/env bash\ndir="\${@: -1}"\nls "$dir" >> "${log}"\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", [join(root, "scripts/ci/e2e.sh"), "merge"], {
      env: {
        ...process.env,
        E2E_BLOB_DIR: blobs,
        PATH: `${bin}:${process.env.PATH}`,
      },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(readFileSync(log, "utf8").trim()).toBe("shard-1.zip");
    expect(r.stderr).toContain("skipping incomplete archive");
    expect(r.stderr).toContain("no intact archives for real; skipping");
  });
  it("runs on merge_group so the merge queue gets its required checks", () => {
    expect(triggers(w)).toContain("merge_group");
  });
  it("released-migrations-frozen runs the script on a full-history checkout", () => {
    const job = w.jobs["released-migrations-frozen"];
    expect(job.if).toBeUndefined();
    expect(job.steps[0].with["fetch-depth"]).toBe(0);
    expect(JSON.stringify(job.steps)).toContain(
      "scripts/ci/released-migrations-frozen.sh",
    );
  });
  it("migrations-additive runs the removal check on a full-history checkout (#3711)", () => {
    const job = w.jobs["migrations-additive"];
    expect(job.if).toBeUndefined();
    expect(job.steps[0].with["fetch-depth"]).toBe(0);
    expect(JSON.stringify(job.steps)).toContain(
      "pnpm check-migrations-additive",
    );
  });
  it("defines at least the five required jobs", () => {
    expect(Object.keys(w.jobs)).toEqual(
      expect.arrayContaining(["build", "e2e", "lint", "test", "typecheck"]),
    );
  });
  // #1213: the migration timing job filters by path inside the job, so it
  // always reports (a filtered-out workflow would leave a required check
  // pending, a skipped job would pass one); any diff error means run.
  it("migration-timing always runs and decides its path filter inside", () => {
    const job = w.jobs["migration-timing"];
    expect(job).toBeDefined();
    expect(job.if).toBeUndefined();
    expect(job.needs).toBeUndefined();
    expect(w.on.pull_request?.paths).toBeUndefined();
    expect(w.on.merge_group?.paths).toBeUndefined();
    expect(JSON.stringify(job)).not.toContain("continue-on-error");
    expect(JSON.stringify(job)).not.toContain("secrets.");
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = job.steps;
    const changed = steps.find((s) => s.id === "changed");
    expect(changed.run).toMatch(/^run=true\n/);
    expect(changed.run).toContain("apps/server/migrations/");
    const time = steps.find((s) =>
      (s.run ?? "").includes("migration-timing.ts --seed-file"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(time.if).toBe("${{ steps.changed.outputs.run == 'true' }}");
  });
  // P3 T16 (#605) / #3706: the server authz matrix runs default + hosted suites
  // in parallel across two shards; `authz-matrix` aggregates them as the
  // required check (same pattern as `test` and `e2e`).
  it("authz-matrix-shard runs default + hosted authz suites in parallel and authz-matrix aggregates them", () => {
    const shard = w.jobs["authz-matrix-shard"];
    expect(shard).toBeDefined();
    expect(shard.if).toBeUndefined();
    expect(shard.needs).toBeUndefined();
    expect(shard.strategy["fail-fast"]).toBe(false);
    expect(shard.strategy.matrix.suite).toEqual(["default", "hosted"]);
    expect(JSON.stringify(shard)).not.toContain("continue-on-error");
    expect(JSON.stringify(shard)).not.toContain("secrets.");
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const runs = shard.steps.map((s: any) => s.run ?? "");
    expect(runs).toContain("pnpm install --frozen-lockfile");
    expect(runs).toContain("pnpm --filter @oa/server test:authz");
    expect(runs).toContain("pnpm --filter @oa/server test:authz:hosted");
    const gate = w.jobs["authz-matrix"];
    expect(gate).toBeDefined();
    expect(gate.needs).toEqual(["authz-matrix-shard"]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(gate.if).toBe("${{ always() }}");
    expect(JSON.stringify(gate)).not.toContain("continue-on-error");
    expect(JSON.stringify(gate)).not.toContain("secrets.");
  });
  it("lint job runs actionlint at a pinned version with checksum", () => {
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const step = w.jobs.lint.steps.find((s: any) =>
      (s.run ?? "").includes("actionlint"),
    );
    expect(step).toBeDefined();
    expect(step.env.ACTIONLINT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(step.env.ACTIONLINT_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(step.run).not.toMatch(/latest/);
    expect(step.run).toContain("sha256sum -c");
    expect(step.run).toContain("command -v shellcheck");
    expect(step.run).toContain(".github/workflows/*.yml");
  });
  it("the actionlint download retries transient and connection errors", () => {
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const step = w.jobs.lint.steps.find((s: any) =>
      (s.run ?? "").includes("actionlint"),
    );
    const curl = /curl [^\n]*\\\n[^\n]*/.exec(step.run)?.[0] ?? "";
    expect(curl).toMatch(/--retry 5 /);
    expect(curl).toContain("--retry-all-errors");
    // -f stays: an HTTP error that outlasts the retries still fails the step.
    expect(curl).toMatch(/ -[a-zA-Z]*f/);
  });
  // public-only is a seconds-long guard that the hosted paths are absent. It
  // runs on every event with no path filter, and nothing waits on it.
  it("public-only always runs the guard and needs nothing from it", () => {
    const job = w.jobs["public-only"];
    expect(job.if).toBeUndefined();
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = job.steps;
    for (const s of steps) expect(s.if, "no step is gated").toBeUndefined();
    expect(steps.some((s) => s.id === "changed")).toBe(false);
    // Nothing waits on it: a skipped job must not hold an aggregate.
    for (const [name, j] of Object.entries<{ needs?: string | string[] }>(
      w.jobs,
    ))
      expect([j.needs ?? []].flat(), `${name} needs`).not.toContain(
        "public-only",
      );
  });
  // release-cadence reads main's required checks with its job token: a
  // contents-read job token proves on every run that it can.
  it("cadence-rules-read reads main's rules with a contents-read job token, and nothing needs it", () => {
    const job = w.jobs["cadence-rules-read"];
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.if).toBeUndefined();
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = job.steps;
    expect(steps).toHaveLength(1);
    expect(steps[0].env.GH_TOKEN).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ github.token }}",
    );
    expect(steps[0].run).toContain("rules/branches/main");
    // Every page, as the planner reads it.
    expect(steps[0].run).toContain("gh api --paginate");
    expect(steps[0].run).toContain('select(.type == "required_status_checks")');
    for (const [name, j] of Object.entries<{ needs?: string | string[] }>(
      w.jobs,
    ))
      expect([j.needs ?? []].flat(), `${name} needs`).not.toContain(
        "cadence-rules-read",
      );
  });
  // #2568: the updater's tests on the lowest Node the bus allows. Informational:
  // nothing waits on it, and it decides its path filter inside.
  it("bus-lowest-node runs the updater tests on the sigstore Node floor, and nothing needs it", () => {
    const job = w.jobs["bus-lowest-node"];
    expect(job).toBeDefined();
    expect(job.if).toBeUndefined();
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = job.steps;
    const setup = steps.find((s) => String(s.uses).includes("setup-node"));
    const floor = /"\^(22\.\d+\.\d+) /.exec(
      read("packages/bus-daemon/src/update/verify.ts"),
    )?.[1];
    expect(floor).toBeDefined();
    expect(setup.with["node-version"]).toBe(floor);
    expect(setup.with).not.toHaveProperty("node-version-file");
    // The bus allows the floor: packages/bus-cli engines is ">=22".
    const engines = JSON.parse(read("packages/bus-cli/package.json")).engines
      .node as string;
    expect(engines).toMatch(/^>=22(\.\d+)*$/);
    const run = steps.find((s) => String(s.run).includes("vitest"));
    expect(run["working-directory"]).toBe("packages/bus-daemon");
    expect(run.run).toContain("test/update-*.test.ts");
    for (const [name, j] of Object.entries<{ needs?: string | string[] }>(
      w.jobs,
    ))
      expect([j.needs ?? []].flat(), `${name} needs`).not.toContain(
        "bus-lowest-node",
      );
  });
  it("e2e shards run both Playwright suites locally, in the pinned Playwright image", () => {
    const job = w.jobs["e2e-shard"];
    expect(Object.keys(job.strategy.matrix).sort()).toEqual(["shard", "suite"]);
    expect(JSON.stringify(job)).not.toContain("continue-on-error");
    // Eight shards on every event but a pull request, which runs the one-shard
    // smoke (see "pull request smoke" below for the exact expressions).
    const SHARDS = [1, 2, 3, 4, 5, 6, 7, 8];
    expect(job["timeout-minutes"]).toBe(25);
    expect(job.strategy["fail-fast"]).toBe(false);
    // Browsers and their OS deps come baked into the image, pinned by digest:
    // no apt step, so a slow Ubuntu mirror can't eat the job's budget (#462).
    expect(job.container.image).toMatch(
      /^mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+-noble@sha256:[0-9a-f]{64}$/,
    );
    expect(job.container.options ?? "").toContain("--ipc=host");
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = job.steps;
    const runs = steps.map((s) => s.run ?? "");
    const at = (needle: string) => runs.findIndex((r) => r.includes(needle));
    const order = [
      "pnpm install --frozen-lockfile",
      "e2e.sh version",
      "e2e.sh install",
      "e2e.sh hosts",
      "e2e.sh mock",
      "e2e.sh real",
    ].map(at);
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Both run on a PR. On separate runners, each partition runs exactly once.
    // A mock failure must not skip the real suite; a failed browser install must.
    expect(steps[order[2] as number].id).toBe("install");
    expect(steps[order[4] as number].if).toMatch(
      /^\$\{\{ matrix\.suite != 'real' && steps\.ro\.outputs\.release_only != 'true' && steps\.docs\.outputs\.docs_only != 'true' && steps\.e2e\.outputs\.run != 'false' \}\}$/,
    );
    expect(steps[order[5] as number].if).toMatch(
      /^\$\{\{ !cancelled\(\) && matrix\.suite != 'mock' && steps\.ro\.outputs\.release_only != 'true' && steps\.docs\.outputs\.docs_only != 'true' && steps\.e2e\.outputs\.run != 'false' && steps\.install\.outcome == 'success' \}\}$/,
    );
    // Pull requests may skip the browser suites, decided inside the job by
    // e2e-affected.sh: every step after it runs unless it said exactly
    // run=false, so a missing output or an error runs them.
    const pick = steps.findIndex((s) => s.id === "e2e");
    expect(steps[pick].run).toBe("bash scripts/ci/e2e-affected.sh");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(steps[pick].env.BASE_SHA).toBe(
      "${{ github.event.pull_request.base.sha }}",
    );
    expect(pick).toBeLessThan(at("pnpm install --frozen-lockfile"));
    for (const st of steps.slice(pick + 1)) {
      const cond = String(st.if ?? "");
      if (cond === "failure()") continue;
      if (st.name === "browser suites not affected") {
        expect(cond).toContain("steps.e2e.outputs.run == 'false'");
        continue;
      }
      expect(cond, st.name ?? st.run ?? st.uses).toContain(
        "steps.e2e.outputs.run != 'false'",
      );
    }
    // No browser cache and no --with-deps: the image already has both.
    expect(
      steps.some((s) => (s.with?.path ?? "").includes("ms-playwright")),
    ).toBe(false);
    // The image tag must be the version the dashboard pins.
    const img = /playwright:v(\d+\.\d+\.\d+)-noble/.exec(job.container.image);
    const pkg = JSON.parse(read("apps/dashboard/package.json"));
    expect(img?.[1]).toBe(pkg.devDependencies["@playwright/test"]);
    const uploads = steps.filter((s) =>
      (s.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    // Each shard's blob report (merged by `e2e`), and its traces on failure.
    expect(uploads.map((u) => u.with.path)).toEqual([
      "apps/dashboard/blob-report",
      "apps/dashboard/test-results",
    ]);
    // The two suites now upload from different runners with the same index.
    expect(uploads.map((u) => u.with.name)).toEqual([
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "blob-report-${{ matrix.suite }}-${{ matrix.shard }}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "test-results-${{ matrix.suite }}-${{ matrix.shard }}",
    ]);
    expect(uploads[1].if).toBe("failure()");
    // Unsharded browser suites spread across shards 1-3 (#3706): ui on 1,
    // landing on 2, spaces on 3.
    const shardsRunning = (name: string) => {
      const step = steps.find(
        (s) => s.run === `bash scripts/ci/e2e.sh ${name}`,
      );
      const cond = step.if as string;
      expect(cond).toContain("matrix.suite == 'real' && matrix.shard == ");
      const picks = [...cond.matchAll(/matrix\.shard == (\S+)/g)].map((m) =>
        Number(m[1]),
      );
      expect(picks).toHaveLength(1);
      return SHARDS.filter((n) => picks.includes(n));
    };
    expect(shardsRunning("ui")).toEqual([1]);
    expect(shardsRunning("landing")).toEqual([2]);
    expect(shardsRunning("spaces")).toEqual([3]);
    // Local wrangler dev only: no secrets, nothing pointing at staging.
    const s = JSON.stringify(job);
    expect(s).not.toContain("secrets.");
    expect(s).not.toContain("staging");
    expect(ci("e2e.sh")).not.toContain("--with-deps");
    // The deleted hosted package has no step left.
    expect(ci("e2e.sh")).not.toContain("provisioning");
    expect(ci("e2e.sh")).toContain("PLAYWRIGHT_IMAGE_VERSION");
  });
  // The pull request smoke: pull requests run only the @smoke tests on one
  // shard; the merge queue and every other event run the whole suite on eight.
  describe("pull request smoke", () => {
    const job = () => w.jobs["e2e-shard"];
    it("only a pull request combines both suites on one runner, otherwise each gets eight shards", () => {
      expect(job().strategy.matrix.suite).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ fromJSON(github.event_name == 'pull_request' && '[\"both\"]' || '[\"mock\", \"real\"]') }}",
      );
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(job().strategy.matrix.shard).toBe(
        "${{ fromJSON(github.event_name == 'pull_request' && '[1]' || '[1, 2, 3, 4, 5, 6, 7, 8]') }}",
      );
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(job().env.E2E_SHARD).toBe(
        "${{ matrix.shard }}/${{ github.event_name == 'pull_request' && 1 || 8 }}",
      );
      // Decided inside the job: no job-level if (a skipped job passes a
      // required check), and the aggregate and its name are unchanged.
      expect(job().if).toBeUndefined();
      expect(w.jobs.e2e.needs).toEqual(["e2e-shard", "e2e-hosted"]);
      // The workflow never names the filter: only e2e.sh applies it.
      expect(JSON.stringify(job())).not.toContain("@smoke");
      expect(JSON.stringify(job())).not.toContain("--grep");
    });
    it("runs one independent hosted shard on every PR, even when the main browser suites skip", () => {
      const hosted = w.jobs["e2e-hosted"];
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(hosted.if).toBe("${{ github.event_name == 'pull_request' }}");
      expect(hosted.needs).toBeUndefined();
      expect(hosted.strategy).toBeUndefined();
      expect(hosted.container).toEqual(job().container);
      expect(hosted.env).toMatchObject({
        E2E_SHARD: "1/1",
        PLAYWRIGHT_IMAGE_VERSION: job().env.PLAYWRIGHT_IMAGE_VERSION,
      });
      const steps: { run?: string; if?: string; with?: { name?: string } }[] =
        hosted.steps;
      expect(steps.filter((s) => s.run && !s.if).map((s) => s.run)).toEqual([
        "pnpm install --frozen-lockfile",
        "bash scripts/ci/e2e.sh install",
        "bash scripts/ci/e2e.sh hosts",
        "bash scripts/ci/e2e.sh hosted",
      ]);
      expect(steps.some((s) => s.with?.name === "blob-report-hosted")).toBe(
        true,
      );
      expect(JSON.stringify(hosted)).not.toContain("secrets.");
    });
    // Runs e2e.sh with a stand-in pnpm that records its arguments. For
    // `--list` it prints `list` (default: two tests) and exits `listExit`.
    const LIST2 = JSON.stringify({
      suites: [{ specs: [{}], suites: [{ specs: [{}] }] }],
    });
    const run = (
      suite: string,
      event: string | undefined,
      o: { list?: string; listExit?: number } = {},
    ) => {
      const dir = mkdtempSync(join(tmpdir(), "e2e-smoke-"));
      const log = join(dir, "args");
      writeFileSync(join(dir, "list.json"), o.list ?? LIST2);
      writeFileSync(
        join(dir, "pnpm"),
        `#!/usr/bin/env bash\necho "$*" >> "${log}"\ncase " $* " in *" --list "*) cat "${join(dir, "list.json")}"; exit ${o.listExit ?? 0};; esac\n`,
        { mode: 0o755 },
      );
      const env: Record<string, string> = {
        PATH: `${dir}:${process.env.PATH}`,
        HOME: dir,
      };
      if (event !== undefined) env.GITHUB_EVENT_NAME = event;
      const r = spawnSync("bash", [join(root, "scripts/ci/e2e.sh"), suite], {
        env,
        encoding: "utf8",
      });
      const calls = existsSync(log)
        ? readFileSync(log, "utf8").trim().split("\n")
        : [];
      return { status: r.status, calls, stderr: r.stderr };
    };
    // The playwright runs (not the lists, not the runtime build before them).
    const ran = (r: ReturnType<typeof run>) =>
      r.calls
        .filter((c) => c.includes("playwright test") && !c.includes("--list"))
        .join("\n");
    it("a pull request lists, then runs @smoke on the mock and real suites (real: Chromium only)", () => {
      const mock = run("mock", "pull_request");
      expect(mock.status).toBe(0);
      expect(mock.calls.some((c) => c.includes("--grep @smoke --list"))).toBe(
        true,
      );
      expect(ran(mock)).toContain("playwright test --grep @smoke");
      expect(mock.calls.join("\n")).not.toContain("--project");
      const real = run("real", "pull_request");
      expect(real.status).toBe(0);
      // The list and the run use the same config and project.
      expect(real.calls.join("\n")).toContain(
        "playwright test -c playwright.real.config.ts --grep @smoke --project chromium --list",
      );
      expect(ran(real)).toContain("--grep @smoke --project chromium");
    });
    it("builds shared before listing and running only hosted Chromium smoke, including locally", () => {
      for (const event of ["pull_request", undefined]) {
        const hosted = run("hosted", event);
        const cmd =
          "--filter @oa/dashboard exec playwright test -c playwright.hosted.config.ts --grep @smoke --project chromium";
        expect(hosted.status).toBe(0);
        expect(hosted.calls).toEqual([
          "--filter @oa/shared build",
          `${cmd} --list --reporter=json`,
          cmd,
        ]);
      }
    });
    it("a smoke selection of 0 tests, an unreadable list, or a failed list fails before the run", () => {
      for (const suite of ["mock", "real", "hosted"]) {
        for (const o of [
          { list: JSON.stringify({ suites: [] }) },
          { list: JSON.stringify({ suites: [{ specs: [] }] }) },
          { list: "not json" },
          { list: "" },
          { list: JSON.stringify({}) },
          { list: LIST2, listExit: 1 },
          // Playwright exits 0 for an empty selection with --shard, so exit
          // codes alone prove nothing: a zero count is what must fail.
          { list: JSON.stringify({ suites: [] }), listExit: 0 },
        ]) {
          const r = run(suite, "pull_request", o);
          expect(r.status, `${suite} ${JSON.stringify(o)}`).not.toBe(0);
          expect(r.stderr).toContain("e2e:");
          expect(ran(r), `${suite} ${JSON.stringify(o)}`).toBe("");
        }
      }
    });
    it("a pull request skips spaces, ui and landing", () => {
      for (const suite of ["spaces", "ui", "landing"]) {
        const r = run(suite, "pull_request");
        expect(r.status).toBe(0);
        expect(r.calls, suite).toEqual([]);
      }
    });
    it("every other event, an empty or a missing one runs everything and never lists", () => {
      for (const event of [
        "merge_group",
        "workflow_dispatch",
        "push",
        "pull_request_target",
        "Pull_Request",
        "pull_request ",
        "",
        undefined,
      ]) {
        for (const suite of ["mock", "real"]) {
          // Even a list that would be empty changes nothing here.
          const r = run(suite, event, { list: "", listExit: 1 });
          const all = r.calls.join("\n");
          expect(r.status, `${suite} on ${event}`).toBe(0);
          expect(all, `${suite} on ${event}`).toContain("playwright test");
          expect(all, `${suite} on ${event}`).not.toContain("--list");
          expect(all, `${suite} on ${event}`).not.toContain("@smoke");
          expect(all, `${suite} on ${event}`).not.toContain("--grep");
          expect(all, `${suite} on ${event}`).not.toContain("--project");
        }
        for (const suite of ["spaces", "ui", "landing"])
          expect(run(suite, event).calls, `${suite} on ${event}`).not.toEqual(
            [],
          );
      }
    });
    it("the workflow and the script never rely on Playwright's empty-selection exit", () => {
      expect(ci("e2e.sh")).not.toContain("--pass-with-no-tests");
      expect(ci("e2e.sh")).not.toContain("passWithNoTests");
      // A local smoke run also leaves a playwright-report directory here.
      const cfgs = readdirSync(join(root, "apps/dashboard"), {
        withFileTypes: true,
      });
      for (const c of cfgs)
        if (c.isFile() && c.name.startsWith("playwright"))
          expect(read(`apps/dashboard/${c.name}`)).not.toContain(
            "passWithNoTests",
          );
    });
    it("the smoke set is not empty and not large", () => {
      const dir = join(root, "apps/dashboard/e2e");
      const files: string[] = [];
      const walk = (d: string) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name);
          if (e.isDirectory()) {
            if (e.name !== "staging") walk(p);
          } else if (e.name.endsWith(".spec.ts")) files.push(p);
        }
      };
      walk(dir);
      const tagged = files.reduce(
        (n, f) => n + (readFileSync(f, "utf8").match(/"@smoke"/g) ?? []).length,
        0,
      );
      // Source count: a few looped tests carry a tag on one iteration only.
      expect(tagged).toBeGreaterThan(0);
      expect(tagged).toBeLessThanOrEqual(60);
      // The separate spaces suite still runs whole in the merge queue.
      expect(
        files.filter(
          (f) =>
            /"@smoke"/.test(readFileSync(f, "utf8")) && f.includes("/spaces/"),
        ),
      ).toEqual([]);
    });
  });
  describe("release-only fast path", () => {
    const REQUIRED = [
      "lint",
      "typecheck",
      "test",
      "build",
      "e2e",
      "authz-matrix",
    ];
    // `e2e`, `test`, and `authz-matrix` are aggregates (below); their shards do the heavy work.
    const HEAVY = [
      "typecheck",
      "test-shard",
      "build",
      "e2e-shard",
      "authz-matrix-shard",
    ];
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    type Step = any;
    const raw = read(".github/workflows/ci.yml");
    const steps = (job: string): Step[] => w.jobs[job].steps;
    const ro = (job: string): Step =>
      steps(job).find((s) => s.id === "ro") as Step;

    it("the required job names still exist", () => {
      expect(Object.keys(w.jobs)).toEqual(expect.arrayContaining(REQUIRED));
    });
    it("no required job has a job-level if or needs (a skipped job counts as passing)", () => {
      for (const j of REQUIRED.filter(
        (j) => j !== "e2e" && j !== "test" && j !== "authz-matrix",
      )) {
        expect(w.jobs[j].if, `${j} if`).toBeUndefined();
        expect(w.jobs[j].needs, `${j} needs`).toBeUndefined();
      }
      expect(w.jobs["test-shard"].if).toBeUndefined();
      expect(w.jobs["test-shard"].needs).toBeUndefined();
      expect(w.jobs["e2e-shard"].if).toBeUndefined();
      expect(w.jobs["e2e-shard"].needs).toBeUndefined();
      expect(w.jobs["authz-matrix-shard"].if).toBeUndefined();
      expect(w.jobs["authz-matrix-shard"].needs).toBeUndefined();
      expect(w.jobs.changes).toBeUndefined();
    });
    // The one exception, and why it can't pass by being skipped: `e2e` always
    // runs (never skipped), and its first, ungated step fails unless every
    // shard succeeded, so a skipped, cancelled or failed shard fails it.
    it("e2e is the aggregate of the shards: always runs, passes only when all passed", () => {
      const job = w.jobs.e2e;
      expect(job.needs).toEqual(["e2e-shard", "e2e-hosted"]);
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(job.if).toBe("${{ always() }}");
      const [gate] = steps("e2e");
      expect(gate.if).toBeUndefined();
      expect(gate["continue-on-error"]).toBeUndefined();
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.SHARDS).toBe("${{ needs.e2e-shard.result }}");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.HOSTED).toBe("${{ needs.e2e-hosted.result }}");
      const passes = (event: string, shards: string, hosted: string) =>
        spawnSync("bash", ["-e", "-c", gate.run], {
          env: { GITHUB_EVENT_NAME: event, SHARDS: shards, HOSTED: hosted },
        }).status === 0;
      expect(passes("pull_request", "success", "success")).toBe(true);
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(passes("pull_request", "success", result)).toBe(false);
        expect(passes("pull_request", result, "success")).toBe(false);
        expect(passes("merge_group", result, "skipped")).toBe(false);
      }
      expect(passes("merge_group", "success", "skipped")).toBe(true);
      expect(passes("workflow_dispatch", "success", "skipped")).toBe(true);
      expect(JSON.stringify(job)).not.toContain("secrets.");
    });
    // Same for `test` (#965): it always runs, and its first, ungated step
    // fails unless every test shard succeeded.
    it("test is the aggregate of its shards: always runs, passes only when all passed", () => {
      const job = w.jobs.test;
      // #2994: the packed bus joins the gate, so a missing bundle alias fails a PR.
      expect(job.needs).toEqual([
        "test-shard",
        "released-migrations-frozen",
        "migrations-additive",
        "pack-bus",
        "hosted-contract-gate",
        "dafny-policy",
      ]);
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(job.if).toBe("${{ always() }}");
      expect(steps("test")).toHaveLength(1);
      const [gate] = steps("test");
      expect(gate.if).toBeUndefined();
      expect(gate["continue-on-error"]).toBeUndefined();
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.SHARDS).toBe("${{ needs.test-shard.result }}");
      // #2258: `test` is the required check, so the frozen-migrations job gates through it.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.FROZEN).toBe(
        "${{ needs.released-migrations-frozen.result }}",
      );
      // #3711: the two-release removal check gates through `test` too.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.ADDITIVE).toBe("${{ needs.migrations-additive.result }}");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.PACKED).toBe("${{ needs.pack-bus.result }}");
      // The contract gate blocks through `test` once it enforces.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.GATE).toBe("${{ needs.hosted-contract-gate.result }}");
      // #6209: Dafny Z3 verification and policy.mjs drift check gate through `test`.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(gate.env.DAFNY).toBe("${{ needs.dafny-policy.result }}");
      expect(gate.run).toMatch(
        /^\[ "\$SHARDS" = success \] && \[ "\$FROZEN" = success \] && \[ "\$ADDITIVE" = success \] && \[ "\$PACKED" = success \] && \[ "\$GATE" = success \] && \[ "\$DAFNY" = success \]$/m,
      );
      expect(JSON.stringify(job)).not.toContain("secrets.");
    });
    it("dafny-policy pins path filter, sha256sum, Z3 verify, and deterministic policy.mjs drift check (#6209)", () => {
      const job = w.jobs["dafny-policy"];
      expect(job).toBeDefined();
      const jobSteps = steps("dafny-policy");
      const [checkout] = jobSteps;
      expect(String(checkout.uses)).toMatch(/^actions\/checkout@/);
      expect(checkout.with["fetch-depth"]).toBe(0);
      expect(checkout.with["persist-credentials"]).toBe(false);

      const changed = jobSteps.find((s) => s.id === "changed");
      expect(changed).toBeDefined();
      expect(changed.run).toContain("apps/server/src/auth/dafny-policy/");
      expect(changed.run).toContain("apps/server/src/auth/policy\\.ts");
      expect(changed.run).toContain(
        "apps/server/scripts/gen-dafny-policy\\.mjs",
      );

      const install = jobSteps.find((s) => s.name?.includes("Dafny 4.11.0"));
      expect(install).toBeDefined();
      expect(install.env.DAFNY_VERSION).toBe("4.11.0");
      expect(install.env.DAFNY_SHA256).toMatch(/^[a-f0-9]{64}$/);
      expect(install.run).toContain("sha256sum -c -");

      const verify = jobSteps.find((s) => s.name?.includes("PolicyLaws.dfy"));
      expect(verify).toBeDefined();
      expect(verify.run).toContain("PolicyLaws.dfy");

      const regen = jobSteps.find((s) => s.name?.includes("policy.mjs"));
      expect(regen).toBeDefined();
      expect(regen.run).toContain("gen-dafny-policy.mjs");
      expect(regen.run).toContain(
        "git diff --exit-code apps/server/src/auth/dafny-policy/policy.mjs",
      );
    });
    it("pack-bus pins the path filter, npm pack, bundle resolve check, empty-folder install, and --version (#2999)", () => {
      const job = w.jobs["pack-bus"];
      expect(job).toBeDefined();
      const jobSteps = steps("pack-bus");
      const [checkout] = jobSteps;
      expect(String(checkout.uses)).toMatch(/^actions\/checkout@/);
      expect(checkout.with["fetch-depth"]).toBe(0);
      expect(checkout.with["persist-credentials"]).toBe(false);

      const changed = jobSteps.find((s) => s.id === "changed");
      expect(changed).toBeDefined();
      expect(changed.run).toContain("packages/bus-");
      expect(changed.run).toContain("packages/shared/");
      expect(changed.run).toContain("pnpm-lock\\.yaml$");
      expect(changed.run).toContain("\\.github/workflows/ci\\.yml$");
      expect(changed.run).toContain("scripts/ci/check-bus-bundle\\.ts$");

      const pack = jobSteps.find((s) =>
        String(s.run ?? "").includes("npm pack"),
      );
      expect(pack).toBeDefined();
      expect(pack.run).toContain('npm pkg set "version=0.0.0-pr"');
      expect(pack.run).toContain("npm pack --pack-destination");
      expect(pack.run).toContain('mkdir -p "$out" "$clean"');
      expect(pack.run).toContain('cd "$clean"');
      expect(pack.run).toContain("npm init -y");
      expect(pack.run).toContain('npm install --ignore-scripts "$tgz"');
      expect(pack.run).toContain(
        "node --experimental-import-meta-resolve --experimental-strip-types",
      );
      expect(pack.run).toContain("scripts/ci/check-bus-bundle.ts");
      expect(pack.run).toContain(
        '--installed "$clean/node_modules/@open-artifacts/bus"',
      );
      expect(pack.run).toContain("./node_modules/.bin/oa-bus --version");
      expect(pack.run).toContain("oa-bus 0.0.0-pr");
      expect(pack.run).toContain("./node_modules/.bin/oa-bus doctor");
      expect(JSON.stringify(job)).not.toContain("secrets.");
    });
    it("the release-only decision follows full checkout, Node setup and the required release check", () => {
      for (const j of HEAVY) {
        const [checkout, ...rest] = steps(j);
        expect(String(checkout.uses), j).toMatch(/^actions\/checkout@/);
        expect(checkout.with["fetch-depth"], j).toBe(0);
        expect(checkout.if, j).toBeUndefined();
        // Only typecheck also verifies the release on the merge-group SHA.
        const before = rest.slice(0, rest.indexOf(ro(j)));
        if (j === "typecheck")
          expect(before.pop()?.run).toContain(
            'node --experimental-strip-types "$policy/scripts/ci/release-commit-changed.ts" --merge-group',
          );
        for (const s of before) {
          expect(String(s.uses), j).toMatch(/^actions\/setup-node@/);
          expect(s.if, j).toBeUndefined();
        }
        expect(rest.indexOf(ro(j)), j).toBeGreaterThan(-1);
      }
    });
    it("the release-only step takes the script from the base sha, never the working tree, and fails closed", () => {
      for (const j of HEAVY) {
        const step = ro(j);
        expect(step.if, j).toBeUndefined();
        expect(step.env.BASE_SHA).toContain(
          "github.event.pull_request.base.sha",
        );
        expect(step.env.BASE_SHA).toContain(
          "github.event.merge_group.base_sha",
        );
        expect(step.env.HEAD_SHA).toContain(
          "github.event.pull_request.head.sha",
        );
        expect(step.env.HEAD_SHA).toContain(
          "github.event.merge_group.head_sha",
        );
        expect(step.run, j).toContain(
          'git show "$BASE_SHA:scripts/ci/release-only.ts"',
        );
        // the copy run is the base's, not scripts/ci/release-only.ts in the checkout
        expect(step.run, j).toContain("$RUNNER_TEMP/release-only.ts");
        expect(step.run, j).not.toMatch(
          /node [^\n]*\bscripts\/ci\/release-only\.ts/,
        );
        // any error or an output other than exactly release-only is full CI
        expect(step.run, j).toContain('[ "$out" = "release-only" ]');
        expect(step.run, j).toMatch(/rel=false/);
        expect(step.run, j).not.toMatch(/set -e\b/);
        // no secrets in this step
        expect(JSON.stringify(step)).not.toMatch(/secrets\./i);
      }
    });
    // #264: e2e-shard runs in a root container, where git refuses the
    // runner-owned workspace ("dubious ownership") unless it is trusted in the
    // HOME the step runs with. Without it the step errors, fails closed, and a
    // release PR runs the whole e2e.
    it("e2e-shard trusts the workspace before the release-only step runs git", () => {
      const run = String(ro("e2e-shard").run);
      expect(w.jobs["e2e-shard"].container).toBeDefined();
      const trust = run.indexOf(
        'git config --global --add safe.directory "$GITHUB_WORKSPACE"',
      );
      expect(trust).toBeGreaterThan(-1);
      expect(trust).toBeLessThan(run.indexOf("git show"));
    });
    it("every heavy step is gated on that step's output, and the echo says main is protected, not that CI passed", () => {
      for (const j of HEAVY) {
        const all = steps(j);
        const note = all.find((s) => s.name === "release-only change");
        expect(note.if, j).toContain("steps.ro.outputs.release_only == 'true'");
        expect(note.run, j).toContain(
          "release-only change: skipped (the base commit is on main, which only the merge queue can update)",
        );
        expect(note.run, j).not.toMatch(/passed|CI at/);
        const gated = all.slice(all.indexOf(ro(j)) + 1);
        for (const s of gated) {
          if (s === note || String(s.if ?? "") === "failure()") continue;
          expect(
            String(s.if ?? ""),
            `${j}: ${s.name ?? s.run ?? s.uses}`,
          ).toContain("steps.ro.outputs.release_only != 'true'");
        }
      }
    });
    it("checks the actual merge-group tree inside required typecheck before any fast path", () => {
      const all = steps("typecheck");
      const guard = all.find((s) =>
        s.run?.includes("release-commit-changed.ts"),
      );
      expect(guard.run).toContain('git archive "$BASE_SHA" scripts/ci');
      expect(guard.run).toContain("--merge-group");
      expect(guard.if).toBe("github.event_name == 'merge_group'");
      expect(guard.env.BASE_SHA).toContain("github.event.merge_group.base_sha");
      expect(guard.env.HEAD_SHA).toContain("github.event.merge_group.head_sha");
      expect(guard.env.GH_TOKEN).toContain("github.token");
      expect(w.jobs.typecheck.permissions).toEqual({
        contents: "read",
        "pull-requests": "read",
      });
      expect(guard["continue-on-error"]).toBeUndefined();
      expect(all.indexOf(guard)).toBeLessThan(all.indexOf(ro("typecheck")));
      expect(
        all.find((s) => s.uses?.startsWith("actions/checkout@")).with[
          "fetch-depth"
        ],
      ).toBe(0);
    });
    it("lint runs in full and checks version consistency", () => {
      expect(w.jobs.lint.needs).toBeUndefined();
      expect(steps("lint").every((s) => s.if === undefined)).toBe(true);
      expect(
        steps("lint").some((s) =>
          String(s.run ?? "").includes("version-consistency.ts"),
        ),
      ).toBe(true);
    });
    it("the fast path is gated only on the release-only step's output, never on labels, the branch name or the author", () => {
      const conds = Object.values(w.jobs).flatMap((j) => {
        const job = j as { if?: unknown; steps?: Step[] };
        return [job.if, ...(job.steps ?? []).map((s) => s.if)].map(String);
      });
      for (const c of conds.filter((c) => c.includes("release_only")))
        expect(c).toMatch(/steps\.ro\.outputs\.release_only/);
      for (const j of HEAVY)
        for (const s of steps(j))
          expect(JSON.stringify([s.if, s.env, s.run])).not.toMatch(
            /labels|head_ref|ref_name|actor|\.user\.|author|release-please--|startsWith\(github\.ref/,
          );
      expect(raw).not.toMatch(/contains\(.*labels/);
    });
  });
  // H-RD: the bundle builder imports @oa/auth-core/domains, which node
  // resolves to auth-core's dist. A job that runs the builder must build it
  // first.
  it("every job that runs the release bundle builder builds @oa/auth-core first", () => {
    const usesProvision = /scripts\/ci\/build-release-bundle\.ts/;
    const builds = /--filter @oa\/auth-core\b[^\n]*\bbuild\b/;
    const seen: string[] = [];
    for (const name of readdirSync(join(root, ".github/workflows")).filter(
      (f) => f.endsWith(".yml"),
    ))
      for (const [job, j] of Object.entries(wf(name).jobs ?? {}))
        for (const [i, st] of (
          (j as { steps?: { run?: string }[] }).steps ?? []
        ).entries()) {
          const run = st.run ?? "";
          const at = run.search(usesProvision);
          if (at < 0) continue;
          seen.push(`${name}:${job}`);
          const before = [
            ...(j as { steps: { run?: string }[] }).steps
              .slice(0, i)
              .map((x) => x.run ?? ""),
            run.slice(0, at),
          ].join("\n");
          expect(builds.test(before), `${name}:${job}`).toBe(true);
        }
    expect(seen.length).toBeGreaterThan(0);
  });

  it("uses node from .nvmrc with pnpm cache", () => {
    const raw = read(".github/workflows/ci.yml");
    expect(raw).toContain("node-version-file: .nvmrc");
    expect(raw).toContain("cache: pnpm");
  });
});

describe("deploy-staging.yml", () => {
  const w = wf("deploy-staging.yml");
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  type Step = any;
  const runs = (id: string): string[] =>
    w.jobs[id].steps.map((s: Step) => s.run ?? "");
  const idx = (id: string, needle: string) =>
    runs(id).findIndex((r) => r.includes(needle));
  it("triggers on push to main with serialized staging concurrency", () => {
    expect(triggers(w)).toContain("push");
    expect(w.on.push.branches).toContain("main");
    expect(w.concurrency).toEqual({
      group: "staging",
      "cancel-in-progress": false,
    });
  });
  it("has deploy then smoke jobs", () => {
    expect(Object.keys(w.jobs)).toEqual(
      expect.arrayContaining(["deploy", "smoke"]),
    );
    expect([w.jobs.smoke.needs].flat()).toContain("deploy");
  });
  it("runs the MCP happy-path suite last among the smoke checks (#1736)", () => {
    const steps = w.jobs.smoke.steps as Step[];
    const h = steps.findIndex((s) =>
      (s.run ?? "").includes("test:e2e:happy-path"),
    );
    expect(h).toBeGreaterThan(idx("smoke", "@oa/server smoke"));
    expect(h).toBeLessThan(idx("smoke", "staging-analytics-token.sh outcome"));
    expect(steps[h]["timeout-minutes"]).toBeGreaterThan(0);
    expect(steps[h].run).toContain("umask 077");
    expect(steps[h].run).toContain("OA_STAGING_PAT_FILE");
    expect(steps[h].run).not.toContain("echo");
  });
  it("deploy steps run build -> migrate -> deploy in order", () => {
    const b = idx("deploy", "pnpm build");
    const m = idx("deploy", "d1 migrations apply open-artifacts-staging");
    const d = idx("deploy", "wrangler deploy");
    expect(b).toBeGreaterThan(-1);
    expect(m).toBeGreaterThan(b);
    expect(d).toBeGreaterThan(m);
    const migrate = runs("deploy")[m] as string;
    const deploy = runs("deploy")[d] as string;
    expect(migrate).toContain("--remote");
    for (const c of [migrate, deploy]) {
      expect(c).toContain("--env staging");
      expect(c).toContain("wrangler.staging.jsonc");
    }
  });
  it("preflights required Worker secrets before migrate and deploy", () => {
    const p = idx("deploy", "staging-preflight.sh");
    expect(p).toBeGreaterThan(idx("deploy", "pnpm build"));
    expect(p).toBeLessThan(idx("deploy", "d1 migrations apply"));
    expect(p).toBeLessThan(idx("deploy", "wrangler deploy"));
    expect(runs("deploy")[p]).toContain("scripts/ci/staging-preflight.sh");
    const step = ci("staging-preflight.sh");
    expect(step).toContain("check-staging-secrets");
    expect(step).toContain("wrangler secret list");
    expect(step).toContain("--format json");
    expect(step).toContain("set -euo pipefail");
    expect(step).toContain("wrangler.staging.jsonc");
    expect(step).toContain("--env staging");
  });
  it("clears conflicting secrets after preflight and before deploy", () => {
    const p = idx("deploy", "staging-preflight.sh");
    const c = idx("deploy", "staging-clear-conflicts.sh");
    expect(c).toBeGreaterThan(p);
    expect(c).toBeLessThan(idx("deploy", "wrangler deploy"));
    const step = ci("staging-clear-conflicts.sh");
    expect(step).toContain("conflicting-secrets");
    expect(step).toContain("set -euo pipefail");
    expect(step).toContain("wrangler secret list");
    expect(step).toContain(
      'wrangler secret delete "$name" -c wrangler.staging.jsonc --env staging',
    );
    expect(step).toContain("--env staging <<< y");
    expect(step).not.toContain("echo y |");
  });
  it("ensures dashboard dist exists before wrangler deploy", () => {
    const e = idx("deploy", "ensure-dashboard-dist.sh");
    expect(e).toBeGreaterThan(idx("deploy", "pnpm build"));
    expect(e).toBeLessThan(idx("deploy", "wrangler deploy"));
    expect(ci("ensure-dashboard-dist.sh")).toContain("index.html");
  });
  it("smoke asserts /auth/login redirects to Cloudflare Access", () => {
    const all = runs("smoke").join("\n") + ci("staging-smoke.sh");
    expect(all).toContain(
      "staging-smoke.sh login https://staging.open-artifacts.com",
    );
    expect(all).toContain("/auth/login");
    expect(all).toMatch(RETRY_FLAGS);
    expect(all).not.toMatch(/\s-[a-zA-Z]*L\b|--location/);
    expect(all).toContain("302");
    expect(all).toContain(
      `sed -n 's/.*"ACCESS_TEAM_DOMAIN": *"\\([^"]*\\)".*/\\1/p' "$config" | head -1`,
    );
    expect(all).toContain("tr -d '\\r'");
    expect(all).toContain("grep -i '^location:'");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell
    expect(all).toContain('[ "${loc#"$prefix"}" != "$loc" ]');
    expect(all).toContain('prefix="https://$team/cdn-cgi/access/sso/oidc/"');
    expect(all).toContain("END{print b}");
    expect(all).toMatch(/[Ll]ocation/);
  });
  it("smoke checks robots on the content host", () => {
    const all = runs("smoke").join("\n");
    expect(all).toContain("robots https://staging-content.open-artifacts.com");
  });
  it("migrate, deploy and smoke are mandatory on main", () => {
    for (const id of ["deploy", "smoke"]) {
      expect(w.jobs[id].if).toBe("github.ref == 'refs/heads/main'");
      expect(w.jobs[id]["continue-on-error"]).toBeUndefined();
      for (const st of w.jobs[id].steps) {
        expect(st.if).toBeUndefined();
        expect(st["continue-on-error"]).toBeUndefined();
        expect(st.run ?? "").not.toContain("|| true");
      }
    }
  });
  it("smoke checks healthz, robots and runs the smoke suite", () => {
    const all = runs("smoke").join("\n") + ci("staging-smoke.sh");
    expect(all).toContain("healthz https://staging.open-artifacts.com");
    expect(all).toMatch(RETRY_FLAGS);
    expect(all).not.toMatch(/\|\s*grep/);
    expect(all).toContain("/robots.txt");
    expect(all).toContain("noindex, nofollow");
    expect(all).toContain("Disallow: /");
    expect(all).toContain("@oa/server smoke");
  });
  it("sets ANALYTICS_TOKEN after deploy and before smoke, step-scoped", () => {
    const steps = w.jobs.deploy.steps as Step[];
    const a = idx("deploy", "staging-analytics-token.sh");
    expect(a).toBeGreaterThan(idx("deploy", "wrangler deploy"));
    expect([w.jobs.smoke.needs].flat()).toContain("deploy");
    expect(steps[a]["working-directory"]).toBe("apps/server");
    expect(steps[a].env).toEqual({
      ANALYTICS_TOKEN: A_TOK,
    });
    const scoped = steps.filter((s: Step) =>
      JSON.stringify(s).includes("secrets.ANALYTICS_TOKEN"),
    );
    expect(scoped).toHaveLength(1);
    expect(JSON.stringify(w.jobs.deploy.env)).not.toContain("ANALYTICS");
    expect(JSON.stringify(w.jobs.smoke)).not.toContain("secrets.ANALYTICS");
    const sh = ci("staging-analytics-token.sh");
    expect(sh).toContain('printf %s "$ANALYTICS_TOKEN" |');
    expect(sh).toContain(
      "wrangler secret put ANALYTICS_TOKEN -c wrangler.staging.jsonc --env staging",
    );
    expect(sh).not.toMatch(/echo[^\n]*\$\{?ANALYTICS_TOKEN/);
    expect(sh).not.toMatch(/set -[a-z]*x/);
  });
  it("a failed ANALYTICS_TOKEN put still runs smoke, then fails the run", () => {
    const steps = w.jobs.deploy.steps as Step[];
    const a = steps[idx("deploy", "staging-analytics-token.sh")];
    expect(a.id).toBe("analytics");
    expect(w.jobs.deploy.outputs?.analytics).toBe(
      "${{ steps.analytics.outputs.analytics }}",
    );
    const s = w.jobs.smoke.steps as Step[];
    const o = s.findIndex((x: Step) =>
      (x.run ?? "").includes("staging-analytics-token.sh outcome"),
    );
    expect(o).toBe(s.length - 2);
    expect(s[o].env).toEqual({
      ANALYTICS_OUTCOME: "${{ needs.deploy.outputs.analytics }}",
    });
    const sh = ci("staging-analytics-token.sh");
    expect(sh).toContain("::error::");
    expect(sh).toContain('>>"$out"');
  });
  it("sets QUONFIG_SDK_KEY after deploy and before smoke, step-scoped", () => {
    const steps = w.jobs.deploy.steps as Step[];
    const q = idx("deploy", "staging-quonfig-sdk-key.sh");
    expect(q).toBeGreaterThan(idx("deploy", "wrangler deploy"));
    expect([w.jobs.smoke.needs].flat()).toContain("deploy");
    expect(steps[q]["working-directory"]).toBe("apps/server");
    expect(steps[q].env).toEqual({
      QUONFIG_SDK_KEY: Q_KEY,
    });
    const scoped = steps.filter((s: Step) =>
      secretRef("QUONFIG_SDK_KEY").test(JSON.stringify(s)),
    );
    expect(scoped).toHaveLength(1);
    expect(JSON.stringify(w.jobs.deploy.env)).not.toContain("QUONFIG");
    expect(
      secretRef("QUONFIG_SDK_KEY").test(JSON.stringify(w.jobs.smoke)),
    ).toBe(false);
    const sh = ci("staging-quonfig-sdk-key.sh");
    expect(sh).toContain('printf %s "$trimmed" | env -u QUONFIG_SDK_KEY');
    expect(sh).toContain(
      "wrangler secret put QUONFIG_SDK_KEY -c wrangler.staging.jsonc --env staging",
    );
    expect(sh).not.toMatch(/echo[^\n]*\$\{?(QUONFIG_SDK_KEY|trimmed)/);
    expect(sh).not.toMatch(/set -[a-z]*x/);
  });
  it("a failed QUONFIG_SDK_KEY put still runs smoke, then fails the run", () => {
    const steps = w.jobs.deploy.steps as Step[];
    const q = steps[idx("deploy", "staging-quonfig-sdk-key.sh")];
    expect(q.id).toBe("quonfig");
    expect(w.jobs.deploy.outputs?.quonfig).toBe(
      "${{ steps.quonfig.outputs.quonfig }}",
    );
    const s = w.jobs.smoke.steps as Step[];
    const o = s.findIndex((x: Step) =>
      (x.run ?? "").includes("staging-quonfig-sdk-key.sh outcome"),
    );
    expect(o).toBe(s.length - 1);
    expect(s[o].env).toEqual({
      QUONFIG_OUTCOME: "${{ needs.deploy.outputs.quonfig }}",
    });
    const sh = ci("staging-quonfig-sdk-key.sh");
    expect(sh).toContain("::error::");
    expect(sh).toContain('>>"$out"');
  });
  it("uses Cloudflare secrets", () => {
    const raw = read(".github/workflows/deploy-staging.yml");
    expect(raw).toContain("secrets.CLOUDFLARE_API_TOKEN");
    expect(raw).toContain("secrets.CLOUDFLARE_ACCOUNT_ID");
  });
});

describe("landing-preview.yml", () => {
  const w = wf("landing-preview.yml");
  const trusted = wf("landing-publish.yml");
  const raw = read(".github/workflows/landing-publish.yml");
  const close = wf("landing-preview-close.yml");
  const removal = wf("landing-preview-cleanup.yml");
  const { cleanup } = removal.jobs;
  const { publish, comment } = trusted.jobs;
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  const steps = publish.steps as any[];
  it("never exposes deployment secrets to PR workflows", () => {
    for (const file of readdirSync(join(root, ".github/workflows")).filter(
      (n) => /\.ya?ml$/.test(n),
    )) {
      const flow = wf(file);
      if (triggers(flow).includes("pull_request"))
        expect(JSON.stringify(flow), file).not.toMatch(
          /\bsecrets\s*(?:\.|\[|":)|toJSON\(secrets\)/i,
        );
    }
    expect(triggers(w)).toEqual(["pull_request"]);
    expect(w.on.pull_request.paths).toContain("apps/landing/**");
    expect(w.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(w)).not.toMatch(/write|secrets/i);
    expect(w.jobs.build.if).toContain(
      "head.repo.full_name == github.repository",
    );
    expect(w.jobs.build.steps[0].with.ref).toContain("pull_request.head.sha");
    expect(w.jobs.build.steps.at(-2).run).toContain("landing-assets.py");
    const upload = w.jobs.build.steps.at(-1);
    expect(upload.uses).toMatch(/^actions\/upload-artifact@/);
    expect(upload.with.path).toBe("apps/landing/dist");
    expect(upload.with.name).toContain("pull_request.head.sha");
  });
  it("publishes only a successful current same-repo build from trusted code", () => {
    expect(trusted.on.workflow_run).toEqual({
      workflows: ["Landing preview"],
      types: ["completed"],
    });
    expect(trusted.permissions).toEqual({});
    expect(publish.if).toContain("workflow_run.conclusion == 'success'");
    expect(publish.if).toContain(
      "workflow_run.head_repository.full_name == github.repository",
    );
    expect(publish.if).toContain("workflow_run.event == 'pull_request'");
    expect(publish.permissions).toEqual({
      contents: "read",
      actions: "read",
      "pull-requests": "read",
    });
    expect(raw).toContain(".head.sha == $sha");
    expect(raw).toContain(
      "actions/runs/$RUN/artifacts?name=landing-$PR_NUMBER-$SHA-$ATTEMPT",
    );
    expect(steps.at(-2).run).toContain("landing-assets.py");
    expect(steps.at(-1).id).toBe("preview");
    for (const job of [publish, cleanup]) {
      expect(job.environment).toBe("landing-preview");
      const checkouts = (job.steps as typeof steps).filter((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(checkouts.map((step) => step.with)).toEqual([
        { ref: "${{ github.sha }}", "persist-credentials": false },
      ]);
      expect(JSON.stringify(job.steps.slice(0, -1))).not.toContain("secrets.");
      expect(job.steps.at(-1).env.CLOUDFLARE_API_TOKEN).toContain(
        "secrets.LANDING_PREVIEW_API_TOKEN",
      );
      expect(JSON.stringify(job)).not.toMatch(
        /pnpm install|cache|pull_request.head.sha/,
      );
    }
    expect(comment.permissions).toEqual({ "pull-requests": "write" });
    expect(comment.steps).toHaveLength(1);
    expect(JSON.stringify(comment)).not.toContain("secrets.");
  });
  it("installs wrangler from a committed SHA-512 lockfile with --ignore-scripts", () => {
    const pkg = JSON.parse(read("scripts/ci/wrangler-cli/package.json"));
    const lock = JSON.parse(read("scripts/ci/wrangler-cli/package-lock.json"));
    expect(pkg.private).toBe(true);
    expect(pkg.engines?.node).toBe(">=22");
    expect(pkg.dependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.lockfileVersion).toBe(3);
    expect(lock.packages[""]?.engines?.node).toBe(">=22");
    expect(lock.packages["node_modules/wrangler"]?.version).toBe(
      pkg.dependencies.wrangler,
    );
    const entries = Object.entries(
      lock.packages as Record<
        string,
        { integrity?: string; resolved?: string }
      >,
    ).filter(([k]) => k !== "");
    expect(entries.length).toBeGreaterThan(10);
    for (const [name, meta] of entries) {
      expect(meta.integrity, name).toMatch(/^sha512-/);
      expect(meta.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }
    for (const [name, job] of [
      ["landing-publish.yml", publish],
      ["landing-preview-cleanup.yml", cleanup],
    ] as const) {
      const cliStep = (job.steps as typeof steps).find((s) =>
        (s.run ?? "").includes("wrangler-cli/package-lock.json"),
      );
      expect(cliStep, name).toBeDefined();
      expect(cliStep.run, name).toContain(
        'npm ci --prefix "$RUNNER_TEMP/cli" --ignore-scripts --no-audit --no-fund',
      );
      expect(JSON.stringify(job), name).not.toMatch(/\bnpm install\b/);
    }
  });
  it("uses wrangler preview, never versions upload", () => {
    const script = ci("landing-preview-url.sh");
    expect(script).toContain('wrangler preview --name "pr-$pr"');
    expect(script).toContain("--json");
    expect(raw).not.toContain("versions upload");
    expect(script).not.toContain("versions upload");
  });
  it("gates early and fails without a URL", () => {
    const build: typeof steps = w.jobs.build.steps;
    expect(build.some((s) => s.id === "gate")).toBe(true);
    const install = build.find((s) => (s.run ?? "").includes("pnpm install"));
    expect(install.if).toContain("steps.gate.outputs.present");
    const prev = steps.find((s) => s.id === "preview");
    expect(prev.run).toContain("scripts/ci/landing-preview-url.sh");
    expect(ci("landing-preview-url.sh")).toContain("jq -er");
    expect(prev.run).not.toContain("|| true");
    expect(ci("landing-preview-url.sh")).not.toContain("|| true");
  });
  it("hides the wrangler banner and extracts JSON from stdout", () => {
    const prev = steps.find((s) => s.id === "preview");
    expect(prev.env.WRANGLER_HIDE_BANNER).toBe("true");
    const script = ci("landing-preview-url.sh");
    expect(script).toContain("sed -n '/^{/,$p'");
    expect(script).toContain("cat preview.json");
  });
  it("scopes the Cloudflare token to the preview step only", () => {
    expect(publish.env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(w.env).toBeUndefined();
    const prev = steps.find((s) => s.id === "preview");
    expect(prev.env.CLOUDFLARE_API_TOKEN).toContain(
      "secrets.LANDING_PREVIEW_API_TOKEN",
    );
    const others = steps.filter((s) => s.id !== "preview");
    expect(JSON.stringify(others)).not.toContain("CLOUDFLARE_API_TOKEN");
  });
  it("updates one sticky comment via marker", () => {
    const gh = comment.steps[0];
    expect(gh.env.PREVIEW_URL).toBeDefined();
    expect(gh.with.script).toContain("<!-- landing-preview -->");
    expect(gh.with.script).toContain("updateComment");
    expect(gh.with.script).toContain("createComment");
    expect(gh.with.script).not.toContain("${{");
  });
  it("isolates the secretless close signal from default-branch workflows", () => {
    expect(close.on).toEqual({
      pull_request: {
        types: ["closed"],
        branches: ["main"],
        paths: ["apps/landing/**"],
      },
    });
    expect(close.permissions).toEqual({});
    expect(close["run-name"]).toBe("${{ github.event.pull_request.number }}");
    expect(JSON.stringify(close)).not.toMatch(
      /workflow_run|uses|write|environment/i,
    );
    expect(removal.on.workflow_run).toEqual({
      workflows: [close.name],
      types: ["completed"],
    });
    for (const flow of [trusted, removal]) {
      expect(triggers(flow)).toEqual(["workflow_run"]);
      expect(JSON.stringify(flow)).not.toMatch(/github\.event\.pull_request\b/);
    }
    expect(trusted.concurrency).toEqual({
      group:
        "landing-preview-${{ github.event.workflow_run.pull_requests[0].number || github.run_id }}",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(removal.concurrency).toEqual({
      group: "landing-preview-${{ github.event.workflow_run.display_title }}",
      "cancel-in-progress": false,
    });
  });
  it("deletes only a verified closed same-repo preview", () => {
    expect(removal.permissions).toEqual({});
    expect(cleanup.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    for (const guard of [
      "event == 'pull_request'",
      "path == '.github/workflows/landing-preview-close.yml'",
      "conclusion == 'success'",
      "head_repository.full_name == github.repository",
    ])
      expect(cleanup.if).toContain(`github.event.workflow_run.${guard}`);
    expect(cleanup.env.PR_NUMBER).toBe(
      "${{ github.event.workflow_run.display_title }}",
    );
    const verify = cleanup.steps[0];
    expect(verify.id).toBe("verify");
    expect(verify.run).toContain('[[ "$PR_NUMBER" =~ ^[0-9]+$ ]] || exit 1');
    expect(verify.run).toContain(
      '.head.sha == $sha and .head.repo.full_name == $repo and .base.ref == "main"',
    );
    const deletion = cleanup.steps.at(-1);
    expect(deletion.if).toBe("steps.verify.outputs.state == 'closed'");
    expect(deletion.run).toBe(
      'wrangler preview delete --name "pr-$PR_NUMBER" --skip-confirmation',
    );
  });
});

describe("trusted policy and release sources", () => {
  it("reads shipped-change policy from the PR base", () => {
    expect(wf("pr-title.yml").jobs["pr-title"].steps[1].with.ref).toBe(
      "${{ github.event.pull_request.base.sha }}",
    );
  });
  it("requires main ancestry and production environment before any signing secrets", () => {
    const {
      prepare,
      "sign-mac": signMac,
      "sign-windows-app": signWinApp,
      "sign-windows": signWin,
      "publish-release": publishRelease,
    } = wf("desktop-release.yml").jobs;
    expect(prepare.if).toBe("github.ref == 'refs/heads/main'");
    for (const job of [prepare, signMac, signWinApp, signWin])
      expect(job.environment).toBe("production");
    expect(publishRelease.environment).toBe("release-app");
    expect(publishRelease.if).toContain("github.ref == 'refs/heads/main'");
    const [checkout, source, signing] = prepare.steps;
    expect(checkout.with["fetch-depth"]).toBe(0);
    expect(source.run).toContain('[[ "$GITHUB_REF" == refs/heads/main ]]');
    expect(source.run).toContain(
      "git merge-base --is-ancestor HEAD refs/remotes/origin/main",
    );
    expect(JSON.stringify([prepare.env, checkout, source])).not.toContain(
      "secrets.",
    );
    expect(signing.id).toBe("signing");
  });
  it("selects only published tags on main before deploy secrets", () => {
    for (const key of ["deploy-prod", "deploy-landing"]) {
      const job = wf("release-please.yml").jobs[key];
      expect(job.environment).toBe("production");
      expect(job.if).toContain("github.ref == 'refs/heads/main'");
      expect(job.steps[0].with.ref).toMatch(/^\$\{\{ github\.sha \}\}$/);
      expect(job.steps[1].run).toBe("bash scripts/ci/select-release.sh");
      expect(JSON.stringify([job.env, ...job.steps.slice(0, 2)])).not.toContain(
        "secrets.",
      );
    }
    const guard = ci("select-release.sh");
    expect(guard).toContain('gh release view "$TAG"');
    expect(guard).toContain("refs/tags/$TAG^{commit}");
    expect(guard).toContain(
      'git merge-base --is-ancestor "$commit" refs/remotes/origin/main',
    );
    expect(guard).toContain('[[ "$commit" == "$GITHUB_SHA" ]]');
  });
});

describe("release-please", () => {
  it("workflow triggers on push to main; every job sets its own permissions", () => {
    const w = wf("release-please.yml");
    expect(triggers(w)).toEqual(
      expect.arrayContaining(["push", "workflow_dispatch"]),
    );
    expect(w.on.push.branches).toContain("main");
    // T3b: no workflow-wide grant. release-please writes with the release
    // App's token, so its GITHUB_TOKEN only reads; no job here writes.
    expect(w.permissions).toEqual({});
    // release-please uses the App token (token: steps.app.outputs.token) and
    // nothing uses GITHUB_TOKEN, so it gets none.
    expect(w.jobs["release-please"].permissions).toEqual({});
    expect(read(".github/workflows/release-please.yml")).toMatch(
      /googleapis\/release-please-action@[0-9a-f]{40} # v\d+/,
    );
  });
  it("deploys the tag", () => {
    const raw = read(".github/workflows/release-please.yml");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(raw).toContain("needs.release-please.outputs.tag_name");
    const gate = wf("release-please.yml").jobs["deploy-landing"].steps;
    expect(JSON.stringify(gate)).toContain("steps.gate.outputs.present");
  });
  it("release-please job queues back-to-back pushes; no other job is serialized behind it", () => {
    const w = wf("release-please.yml");
    expect(w.jobs["release-please"].concurrency).toEqual({
      group: "release-please",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(w.concurrency).toBeUndefined();
    for (const [name, job] of Object.entries(w.jobs))
      if (name !== "release-please")
        expect(
          // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
          JSON.stringify((job as any).concurrency ?? {}),
          name,
        ).not.toContain('"release-please"');
  });

  it("a stable release starts the cloud pin bump with an App token narrowed to that", () => {
    const job = wf("release-please.yml").jobs["cloud-pin-bump"];
    expect(job.needs).toEqual(["release-please"]);
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.if).toContain(
      "needs.release-please.outputs.release_created == 'true'",
    );
    expect(job.if).toContain(
      "!contains(needs.release-please.outputs.tag_name, '-')",
    );
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const app = job.steps.find((s: any) => s.id === "app");
    expect(app.uses).toMatch(/^actions\/create-github-app-token@[0-9a-f]{40}$/);
    expect(app.with).toEqual({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "app-id": "${{ secrets.RELEASE_APP_ID }}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "private-key": "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
      owner: "open-artifacts-ai",
      repositories: "open-artifacts-cloud",
      "permission-actions": "write",
    });
    // The App token reaches only the dispatch, and it starts only pin-bump.
    expect(JSON.stringify(job.steps.slice(2))).not.toContain(
      "steps.app.outputs.token",
    );
    expect(job.steps[1].run).toContain(
      "gh workflow run pin-bump.yml --repo open-artifacts-ai/open-artifacts-cloud --ref main",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(job.steps[1].env.GH_TOKEN).toBe("${{ steps.app.outputs.token }}");
    const reader = job.steps.find((s: { id?: string }) => s.id === "reader");
    expect(reader.with).toEqual({
      ...Object.fromEntries(
        Object.entries(app.with).filter(([k]) => k !== "permission-actions"),
      ),
      "permission-contents": "read",
    });
    const pin = job.steps.find((s: { id?: string }) => s.id === "pin");
    expect(pin.env.CLOUD_TOKEN).toContain("steps.reader.outputs.token");
    expect(pin.run).toContain("scripts/ci/verify-cloud-pin.ts");
    expect(job.steps.at(-1).if).toBe("steps.pin.outputs.status == 'landed'");
  });

  it("release-please opens its PR with the release App token, so CI runs on it", () => {
    // PRs and pushes made with GITHUB_TOKEN trigger no workflows; an App token's do.
    const steps = wf("release-please.yml").jobs["release-please"].steps;
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const app = steps.find((s: any) =>
      /^actions\/create-github-app-token@[0-9a-f]{40}$/.test(s.uses ?? ""),
    );
    expect(app?.id).toBe("app");
    expect(app.with).toEqual({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "app-id": "${{ secrets.RELEASE_APP_ID }}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "private-key": "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
    });
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const rp = steps.find((s: any) => s.id === "rp");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(rp.with.token).toBe("${{ steps.app.outputs.token }}");
    expect(steps.indexOf(app)).toBeLessThan(steps.indexOf(rp));
  });
  it("publish-npm and recover-npm keep npm-publish isolation and allow only the 0.0.0-stage bootstrap stub in .versions (#5158)", () => {
    const w = wf("release-please.yml");
    for (const name of ["publish-npm", "recover-npm"]) {
      const job = w.jobs[name];
      expect(job.environment, name).toBe("npm-publish");
      expect(job.permissions, name).toEqual({
        contents: "read",
        "id-token": "write",
      });
    }
    const check = (
      w.jobs["publish-npm"].steps as { id?: string; run?: string }[]
    ).find((s) => s.id === "check");
    const run = check?.run ?? "";
    const match = run.match(
      /jq -se --arg v "\$VERSION" '\n([\s\S]+?)' "\$body"/,
    );
    expect(match?.[1]).toBeDefined();
    const jqExpr = match?.[1] ?? "";
    const evalPackument = (doc: unknown, version = "0.536.0") =>
      spawnSync("jq", ["-se", "--arg", "v", version, jqExpr], {
        input: JSON.stringify(doc),
        encoding: "utf8",
      }).status;

    expect(
      evalPackument({
        name: "@open-artifacts/bus",
        "dist-tags": { latest: "0.532.0" },
        versions: {
          "0.0.0-stage": { version: "0.0.0-stage" },
          "0.532.0": { version: "0.532.0" },
        },
      }),
    ).toBe(0);
    // Still fails closed for 0.0.0-stage as latest, tampered stub version,
    // other prereleases, or any version >= VERSION.
    for (const bad of [
      {
        name: "@open-artifacts/bus",
        "dist-tags": { latest: "0.0.0-stage" },
        versions: {
          "0.0.0-stage": { version: "0.0.0-stage" },
          "0.532.0": { version: "0.532.0" },
        },
      },
      {
        name: "@open-artifacts/bus",
        "dist-tags": { latest: "0.532.0" },
        versions: {
          "0.0.0-stage": { version: "0.0.0-tampered" },
          "0.532.0": { version: "0.532.0" },
        },
      },
      {
        name: "@open-artifacts/bus",
        "dist-tags": { latest: "0.532.0" },
        versions: {
          "0.0.0-stage": { version: "0.0.0-stage" },
          "0.532.0": { version: "0.532.0" },
          "0.536.0-rc.1": { version: "0.536.0-rc.1" },
        },
      },
      {
        name: "@open-artifacts/bus",
        "dist-tags": { latest: "0.532.0" },
        versions: {
          "0.0.0-stage": { version: "0.0.0-stage" },
          "0.532.0": { version: "0.532.0" },
          "0.536.0": { version: "0.536.0" },
        },
      },
    ]) {
      expect(evalPackument(bad), JSON.stringify(bad)).not.toBe(0);
    }
  });
  describe("only the release commit's own run creates GitHub releases", () => {
    // 2026-11-03: a non-release push queued behind the concurrency group ran
    // after release PR #1256 merged and created v0.105.0 (the action reads
    // main's head), so the tag commit's own run skipped every downstream job.
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const rpSteps = (): any[] =>
      wf("release-please.yml").jobs["release-please"].steps;
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const kind = () => rpSteps().find((s: any) => s.id === "kind");
    it("skip-github-release is wired to the kind step, which runs before the action", () => {
      const steps = rpSteps();
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const rp = steps.find((s: any) => s.id === "rp");
      expect(rp.with["skip-github-release"]).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ steps.kind.outputs.is_release != 'true' }}",
      );
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const k = steps.findIndex((s: any) => s.id === "kind");
      expect(k).toBeGreaterThan(
        // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
        steps.findIndex((s: any) => s.id === "app"),
      );
      expect(k).toBeLessThan(steps.indexOf(rp));
    });
    it("the kind step reads with the App token and takes every value from env", () => {
      const k = kind();
      expect(k.env).toEqual({
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        GH_TOKEN: "${{ steps.app.outputs.token }}",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        REPO: "${{ github.repository }}",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        SHA: "${{ github.sha }}",
      });
      expect(k.run).not.toContain("${{");
      // Reads only: the script never passes gh a method override or fields.
      const src = read("scripts/ci/release-kind.ts");
      expect(src).toContain('"api"');
      expect(src).not.toMatch(
        /["'](-X|--method|-f|-F|--field|--input|--raw-field)["']/,
      );
    });
    it("the kind step runs the tested script on this run's own sha, after checking it out", () => {
      const steps = rpSteps();
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const k = steps.findIndex((s: any) => s.id === "kind");
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const checkout = steps.findIndex((s: any) =>
        String(s.uses ?? "").startsWith("actions/checkout@"),
      );
      expect(checkout).toBeGreaterThan(-1);
      expect(checkout).toBeLessThan(k);
      expect(steps[checkout].with.ref).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ github.sha }}",
      );
      expect(steps[checkout].with["persist-credentials"]).toBe(false);
      expect(kind().run).toContain(
        'scripts/ci/release-kind.ts --repo "$REPO" --sha "$SHA" >> "$GITHUB_OUTPUT"',
      );
      // The behaviour (stale list, look-alike, newer, two pending) is tested in
      // scripts/ci/release-kind.test.ts; this only proves the step calls it.
      expect(existsSync(join(root, "scripts/ci/release-kind.ts"))).toBe(true);
    });
    it("an empty release commit is refused before the action can tag it (#2379)", () => {
      const steps = rpSteps();
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const g = steps.findIndex((s: any) =>
        String(s.run ?? "").includes("release-commit-changed.ts"),
      );
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const rp = steps.findIndex((s: any) => s.id === "rp");
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const kind = steps.findIndex((s: any) => s.id === "kind");
      expect(g).toBeGreaterThan(kind);
      expect(g).toBeLessThan(rp);
      expect(steps[g].if).toContain("steps.kind.outputs.is_release == 'true'");
      expect(steps[g].env.GH_TOKEN).toContain("steps.app.outputs.token");
      const edit = steps.find((s) => s.id === "edit");
      expect(edit.run).toContain("release-cadence.ts edit");
      expect(edit.env.GH_TOKEN).toContain("steps.app.outputs.token");
      expect(steps.indexOf(edit)).toBe(rp - 1);
      expect(steps[rp].with["skip-github-pull-request"]).toContain(
        "steps.edit.outputs.can_edit != 'true'",
      );
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const checkout = steps.find((s: any) =>
        String(s.uses ?? "").startsWith("actions/checkout@"),
      );
      expect(checkout.with["fetch-depth"]).toBeGreaterThanOrEqual(2);
      expect(
        existsSync(join(root, "scripts/ci/release-commit-changed.ts")),
      ).toBe(true);
    });
    it("a release commit that ends with no release fails the run instead of going green", () => {
      const steps = rpSteps();
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const rp = steps.findIndex((s: any) => s.id === "rp");
      const after = steps[rp + 1];
      expect(after).toBeDefined();
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(after.if).toContain("steps.kind.outputs.is_release == 'true'");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      expect(after.if).toContain("steps.rp.outputs.release_created != 'true'");
      expect(after.run).toContain("::error::");
      expect(after.run).toContain("gh run rerun");
      expect(after.run).toMatch(/exit 1/);
    });
  });
  it("has no dispatch workaround for the release PR", () => {
    const raw = read(".github/workflows/release-please.yml");
    expect(raw).not.toContain("release-pr-dispatch");
    // The one dispatch here starts the cloud repo's pin bump, never a run here.
    expect(raw.split("gh workflow run").length - 1).toBe(
      raw.split(
        "gh workflow run pin-bump.yml --repo open-artifacts-ai/open-artifacts-cloud",
      ).length - 1,
    );
    expect(existsSync(join(root, "scripts/ci/release-pr-dispatch.sh"))).toBe(
      false,
    );
    expect(wf("release-please.yml").permissions.actions).toBeUndefined();
  });
  it("deploy-landing uses no scripts/ci files after selecting the tag (older tags lack them)", () => {
    const steps = wf("release-please.yml").jobs["deploy-landing"].steps;
    expect(JSON.stringify(steps.slice(2))).not.toContain("scripts/ci");
  });
  it("uses the hosted project's EU ingest origin and public token at landing build time", () => {
    const steps = wf("release-please.yml").jobs["deploy-landing"].steps;
    const build = steps.find(
      (step: { name: string }) => step.name === "Build landing",
    );
    expect(build.env).toMatchObject({
      LANDING_V10: "true",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      GITHUB_TOKEN: "${{ github.token }}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      PUBLIC_POSTHOG_KEY: "${{ vars.PUBLIC_POSTHOG_KEY }}",
      PUBLIC_POSTHOG_HOST: "https://eu.i.posthog.com",
    });
  });
  it("gates landing deploy on a release-ready dist, between build and deploy", () => {
    const steps = wf("release-please.yml").jobs["deploy-landing"].steps;
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const runs: string[] = steps.map((s: any) => s.run ?? "");
    const at = (n: string) => runs.findIndex((r) => r.includes(n));
    const b = at("pnpm --filter @oa/landing build");
    const g = at("scripts/ops/check-landing-dist.ts");
    const d = at("wrangler deploy");
    expect(b).toBeGreaterThanOrEqual(0);
    expect(g).toBeGreaterThan(b);
    expect(d).toBeGreaterThan(g);
    expect(runs[b]).not.toContain("wrangler deploy");
    expect(read(".github/workflows/release-please.yml")).toContain(
      "failing here does not undo the release",
    );
  });
  it("workflow_dispatch takes a tag for landing recovery", () => {
    const w = wf("release-please.yml");
    expect(w.on.workflow_dispatch.inputs.tag.required).toBe(true);
    expect(w.jobs["release-please"].if).toContain("push");
    const d = w.jobs["deploy-landing"];
    expect(d.if).toContain("workflow_dispatch");
    expect(d.env.TAG).toContain("inputs.tag");
  });
  it("config is release-type node, manifest has a single semver at '.'", () => {
    const c = JSON.parse(read("release-please-config.json"));
    expect(c.packages["."]["release-type"]).toBe("node");
    // Must stay true: main has BREAKING CHANGES; false would release 1.0.0.
    expect(c.packages["."]["bump-minor-pre-major"]).toBe(true);
    const m = JSON.parse(read(".release-please-manifest.json"));
    expect(Object.keys(m)).toEqual(["."]);
    expect(m["."]).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it("manifest version is the latest v* tag or ahead of it", () => {
    const tag = latestTag();
    if (!tag) return; // no tags locally (e.g. shallow clone): nothing to compare
    const m = JSON.parse(read(".release-please-manifest.json"));
    expect(cmp(m["."], tag)).toBeGreaterThanOrEqual(0);
  });
  it("first release is 0.1.0 via initial-version", () => {
    const c = JSON.parse(read("release-please-config.json"));
    expect(c.packages["."]["initial-version"]).toBe("0.1.0");
  });
  it("release tags are vX.Y.Z without the component prefix", () => {
    const c = JSON.parse(read("release-please-config.json"));
    expect(c.packages["."]["include-component-in-tag"]).toBe(false);
  });
});

describe(".nvmrc", () => {
  it("pins Node >= 22 because wrangler 4 requires it", () => {
    const major = Number.parseInt(read(".nvmrc").trim().replace(/^v/, ""), 10);
    expect(major).toBeGreaterThanOrEqual(22);
  });
});

describe("package.json engines", () => {
  it("requires Node >=22 in every tracked package.json", () => {
    const files = execFileSync("git", ["ls-files", "*package.json"], {
      cwd: root,
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const node: string | undefined = JSON.parse(read(f)).engines?.node;
      const major = Number(/^>=\s*(\d+)/.exec(node ?? "")?.[1]);
      expect([f, major >= 22]).toEqual([f, true]);
    }
  });
});

describe("ops-staging-access.yml", () => {
  const w = wf("ops-staging-access.yml");
  const raw = read(".github/workflows/ops-staging-access.yml");
  it("is workflow_dispatch only", () => {
    expect(triggers(w)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual(
      expect.arrayContaining(["force_rotate", "team_name"]),
    );
  });
  it("never enables shell tracing", () => {
    expect(raw).not.toMatch(/set\s+-[a-wyz]*x/);
    expect(raw).not.toMatch(/set\s+-o\s+xtrace/);
  });
  it("runs the tested script with Cloudflare secrets", () => {
    expect(raw).toContain("scripts/ops/staging-access.ts");
    expect(raw).toContain("secrets.CLOUDFLARE_API_TOKEN");
    expect(raw).toContain("secrets.CLOUDFLARE_ACCOUNT_ID");
  });
});

describe("ops-staging-token-id.yml", () => {
  const w = wf("ops-staging-token-id.yml");
  const raw = read(".github/workflows/ops-staging-token-id.yml");
  it("is workflow_dispatch only and runs on main", () => {
    expect(triggers(w)).toEqual(["workflow_dispatch"]);
    expect(w.jobs.id.if).toBe("github.ref == 'refs/heads/main'");
  });
  it("serializes with other staging ops and times out", () => {
    expect(w.concurrency).toEqual({
      group: "staging",
      "cancel-in-progress": false,
    });
    expect(w.jobs.id["timeout-minutes"]).toBeLessThanOrEqual(5);
  });
  it("passes the staging token only to the tested script step", () => {
    expect(raw).toContain("scripts/ops/staging-token-id.sh");
    expect(w.jobs.id.env).toBeUndefined();
    expect(raw.match(/secrets\./g)).toHaveLength(1);
    expect(raw).toContain("secrets.CLOUDFLARE_API_TOKEN");
  });
});

describe("ops-staging-access.yml hardening", () => {
  const w = wf("ops-staging-access.yml");
  it("keeps the Cloudflare token out of job-level env", () => {
    expect(w.jobs.access.env?.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(w.jobs.access.env?.CLOUDFLARE_ACCOUNT_ID).toBeUndefined();
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const prov = w.jobs.access.steps.find((s: any) =>
      (s.run ?? "").includes("scripts/ops/staging-access.ts"),
    );
    expect(Object.keys(prov.env)).toEqual(
      expect.arrayContaining(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]),
    );
  });
  it("shares the staging concurrency group with deploy-staging", () => {
    const want = { group: "staging", "cancel-in-progress": false };
    expect(w.concurrency).toEqual(want);
    expect(wf("deploy-staging.yml").concurrency).toEqual(want);
  });
  it("only runs on main", () => {
    expect(w.jobs.access.if).toBe("github.ref == 'refs/heads/main'");
  });
});

describe("prod and staging tokens never cross", () => {
  const dir = join(root, ".github/workflows");
  const refs = (file: string, base = dir): Set<string> => {
    const out = new Set<string>();
    const walk = (v: unknown) => {
      if (typeof v === "string")
        for (const m of v.matchAll(/secrets\.([A-Za-z0-9_]+)/g))
          out.add(m[1] as string);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(parse(readFileSync(join(base, file), "utf8")));
    return out;
  };
  // Returns violations for every workflow file in `base`.
  const violations = (base: string) => {
    const bad: string[] = [];
    for (const f of readdirSync(base).filter((n) => /\.ya?ml$/.test(n))) {
      const r = refs(f, base);
      const isProd = f.includes("prod");
      if (!isProd && r.has("PROD_CLOUDFLARE_API_TOKEN")) {
        // Exception: a job named deploy-prod, in a file whose other jobs never touch the PROD secret.
        const jobs = (parse(readFileSync(join(base, f), "utf8")).jobs ??
          {}) as Record<string, unknown>;
        for (const [name, job] of Object.entries(jobs)) {
          const s = JSON.stringify(job);
          if (s.includes("secrets.PROD_CLOUDFLARE_API_TOKEN")) {
            if (name !== "deploy-prod")
              bad.push(`${f}: job ${name} uses PROD_CLOUDFLARE_API_TOKEN`);
            else if (/secrets\.CLOUDFLARE_API_TOKEN/.test(s))
              bad.push(`${f}: job ${name} mixes PROD and staging tokens`);
          }
        }
      }
      // Exception: hosted prod's Environment, hosted-prod-deploy, names its
      // one token CLOUDFLARE_API_TOKEN; a job there may use it, never the
      // PROD secret too.
      if (isProd && r.has("CLOUDFLARE_API_TOKEN")) {
        const doc = parse(readFileSync(join(base, f), "utf8")) as Record<
          string,
          unknown
        >;
        const { jobs: rawJobs, ...outside } = doc;
        // Any secret outside a job (top-level env, defaults): the old blanket rule.
        if (
          /secrets\.(PROD_)?CLOUDFLARE_API_TOKEN/.test(JSON.stringify(outside))
        )
          bad.push(
            `${f}: prod workflow uses CLOUDFLARE_API_TOKEN outside a job`,
          );
        const jobs = (rawJobs ?? {}) as Record<
          string,
          { environment?: unknown }
        >;
        for (const [name, job] of Object.entries(jobs)) {
          const s = JSON.stringify(job);
          if (!/secrets\.CLOUDFLARE_API_TOKEN/.test(s)) continue;
          const env =
            typeof job.environment === "object" && job.environment !== null
              ? (job.environment as { name?: unknown }).name
              : job.environment;
          if (env !== "hosted-prod-deploy")
            bad.push(`${f}: prod workflow uses CLOUDFLARE_API_TOKEN`);
          else if (s.includes("secrets.PROD_CLOUDFLARE_API_TOKEN"))
            bad.push(`${f}: job ${name} mixes PROD and hosted tokens`);
        }
      }
    }
    return bad;
  };
  it("real workflows have no crossings", () => {
    expect(violations(dir)).toEqual([]);
  });
  it("staging workflows never reference the PROD secret", () => {
    for (const f of [
      "deploy-staging.yml",
      "ops-staging-access.yml",
      "ops-staging-token-id.yml",
      "landing-preview.yml",
    ])
      expect(refs(f), f).not.toContain("PROD_CLOUDFLARE_API_TOKEN");
  });
  it("the prod check workflow uses the PROD secret", () => {
    expect(refs("ops-prod-token-check.yml")).toContain(
      "PROD_CLOUDFLARE_API_TOKEN",
    );
  });
  describe("ops-prod-install.yml", () => {
    const f = "ops-prod-install.yml";
    const w = wf(f);
    const text = readFileSync(join(dir, f), "utf8");
    const steps = w.jobs.install.steps as {
      name?: string;
      env?: Record<string, string>;
      run?: string;
    }[];
    it("is dispatch-only and main-only", () => {
      expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
      expect(w.jobs.install.if).toBe("github.ref == 'refs/heads/main'");
    });
    it("has a stable-tag guard step", () => {
      const g = steps.find((s) => /stable/i.test(s.name ?? ""));
      expect(g?.run).toContain("releases/latest");
    });
    it("has an always() revoke step using only the PROD token", () => {
      const r = steps.find((s) => s.run?.includes("--revoke-ci-tokens")) as any;
      expect(r).toBeDefined();
      expect(r.if).toBe("always() && steps.release.outcome == 'success'");
      expect(r["continue-on-error"]).toBe(false);
      expect(r["timeout-minutes"]).toBe(3);
      expect(r.env.CLOUDFLARE_API_TOKEN).toBe(
        "${{ secrets.PROD_CLOUDFLARE_API_TOKEN }}",
      );
      expect(JSON.stringify(r.env)).not.toMatch(
        /secrets\.CLOUDFLARE_API_TOKEN/,
      );
    });
    it("scopes tokens to the setup step and uses --ci", () => {
      // The owner-address guard's step holds that secret and no token.
      const withTok = steps.filter((s) =>
        /secrets\.\w*(TOKEN|ACCOUNT_ID)/.test(JSON.stringify(s.env ?? {})),
      );
      expect(withTok).toHaveLength(2);
      expect(withTok[0]?.env).toHaveProperty("OA_ACCESS_TOKEN");
      expect(w.env ?? {}).not.toHaveProperty("OA_ACCESS_TOKEN");
      expect(text).not.toMatch(/secrets\.CLOUDFLARE_API_TOKEN/);
      expect(text).toContain("--ci");
      expect([...refs(f)].sort()).toEqual([
        "ANALYTICS_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "OA_OWNER_EMAIL",
        "PROD_CLOUDFLARE_API_TOKEN",
        "QUONFIG_SDK_KEY",
      ]);
    });
    it("passes ANALYTICS_TOKEN to the setup step only", () => {
      const withA = steps.filter((s) =>
        JSON.stringify(s).includes("secrets.ANALYTICS_TOKEN"),
      );
      expect(withA.map((s) => s.run)).toEqual([
        "bash scripts/ci/prod-setup.sh install",
      ]);
      expect(withA[0]?.env?.ANALYTICS_TOKEN).toBe(A_TOK);
    });
    it("passes QUONFIG_SDK_KEY to the setup step only", () => {
      const withQ = steps.filter((s) =>
        secretRef("QUONFIG_SDK_KEY").test(JSON.stringify(s)),
      );
      expect(withQ.map((s) => s.run)).toEqual([
        "bash scripts/ci/prod-setup.sh install",
      ]);
      expect(withQ[0]?.env?.QUONFIG_SDK_KEY).toBe(Q_KEY);
    });
  });
  // #2543: the release deploys wait for publish-npm but never depend on its
  // success: a failed or skipped publish must not stop prod (the build falls
  // back to an older verified bus release).
  describe("release-please.yml deploys wait for publish-npm, not on its success", () => {
    const w = parse(
      readFileSync(join(root, ".github/workflows/release-please.yml"), "utf8"),
    );
    it("deploy-prod keeps always(), deploy-demo keeps !cancelled(), both need publish-npm", () => {
      expect(w.jobs["deploy-prod"].if).toMatch(/^\$\{\{ always\(\) && /);
      expect(w.jobs["deploy-demo"].if).toMatch(/^\$\{\{ !cancelled\(\) && /);
      for (const n of ["deploy-prod", "deploy-demo"]) {
        expect(w.jobs[n].needs, n).toContain("publish-npm");
        // Nothing requires publish-npm's result.
        expect(w.jobs[n].if, n).not.toContain("needs.publish-npm.result");
      }
    });
  });

  describe("release-please.yml deploy-prod", () => {
    const f = "release-please.yml";
    const w = wf(f);
    const job = w.jobs["deploy-prod"];
    const steps = job.steps as {
      id?: string;
      name?: string;
      if?: string;
      uses?: string;
      with?: Record<string, unknown>;
      env?: Record<string, string>;
      "continue-on-error"?: unknown;
      run?: string;
    }[];
    const tok = "${{ secrets.PROD_CLOUDFLARE_API_TOKEN }}";
    it("only the deploy-prod job references the PROD secret", () => {
      for (const [n, j] of Object.entries(w.jobs))
        expect(JSON.stringify(j).includes("PROD_CLOUDFLARE_API_TOKEN"), n).toBe(
          n === "deploy-prod",
        );
      expect(job.env ?? {}).not.toHaveProperty("OA_ACCESS_TOKEN");
      expect(JSON.stringify(job.env ?? {})).not.toContain("secrets.");
    });
    it("runs only on a release event or main-ref dispatch, never a bare push", () => {
      expect(job.if).toContain("release_created == 'true'");
      expect(job.if).toContain("github.event_name == 'workflow_dispatch'");
      expect(job.if).toContain("github.ref == 'refs/heads/main'");
      // publish-npm (#2543): the build pins the published bus release.
      expect(job.needs).toEqual([
        "release-please",
        "bus-scope",
        "publish-npm",
        "recover-npm",
      ]);
      expect(job.if).not.toMatch(/event_name == 'push'/);
      expect(job.concurrency).toEqual({
        group: "prod",
        "cancel-in-progress": false,
      });
    });
    it("checks the release bundle before Upgrade (moved from the cloud repo's hosted-release tests)", () => {
      // Stable release, and not held by the non-additive migration guard.
      const GATE =
        "steps.guard.outputs.deploy == 'true' && steps.migration.outputs.hold == 'false'";
      const at = (m: string) =>
        steps.findIndex((s) => (s.run ?? "").includes(m));
      const build = at("build-release-bundle.ts");
      const hooks = at("pnpm check-no-test-hooks");
      const fake = at('pnpm check-no-fake-idp "$RUNNER_TEMP/release-bundle"');
      const up = at("prod-setup.sh upgrade");
      expect(build).toBeGreaterThan(-1);
      expect(hooks).toBeGreaterThan(build);
      expect(fake).toBeGreaterThan(hooks);
      expect(up).toBeGreaterThan(fake);
      for (const i of [build, hooks, fake]) {
        expect(steps[i]?.if).toBe(GATE);
        expect(JSON.stringify(steps[i]?.env ?? {})).not.toContain("secrets.");
        expect(steps[i]?.["continue-on-error"]).toBeUndefined();
      }
      expect(steps[build]?.run).toContain("--variant release");
      expect(steps[up]?.env?.OA_CHECK_NO_TEST_HOOKS).toBe("1");
    });
    it("guards stable-only (prerelease and latest)", () => {
      const g = steps.find((s) => s.id === "guard");
      expect(g?.run).toContain("isPrerelease");
      expect(g?.run).toContain("releases/latest");
      expect(g?.env).not.toHaveProperty("CLOUDFLARE_API_TOKEN");
    });
    it("preflight, then --ci upgrade, then always() cleanup; step-scoped token", () => {
      const at = (m: string) => steps.findIndex((s) => s.run?.includes(m));
      const [pre, up, cl] = [
        at("prod-setup.sh preflight"),
        at("prod-setup.sh upgrade"),
        at("prod-setup.sh cleanup"),
      ];
      expect(pre).toBeGreaterThan(0);
      expect(up).toBeGreaterThan(pre);
      expect(cl).toBeGreaterThan(up);
      expect(steps[cl]?.if).toContain("always()");
      expect(steps[pre]?.if ?? "").not.toContain("always()");
      expect(steps[up]?.if ?? "").not.toContain("always()");
      const withTok = steps.filter((s) =>
        /secrets\.\w*(TOKEN|ACCOUNT_ID)/.test(JSON.stringify(s.env ?? {})),
      );
      // setup's three steps carry both tokens; the migration guard's record,
      // verify and restore steps carry the Cloudflare token only.
      const setup = withTok.filter((s) => s.run?.includes("prod-setup.sh"));
      expect(setup).toHaveLength(3);
      for (const s of setup) {
        expect(s.env?.CLOUDFLARE_API_TOKEN).toBe(tok);
        expect(s.env?.OA_ACCESS_TOKEN).toBe(tok);
      }
      const guard = withTok.filter((s) =>
        s.run?.includes("prod-migration-guard.sh"),
      );
      expect(guard.map((s) => s.run)).toEqual([
        "bash scripts/ci/prod-migration-guard.sh record",
        "bash scripts/ci/prod-migration-guard.sh verify",
      ]);
      for (const s of guard) {
        expect(s.env?.CLOUDFLARE_API_TOKEN).toBe(tok);
        expect(s.env).not.toHaveProperty("OA_ACCESS_TOKEN");
      }
      expect(withTok).toHaveLength(setup.length + guard.length);
      const sh = readFileSync(join(root, "scripts/ci/prod-setup.sh"), "utf8");
      expect(sh).toContain(
        'upgrade) mode_args=(--ci --upgrade "${EMAIL_SWITCH[@]}" --browser --plan paid)',
      );
      expect(sh).toContain(
        'install) mode_args=(--ci "${EMAIL_SWITCH[@]}" --browser --plan paid)',
      );
      expect(sh).toContain(
        'preflight) mode_args=(--check --strict --upgrade "${EMAIL_SWITCH[@]}" --browser --plan paid)',
      );
      expect(sh).toContain(
        "EMAIL_SWITCH=(--team --yes-paid --email-domain mail.leourbina.com)",
      );
      expect(sh).toContain("--ci --revoke-ci-tokens");
    });
    // A release that adds a `-- oa:non-additive` migration (a table rebuild)
    // is held from the automatic deploy; a manual run deploys it guarded.
    it("non-additive migration guard: held unless manual; record, upgrade, verify, then restore only when allowed", () => {
      const at = (m: string) => steps.findIndex((s) => s.run?.includes(m));
      const idx = (id: string) => steps.findIndex((s) => s.id === id);
      const checkout = steps.find((s) =>
        String(s.uses).startsWith("actions/checkout@"),
      );
      expect(checkout?.with?.["fetch-depth"]).toBe(0);
      const det = idx("migration");
      // It compares with the version prod runs (/healthz), never the prior tag.
      expect(steps[det]?.run).toContain(
        'PROD_VERSION="$(curl -fsS -m 20 "https://$PROD_APP_HOST/healthz" | jq -r \'.version // empty\')" || PROD_VERSION=""',
      );
      expect(steps[det]?.run).toMatch(
        /export PROD_VERSION\nbash scripts\/ci\/prod-migration-guard\.sh detect\n?$/,
      );
      expect(det).toBeGreaterThan(at("pnpm install --frozen-lockfile"));
      // Every step after the guard needs an explicit hold == 'false' (a guard
      // that didn't run deploys nothing).
      for (const s of steps
        .slice(det + 1)
        .filter(
          (s) => s.run && !s.if?.startsWith("failure()") && s.id !== "held",
        ))
        expect(s.if, s.name ?? s.run).toContain(
          "steps.migration.outputs.hold == 'false'",
        );
      const [rec, up, ver] = [
        idx("record"),
        at("prod-setup.sh upgrade"),
        idx("verify"),
      ];
      expect(rec).toBeGreaterThan(at("prod-setup.sh preflight"));
      expect(up).toBeGreaterThan(rec);
      expect(ver).toBeGreaterThan(up);
      for (const i of [rec, ver])
        expect(steps[i]?.if).toContain(
          "steps.migration.outputs.guarded == 'true'",
        );
      const page = steps.find((s) => s.name?.startsWith("Page"));
      expect(steps.indexOf(page!)).toBeGreaterThan(ver);
      expect(page?.if).toBe(
        "failure() && steps.migration.outputs.guarded == 'true' && steps.record.outcome == 'success'",
      );
      expect(JSON.stringify(page?.env ?? {})).not.toContain("secrets.");
      expect(w.on.workflow_dispatch.inputs).not.toHaveProperty(
        "restore_on_failure",
      );
    });
    it("passes ANALYTICS_TOKEN to the upgrade step only", () => {
      const withA = steps.filter((s) =>
        JSON.stringify(s).includes("secrets.ANALYTICS_TOKEN"),
      );
      expect(withA.map((s) => s.run)).toEqual([
        "bash scripts/ci/prod-setup.sh upgrade",
      ]);
      expect(withA[0]?.env?.ANALYTICS_TOKEN).toBe(A_TOK);
      for (const [n, j] of Object.entries(w.jobs))
        if (n !== "deploy-prod")
          expect(JSON.stringify(j), n).not.toContain("ANALYTICS_TOKEN");
    });
    it("passes QUONFIG_SDK_KEY to the upgrade step only", () => {
      const withQ = steps.filter((s) =>
        secretRef("QUONFIG_SDK_KEY").test(JSON.stringify(s)),
      );
      expect(withQ.map((s) => s.run)).toEqual([
        "bash scripts/ci/prod-setup.sh upgrade",
      ]);
      expect(withQ[0]?.env?.QUONFIG_SDK_KEY).toBe(Q_KEY);
      for (const [n, j] of Object.entries(w.jobs))
        if (n !== "deploy-prod")
          expect(JSON.stringify(j), n).not.toContain("QUONFIG_SDK_KEY");
    });
    it("deploy-landing stays independent of deploy-prod", () => {
      expect(w.jobs["deploy-landing"].needs).toEqual(["release-please"]);
      expect(JSON.stringify(w.jobs["deploy-landing"])).not.toContain(
        "deploy-prod",
      );
    });
  });
  const secretInRun = (run: string) =>
    secretRef("ANALYTICS_TOKEN|QUONFIG_SDK_KEY").test(run);
  it("the run: and step-scope checks catch dot and bracket notation with any spacing", () => {
    for (const r of [
      "echo ${{secrets.ANALYTICS_TOKEN}}",
      "echo ${{ secrets.ANALYTICS_TOKEN }}",
      "echo ${{   secrets.ANALYTICS_TOKEN\t}}",
      "echo ${{secrets[ANALYTICS_TOKEN]}}",
      'echo ${{ secrets["ANALYTICS_TOKEN"] }}',
      "echo ${{ secrets['ANALYTICS_TOKEN'] }}",
      "echo ${{secrets.QUONFIG_SDK_KEY}}",
      "echo ${{ secrets.QUONFIG_SDK_KEY }}",
      "echo ${{   secrets.QUONFIG_SDK_KEY\t}}",
      "echo ${{secrets[QUONFIG_SDK_KEY]}}",
      'echo ${{ secrets["QUONFIG_SDK_KEY"] }}',
      "echo ${{ secrets['QUONFIG_SDK_KEY'] }}",
      'echo ${{ secrets[ "QUONFIG_SDK_KEY" ] }}',
    ])
      expect(secretInRun(r), r).toBe(true);
    for (const step of [
      { env: { K: "${{ secrets.QUONFIG_SDK_KEY }}" } },
      { env: { K: "${{ secrets[QUONFIG_SDK_KEY] }}" } },
      { env: { K: '${{ secrets["QUONFIG_SDK_KEY"] }}' } },
      { env: { K: "${{ secrets['QUONFIG_SDK_KEY'] }}" } },
    ])
      expect(secretRef("QUONFIG_SDK_KEY").test(JSON.stringify(step))).toBe(
        true,
      );
    expect(secretInRun("bash x.sh")).toBe(false);
  });
  it("ANALYTICS_TOKEN and QUONFIG_SDK_KEY never appear in run: text or workflow/job env", () => {
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      const y = parse(readFileSync(join(dir, f), "utf8"));
      expect(JSON.stringify(y.env ?? {}), f).not.toContain("ANALYTICS");
      expect(JSON.stringify(y.env ?? {}), f).not.toContain("QUONFIG");
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      for (const [n, j] of Object.entries(y.jobs ?? {}) as [string, any][]) {
        expect(JSON.stringify(j.env ?? {}), `${f} ${n}`).not.toContain(
          "ANALYTICS",
        );
        expect(JSON.stringify(j.env ?? {}), `${f} ${n}`).not.toContain(
          "QUONFIG",
        );
        for (const st of j.steps ?? [])
          expect(secretInRun(st.run ?? ""), `${f} ${n}`).toBe(false);
      }
    }
  });
  it("detects a crossing fixture", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-"));
    writeFileSync(
      join(tmp, "deploy-prod.yml"),
      "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: x\n        env:\n          A: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n",
    );
    writeFileSync(
      join(tmp, "stage.yml"),
      "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: x\n        env:\n          A: ${{ secrets.PROD_CLOUDFLARE_API_TOKEN }}\n",
    );
    expect(violations(tmp)).toHaveLength(2);
  });
  it("lets a prod workflow use CLOUDFLARE_API_TOKEN only in hosted-prod-deploy, alone", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-"));
    const job = (envName: string, extra = "") =>
      `on: push\njobs:\n  j:\n    runs-on: x\n${envName ? `    environment: ${envName}\n` : ""}    steps:\n      - run: x\n        env:\n          A: \${{ secrets.CLOUDFLARE_API_TOKEN }}\n${extra}`;
    writeFileSync(join(tmp, "prod-ok.yml"), job("hosted-prod-deploy"));
    expect(violations(tmp)).toEqual([]);
    writeFileSync(join(tmp, "prod-staging.yml"), job("hosted-staging-deploy"));
    writeFileSync(
      join(tmp, "prod-mixed.yml"),
      job(
        "hosted-prod-deploy",
        "          B: ${{ secrets.PROD_CLOUDFLARE_API_TOKEN }}\n",
      ),
    );
    expect(violations(tmp).sort()).toEqual([
      "prod-mixed.yml: job j mixes PROD and hosted tokens",
      "prod-staging.yml: prod workflow uses CLOUDFLARE_API_TOKEN",
    ]);
  });
  it("a prod workflow's token outside a job still fails; the object environment form is allowed", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wf-"));
    writeFileSync(
      join(tmp, "prod-top.yml"),
      "on: push\nenv:\n  X: ${{ secrets.CLOUDFLARE_API_TOKEN }}\njobs:\n  j:\n    runs-on: x\n    environment: hosted-prod-deploy\n    steps:\n      - run: x\n",
    );
    writeFileSync(
      join(tmp, "prod-topmix.yml"),
      "on: push\nenv:\n  P: ${{ secrets.PROD_CLOUDFLARE_API_TOKEN }}\njobs:\n  j:\n    runs-on: x\n    environment: hosted-prod-deploy\n    steps:\n      - run: x\n        env:\n          A: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n",
    );
    writeFileSync(
      join(tmp, "prod-obj.yml"),
      "on: push\njobs:\n  j:\n    runs-on: x\n    environment:\n      name: hosted-prod-deploy\n    steps:\n      - run: x\n        env:\n          A: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n",
    );
    expect(violations(tmp).sort()).toEqual([
      "prod-top.yml: prod workflow uses CLOUDFLARE_API_TOKEN outside a job",
      "prod-topmix.yml: prod workflow uses CLOUDFLARE_API_TOKEN outside a job",
    ]);
  });
});

describe("workflow jobs that use repo files have a checkout", () => {
  const usesRepo = (s: { run?: string; "working-directory"?: string }) =>
    /(^|[\s"'=])(\.\/|(\.\.\/)+)?scripts\//.test(s.run ?? "") ||
    /(^|[\s"'=])(\.\.\/)+scripts\//.test(s.run ?? "") ||
    (!!s["working-directory"] &&
      !/^(\/|~|\$|\$\{\{)/.test(s["working-directory"]));
  const dir = join(root, ".github/workflows");
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const [job, def] of Object.entries(
      // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
      (wf(file).jobs ?? {}) as Record<string, any>,
    )) {
      it(`${file} job ${job}`, () => {
        let checkedOut = false;
        const bad: string[] = [];
        for (const s of def.steps ?? []) {
          if (String(s.uses ?? "").startsWith("actions/checkout")) {
            checkedOut = true;
          } else if (usesRepo(s) && !checkedOut) {
            bad.push(s.run ?? s["working-directory"]);
          }
        }
        expect(
          bad,
          `${file} job ${job} uses repo files before actions/checkout`,
        ).toEqual([]);
      });
    }
  }
});

describe("cache-seed.yml (#965)", () => {
  const w = wf("cache-seed.yml");
  it("seeds main's pnpm cache when the lockfile changes; no tests, no secrets", () => {
    expect(triggers(w).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(w.on.push.branches).toEqual(["main"]);
    expect(w.on.push.paths).toEqual(
      expect.arrayContaining(["pnpm-lock.yaml", ".nvmrc"]),
    );
    expect(w.permissions).toEqual({ contents: "read" });
    const text = read(".github/workflows/cache-seed.yml");
    expect(text).not.toContain("secrets.");
    // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
    const steps: any[] = w.jobs.seed.steps;
    const node = steps.find((s) =>
      String(s.uses).startsWith("actions/setup-node@"),
    );
    expect(node.with.cache).toBe("pnpm");
    expect(steps.at(-1).run).toBe(
      "pnpm install --frozen-lockfile --ignore-scripts",
    );
  });
});

describe("release cadence", () => {
  const w = wf("release-cadence.yml");
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  type Step = any;
  const job = w.jobs.cadence;
  const steps: Step[] = job.steps;

  it("runs the same serialized plan on completions, dispatch and a lost-event backstop", () => {
    expect(triggers(w).sort()).toEqual(
      ["workflow_dispatch", "workflow_run", "schedule"].sort(),
    );
    expect(w.on.schedule).toEqual([{ cron: "7,22,37,52 * * * *" }]);
    expect(job.concurrency).toEqual(
      wf("release-please.yml").jobs["release-please"].concurrency,
    );
    expect(job.concurrency.queue).toBe("max");
    expect(w.on.workflow_run.workflows).toEqual([
      "release-please",
      "CI",
      "pr-title",
      "Desktop Build, E2E & Packaging",
    ]);
    expect(w.on.workflow_run.types).toEqual(["completed"]);
    expect(w.concurrency.group).toBe("release-cadence");
    expect(w.concurrency["cancel-in-progress"]).toBe(false);
    // Even a dispatch must use the trusted branch of the real repository.
    expect(job.if).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ github.repository == 'open-artifacts-ai/open-artifacts' && github.ref == 'refs/heads/main' }}",
    );
  });

  it("re-runs after every workflow whose checks the release PR needs", () => {
    // The release PR changes only package.json, CHANGELOG.md and the
    // manifest. Every pull_request workflow either re-triggers the cadence
    // when it completes or cannot run on those files.
    const dir = join(root, ".github/workflows");
    const named = new Set<string>(w.on.workflow_run.workflows);
    const others: Record<string, unknown> = {};
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      const x = wf(f);
      if (!x.on || !("pull_request" in x.on) || named.has(x.name)) continue;
      others[f] = x.on.pull_request?.paths;
    }
    expect(others).toEqual({
      "desktop-real.yml": [
        "tests/desktop-real/**",
        "apps/desktop/**",
        "packages/desktop-core/**",
        "packages/local-sync/**",
        "apps/dashboard/e2e/real/fixtures.ts",
        "apps/dashboard/e2e/real/mcp-client.ts",
        "apps/dashboard/e2e/real/pdf.ts",
        "apps/dashboard/e2e/real/fixtures/slides-demo/**",
        ".github/workflows/desktop-real.yml",
      ],
      "desktop-rune.yml": [
        "apps/desktop-rune/**",
        ".github/workflows/desktop-rune.yml",
      ],
      "ios.yml": ["apps/ios/**", ".github/workflows/ios.yml"],
      "landing-preview.yml": ["apps/landing/**"],
      "landing-preview-close.yml": ["apps/landing/**"],
    });
  });

  it("checks out the default branch only, without persisting credentials", () => {
    const co = steps.filter((s) =>
      String(s.uses).startsWith("actions/checkout@"),
    );
    expect(co).toHaveLength(1);
    expect(co[0].with["persist-credentials"]).toBe(false);
    expect(co[0].with?.ref).toBeUndefined();
  });

  it("mints a narrowly scoped App token only in a conditional step before arming", () => {
    const app = steps.find((s) => s.id === "app");
    expect(String(app.if)).toContain("steps.plan.outputs.write == 'true'");
    expect(
      Object.fromEntries(
        Object.entries(app.with).filter(([k]) => k.startsWith("permission-")),
      ),
    ).toEqual({
      "permission-pull-requests": "write",
      "permission-contents": "write",
    });
    const i = steps.indexOf(app);
    expect(steps[i + 1].name).toBe("arm");
    expect(String(steps[i + 1].if)).toContain(
      "steps.plan.outputs.write == 'true'",
    );
    const plan = steps.find((s) => s.id === "plan");
    expect(steps.indexOf(plan)).toBeLessThan(i);
    expect(plan.run).toContain("release-cadence.ts plan");
    expect(plan.run).toContain("$GITHUB_OUTPUT");
    expect(JSON.stringify(plan)).not.toContain("steps.app");
  });

  it("uses the App token only to arm or regenerate, never to tag", () => {
    const withSecrets = steps.filter((s) =>
      /secrets\.RELEASE_APP/.test(JSON.stringify(s)),
    );
    expect(withSecrets).toHaveLength(1);
    expect(String(withSecrets[0].uses)).toMatch(
      /^actions\/create-github-app-token@/,
    );
    expect(withSecrets[0].id).toBe("app");
    const usesToken = steps.filter((s) =>
      JSON.stringify(s).includes("steps.app.outputs.token"),
    );
    expect(usesToken).toHaveLength(2);
    const [arm, regenerate] = usesToken;
    expect(arm.id).toBe("arm");
    expect(arm.run).toContain("release-cadence.ts arm");
    expect(arm.env.READ_GH_TOKEN).toContain("github.token");
    expect(steps.indexOf(regenerate)).toBe(steps.indexOf(arm) + 1);
    expect(regenerate.if).toContain("steps.arm.outputs.regenerate == 'true'");
    const rp = wf("release-please.yml").jobs["release-please"].steps.find(
      (s: Step) => s.id === "rp",
    );
    expect(regenerate.uses).toBe(rp.uses);
    expect(regenerate.with["skip-github-release"]).toBe(true);
    expect(regenerate.with["target-branch"]).toBe("main");
    expect(regenerate.with["config-file"]).toBe(rp.with["config-file"]);
    expect(regenerate.with["manifest-file"]).toBe(rp.with["manifest-file"]);
    // the blocker step runs with GITHUB_TOKEN, and no other secret is read
    const blocker = steps.find((s) => s.name === "blocker");
    expect(blocker.env.GH_TOKEN).toMatch(/^\$\{\{ github\.token \}\}$/);
    expect(JSON.stringify(w)).not.toMatch(
      /secrets\.(?!RELEASE_APP_ID|RELEASE_APP_PRIVATE_KEY)/,
    );
  });

  it("has minimal permissions: none by default, and only issues are writable", () => {
    expect(w.permissions).toEqual({});
    const p = job.permissions as Record<string, string>;
    expect(Object.entries(p).filter(([, v]) => v === "write")).toEqual([
      ["issues", "write"],
    ]);
    expect(Object.keys(p).sort()).toEqual([
      "checks",
      "contents",
      "issues",
      "pull-requests",
      "statuses",
    ]);
    // The planner reads the release head's check runs on every event.
    expect(p.checks).toBe("read");
    expect(p.contents).toBe("read");
    expect(p["pull-requests"]).toBe("read");
  });

  it("takes no input from the event into its commands", () => {
    for (const s of steps) expect(String(s.run ?? "")).not.toMatch(/\$\{\{/);
  });

  describe("verify-release in release-please.yml", () => {
    const rp = wf("release-please.yml");
    const v = rp.jobs["verify-release"];
    it("runs after both deploys, only when a release was created", () => {
      expect([v.needs].flat()).toEqual(
        expect.arrayContaining(["deploy-prod", "deploy-landing"]),
      );
      expect(String(v.if)).toContain(
        "needs.release-please.outputs.release_created == 'true'",
      );
      expect(String(v.if)).toContain("always()");
      // And after a dispatch whose prod deploy succeeded (a held release's
      // guarded deploy), on the dispatched tag.
      expect(String(v.if)).toContain(
        "github.event_name == 'workflow_dispatch' && inputs.tag != '' && !contains(inputs.tag, '-') && (needs.deploy-prod.result == 'success' || needs.deploy-prod.result == 'failure')",
      );
      expect(v.env.TAG).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ needs.release-please.outputs.tag_name || inputs.tag }}",
      );
    });
    it("can only write issues, and runs the verifier from trusted main", () => {
      expect(v.permissions).toEqual({ contents: "read", issues: "write" });
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const run = v.steps.find((s: any) =>
        String(s.run ?? "").includes("verify-release.ts"),
      );
      expect(run.run).toContain("--tag");
      expect(JSON.stringify(v)).not.toMatch(/secrets\./);
      expect(v.steps[0].with.ref).toContain("github.sha");
    });
    it("is skipped for pre-release tags", () => {
      expect(String(v.if)).toMatch(
        /!contains\(needs\.release-please\.outputs\.tag_name, '-'\)/,
      );
    });
    it("skips prod when deploy-prod skipped itself or the migration guard held the release", () => {
      expect(rp.jobs["deploy-prod"].outputs.held).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ steps.migration.outputs.hold }}",
      );
      expect(v.env.SKIP_PROD).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ (needs.deploy-prod.outputs.installed == 'false' || needs.deploy-prod.outputs.held == 'true') && '--skip-prod' || '' }}",
      );
    });
    it("skips the landing check when deploy-landing did not succeed, in both run lines", () => {
      expect(v.env.SKIP_LANDING).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
        "${{ needs.deploy-landing.result != 'success' && '--skip-landing' || '' }}",
      );
      expect(v.needs).toContain("deploy-landing");
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const runs = v.steps.filter((s: any) =>
        String(s.run ?? "").includes("verify-release.ts"),
      );
      expect(runs).toHaveLength(2);
      for (const r of runs)
        expect(r.run).toContain('${SKIP_LANDING:+"$SKIP_LANDING"}');
    });
  });
});

describe("demo instance workflows", () => {
  const dir = join(root, ".github/workflows");
  const CF = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];
  // Per file: staging-scoped Cloudflare credentials plus that file's own demo secret; never PROD.
  const ALLOWED: Record<string, string[]> = {
    "ops-demo-install.yml": [...CF, "DEMO_OA_ACCESS_TOKEN", "OA_OWNER_EMAIL"],
    "ops-demo-ops-deploy.yml": [...CF, "DEMO_OA_TOKEN"],
    "demo-reset.yml": ["DEMO_OA_TOKEN"],
    "demo-publish.yml": ["DEMO_OA_TOKEN"],
  };
  const GROUPS: Record<string, string> = {
    "ops-demo-install.yml": "demo-deploy",
    "ops-demo-ops-deploy.yml": "demo-ops-deploy",
    "demo-reset.yml": "demo-reset",
    "demo-publish.yml": "demo-publish",
  };
  // secrets.X, secrets['X'] and secrets["X"]
  const SECRET_RE =
    /secrets(?:\.([A-Za-z0-9_]+)|\[\s*['"]([A-Za-z0-9_]+)['"]\s*\])/g;
  const secretsIn = (v: unknown): string[] => {
    const out: string[] = [];
    const walk = (x: unknown) => {
      if (typeof x === "string")
        for (const m of x.matchAll(SECRET_RE))
          out.push((m[1] ?? m[2]) as string);
      else if (x && typeof x === "object") Object.values(x).forEach(walk);
    };
    walk(v);
    return out;
  };
  const demoFiles = readdirSync(dir).filter(
    (n) => /demo/.test(n) && /\.ya?ml$/.test(n),
  );

  it("there is a demo install workflow, named without 'prod'", () => {
    expect(demoFiles).toContain("ops-demo-install.yml");
    for (const f of demoFiles) expect(f).not.toContain("prod");
  });

  it("the secrets matcher sees every syntax", () => {
    expect(
      secretsIn("${{ secrets.A }} ${{ secrets['B'] }} ${{ secrets[\"C\"] }}"),
    ).toEqual(["A", "B", "C"]);
  });

  for (const f of demoFiles) {
    describe(f, () => {
      const w = wf(f);
      it("has an allowlist and a concurrency group", () => {
        expect(ALLOWED[f], `add ${f} to ALLOWED`).toBeDefined();
        expect(GROUPS[f], `add ${f} to GROUPS`).toBeDefined();
      });
      it("uses only its own staging-scoped and demo secrets", () => {
        for (const s of secretsIn(w))
          expect(ALLOWED[f]?.includes(s), s).toBe(true);
      });
      it("serializes on its own group, never cancelling a run", () => {
        const confs = [
          w.concurrency,
          ...Object.values(w.jobs).map(
            (j) => (j as { concurrency?: unknown }).concurrency,
          ),
        ].filter(Boolean) as { group: string; "cancel-in-progress": boolean }[];
        expect(confs.length).toBeGreaterThan(0);
        for (const c of confs) {
          expect(c.group).toBe(GROUPS[f]);
          expect(c["cancel-in-progress"]).toBe(false);
        }
      });
      it("only runs from main", () => {
        for (const [name, j] of Object.entries(w.jobs))
          expect(String((j as { if?: string }).if ?? ""), name).toContain(
            "github.ref == 'refs/heads/main'",
          );
      });
    });
  }

  describe("ops-demo-install.yml", () => {
    const w = wf("ops-demo-install.yml");
    const steps = w.jobs.install.steps;
    it("is dispatch only", () => {
      expect(triggers(w)).toEqual(["workflow_dispatch"]);
    });
    it("runs the demo install through the leak-scanning wrapper with the right credentials", () => {
      const step = steps.find((s: { run?: string }) =>
        String(s.run ?? "").includes('prod-setup.sh "demo-$MODE"'),
      );
      expect(step).toBeDefined();
      // MODE comes only from the dispatch choice and is checked before use.
      expect(step.env.MODE).toBe("${{ inputs.mode }}");
      expect(step.run).toContain('case "$MODE" in install | upgrade) ;;');
      expect(w.on.workflow_dispatch.inputs.mode.options).toEqual([
        "install",
        "upgrade",
      ]);
      expect(step.env.DEMO_PUBLIC_HOME).toBe("${{ vars.DEMO_PUBLIC_HOME }}");
      expect(step.env.CLOUDFLARE_API_TOKEN).toContain(
        "secrets.CLOUDFLARE_API_TOKEN",
      );
      expect(step.env.CLOUDFLARE_ACCOUNT_ID).toContain(
        "secrets.CLOUDFLARE_ACCOUNT_ID",
      );
      expect(step.env.OA_ACCESS_TOKEN).toContain(
        "secrets.DEMO_OA_ACCESS_TOKEN",
      );
      expect(w.env).toMatchObject({
        DEMO_NAME: "open-artifacts-demo",
        DEMO_APP_HOST: "demo.open-artifacts.com",
        DEMO_CONTENT_HOST: "demo-content.open-artifacts.com",
      });
      // #1084: the owner's address is a secret, on the step that needs it.
      expect(w.env).not.toHaveProperty("DEMO_OWNER_EMAIL");
      expect(step.env.DEMO_OWNER_EMAIL).toBe("${{ secrets.OA_OWNER_EMAIL }}");
    });
    it("never calls oa:setup directly", () => {
      expect(JSON.stringify(w)).not.toMatch(/oa:setup/);
    });
    it("revokes setup-ci tokens even on failure", () => {
      const last = steps[steps.length - 1];
      expect(last.if).toBe("always()");
      expect(last.run).toContain("prod-setup.sh demo-cleanup");
    });
  });

  describe("release-please.yml deploy-demo", () => {
    const rp = wf("release-please.yml");
    const job = rp.jobs["deploy-demo"];
    it("runs in parallel with deploy-prod, only on a release and only when DEMO_ENABLED", () => {
      expect([job.needs].flat()).toEqual([
        "release-please",
        "bus-scope",
        "publish-npm",
        "recover-npm",
      ]);
      expect([rp.jobs["deploy-prod"].needs].flat()).not.toContain(
        "deploy-demo",
      );
      expect(String(job.if)).toContain("vars.DEMO_ENABLED == 'true'");
      expect(String(job.if)).toContain(
        "needs.release-please.outputs.release_created == 'true'",
      );
      expect(String(job.if)).toContain("github.ref == 'refs/heads/main'");
    });
    it("uses !cancelled(), not always(), in the job condition", () => {
      expect(String(job.if)).toContain("!cancelled()");
      expect(String(job.if)).not.toContain("always()");
    });
    it("has read-only contents permission", () => {
      expect(job.permissions).toEqual({ contents: "read" });
    });
    it("has a pre-release guard and gates its steps on it", () => {
      const g = job.steps.find((s: { id?: string }) => s.id === "guard");
      expect(g.run).toContain("isPrerelease");
      for (const s of job.steps)
        if (s !== g)
          expect(String(s.if), s.name ?? s.uses ?? s.run).toContain(
            "steps.guard.outputs.deploy == 'true'",
          );
    });
    it("upgrades through the wrapper with demo credentials and never PROD secrets", () => {
      expect(job.concurrency).toEqual({
        group: "demo-deploy",
        "cancel-in-progress": false,
      });
      const s = JSON.stringify(job);
      expect(s).toContain("prod-setup.sh demo-upgrade");
      expect(s).toContain("prod-setup.sh demo-cleanup");
      expect(s).not.toMatch(/oa:setup/);
      expect(s).toContain("secrets.DEMO_OA_ACCESS_TOKEN");
      expect(s).not.toContain("PROD_CLOUDFLARE_API_TOKEN");
      expect(
        secretsIn(job).every((x) =>
          ALLOWED["ops-demo-install.yml"]?.includes(x),
        ),
      ).toBe(true);
    });
    it("is independent of deploy-prod and deploy-landing", () => {
      expect(JSON.stringify(rp.jobs["deploy-prod"])).not.toContain(
        "deploy-demo",
      );
      expect(JSON.stringify(rp.jobs["deploy-landing"])).not.toContain(
        "deploy-demo",
      );
    });
    it("verify-release waits for it, tolerates it being skipped, and checks the demo only when enabled", () => {
      const v = rp.jobs["verify-release"];
      expect([v.needs].flat()).toEqual(
        expect.arrayContaining([
          "deploy-prod",
          "deploy-landing",
          "deploy-demo",
        ]),
      );
      expect(String(v.if)).toContain("always()");
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const runs = v.steps.filter((s: any) =>
        String(s.run ?? "").includes("verify-release.ts"),
      );
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const withDemo = runs.filter((s: any) => s.run.includes("--demo-url"));
      expect(withDemo).toHaveLength(1);
      expect(withDemo[0].run).toContain("https://demo.open-artifacts.com");
      expect(String(withDemo[0].if)).toContain("vars.DEMO_ENABLED == 'true'");
      // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
      const without = runs.find((s: any) => !s.run.includes("--demo-url"));
      expect(String(without.if)).toContain("vars.DEMO_ENABLED != 'true'");
    });
  });

  describe("checkouts in demo workflows", () => {
    const checkouts = (
      jobs: Record<
        string,
        { steps?: { uses?: string; with?: Record<string, unknown> }[] }
      >,
    ) =>
      Object.values(jobs).flatMap((j) =>
        (j.steps ?? []).filter((s) =>
          String(s.uses ?? "").startsWith("actions/checkout"),
        ),
      );
    it("never persist credentials", () => {
      for (const f of demoFiles) {
        const co = checkouts(wf(f).jobs);
        expect(co.length, f).toBeGreaterThan(0);
        for (const s of co)
          expect(s.with?.["persist-credentials"], f).toBe(false);
      }
      const dd = checkouts({ d: wf("release-please.yml").jobs["deploy-demo"] });
      expect(dd.length).toBeGreaterThan(0);
      for (const s of dd) expect(s.with?.["persist-credentials"]).toBe(false);
    });
  });

  describe("prod-setup.sh modes by workflow", () => {
    const modesIn = (f: string) =>
      [...JSON.stringify(wf(f)).matchAll(/prod-setup\.sh ([a-z-]+)/g)].map(
        (m) => m[1] as string,
      );
    const demoJob = (f: string, job: string) =>
      [
        ...JSON.stringify(wf(f).jobs[job]).matchAll(
          /prod-setup\.sh ([a-z-]+)/g,
        ),
      ].map((m) => m[1] as string);
    it("demo workflows call only demo-* modes", () => {
      for (const f of demoFiles)
        for (const m of modesIn(f)) expect(m, f).toMatch(/^demo-/);
      expect(
        demoJob("release-please.yml", "deploy-demo").length,
      ).toBeGreaterThan(0);
      for (const m of demoJob("release-please.yml", "deploy-demo"))
        expect(m).toMatch(/^demo-/);
    });
    it("deploy-prod and ops-prod-* call only prod modes", () => {
      const prod = new Set(["install", "preflight", "upgrade", "cleanup"]);
      for (const m of demoJob("release-please.yml", "deploy-prod"))
        expect(prod.has(m), m).toBe(true);
      for (const f of readdirSync(dir).filter((n) => /^ops-prod-/.test(n)))
        for (const m of modesIn(f)) expect(prod.has(m), `${f} ${m}`).toBe(true);
    });
  });
});

// GitHub evaluates workflow- and job-level env before a runner exists: the
// runner and steps contexts are not available there, and a dispatch fails
// with "Unrecognized named-value". actionlint (ci.yml lint job) also catches
// this; this keeps it in the test suite.
describe("workflow and job env use only contexts available there", () => {
  const dir = join(root, ".github/workflows");
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    it(file, () => {
      const w = wf(file);
      const bad: string[] = [];
      const check = (where: string, env: unknown) => {
        for (const [k, v] of Object.entries(
          (env ?? {}) as Record<string, unknown>,
        ))
          if (/\$\{\{[^}]*\b(runner|steps)\./.test(String(v)))
            bad.push(`${where}.env.${k}`);
      };
      check("workflow", w.env);
      for (const [job, def] of Object.entries(
        // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
        (w.jobs ?? {}) as Record<string, any>,
      ))
        check(`jobs.${job}`, def.env);
      expect(bad).toEqual([]);
    });
  }
});

// W9b (design 10.1), public half: install writes are the Provisioning API's.
// No public workflow names a retired hosted file, target or secret, and every
// oa:hosted call in one is a kept command. Hosted workflows (the paths in
// scripts/ci/private-paths.txt) are checked by scripts/ci/hosted-workflow-rules.test.ts,
// which moves with them (#1056).
describe("W9b: public workflows keep the retired hosted writes retired", () => {
  const privatePaths = new Set(
    read("scripts/ci/private-paths.txt")
      .split("\n")
      .map((l) => l.replace(/#.*/, "").trim())
      .filter(Boolean),
  );
  const workflows = readdirSync(join(root, ".github/workflows")).filter(
    (f) => /\.ya?ml$/.test(f) && !privatePaths.has(`.github/workflows/${f}`),
  );

  it("checks at least the public workflows", () => {
    expect(workflows).toContain("ci.yml");
  });

  it("no public workflow names a retired file, target or secret", () => {
    const banned =
      /hosted-ops|ci-args|redline-creds|redline-deploy|hosted-turnstile-keys|prod-clean-cli|inventory-key|INVENTORY_KEY|secrets\.REDLINE_RL_|CREATE_OWNER_EMAIL|TURNSTILE_KEYS/;
    for (const f of workflows)
      expect(read(`.github/workflows/${f}`), f).not.toMatch(banned);
  });

  it("every oa:hosted call in a public workflow is a kept command", () => {
    for (const f of workflows)
      for (const [, cmd] of read(`.github/workflows/${f}`).matchAll(
        /oa:hosted\s+(?:"\$\{[^}]*\}"|([a-z-]+))/g,
      ))
        expect(
          ["status", "publish-release", "publish-floor"],
          `${f}: ${cmd}`,
        ).toContain(cmd ?? "(argv)");
  });
});

// #1782: a failed release run keeps a `blocker` issue open.
describe("release-alert.yml", () => {
  const w = wf("release-alert.yml");
  const raw = read(".github/workflows/release-alert.yml");
  // biome-ignore lint/suspicious/noExplicitAny: untyped YAML
  const steps: any[] = w.jobs.report.steps;
  const step = steps.at(-1);

  it("watches release-please on main, completed runs only", () => {
    expect(triggers(w)).toEqual(["workflow_run"]);
    expect(w.on.workflow_run.workflows).toEqual(["release-please"]);
    expect(w.on.workflow_run.types).toEqual(["completed"]);
    expect(w.on.workflow_run.branches).toEqual(["main"]);
  });
  it("grants nothing at the top, only read scopes and issue writes to its one job", () => {
    expect(w.permissions).toEqual({});
    expect(Object.keys(w.jobs)).toEqual(["report"]);
    expect(w.jobs.report.permissions).toEqual({
      actions: "read",
      contents: "read",
      issues: "write",
    });
  });
  it("checks out only the trusted workflow SHA without credentials or dependency installs", () => {
    expect(steps).toHaveLength(3);
    expect(steps[0].uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(steps[0].with).toEqual({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      ref: "${{ github.sha }}",
      "sparse-checkout": "scripts/ci",
      "persist-credentials": false,
    });
    expect(steps[1].uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
    expect(step.run).toBe(
      "node --experimental-strip-types scripts/ci/release-alert.ts",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(step.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(raw).not.toMatch(/secrets\./);
  });
  it("never interpolates an expression into the script", () => {
    expect(step.run).not.toContain("${{");
    for (const k of ["EVENT", "CONCLUSION", "RUN", "SHA", "JOBS_URL"])
      expect(step.env[k]).toMatch(/^\$\{\{ github\.event\.workflow_run\./);
  });
  it("serializes completions without cancelling a running one", () => {
    expect(w.concurrency).toEqual({
      group: "release-alert",
      "cancel-in-progress": false,
      queue: "max",
    });
  });
  const TITLE = "release-please failed";
  const SHA = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const issue = (number: number, title = TITLE) => ({
    number,
    title,
    body: "",
    author: { login: "app/github-actions" },
  });
  // The real shape of a run where only release-please failed (run
  // 42557712423): it is red and every job after it is skipped. With a
  // downstream list, release-please passed and those jobs ended as given.
  const DOWNSTREAM = ["deploy-landing", "deploy-prod", "publish-npm"];
  const jobs = (...down: [string, string][]) => {
    const list = [
      {
        name: "release-please",
        conclusion: down.length ? "success" : "failure",
      },
      ...DOWNSTREAM.filter((n) => !down.some(([d]) => d === n)).map((name) => ({
        name,
        conclusion: "skipped",
      })),
      ...down.map(([name, conclusion]) => ({ name, conclusion })),
    ].map((j) => ({ ...j, head_sha: SHA, run_id: 1, steps: [] }));
    return { jobs: list, total_count: list.length };
  };
  const alert = (
    conclusion: string,
    opts: {
      issues?: unknown[];
      jobs?: unknown;
      event?: string;
      sha?: string;
      fail?: "list" | "jobs" | "write";
      times?: number;
    } = {},
  ) => {
    const calls: string[] = [];
    const waits: number[] = [];
    const logs: string[] = [];
    let failures = 0;
    let code = 0;
    try {
      report(
        {
          REPO: "o/r",
          EVENT: opts.event ?? "push",
          CONCLUSION: conclusion,
          RUN: "https://github.com/o/r/actions/runs/1",
          SHA: opts.sha ?? SHA,
          JOBS_URL: "https://api.github.com/repos/o/r/actions/runs/1/jobs",
        },
        (cmd, args) => {
          if (cmd !== "gh") throw new Error("unexpected command");
          calls.push(args.join(" "));
          const op =
            args[0] === "api" ? "jobs" : args[1] === "list" ? "list" : "write";
          if (opts.fail === op && failures++ < (opts.times ?? Infinity))
            return { code: 1, stderr: "HTTP 502", stdout: "" };
          return {
            code: 0,
            stderr: "",
            stdout:
              op === "list"
                ? JSON.stringify(opts.issues ?? [])
                : op === "jobs"
                  ? JSON.stringify(
                      opts.jobs ??
                        (conclusion === "success"
                          ? {
                              jobs: [
                                {
                                  name: "release-please",
                                  conclusion,
                                  run_id: 1,
                                  head_sha: opts.sha ?? SHA,
                                },
                              ],
                              total_count: 1,
                            }
                          : jobs()),
                    )
                  : "",
          };
        },
        (s) => logs.push(s),
        (ms) => waits.push(ms),
      );
    } catch (e) {
      logs.push(String(e));
      code = 1;
    }
    const writes = calls.filter(
      (c) => !c.startsWith("issue list") && !c.startsWith("api "),
    );
    return { code, calls, writes, waits, out: logs.join("\n") };
  };

  it("retries reads, never issue writes, and rejects incomplete job data", () => {
    for (const fail of ["list", "jobs"] as const) {
      const r = alert("failure", { fail, times: 2 });
      expect(r.code).toBe(0);
      expect(r.waits.map((ms) => Math.round(ms / 1000) * 1000)).toEqual([
        1000, 2000,
      ]);
      expect(r.writes).toHaveLength(1);
    }
    const lost = alert("failure", { fail: "write" });
    expect(lost.code).toBe(1);
    expect(lost.waits).toEqual([]);
    expect(lost.writes).toHaveLength(1);
    for (const data of [
      {},
      { jobs: [] },
      { jobs: [{ name: "deploy-prod", conclusion: "success" }] },
      { ...jobs(), total_count: 1000 },
    ]) {
      const r = alert("failure", { jobs: data });
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([]);
    }
  });
  it("lists open blocker issues with the exact arguments, once", () => {
    const r = alert("success");
    expect(r.calls.filter((c) => c.startsWith("issue list"))).toEqual([
      "issue list --repo o/r --state open --label blocker --limit 1000 --json number,title,body,author",
    ]);
  });
  it("reads the failed run's jobs from the event's jobs URL", () => {
    const r = alert("failure");
    expect(r.calls).toContain("api repos/o/r/actions/runs/1/jobs?per_page=100");
  });
  it.each(["failure", "timed_out", "startup_failure"])(
    "%s with only release-please red and no open issue opens the plain one",
    (c) => {
      const r = alert(c, { jobs: jobs() });
      expect(r.code).toBe(0);
      expect(r.writes).toHaveLength(1);
      expect(r.writes[0]).toMatch(
        /^issue create --repo o\/r --title release-please failed --label blocker --body .*actions\/runs\/1 .*a{40}.* /,
      );
      expect(r.writes[0]).toContain(c);
    },
  );
  it("failure with an open issue comments on the first match, opens no second", () => {
    const r = alert("failure", {
      issues: [issue(8, "something else"), issue(7), issue(9)],
    });
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(/^issue comment 7 --repo o\/r --body /);
    expect(r.writes[0]).toContain("actions/runs/1");
  });
  it("another issue's title does not count as the open one", () => {
    const r = alert("failure", { issues: [issue(8, "something else")] });
    expect(r.writes[0]).toMatch(/^issue create /);
  });
  it("a failed downstream job gets its own issue titled with the full sha", () => {
    const r = alert("failure", {
      jobs: jobs(["deploy-prod", "failure"]),
      issues: [issue(7)],
    });
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(
      new RegExp(
        `^issue create --repo o/r --title release-please failed at ${SHA} \\(deploy-prod\\) --label blocker --body .*deploy-prod.*successful check of this destination`,
      ),
    );
  });
  it.each(["timed_out", "cancelled"])(
    "a downstream job that ended %s also gets the issue for the sha",
    (conclusion) => {
      const r = alert("failure", { jobs: jobs(["deploy-prod", conclusion]) });
      expect(r.writes).toHaveLength(1);
      expect(r.writes[0]).toContain(`--title release-please failed at ${SHA} `);
      expect(r.writes[0]).toContain("deploy-prod");
    },
  );
  it("skipped downstream jobs do not count: release-please alone is the plain issue", () => {
    const r = alert("failure", { jobs: jobs() });
    expect(r.writes[0]).toContain("--title release-please failed --label");
    expect(r.writes[0]).not.toContain(" at ");
  });
  it("a downstream failure again comments on that sha's issue", () => {
    const t = `${TITLE} at ${SHA} (npm)`;
    const r = alert("failure", {
      jobs: jobs(["publish-npm", "failure"]),
      issues: [issue(7), issue(12, t)],
    });
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(/^issue comment 12 /);
  });
  it("success closes the plain issue, naming the run", () => {
    const r = alert("success", { issues: [issue(7)] });
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(
      /^issue close 7 --repo o\/r --comment Green again: .*actions\/runs\/1/,
    );
  });
  it("success closes the plain issue only when downstream proof is missing even at the same sha", () => {
    const r = alert("success", {
      issues: [issue(7), issue(12, `${TITLE} at ${SHA}`)],
    });
    expect(r.writes.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual([
      "issue close 7",
    ]);
  });
  it("a green run of another sha does not close a downstream failure's issue", () => {
    const r = alert("success", {
      sha: OTHER,
      issues: [issue(12, `${TITLE} at ${SHA}`)],
    });
    expect(r.writes).toEqual([]);
  });
  it("success with no open issue does nothing", () => {
    const r = alert("success");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
  });
  it.each(["cancelled", "skipped", "neutral", ""])(
    "%j is neither red nor green: nothing changes, and it says so",
    (c) => {
      const r = alert(c, { issues: [issue(7)] });
      expect(r.code).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.out).toContain("nothing changed");
    },
  );
  it.each(["workflow_dispatch", "schedule", ""])(
    "a %j run counts as nothing, red or green",
    (event) => {
      for (const c of ["failure", "success"]) {
        const r = alert(c, { event, issues: [issue(7)] });
        expect(r.code).toBe(0);
        expect(r.calls).toEqual([]);
        expect(r.out).toContain("not counted");
      }
    },
  );
  it("a failed issue list fails the job and creates nothing", () => {
    for (const c of ["failure", "success"]) {
      const r = alert(c, { fail: "list", issues: [issue(7)] });
      expect(r.code).not.toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.out).toContain("could not read issue list after 4 tries");
    }
  });
  it("a failed jobs read fails the job and creates nothing, never guessing", () => {
    const r = alert("failure", { fail: "jobs" });
    expect(r.code).not.toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("jobs?per_page=100 after 4 tries");
  });
});

describe("workflow supply chain (#472)", () => {
  const dir = ".github/workflows";
  const files = readdirSync(join(root, dir)).filter((f) => f.endsWith(".yml"));
  type Step = {
    uses?: string;
    with?: Record<string, unknown>;
    name?: string;
    run?: string;
  };
  const steps = (): { where: string; step: Step; rest: Step[] }[] =>
    files.flatMap((f) =>
      Object.entries(wf(f).jobs as Record<string, { steps?: Step[] }>).flatMap(
        ([job, j]) =>
          (j.steps ?? []).map((step, i, all) => ({
            where: `${f}:${job}`,
            step,
            rest: all.slice(i + 1),
          })),
      ),
    );

  // A rule that scans nothing passes forever; prove the scan sees the repo.
  it("the scan sees the workflows and their actions", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(steps().filter((s) => s.step.uses).length).toBeGreaterThan(50);
  });

  const unpinned = (uses: string | undefined) =>
    uses !== undefined &&
    !uses.startsWith("./") &&
    !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(uses);

  it("every action is pinned by a full commit SHA", () => {
    const bad = steps()
      .filter((s) => unpinned(s.step.uses))
      .map((s) => `${s.where}: ${s.step.uses}`);
    expect(bad).toEqual([]);
  });

  it("every pinned action carries a version comment", () => {
    const bad = files.flatMap((f) =>
      read(`${dir}/${f}`)
        .split("\n")
        .filter((l) => /uses: *\S+@[0-9a-f]{40}/.test(l))
        .filter((l) => !/@[0-9a-f]{40} +# +v\d/.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(bad).toEqual([]);
  });

  it("the pin rule rejects tags, branches, short SHAs and passes a full SHA", () => {
    const sha = "a".repeat(40);
    expect(unpinned("actions/checkout@v4")).toBe(true);
    expect(unpinned("actions/checkout@main")).toBe(true);
    expect(unpinned(`actions/checkout@${"a".repeat(7)}`)).toBe(true);
    expect(unpinned("actions/checkout")).toBe(true);
    expect(unpinned(`actions/checkout@${sha}`)).toBe(false);
    expect(unpinned(`actions/cache/restore@${sha}`)).toBe(false);
    expect(unpinned("./.github/actions/x")).toBe(false);
  });

  // No job pushes today, so no checkout keeps its token. A job that must push
  // gets its checkout listed here with the reason.
  const mayPersist: Record<string, string> = {};

  it("every checkout drops its credentials", () => {
    const bad = steps()
      .filter((s) => s.step.uses?.startsWith("actions/checkout@"))
      .filter((s) => s.step.with?.["persist-credentials"] !== false)
      .filter((s) => !(s.where in mayPersist))
      .map((s) => s.where);
    expect(bad).toEqual([]);
  });

  it("no job that persists credentials is unexplained", () => {
    for (const [where, why] of Object.entries(mayPersist))
      expect(why.length, where).toBeGreaterThan(10);
  });

  it("no job pushes with the checkout's token", () => {
    const bad = steps()
      .filter((s) => /\bgit +(push|commit|tag)\b/.test(s.step.run ?? ""))
      .map((s) => s.where)
      .filter((w) => !(w in mayPersist));
    expect(bad).toEqual([]);
  });
});

describe("Windows per-user installer (#4655)", () => {
  type Step = {
    if?: string;
    run?: string;
    uses?: string;
    with?: { name?: string; path?: string; "if-no-files-found"?: string };
  };
  const desktop = wf("desktop.yml");
  const windows = desktop.jobs["desktop-windows"];
  const releaseJobs = wf("desktop-release.yml").jobs;
  const pack = "pnpm --filter @oa/desktop run package:win --installer";
  const smoke = "./apps/desktop/scripts/verify-packaged-win.ps1";

  it("runs the installer even on PRs outside the full desktop suite", () => {
    expect(desktop.on.pull_request).toBeNull();
    expect(windows.if).toBeUndefined();
    expect(windows["runs-on"]).toBe("windows-latest");
    const steps: Step[] = windows.steps;
    expect(steps.findIndex((s) => s.run === smoke)).toBeLessThan(
      steps.findIndex((s) => s.run?.endsWith("run test:e2e")),
    );
    const scope = desktop.jobs.scope.steps.find(
      (s: { id?: string }) => s.id === "paths",
    );
    for (const path of desktop.on.push.paths) {
      expect(scope.run).toContain(path.replace(/\/\*\*$/, ""));
    }
  });

  it("checks the same setup before PR uploads", () => {
    const steps: Step[] = windows.steps;
    const build = steps.findIndex((s) => s.run === pack && !s.if);
    const check = steps.findIndex((s) => s.run === smoke && !s.if);
    const upload = steps.findIndex(
      (s) => s.uses?.startsWith("actions/upload-artifact@") && !s.if,
    );
    expect(build).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(build);
    expect(upload).toBeGreaterThan(check);
    const options = steps[upload].with;
    expect(options?.["if-no-files-found"]).toBe("error");
    const paths = options?.path?.trim().split(/\s+/);
    for (const suffix of [
      "*-setup.exe",
      "*-setup.exe.sha256",
      "*.zip",
      "*.zip.sha256",
    ]) {
      expect(paths).toContain(`apps/desktop/release/win-x64/${suffix}`);
    }
  });

  it("builds, signs, hashes, and smoke-tests the same setup before release publish", () => {
    const pkgSteps: Step[] = releaseJobs["package-windows"].steps;
    const signSteps: Step[] = releaseJobs["sign-windows"].steps;
    const verifySteps: Step[] = releaseJobs["verify-windows"].steps;
    expect(
      pkgSteps.some(
        (s) =>
          s.run === `${pack} --pre-signed-app` &&
          s.if === "env.WIN_SIGN_MODE != 'none'",
      ),
    ).toBe(true);
    expect(
      pkgSteps.some(
        (s) =>
          s.run === `${pack} --pre-staged` &&
          s.if === "env.WIN_SIGN_MODE == 'none'",
      ),
    ).toBe(true);
    const upload = signSteps.findIndex(
      (s) => s.uses?.startsWith("actions/upload-artifact@") && !s.if,
    );
    expect(upload).toBeGreaterThan(-1);
    const options = signSteps[upload].with;
    expect(options?.["if-no-files-found"]).toBe("error");
    const paths = options?.path?.trim().split(/\s+/);
    for (const suffix of ["*-setup.exe", "*-setup.exe.sha256"]) {
      expect(paths).toContain(`apps/desktop/release/win-x64/${suffix}`);
    }
    expect(verifySteps.some((s) => s.run === smoke && !s.if)).toBe(true);
    expect(releaseJobs["publish-release"].needs).toContain("verify-windows");
  });
});

describe("desktop.yml Intel macOS build (#4270)", () => {
  type Step = {
    name?: string;
    run?: string;
    uses?: string;
    with?: Record<string, unknown>;
  };
  type Job = { "runs-on"?: string; steps?: Step[] };
  const jobs = wf("desktop.yml").jobs as Record<string, Job>;
  const job: Job = jobs["desktop-macos-x64"] ?? {};
  const steps = job.steps ?? [];
  const at = (re: RegExp) => steps.findIndex((s) => re.test(s.run ?? ""));
  const upload = steps.findIndex((s) =>
    s.uses?.startsWith("actions/upload-artifact@"),
  );

  it("runs on an Intel runner and stops when the runner is not Intel", () => {
    // GitHub's Intel macOS labels end in -intel or -large. A bare macos-latest
    // or macos-15 is Apple Silicon, where an x64 app only runs translated.
    expect(job["runs-on"]).toMatch(/^macos-[\w.]+-(intel|large)$/);
    const guard = at(/uname -m/);
    expect(guard).toBeGreaterThan(-1);
    expect(steps[guard]?.run).toContain("x86_64");
    expect(guard).toBeLessThan(at(/package-mac\.mjs/));
  });

  it("packages for x64, checks the chip, smoke-tests the app, then uploads", () => {
    const pack = at(/package-mac\.mjs\b.*--arch x64/);
    const lipo = at(/lipo -archs/);
    const smoke = at(/verify-packaged-mac\.mjs\b.*--arch x64/);
    expect(pack).toBeGreaterThan(-1);
    expect(lipo).toBeGreaterThan(pack);
    expect(smoke).toBeGreaterThan(lipo);
    expect(upload).toBeGreaterThan(smoke);
    // The lipo step reads the packaged x64 app and fails on anything else.
    expect(steps[lipo]?.run).toContain("release/mac-x64/Open Artifacts.app");
    expect(steps[lipo]?.run).toMatch(/= "?x86_64"?/);
  });

  it("uploads the x64 .dmg and its checksum, and fails when there is none", () => {
    const w = steps[upload]?.with ?? {};
    expect(w.name).toBe("open-artifacts-desktop-macos-x64");
    const paths = String(w.path).trim().split(/\s+/);
    expect(paths).toContain("apps/desktop/release/mac-x64/*.dmg");
    expect(paths).toContain("apps/desktop/release/mac-x64/*.dmg.sha256");
    expect(w["if-no-files-found"]).toBe("error");
  });

  it("keeps the Apple Silicon build", () => {
    const arm = (jobs["desktop-macos"]?.steps ?? []).find((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(arm?.with?.name).toBe("open-artifacts-desktop-macos-arm64");
    expect(String(arm?.with?.path)).toContain(
      "apps/desktop/release/mac-arm64/*.dmg",
    );
  });
});

describe("landing-only dispatch of release-please", () => {
  const { on, jobs } = wf("release-please.yml");
  const dispatchJobs = Object.entries(jobs).filter(([, job]) =>
    String((job as { if?: string }).if ?? "").includes("workflow_dispatch"),
  );

  it("declares a boolean landing_only input that defaults to false", () => {
    expect(on.workflow_dispatch.inputs.landing_only).toMatchObject({
      type: "boolean",
      default: false,
      required: false,
    });
    expect(on.workflow_dispatch.inputs.landing_only.description).toMatch(
      /only open-artifacts\.com/,
    );
  });

  it("skips the prod deploy on a landing-only dispatch, but not the landing deploy", () => {
    expect(jobs["deploy-prod"].if).toContain(
      "inputs.tag != '' && !inputs.landing_only",
    );
    expect(jobs["deploy-landing"].if).not.toContain("landing_only");
    // The push path is unchanged.
    expect(jobs["deploy-prod"].if).toContain(
      "needs.release-please.outputs.release_created == 'true' ||",
    );
  });

  it("lets nothing but deploy-landing and deploy-prod fire on a dispatch", () => {
    expect(dispatchJobs.map(([name]) => name).sort()).toEqual([
      "deploy-landing",
      "deploy-prod",
      "verify-release",
    ]);
    // verify-release only runs after a prod deploy that succeeded or failed, so
    // a skipped prod deploy (landing-only) skips it by construction.
    expect(jobs["verify-release"].needs).toContain("deploy-prod");
    expect(jobs["verify-release"].if).toContain(
      "(needs.deploy-prod.result == 'success' || needs.deploy-prod.result == 'failure')",
    );
    // Every other job requires a push or a release created by a push.
    for (const [name, job] of Object.entries(jobs)) {
      if (dispatchJobs.some(([n]) => n === name)) continue;
      const cond = String((job as { if?: string }).if ?? "");
      expect(
        cond.includes("github.event_name == 'push'") ||
          cond.includes("release_created == 'true'") ||
          cond.includes("needs.pack-npm.result == 'success'") ||
          cond.includes("needs.publish-npm.result == 'success'"),
        name,
      ).toBe(true);
    }
  });
});

describe("chrome-extension-release.yml (#5969)", () => {
  const w = wf("chrome-extension-release.yml");
  it("runs on a published release or a tagged dispatch, apart from deploys", () => {
    expect(triggers(w).sort()).toEqual(["release", "workflow_dispatch"]);
    expect(w.on.release.types).toEqual(["published"]);
    expect(w.on.workflow_dispatch.inputs.tag.required).toBe(true);
    expect(w.jobs.build.if).toContain("!github.event.release.prerelease");
  });
  it("lets only the upload job write, and it runs no repository code", () => {
    expect(w.permissions).toEqual({});
    expect(w.jobs.build.permissions).toEqual({ contents: "read" });
    expect(w.jobs.upload.permissions).toEqual({ contents: "write" });
    expect(JSON.stringify(w.jobs.upload)).not.toMatch(/checkout|pnpm|node /);
    for (const job of Object.values(w.jobs))
      for (const s of (job as { steps: { uses?: string }[] }).steps)
        if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
  });
});
