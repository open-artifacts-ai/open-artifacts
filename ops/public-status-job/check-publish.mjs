#!/usr/bin/env node
// Pre-publish privacy/leak scanner, UTC timestamp validator, and normalized
// change detector for the daily public Status & Shipped job (#3975).
//
// Exit codes (CLI):
//   0  Clean and content changed (safe to publish).
//   2  Clean and content unchanged (skip publishing).
//   1  Leak detected, invalid/missing UTC timestamp, or CLI/IO error (ABORT).

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{
 *   rule: string;
 *   category: "private-repo" | "install-host" | "secret";
 *   sample: string;
 *   index: number;
 * }} LeakFinding
 *
 * @typedef {{
 *   ok: boolean;
 *   timestamps: string[];
 *   invalid: string[];
 *   reason?: string;
 * }} TimestampCheck
 *
 * @typedef {{
 *   ok: boolean;
 *   shouldPublish: boolean;
 *   reason: "changed" | "unchanged" | "leak_detected" | "invalid_timestamp";
 *   findings: LeakFinding[];
 *   timestamps: string[];
 *   hash: string;
 *   previousHash?: string;
 * }} CheckPublishResult
 */

/** @type {ReadonlyArray<{ rule: string; category: LeakFinding["category"]; pattern: RegExp; redactPrefix?: string }>} */
const LEAK_RULES = [
  {
    rule: "private-repo",
    category: "private-repo",
    pattern: /\bopen-artifacts-cloud\b/gi,
  },
  {
    rule: "staging-host",
    category: "install-host",
    pattern: /(?:[a-z0-9-]+\.)?open-artifacts-staging\.app\b/gi,
  },
  {
    rule: "customer-mit-ai",
    category: "install-host",
    pattern: /\bmit-ai\b/gi,
  },
  {
    rule: "install-rl-prefix",
    category: "install-host",
    pattern: /(?<![a-z0-9-])rl-[a-z0-9][a-z0-9-]*\b/gi,
  },
  {
    rule: "install-oa-s-prefix",
    category: "install-host",
    pattern: /(?<![a-z0-9-])oa-s-[a-z0-9][a-z0-9-]*\b/gi,
  },
  {
    rule: "install-oa-p-prefix",
    category: "install-host",
    pattern: /(?<![a-z0-9-])oa-p-[a-z0-9][a-z0-9-]*\b/gi,
  },
  {
    rule: "secret-oa-pat",
    category: "secret",
    pattern: /\boa_pat_[A-Za-z0-9_-]*/g,
    redactPrefix: "oa_pat_",
  },
  {
    rule: "secret-oa-machine",
    category: "secret",
    pattern: /\boa_machine_[A-Za-z0-9_-]*/g,
    redactPrefix: "oa_machine_",
  },
  {
    rule: "secret-ghp",
    category: "secret",
    pattern: /\bghp_[A-Za-z0-9_]*/g,
    redactPrefix: "ghp_",
  },
  {
    rule: "secret-gho",
    category: "secret",
    pattern: /\bgho_[A-Za-z0-9_]*/g,
    redactPrefix: "gho_",
  },
  {
    rule: "secret-github-pat",
    category: "secret",
    pattern: /\bgithub_pat_[A-Za-z0-9_]*/g,
    redactPrefix: "github_pat_",
  },
  {
    rule: "secret-sk-live",
    category: "secret",
    pattern: /\bsk_live_[A-Za-z0-9_]*/g,
    redactPrefix: "sk_live_",
  },
  {
    rule: "secret-qf",
    category: "secret",
    pattern: /\bqf_[A-Za-z0-9_-]*/g,
    redactPrefix: "qf_",
  },
];

const UTC_TIMESTAMP_RE = /\b(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) UTC\b/g;

/**
 * Scan generated HTML for private repo references, customer/staging install
 * names, and secret/token patterns.
 *
 * @param {string} html
 * @returns {LeakFinding[]}
 */
export function scanForLeaks(html) {
  /** @type {LeakFinding[]} */
  const findings = [];
  for (const rule of LEAK_RULES) {
    rule.pattern.lastIndex = 0;
    for (const match of html.matchAll(rule.pattern)) {
      const raw = match[0];
      const sample = rule.redactPrefix ? `${rule.redactPrefix}[REDACTED]` : raw;
      findings.push({
        rule: rule.rule,
        category: rule.category,
        sample,
        index: match.index ?? 0,
      });
    }
  }
  findings.sort((a, b) => a.index - b.index);
  return findings;
}

/**
 * Validate that HTML contains at least one real `YYYY-MM-DD HH:MM UTC`
 * timestamp and that no matched timestamp has an out-of-range calendar date
 * or clock time.
 *
 * @param {string} html
 * @returns {TimestampCheck}
 */
export function validateUtcTimestamp(html) {
  /** @type {string[]} */
  const timestamps = [];
  /** @type {string[]} */
  const invalid = [];

  for (const match of html.matchAll(UTC_TIMESTAMP_RE)) {
    const full = match[0];
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);

    const dt = new Date(Date.UTC(year, month - 1, day, hour, minute));
    const valid =
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59 &&
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day &&
      dt.getUTCHours() === hour &&
      dt.getUTCMinutes() === minute;

    if (valid) {
      timestamps.push(full);
    } else {
      invalid.push(full);
    }
  }

  if (invalid.length > 0) {
    return {
      ok: false,
      timestamps,
      invalid,
      reason: `Invalid UTC timestamp(s): ${invalid.join(", ")}`,
    };
  }
  if (timestamps.length === 0) {
    return {
      ok: false,
      timestamps,
      invalid,
      reason: "Missing required UTC timestamp (YYYY-MM-DD HH:MM UTC)",
    };
  }
  return { ok: true, timestamps, invalid };
}

/**
 * Normalize HTML for content-change detection by stripping UTC timestamps and
 * collapsing whitespace.
 *
 * @param {string} html
 * @returns {string}
 */
export function normalizeForHash(html) {
  return html
    .replaceAll(UTC_TIMESTAMP_RE, "<UTC_TIMESTAMP>")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Compute SHA-256 hex digest of normalized HTML.
 *
 * @param {string} html
 * @returns {string}
 */
export function contentHash(html) {
  return createHash("sha256").update(normalizeForHash(html)).digest("hex");
}

/**
 * Run leak detection, UTC timestamp validation, and normalized change
 * detection on candidate HTML.
 *
 * @param {{ html: string; previousHtml?: string; previousHash?: string }} input
 * @returns {CheckPublishResult}
 */
export function checkPublish({ html, previousHtml, previousHash }) {
  const hash = contentHash(html);
  const resolvedPrevHash =
    previousHash?.trim() ||
    (previousHtml !== undefined ? contentHash(previousHtml) : undefined);

  const findings = scanForLeaks(html);
  if (findings.length > 0) {
    return {
      ok: false,
      shouldPublish: false,
      reason: "leak_detected",
      findings,
      timestamps: [],
      hash,
      previousHash: resolvedPrevHash,
    };
  }

  const ts = validateUtcTimestamp(html);
  if (!ts.ok) {
    return {
      ok: false,
      shouldPublish: false,
      reason: "invalid_timestamp",
      findings: [],
      timestamps: ts.timestamps,
      hash,
      previousHash: resolvedPrevHash,
    };
  }

  if (resolvedPrevHash && resolvedPrevHash === hash) {
    return {
      ok: true,
      shouldPublish: false,
      reason: "unchanged",
      findings: [],
      timestamps: ts.timestamps,
      hash,
      previousHash: resolvedPrevHash,
    };
  }

  return {
    ok: true,
    shouldPublish: true,
    reason: "changed",
    findings: [],
    timestamps: ts.timestamps,
    hash,
    previousHash: resolvedPrevHash,
  };
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ file?: string; prevFile?: string; prevHash?: string; writeHash?: string; json: boolean }} */
  const opts = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--file" && argv[i + 1]) {
      opts.file = argv[++i];
    } else if (arg === "--prev-file" && argv[i + 1]) {
      opts.prevFile = argv[++i];
    } else if (arg === "--prev-hash" && argv[i + 1]) {
      opts.prevHash = argv[++i];
    } else if (arg === "--write-hash" && argv[i + 1]) {
      opts.writeHash = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.file) {
    throw new Error(
      "Usage: check-publish.mjs --file <candidate.html> [--prev-file <previous.html>] [--prev-hash <sha256>] [--write-hash <path>] [--json]",
    );
  }
  return {
    file: opts.file,
    prevFile: opts.prevFile,
    prevHash: opts.prevHash,
    writeHash: opts.writeHash,
    json: opts.json,
  };
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const html = readFileSync(opts.file, "utf8");
    const previousHtml = opts.prevFile
      ? readFileSync(opts.prevFile, "utf8")
      : undefined;

    const result = checkPublish({
      html,
      previousHtml,
      previousHash: opts.prevHash,
    });

    if (opts.writeHash && result.ok) {
      writeFileSync(opts.writeHash, `${result.hash}\n`, "utf8");
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (!result.ok) {
      if (result.reason === "leak_detected") {
        process.stderr.write(
          `ABORT: ${result.findings.length} leak finding(s) detected:\n`,
        );
        for (const f of result.findings) {
          process.stderr.write(`  - [${f.rule}] ${f.sample}\n`);
        }
      } else {
        process.stderr.write(
          `ABORT: UTC timestamp check failed (${result.reason}).\n`,
        );
      }
    } else if (!result.shouldPublish) {
      process.stdout.write(`SKIP: content unchanged (hash ${result.hash})\n`);
    } else {
      process.stdout.write(
        `OK: clean and changed (hash ${result.hash}, timestamps: ${result.timestamps.join(", ")})\n`,
      );
    }

    if (!result.ok) {
      process.exitCode = 1;
    } else if (!result.shouldPublish) {
      process.exitCode = 2;
    } else {
      process.exitCode = 0;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`ERROR: ${message}\n`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  main();
}
