import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  checkInstaller,
  publishRelease,
  verifyRelease,
} from "../scripts/desktop-release.mjs";
import {
  codeSignArgs,
  macSigning,
  notarizeMacRelease,
  notaryArgs,
} from "../scripts/package-mac.mjs";
import {
  azureUninstallerSigner,
  windowsSigner,
  writeWindowsChecksum,
} from "../scripts/package-win.mjs";

describe("Windows release workflow", () => {
  const yaml = readFileSync(
    new URL("../../../.github/workflows/desktop-release.yml", import.meta.url),
    "utf8",
  );
  const { jobs, permissions } = parse(yaml);
  const { prepare, windows } = jobs;
  const preflight = prepare.steps.find(
    (s: { id?: string }) => s.id === "signing",
  );
  const azure = [
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_SUBSCRIPTION_ID",
    "AZURE_SIGNING_ENDPOINT",
    "AZURE_SIGNING_ACCOUNT",
    "AZURE_CERT_PROFILE",
  ];
  const pfx = ["WIN_CERT_PFX_BASE64", "WIN_CERT_PASSWORD"];
  const secret = (key: string) => `\${{ secrets.${key} }}`;

  it("uses only the six named Azure secrets and scopes OIDC to the Windows job", () => {
    expect(permissions).toEqual({ contents: "read" });
    expect(windows.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(yaml.match(/id-token:/g)).toHaveLength(1);
    expect(windows.environment).toBeUndefined();
    expect(yaml).not.toMatch(
      /client-secret|AZURE_CLIENT_SECRET|set -x|continue-on-error/,
    );
    expect(
      Object.keys(preflight.env)
        .filter((key) => key.startsWith("AZURE_"))
        .sort(),
    ).toEqual([...azure].sort());
    for (const key of [...azure, ...pfx])
      expect(preflight.env[key]).toBe(secret(key));
    expect(preflight.env.REQUIRE_WIN).toContain(
      "inputs.require_win_signing || inputs.publish",
    );
    expect(prepare.outputs.win_mode).toContain(
      "steps.signing.outputs.win_mode",
    );
    expect(windows.env.WIN_SIGN_MODE).toContain(
      "needs.prepare.outputs.win_mode",
    );
    const source = prepare.steps.find(
      (s: { id?: string }) => s.id === "source",
    );
    expect(prepare.steps.indexOf(source)).toBeLessThan(
      prepare.steps.indexOf(preflight),
    );
    expect(source.run).toContain(
      "git merge-base --is-ancestor HEAD refs/remotes/origin/main",
    );
    expect(windows.steps[0].with.ref).toContain("needs.prepare.outputs.sha");
  });

  // Run the actual ubuntu-latest shell step with dummy values, including the
  // current partial Azure rollout. Never inherit credentials from the host.
  function detect(keys: string[], required = false, ref = "refs/heads/main") {
    const dir = mkdtempSync(join(tmpdir(), "oa-sign-mode-"));
    const output = join(dir, "output");
    try {
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-c", preflight.run], {
        encoding: "utf8",
        env: {
          ...Object.fromEntries(
            Object.keys(preflight.env).map((key) => [
              key,
              keys.includes(key) ? `private-${key}` : " \t ",
            ]),
          ),
          REQUIRE_MAC: "false",
          REQUIRE_WIN: String(required),
          GITHUB_REF: ref,
          GITHUB_OUTPUT: output,
        },
      });
      if (result.error) throw result.error;
      const outputs = readFileSync(output, "utf8");
      expect(result.stdout + result.stderr + outputs).not.toContain("private-");
      return {
        status: result.status,
        mode: outputs.match(/^win_mode=(.+)$/m)?.[1],
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(process.platform === "win32")(
    "prefers Azure over PFX and refuses an untrusted dispatch ref",
    () => {
      for (const keys of [azure, [...azure, ...pfx], [...azure, pfx[0]]])
        expect(detect(keys)).toEqual({ status: 0, mode: "azure" });
      expect(detect(azure, true, "refs/heads/feature").status).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps PFX and optional unsigned rehearsals, never silently downgrades required signing",
    () => {
      expect(detect([pfx[0]]).status).toBe(1);
      for (const keys of [
        [],
        azure.slice(1, 5),
        ...azure.map((key) => azure.filter((k) => k !== key)),
      ]) {
        expect(detect(keys)).toEqual({ status: 0, mode: "none" });
        expect(detect(keys, true)).toEqual({ status: 1, mode: undefined });
        expect(detect([...keys, ...pfx], true)).toEqual({
          status: 0,
          mode: "pfx",
        });
      }
    },
  );

  it("signs the staged files, packages them, signs setup, verifies and hashes before upload", () => {
    type Step = {
      if?: string;
      run?: string;
      uses?: string;
      with?: Record<string, unknown>;
    };
    const steps: Step[] = windows.steps;
    const login = steps.find((s) => s.uses?.startsWith("azure/login@"));
    expect(login?.uses).toMatch(/^azure\/login@[a-f0-9]{40}$/);
    expect(login?.with).toEqual({
      "client-id": secret("AZURE_CLIENT_ID"),
      "tenant-id": secret("AZURE_TENANT_ID"),
      "subscription-id": secret("AZURE_SUBSCRIPTION_ID"),
    });
    const actions = steps.filter((s) =>
      s.uses?.startsWith("azure/artifact-signing-action@"),
    );
    expect(actions).toHaveLength(2);
    for (const step of actions) {
      expect(step.uses).toMatch(
        /^azure\/artifact-signing-action@[a-f0-9]{40}$/,
      );
      expect(step.with).toMatchObject({
        endpoint: secret("AZURE_SIGNING_ENDPOINT"),
        "trusted-signing-account-name": secret("AZURE_SIGNING_ACCOUNT"),
        "certificate-profile-name": secret("AZURE_CERT_PROFILE"),
        "file-digest": "SHA256",
        "timestamp-rfc3161": "http://timestamp.acs.microsoft.com",
        "timestamp-digest": "SHA256",
        "exclude-environment-credential": true,
        "exclude-azure-cli-credential": false,
        "cache-dependencies": false,
      });
    }
    const [app, setup] = actions;
    expect(app.with?.["files-folder-filter"]).toBe("Open Artifacts.exe");
    expect(app.with?.files).toContain("resources\\runtime\\node.exe");
    expect(setup.with?.["files-folder-filter"]).toBe("*-setup.exe");
    const run = (text: string) => steps.find((s) => s.run?.includes(text));
    const verify = run("$setup[0].FullName");
    const ordered = [
      run("--stage"),
      login,
      app,
      run("$app/resources/runtime/node.exe"),
      run("--installer --azure"),
      setup,
      verify,
      run("--checksum"),
    ];
    let previous = -1;
    for (const step of ordered) {
      if (!step) throw new Error("Missing Windows signing step");
      expect(step.if).toBe(
        step === verify
          ? "env.WIN_SIGN_MODE != 'none'"
          : "env.WIN_SIGN_MODE == 'azure'",
      );
      expect(steps.indexOf(step)).toBeGreaterThan(previous);
      previous = steps.indexOf(step);
    }
    expect(verify?.run).toContain("verify-win-signature.ps1");
    expect(verify?.run).toContain("Open Artifacts/Open Artifacts.exe");
    expect(run("Import-PfxCertificate")?.if).toBe("env.WIN_SIGN_MODE == 'pfx'");
    expect(run("-DeleteKey")?.if).toBe(
      "always() && env.WIN_SIGN_MODE == 'pfx'",
    );
    const smoke = steps.findIndex((s) =>
      s.run?.includes("verify-packaged-win.ps1"),
    );
    expect(smoke).toBeGreaterThan(previous);
    expect(
      steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact@")),
    ).toBeGreaterThan(smoke);
  });
});

describe("desktop signing", () => {
  const identity = "Developer ID Application: Example";
  const profile = "oa-notary";
  const keychain = "/temporary path/signing.keychain-db";

  it.runIf(
    process.platform === "win32" || !spawnSync("pwsh", ["-Version"]).error,
  )(
    "rejects a failed SignTool check, invalid status, missing timestamp or wrong Windows signer",
    () => {
      execFileSync("pwsh", [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        fileURLToPath(
          new URL("./fixtures/windows-signatures.ps1", import.meta.url),
        ),
      ]);
    },
    20_000,
  );

  it("uses the hardened runtime, secure timestamps and a scoped notary profile", () => {
    const signing = macSigning({
      APPLE_SIGNING_IDENTITY: identity,
      APPLE_NOTARY_KEYCHAIN_PROFILE: profile,
      APPLE_NOTARY_KEYCHAIN_PATH: keychain,
    });
    if (!signing) throw new Error("Missing signing configuration");
    expect(codeSignArgs("Desktop.app", signing.identity, "app.plist")).toEqual([
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      "app.plist",
      "--sign",
      identity,
      "Desktop.app",
    ]);
    expect(notaryArgs("Desktop.dmg", signing)).toEqual([
      "notarytool",
      "submit",
      "Desktop.dmg",
      "--keychain-profile",
      profile,
      "--keychain",
      keychain,
      "--wait",
      "--output-format",
      "json",
    ]);
    expect(
      notaryArgs("Desktop.dmg", { profile, keychain: undefined }),
    ).not.toContain("--keychain");
  });

  it("staples both the accepted DMG and the app assessed by Gatekeeper", () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({ status: "Accepted", id: "ticket" }),
      })
      .mockReturnValue({ status: 0 });
    notarizeMacRelease(
      "Desktop.dmg",
      "Desktop.app",
      { profile, keychain },
      run,
    );
    expect(run.mock.calls.slice(1).map((call) => call[1])).toEqual([
      ["stapler", "staple", "Desktop.dmg"],
      ["stapler", "staple", "Desktop.app"],
    ]);
  });

  it.each([0, 1])(
    "prints the rejection log without stapling on Invalid (exit %i)",
    (exit) => {
      const run = vi.fn().mockReturnValueOnce({
        status: exit,
        stdout: JSON.stringify({ status: "Invalid", id: "submission" }),
      });
      expect(() =>
        notarizeMacRelease(
          "Desktop.dmg",
          "Desktop.app",
          { profile, keychain },
          run,
        ),
      ).toThrow(/Invalid/);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenLastCalledWith(
        "/usr/bin/xcrun",
        [
          "notarytool",
          "log",
          "submission",
          "--keychain-profile",
          profile,
          "--keychain",
          keychain,
        ],
        { stdio: "inherit" },
      );
    },
  );

  it("stops if app stapling fails", () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: '{"status":"Accepted","id":"ticket"}',
      })
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 1 });
    expect(() =>
      notarizeMacRelease(
        "Desktop.dmg",
        "Desktop.app",
        { profile, keychain },
        run,
      ),
    ).toThrow(/staple Desktop.app/);
  });

  it("keeps ad hoc builds separate and rejects incomplete signing environments", () => {
    expect(macSigning({})).toBeNull();
    expect(codeSignArgs("Desktop.app", "", null)).toEqual([
      "--force",
      "--sign",
      "-",
      "Desktop.app",
    ]);
    for (const env of [
      { APPLE_SIGNING_IDENTITY: identity },
      { APPLE_NOTARY_KEYCHAIN_PROFILE: profile },
      { APPLE_NOTARY_KEYCHAIN_PATH: keychain },
      { APPLE_SIGNING_IDENTITY: "-", APPLE_NOTARY_KEYCHAIN_PROFILE: profile },
    ])
      expect(() => macSigning(env)).toThrow(/Developer ID/);
    expect(windowsSigner({})).toBeNull();
    expect(() => windowsSigner({ WIN_SIGNTOOL_PATH: "tool" })).toThrow(
      /thumbprint/,
    );
    expect(() => windowsSigner({ WIN_SIGN_THUMBPRINT: "cert" })).toThrow(
      /signtool/,
    );
  });

  it("signs and verifies the app and installer with SHA-256 RFC 3161 timestamps", () => {
    const run = vi.fn();
    const sign = windowsSigner(
      { WIN_SIGNTOOL_PATH: "signtool.exe", WIN_SIGN_THUMBPRINT: "cert" },
      run,
    );
    if (!sign) throw new Error("Missing Windows signer");
    for (const file of ["Open Artifacts.exe", "Desktop-setup.exe"]) {
      sign(file);
      expect(run).toHaveBeenCalledWith(
        "signtool.exe",
        [
          "sign",
          "/fd",
          "SHA256",
          "/sha1",
          "cert",
          "/tr",
          "http://timestamp.digicert.com",
          "/td",
          "SHA256",
          file,
        ],
        expect.anything(),
      );
      expect(run).toHaveBeenLastCalledWith(
        "signtool.exe",
        ["verify", "/pa", "/v", file],
        expect.anything(),
      );
    }
  });

  it("only sends the embedded NSIS uninstaller to the Azure hook and propagates signing failures", () => {
    const setup = join("release path", "Desktop-setup.exe");
    const uninstaller = join("release path", "Desktop-setup.__uninstaller.exe");
    const run = vi.fn();
    const sign = azureUninstallerSigner(setup, run);
    sign(setup);
    expect(() => sign("unexpected.exe")).toThrow(/Unexpected NSIS/);
    expect(run).not.toHaveBeenCalled();
    sign(uninstaller);
    expect(run).toHaveBeenCalledWith(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        expect.stringMatching(/sign-win-uninstaller\.ps1$/),
        uninstaller,
      ],
      { stdio: "inherit" },
    );
    run.mockImplementation(() => {
      throw new Error("signing failed");
    });
    expect(() => sign(uninstaller)).toThrow("signing failed");
  });

  it("stops on either PFX signing or verification failure", () => {
    for (const fail of ["sign", "verify"]) {
      const run = vi.fn();
      if (fail === "verify") run.mockReturnValueOnce(undefined);
      run.mockImplementationOnce(() => {
        throw new Error(fail);
      });
      const sign = windowsSigner(
        { WIN_SIGNTOOL_PATH: "tool", WIN_SIGN_THUMBPRINT: "cert" },
        run,
      );
      expect(() => sign?.("Desktop-setup.exe")).toThrow(fail);
      expect(run).toHaveBeenCalledTimes(fail === "sign" ? 1 : 2);
    }
  });
});

describe("desktop-stable promotion", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "oa-release-"));
    dirs.push(dir);
    const files = ["mac-arm64", "mac-x64", "win-x64"].flatMap((id) => {
      const root = join(dir, id);
      mkdirSync(root);
      const name = `Open-Artifacts-1.2.3-${id}${id === "win-x64" ? "-setup.exe" : ".dmg"}`;
      const digest = createHash("sha256").update(id).digest("hex");
      writeFileSync(join(root, name), id);
      writeFileSync(join(root, `${name}.sha256`), `${digest}  ${name}\n`);
      return checkInstaller(root, id, "1.2.3");
    });
    const release = {
      tag_name: "desktop-stable",
      draft: false,
      prerelease: false,
      assets: files.map(({ name, digest }) => ({
        name,
        digest: `sha256:${digest}`,
        size: 10,
        state: "uploaded",
        browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/desktop-stable/${name}`,
      })),
    };
    return { dir, files, release };
  }

  it("writes the exact release sidecar from the final signed bytes", () => {
    const { dir, files } = fixture();
    const setup = files[4];
    const root = join(dir, "win-x64");
    writeFileSync(setup.path, "installer + Authenticode + timestamp");
    expect(() => checkInstaller(root, "win-x64", "1.2.3")).toThrow(/checksum/);
    const signed = writeWindowsChecksum(setup.path);
    expect(signed).not.toBe(setup.digest);
    expect(checkInstaller(root, "win-x64", "1.2.3")[0].digest).toBe(signed);
    writeFileSync(setup.path, "");
    expect(() => writeWindowsChecksum(setup.path)).toThrow(/Empty/);
  });

  it("checks all six files before creating the release and preserves the server latest tag", () => {
    const { dir, files, release } = fixture();
    const run = vi.fn((...args: string[]) => {
      if (args[1] === "view")
        throw Object.assign(new Error(), { stderr: "release not found" });
      return JSON.stringify(release);
    });
    publishRelease(dir, "1.2.3", "sha", run);
    expect(run).toHaveBeenCalledWith(
      "release",
      "create",
      "desktop-stable",
      ...files.map((f) => f.path),
      "--target",
      "sha",
      "--title",
      expect.any(String),
      "--notes",
      expect.any(String),
      "--latest=false",
    );
    run.mockClear();
    writeFileSync(files[4].path, "tampered");
    expect(() => publishRelease(dir, "1.2.3", "sha", run)).toThrow(/checksum/);
    expect(run).not.toHaveBeenCalled();
  });

  it("checks new uploads before pruning only superseded installers and checksums", () => {
    const { dir, release } = fixture();
    const old = "Open-Artifacts-1.2.2-mac-x64.dmg";
    for (const name of [old, `${old}.sha256`, "notes.md"]) {
      release.assets.push({ ...release.assets[0], name });
    }
    const run = vi.fn((...args: string[]) => {
      if (args[1] === "delete-asset")
        release.assets = release.assets.filter((a) => a.name !== args[3]);
      return JSON.stringify(release);
    });
    publishRelease(dir, "1.2.3", "sha", run);
    expect(run.mock.calls.map((args) => args[1]).slice(0, 3)).toEqual([
      "view",
      "upload",
      "edit",
    ]);
    expect(
      run.mock.calls
        .filter((args) => args[1] === "delete-asset")
        .map((args) => args[3]),
    ).toEqual([old, `${old}.sha256`]);
  });

  it("refuses a ZIP-only release, altered digests and incorrect download URLs", () => {
    for (const change of [
      { name: "Open-Artifacts-1.2.3-win-x64.zip" },
      { digest: "sha256:bad" },
      { browser_download_url: "https://example.com" },
    ]) {
      const { files, release } = fixture();
      Object.assign(release.assets[4], change);
      expect(() => verifyRelease(release, files, "1.2.3")).toThrow(
        /verified installers/,
      );
    }
  });
});
