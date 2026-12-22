// Public contract gate for pull requests and the merge queue: a tree that
// changes the hosted contract or its sources needs a trusted cloud verdict
// about exactly that commit, contract blob, cloud policy and pin, and passes
// only a `pass` that needs no full pin evidence.
//
// CI runs the BASE commit's copy, from outside the checkout and before any
// install, so keep this one file with Node built-ins only. It needs no secret
// or token, and never executes anything from the proposed tree.
//
// HOSTED_CONTRACT_GATE_MODE: `observe` (default) reports and passes,
// `enforce` fails without a verdict. The trusted side supplies
// HOSTED_VERDICT_FILE (outside the checkout), HOSTED_CLOUD_POLICY_REVISION,
// HOSTED_PINNED_VERSION and HOSTED_PINNED_SHA. Nothing supplies them yet.
import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const CONTRACT = "contracts/hosted.v1.json";
export const VERDICT_MAX_BYTES = 8 * 1024;
const MAX_REASONS = 20;
const DEADLINE_MS = 20_000;
const SHA = /^[a-f0-9]{40}$/;
const POLICY = /^sha256:[a-f0-9]{64}$/;
const TAG = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;
// An identifier with no workflow commands or Markdown.
const KEY = /^(?!.*::)[A-Za-z0-9._:/ -]{1,128}$/;

// The contract, its dispositions and what `hosted-contract.ts` reads to
// generate it. A test checks that every generator import is listed.
const INPUT_DIRS = ["contracts/changes/", "apps/server/migrations/"];
const INPUT_FILES = new Set([
  CONTRACT,
  "apps/server/src/auth/route-policy-table.ts",
  "apps/server/wrangler.template.jsonc",
  "packages/bundle/src/template.ts",
  "packages/shared/src/flags.ts",
  "packages/shared/src/hosted-contract.ts",
  "packages/shared/src/hosted/test-hooks.ts",
  "packages/shared/src/rate-keys.ts",
  "scripts/ci/additive-sql.ts",
  "scripts/ci/hosted-contract.ts",
  "scripts/ci/hosted-invariants.ts",
  "scripts/ci/hosted-rate-keys.ts",
  "scripts/ci/hosted-template.ts",
  "scripts/setup/src/version-guard.ts",
]);

export const isContractInput = (path: string) =>
  INPUT_FILES.has(path) || INPUT_DIRS.some((dir) => path.startsWith(dir));

export type Mode = "observe" | "enforce";
type Env = Record<string, string | undefined>;

export type Proposal = {
  publicCommitSha: string;
  /** null when the tree has no regular contract file. */
  contractBlobSha: string | null;
  changed: string[];
};
export type Trusted = {
  cloudPolicyRevision?: string;
  /** The pin's release tag. */
  pinnedVersion?: string;
  pinnedSha?: string;
};
/** null means there is no verdict. */
export type VerdictSource = (signal: AbortSignal) => Promise<Uint8Array | null>;
export type Reason =
  | "contract-missing"
  | "unconfigured"
  | "timeout"
  | "unreadable"
  | "missing-verdict"
  | "oversized"
  | "malformed"
  | "stale-commit"
  | "stale-blob"
  | "stale-policy"
  | "stale-pin"
  | "verdict-error"
  | "review-required"
  | "needs-full-pin-evidence";
export type Result =
  | { status: "unchanged" | "verified" }
  | { status: "withheld"; reason: Reason; detail: string };

export function parseMode(value: string | undefined): Mode {
  if (!value || value === "observe") return "observe";
  if (value === "enforce") return "enforce";
  throw new Error(
    `HOSTED_CONTRACT_GATE_MODE must be observe or enforce, not ${JSON.stringify(value)}`,
  );
}

/** What the checked-out tree proposes, compared with its base. */
export function propose(root: string, env: Env): Proposal {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    }).trimEnd();
  const event = env.GITHUB_EVENT_NAME;
  const tree = git("rev-parse", "HEAD");
  let base = env.BASE_SHA;
  let commit = tree;
  if (event === "pull_request" || event === "merge_group") {
    const head = env.HEAD_SHA ?? "";
    if (!SHA.test(base ?? "") || !SHA.test(head))
      throw new Error(`${event} needs a 40-character BASE_SHA and HEAD_SHA`);
    commit = head;
    const [, ...parents] = git(
      "rev-list",
      "--parents",
      "-n",
      "1",
      "HEAD",
    ).split(" ");
    // A pull_request checkout merges the head into the current base, which
    // can be ahead of the event's base. Only the head's changes count.
    if (event === "pull_request" && parents.length === 2 && parents[1] === head)
      base = parents[0];
    else if (tree !== head)
      throw new Error(`checkout ${tree} is not the proposed tree of ${head}`);
  } else base ||= git("merge-base", "origin/main", "HEAD");
  if (!SHA.test(base ?? "")) throw new Error("missing or invalid BASE_SHA");

  const changed = git(
    "diff-tree",
    "-r",
    "-z",
    "--name-only",
    "--no-renames",
    base as string,
    tree,
  )
    .split("\0")
    .filter(isContractInput);
  const entry = /^100644 blob ([a-f0-9]{40})\t/.exec(
    git("ls-tree", tree, "--", CONTRACT),
  );
  return {
    publicCommitSha: commit,
    contractBlobSha: entry?.[1] ?? null,
    changed,
  };
}

const withheld = (reason: Reason, detail: string): Result => ({
  status: "withheld",
  reason,
  detail,
});

// The cloud's ContractVerdict v1, mirrored by hand: fields in the order its
// serializer writes them, the same bounds and the same cross-field rules.
type Verdict = {
  schemaVersion: 1;
  publicCommitSha: string;
  /** null only on an error that left no verified blob to name. */
  contractBlobSha: string | null;
  cloudPolicyRevision: string;
  pinnedVersion: { tag: string; sha: string };
  verdict: "pass" | "review_required" | "error";
  needsFullPinEvidence: boolean;
  changeCount: number;
  reviewCount: number;
  reasons: { code: string }[];
  omittedReasons: number;
};

const TABLES = [
  "rateLimits",
  "routes",
  "contentRoutes",
  "tools",
  "hookRefusals",
  "bindings",
  "durableObjects",
  "upgrade",
  "migrations",
  "runtimeFlags",
  "provenInvariants",
];
const CHANGES = ["change_needs_review", "change_needs_full_pin"];
const FAILURES = [
  "baseline_unreadable",
  "contract_unreadable",
  "contract_invalid",
];

/** Returns the value it accepts, and throws otherwise. */
type Check = (value: unknown, name: string) => unknown;
const must =
  (valid: (value: unknown) => boolean): Check =>
  (value, name) => {
    if (!valid(value)) throw new Error(`invalid ${name}`);
    return value;
  };
const oneOf = (...allowed: unknown[]) => must((v) => allowed.includes(v));
const matches = (pattern: RegExp) => (v: unknown) =>
  typeof v === "string" && pattern.test(v);
const count = must((v) => Number.isSafeInteger(v) && (v as number) >= 0);

/** An object with these fields and no others, rebuilt in this order. */
const strict =
  (shape: Record<string, Check>): Check =>
  (value, name) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(`invalid ${name}: expected an object`);
    for (const key of Object.keys(value))
      if (!Object.hasOwn(shape, key))
        throw new Error(`unknown field ${JSON.stringify(key)} in ${name}`);
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(shape).map(([key, check]) => [
        key,
        check(fields[key], key),
      ]),
    );
  };

const changeReason = strict({
  code: oneOf(...CHANGES),
  table: oneOf(...TABLES),
  kind: oneOf("add", "remove", "change"),
  key: must(matches(KEY)),
});
const codeReason = strict({ code: oneOf("sql_tree_changed", ...FAILURES) });
const reason: Check = (value, name) =>
  (CHANGES.includes((value as { code?: string } | null)?.code ?? "")
    ? changeReason
    : codeReason)(value, name);

const schema = strict({
  schemaVersion: oneOf(1),
  publicCommitSha: must(matches(SHA)),
  contractBlobSha: must((v) => v === null || matches(SHA)(v)),
  cloudPolicyRevision: must(matches(POLICY)),
  pinnedVersion: strict({ tag: must(matches(TAG)), sha: must(matches(SHA)) }),
  verdict: oneOf("pass", "review_required", "error"),
  needsFullPinEvidence: must((v) => typeof v === "boolean"),
  changeCount: count,
  reviewCount: count,
  reasons: (value, name) => {
    if (!Array.isArray(value) || value.length > MAX_REASONS)
      throw new Error(`invalid ${name}`);
    return value.map((item) => reason(item, "reason"));
  },
  omittedReasons: count,
});

function consistent(v: Verdict) {
  const has = (...codes: string[]) =>
    v.reasons.some((r) => codes.includes(r.code));
  const failed = has(...FAILURES);
  if (v.verdict === "error")
    return (
      failed &&
      v.reasons.length === 1 &&
      v.needsFullPinEvidence &&
      v.changeCount + v.reviewCount + v.omittedReasons === 0
    );
  const evidence = has("sql_tree_changed", "change_needs_full_pin");
  return (
    !failed &&
    v.contractBlobSha !== null &&
    v.reviewCount <= v.changeCount &&
    (v.verdict === "review_required") === v.reviewCount > 0 &&
    has("change_needs_review") === v.reviewCount > 0 &&
    (!evidence || v.needsFullPinEvidence) &&
    // Only review reasons can push the evidence reasons past the limit.
    (evidence || !v.needsFullPinEvidence || v.omittedReasons > 0)
  );
}

function parseVerdict(text: string): Verdict {
  const verdict = schema(JSON.parse(text), "verdict") as Verdict;
  if (!consistent(verdict)) throw new Error("inconsistent verdict");
  // Rejects duplicate keys and anything else the serializer cannot write.
  if (JSON.stringify(verdict) !== text.trim())
    throw new Error("expected a canonical verdict");
  return verdict;
}

/** Rejects at the deadline even if the work ignores the signal. */
function beforeDeadline<T>(signal: AbortSignal, work: Promise<T>) {
  return new Promise<T>((done, fail) => {
    const abort = () => fail(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(done, fail)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function evaluate(
  proposal: Proposal,
  trusted: Trusted,
  source: VerdictSource,
  signal: AbortSignal,
): Promise<Result> {
  if (!proposal.changed.length) return { status: "unchanged" };
  if (!proposal.contractBlobSha)
    return withheld("contract-missing", `no regular file at ${CONTRACT}`);
  const {
    cloudPolicyRevision = "",
    pinnedVersion = "",
    pinnedSha = "",
  } = trusted;
  if (
    !POLICY.test(cloudPolicyRevision) ||
    !TAG.test(pinnedVersion) ||
    !SHA.test(pinnedSha)
  )
    return withheld(
      "unconfigured",
      "no trusted cloud policy revision, pin tag and pin SHA to compare with",
    );
  const late = () => withheld("timeout", "no verdict before the deadline");
  if (signal.aborted) return late();
  let bytes: Uint8Array | null;
  try {
    bytes = await beforeDeadline(signal, source(signal));
  } catch (e) {
    if (signal.aborted) return late();
    return withheld("unreadable", e instanceof Error ? e.message : String(e));
  }
  if (signal.aborted) return late();
  const missing = () =>
    withheld("missing-verdict", "no trusted verdict for this tree");
  if (bytes === null) return missing();
  if (bytes.length > VERDICT_MAX_BYTES)
    return withheld("oversized", `over ${VERDICT_MAX_BYTES} bytes`);
  let verdict: Verdict;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    if (!text.trim()) return missing();
    verdict = parseVerdict(text);
  } catch (e) {
    return withheld("malformed", e instanceof Error ? e.message : String(e));
  }
  const { tag, sha } = verdict.pinnedVersion;
  for (const [field, found, expected, stale] of [
    [
      "publicCommitSha",
      verdict.publicCommitSha,
      proposal.publicCommitSha,
      "stale-commit",
    ],
    [
      "contractBlobSha",
      // An error may name no blob. It never verifies.
      verdict.contractBlobSha ?? proposal.contractBlobSha,
      proposal.contractBlobSha,
      "stale-blob",
    ],
    [
      "cloudPolicyRevision",
      verdict.cloudPolicyRevision,
      cloudPolicyRevision,
      "stale-policy",
    ],
    ["pinnedVersion.tag", tag, pinnedVersion, "stale-pin"],
    ["pinnedVersion.sha", sha, pinnedSha, "stale-pin"],
  ] as const)
    if (found !== expected)
      return withheld(stale, `${field} is ${found}, not ${expected}`);
  const codes = [...new Set(verdict.reasons.map((r) => r.code))].join(", ");
  if (verdict.verdict === "error")
    return withheld(
      "verdict-error",
      `the cloud could not evaluate this commit: ${codes}`,
    );
  if (verdict.verdict === "review_required")
    return withheld(
      "review-required",
      `${verdict.reviewCount} of ${verdict.changeCount} changes need cloud review`,
    );
  if (verdict.needsFullPinEvidence)
    return withheld(
      "needs-full-pin-evidence",
      `the contract alone does not settle this change: ${codes || "reasons omitted"}`,
    );
  return { status: "verified" };
}

/** A pull request controls the checkout, so a verdict inside it is not one. */
export function fileSource(path: string, root: string): VerdictSource {
  return async () => {
    let real: string;
    try {
      real = realpathSync(resolve(root, path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    const from = relative(realpathSync(root), real);
    if (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from))
      throw new Error("the verdict file must be outside the checkout");
    // Inspect the open descriptor, so the file cannot be swapped after the
    // check. Non-blocking, so a pipe cannot hang past the deadline.
    const fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile())
        throw new Error("the verdict must be a regular file");
      // One byte past the limit is enough to know it is too large.
      const bytes = Buffer.alloc(VERDICT_MAX_BYTES + 1);
      let length = 0;
      let read = 1;
      while (read && length < bytes.length) {
        read = readSync(fd, bytes, length, bytes.length - length, null);
        length += read;
      }
      return bytes.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  };
}

const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ");

export async function run(
  root: string,
  env: Env,
  options: { source?: VerdictSource } = {},
): Promise<{ code: 0 | 1; lines: string[] }> {
  let mode: Mode;
  try {
    mode = parseMode(env.HOSTED_CONTRACT_GATE_MODE);
  } catch (e) {
    return { code: 1, lines: [`::error::${(e as Error).message}`] };
  }
  const lines: string[] = [];
  // A ref'd timer: a silent source must end in a timeout, not a quiet exit.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), DEADLINE_MS);
  try {
    const proposal = propose(root, env);
    lines.push(
      `Contract gate (${mode}): commit ${proposal.publicCommitSha}, contract blob ${proposal.contractBlobSha}`,
      // Quoted: a file name must not be able to issue a workflow command.
      ...proposal.changed.map((path) => `  changed ${JSON.stringify(path)}`),
    );
    const file = env.HOSTED_VERDICT_FILE;
    const result = await evaluate(
      proposal,
      {
        cloudPolicyRevision: env.HOSTED_CLOUD_POLICY_REVISION,
        pinnedVersion: env.HOSTED_PINNED_VERSION,
        pinnedSha: env.HOSTED_PINNED_SHA,
      },
      options.source ??
        (file ? fileSource(file, root) : () => Promise.resolve(null)),
      deadline.signal,
    );
    if (result.status !== "withheld") {
      lines.push(
        result.status === "unchanged"
          ? "Contract inputs unchanged: no verdict needed."
          : "Trusted verdict verified.",
      );
      return { code: 0, lines };
    }
    const detail = oneLine(result.detail);
    lines.push(
      mode === "enforce"
        ? `::error::Contract gate withheld (${result.reason}): ${detail}`
        : `::notice::Contract gate would withhold (${result.reason}): ${detail}. Observing only.`,
    );
    return { code: mode === "enforce" ? 1 : 0, lines };
  } catch (e) {
    const message = oneLine(e instanceof Error ? e.message : String(e));
    lines.push(
      `::${mode === "enforce" ? "error" : "warning"}::Contract gate could not run: ${message}`,
    );
    return { code: mode === "enforce" ? 1 : 0, lines };
  } finally {
    clearTimeout(timer);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  // Failure unless a result says otherwise.
  process.exitCode = 1;
  run(process.cwd(), process.env).then(({ code, lines }) => {
    for (const line of lines) console.log(line);
    process.exitCode = code;
  });
}
