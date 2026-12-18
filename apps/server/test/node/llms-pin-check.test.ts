// #2543: the check llms.txt gives an agent reads npm's lockfile and prints OK
// only for exactly our package at the pinned version and integrity.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  busInstallBlock,
  busInstallBlocks,
  busInstallPowerShellBlock,
} from "../../src/mcp/bus-install.ts";

const PIN = { version: "1.2.3", integrity: `sha512-${"B".repeat(86)}==` };
const OURS = "node_modules/@open-artifacts/bus";
const lock = (packages: Record<string, unknown>) =>
  JSON.stringify({ lockfileVersion: 3, packages });

const block = busInstallBlock("https://artifacts.example.com", PIN);
const cmd = /^(node -e '.*') &&$/m.exec(block)?.[1] ?? "";

function run(lockText: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "oa-pin-"));
  if (lockText !== null)
    writeFileSync(join(dir, "package-lock.json"), lockText);
  return spawnSync("sh", ["-c", cmd], { cwd: dir, encoding: "utf8" });
}

describe("the lockfile check in llms.txt", () => {
  it("the command is in the block, between install and audit", () => {
    expect(cmd).not.toBe("");
    const lines = block.split("\n");
    const at = (s: string) => lines.findIndex((l) => l.includes(s));
    expect(
      at(
        "npm install --ignore-scripts --registry https://registry.npmjs.org @open-artifacts/bus@1.2.3",
      ),
    ).toBeGreaterThan(-1);
    expect(at("npm install")).toBeLessThan(at("node -e"));
    expect(at("node -e")).toBeLessThan(at("npm audit signatures"));
    expect(at("npm audit signatures")).toBeLessThan(
      at(
        'node "$tmp/node_modules/@open-artifacts/bus/dist/index.js" install --instance https://artifacts.example.com',
      ),
    );
    expect(block).not.toMatch(/npx|\.bin\/oa-bus|npm pack/);
  });

  it("OK for exactly our package at the pinned version and integrity", () => {
    const r = run(
      lock({
        "": { dependencies: { "@open-artifacts/bus": "1.2.3" } },
        [OURS]: { version: "1.2.3", integrity: PIN.integrity },
      }),
    );
    expect(r.stdout.trim()).toBe("OK");
    expect(r.status).toBe(0);
  });

  it("MISMATCH for an extra dependency, another version or integrity, or a missing package", () => {
    const ours = { version: "1.2.3", integrity: PIN.integrity };
    const bad: Record<string, string> = {
      "an extra package": lock({
        "": {},
        [OURS]: ours,
        "node_modules/left-pad": { version: "1.0.0", integrity: "sha512-x" },
      }),
      "a nested extra": lock({
        "": {},
        [OURS]: ours,
        [`${OURS}/node_modules/x`]: { version: "1.0.0" },
      }),
      "another version": lock({
        "": {},
        [OURS]: { ...ours, version: "1.2.4" },
      }),
      "another integrity": lock({
        "": {},
        [OURS]: { ...ours, integrity: `sha512-${"C".repeat(86)}==` },
      }),
      "no integrity": lock({ "": {}, [OURS]: { version: "1.2.3" } }),
      "another package": lock({
        "": {},
        "node_modules/@open-artifacts/other": ours,
      }),
      "no packages": lock({}),
      "only the root": lock({ "": {} }),
    };
    for (const [name, text] of Object.entries(bad)) {
      const r = run(text);
      expect(r.stdout.trim(), name).toBe("MISMATCH");
      expect(r.status, name).toBe(1);
    }
  });

  it("an unreadable or missing lockfile never prints OK and fails", () => {
    for (const text of [null, "{nope", "[]", "null"]) {
      const r = run(text);
      expect(r.stdout, String(text)).not.toContain("OK");
      expect(r.status, String(text)).not.toBe(0);
    }
  });
});

// M1: the block is one chain. Run it for real, with a fake npm that writes the
// lockfile and a package whose installer prints a marker, and prove the marker
// is reached only when every step before it passed.
describe("the whole block stops on any failure", () => {
  const body = block
    .split("\n")
    .filter((l) => !l.startsWith("```"))
    .join("\n");

  function fakeNpm(lockIntegrity: string, extra: Record<string, unknown> = {}) {
    const bin = mkdtempSync(join(tmpdir(), "oa-fake-npm-"));
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        [OURS]: { version: PIN.version, integrity: lockIntegrity },
        ...extra,
      },
    });
    const file = join(bin, "npm");
    writeFileSync(
      file,
      `#!/bin/sh
case "$1" in
  install)
    [ -n "$FAKE_INSTALL_FAIL" ] && { echo "install failed" >&2; exit 1; }
    mkdir -p node_modules/@open-artifacts/bus/dist
    echo 'console.log("INSTALLER RAN " + process.argv.slice(2).join(" "))' > node_modules/@open-artifacts/bus/dist/index.js
    cat > package-lock.json <<'EOF2'
${lock}
EOF2
    ;;
  audit)
    [ -n "$FAKE_AUDIT_FAIL" ] && { echo "audit failed" >&2; exit 1; }
    ;;
esac
exit 0
`,
    );
    chmodSync(file, 0o755);
    return bin;
  }
  const go = (bin: string, env: Record<string, string> = {}) =>
    spawnSync("sh", ["-c", body], {
      encoding: "utf8",
      env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` },
    });

  it("every step passes: the installer runs with the instance", () => {
    const r = go(fakeNpm(PIN.integrity));
    expect(r.stdout).toContain(
      "INSTALLER RAN install --instance https://artifacts.example.com",
    );
    expect(r.status).toBe(0);
  });

  it("a wrong pin never reaches the installer", () => {
    const r = go(fakeNpm(`sha512-${"C".repeat(86)}==`));
    expect(r.stdout).toContain("MISMATCH");
    expect(r.stdout).not.toContain("INSTALLER RAN");
    expect(r.status).not.toBe(0);
  });

  it("an extra package in the lockfile never reaches the installer", () => {
    const r = go(
      fakeNpm(PIN.integrity, {
        "node_modules/left-pad": { version: "1.0.0", integrity: "sha512-x" },
      }),
    );
    expect(r.stdout).not.toContain("INSTALLER RAN");
    expect(r.status).not.toBe(0);
  });

  it("a failing install never reaches the check or the installer", () => {
    const r = go(fakeNpm(PIN.integrity), { FAKE_INSTALL_FAIL: "1" });
    expect(r.stdout).not.toContain("OK");
    expect(r.stdout).not.toContain("INSTALLER RAN");
    expect(r.status).not.toBe(0);
  });

  it("a failing audit never reaches the installer", () => {
    const r = go(fakeNpm(PIN.integrity), { FAKE_AUDIT_FAIL: "1" });
    expect(r.stdout).toContain("OK");
    expect(r.stdout).not.toContain("INSTALLER RAN");
    expect(r.status).not.toBe(0);
  });
});

describe("the Windows PowerShell 5.1+ install block (#4260)", () => {
  const psBlock = busInstallPowerShellBlock(
    "https://artifacts.example.com",
    PIN,
  );
  const psLines = psBlock.split("\n");
  const psRawBody = /```powershell\n([\s\S]*?)```/.exec(psBlock)?.[1] ?? "";
  const psBodyLines = psLines.filter((l) => !l.startsWith("```"));
  const psBody = psBodyLines.join("\n");
  const psScript = /^\s*'(.*)' \| node$/m.exec(psBlock)?.[1] ?? "";

  function runStdin(lockText: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "oa-pin-ps-"));
    if (lockText !== null)
      writeFileSync(join(dir, "package-lock.json"), lockText);
    return spawnSync(process.execPath, [], {
      cwd: dir,
      input: psScript,
      encoding: "utf8",
    });
  }

  it("wraps the entire sequence in one invoked script block with npm.cmd, terminating blank line, and final exit-code propagation", () => {
    expect(psBlock.startsWith("```powershell\n")).toBe(true);
    expect(psBlock.endsWith("\n}\n\n```")).toBe(true);
    expect(psRawBody.endsWith("\n}\n\n")).toBe(true);
    // One invoked script block + terminating blank line so interactive paste and `powershell -File -` execute and abort on any failure.
    expect(psBodyLines[0]).toBe("& {");
    expect(psBodyLines.at(-2)).toBe("}");
    expect(psBodyLines.at(-1)).toBe("");
    // Every inner statement is inside the single script block (indented).
    for (const line of psBodyLines.slice(1, -2)) {
      expect(line.startsWith("  "), line).toBe(true);
    }
    expect(psBody).toContain('$ErrorActionPreference = "Stop"');
    expect(psBody).toContain("New-Item -ItemType Directory");
    // Uses npm.cmd (not bare npm) so Windows PS 5.1 default Restricted policy never blocks on npm.ps1.
    expect(psBody).toContain(
      'npm.cmd install --ignore-scripts --registry https://registry.npmjs.org "@open-artifacts/bus@1.2.3"',
    );
    expect(psBody).toContain("npm.cmd audit signatures");
    expect(psBody).not.toMatch(/^\s*npm (?:install|audit)\b/m);
    expect(psBody).not.toContain("mktemp");
    expect(psBody).not.toContain("node -e '");
    // No bash-style && chaining between commands (&& inside the JS string is fine)
    for (const line of psLines) {
      if (line.endsWith("| node")) continue;
      expect(line, line).not.toContain("&&");
    }
    // Every native command is guarded: 3 intermediate throws + final exit-code propagation.
    expect(psBody.match(/\$LASTEXITCODE -ne 0/g)).toHaveLength(4);
    expect(psBody).toContain("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }");
    expect(psBlock).not.toMatch(/npx|\.bin\/oa-bus|npm pack/);
    expect(psBlock).not.toContain("\u2014");

    const at = (needle: string) => {
      const idx = psLines.findIndex((l) => l.includes(needle));
      expect(idx, needle).toBeGreaterThan(-1);
      return idx;
    };
    const order = [
      "& {",
      '$ErrorActionPreference = "Stop"',
      "New-Item -ItemType Directory",
      "npm.cmd install --ignore-scripts",
      "| node",
      "npm.cmd audit signatures",
      'Join-Path $tmp "node_modules\\@open-artifacts\\bus\\dist\\index.js"',
      "exit $LASTEXITCODE",
    ].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(psLines.indexOf("}")).toBeGreaterThan(order.at(-1) as number);
  });

  it("piped lockfile check script prints OK on match and MISMATCH on tamper", () => {
    expect(psScript).not.toBe("");
    const ok = runStdin(
      lock({
        "": { dependencies: { "@open-artifacts/bus": "1.2.3" } },
        [OURS]: { version: "1.2.3", integrity: PIN.integrity },
      }),
    );
    expect(ok.stdout.trim()).toBe("OK");
    expect(ok.status).toBe(0);

    const bad = runStdin(
      lock({
        "": {},
        [OURS]: { version: "1.2.3", integrity: `sha512-${"C".repeat(86)}==` },
      }),
    );
    expect(bad.stdout.trim()).toBe("MISMATCH");
    expect(bad.status).toBe(1);
  });

  it("busInstallBlocks renders both macOS/Linux sh and Windows PowerShell 5.1+ blocks", () => {
    const both = busInstallBlocks("https://artifacts.example.com", PIN);
    expect(both).toContain("macOS and Linux (bash / sh):");
    expect(both).toContain("```sh\n");
    expect(both).toContain("Windows (PowerShell 5.1+):");
    expect(both).toContain("```powershell\n");
    expect(both).not.toContain("npx");
  });

  const ANSI_CONTROL_RE =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI/CSI/OSC terminal control sequences
    /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])/g;

  /** Strips ANSI/CSI/OSC control sequences and interactive prompt/continuation echo lines that `pwsh -File -` prints. */
  const stripPsPromptEcho = (stdout: string) =>
    stdout
      .replace(ANSI_CONTROL_RE, "")
      .split(/\r?\n/)
      .filter((l) => !/^PS [^>]*>/.test(l) && !/^>>/.test(l))
      .join("\n");

  it("stripPsPromptEcho strips ANSI/CSI/OSC control sequences and prompt echo lines", () => {
    const raw = [
      "\x1b[?1h\x1b=\x1b]0;pwsh\x07\x1b[32;1mPS /home/runner/work>\x1b[0m & {",
      '\x1b[0m>>   \'const ok = true; console.log(ok?"OK":"MISMATCH")\' | node',
      "\x1b]9;9;/home/runner/work\x1b\\\x1b[0mOK\x1b[0m",
      "\x1b[31;1mMISMATCH\x1b[0m",
      "\x1b[36mINSTALLER RAN install --instance https://artifacts.example.com\x1b[0m",
      "\x1b[32;1mPS /home/runner/work>\x1b[0m ",
    ].join("\r\n");
    const stripped = stripPsPromptEcho(raw);
    expect(stripped).toMatch(/^OK$/m);
    expect(stripped).toMatch(/^MISMATCH$/m);
    expect(stripped).toContain(
      "INSTALLER RAN install --instance https://artifacts.example.com",
    );
    expect(stripped).not.toContain("PS /home/runner");
    expect(stripped).not.toContain(">>");
  });

  const psExe = (() => {
    const candidates =
      process.platform === "win32"
        ? ["pwsh", "powershell"]
        : [
            "pwsh",
            "/usr/bin/pwsh",
            "/usr/local/bin/pwsh",
            "/opt/microsoft/powershell/7/pwsh",
            join(homedir(), ".dotnet", "tools", "pwsh"),
            "/snap/bin/pwsh",
          ];
    for (const candidate of candidates) {
      const check = spawnSync(
        candidate,
        ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"],
        { encoding: "utf8" },
      );
      if (check.status === 0) return candidate;
    }
    return undefined;
  })();

  describe.runIf(psExe !== undefined)(
    "live PowerShell execution (script-file and stdin modes)",
    () => {
      function fakeWinNpm(
        lockIntegrity: string,
        opts: { cliExit?: number; extra?: Record<string, unknown> } = {},
      ) {
        const bin = mkdtempSync(join(tmpdir(), "oa-fake-npm-ps-"));
        const lockText = JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": {},
            [OURS]: { version: PIN.version, integrity: lockIntegrity },
            ...(opts.extra ?? {}),
          },
        });
        const cliExit = opts.cliExit ?? 0;
        const file = join(bin, "npm.cmd");
        if (process.platform === "win32") {
          const lockSrc = join(bin, "lock.json");
          const cliSrc = join(bin, "cli.js");
          writeFileSync(lockSrc, lockText);
          writeFileSync(
            cliSrc,
            `console.log("INSTALLER RAN " + process.argv.slice(2).join(" "));\nprocess.exit(${cliExit});\n`,
          );
          writeFileSync(
            file,
            [
              "@echo off",
              'if "%~1"=="install" (',
              "  if defined FAKE_INSTALL_FAIL (echo install failed 1>&2 & exit /b 1)",
              '  mkdir "node_modules\\@open-artifacts\\bus\\dist" 2>nul',
              `  copy /y "${cliSrc}" "node_modules\\@open-artifacts\\bus\\dist\\index.js" >nul`,
              `  copy /y "${lockSrc}" "package-lock.json" >nul`,
              "  exit /b 0",
              ")",
              'if "%~1"=="audit" (',
              "  if defined FAKE_AUDIT_FAIL (echo audit failed 1>&2 & exit /b 1)",
              "  exit /b 0",
              ")",
              "exit /b 0",
              "",
            ].join("\r\n"),
          );
        } else {
          writeFileSync(
            file,
            `#!/bin/sh
case "$1" in
  install)
    [ -n "$FAKE_INSTALL_FAIL" ] && { echo "install failed" >&2; exit 1; }
    mkdir -p node_modules/@open-artifacts/bus/dist
    cat > node_modules/@open-artifacts/bus/dist/index.js <<'EOF_CLI'
console.log("INSTALLER RAN " + process.argv.slice(2).join(" "));
process.exit(${cliExit});
EOF_CLI
    cat > package-lock.json <<'EOF2'
${lockText}
EOF2
    ;;
  audit)
    [ -n "$FAKE_AUDIT_FAIL" ] && { echo "audit failed" >&2; exit 1; }
    ;;
esac
exit 0
`,
          );
          chmodSync(file, 0o755);
        }
        return bin;
      }

      const pathDelim = process.platform === "win32" ? ";" : ":";
      const runPs = (
        mode: "file" | "stdin",
        bin: string,
        env: Record<string, string> = {},
      ) => {
        const scratchTmp = mkdtempSync(join(tmpdir(), "oa-ps-tmp-"));
        const fullEnv = {
          ...process.env,
          ...env,
          ...(process.platform !== "win32" ? { TMPDIR: scratchTmp } : {}),
          NO_COLOR: "1",
          TERM: "dumb",
          POWERSHELL_UPDATECHECK: "Off",
          POWERSHELL_TELEMETRY_OPTOUT: "1",
          PATH: `${bin}${pathDelim}${process.env.PATH ?? ""}`,
        };
        if (mode === "file") {
          const scriptPath = join(scratchTmp, "install.ps1");
          writeFileSync(scriptPath, psRawBody);
          return spawnSync(
            psExe as string,
            ["-NoProfile", "-File", scriptPath],
            { encoding: "utf8", env: fullEnv },
          );
        }
        // Pipe the exact emitted fenced block verbatim (no extra test-harness newlines).
        return spawnSync(psExe as string, ["-NoProfile", "-File", "-"], {
          encoding: "utf8",
          input: psRawBody,
          env: fullEnv,
        });
      };

      for (const mode of ["file", "stdin"] as const) {
        it(`${mode}: passing pin reaches installer and exits 0`, () => {
          const r = runPs(mode, fakeWinNpm(PIN.integrity));
          const out = stripPsPromptEcho(r.stdout);
          expect(out).toMatch(/^OK$/m);
          expect(out).toContain(
            "INSTALLER RAN install --instance https://artifacts.example.com",
          );
          expect(r.status).toBe(0);
        }, 20_000);

        it(`${mode}: wrong pin aborts the whole block before reaching installer`, () => {
          const r = runPs(mode, fakeWinNpm(`sha512-${"C".repeat(86)}==`));
          const out = stripPsPromptEcho(r.stdout);
          expect(out).toMatch(/^MISMATCH$/m);
          expect(out).not.toContain("INSTALLER RAN");
          expect(r.status).not.toBe(0);
        }, 20_000);

        it(`${mode}: failing npm install aborts before pin check and installer`, () => {
          const r = runPs(mode, fakeWinNpm(PIN.integrity), {
            FAKE_INSTALL_FAIL: "1",
          });
          const out = stripPsPromptEcho(r.stdout);
          expect(out).not.toMatch(/^OK$/m);
          expect(out).not.toContain("INSTALLER RAN");
          expect(r.status).not.toBe(0);
        }, 20_000);

        it(`${mode}: failing audit aborts before installer`, () => {
          const r = runPs(mode, fakeWinNpm(PIN.integrity), {
            FAKE_AUDIT_FAIL: "1",
          });
          const out = stripPsPromptEcho(r.stdout);
          expect(out).toMatch(/^OK$/m);
          expect(out).not.toContain("INSTALLER RAN");
          expect(r.status).not.toBe(0);
        }, 20_000);

        it(`${mode}: propagates non-zero final CLI exit code (e.g. 3 from skill --check)`, () => {
          const r = runPs(mode, fakeWinNpm(PIN.integrity, { cliExit: 3 }));
          const out = stripPsPromptEcho(r.stdout);
          expect(out).toContain("INSTALLER RAN");
          expect(r.status).toBe(3);
        }, 20_000);
      }
    },
  );
});
