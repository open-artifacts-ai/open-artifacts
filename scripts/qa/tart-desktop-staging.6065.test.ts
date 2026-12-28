import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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

function hasShellcheck(): boolean {
  const res = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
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
    if (hasShellcheck()) {
      const sc = spawnSync("shellcheck", [TART_SCRIPT, RESET_SCRIPT], {
        encoding: "utf8",
      });
      expect(sc.status, `${sc.stdout}\n${sc.stderr}`).toBe(0);
    }
  });

  describe("tart-desktop-staging.sh", () => {
    it("prints usage for --help and handles init-base, snapshot, and clean dry-runs", () => {
      const help = runBash(TART_SCRIPT, ["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("init-base");
      expect(help.stdout).toContain("init-golden");
      expect(help.stdout).toContain("snapshot");
      expect(help.stdout).toContain("clean");

      const base = runBash(TART_SCRIPT, ["init-base", "--dry-run"]);
      expect(base.status).toBe(0);
      expect(base.stdout).toContain(
        "tart clone ghcr.io/cirruslabs/macos-sequoia-vanilla:latest oa-clean-base",
      );

      const snap = runBash(TART_SCRIPT, [
        "snapshot",
        "clt-repro_01.a",
        "--dry-run",
      ]);
      expect(snap.status).toBe(0);
      expect(snap.stdout).toContain(
        "tart clone oa-qa-run oa-repro-clt-repro_01.a",
      );

      const clean = runBash(TART_SCRIPT, ["clean", "--dry-run"]);
      expect(clean.status).toBe(0);
      expect(clean.stdout).toContain("tart delete oa-qa-run");

      // Refuses deleting protected base/golden VMs without --force.
      for (const protectedVm of ["oa-clean-base", "oa-qa-golden"]) {
        const res = runBash(TART_SCRIPT, [
          "clean",
          "--vm",
          protectedVm,
          "--dry-run",
        ]);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain("protected VM");
      }
    });

    it("rejects invalid snapshot names and unsafe VM names", () => {
      for (const badName of [
        "../evil",
        "a..b",
        ".leading",
        "has space",
        "bad;id",
        "$(whoami)",
        "a".repeat(65),
      ]) {
        const res = runBash(TART_SCRIPT, ["snapshot", badName, "--dry-run"]);
        expect(res.status, `expected rejection for '${badName}'`).not.toBe(0);
      }
    });

    it("supports init-golden --dry-run with all 9 apps, --apps subset, --skip-apps, and validates generated VM scripts (zero brew/homebrew, CLT-absent assertion)", () => {
      const defaultStage = makeTmp("oa-qa-golden-default-");
      const def = runBash(TART_SCRIPT, [
        "init-golden",
        "--dry-run",
        "--stage-dir",
        defaultStage,
      ]);
      expect(def.status, def.stderr).toBe(0);
      expect(def.stdout).toContain("Selected apps (9):");

      const provisionPath = join(defaultStage, "provision-golden-apps.sh");
      const verifyPath = join(defaultStage, "verify-golden-clean.sh");
      expect(existsSync(provisionPath)).toBe(true);
      expect(existsSync(verifyPath)).toBe(true);

      // Generated scripts must be syntactically valid bash (and shellcheck-clean).
      expect(
        spawnSync("bash", ["-n", provisionPath], { encoding: "utf8" }).status,
      ).toBe(0);
      expect(
        spawnSync("bash", ["-n", verifyPath], { encoding: "utf8" }).status,
      ).toBe(0);
      if (hasShellcheck()) {
        const sc = spawnSync("shellcheck", [provisionPath, verifyPath], {
          encoding: "utf8",
        });
        expect(sc.status, `${sc.stdout}\n${sc.stderr}`).toBe(0);
      }

      const provisionSrc = readFileSync(provisionPath, "utf8");
      // ZERO Homebrew / brew invocations in the VM provisioning script.
      expect(provisionSrc).not.toMatch(/\bbrew\b/i);
      expect(provisionSrc).not.toMatch(/homebrew/i);
      // Must assert xcode-select -p fails AND /Library/Developer/CommandLineTools absent.
      expect(provisionSrc).toContain("xcode-select -p");
      expect(provisionSrc).toContain("/Library/Developer/CommandLineTools");
      expect(provisionSrc).not.toContain("xcode-select --install");
      expect(provisionSrc).not.toContain("/usr/bin/git");
      // Must use standalone Node.js arm64 tarball (not Homebrew).
      expect(provisionSrc).toContain("darwin-arm64.tar.gz");
      expect(provisionSrc).toContain("SHASUMS256.txt");
      // Contains all 9 supported apps.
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

      const verifySrc = readFileSync(verifyPath, "utf8");
      expect(verifySrc).toContain("xcode-select -p");
      expect(verifySrc).toContain("/Library/Developer/CommandLineTools");
      expect(verifySrc).toContain("Open Artifacts.app");
      expect(verifySrc).toContain(".oa-bus");

      // Subset via --apps
      const subsetStage = makeTmp("oa-qa-golden-subset-");
      const subset = runBash(TART_SCRIPT, [
        "init-golden",
        "--dry-run",
        "--apps",
        "antigravity,claude-desktop,chatgpt,claude-code",
        "--stage-dir",
        subsetStage,
      ]);
      expect(subset.status, subset.stderr).toBe(0);
      expect(subset.stdout).toContain("Selected apps (4):");
      const subsetProvision = readFileSync(
        join(subsetStage, "provision-golden-apps.sh"),
        "utf8",
      );
      expect(subsetProvision).toContain(
        'SELECTED_APPS_CSV="antigravity,claude-desktop,chatgpt,claude-code"',
      );

      // --skip-apps omits provision-golden-apps.sh while keeping verify-golden-clean.sh
      const skipStage = makeTmp("oa-qa-golden-skip-");
      const skipped = runBash(TART_SCRIPT, [
        "init-golden",
        "--dry-run",
        "--skip-apps",
        "--stage-dir",
        skipStage,
      ]);
      expect(skipped.status, skipped.stderr).toBe(0);
      expect(existsSync(join(skipStage, "provision-golden-apps.sh"))).toBe(
        false,
      );
      expect(existsSync(join(skipStage, "verify-golden-clean.sh"))).toBe(true);

      // Invalid --apps & conflicting flags fail hard.
      for (const badArgs of [
        ["init-golden", "--dry-run", "--apps", "homebrew"],
        ["init-golden", "--dry-run", "--apps", "antigravity,unknown-app"],
        ["init-golden", "--dry-run", "--apps", "antigravity;id"],
        ["init-golden", "--dry-run", "--apps", "vscode,vscode"],
        ["init-golden", "--dry-run", "--apps", ""],
        ["init-golden", "--dry-run", "--skip-apps", "--apps", "vscode"],
      ]) {
        const bad = runBash(TART_SCRIPT, badArgs);
        expect(bad.status, `expected error for ${badArgs.join(" ")}`).not.toBe(
          0,
        );
      }
    });

    it("stages staging launcher + CLT-safe diagnostic collector in run --dry-run and rejects non-staging hosts or invalid DMG paths", () => {
      const workDir = makeTmp("oa-qa-run-");
      const fakeDmg = join(workDir, "Open-Artifacts-0.687.0-mac-arm64.dmg");
      writeFileSync(fakeDmg, "fake-dmg-content");
      const stageDir = join(workDir, "stage");

      const runRes = runBash(TART_SCRIPT, [
        "run",
        "--dmg",
        fakeDmg,
        "--staging-host",
        "qa-desktop.open-artifacts-staging.app",
        "--reset-staging",
        "--stage-dir",
        stageDir,
        "--dry-run",
      ]);
      expect(runRes.status, runRes.stderr).toBe(0);
      expect(runRes.stdout).toContain(
        "Target host validated: qa-desktop.open-artifacts-staging.app",
      );
      expect(runRes.stdout).toContain("tart clone oa-qa-golden oa-qa-run");

      const launcherSh = join(stageDir, "launch-oa-staging.sh");
      const launcherCmd = join(stageDir, "launch-oa-staging.command");
      const diagSh = join(stageDir, "collect-oa-diagnostics.sh");
      expect(existsSync(launcherSh)).toBe(true);
      expect(existsSync(launcherCmd)).toBe(true);
      expect(existsSync(diagSh)).toBe(true);

      // Syntax & shellcheck on generated run scripts.
      for (const gen of [launcherSh, launcherCmd, diagSh]) {
        expect(
          spawnSync("bash", ["-n", gen], { encoding: "utf8" }).status,
        ).toBe(0);
      }
      if (hasShellcheck()) {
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

      // Generated VM diagnostic collector MUST NOT invoke /usr/bin/git or xcode-select!
      const diagSrc = readFileSync(diagSh, "utf8");
      expect(diagSrc).not.toContain("/usr/bin/git");
      expect(diagSrc).not.toContain("xcode-select");
      expect(diagSrc).toContain("/Library/Developer/CommandLineTools");
      expect(diagSrc).toContain("/var/db/xcode_select_link");

      // Exercise diagnostic collector redaction on a fake HOME with secrets!
      const fakeHome = makeTmp("oa-qa-diag-home-");
      const busDir = join(fakeHome, ".oa-bus");
      execFileSync("mkdir", ["-p", busDir]);
      writeFileSync(
        join(busDir, "config.json"),
        JSON.stringify({
          machine_token: "oat_super_secret_token_value_12345",
          authorization: "Bearer eyJsecretjwtpayload",
        }),
      );
      const diagOut = join(workDir, "diag-output.txt");
      const diagExec = runBash(diagSh, [diagOut], {
        ...process.env,
        HOME: fakeHome,
      });
      expect(diagExec.status, diagExec.stderr).toBe(0);
      const diagReport = readFileSync(diagOut, "utf8");
      expect(diagReport).not.toContain("oat_super_secret_token_value_12345");
      expect(diagReport).not.toContain("eyJsecretjwtpayload");
      expect(diagReport).toContain("<REDACTED>");

      // --fetch-latest --dry-run succeeds.
      const fetchDry = runBash(TART_SCRIPT, [
        "run",
        "--fetch-latest",
        "--dry-run",
      ]);
      expect(fetchDry.status, fetchDry.stderr).toBe(0);
      expect(fetchDry.stdout).toContain("desktop-release.json");

      // Reject missing dmg, non-.dmg file, mutually exclusive flags, and non-staging hosts.
      const notDmg = join(workDir, "installer.zip");
      writeFileSync(notDmg, "zip");
      for (const badArgs of [
        ["run", "--dry-run"],
        ["run", "--dmg", join(workDir, "missing.dmg"), "--dry-run"],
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
        [
          "run",
          "--dmg",
          fakeDmg,
          "--staging-host",
          "qa.open-artifacts-staging.app;id",
          "--dry-run",
        ],
      ]) {
        const res = runBash(TART_SCRIPT, badArgs);
        expect(res.status, `expected error for ${badArgs.join(" ")}`).not.toBe(
          0,
        );
      }
    });
  });

  describe("reset-staging-qa.sh", () => {
    it("supports --help and --dry-run on valid staging QA hosts", () => {
      const help = runBash(RESET_SCRIPT, ["--help"]);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("OA_STAGING_ADMIN_TOKEN");
      expect(help.stdout).toContain("OA_STAGING_ADMIN_SESSION");

      const dry = runBash(RESET_SCRIPT, [
        "--host",
        "qa-desktop.open-artifacts-staging.app",
        "--dry-run",
      ]);
      expect(dry.status, dry.stderr).toBe(0);
      expect(dry.stdout).toContain(
        "Target host validated: qa-desktop.open-artifacts-staging.app",
      );
      expect(dry.stdout).toContain("https://api.open-artifacts-staging.app");
      expect(dry.stdout).toContain("https://admin.open-artifacts-staging.app");

      const recreateDry = runBash(RESET_SCRIPT, [
        "--host",
        "qa-desktop.open-artifacts-staging.app",
        "--recreate",
        "--recreate-slug",
        "qa-desktop-02",
        "--owner-email",
        "qa@example.com",
        "--dry-run",
      ]);
      expect(recreateDry.status, recreateDry.stderr).toBe(0);
      expect(recreateDry.stdout).toContain("slug=qa-desktop-02");
    });

    it("hard-refuses production hosts, lookalikes, reserved staging hosts, malformed slugs, and non-staging API/admin URLs", () => {
      const badHosts = [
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

      const badApiUrls = [
        "https://api.open-artifacts.app",
        "https://admin.open-artifacts-staging.app",
        "http://api.open-artifacts-staging.app",
        "https://api.open-artifacts-staging.app/v1",
        "https://api.open-artifacts-staging.app.evil.example",
        "https://evil.example",
      ];
      for (const apiUrl of badApiUrls) {
        const res = runBash(RESET_SCRIPT, [
          "--host",
          "qa-desktop.open-artifacts-staging.app",
          "--api-url",
          apiUrl,
          "--dry-run",
        ]);
        expect(res.status, `expected refusal for api-url '${apiUrl}'`).not.toBe(
          0,
        );
      }

      const badAdminUrls = [
        "https://admin.open-artifacts.app",
        "https://api.open-artifacts-staging.app",
        "http://admin.open-artifacts-staging.app",
        "https://admin.open-artifacts-staging.app/api",
        "https://admin.open-artifacts-staging.app.evil.example",
        "https://evil.example",
      ];
      for (const adminUrl of badAdminUrls) {
        const res = runBash(RESET_SCRIPT, [
          "--host",
          "qa-desktop.open-artifacts-staging.app",
          "--admin-url",
          adminUrl,
          "--dry-run",
        ]);
        expect(
          res.status,
          `expected refusal for admin-url '${adminUrl}'`,
        ).not.toBe(0);
      }
    });

    it("passes auth credentials only via curl --config stdin, refuses non-staging /me, and never leaks secrets on errors", () => {
      const binDir = makeTmp("oa-qa-stub-bin-");
      const argsLog = join(binDir, "curl-args.log");
      const stdinLog = join(binDir, "curl-stdin.log");
      const stubCurl = join(binDir, "curl");

      // Stub curl that records argv + stdin and simulates a misconfigured /me returning prod.
      writeFileSync(
        stubCurl,
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${argsLog}"
cat >> "${stdinLog}"
printf '{"env":"production","error":"leaked-echo-oat_secret_token_999"}\\n200'
`,
      );
      chmodSync(stubCurl, 0o755);

      const secretToken = "oat_secret_token_999";
      const res = runBash(
        RESET_SCRIPT,
        ["--host", "qa-desktop.open-artifacts-staging.app"],
        {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          OA_STAGING_ADMIN_TOKEN: secretToken,
        },
      );

      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("expected 'staging'");
      expect(res.stdout).not.toContain(secretToken);
      expect(res.stderr).not.toContain(secretToken);

      // Token must NEVER appear on curl argv — only on stdin via --config -!
      const recordedArgs = readFileSync(argsLog, "utf8");
      const recordedStdin = readFileSync(stdinLog, "utf8");
      expect(recordedArgs).toContain("--config -");
      expect(recordedArgs).not.toContain(secretToken);
      expect(recordedStdin).toContain(`Authorization: Bearer ${secretToken}`);
    });
  });
});
