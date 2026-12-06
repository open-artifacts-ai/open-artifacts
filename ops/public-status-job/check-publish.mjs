#!/usr/bin/env node
// Pre-publish privacy/leak scanner, UTC timestamp validator, and normalized
// change detector for the daily public Status & Shipped job (#3975).
//
// Exit codes (CLI):
//   0  Clean and content changed (safe to publish).
//   2  Clean and content unchanged (skip publishing).
//   1  Leak detected, invalid/missing UTC timestamp, or CLI/IO error (ABORT).

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * @typedef {{
 *   rule: string;
 *   category: "private-repo" | "install-host" | "secret" | "blocklist";
 *   sample: string;
 *   index: number;
 * }} LeakFinding
 *
 * @typedef {{
 *   rule: string;
 *   category: LeakFinding["category"];
 *   pattern: RegExp;
 *   redactPrefix?: string;
 * }} LeakRule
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

/** @type {ReadonlyArray<LeakRule>} */
const LEAK_RULES = [
  {
    rule: "private-repo",
    category: "private-repo",
    pattern: /\bopen-artifacts-cloud\b/gi,
  },
  {
    rule: "staging-host",
    category: "install-host",
    pattern: /\bopen-artifacts-staging\.app\b/gi,
  },
  {
    rule: "hosted-subdomain",
    category: "install-host",
    pattern: /(?<![a-z0-9-])[a-z0-9-]{1,63}\.open-artifacts\.app\b/gi,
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
    pattern: /\boa_pat_[A-Za-z0-9_-]*/gi,
    redactPrefix: "oa_pat_",
  },
  {
    rule: "secret-oa-machine",
    category: "secret",
    pattern: /\boa_machine_[A-Za-z0-9_-]*/gi,
    redactPrefix: "oa_machine_",
  },
  {
    rule: "secret-ghp",
    category: "secret",
    pattern: /\bghp_[A-Za-z0-9_]*/gi,
    redactPrefix: "ghp_",
  },
  {
    rule: "secret-gho",
    category: "secret",
    pattern: /\bgho_[A-Za-z0-9_]*/gi,
    redactPrefix: "gho_",
  },
  {
    rule: "secret-ghs",
    category: "secret",
    pattern: /\bghs_[A-Za-z0-9_]*/gi,
    redactPrefix: "ghs_",
  },
  {
    rule: "secret-ghu",
    category: "secret",
    pattern: /\bghu_[A-Za-z0-9_]*/gi,
    redactPrefix: "ghu_",
  },
  {
    rule: "secret-github-pat",
    category: "secret",
    pattern: /\bgithub_pat_[A-Za-z0-9_]*/gi,
    redactPrefix: "github_pat_",
  },
  {
    rule: "secret-sk-live",
    category: "secret",
    pattern: /\bsk_live_[A-Za-z0-9_]*/gi,
    redactPrefix: "sk_live_",
  },
  {
    rule: "secret-sk-ant",
    category: "secret",
    pattern: /\bsk-ant-[A-Za-z0-9_-]*/gi,
    redactPrefix: "sk-ant-",
  },
  {
    rule: "secret-sk-proj",
    category: "secret",
    pattern: /\bsk-proj-[A-Za-z0-9_-]*/gi,
    redactPrefix: "sk-proj-",
  },
  {
    rule: "secret-qf",
    category: "secret",
    pattern: /\bqf_[A-Za-z0-9_-]*/gi,
    redactPrefix: "qf_",
  },
];

const UTC_TIMESTAMP_RE = /\b(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) UTC\b/g;
const UTC_TIMESTAMP_CANDIDATE_RE =
  /\b(\d{4})-(\d{2})-(\d{2})([T ])(\d{1,2}):(\d{2})(?::(\d{2}))?(\s*UTC)\b/gi;

const MIN_VALID_YEAR = 2024;
const MAX_VALID_YEAR = 2099;

/** @type {Record<string, string>} */
const NAMED_HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  dash: "-",
  hyphen: "-",
  ndash: "-",
  mdash: "-",
  period: ".",
  lowbar: "_",
  sol: "/",
  colon: ":",
};

/**
 * Decode named, decimal (`&#45;`), and hexadecimal (`&#x2d;`) HTML entities.
 *
 * @param {string} input
 * @returns {string}
 */
export function decodeHtmlEntities(input) {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_HTML_ENTITIES[lower] ?? full;
  });
}

/**
 * Strip HTML comments and tags so tag-split tokens (for example
 * `open-artifacts-<span>cloud</span>`) are rejoined before scanning.
 *
 * @param {string} input
 * @returns {string}
 */
export function stripHtmlTags(input) {
  return input.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, "");
}

/**
 * Escape a string for literal matching in a RegExp.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse a blocklist file body (one case-insensitive literal or `/regex/` per
 * line; blank lines and `#` comments are ignored).
 *
 * @param {string} content
 * @returns {LeakRule[]}
 */
export function parseBlocklist(content) {
  /** @type {LeakRule[]} */
  const rules = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const lineNo = i + 1;
    const regexMatch = /^\/(.+)\/([a-z]*)$/i.exec(trimmed);
    if (regexMatch) {
      const body = regexMatch[1];
      const rawFlags = regexMatch[2];
      const flagSet = new Set(rawFlags.split(""));
      flagSet.add("g");
      flagSet.add("i");
      const flags = [...flagSet].join("");
      rules.push({
        rule: `blocklist-line-${lineNo}`,
        category: "blocklist",
        pattern: new RegExp(body, flags),
      });
    } else {
      rules.push({
        rule: `blocklist-line-${lineNo}`,
        category: "blocklist",
        pattern: new RegExp(escapeRegExp(trimmed), "gi"),
      });
    }
  }
  return rules;
}

/**
 * Load external blocklist rules from a file path on the operator's host.
 *
 * @param {string} filePath
 * @returns {LeakRule[]}
 */
export function loadBlocklistFile(filePath) {
  const raw = readFileSync(filePath, "utf8");
  return parseBlocklist(raw);
}

/**
 * Scan generated HTML (raw, HTML-entity-decoded, and tag-stripped decoded) for
 * private repo references, staging/hosted install hostnames, secret/token
 * patterns, and any operator-supplied blocklist rules.
 *
 * @param {string} html
 * @param {{ blocklistRules?: ReadonlyArray<LeakRule> }} [options]
 * @returns {LeakFinding[]}
 */
export function scanForLeaks(html, options = {}) {
  const extraRules = options.blocklistRules ?? [];
  const allRules =
    extraRules.length > 0 ? [...LEAK_RULES, ...extraRules] : LEAK_RULES;

  const decoded = decodeHtmlEntities(html);
  const strippedDecoded = decodeHtmlEntities(stripHtmlTags(html));
  const views = [html, decoded, strippedDecoded];

  /** @type {LeakFinding[]} */
  const findings = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const view of views) {
    for (const rule of allRules) {
      rule.pattern.lastIndex = 0;
      for (const match of view.matchAll(rule.pattern)) {
        const raw = match[0];
        if (!raw) continue;
        const sample = rule.redactPrefix
          ? `${rule.redactPrefix}[REDACTED]`
          : raw;
        const key = `${rule.rule}\0${sample.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          rule: rule.rule,
          category: rule.category,
          sample,
          index: match.index ?? 0,
        });
      }
    }
  }

  findings.sort((a, b) => a.index - b.index);
  return findings;
}

/**
 * Validate that HTML contains at least one real `YYYY-MM-DD HH:MM UTC`
 * timestamp in a sane year range (2024..2099) and that no matched timestamp
 * has a malformed separator (such as `2026-12-06T08:00 UTC`), out-of-range
 * calendar date, or invalid clock time.
 *
 * @param {string} html
 * @returns {TimestampCheck}
 */
export function validateUtcTimestamp(html) {
  /** @type {string[]} */
  const timestamps = [];
  /** @type {string[]} */
  const invalid = [];

  for (const match of html.matchAll(UTC_TIMESTAMP_CANDIDATE_RE)) {
    const full = match[0];
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const sep = match[4];
    const hourStr = match[5];
    const minuteStr = match[6];
    const secondsStr = match[7];
    const utcSuffix = match[8];
    const hour = Number(hourStr);
    const minute = Number(minuteStr);

    const exactFormat =
      sep === " " &&
      hourStr.length === 2 &&
      minuteStr.length === 2 &&
      secondsStr === undefined &&
      utcSuffix === " UTC";

    const dt = new Date(Date.UTC(year, month - 1, day, hour, minute));
    const valid =
      exactFormat &&
      year >= MIN_VALID_YEAR &&
      year <= MAX_VALID_YEAR &&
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
 * @param {{
 *   html: string;
 *   previousHtml?: string;
 *   previousHash?: string;
 *   blocklistRules?: ReadonlyArray<LeakRule>;
 * }} input
 * @returns {CheckPublishResult}
 */
export function checkPublish({
  html,
  previousHtml,
  previousHash,
  blocklistRules,
}) {
  const hash = contentHash(html);
  const resolvedPrevHash =
    previousHash?.trim() ||
    (previousHtml !== undefined ? contentHash(previousHtml) : undefined);

  const findings = scanForLeaks(html, { blocklistRules });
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
  /** @type {{ file?: string; prevFile?: string; prevHash?: string; writeHash?: string; blocklist?: string; json: boolean }} */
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
    } else if (arg === "--blocklist" && argv[i + 1]) {
      opts.blocklist = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.file) {
    throw new Error(
      "Usage: check-publish.mjs --file <candidate.html> [--prev-file <previous.html>] [--prev-hash <sha256>] [--write-hash <path>] [--blocklist <path>] [--json]",
    );
  }
  const envBlocklist = process.env.OA_STATUS_JOB_BLOCKLIST_FILE?.trim();
  return {
    file: opts.file,
    prevFile: opts.prevFile,
    prevHash: opts.prevHash,
    writeHash: opts.writeHash,
    blocklist: opts.blocklist ?? (envBlocklist || undefined),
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
    const blocklistRules = opts.blocklist
      ? loadBlocklistFile(opts.blocklist)
      : undefined;

    const result = checkPublish({
      html,
      previousHtml,
      previousHash: opts.prevHash,
      blocklistRules,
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

/**
 * Resolve symlinks before comparing argv[1] to import.meta.url so invoking
 * check-publish.mjs via a symlink never fails open by skipping main().
 */
function isDirectInvocation() {
  const invokedPath = process.argv[1];
  if (!invokedPath) return false;
  try {
    return (
      realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return import.meta.url === pathToFileURL(invokedPath).href;
  }
}

if (isDirectInvocation()) {
  main();
}
