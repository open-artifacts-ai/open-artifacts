// Exit 0 and print `docs-only` when every file changed between BASE and HEAD
// (merge-base diff, so a branch behind its base is judged by its own changes)
// is a non-runtime Markdown doc; otherwise exit 1 naming the first offender.
// Usage: node --experimental-strip-types scripts/ci/docs-only.ts BASE HEAD
import { execFileSync } from "node:child_process";

const [base, head] = process.argv.slice(2);

const git = (args: string[]): Buffer =>
  execFileSync("git", args, { maxBuffer: 256 * 1024 * 1024 });

const fail = (path: string, reason: string): never => {
  console.log(`${path}: ${reason}`);
  process.exit(1);
};

if (!base || !head) {
  console.log("usage: docs-only.ts BASE HEAD");
  process.exit(1);
}

let mergeBase: string;
let raw: string[];
try {
  mergeBase = git(["merge-base", base, head]).toString().trim();
  raw = git([
    "diff",
    "--name-status",
    "-z",
    "-M",
    "--no-ext-diff",
    `${mergeBase}`,
    head,
  ])
    .toString()
    .split("\0");
} catch {
  console.log(
    `cannot diff ${base}...${head} (unknown commit or no merge base)`,
  );
  process.exit(1);
}

// AGENTS.md is intentionally excluded: apps/server/test/node/agents.doc.test.ts
// checks its contents, so edits to it must run the test suite.
const ROOT_DOCS = new Set([
  "CLAUDE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "README.md",
  "SECURITY.md",
]);

const isDocPath = (p: string): boolean => {
  if (p.includes("..")) return false;
  if (ROOT_DOCS.has(p)) return true;
  // Top-level docs/ markdown only (never apps/landing/src/content/docs/ or packages/).
  return /^docs\/.+\.md$/.test(p);
};

let count = 0;

// -z name-status: STATUS NUL PATH NUL, and for R/C: STATUS NUL OLD NUL NEW NUL.
for (let i = 0; i < raw.length && raw[i] !== ""; ) {
  const status = raw[i++] as string;
  const first = raw[i++] as string;
  count++;
  if (status.startsWith("R") || status.startsWith("C")) {
    const second = raw[i++] as string;
    if (status.startsWith("R") && ROOT_DOCS.has(first))
      fail(first, "root doc renamed");
    if (!isDocPath(first) || !isDocPath(second))
      fail(second, `renamed or copied from ${first}`);
    continue;
  }
  if (status !== "M" && status !== "A" && status !== "D")
    fail(first, `unsupported change (${status})`);
  if (!isDocPath(first)) fail(first, "is not a docs-only file");
  if (status === "D" && ROOT_DOCS.has(first)) fail(first, "root doc deleted");
}

if (count === 0) {
  console.log("empty diff");
  process.exit(1);
}

console.log("docs-only");
