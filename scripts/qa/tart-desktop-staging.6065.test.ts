import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const TART_SCRIPT = join(REPO_ROOT, "scripts/qa/tart-desktop-staging.sh");
const RESET_SCRIPT = join(REPO_ROOT, "scripts/qa/reset-staging-qa.sh");

function runBash(
  script: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: env ?? process.env,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function hasBinary(name: string): boolean {
  const res = spawnSync(name, ["--version"], { encoding: "utf8" });
  return res.status === 0;
}

describe("QA scripts (#6065): tart-desktop-staging.sh & reset-staging-qa.sh", () => {
  const tempDirs: string[] = [];

  function makeTmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes bash -n syntax check and shellcheck on both QA scripts", () => {
    for (const script of [TART_SCRIPT, RESET_SCRIPT]) {
      const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
      expect(syntax.status, syntax.stderr).toBe(0);
    }
    if (hasBinary("shellcheck")) {
      const sc = spawnSync("shellcheck", [TART_SCRIPT, RESET_SCRIPT], {
        encoding: "utf8",
      });
      expect(sc.status, `${sc.stdout}\n${sc.stderr}`).toBe(0);
    }
  });

  describe("tart-desktop-staging.sh", () => {
    it("handles --help and --dry-run across all subcommands without writing any files to host disk", () => {
      const help = runBash(TART_SCRIPT, ["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("init-base");
      expect(help.stdout).toContain("init-golden");
      expect(help.stdout).toContain("snapshot");
      expect(help.stdout).toContain("clean");
      expect(help.stdout).toContain("render-scripts");

      const dryTmp = makeTmp("oa-qa-dry-only-");
      const dryEnv = { ...process.env, TMPDIR: dryTmp };

      const base = runBash(TART_SCRIPT, ["init-base", "--dry-run"], dryEnv);
      expect(base.status, base.stderr).toBe(0);
      expect(base.stdout).toContain(
        "tart clone ghcr.io/cirruslabs/macos-sequoia-vanilla:latest oa-clean-base",
      );

      const golden = runBash(TART_SCRIPT, ["init-golden", "--dry-run"], dryEnv);
      expect(golden.status, golden.stderr).toBe(0);
      expect(golden.stdout).toContain("Selected apps (9):");
      expect(golden.stdout).toContain(
        "tart clone oa-clean-base oa-qa-golden-staging",
      );
      expect(golden.stdout).toContain(
        "promote oa-qa-golden-staging -> oa-qa-golden",
      );

      const fakeDmgDir = makeTmp("oa-qa-dmg-src-");
      const fakeDmg = join(fakeDmgDir, "Open-Artifacts-0.687.0-mac-arm64.dmg");
      writeFileSync(fakeDmg, "fake-dmg");

      const runDry = runBash(
        TART_SCRIPT,
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "qa-desktop.open-artifacts-staging.app",
          "--reset-staging",
          "--dry-run",
        ],
        dryEnv,
      );
      expect(runDry.status, runDry.stderr).toBe(0);
      expect(runDry.stdout).toContain(
        "Target host validated: qa-desktop.open-artifacts-staging.app",
      );
      expect(runDry.stdout).toContain("tart clone oa-qa-golden oa-qa-run");

      // Preserves OA_STAGING_QA_HOST when --staging-host is omitted.
      const runEnvHost = runBash(
        TART_SCRIPT,
        ["run", "--dmg", fakeDmg, "--reset-staging", "--dry-run"],
        {
          ...dryEnv,
          OA_STAGING_QA_HOST: "env-qa-box.open-artifacts-staging.app",
        },
      );
      expect(runEnvHost.status, runEnvHost.stderr).toBe(0);
      expect(runEnvHost.stdout).toContain(
        "Target host validated: env-qa-box.open-artifacts-staging.app",
      );

      const snap = runBash(
        TART_SCRIPT,
        ["snapshot", "clt-repro_01.a", "--dry-run"],
        dryEnv,
      );
      expect(snap.status, snap.stderr).toBe(0);
      expect(snap.stdout).toContain(
        "tart clone oa-qa-run oa-repro-clt-repro_01.a",
      );

      const clean = runBash(TART_SCRIPT, ["clean", "--dry-run"], dryEnv);
      expect(clean.status, clean.stderr).toBe(0);
      expect(clean.stdout).toContain("tart delete oa-qa-run");

      // Zero files or temp directories written under TMPDIR during --dry-run!
      expect(readdirSync(dryTmp)).toEqual([]);
    });

    it("rejects VM name collisions, protected VM overwrites, invalid snapshot names, and empty --staging-host", () => {
      const dmgDir = makeTmp("oa-qa-dmg-");
      const fakeDmg = join(dmgDir, "Open-Artifacts-0.687.0-mac-arm64.dmg");
      writeFileSync(fakeDmg, "fake-dmg");

      const badCases: string[][] = [
        // VM collisions (source == dest) even with --force
        [
          "init-golden",
          "--base",
          "oa-clean-base",
          "--vm",
          "oa-clean-base",
          "--force",
          "--dry-run",
        ],
        [
          "init-golden",
          "--base",
          "oa-qa-golden-staging",
          "--vm",
          "oa-qa-golden",
          "--force",
          "--dry-run",
        ],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--golden",
          "oa-qa-run",
          "--vm",
          "oa-qa-run",
          "--force",
          "--dry-run",
        ],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--vm",
          "oa-clean-base",
          "--force",
          "--dry-run",
        ],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--vm",
          "oa-qa-golden",
          "--force",
          "--dry-run",
        ],
        ["snapshot", "dup", "--from", "oa-repro-dup", "--force", "--dry-run"],
        // Protected clean without --force
        ["clean", "--vm", "oa-clean-base", "--dry-run"],
        ["clean", "--vm", "oa-qa-golden", "--dry-run"],
        // Explicit empty --staging-host must fail (never fall back silently)
        ["run", "--dmg", fakeDmg, "--staging-host", "", "--dry-run"],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "",
          "--reset-staging",
          "--dry-run",
        ],
        // Invalid snapshot names
        ["snapshot", "../evil", "--dry-run"],
        ["snapshot", "a..b", "--dry-run"],
        ["snapshot", ".leading", "--dry-run"],
        ["snapshot", "has space", "--dry-run"],
        ["snapshot", "bad;id", "--dry-run"],
        ["snapshot", "$(whoami)", "--dry-run"],
        ["snapshot", "a".repeat(65), "--dry-run"],
        // Invalid --apps (unknown, duplicate, multiline, conflict with --skip-apps)
        ["init-golden", "--dry-run", "--apps", "homebrew"],
        ["init-golden", "--dry-run", "--apps", "antigravity,unknown-app"],
        ["init-golden", "--dry-run", "--apps", "antigravity;id"],
        ["init-golden", "--dry-run", "--apps", "vscode,vscode"],
        ["init-golden", "--dry-run", "--apps", "antigravity\ncursor"],
        ["init-golden", "--dry-run", "--apps", ""],
        ["init-golden", "--dry-run", "--skip-apps", "--apps", "vscode"],
      ];

      for (const args of badCases) {
        const res = runBash(TART_SCRIPT, args);
        expect(
          res.status,
          `expected refusal for args: ${JSON.stringify(args)}`,
        ).not.toBe(0);
      }
    });

    it("renders shellcheck-clean golden VM scripts (zero brew/curl|sh, vendor allowlist, codesign, Antigravity current+legacy paths, accurate Node LTS parser, symlink collision refusal)", () => {
      const work = makeTmp("oa-qa-render-golden-");
      const outDir = join(work, "golden-all");

      const res = runBash(TART_SCRIPT, [
        "render-scripts",
        "golden",
        "--out-dir",
        outDir,
      ]);
      expect(res.status, res.stderr).toBe(0);

      const provisionPath = join(outDir, "provision-golden-apps.sh");
      const verifyPath = join(outDir, "verify-golden-clean.sh");
      expect(existsSync(provisionPath)).toBe(true);
      expect(existsSync(verifyPath)).toBe(true);

      // Refuses symlink output dir and pre-existing file collisions!
      const symlinkDir = join(work, "symlink-out");
      symlinkSync(outDir, symlinkDir);
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--out-dir",
          symlinkDir,
        ]).status,
      ).not.toBe(0);
      expect(
        runBash(TART_SCRIPT, ["render-scripts", "golden", "--out-dir", outDir])
          .status,
      ).not.toBe(0);

      // Syntax & shellcheck on generated golden scripts.
      expect(
        spawnSync("bash", ["-n", provisionPath], { encoding: "utf8" }).status,
      ).toBe(0);
      expect(
        spawnSync("bash", ["-n", verifyPath], { encoding: "utf8" }).status,
      ).toBe(0);
      if (hasBinary("shellcheck")) {
        const sc = spawnSync("shellcheck", [provisionPath, verifyPath], {
          encoding: "utf8",
        });
        expect(sc.status, `${sc.stdout}\n${sc.stderr}`).toBe(0);
      }

      const provisionSrc = readFileSync(provisionPath, "utf8");
      // ZERO Homebrew / brew and ZERO curl|sh remote installers.
      expect(provisionSrc).not.toMatch(/\bbrew\b/i);
      expect(provisionSrc).not.toMatch(/homebrew/i);
      expect(provisionSrc).not.toContain("claude.ai/install.sh");
      expect(provisionSrc).not.toContain("opencode.ai/install");
      expect(provisionSrc).not.toMatch(/curl[^|\n]*\|\s*(ba)?sh/i);
      // Enforces -q, per-app vendor host allowlist, codesign verify, zip safety, and hdiutil cleanup trap.
      expect(provisionSrc).toContain("curl -q");
      expect(provisionSrc).toContain("is_allowed_vendor_host");
      expect(provisionSrc).toContain("codesign --verify --deep --strict");
      expect(provisionSrc).toContain("validate_zip_safe");
      expect(provisionSrc).toContain("ACTIVE_MOUNTS");
      // Asserts xcode-select -p fails AND /Library/Developer/CommandLineTools absent (never --install or /usr/bin/git).
      expect(provisionSrc).toContain("xcode-select -p");
      expect(provisionSrc).toContain("/Library/Developer/CommandLineTools");
      expect(provisionSrc).not.toContain("xcode-select --install");
      expect(provisionSrc).not.toContain("/usr/bin/git");
      // Uses standalone Node.js arm64 tarball + SHASUMS256.txt + all 9 apps.
      expect(provisionSrc).toContain("darwin-arm64.tar.gz");
      expect(provisionSrc).toContain("SHASUMS256.txt");
      for (const app of [
        "antigravity",
        "claude-desktop",
        "chatgpt",
        "vscode",
        "cursor",
        "windsurf",
        "claude-code",
        "codex",
        "opencode",
      ]) {
        expect(provisionSrc).toContain(app);
      }

      // Exercise the exact Node LTS parser pipeline from provision-golden-apps.sh against realistic index.json
      // where the newest entry has "lts":false and the second entry is LTS "Jod".
      const sampleNodeIndex = JSON.stringify([
        { version: "v23.9.0", date: "2026-01-01", lts: false },
        { version: "v22.14.0", date: "2026-01-01", lts: "Jod" },
        { version: "v20.18.0", date: "2025-01-01", lts: "Iron" },
      ]);
      const parsedLts = spawnSync(
        "bash",
        [
          "-c",
          `tr -d '\\n\\r' | tr '}' '\\n' | sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"(v[0-9]+\\.[0-9]+\\.[0-9]+)".*"lts"[[:space:]]*:[[:space:]]*"[^"]+".*/\\1/p' | head -n 1`,
        ],
        { input: sampleNodeIndex, encoding: "utf8" },
      );
      expect(parsedLts.status).toBe(0);
      expect(parsedLts.stdout.trim()).toBe("v22.14.0");

      // Verify pre-seal script checks BOTH current Antigravity path (~/.gemini/config/mcp_config.json) and legacy path,
      // writes golden-verified.ok marker, and catches OA MCP entries in ~/.gemini/config/mcp_config.json.
      const verifySrc = readFileSync(verifyPath, "utf8");
      expect(verifySrc).toContain("xcode-select -p");
      expect(verifySrc).toContain("/Library/Developer/CommandLineTools");
      expect(verifySrc).toContain(".gemini/config/mcp_config.json");
      expect(verifySrc).toContain(".gemini/antigravity/mcp_config.json");
      expect(verifySrc).toContain("golden-verified.ok");

      // Subset & --skip-apps rendering
      const subsetDir = join(work, "golden-subset");
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--apps",
          "antigravity,claude-desktop,chatgpt,claude-code",
          "--out-dir",
          subsetDir,
        ]).status,
      ).toBe(0);
      expect(
        readFileSync(join(subsetDir, "provision-golden-apps.sh"), "utf8"),
      ).toContain(
        'SELECTED_APPS_CSV="antigravity,claude-desktop,chatgpt,claude-code"',
      );

      const skipDir = join(work, "golden-skip");
      expect(
        runBash(TART_SCRIPT, [
          "render-scripts",
          "golden",
          "--skip-apps",
          "--out-dir",
          skipDir,
        ]).status,
      ).toBe(0);
      expect(existsSync(join(skipDir, "provision-golden-apps.sh"))).toBe(false);
      expect(existsSync(join(skipDir, "verify-golden-clean.sh"))).toBe(true);
    });

    it("renders shellcheck-clean run scripts whose structural diagnostic collector never leaks raw logs, ~/.oa-bus contents, or connector secrets (0600 permissions, zero /usr/bin/git or xcode-select)", () => {
      const work = makeTmp("oa-qa-render-run-");
      const outDir = join(work, "run-scripts");

      const res = runBash(TART_SCRIPT, [
        "render-scripts",
        "run",
        "--staging-host",
        "qa-desktop.open-artifacts-staging.app",
        "--out-dir",
        outDir,
      ]);
      expect(res.status, res.stderr).toBe(0);

      const launcherSh = join(outDir, "launch-oa-staging.sh");
      const launcherCmd = join(outDir, "launch-oa-staging.command");
      const diagSh = join(outDir, "collect-oa-diagnostics.sh");

      for (const gen of [launcherSh, launcherCmd, diagSh]) {
        expect(existsSync(gen)).toBe(true);
        expect(
          spawnSync("bash", ["-n", gen], { encoding: "utf8" }).status,
        ).toBe(0);
      }
      if (hasBinary("shellcheck")) {
        const sc = spawnSync("shellcheck", [launcherSh, launcherCmd, diagSh], {
          encoding: "utf8",
        });
        expect(sc.status, `${sc.stdout}\n${sc.stderr}`).toBe(0);
      }

      const launcherSrc = readFileSync(launcherSh, "utf8");
      expect(launcherSrc).toContain('export OA_DESKTOP_ENV="staging"');
      expect(launcherSrc).toContain(
        "https://signup.open-artifacts-staging.app",
      );

      const diagSrc = readFileSync(diagSh, "utf8");
      expect(diagSrc).not.toContain("/usr/bin/git");
      expect(diagSrc).not.toContain("xcode-select");
      expect(diagSrc).toContain("/Library/Developer/CommandLineTools");
      expect(diagSrc).toContain("/var/db/xcode_select_link");

      // Populate fake HOME with sensitive secrets across logs, ~/.oa-bus, JSON & TOML connector configs.
      const fakeHome = makeTmp("oa-qa-diag-home-");
      const busDir = join(fakeHome, ".oa-bus");
      const logDir = join(fakeHome, "Library/Logs/Open Artifacts");
      const agDir = join(fakeHome, ".gemini/config");
      const codexDir = join(fakeHome, ".codex");
      mkdirSync(busDir, { recursive: true });
      mkdirSync(logDir, { recursive: true });
      mkdirSync(agDir, { recursive: true });
      mkdirSync(codexDir, { recursive: true });

      const syntheticSecrets = [
        "oa_pat_synthetic_secret_98765",
        "OPENAI_API_KEY=sk-proj-supersecret-111",
        "Cookie: session=raw_cookie_secret_222",
        "toml_secret_token_333",
        "raw_desktop_log_secret_444",
      ];

      writeFileSync(
        join(logDir, "desktop.log"),
        `ERROR failed: ${syntheticSecrets[4]} ${syntheticSecrets[2]}\n`,
      );
      writeFileSync(
        join(busDir, "machine.json"),
        JSON.stringify({
          token: syntheticSecrets[0],
          cookie: syntheticSecrets[2],
        }),
      );
      writeFileSync(
        join(agDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "open-artifacts-staging": {
              command: "oa-bus",
              env: { OPENAI_API_KEY: syntheticSecrets[1] },
              headers: { Cookie: syntheticSecrets[2] },
            },
          },
        }),
      );
      writeFileSync(
        join(codexDir, "config.toml"),
        `[mcp_servers.open-artifacts-codex]\nurl = "https://qa.open-artifacts-staging.app/mcp?token=${syntheticSecrets[3]}"\n`,
      );

      const diagOut = join(work, "diag-output.txt");
      const diagExec = runBash(diagSh, [diagOut], {
        ...process.env,
        HOME: fakeHome,
      });
      expect(diagExec.status, diagExec.stderr).toBe(0);

      // Private permissions (0600) on diagnostic output!
      expect(statSync(diagOut).mode & 0o777).toBe(0o600);

      const report = readFileSync(diagOut, "utf8");
      // Emits structural metadata & allowlisted MCP server names only.
      expect(report).toContain("mcp_servers=[open-artifacts-staging]");
      expect(report).toContain("mcp_servers=[open-artifacts-codex]");
      expect(report).toContain("machine.json");
      // ZERO secret values or raw log/config contents survive!
      for (const secret of syntheticSecrets) {
        expect(report).not.toContain(secret);
      }

      // Refuses invalid DMG / non-staging hosts on run --dry-run
      const fakeDmg = join(work, "Open-Artifacts-0.687.0-mac-arm64.dmg");
      const notDmg = join(work, "installer.zip");
      writeFileSync(fakeDmg, "dmg");
      writeFileSync(notDmg, "zip");
      for (const badArgs of [
        ["run", "--dry-run"],
        ["run", "--dmg", join(work, "missing.dmg"), "--dry-run"],
        ["run", "--dmg", notDmg, "--dry-run"],
        ["run", "--dmg", fakeDmg, "--fetch-latest", "--dry-run"],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "hq.open-artifacts.app",
          "--dry-run",
        ],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "evil.open-artifacts-staging.app.attacker.com",
          "--dry-run",
        ],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "signup.open-artifacts-staging.app",
          "--dry-run",
        ],
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "admin.open-artifacts-staging.app",
          "--dry-run",
        ],
      ]) {
        expect(
          runBash(TART_SCRIPT, badArgs).status,
          `expected error for ${badArgs.join(" ")}`,
        ).not.toBe(0);
      }
    });
  });

  describe("reset-staging-qa.sh", () => {
    it("supports --help, --dry-run, and validates real install tiers (trial|team|business) while rejecting free/pro", () => {
      const help = runBash(RESET_SCRIPT, ["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("OA_STAGING_ADMIN_TOKEN");
      expect(help.stdout).toContain("OA_STAGING_ADMIN_SESSION");
      expect(help.stdout).toContain("trial|team|business");

      const dry = runBash(RESET_SCRIPT, [
        "--host",
        "qa-desktop.open-artifacts-staging.app",
        "--dry-run",
      ]);
      expect(dry.status, dry.stderr).toBe(0);
      expect(dry.stdout).toContain(
        "Target host validated: qa-desktop.open-artifacts-staging.app",
      );
      expect(dry.stdout).toContain('job status == "done"');

      for (const validTier of ["trial", "team", "business"]) {
        const recreateDry = runBash(RESET_SCRIPT, [
          "--host",
          "qa-desktop.open-artifacts-staging.app",
          "--recreate",
          "--recreate-slug",
          "qa-desktop-02",
          "--owner-email",
          "qa@example.com",
          "--tier",
          validTier,
          "--dry-run",
        ]);
        expect(recreateDry.status, recreateDry.stderr).toBe(0);
        expect(recreateDry.stdout).toContain(`tier=${validTier}`);
        expect(recreateDry.stdout).toContain('status == "ok"');
      }

      for (const badTier of ["free", "pro", "enterprise", ""]) {
        const res = runBash(RESET_SCRIPT, [
          "--host",
          "qa-desktop.open-artifacts-staging.app",
          "--recreate",
          "--owner-email",
          "qa@example.com",
          "--tier",
          badTier,
          "--dry-run",
        ]);
        expect(res.status, `expected refusal for tier '${badTier}'`).not.toBe(
          0,
        );
      }
    });

    it("hard-refuses production hosts, lookalikes, reserved staging hosts, malformed slugs, and non-staging API/admin URLs", () => {
      const badHosts = [
        "",
        "hq.open-artifacts.app",
        "qa.open-artifacts.app",
        "qa-desktop.open-artifacts.app",
        "qa.open-artifacts-staging.app.evil.com",
        "evil-open-artifacts-staging.app",
        "signup.open-artifacts-staging.app",
        "admin.open-artifacts-staging.app",
        "api.open-artifacts-staging.app",
        "auth.open-artifacts-staging.app",
        "hq.open-artifacts-staging.app",
        "https://qa-desktop.open-artifacts-staging.app",
        "qa-desktop.open-artifacts-staging.app/path",
        "qa-desktop.open-artifacts-staging.app?x=1",
        "-bad.open-artifacts-staging.app",
        "bad-.open-artifacts-staging.app",
        "UPPER.open-artifacts-staging.app",
        "xn--puny.open-artifacts-staging.app",
        `${"a".repeat(33)}.open-artifacts-staging.app`,
        "a.b.open-artifacts-staging.app",
      ];
      for (const host of badHosts) {
        const res = runBash(RESET_SCRIPT, ["--host", host, "--dry-run"]);
        expect(res.status, `expected refusal for host '${host}'`).not.toBe(0);
      }

      for (const apiUrl of [
        "https://api.open-artifacts.app",
        "https://admin.open-artifacts-staging.app",
        "http://api.open-artifacts-staging.app",
        "https://api.open-artifacts-staging.app/v1",
        "https://api.open-artifacts-staging.app.evil.example",
        "https://evil.example",
      ]) {
        expect(
          runBash(RESET_SCRIPT, [
            "--host",
            "qa-desktop.open-artifacts-staging.app",
            "--api-url",
            apiUrl,
            "--dry-run",
          ]).status,
        ).not.toBe(0);
      }

      for (const adminUrl of [
        "https://admin.open-artifacts.app",
        "https://api.open-artifacts-staging.app",
        "http://admin.open-artifacts-staging.app",
        "https://admin.open-artifacts-staging.app/api",
        "https://admin.open-artifacts-staging.app.evil.example",
        "https://evil.example",
      ]) {
        expect(
          runBash(RESET_SCRIPT, [
            "--host",
            "qa-desktop.open-artifacts-staging.app",
            "--admin-url",
            adminUrl,
            "--dry-run",
          ]).status,
        ).not.toBe(0);
      }
    });

    it.each(["node", "python3"] as const)(
      "executes full paginated reset+recreate workflow end-to-end with %s parser (status=done, slug=ok, tier=trial, -q curl, zero CSRF/session in argv or output)",
      (jsonTool) => {
        if (!hasBinary(jsonTool)) return;

        const binDir = makeTmp(`oa-qa-e2e-${jsonTool}-`);
        const curlArgvLog = join(binDir, "curl-argv.log");
        const curlStdinLog = join(binDir, "curl-stdin.log");
        const parserArgvLog = join(binDir, "parser-argv.log");
        const callsLog = join(binDir, "calls.log");

        const sessionSecret = "sid_super_secret_admin_session_42";
        const csrfSecret = "csrf_super_secret_token_99";

        // Wrap real node or python3 so we can assert ZERO secrets or CSRF values EVER appear in parser argv!
        const realBin = spawnSync("which", [jsonTool], {
          encoding: "utf8",
        }).stdout.trim();
        const wrappedParser = join(binDir, jsonTool);
        writeFileSync(
          wrappedParser,
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${parserArgvLog}"
exec "${realBin}" "$@"
`,
        );
        chmodSync(wrappedParser, 0o755);

        // Stub curl simulating the real @oa/provisioning-contract staging control plane:
        //   1. GET /api/v1/me -> env=staging + csrf
        //   2. GET /api/v1/installs?q=qa-desktop&limit=100 (page 1 -> unrelated install + nextCursor)
        //   3. GET /api/v1/installs?q=qa-desktop&limit=100&cursor=page2+tok (page 2 -> matching active install)
        //   4. POST /api/v1/installs/i123456789ab/delete -> 202 job_del_1
        //   5. GET /api/v1/jobs/job_del_1 -> status=done
        //   6. POST /api/v1/installs/i123456789ab/purge -> 202 job_purge_1
        //   7. GET /api/v1/jobs/job_purge_1 -> status=done
        //   8. GET /api/v1/slugs/qa-desktop-02 -> status=ok
        //   9. POST /api/v1/installs -> 202 job_create_1 + i999999999zz
        //  10. GET /api/v1/jobs/job_create_1 -> status=done
        const stubCurl = join(binDir, "curl");
        writeFileSync(
          stubCurl,
          `#!/usr/bin/env bash
set -euo pipefail
# Enforce -q is the VERY FIRST curl argument (disables ~/.curlrc)
if [[ "$1" != "-q" ]]; then
  printf 'stub-curl: expected -q first, got %s\\n' "$1" >&2
  exit 99
fi
printf '%s\\n' "$*" >> "${curlArgvLog}"
stdin_cfg="$(cat)"
printf '%s\\n---\\n' "$stdin_cfg" >> "${curlStdinLog}"

method=""
data=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --request) method="$2"; shift 2 ;;
    --data-raw) data="$2"; shift 2 ;;
    https://*) url="$1"; shift ;;
    --connect-timeout|--max-time|--write-out|--config|--proto|--max-redirs) shift 2 ;;
    *) shift ;;
  esac
done
printf '%s %s %s\\n' "$method" "$url" "$data" >> "${callsLog}"

case "$method $url" in
  "GET https://admin.open-artifacts-staging.app/api/v1/me")
    printf '{"env":"staging","csrf":"%s"}\\n200' "${csrfSecret}"
    ;;
  "GET https://admin.open-artifacts-staging.app/api/v1/installs?q=qa-desktop&limit=100")
    printf '{"items":[{"id":"i00000000000","slug":"qa-desktop-other","appHost":"qa-desktop-other.open-artifacts-staging.app","state":"active"}],"nextCursor":"page2+tok"}\\n200'
    ;;
  "GET https://admin.open-artifacts-staging.app/api/v1/installs?q=qa-desktop&limit=100&cursor=page2%2Btok")
    printf '{"items":[{"id":"i123456789ab","slug":"qa-desktop","appHost":"qa-desktop.open-artifacts-staging.app","state":"active","activeJobId":null}],"nextCursor":null}\\n200'
    ;;
  "POST https://admin.open-artifacts-staging.app/api/v1/installs/i123456789ab/delete")
    printf '{"jobId":"job_del_1"}\\n202'
    ;;
  "GET https://admin.open-artifacts-staging.app/api/v1/jobs/job_del_1")
    printf '{"id":"job_del_1","status":"done","lastErrorCode":null}\\n200'
    ;;
  "POST https://admin.open-artifacts-staging.app/api/v1/installs/i123456789ab/purge")
    printf '{"jobId":"job_purge_1"}\\n202'
    ;;
  "GET https://admin.open-artifacts-staging.app/api/v1/jobs/job_purge_1")
    printf '{"id":"job_purge_1","status":"done","lastErrorCode":null}\\n200'
    ;;
  "GET https://admin.open-artifacts-staging.app/api/v1/slugs/qa-desktop-02")
    printf '{"slug":"qa-desktop-02","status":"ok"}\\n200'
    ;;
  "POST https://admin.open-artifacts-staging.app/api/v1/installs")
    printf '{"jobId":"job_create_1","installId":"i999999999zz"}\\n202'
    ;;
  "GET https://admin.open-artifacts-staging.app/api/v1/jobs/job_create_1")
    printf '{"id":"job_create_1","status":"done","lastErrorCode":null}\\n200'
    ;;
  *)
    printf '{"code":"unexpected_route"}\\n404'
    ;;
esac
`,
        );
        chmodSync(stubCurl, 0o755);

        const res = runBash(
          RESET_SCRIPT,
          [
            "--host",
            "qa-desktop.open-artifacts-staging.app",
            "--recreate",
            "--recreate-slug",
            "qa-desktop-02",
            "--owner-email",
            "qa@example.com",
            "--tier",
            "trial",
          ],
          {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            OA_STAGING_ADMIN_SESSION: sessionSecret,
            OA_QA_JSON_TOOL: jsonTool,
          },
        );

        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        expect(res.stdout).toContain(
          "Recreated staging QA workspace: https://qa-desktop-02.open-artifacts-staging.app",
        );

        // Verify pagination, real tier, and real endpoints were called in order.
        const calls = readFileSync(callsLog, "utf8");
        expect(calls).toContain("cursor=page2%2Btok");
        expect(calls).toMatch(/"tier":\s*"trial"/);
        expect(calls).toContain("/installs/i123456789ab/delete");
        expect(calls).toContain("/installs/i123456789ab/purge");
        expect(calls).toContain("/slugs/qa-desktop-02");

        // Verify ZERO secrets/CSRF in stdout, stderr, curl argv, or node/python3 argv!
        const curlArgv = readFileSync(curlArgvLog, "utf8");
        const parserArgv = readFileSync(parserArgvLog, "utf8");
        const curlStdin = readFileSync(curlStdinLog, "utf8");

        for (const secret of [sessionSecret, csrfSecret]) {
          expect(res.stdout).not.toContain(secret);
          expect(res.stderr).not.toContain(secret);
          expect(curlArgv).not.toContain(secret);
          expect(parserArgv).not.toContain(secret);
          // Secrets are sent ONLY via stdin curl --config -
          expect(curlStdin).toContain(secret);
        }
      },
    );

    it("surfaces lastErrorCode on failed job, logs only allowlisted structured fields (never raw response body), and refuses non-staging /me", () => {
      const binDir = makeTmp("oa-qa-err-");
      const stubCurl = join(binDir, "curl");
      const secretToken = "oat_secret_token_999";
      const sensitiveRawBody = "SENSITIVE_RAW_SERVER_BODY_SHOULD_NOT_PRINT";

      writeFileSync(
        stubCurl,
        `#!/usr/bin/env bash
cat >/dev/null
printf '{"code":"forbidden","error":"token_rejected","message":"%s %s"}\\n403' "${sensitiveRawBody}" "${secretToken}"
`,
      );
      chmodSync(stubCurl, 0o755);

      const errRes = runBash(
        RESET_SCRIPT,
        ["--host", "qa-desktop.open-artifacts-staging.app"],
        {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          OA_STAGING_ADMIN_TOKEN: secretToken,
        },
      );
      expect(errRes.status).not.toBe(0);
      expect(errRes.stderr).toContain("code=forbidden");
      expect(errRes.stderr).toContain("error=token_rejected");
      expect(errRes.stderr).not.toContain(sensitiveRawBody);
      expect(errRes.stderr).not.toContain(secretToken);

      // Failed job surfaces lastErrorCode cleanly.
      const binDir2 = makeTmp("oa-qa-job-fail-");
      const stubCurl2 = join(binDir2, "curl");
      writeFileSync(
        stubCurl2,
        `#!/usr/bin/env bash
cat >/dev/null
url=""
for a in "$@"; do
  case "$a" in https://*) url="$a" ;; esac
done
case "$url" in
  */me) printf '{"env":"staging","csrf":"csrf_ok"}\\n200' ;;
  */installs\\?*) printf '{"items":[{"id":"i123456789ab","slug":"qa-desktop","appHost":"qa-desktop.open-artifacts-staging.app","state":"failed"}],"nextCursor":null}\\n200' ;;
  */purge) printf '{"jobId":"job_fail_1"}\\n202' ;;
  */jobs/job_fail_1) printf '{"id":"job_fail_1","status":"failed","lastErrorCode":"lease_held","error":{"code":"lease_held","message":"RAW_INTERNAL_MSG"}}\\n200' ;;
esac
`,
      );
      chmodSync(stubCurl2, 0o755);

      const failRes = runBash(
        RESET_SCRIPT,
        ["--host", "qa-desktop.open-artifacts-staging.app"],
        {
          ...process.env,
          PATH: `${binDir2}:${process.env.PATH ?? ""}`,
          OA_STAGING_ADMIN_SESSION: "sid_test_ok",
        },
      );
      expect(failRes.status).not.toBe(0);
      expect(failRes.stderr).toContain("lastErrorCode=lease_held");
      expect(failRes.stderr).not.toContain("RAW_INTERNAL_MSG");

      // Refuses non-staging /me.
      const binDir3 = makeTmp("oa-qa-prod-me-");
      const stubCurl3 = join(binDir3, "curl");
      writeFileSync(
        stubCurl3,
        `#!/usr/bin/env bash
cat >/dev/null
printf '{"env":"prod"}\\n200'
`,
      );
      chmodSync(stubCurl3, 0o755);
      const prodRes = runBash(
        RESET_SCRIPT,
        ["--host", "qa-desktop.open-artifacts-staging.app"],
        {
          ...process.env,
          PATH: `${binDir3}:${process.env.PATH ?? ""}`,
          OA_STAGING_ADMIN_TOKEN: secretToken,
        },
      );
      expect(prodRes.status).not.toBe(0);
      expect(prodRes.stderr).toContain("expected 'staging'");
    });
  });
});
