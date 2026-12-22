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
const POLICY = `sha256:${"c".repeat(64)}`;
const PIN = "v0.614.2";
const PIN_SHA = "d".repeat(40);
const COMMIT = "1".repeat(40);
const BLOB = "2".repeat(40);
const trustedEnv = {
  HOSTED_CLOUD_POLICY_REVISION: POLICY,
  HOSTED_PINNED_VERSION: PIN,
  HOSTED_PINNED_SHA: PIN_SHA,
};
const trusted = {
  cloudPolicyRevision: POLICY,
  pinnedVersion: PIN,
  pinnedSha: PIN_SHA,
};
const proposal = {
  publicCommitSha: COMMIT,
  contractBlobSha: BLOB,
  changed: [contract],
};

/** Bytes the cloud's v1 `serializeVerdict` wrote, for COMMIT and BLOB. */
const cloud = (blobSha: string, rest: string) =>
  `{"schemaVersion":1,"publicCommitSha":"${COMMIT}","contractBlobSha":${blobSha},"cloudPolicyRevision":"${POLICY}","pinnedVersion":{"tag":"${PIN}","sha":"${PIN_SHA}"},${rest}}`;
const CLOUD = {
  pass: cloud(
    `"${BLOB}"`,
    `"verdict":"pass","needsFullPinEvidence":false,"changeCount":1,"reviewCount":0,"reasons":[],"omittedReasons":0`,
  ),
  evidence: cloud(
    `"${BLOB}"`,
    `"verdict":"pass","needsFullPinEvidence":true,"changeCount":0,"reviewCount":0,"reasons":[{"code":"sql_tree_changed"}],"omittedReasons":0`,
  ),
  review: cloud(
    `"${BLOB}"`,
    `"verdict":"review_required","needsFullPinEvidence":false,"changeCount":1,"reviewCount":1,"reasons":[{"code":"change_needs_review","table":"routes","kind":"remove","key":"ALL /.well-known/apple-app-site-association"}],"omittedReasons":0`,
  ),
  error: cloud(
    "null",
    `"verdict":"error","needsFullPinEvidence":true,"changeCount":0,"reviewCount":0,"reasons":[{"code":"contract_invalid"}],"omittedReasons":0`,
  ),
};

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

/** A cloud verdict rebound to a real repository's commit and blob. */
const rebound = (body: string, r: Repo, head: string) =>
  body.replace(COMMIT, head).replace(BLOB, blob(r));

/** A passing verdict in schema order, so it serializes canonically. */
function verdict(r: Repo, head: string, changes: Record<string, unknown> = {}) {
  return {
    ...JSON.parse(rebound(CLOUD.pass, r, head)),
    ...changes,
  };
}

/** Writes outside the checkout, where a trusted step would put it. */
function deliver(body: unknown) {
  const path = join(temp(), "verdict.json");
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return { HOSTED_VERDICT_FILE: path, ...trustedEnv };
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
    const without = await run(r.root, {
      ...queued.env,
      ...enforce,
      ...trustedEnv,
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

    const own = await run(r.root, {
      ...queued.env,
      ...enforce,
      ...deliver(rebound(CLOUD.pass, r, queued.head)),
    });
    expect(own.code).toBe(0);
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

const review = {
  code: "change_needs_review",
  table: "routes",
  kind: "remove",
  key: "GET /a",
};
const fullPin = { ...review, code: "change_needs_full_pin", table: "upgrade" };
const sql = { code: "sql_tree_changed" };
/** Counts and flags of a consistent review_required verdict. */
const reviewing = {
  verdict: "review_required",
  changeCount: 1,
  reviewCount: 1,
  reasons: [review],
};
/** And of a consistent error verdict. */
const errored = {
  verdict: "error",
  needsFullPinEvidence: true,
  changeCount: 0,
  reasons: [{ code: "contract_unreadable" }],
};
const longReasons = (reason: object) =>
  Array.from({ length: 20 }, (_, i) => ({
    ...reason,
    key: `GET /${i}/`.padEnd(128, "k"),
  }));

/** The whole gate on a changed contract, in enforce mode. */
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

/** The verdict rules alone, without a repository. */
const decide = (body: string | object) =>
  evaluate(
    proposal,
    trusted,
    async () =>
      new TextEncoder().encode(
        typeof body === "string" ? body : JSON.stringify(body),
      ),
    new AbortController().signal,
  );
const passing = (changes: Record<string, unknown>) => ({
  ...JSON.parse(CLOUD.pass),
  ...changes,
});

describe("cloud v1 verdicts", () => {
  it("verifies a pass that needs no full pin evidence", async () => {
    const result = await judge((r, head) => rebound(CLOUD.pass, r, head));
    expect(result.code).toBe(0);
    expect(out(result)).toContain("verified");
  });

  it("accepts the trailing newline a command line prints", async () => {
    expect(await decide(`${CLOUD.pass}\n`)).toEqual({ status: "verified" });
  });

  it.each([
    ["needs-full-pin-evidence", "sql_tree_changed", CLOUD.evidence],
    ["review-required", "1 of 1", CLOUD.review],
    ["verdict-error", "contract_invalid", CLOUD.error],
  ])("withholds %s, saying %s", async (reason, detail, body) => {
    const result = await judge((r, head) => rebound(body, r, head));
    expect(result.code).toBe(1);
    expect(out(result)).toContain(`(${reason})`);
    expect(out(result)).toContain(detail);
  });

  it.each([
    ["verdict-error", { ...errored, contractBlobSha: BLOB }],
    ["stale-blob", { ...errored, contractBlobSha: "a".repeat(40) }],
    ["stale-commit", { ...errored, publicCommitSha: "a".repeat(40) }],
    [
      "review-required",
      {
        ...reviewing,
        needsFullPinEvidence: true,
        reasons: [review, fullPin],
      },
    ],
    // Review reasons alone can push the evidence reasons past the limit.
    [
      "review-required",
      { ...reviewing, needsFullPinEvidence: true, omittedReasons: 1 },
    ],
    [
      "needs-full-pin-evidence",
      { needsFullPinEvidence: true, omittedReasons: 3 },
    ],
  ])("withholds %s for %o", async (reason, changes) => {
    expect(await decide(passing(changes))).toMatchObject({ reason });
  });

  it.each([
    ["review-required", { ...reviewing, reasons: longReasons(review) }],
    [
      "needs-full-pin-evidence",
      { needsFullPinEvidence: true, reasons: longReasons(fullPin) },
    ],
  ])("reads a valid verdict over 4 KiB: %s", async (reason, changes) => {
    const body = JSON.stringify(
      passing({ changeCount: 20, ...changes, omittedReasons: 9 }),
    );
    expect(body.length).toBeGreaterThan(4096);
    expect(body.length).toBeLessThanOrEqual(VERDICT_MAX_BYTES);
    expect(await decide(body)).toMatchObject({ reason });
  });

  it("reads up to 8 KiB and no more", async () => {
    expect(VERDICT_MAX_BYTES).toBe(8 * 1024);
    const at = await judge((r, head) =>
      rebound(CLOUD.pass, r, head).padEnd(VERDICT_MAX_BYTES),
    );
    expect(at.code).toBe(0);
    const over = await judge((r, head) =>
      rebound(CLOUD.pass, r, head).padEnd(VERDICT_MAX_BYTES + 1),
    );
    expect(over.code).toBe(1);
    expect(out(over)).toContain("oversized");
  });
});

describe("stale bindings", () => {
  const pin = { tag: PIN, sha: PIN_SHA };
  it.each([
    ["stale-commit", { publicCommitSha: "a".repeat(40) }],
    ["stale-blob", { contractBlobSha: "a".repeat(40) }],
    ["stale-policy", { cloudPolicyRevision: `sha256:${"a".repeat(64)}` }],
    ["stale-pin", { pinnedVersion: { ...pin, tag: "v0.574.0" } }],
    ["stale-pin", { pinnedVersion: { ...pin, sha: "a".repeat(40) } }],
  ])("withholds %s for %o", async (reason, changes) => {
    const result = await judge((r, head) => verdict(r, head, changes));
    expect(result.code).toBe(1);
    expect(out(result)).toContain(reason);
  });
});

describe("malformed verdicts", () => {
  const pin = { tag: PIN, sha: PIN_SHA };
  const evidence = { needsFullPinEvidence: true };
  const reviewOf = (reason: object) => ({ ...reviewing, reasons: [reason] });

  it.each([
    { schemaVersion: 2 },
    { publicCommitSha: "abc123" },
    { publicCommitSha: "A".repeat(40) },
    { contractBlobSha: null },
    { ...reviewing, contractBlobSha: null },
    { cloudPolicyRevision: "c".repeat(40) },
    { cloudPolicyRevision: `sha256:${"C".repeat(64)}` },
    { cloudPolicyRevision: undefined },
    { pinnedVersion: PIN },
    { pinnedVersion: null },
    { pinnedVersion: { tag: PIN } },
    { pinnedVersion: { ...pin, tag: "latest" } },
    { pinnedVersion: { ...pin, tag: "v1234567.0.0" } },
    { pinnedVersion: { ...pin, sha: "abc123" } },
    { pinnedVersion: { ...pin, extra: true } },
    { verdict: "compatible" },
    { needsFullPinEvidence: "false" },
    { changeCount: -1 },
    { changeCount: 1.5 },
    { changeCount: 2 ** 53 },
    { reviewCount: undefined },
    { omittedReasons: -1 },
    { reasons: {} },
    { extra: true },
    { ...evidence, reasons: Array(21).fill(sql) },
    { ...evidence, reasons: [{ code: "other" }] },
    { ...evidence, reasons: [null] },
    { ...evidence, reasons: [{ ...sql, key: "a" }] },
    reviewOf({ code: "change_needs_review" }),
    reviewOf({ ...review, table: "secrets" }),
    reviewOf({ ...review, kind: "rename" }),
    reviewOf({ ...review, key: "" }),
    reviewOf({ ...review, key: "k".repeat(129) }),
    reviewOf({ ...review, key: "::add-mask" }),
    reviewOf({ ...review, key: "a\nb" }),
    reviewOf({ ...review, key: "[a](b)" }),
    reviewOf({ ...review, extra: true }),
  ])("refuses the shape %o", async (changes) => {
    expect(await decide(passing(changes))).toMatchObject({
      reason: "malformed",
    });
  });

  it.each([
    { ...reviewing, reviewCount: 0 },
    { reviewCount: 1 },
    { ...reviewing, reasons: [] },
    { reasons: [review] },
    { ...reviewing, changeCount: 0 },
    { reasons: [sql] },
    { reasons: [fullPin] },
    evidence,
    { ...reviewing, ...evidence },
    { reasons: [{ code: "baseline_unreadable" }] },
    { ...errored, needsFullPinEvidence: false },
    { ...errored, changeCount: 1 },
    { ...errored, omittedReasons: 1 },
    { ...errored, reasons: [sql] },
    { ...errored, reasons: [] },
    {
      ...errored,
      reasons: [{ code: "contract_invalid" }, { code: "contract_invalid" }],
    },
  ])("refuses the inconsistent %o", async (changes) => {
    expect(await decide(passing(changes))).toMatchObject({
      reason: "malformed",
      detail: "inconsistent verdict",
    });
  });

  // Only the bytes the cloud's serializer can write.
  it.each([
    ["reordered", JSON.stringify({ omittedReasons: 0, ...passing({}) })],
    ["indented", JSON.stringify(passing({}), null, 2)],
    ["duplicated", CLOUD.pass.replace("{", '{"verdict":"error",')],
  ])("refuses %s fields", async (_, body) => {
    expect(await decide(body)).toMatchObject({ reason: "malformed" });
  });

  it.each(["not json", "null", "[]", '"pass"'])(
    "withholds a malformed payload %j",
    async (body) => {
      const result = await judge(() => body);
      expect(result.code).toBe(1);
      expect(out(result)).toContain("malformed");
    },
  );

  it("withholds invalid UTF-8", async () => {
    expect(
      await evaluate(
        proposal,
        trusted,
        async () => new Uint8Array([0xff, 0xfe]),
        new AbortController().signal,
      ),
    ).toMatchObject({ reason: "malformed" });
  });
});

describe("unavailable verdicts", () => {
  it.each(Object.keys(trustedEnv))(
    "withholds when the trusted %s is unset",
    async (name) => {
      const result = await judge((r, head) => verdict(r, head), { [name]: "" });
      expect(result.code).toBe(1);
      expect(out(result)).toContain("unconfigured");
    },
  );

  it.each([
    ["HOSTED_CLOUD_POLICY_REVISION", "c".repeat(40)],
    ["HOSTED_PINNED_VERSION", "latest"],
    ["HOSTED_PINNED_SHA", "abc123"],
  ])("withholds when the trusted %s is %s", async (name, value) => {
    const result = await judge((r, head) => verdict(r, head), {
      [name]: value,
    });
    expect(result.code).toBe(1);
    expect(out(result)).toContain("unconfigured");
  });

  it.each([{}, { HOSTED_VERDICT_FILE: "/nonexistent/verdict.json" }])(
    "withholds a missing verdict %o",
    async (where) => {
      const r = repository();
      const { env } = pullRequest(r, changed);
      const result = await run(r.root, {
        ...env,
        ...enforce,
        ...trustedEnv,
        ...where,
      });
      expect(result.code).toBe(1);
      expect(out(result)).toContain("missing-verdict");
    },
  );

  it.each(["", " \n"])("treats the empty file %j as missing", async (body) => {
    const result = await judge(() => body);
    expect(result.code).toBe(1);
    expect(out(result)).toContain("missing-verdict");
  });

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
  const good = new TextEncoder().encode(CLOUD.pass);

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

  // A pipe with no writer would block a plain open past any deadline.
  it.each([
    ["a directory", () => temp()],
    [
      "a pipe",
      () => {
        const path = join(temp(), "pipe");
        execFileSync("mkfifo", [path]);
        return path;
      },
    ],
  ])("reads only a regular file, not %s", async (_, make) => {
    const r = repository();
    await expect(
      fileSource(make(), r.root)(new AbortController().signal),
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
