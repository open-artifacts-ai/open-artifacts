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
        // init-base collisions and golden VM protection
        [
          "init-base",
          "--image",
          "oa-clean-base",
          "--vm",
          "oa-clean-base",
          "--force",
          "--dry-run",
        ],
        ["init-base", "--vm", "oa-qa-golden", "--force", "--dry-run"],
        // init-golden refusing protected base VM target
        [
          "init-golden",
          "--base",
          "other-base",
          "--vm",
          "oa-clean-base",
          "--force",
          "--dry-run",
        ],
        // Protected clean MUST fail both with and without --force
        ["clean", "--vm", "oa-clean-base", "--dry-run"],
        ["clean", "--vm", "oa-qa-golden", "--dry-run"],
        ["clean", "--vm", "oa-clean-base", "--force", "--dry-run"],
        ["clean", "--vm", "oa-qa-golden", "--force", "--dry-run"],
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
      // Enforces -q, per-app vendor host+path allowlist, codesign verify, zip safety, and hdiutil cleanup trap.
      expect(provisionSrc).toContain("curl -q");
      expect(provisionSrc).toContain("validate_vendor_url");
      expect(provisionSrc).toContain("codesign --verify --deep --strict");
      expect(provisionSrc).toContain("CFBundleIdentifier");
      expect(provisionSrc).toContain("TeamIdentifier=");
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
      expect(errRes.stderr).toContain("error=redacted_error");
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

    it.each(["node", "python3"] as const)(
      "redacts arbitrary echoed secrets in error fields and fails closed on malformed 200 JSON or missing items array (%s)",
      (jsonTool) => {
        if (!hasBinary(jsonTool)) return;

        // 1. Echoed session value inside 403 error/code fields MUST be redacted.
        const binDir1 = makeTmp(`oa-qa-redact-${jsonTool}-`);
        const echoedSecret = "sid_echoed_value_never_print_777";
        writeFileSync(
          join(binDir1, "curl"),
          `#!/usr/bin/env bash
cat >/dev/null
printf '{"code":"%s","error":"%s"}\\n403' "${echoedSecret}" "${echoedSecret}"
`,
        );
        chmodSync(join(binDir1, "curl"), 0o755);

        const r1 = runBash(
          RESET_SCRIPT,
          ["--host", "qa-desktop.open-artifacts-staging.app"],
          {
            ...process.env,
            PATH: `${binDir1}:${process.env.PATH ?? ""}`,
            OA_STAGING_ADMIN_SESSION: "sid_real_caller_session",
            OA_QA_JSON_TOOL: jsonTool,
          },
        );
        expect(r1.status).not.toBe(0);
        expect(r1.stderr).toContain("code=redacted_error");
        expect(r1.stderr).toContain("error=redacted_error");
        expect(r1.stdout).not.toContain(echoedSecret);
        expect(r1.stderr).not.toContain(echoedSecret);

        // 2. Malformed 200 JSON on /installs fails closed without printing raw body.
        const binDir2 = makeTmp(`oa-qa-malformed-${jsonTool}-`);
        const rawHtml = "<html>RAW_GATEWAY_BODY_SECRET_888</html>";
        writeFileSync(
          join(binDir2, "curl"),
          `#!/usr/bin/env bash
cat >/dev/null
url=""
for a in "$@"; do case "$a" in https://*) url="$a" ;; esac; done
case "$url" in
  */me) printf '{"env":"staging","csrf":"csrf_ok"}\\n200' ;;
  *) printf '%s\\n200' "${rawHtml}" ;;
esac
`,
        );
        chmodSync(join(binDir2, "curl"), 0o755);

        const r2 = runBash(
          RESET_SCRIPT,
          ["--host", "qa-desktop.open-artifacts-staging.app"],
          {
            ...process.env,
            PATH: `${binDir2}:${process.env.PATH ?? ""}`,
            OA_STAGING_ADMIN_SESSION: "sid_real_caller_session",
            OA_QA_JSON_TOOL: jsonTool,
          },
        );
        expect(r2.status).not.toBe(0);
        expect(r2.stdout).not.toContain("already clean");
        expect(r2.stdout).not.toContain(rawHtml);
        expect(r2.stderr).not.toContain(rawHtml);

        // 3. Valid 200 JSON object missing `items` array ({}) fails closed (never reports already clean).
        const binDir3 = makeTmp(`oa-qa-noitems-${jsonTool}-`);
        writeFileSync(
          join(binDir3, "curl"),
          `#!/usr/bin/env bash
cat >/dev/null
url=""
for a in "$@"; do case "$a" in https://*) url="$a" ;; esac; done
case "$url" in
  */me) printf '{"env":"staging","csrf":"csrf_ok"}\\n200' ;;
  *) printf '{}\\n200' ;;
esac
`,
        );
        chmodSync(join(binDir3, "curl"), 0o755);

        const r3 = runBash(
          RESET_SCRIPT,
          ["--host", "qa-desktop.open-artifacts-staging.app"],
          {
            ...process.env,
            PATH: `${binDir3}:${process.env.PATH ?? ""}`,
            OA_STAGING_ADMIN_SESSION: "sid_real_caller_session",
            OA_QA_JSON_TOOL: jsonTool,
          },
        );
        expect(r3.status).not.toBe(0);
        expect(r3.stdout).not.toContain("already clean");
      },
    );
  });

  describe("R2 hardening regressions (#6065)", () => {
    it("refuses overwriting pre-existing files or symlinks in both guest collect-oa-diagnostics.sh and host --diagnostics-dir, and cleans up temp dirs on exit", () => {
      const work = makeTmp("oa-qa-r2-diag-");
      const outDir = join(work, "scripts");
      expect(
        runBash(TART_SCRIPT, ["render-scripts", "run", "--out-dir", outDir])
          .status,
      ).toBe(0);

      const diagSh = join(outDir, "collect-oa-diagnostics.sh");
      const existingFile = join(work, "existing.txt");
      writeFileSync(existingFile, "ORIGINAL_CONTENT");
      // Guest refuses truncating existing regular file.
      expect(runBash(diagSh, [existingFile]).status).not.toBe(0);
      expect(readFileSync(existingFile, "utf8")).toBe("ORIGINAL_CONTENT");

      // Guest refuses following symlink target.
      const guestSym = join(work, "guest-symlink.txt");
      symlinkSync(existingFile, guestSym);
      expect(runBash(diagSh, [guestSym]).status).not.toBe(0);
      expect(readFileSync(existingFile, "utf8")).toBe("ORIGINAL_CONTENT");

      // Host --diagnostics-dir refuses overwriting a precreated report symlink & cleans TMPDIR on exit!
      const stubBin = join(work, "bin");
      mkdirSync(stubBin);
      const fakeDmg = join(work, "Open-Artifacts-0.687.0-mac-arm64.dmg");
      writeFileSync(fakeDmg, "fake-dmg");
      const diagDir = join(work, "host-diags");
      mkdirSync(diagDir);
      const victimFile = join(work, "victim.txt");
      writeFileSync(victimFile, "VICTIM_UNTOUCHED");
      chmodSync(victimFile, 0o644);
      symlinkSync(
        victimFile,
        join(diagDir, "oa-diagnostics-20261228T000000Z.txt"),
      );

      const runTmp = join(work, "run-tmp");
      mkdirSync(runTmp);

      writeFileSync(
        join(stubBin, "uname"),
        `#!/usr/bin/env bash
case "\${1:-}" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo Darwin ;;
esac
`,
      );
      chmodSync(join(stubBin, "uname"), 0o755);

      writeFileSync(
        join(stubBin, "tart"),
        `#!/usr/bin/env bash
case "$1" in
  list) echo "oa-qa-golden" ;;
  clone|delete) exit 0 ;;
  run)
    for a in "$@"; do
      if [[ "$a" == --dir=oa-qa:* ]]; then
        shared="\${a#--dir=oa-qa:}"
        printf 'GUEST_REPORT_DATA\\n' > "\${shared}/oa-diagnostics-20261228T000000Z.txt"
      fi
    done
    exit 0
    ;;
esac
`,
      );
      chmodSync(join(stubBin, "tart"), 0o755);

      const res = runBash(
        TART_SCRIPT,
        ["run", "--dmg", fakeDmg, "--diagnostics-dir", diagDir],
        {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH ?? ""}`,
          TMPDIR: runTmp,
        },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("Refusing to overwrite");
      expect(readFileSync(victimFile, "utf8")).toBe("VICTIM_UNTOUCHED");
      expect(statSync(victimFile).mode & 0o777).toBe(0o644);
      // Temp staging dir MUST be removed on EXIT!
      expect(readdirSync(runTmp)).toEqual([]);
    });

    it("preserves previous golden VM via backup+restore if tart rename fails during init-golden promotion, and cleans up temp dirs on exit", () => {
      const work = makeTmp("oa-qa-r2-golden-rollback-");
      const stubBin = join(work, "bin");
      const runTmp = join(work, "tmp");
      const tartLog = join(work, "tart.log");
      mkdirSync(stubBin);
      mkdirSync(runTmp);

      writeFileSync(
        join(stubBin, "uname"),
        `#!/usr/bin/env bash
case "\${1:-}" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo Darwin ;;
esac
`,
      );
      chmodSync(join(stubBin, "uname"), 0o755);

      writeFileSync(
        join(stubBin, "tart"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${tartLog}"
case "$1" in
  list)
    printf 'oa-clean-base\\noa-qa-golden\\n'
    ;;
  clone|delete)
    exit 0
    ;;
  run)
    for a in "$@"; do
      if [[ "$a" == --dir=oa-qa:* ]]; then
        shared="\${a#--dir=oa-qa:}"
        printf 'PASSED 20261228T000000Z\\n' > "\${shared}/golden-verified.ok"
      fi
    done
    exit 0
    ;;
  rename)
    # Fail promotion of staging -> golden so rollback must restore backup -> golden!
    if [[ "$2" == "oa-qa-golden-staging" && "$3" == "oa-qa-golden" ]]; then
      exit 1
    fi
    exit 0
    ;;
esac
`,
      );
      chmodSync(join(stubBin, "tart"), 0o755);

      const res = runBash(TART_SCRIPT, ["init-golden", "--force"], {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmp,
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("restored previous golden VM");

      const ops = readFileSync(tartLog, "utf8").trim().split("\n");
      const backupMove = ops.find((l) =>
        /^rename oa-qa-golden oa-qa-golden-backup-\d+$/.test(l),
      );
      expect(backupMove).toBeDefined();
      const backupName = backupMove?.split(" ")[2] ?? "";
      expect(ops).toContain("rename oa-qa-golden-staging oa-qa-golden");
      expect(ops).toContain(`rename ${backupName} oa-qa-golden`);
      // Must NEVER have deleted oa-qa-golden or its backup!
      expect(ops).not.toContain("delete oa-qa-golden");
      expect(ops).not.toContain(`delete ${backupName}`);
      // Temp staging dir cleaned on error exit!
      expect(readdirSync(runTmp)).toEqual([]);
    });

    it("rejects arbitrary storage.googleapis.com buckets, rejects symlinked ZIP with 5000 regular files (no SIGPIPE fail-open), and preserves existing app on failed verification", () => {
      const work = makeTmp("oa-qa-r2-installer-");
      const outDir = join(work, "golden");
      expect(
        runBash(TART_SCRIPT, ["render-scripts", "golden", "--out-dir", outDir])
          .status,
      ).toBe(0);

      const provisionSrc = readFileSync(
        join(outDir, "provision-golden-apps.sh"),
        "utf8",
      );
      // Extract function definitions (everything up to ensure_path_in_zshrc call at bottom) into a sourceable helper.
      const cutIdx = provisionSrc.indexOf("\nensure_path_in_zshrc\n");
      expect(cutIdx).toBeGreaterThan(0);
      const funcsFile = join(work, "funcs.sh");
      writeFileSync(funcsFile, provisionSrc.slice(0, cutIdx));

      // 1. Strict per-app vendor host + path-prefix allowlist checks.
      const vendorCheck = spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
source "${funcsFile}"
validate_vendor_url "claude-desktop" "https://storage.googleapis.com/osprey-downloads-c02f6a0d-347c-492b-a752-3e0651722e97/Claude.dmg"
! validate_vendor_url "claude-desktop" "https://storage.googleapis.com/attacker-bucket/Claude.dmg"
! validate_vendor_url "antigravity" "https://storage.googleapis.com/anything/Antigravity.dmg"
! validate_vendor_url "cursor" "https://cursor.com/evil/Cursor.dmg"
echo "VENDOR_OK"`,
        ],
        { encoding: "utf8" },
      );
      expect(vendorCheck.status, vendorCheck.stderr).toBe(0);
      expect(vendorCheck.stdout).toContain("VENDOR_OK");

      // 2. ZIP symlink check with 1 symlink + 5000 regular files MUST fail closed (no SIGPIPE fail-open).
      if (hasBinary("python3") && hasBinary("unzip")) {
        const evilZip = join(work, "symlink-5000.zip");
        const cleanZip = join(work, "clean.zip");
        const mkZips = spawnSync(
          "python3",
          [
            "-c",
            `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    info = zipfile.ZipInfo("evil_link")
    info.create_system = 3
    info.external_attr = 0o120777 << 16
    z.writestr(info, "/etc/passwd")
    for i in range(5000):
        z.writestr(f"dir/file_{i:04d}.txt", "ok")
with zipfile.ZipFile(sys.argv[2], "w") as z:
    z.writestr("App.app/Contents/Info.plist", "ok")
`,
            evilZip,
            cleanZip,
          ],
          { encoding: "utf8" },
        );
        expect(mkZips.status, mkZips.stderr).toBe(0);

        const zipCheck = spawnSync(
          "bash",
          [
            "-c",
            `set -euo pipefail
source "${funcsFile}"
validate_zip_safe "${cleanZip}"
if validate_zip_safe "${evilZip}"; then
  echo "FAIL_OPEN"
  exit 1
fi
echo "ZIP_SAFE_OK"`,
          ],
          { encoding: "utf8" },
        );
        expect(zipCheck.status, zipCheck.stderr).toBe(0);
        expect(zipCheck.stdout).toContain("ZIP_SAFE_OK");
      }

      // 3. install_verified_app_bundle verifies candidate in staging dir BEFORE touching existing installed app!
      const fakeHome = join(work, "home");
      const existingApp = join(fakeHome, "Applications/Claude.app");
      mkdirSync(join(existingApp, "Contents"), { recursive: true });
      writeFileSync(
        join(existingApp, "Contents/marker.txt"),
        "EXISTING_GOOD_APP",
      );

      const candidateApp = join(work, "cand/Claude.app");
      mkdirSync(join(candidateApp, "Contents"), { recursive: true });
      writeFileSync(join(candidateApp, "Contents/Info.plist"), "stub");

      const stubBin = join(work, "stub-bin");
      mkdirSync(stubBin);
      writeFileSync(
        join(stubBin, "ditto"),
        `#!/usr/bin/env bash
cp -R "$1" "$2"
`,
      );
      writeFileSync(
        join(stubBin, "defaults"),
        `#!/usr/bin/env bash
echo "com.evil.imposter"
`,
      );
      chmodSync(join(stubBin, "ditto"), 0o755);
      chmodSync(join(stubBin, "defaults"), 0o755);

      const swapCheck = spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
export HOME="${fakeHome}"
export PATH="${stubBin}:$PATH"
source "${funcsFile}"
if install_verified_app_bundle "claude-desktop" "Claude.app" "com.anthropic.claudefordesktop" "Q6L2SF6Y3G" "${candidateApp}" "https://claude.com/download"; then
  exit 1
fi
echo "SWAP_SAFE_OK"`,
        ],
        { encoding: "utf8" },
      );
      expect(swapCheck.status, swapCheck.stderr).toBe(0);
      expect(swapCheck.stdout).toContain("SWAP_SAFE_OK");
      expect(
        readFileSync(join(existingApp, "Contents/marker.txt"), "utf8"),
      ).toBe("EXISTING_GOOD_APP");
    });

    it("parses mixed-case Location headers with POSIX-portable awk (including mawk) and cleans up header/download temp files on rejected redirect", () => {
      const work = makeTmp("oa-qa-r2-awk-");
      const hdrFile = join(work, "hdr.txt");
      const expectedLoc =
        "https://Objects.GitHubUserContent.com/CaseSensitive/Open-Artifacts.dmg?Sig=AbC123";
      writeFileSync(
        hdrFile,
        `HTTP/2 302 \r\nContent-Type: text/plain\r\nLocation: ${expectedLoc}\r\n\r\n`,
      );

      // Verify zero GNU `IGNORECASE` remains in tart-desktop-staging.sh!
      expect(readFileSync(TART_SCRIPT, "utf8")).not.toContain("IGNORECASE");

      const awkCmd =
        'tolower($0) ~ /^location:[[:space:]]*/ { sub(/^[^:]+:[[:space:]]*/, ""); sub(/\\r$/, ""); val = $0; found = 1 } END { if (found) print val }';
      for (const awkBin of ["awk", "mawk"]) {
        if (!hasBinary(awkBin) && awkBin !== "awk") continue;
        const out = spawnSync(awkBin, [awkCmd, hdrFile], { encoding: "utf8" });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout.trim()).toBe(expectedLoc);
      }

      // Exercise --fetch-latest failing on an untrusted mixed-case Location redirect & verify TMPDIR is clean on EXIT!
      const stubBin = join(work, "bin");
      const runTmp = join(work, "tmp");
      mkdirSync(stubBin);
      mkdirSync(runTmp);

      writeFileSync(
        join(stubBin, "uname"),
        `#!/usr/bin/env bash
case "\${1:-}" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo Darwin ;;
esac
`,
      );
      writeFileSync(
        join(stubBin, "tart"),
        `#!/usr/bin/env bash
case "$1" in
  list) echo "oa-qa-golden" ;;
  *) exit 0 ;;
esac
`,
      );
      writeFileSync(
        join(stubBin, "curl"),
        `#!/usr/bin/env bash
hdr=""
out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -H|-w|--proto|--max-redirs|--connect-timeout|--max-time) shift 2 ;;
    *) shift ;;
  esac
done
printf 'HTTP/2 302\\r\\nLocation: https://Evil.Attacker.Example/Open-Artifacts.dmg\\r\\n\\r\\n' > "$hdr"
: > "$out"
printf '302'
`,
      );
      chmodSync(join(stubBin, "uname"), 0o755);
      chmodSync(join(stubBin, "tart"), 0o755);
      chmodSync(join(stubBin, "curl"), 0o755);

      const res = runBash(TART_SCRIPT, ["run", "--fetch-latest"], {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmp,
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("Refusing untrusted release host");
      // ZERO leaked oa-qa-run-stage.*, oa-qa-dl.*, or oa-qa-hdr.* temp files/dirs on error EXIT!
      expect(readdirSync(runTmp)).toEqual([]);
    });

    it("stages on destination volume before atomic mv swap, rejects codesign suffix/substring spoofing & non-zero codesign -dv, and reports surviving backup VM on double promotion+restore failure", () => {
      const work = makeTmp("oa-qa-r3-");
      const outDir = join(work, "golden");
      expect(
        runBash(TART_SCRIPT, ["render-scripts", "golden", "--out-dir", outDir])
          .status,
      ).toBe(0);

      const provisionSrc = readFileSync(
        join(outDir, "provision-golden-apps.sh"),
        "utf8",
      );
      const cutIdx = provisionSrc.indexOf("\nensure_path_in_zshrc\n");
      expect(cutIdx).toBeGreaterThan(0);
      const funcsFile = join(work, "funcs.sh");
      writeFileSync(funcsFile, provisionSrc.slice(0, cutIdx));

      // 1. Live app stays completely untouched if destination-volume ditto staging fails/is interrupted.
      const fakeHome1 = join(work, "home1");
      const liveApp1 = join(fakeHome1, "Applications/Claude.app");
      mkdirSync(join(liveApp1, "Contents"), { recursive: true });
      writeFileSync(join(liveApp1, "Contents/marker.txt"), "LIVE_APP_INTACT");

      const candApp = join(work, "cand/Claude.app");
      mkdirSync(join(candApp, "Contents"), { recursive: true });
      writeFileSync(join(candApp, "Contents/Info.plist"), "stub");

      const binFailDitto = join(work, "bin-fail-ditto");
      mkdirSync(binFailDitto);
      writeFileSync(
        join(binFailDitto, "ditto"),
        `#!/usr/bin/env bash
mkdir -p "$2"
exit 1
`,
      );
      chmodSync(join(binFailDitto, "ditto"), 0o755);

      const failDitto = spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
export HOME="${fakeHome1}"
export PATH="${binFailDitto}:$PATH"
source "${funcsFile}"
if install_verified_app_bundle "claude-desktop" "Claude.app" "com.anthropic.claudefordesktop" "Q6L2SF6Y3G" "${candApp}" "https://claude.com/download"; then
  exit 1
fi
echo "DITTO_FAIL_SAFE"`,
        ],
        { encoding: "utf8" },
      );
      expect(failDitto.status, failDitto.stderr).toBe(0);
      expect(failDitto.stdout).toContain("DITTO_FAIL_SAFE");
      expect(readFileSync(join(liveApp1, "Contents/marker.txt"), "utf8")).toBe(
        "LIVE_APP_INTACT",
      );
      // Sibling staging dir was cleaned up on failure!
      expect(
        readdirSync(join(fakeHome1, "Applications")).filter((n) =>
          n.includes(".oa-stage."),
        ),
      ).toEqual([]);

      // 2. codesign -dv exact full-line checks reject `.other` Identifier suffix, TeamIdentifier spoof inside Authority=, and non-zero exit!
      const codesignCases = [
        {
          name: "suffix-spoof",
          exitCode: 0,
          output: [
            "Identifier=com.anthropic.claudefordesktop.other",
            "Authority=Developer ID Application: Anthropic, PBC (Q6L2SF6Y3G)",
            "TeamIdentifier=Q6L2SF6Y3G",
          ].join("\n"),
        },
        {
          name: "team-in-authority-spoof",
          exitCode: 0,
          output: [
            "Identifier=com.anthropic.claudefordesktop",
            "Authority=Developer ID Application: Evil TeamIdentifier=Q6L2SF6Y3G",
            "TeamIdentifier=OTHER12345",
          ].join("\n"),
        },
        {
          name: "dv-nonzero-exit",
          exitCode: 1,
          output: [
            "Identifier=com.anthropic.claudefordesktop",
            "Authority=Developer ID Application: Anthropic, PBC (Q6L2SF6Y3G)",
            "TeamIdentifier=Q6L2SF6Y3G",
          ].join("\n"),
        },
      ];

      for (const tc of codesignCases) {
        const fakeHome = join(work, `home-${tc.name}`);
        const liveApp = join(fakeHome, "Applications/Claude.app");
        mkdirSync(join(liveApp, "Contents"), { recursive: true });
        writeFileSync(join(liveApp, "Contents/marker.txt"), "LIVE_UNTOUCHED");

        const binDir = join(work, `bin-${tc.name}`);
        mkdirSync(binDir);
        writeFileSync(
          join(binDir, "ditto"),
          `#!/usr/bin/env bash
cp -R "$1" "$2"
`,
        );
        writeFileSync(
          join(binDir, "defaults"),
          `#!/usr/bin/env bash
echo "com.anthropic.claudefordesktop"
`,
        );
        writeFileSync(
          join(binDir, "codesign"),
          `#!/usr/bin/env bash
if [[ "$1" == "--verify" ]]; then
  exit 0
fi
cat <<'CS_EOF' >&2
${tc.output}
CS_EOF
exit ${tc.exitCode}
`,
        );
        chmodSync(join(binDir, "ditto"), 0o755);
        chmodSync(join(binDir, "defaults"), 0o755);
        chmodSync(join(binDir, "codesign"), 0o755);

        const res = spawnSync(
          "bash",
          [
            "-c",
            `set -euo pipefail
export HOME="${fakeHome}"
export PATH="${binDir}:$PATH"
source "${funcsFile}"
if install_verified_app_bundle "claude-desktop" "Claude.app" "com.anthropic.claudefordesktop" "Q6L2SF6Y3G" "${candApp}" "https://claude.com/download"; then
  exit 1
fi
echo "REJECTED_${tc.name}"`,
          ],
          { encoding: "utf8" },
        );
        expect(res.status, `${tc.name}: ${res.stderr}`).toBe(0);
        expect(res.stdout).toContain(`REJECTED_${tc.name}`);
        expect(readFileSync(join(liveApp, "Contents/marker.txt"), "utf8")).toBe(
          "LIVE_UNTOUCHED",
        );
      }

      // 3. Double failure in init-golden promotion (promotion rename AND restore rename both fail) reports restore failure and names surviving backup VM!
      const stubBin = join(work, "bin-double-fail");
      const runTmp = join(work, "tmp-double-fail");
      mkdirSync(stubBin);
      mkdirSync(runTmp);

      writeFileSync(
        join(stubBin, "uname"),
        `#!/usr/bin/env bash
case "\${1:-}" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo Darwin ;;
esac
`,
      );
      writeFileSync(
        join(stubBin, "tart"),
        `#!/usr/bin/env bash
case "$1" in
  list)
    printf 'oa-clean-base\\noa-qa-golden\\n'
    ;;
  clone|delete)
    exit 0
    ;;
  run)
    for a in "$@"; do
      if [[ "$a" == --dir=oa-qa:* ]]; then
        shared="\${a#--dir=oa-qa:}"
        printf 'PASSED 20261228T000000Z\\n' > "\${shared}/golden-verified.ok"
      fi
    done
    exit 0
    ;;
  rename)
    # Allow initial backup rename; fail BOTH promotion rename and restore rename!
    if [[ "$2" == "oa-qa-golden" && "$3" == oa-qa-golden-backup-* ]]; then
      exit 0
    fi
    exit 1
    ;;
esac
`,
      );
      chmodSync(join(stubBin, "uname"), 0o755);
      chmodSync(join(stubBin, "tart"), 0o755);

      const doubleFail = runBash(TART_SCRIPT, ["init-golden", "--force"], {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        TMPDIR: runTmp,
      });
      expect(doubleFail.status).not.toBe(0);
      expect(doubleFail.stderr).toContain(
        "failed to restore previous golden VM",
      );
      expect(doubleFail.stderr).toMatch(
        /surviving backup VM is 'oa-qa-golden-backup-\d+'/,
      );
      expect(readdirSync(runTmp)).toEqual([]);
    });

    it("restores pending app backup on SIGTERM between swap moves and names surviving backup path on double swap+restore failure", () => {
      const work = makeTmp("oa-qa-r4-swap-");
      const outDir = join(work, "golden");
      expect(
        runBash(TART_SCRIPT, ["render-scripts", "golden", "--out-dir", outDir])
          .status,
      ).toBe(0);

      const provisionSrc = readFileSync(
        join(outDir, "provision-golden-apps.sh"),
        "utf8",
      );
      const cutIdx = provisionSrc.indexOf("\nensure_path_in_zshrc\n");
      expect(cutIdx).toBeGreaterThan(0);
      const funcsFile = join(work, "funcs.sh");
      writeFileSync(funcsFile, provisionSrc.slice(0, cutIdx));

      const candApp = join(work, "cand/Claude.app");
      mkdirSync(join(candApp, "Contents"), { recursive: true });
      writeFileSync(join(candApp, "Contents/Info.plist"), "stub");
      writeFileSync(join(candApp, "Contents/marker.txt"), "NEW_CANDIDATE");

      const realMv = spawnSync("which", ["mv"], {
        encoding: "utf8",
      }).stdout.trim();

      const makeVerifyStubs = (binDir: string) => {
        mkdirSync(binDir, { recursive: true });
        writeFileSync(
          join(binDir, "ditto"),
          `#!/usr/bin/env bash
cp -R "$1" "$2"
`,
        );
        writeFileSync(
          join(binDir, "defaults"),
          `#!/usr/bin/env bash
echo "com.anthropic.claudefordesktop"
`,
        );
        writeFileSync(
          join(binDir, "codesign"),
          `#!/usr/bin/env bash
if [[ "$1" == "--verify" ]]; then exit 0; fi
cat <<'CS_EOF' >&2
Identifier=com.anthropic.claudefordesktop
Authority=Developer ID Application: Anthropic, PBC (Q6L2SF6Y3G)
TeamIdentifier=Q6L2SF6Y3G
CS_EOF
exit 0
`,
        );
        writeFileSync(
          join(binDir, "xattr"),
          `#!/usr/bin/env bash
exit 0
`,
        );
        for (const name of ["ditto", "defaults", "codesign", "xattr"]) {
          chmodSync(join(binDir, name), 0o755);
        }
      };

      // 1. SIGTERM firing right between first mv (dest -> backup) and second mv (staged -> dest)
      // MUST restore dest from backup and leave zero .oa-backup.* or .oa-stage.* debris!
      const fakeHomeTerm = join(work, "home-sigterm");
      const liveAppTerm = join(fakeHomeTerm, "Applications/Claude.app");
      mkdirSync(join(liveAppTerm, "Contents"), { recursive: true });
      writeFileSync(join(liveAppTerm, "Contents/marker.txt"), "ORIGINAL_LIVE");

      const binTerm = join(work, "bin-sigterm");
      makeVerifyStubs(binTerm);
      writeFileSync(
        join(binTerm, "mv"),
        `#!/usr/bin/env bash
# On the second mv (staged -> dest), send SIGTERM to parent bash before moving!
if [[ "$1" == *.oa-stage.* ]]; then
  kill -TERM "$PPID"
  exit 143
fi
exec "${realMv}" "$@"
`,
      );
      chmodSync(join(binTerm, "mv"), 0o755);

      const termRes = spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
export HOME="${fakeHomeTerm}"
export PATH="${binTerm}:$PATH"
source "${funcsFile}"
install_verified_app_bundle "claude-desktop" "Claude.app" "com.anthropic.claudefordesktop" "Q6L2SF6Y3G" "${candApp}" "https://claude.com/download"`,
        ],
        { encoding: "utf8" },
      );
      expect(termRes.status !== 0 || termRes.signal === "SIGTERM").toBe(true);
      expect(
        readFileSync(join(liveAppTerm, "Contents/marker.txt"), "utf8"),
      ).toBe("ORIGINAL_LIVE");
      const leftoverTerm = readdirSync(
        join(fakeHomeTerm, "Applications"),
      ).filter((n) => n.includes(".oa-backup.") || n.includes(".oa-stage."));
      expect(leftoverTerm).toEqual([]);

      // 2. Both second mv (staged -> dest) AND restore mv (backup -> dest) failing
      // MUST report restore failure and explicitly name the surviving .oa-backup.* path!
      const fakeHomeDbl = join(work, "home-double-fail");
      const liveAppDbl = join(fakeHomeDbl, "Applications/Claude.app");
      mkdirSync(join(liveAppDbl, "Contents"), { recursive: true });
      writeFileSync(join(liveAppDbl, "Contents/marker.txt"), "ORIGINAL_BACKUP");

      const binDbl = join(work, "bin-double-fail");
      makeVerifyStubs(binDbl);
      writeFileSync(
        join(binDbl, "mv"),
        `#!/usr/bin/env bash
if [[ "$1" == *.oa-stage.* || "$1" == *.oa-backup.* ]]; then
  exit 1
fi
exec "${realMv}" "$@"
`,
      );
      chmodSync(join(binDbl, "mv"), 0o755);

      const dblRes = spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
export HOME="${fakeHomeDbl}"
export PATH="${binDbl}:$PATH"
source "${funcsFile}"
if install_verified_app_bundle "claude-desktop" "Claude.app" "com.anthropic.claudefordesktop" "Q6L2SF6Y3G" "${candApp}" "https://claude.com/download"; then
  exit 1
fi
echo "DOUBLE_FAIL_REPORTED"`,
        ],
        { encoding: "utf8" },
      );
      expect(dblRes.status, dblRes.stderr).toBe(0);
      expect(dblRes.stdout).toContain("DOUBLE_FAIL_REPORTED");
      expect(dblRes.stderr).toContain("failed to restore previous app");
      expect(dblRes.stderr).toMatch(
        /surviving backup is '.*\.Claude\.app\.oa-backup\.\d+'/,
      );
    });

    it("tart_vm_exists does not fail with SIGPIPE under pipefail when tart list -q emits many lines after a match", () => {
      const work = makeTmp("oa-qa-pipefail-grep-q-");
      const scriptSrc = readFileSync(TART_SCRIPT, "utf8");
      const cutIdx = scriptSrc.indexOf("\nif [[ $# -eq 0 ]]; then\n");
      expect(cutIdx).toBeGreaterThan(0);
      const funcsFile = join(work, "tart-funcs.sh");
      writeFileSync(funcsFile, scriptSrc.slice(0, cutIdx));

      const stubBin = join(work, "bin");
      mkdirSync(stubBin, { recursive: true });
      writeFileSync(
        join(stubBin, "tart"),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "list" && "\${2:-}" == "-q" ]]; then
  case "\${TART_STUB_MODE:-large}" in
    large)
      printf 'oa-clean-base\\n'
      # Emit >128 KiB after the matched line via exec so an early-exiting
      # \`| grep -Fxq\` reliably delivers SIGPIPE (exit 141) under \`set -o pipefail\`.
      exec seq -f 'oa-other-vm-%05g' 1 10000
      ;;
    empty)
      exit 0
      ;;
    fail)
      printf 'oa-clean-base\\n'
      exit 1
      ;;
  esac
fi
exit 1
`,
      );
      chmodSync(join(stubBin, "tart"), 0o755);

      const res = spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
export PATH="${stubBin}:$PATH"
source "${funcsFile}"

TART_STUB_MODE=large tart_vm_exists "oa-clean-base"
echo "LARGE_MATCH_OK"

if TART_STUB_MODE=large tart_vm_exists "oa-clean-base-extra"; then
  echo "UNEXPECTED_SUBSTRING_MATCH" >&2
  exit 1
fi
echo "EXACT_MATCH_OK"

if TART_STUB_MODE=empty tart_vm_exists ""; then
  echo "UNEXPECTED_EMPTY_MATCH" >&2
  exit 1
fi
echo "EMPTY_VM_REJECTED"

if TART_STUB_MODE=fail tart_vm_exists "oa-clean-base"; then
  echo "UNEXPECTED_FAIL_MATCH" >&2
  exit 1
fi
echo "TART_ERROR_PROPAGATED"
`,
        ],
        { encoding: "utf8" },
      );

      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain("LARGE_MATCH_OK");
      expect(res.stdout).toContain("EXACT_MATCH_OK");
      expect(res.stdout).toContain("EMPTY_VM_REJECTED");
      expect(res.stdout).toContain("TART_ERROR_PROPAGATED");
    });
  });
});
