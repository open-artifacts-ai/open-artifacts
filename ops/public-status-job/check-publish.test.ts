import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkPublish,
  contentHash,
  normalizeForHash,
  scanForLeaks,
  validateUtcTimestamp,
} from "./check-publish.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECK_SCRIPT = join(HERE, "check-publish.mjs");
const SETTINGS_TEMPLATE = join(HERE, "settings.template.json");

const CLEAN_HTML = `<!doctype html>
<html lang="en">
<head><title>Open Artifacts Status</title></head>
<body>
  <h1>Open Artifacts Status</h1>
  <p>Updated 2026-12-06 08:00 UTC</p>
  <p>Release v0.354.2 from <a href="https://github.com/open-artifacts-ai/open-artifacts">open-artifacts</a>.</p>
  <p>See <a href="https://artifacts.leourbina.com/a/tDY13CesmimwWyyf">Status</a> and <a href="https://artifacts.leourbina.com/a/3BXTbgBYex262cSq">Shipped</a>.</p>
  <p>Fixed url-parser and curl-helper edge cases on open-artifacts.com.</p>
</body>
</html>`;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-status-job-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("scanForLeaks", () => {
  it("returns no findings for clean public Status/Shipped HTML", () => {
    expect(scanForLeaks(CLEAN_HTML)).toEqual([]);
  });

  it("detects private repo references", () => {
    const findings = scanForLeaks(
      `${CLEAN_HTML}<p>See open-artifacts-ai/open-artifacts-cloud#42</p>`,
    );
    expect(findings.map((f) => f.rule)).toContain("private-repo");
  });

  it("detects customer and staging install hostnames and prefixes", () => {
    const cases: Array<[string, string]> = [
      ["staging-host", "https://acme.open-artifacts-staging.app/a/abc"],
      ["staging-host", "https://open-artifacts-staging.app"],
      ["customer-mit-ai", "Deployed to mit-ai cluster"],
      ["install-rl-prefix", "Checked rl-nightly-01"],
      ["install-oa-s-prefix", "Instance oa-s-canary"],
      ["install-oa-p-prefix", "Instance oa-p-customer1"],
    ];

    for (const [expectedRule, snippet] of cases) {
      const findings = scanForLeaks(`<p>${snippet}</p>`);
      expect(
        findings.map((f) => f.rule),
        `expected ${expectedRule} for ${snippet}`,
      ).toContain(expectedRule);
    }
  });

  it("detects secret/token patterns and redacts raw secret values", () => {
    const cases: Array<[string, string, string]> = [
      ["secret-oa-pat", "oa_pat_secret12345", "oa_pat_[REDACTED]"],
      ["secret-oa-machine", "oa_machine_tok987", "oa_machine_[REDACTED]"],
      ["secret-ghp", "ghp_abcdef123456", "ghp_[REDACTED]"],
      ["secret-gho", "gho_abcdef123456", "gho_[REDACTED]"],
      ["secret-github-pat", "github_pat_xyz789", "github_pat_[REDACTED]"],
      ["secret-sk-live", "sk_live_51abc", "sk_live_[REDACTED]"],
      ["secret-qf", "qf_prod_key_999", "qf_[REDACTED]"],
    ];

    for (const [expectedRule, token, redacted] of cases) {
      const findings = scanForLeaks(`<pre>${token}</pre>`);
      expect(findings.length).toBeGreaterThan(0);
      expect(findings[0]?.rule).toBe(expectedRule);
      expect(findings[0]?.sample).toBe(redacted);
      expect(findings[0]?.sample).not.toContain(token);
    }
  });
});

describe("validateUtcTimestamp", () => {
  it("accepts real YYYY-MM-DD HH:MM UTC timestamps", () => {
    const res = validateUtcTimestamp("<p>Updated 2026-12-06 08:05 UTC</p>");
    expect(res.ok).toBe(true);
    expect(res.timestamps).toEqual(["2026-12-06 08:05 UTC"]);
  });

  it("rejects HTML missing a UTC timestamp", () => {
    const res = validateUtcTimestamp("<p>Updated 2026-12-06 08:05 PST</p>");
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("Missing");
  });

  it("rejects impossible calendar dates or clock times", () => {
    expect(validateUtcTimestamp("<p>2026-02-30 08:00 UTC</p>").ok).toBe(false);
    expect(validateUtcTimestamp("<p>2026-13-01 08:00 UTC</p>").ok).toBe(false);
    expect(validateUtcTimestamp("<p>2026-12-06 24:00 UTC</p>").ok).toBe(false);
    expect(validateUtcTimestamp("<p>2026-12-06 08:60 UTC</p>").ok).toBe(false);
  });
});

describe("checkPublish and normalized hashing", () => {
  it("skips publishing when only the UTC timestamp or whitespace changed", () => {
    const nextHtml = CLEAN_HTML.replace(
      "2026-12-06 08:00 UTC",
      "2026-12-07 08:03 UTC",
    ).replace("  <h1>", "    <h1>");

    expect(normalizeForHash(nextHtml)).toBe(normalizeForHash(CLEAN_HTML));
    expect(contentHash(nextHtml)).toBe(contentHash(CLEAN_HTML));

    const res = checkPublish({ html: nextHtml, previousHtml: CLEAN_HTML });
    expect(res.ok).toBe(true);
    expect(res.shouldPublish).toBe(false);
    expect(res.reason).toBe("unchanged");
  });

  it("skips publishing when previousHash matches", () => {
    const res = checkPublish({
      html: CLEAN_HTML,
      previousHash: contentHash(CLEAN_HTML),
    });
    expect(res.ok).toBe(true);
    expect(res.shouldPublish).toBe(false);
    expect(res.reason).toBe("unchanged");
  });

  it("approves publishing when content changed", () => {
    const nextHtml = CLEAN_HTML.replace("v0.354.2", "v0.355.0");
    const res = checkPublish({ html: nextHtml, previousHtml: CLEAN_HTML });
    expect(res.ok).toBe(true);
    expect(res.shouldPublish).toBe(true);
    expect(res.reason).toBe("changed");
  });

  it("aborts on leak even if timestamp is valid", () => {
    const leaky = `${CLEAN_HTML}<p>Host: t1.open-artifacts-staging.app</p>`;
    const res = checkPublish({ html: leaky, previousHtml: CLEAN_HTML });
    expect(res.ok).toBe(false);
    expect(res.shouldPublish).toBe(false);
    expect(res.reason).toBe("leak_detected");
    expect(res.findings.length).toBe(1);
  });

  it("aborts when UTC timestamp is missing", () => {
    const noTs = CLEAN_HTML.replace("2026-12-06 08:00 UTC", "today");
    const res = checkPublish({ html: noTs });
    expect(res.ok).toBe(false);
    expect(res.shouldPublish).toBe(false);
    expect(res.reason).toBe("invalid_timestamp");
  });
});

describe("check-publish.mjs CLI", () => {
  it("exits 0 on changed clean HTML and writes hash when requested", () => {
    const dir = makeTempDir();
    const prev = join(dir, "prev.html");
    const next = join(dir, "next.html");
    const hashFile = join(dir, "status.sha256");
    writeFileSync(prev, CLEAN_HTML, "utf8");
    writeFileSync(next, CLEAN_HTML.replace("v0.354.2", "v0.355.0"), "utf8");

    const run = spawnSync(
      process.execPath,
      [
        CHECK_SCRIPT,
        "--file",
        next,
        "--prev-file",
        prev,
        "--write-hash",
        hashFile,
      ],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("OK: clean and changed");
    expect(readFileSync(hashFile, "utf8").trim()).toBe(
      contentHash(CLEAN_HTML.replace("v0.354.2", "v0.355.0")),
    );
  });

  it("exits 2 when only timestamp changed", () => {
    const dir = makeTempDir();
    const prev = join(dir, "prev.html");
    const next = join(dir, "next.html");
    writeFileSync(prev, CLEAN_HTML, "utf8");
    writeFileSync(
      next,
      CLEAN_HTML.replace("2026-12-06 08:00 UTC", "2026-12-08 09:00 UTC"),
      "utf8",
    );

    const run = spawnSync(
      process.execPath,
      [CHECK_SCRIPT, "--file", next, "--prev-file", prev],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(2);
    expect(run.stdout).toContain("SKIP: content unchanged");
  });

  it("exits 1 on leak without writing hash or echoing raw secret", () => {
    const dir = makeTempDir();
    const next = join(dir, "next.html");
    const hashFile = join(dir, "status.sha256");
    const secret = "oa_pat_supersecretvalue999";
    writeFileSync(next, `${CLEAN_HTML}<p>${secret}</p>`, "utf8");

    const run = spawnSync(
      process.execPath,
      [CHECK_SCRIPT, "--file", next, "--write-hash", hashFile],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("ABORT:");
    expect(run.stderr).toContain("oa_pat_[REDACTED]");
    expect(run.stderr).not.toContain(secret);
    expect(existsSync(hashFile)).toBe(false);
  });
});

describe("settings.template.json", () => {
  it("scopes gh to open-artifacts-ai/open-artifacts and denies cloud repo and share/delete tools", () => {
    const raw = readFileSync(SETTINGS_TEMPLATE, "utf8");
    const parsed = JSON.parse(raw) as {
      permissions: { allow: string[]; deny: string[] };
    };
    const ghAllows = parsed.permissions.allow.filter((r) =>
      r.startsWith("Bash(gh "),
    );
    expect(ghAllows.length).toBeGreaterThan(0);
    for (const rule of ghAllows) {
      expect(rule).toContain("-R open-artifacts-ai/open-artifacts");
    }
    expect(parsed.permissions.deny).toContain("Bash(*open-artifacts-cloud*)");
    expect(parsed.permissions.deny).toContain(
      "mcp__open-artifacts__set_visibility",
    );
    expect(parsed.permissions.deny).toContain(
      "mcp__open-artifacts__delete_artifact",
    );
  });
});
