import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BUS_CMD } from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import { busCmd, installedForm, useBusCmd } from "../src/bus-cmd.ts";
import { main } from "../src/main.ts";
import { installShim } from "../src/steps/path-shim.ts";
import { fakeCtx } from "./fake.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "oa-1998-"));

type World = ReturnType<typeof world>;

/** A temp user home and bus home, with a controlled PATH holding ~/.local/bin. */
function world() {
  const userHome = tmp();
  const busHome = join(userHome, ".oa-bus");
  mkdirSync(busHome, { recursive: true });
  const local = join(userHome, ".local", "bin");
  const env = { PATH: `${local}:/usr/bin` };
  const argv = ["/node", "/index.js"];
  return { userHome, busHome, platform: "linux x64", env, local, argv };
}
const install = (w: World) => installShim({ ...w, platform: "linux" });
const ctxFor = (w: World) => {
  const c = fakeCtx({ userHome: w.userHome, home: w.busHome, env: w.env });
  c.platform = "linux x64";
  return c;
};

describe("busCmd (#1998)", () => {
  it("is oa-bus when our shim for this home is on PATH", () => {
    const w = world();
    install(w);
    expect(busCmd(w)).toBe("oa-bus");
  });

  it("is npx when there is no oa-bus at all", () => {
    expect(busCmd(world())).toBe(BUS_CMD);
  });

  it("is npx when the oa-bus on PATH is foreign", () => {
    const w = world();
    mkdirSync(w.local, { recursive: true });
    writeFileSync(join(w.local, "oa-bus"), "#!/bin/sh\necho mine\n", {
      mode: 0o755,
    });
    expect(busCmd(w)).toBe(BUS_CMD);
  });

  it("is npx when the shim belongs to another bus home", () => {
    const w = world();
    install(w);
    expect(busCmd({ ...w, busHome: join(tmp(), "other") })).toBe(BUS_CMD);
  });

  it("is npx when our shim exists but its dir is not on PATH", () => {
    const w = world();
    install(w);
    expect(busCmd({ ...w, env: { PATH: "/usr/bin" } })).toBe(BUS_CMD);
  });

  it("is npx on Windows", () => {
    const w = world();
    install(w);
    expect(busCmd({ ...w, platform: "win32 x64" })).toBe(BUS_CMD);
  });

  it("installedForm finds node.exe on Windows and emits valid PowerShell call syntax", () => {
    const w = world();
    mkdirSync(join(w.busHome, "bin", "dist"), { recursive: true });
    writeFileSync(join(w.busHome, "bin", "node.exe"), "bin");
    writeFileSync(join(w.busHome, "bin", "dist", "index.js"), "cli");
    const form = installedForm(w.busHome, "win32 x64");
    expect(form).toBe(
      `& '${join(w.busHome, "bin", "node.exe")}' '${join(w.busHome, "bin", "dist", "index.js")}'`,
    );
    expect(busCmd({ ...w, platform: "win32 x64" })).toBe(form);

    // Spaces, `$PATH`, backticks, ASCII single quotes, and BOTH Unicode curly
    // double quotes (\u201C/\u201D) and curly single quotes (\u2018/\u2019)
    // stay valid verbatim single-quoted PowerShell strings without doubling backslashes
    const trickyDir =
      "Team \u201CBlue\u201D Team \u2018Red\u2019 $PATH `tick` 'sq'";
    const trickyHome = join(tmp(), trickyDir, ".oa-bus");
    const trickyNode = join(trickyHome, "bin", "node.exe");
    const trickyEntry = join(trickyHome, "bin", "dist", "index.js");
    mkdirSync(join(trickyHome, "bin", "dist"), { recursive: true });
    writeFileSync(trickyNode, "bin");
    writeFileSync(trickyEntry, "cli");
    const trickyForm = installedForm(trickyHome, "win32 x64") as string;
    expect(trickyForm.startsWith("& '")).toBe(true);
    expect(trickyForm).toContain("\u201CBlue\u201D");
    expect(trickyForm).toContain("\u2018\u2018Red\u2019\u2019");
    expect(trickyForm).toContain("$PATH `tick` ''sq''");
    expect(trickyForm).not.toContain("\\\\");

    // When pwsh/powershell is available, verify PowerShell's AST parser parses
    // each emitted command as EXACTLY 1 command with exact argument count and
    // verbatim decoded node/entry values (ZERO splitting on curly quotes).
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
      for (const c of candidates) {
        const r = spawnSync(c, ["-NoProfile", "-Command", "1"], {
          encoding: "utf8",
        });
        if (r.status === 0) return c;
      }
      return undefined;
    })();
    if (psExe) {
      const samples: {
        cmd: string;
        wantElems: number;
        want0?: string;
        want1?: string;
      }[] = [
        {
          cmd: `${form} doctor`,
          wantElems: 3,
          want0: join(w.busHome, "bin", "node.exe"),
          want1: join(w.busHome, "bin", "dist", "index.js"),
        },
        {
          cmd: `${trickyForm} status`,
          wantElems: 3,
          want0: trickyNode,
          want1: trickyEntry,
        },
        {
          cmd: `${trickyForm} install --instance https://artifacts.example.com`,
          wantElems: 5,
          want0: trickyNode,
          want1: trickyEntry,
        },
        {
          cmd: "& 'C:\\Users\\Team \u201CBlue\u201D \u2018\u2018Red\u2019\u2019 $PATH `tick`\\.oa-bus\\bin\\node.exe' 'C:\\Users\\Team \u201CBlue\u201D \u2018\u2018Red\u2019\u2019 $PATH `tick`\\.oa-bus\\bin\\dist\\index.js' doctor",
          wantElems: 3,
          want0:
            "C:\\Users\\Team \u201CBlue\u201D \u2018Red\u2019 $PATH `tick`\\.oa-bus\\bin\\node.exe",
          want1:
            "C:\\Users\\Team \u201CBlue\u201D \u2018Red\u2019 $PATH `tick`\\.oa-bus\\bin\\dist\\index.js",
        },
      ];
      const checkAst = [
        "$src = [Console]::In.ReadToEnd()",
        "$t = $null; $e = $null",
        "$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$t, [ref]$e)",
        "if ($e.Count -gt 0) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }",
        "if ($ast.EndBlock.Statements.Count -ne 1) { Write-Error ('expected 1 statement, got ' + $ast.EndBlock.Statements.Count); exit 2 }",
        "$pipe = $ast.EndBlock.Statements[0]",
        "if ($pipe.PipelineElements.Count -ne 1) { Write-Error ('expected 1 command, got ' + $pipe.PipelineElements.Count); exit 3 }",
        "$elems = $pipe.PipelineElements[0].CommandElements",
        "if ($elems.Count -ne [int]$env:WANT_ELEMS) { Write-Error ('expected ' + $env:WANT_ELEMS + ' elements, got ' + $elems.Count); exit 4 }",
        "$v0 = $elems[0].Value; $v1 = $elems[1].Value",
        "if ($env:WANT0 -and ($v0 -cne $env:WANT0)) { Write-Error ('arg0 mismatch: ' + $v0); exit 5 }",
        "if ($env:WANT1 -and ($v1 -cne $env:WANT1)) { Write-Error ('arg1 mismatch: ' + $v1); exit 6 }",
      ].join("; ");
      for (const sample of samples) {
        const r = spawnSync(psExe, ["-NoProfile", "-Command", checkAst], {
          encoding: "utf8",
          input: sample.cmd,
          env: {
            ...process.env,
            WANT_ELEMS: String(sample.wantElems),
            WANT0: sample.want0 ?? "",
            WANT1: sample.want1 ?? "",
          },
        });
        expect(r.status, `${sample.cmd}\n${r.stderr}`).toBe(0);
      }
    }
  }, 30_000);


  it("is npx when the oa-bus is a symlink out of the bus home", () => {
    const w = world();
    mkdirSync(w.local, { recursive: true });
    symlinkSync("/usr/bin/env", join(w.local, "oa-bus"));
    expect(busCmd(w)).toBe(BUS_CMD);
  });
});

describe("printed commands (#1998)", () => {
  it("useBusCmd keeps npx without a shim and switches the copy with one", () => {
    const w = world();
    const none = ctxFor(w);
    useBusCmd(none);
    expect(none.busCmd).toBe(BUS_CMD);
    install(w);
    const ctx = ctxFor(w);
    useBusCmd(ctx);
    expect(ctx.busCmd).toBe("oa-bus");
    expect(ctx.copy.usage("x").join("\n")).toContain("Run oa-bus with install");
    expect(ctx.copy.usage("x").join("\n")).not.toContain("npx");
  });

  it("doctor's shim fix hints use the printed command, never a different one", () => {
    const w = world();
    install(w);
    const ctx = ctxFor(w);
    useBusCmd(ctx);
    expect(ctx.copy.shimDoctorMissing().join("\n")).toContain(ctx.busCmd);
    expect(ctx.copy.shimDoctorOther("/x").join("\n")).toContain(ctx.busCmd);
    expect(ctx.copy.shimForeign("/x").join("\n")).toContain(ctx.busCmd);
  });

  it("main: --no-habits names oa-bus when ours is on PATH; a usage error keeps npx", async () => {
    const w = world();
    install(w);
    const bad = ctxFor(w);
    expect(await main(["leads", "nope"], () => bad)).toBe(2);
    expect(bad.all().join("\n")).toContain(`Usage: ${BUS_CMD} leads check`);
    const h = ctxFor(w);
    expect(await main(["install", "--no-habits"], () => h)).toBe(0);
    expect(h.all().join("\n")).toContain(
      "oa-bus install --habits turns them back on.",
    );
  });

  it("main: uninstall keeps BUS_CMD and never prints npx", async () => {
    const w = world();
    install(w);
    const u = ctxFor(w);
    await main(["uninstall"], () => u);
    expect(u.busCmd).toBe(BUS_CMD);
    expect(u.all().join("\n")).not.toContain("npx");
  });

  it("main: without our shim the same commands print npx", async () => {
    const w = world();
    const h = ctxFor(w);
    expect(await main(["install", "--no-habits"], () => h)).toBe(0);
    expect(h.all().join("\n")).toContain(
      `${BUS_CMD} install --habits turns them back on.`,
    );
  });
});
