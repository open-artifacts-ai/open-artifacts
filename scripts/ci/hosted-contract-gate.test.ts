import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  evaluate,
  fileSource,
  isContractInput,
  parseMode,
  propose,
  run,
  VERDICT_MAX_BYTES,
  type VerdictSource,
} from "./hosted-contract-gate.ts";

const script = fileURLToPath(
  new URL("./hosted-contract-gate.ts", import.meta.url),
);
const repo = join(dirname(script), "../..");
const contract = "contracts/hosted.v1.json";
const POLICY = "c".repeat(40);
const PIN = "v0.614.2";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "contract-gate-"));
  dirs.push(dir);
  return dir;
}

/** A real repository, so tree comparison and blob ids are git's own. */
function repository() {
  const root = temp();
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git("add", "-A");
    git("commit", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  const base = commit({ [contract]: "{}\n", "README.md": "a\n" });
  return { root, git, commit, base };
}
type Repo = ReturnType<typeof repository>;

/** The checkout GitHub gives a pull_request run: head merged into base. */
function pullRequest(
  r: Repo,
  files: Record<string, string>,
  onMain: Record<string, string> = {},
) {
  r.git("checkout", "-q", "-b", "pr", r.base);
  const head = r.commit(files);
  r.git("checkout", "-q", "main");
  if (Object.keys(onMain).length) r.commit(onMain);
  r.git("checkout", "-q", "--detach", "main");
  r.git("merge", "--no-ff", "-m", "merge", head);
  return {
    head,
    env: {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: r.base,
      HEAD_SHA: head,
    },
  };
}

/** The checkout of a merge_group run: the queue's own commit. */
function mergeGroup(r: Repo, base: string, files: Record<string, string>) {
  r.git("checkout", "-q", "--detach", base);
  const head = r.commit(files);
  return {
    head,
    env: { GITHUB_EVENT_NAME: "merge_group", BASE_SHA: base, HEAD_SHA: head },
  };
}

const blob = (r: Repo) => r.git("rev-parse", `HEAD:${contract}`);

function verdict(r: Repo, head: string, changes: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    publicCommitSha: head,
    contractBlobSha: blob(r),
    cloudPolicyRevision: POLICY,
    pinnedVersion: PIN,
    verdict: "compatible",
    ...changes,
  };
}

/** Writes outside the checkout, where a trusted step would put it. */
function deliver(body: unknown) {
  const path = join(temp(), "verdict.json");
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return {
    HOSTED_VERDICT_FILE: path,
    HOSTED_CLOUD_POLICY_REVISION: POLICY,
    HOSTED_PINNED_VERSION: PIN,
  };
}

const enforce = { HOSTED_CONTRACT_GATE_MODE: "enforce" };
const changed = { [contract]: '{"a":1}\n' };
const out = (result: { lines: string[] }) => result.lines.join("\n");

describe("contract inputs", () => {
  it("counts the contract, its dispositions and the generator's sources", () => {
    for (const path of [
      contract,
      "contracts/changes/new-route.json",
      "apps/server/src/auth/route-policy-table.ts",
      "apps/server/migrations/0999_x.sql",
      "apps/server/wrangler.template.jsonc",
      "packages/shared/src/flags.ts",
      "packages/shared/src/rate-keys.ts",
      "scripts/ci/hosted-contract.ts",
    ])
      expect(isContractInput(path), path).toBe(true);
    for (const path of [
      "README.md",
      "contracts/README.md",
      "apps/server/src/index.ts",
      "apps/dashboard/src/main.tsx",
    ])
      expect(isContractInput(path), path).toBe(false);
  });

  // A new generator source must be added to the list, or a change to it
  // would pass as "unchanged".
  it("covers every file the generator imports", () => {
    const generator = join(repo, "scripts/ci/hosted-contract.ts");
    const imports = [
      ...readFileSync(generator, "utf8").matchAll(/from "(\.[^"]+)"/g),
    ].map(([, spec]) =>
      relative(repo, join(dirname(generator), spec as string)).replace(
        /\/dist\/(.*)\.js$/,
        "/src/$1.ts",
      ),
    );
    expect(imports.length).toBeGreaterThan(8);
    for (const path of imports) expect(isContractInput(path), path).toBe(true);
  });
});

describe("unchanged contract", () => {
  it.each(["observe", "enforce"])(
    "passes in %s mode without asking for a verdict",
    async (mode) => {
      const r = repository();
      const { env } = pullRequest(r, { "README.md": "b\n" });
      const source = vi.fn<VerdictSource>();
      const result = await run(
        r.root,
        { ...env, HOSTED_CONTRACT_GATE_MODE: mode },
        { source },
      );
      expect(result.code).toBe(0);
      expect(out(result)).toContain("unchanged");
      expect(source).not.toHaveBeenCalled();
    },
  );

  it("ignores a contract change that only main made", async () => {
    const r = repository();
    const { env } = pullRequest(r, { "README.md": "b\n" }, changed);
    expect(propose(r.root, env).changed).toEqual([]);
  });
});

describe("events", () => {
  it("binds a pull_request verdict to the PR head and the tested tree", () => {
    const r = repository();
    const { env, head } = pullRequest(r, changed);
    expect(propose(r.root, env)).toEqual({
      publicCommitSha: head,
      contractBlobSha: blob(r),
      changed: [contract],
    });
  });

  it("binds a merge_group verdict to the queue commit", () => {
    const r = repository();
    const { env, head } = mergeGroup(r, r.base, changed);
    expect(propose(r.root, env).publicCommitSha).toBe(head);
  });

  it("catches a change that exists only in the merge queue", async () => {
    const r = repository();
    const pr = pullRequest(r, { "README.md": "b\n" });
    expect((await run(r.root, { ...pr.env, ...enforce })).code).toBe(0);

    // The queue's rebased tree differs from what the PR run tested.
    const queued = mergeGroup(r, r.base, { "README.md": "b\n", ...changed });
    const trusted = {
      HOSTED_CLOUD_POLICY_REVISION: POLICY,
      HOSTED_PINNED_VERSION: PIN,
    };
    const without = await run(r.root, {
      ...queued.env,
      ...enforce,
      ...trusted,
    });
    expect(without.code).toBe(1);
    expect(out(without)).toContain("missing-verdict");

    // The PR head's verdict does not carry over to the queue commit.
    const reused = await run(r.root, {
      ...queued.env,
      ...enforce,
      ...deliver(verdict(r, pr.head)),
    });
    expect(reused.code).toBe(1);
    expect(out(reused)).toContain("stale-commit");
  });

  it("includes the changes of a multi-commit queue range", () => {
    const r = repository();
    r.git("checkout", "-q", "--detach", r.base);
    r.commit(changed);
    const head = r.commit({ "README.md": "b\n" });
    const env = {
      GITHUB_EVENT_NAME: "merge_group",
      BASE_SHA: r.base,
      HEAD_SHA: head,
    };
    expect(propose(r.root, env).changed).toEqual([contract]);
  });

  it("sees a deleted or renamed input", () => {
    const r = repository();
    r.git("checkout", "-q", "--detach", r.base);
    r.git("mv", contract, "moved.json");
    const head = r.commit({});
    const env = {
      GITHUB_EVENT_NAME: "merge_group",
      BASE_SHA: r.base,
      HEAD_SHA: head,
    };
    expect(propose(r.root, env)).toMatchObject({
      changed: [contract],
      contractBlobSha: null,
    });
  });

  it.each(["pull_request", "merge_group"])(
    "refuses a %s checkout that is not the event's tree",
    (GITHUB_EVENT_NAME) => {
      const r = repository();
      const other = r.commit(changed);
      r.commit({ "README.md": "b\n" });
      expect(() =>
        propose(r.root, {
          GITHUB_EVENT_NAME,
          BASE_SHA: r.base,
          HEAD_SHA: other,
        }),
      ).toThrow("not the proposed tree");
    },
  );

  it.each(["pull_request", "merge_group"])(
    "needs both SHAs on %s",
    (GITHUB_EVENT_NAME) => {
      const r = repository();
      expect(() => propose(r.root, { GITHUB_EVENT_NAME })).toThrow("SHA");
    },
  );
});

describe("verdicts", () => {
  async function judge(
    make: (r: Repo, head: string) => unknown,
    extra: Record<string, string> = {},
  ) {
    const r = repository();
    const { env, head } = pullRequest(r, changed);
    return run(r.root, {
      ...env,
      ...enforce,
      ...deliver(make(r, head)),
      ...extra,
    });
  }

  it("passes the exact compatible verdict", async () => {
    const result = await judge((r, head) => verdict(r, head));
    expect(result.code).toBe(0);
    expect(out(result)).toContain("verified");
  });

  it.each([
    ["stale-commit", { publicCommitSha: "a".repeat(40) }],
    ["stale-blob", { contractBlobSha: "a".repeat(40) }],
    ["stale-policy", { cloudPolicyRevision: "a".repeat(40) }],
    ["stale-pin", { pinnedVersion: "v0.574.0" }],
    ["incompatible", { verdict: "incompatible" }],
    ["malformed", { verdict: "success" }],
    ["malformed", { schemaVersion: 2 }],
    ["malformed", { publicCommitSha: "abc123" }],
    ["malformed", { pinnedVersion: "latest" }],
    ["malformed", { cloudPolicyRevision: undefined }],
    ["malformed", { extra: true }],
  ])("withholds %s for %o", async (reason, changes) => {
    const result = await judge((r, head) => verdict(r, head, changes));
    expect(result.code).toBe(1);
    expect(out(result)).toContain(reason);
  });

  it.each(["", "not json", "null", "[]", '"compatible"'])(
    "withholds a malformed payload %j",
    async (body) => {
      const result = await judge(() => body);
      expect(result.code).toBe(1);
      expect(out(result)).toContain("malformed");
    },
  );

  it("withholds invalid UTF-8", async () => {
    const r = repository();
    pullRequest(r, changed);
    expect(
      await evaluate(
        {
          publicCommitSha: POLICY,
          contractBlobSha: POLICY,
          changed: [contract],
        },
        { cloudPolicyRevision: POLICY, pinnedVersion: PIN },
        async () => new Uint8Array([0xff, 0xfe]),
        new AbortController().signal,
      ),
    ).toMatchObject({ reason: "malformed" });
  });

  it("withholds an oversized payload", async () => {
    const result = await judge((r, head) =>
      JSON.stringify(verdict(r, head)).padEnd(VERDICT_MAX_BYTES + 1),
    );
    expect(result.code).toBe(1);
    expect(out(result)).toContain("oversized");
  });

  it.each(["HOSTED_CLOUD_POLICY_REVISION", "HOSTED_PINNED_VERSION"])(
    "withholds when the trusted %s is unset",
    async (name) => {
      const result = await judge((r, head) => verdict(r, head), { [name]: "" });
      expect(result.code).toBe(1);
      expect(out(result)).toContain("unconfigured");
    },
  );

  it.each([{}, { HOSTED_VERDICT_FILE: "/nonexistent/verdict.json" }])(
    "withholds a missing verdict %o",
    async (where) => {
      const r = repository();
      const { env } = pullRequest(r, changed);
      const result = await run(r.root, {
        ...env,
        ...enforce,
        HOSTED_CLOUD_POLICY_REVISION: POLICY,
        HOSTED_PINNED_VERSION: PIN,
        ...where,
      });
      expect(result.code).toBe(1);
      expect(out(result)).toContain("missing-verdict");
    },
  );

  it("withholds when the contract itself is gone", async () => {
    const r = repository();
    r.git("checkout", "-q", "--detach", r.base);
    r.git("rm", "-q", contract);
    const head = r.commit({});
    const result = await run(r.root, {
      GITHUB_EVENT_NAME: "merge_group",
      BASE_SHA: r.base,
      HEAD_SHA: head,
      ...enforce,
    });
    expect(result.code).toBe(1);
    expect(out(result)).toContain("contract-missing");
  });
});

describe("timeout", () => {
  const proposal = {
    publicCommitSha: POLICY,
    contractBlobSha: POLICY,
    changed: [contract],
  };
  const trusted = { cloudPolicyRevision: POLICY, pinnedVersion: PIN };
  const good = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      publicCommitSha: POLICY,
      contractBlobSha: POLICY,
      cloudPolicyRevision: POLICY,
      pinnedVersion: PIN,
      verdict: "compatible",
    }),
  );

  it("withholds success from a source that never answers", async () => {
    const deadline = new AbortController();
    const result = evaluate(
      proposal,
      trusted,
      () => new Promise(() => {}),
      deadline.signal,
    );
    deadline.abort();
    expect(await result).toMatchObject({
      status: "withheld",
      reason: "timeout",
    });
  });

  it("withholds a good verdict that arrives after the deadline", async () => {
    const deadline = new AbortController();
    const source: VerdictSource = async () => {
      deadline.abort();
      return good;
    };
    expect(
      await evaluate(proposal, trusted, source, deadline.signal),
    ).toMatchObject({ reason: "timeout" });
  });

  it("does not start a read once the deadline has passed", async () => {
    const source = vi.fn<VerdictSource>();
    expect(
      await evaluate(proposal, trusted, source, AbortSignal.abort()),
    ).toMatchObject({ reason: "timeout" });
    expect(source).not.toHaveBeenCalled();
  });

  it("withholds when the source fails", async () => {
    const source: VerdictSource = async () => {
      throw new Error("boom");
    };
    expect(
      await evaluate(proposal, trusted, source, new AbortController().signal),
    ).toMatchObject({ reason: "unreadable", detail: "boom" });
  });
});

describe("fork pull requests", () => {
  it("refuses a verdict the pull request ships in its own tree", async () => {
    const r = repository();
    const { env, head } = pullRequest(r, changed);
    const body = JSON.stringify(verdict(r, head));
    writeFileSync(join(r.root, "verdict.json"), body);
    const link = join(temp(), "link.json");
    symlinkSync(join(r.root, "verdict.json"), link);
    for (const path of [join(r.root, "verdict.json"), "verdict.json", link]) {
      const result = await run(r.root, {
        ...env,
        ...enforce,
        ...deliver(body),
        HOSTED_VERDICT_FILE: path,
      });
      expect(result.code, path).toBe(1);
      expect(out(result), path).toContain("unreadable");
    }
  });

  it("reads only a regular file", async () => {
    const r = repository();
    await expect(
      fileSource(temp(), r.root)(new AbortController().signal),
    ).rejects.toThrow("regular file");
  });

  it("runs the gate with read access, no secrets and no token", () => {
    const ci = parse(
      readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8"),
    );
    const job = ci.jobs["hosted-contract-gate"];
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toBeUndefined();
    expect(job.if).toBeUndefined();
    expect(job.needs).toBeUndefined();
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(5);
    expect(job.steps[0].with["persist-credentials"]).toBe(false);
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|github\.token|TOKEN/);
  });

  it("gates through test, observing, on both events", () => {
    const ci = parse(
      readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8"),
    );
    expect(ci.jobs.test.needs).toContain("hosted-contract-gate");
    expect(ci.jobs.test.steps[0].run).toContain('[ "$GATE" = success ]');
    const step = ci.jobs["hosted-contract-gate"].steps.at(-1);
    expect(step.if).toBeUndefined();
    const either = (side: "base" | "head") =>
      `\${{ github.event.pull_request.${side}.sha || github.event.merge_group.${side}_sha }}`;
    expect(step.env).toEqual({
      HOSTED_CONTRACT_GATE_MODE: "observe",
      BASE_SHA: either("base"),
      HEAD_SHA: either("head"),
    });
  });
});

describe("modes", () => {
  it("observes unless told to enforce, and rejects anything else", () => {
    expect(parseMode(undefined)).toBe("observe");
    expect(parseMode("")).toBe("observe");
    expect(parseMode("observe")).toBe("observe");
    expect(parseMode("enforce")).toBe("enforce");
    for (const value of ["enforced", "Enforce", "off"])
      expect(() => parseMode(value)).toThrow("HOSTED_CONTRACT_GATE_MODE");
  });

  it("observe reports what enforce would withhold, and passes", async () => {
    const r = repository();
    const { env, head } = pullRequest(r, changed);
    const result = await run(r.root, env);
    expect(result.code).toBe(0);
    expect(out(result)).toContain("::notice::");
    expect(out(result)).toContain("would withhold (unconfigured)");
    expect(out(result)).toContain(head);
    expect(out(result)).toContain(blob(r));
  });

  it("observe survives an internal error; enforce does not", async () => {
    const r = repository();
    const env = { GITHUB_EVENT_NAME: "merge_group" };
    const observed = await run(r.root, env);
    expect(observed.code).toBe(0);
    expect(out(observed)).toContain("::warning::");
    expect((await run(r.root, { ...env, ...enforce })).code).toBe(1);
  });

  it("fails on an unknown mode", async () => {
    const r = repository();
    const result = await run(r.root, {
      HOSTED_CONTRACT_GATE_MODE: "enforced",
    });
    expect(result.code).toBe(1);
  });
});

describe("command line", () => {
  // CI runs the base commit's copy from outside the checkout, without an
  // install, so it must work alone and must never exit 0 by doing nothing.
  it("runs as a lone copy against the current directory", () => {
    const r = repository();
    const { env } = pullRequest(r, changed);
    const dir = temp();
    copyFileSync(script, join(dir, "gate.ts"));
    symlinkSync(dir, join(dir, "linked"));
    const cli = (extra: Record<string, string>) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          join(dir, "linked/gate.ts"),
        ],
        {
          cwd: r.root,
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...env, ...extra },
        },
      );
    const observed = cli({});
    expect(observed.stdout).toContain("would withhold");
    expect(observed.status).toBe(0);
    const enforced = cli(enforce);
    expect(enforced.stdout).toContain("withheld");
    expect(enforced.status).toBe(1);
  });
});
