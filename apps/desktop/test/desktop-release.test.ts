import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDesktopRelease } from "@oa/shared/desktop-release";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  checkInstaller,
  mirrorPublishedReleaseToR2,
  publishRelease,
  releaseFiles,
  releaseNotes,
  signingFromEnv,
  verifyRelease,
} from "../scripts/desktop-release.mjs";
import {
  codeSignArgs,
  macSigning,
  notarizeMacRelease,
  notaryArgs,
  parseMacPackageArgs,
} from "../scripts/package-mac.mjs";
import {
  azureUninstallerSigner,
  parseWindowsArgs,
  preSignedUninstallerSigner,
  windowsSigner,
  writeWindowsChecksum,
} from "../scripts/package-win.mjs";

describe("Desktop release workflow signing & OIDC boundaries", () => {
  const yaml = readFileSync(
    new URL("../../../.github/workflows/desktop-release.yml", import.meta.url),
    "utf8",
  );
  const { jobs, permissions } = parse(yaml);
  const {
    prepare,
    "build-mac-arm64": buildMacArm64,
    "build-mac-x64": buildMacX64,
    "sign-mac": signMac,
    "verify-mac": verifyMac,
    "build-windows": buildWindows,
    "sign-windows-app": signWindowsApp,
    "package-windows": packageWindows,
    "sign-windows": signWindows,
    "verify-windows": verifyWindows,
    "publish-release": publishReleaseJob,
  } = jobs;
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

  it("locks prepare, signing, and publish jobs to main and the production environment", () => {
    expect(permissions).toEqual({ contents: "read" });
    expect(prepare.if).toBe("github.ref == 'refs/heads/main'");
    for (const job of [prepare, signMac, signWindowsApp, signWindows]) {
      expect(job.environment).toBe("production");
    }
    expect(publishReleaseJob.environment).toBe("release-app");
    expect(publishReleaseJob.if).toContain("github.ref == 'refs/heads/main'");
    expect(publishReleaseJob.permissions).toEqual({ contents: "read" });
    for (const job of [
      buildMacArm64,
      buildMacX64,
      verifyMac,
      buildWindows,
      packageWindows,
      verifyWindows,
    ]) {
      expect(job.environment).toBeUndefined();
      expect(job.permissions).toBeUndefined();
      expect(JSON.stringify(job)).not.toContain("secrets.");
      expect(JSON.stringify(job)).not.toContain("id-token");
    }
  });

  it("isolates signing runners from pnpm install and workspace build scripts", () => {
    for (const job of [signMac, signWindowsApp, signWindows]) {
      const serialized = JSON.stringify(job);
      expect(serialized).not.toContain("pnpm/action-setup");
      expect(serialized).not.toMatch(/\bpnpm\b/);
      expect(serialized).not.toContain("npm install");
      expect(job.steps[0].with.ref).toContain("needs.prepare.outputs.sha");
    }
    for (const job of [
      buildMacArm64,
      buildMacX64,
      verifyMac,
      buildWindows,
      packageWindows,
      verifyWindows,
      publishReleaseJob,
    ]) {
      const installs = (job.steps as { run?: string }[]).filter((s) =>
        /\bpnpm\b.*\binstall\b/.test(s.run ?? ""),
      );
      expect(installs.length).toBeGreaterThan(0);
      for (const step of installs) {
        expect(step.run).toContain("--frozen-lockfile");
        expect(step.run).toContain("--ignore-scripts");
      }
    }
  });

  it("verifies SHA-256 integrity on every unsigned-to-signing handoff before importing credentials", () => {
    type Step = {
      id?: string;
      name?: string;
      run?: string;
      uses?: string;
      env?: Record<string, string>;
    };
    // 1. macOS: build-mac-{arm64,x64} -> sign-mac
    for (const [arch, job] of [
      ["arm64", buildMacArm64],
      ["x64", buildMacX64],
    ] as const) {
      expect(job.outputs?.tar_sha256).toContain(
        "steps.build.outputs.tar_sha256",
      );
      const buildStep = (job.steps as Step[]).find((s) => s.id === "build");
      expect(buildStep?.run, arch).toContain("COPYFILE_DISABLE=1 tar -cf");
      expect(buildStep?.run, arch).toContain("shasum -a 256");
    }
    const signMacSteps: Step[] = signMac.steps;
    const verifyMacIdx = signMacSteps.findIndex((s) =>
      s.run?.includes("EXPECTED_TAR_SHA256"),
    );
    const importAppleIdx = signMacSteps.findIndex((s) =>
      s.run?.includes("APPLE_CERT_P12_BASE64"),
    );
    expect(verifyMacIdx).toBeGreaterThan(-1);
    expect(verifyMacIdx).toBeLessThan(importAppleIdx);
    expect(signMacSteps[verifyMacIdx].env?.EXPECTED_TAR_SHA256).toContain(
      "needs.build-mac-arm64.outputs.tar_sha256",
    );
    expect(signMacSteps[verifyMacIdx].env?.EXPECTED_TAR_SHA256).toContain(
      "needs.build-mac-x64.outputs.tar_sha256",
    );
    expect(signMacSteps[verifyMacIdx].run).toContain('tar -tf "$archive"');
    expect(signMacSteps[verifyMacIdx].run).toContain('"Open Artifacts.app/"*');
    expect(signMacSteps[verifyMacIdx].run).toContain("*/../*");

    // 2. Windows app: build-windows -> sign-windows-app
    expect(buildWindows.outputs).toEqual({
      exe_sha256: "${{ steps.digests.outputs.exe_sha256 }}",
      node_sha256: "${{ steps.digests.outputs.node_sha256 }}",
      uninstaller_sha256: "${{ steps.digests.outputs.uninstaller_sha256 }}",
    });
    const signAppSteps: Step[] = signWindowsApp.steps;
    const verifyAppIdx = signAppSteps.findIndex((s) =>
      s.run?.includes("EXPECTED_EXE_SHA256"),
    );
    const appPfxIdx = signAppSteps.findIndex((s) =>
      s.run?.includes("Import-PfxCertificate"),
    );
    const appAzureIdx = signAppSteps.findIndex((s) =>
      s.uses?.startsWith("azure/login@"),
    );
    expect(verifyAppIdx).toBeGreaterThan(-1);
    expect(verifyAppIdx).toBeLessThan(appPfxIdx);
    expect(verifyAppIdx).toBeLessThan(appAzureIdx);
    expect(signAppSteps[verifyAppIdx].env).toEqual({
      EXPECTED_EXE_SHA256: "${{ needs.build-windows.outputs.exe_sha256 }}",
      EXPECTED_NODE_SHA256: "${{ needs.build-windows.outputs.node_sha256 }}",
      EXPECTED_UNINSTALLER_SHA256:
        "${{ needs.build-windows.outputs.uninstaller_sha256 }}",
    });
    expect(signAppSteps[verifyAppIdx].run).toContain(
      "Get-FileHash -Algorithm SHA256",
    );

    // 3. Windows installer: package-windows -> sign-windows
    expect(packageWindows.outputs).toEqual({
      setup_name: "${{ steps.digests.outputs.setup_name }}",
      setup_sha256: "${{ steps.digests.outputs.setup_sha256 }}",
    });
    const signSetupSteps: Step[] = signWindows.steps;
    const verifySetupIdx = signSetupSteps.findIndex((s) =>
      s.run?.includes("EXPECTED_SETUP_SHA256"),
    );
    const setupPfxIdx = signSetupSteps.findIndex((s) =>
      s.run?.includes("Import-PfxCertificate"),
    );
    const setupAzureIdx = signSetupSteps.findIndex((s) =>
      s.uses?.startsWith("azure/login@"),
    );
    const setupSignActionIdx = signSetupSteps.findIndex((s) =>
      s.uses?.startsWith("azure/artifact-signing-action@"),
    );
    expect(verifySetupIdx).toBeGreaterThan(-1);
    expect(verifySetupIdx).toBeLessThan(setupPfxIdx);
    expect(verifySetupIdx).toBeLessThan(setupAzureIdx);
    expect(verifySetupIdx).toBeLessThan(setupSignActionIdx);
    expect(signSetupSteps[verifySetupIdx].env).toEqual({
      EXPECTED_SETUP_NAME: "${{ needs.package-windows.outputs.setup_name }}",
      EXPECTED_SETUP_SHA256:
        "${{ needs.package-windows.outputs.setup_sha256 }}",
    });
    expect(signSetupSteps[verifySetupIdx].run).toContain("$setup.Count -ne 1");
    expect(signSetupSteps[verifySetupIdx].run).toContain("EXPECTED_SETUP_NAME");
    expect(signSetupSteps[verifySetupIdx].run).toContain(
      "Get-FileHash -Algorithm SHA256",
    );
  });

  it("uses only the six named Azure secrets and scopes OIDC to the isolated Windows signing jobs", () => {
    expect(signWindowsApp.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(signWindows.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(yaml.match(/id-token:/g)).toHaveLength(2);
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
    for (const job of [
      signWindowsApp,
      packageWindows,
      signWindows,
      verifyWindows,
    ]) {
      expect(job.env.WIN_SIGN_MODE).toContain("needs.prepare.outputs.win_mode");
    }
    const source = prepare.steps.find(
      (s: { id?: string }) => s.id === "source",
    );
    expect(prepare.steps.indexOf(source)).toBeLessThan(
      prepare.steps.indexOf(preflight),
    );
    expect(source.run).toContain(
      "git merge-base --is-ancestor HEAD refs/remotes/origin/main",
    );
    expect(buildWindows.steps[0].with.ref).toContain(
      "needs.prepare.outputs.sha",
    );
    expect(publishReleaseJob.needs).toEqual(
      expect.arrayContaining([
        "prepare",
        "sign-mac",
        "verify-mac",
        "sign-windows",
        "verify-windows",
      ]),
    );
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

  it("adds an allow_unsigned preview input that only relaxes the preflight requirements", () => {
    const { inputs } = parse(yaml).on.workflow_dispatch;
    expect(inputs.allow_unsigned).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(inputs.allow_unsigned.description).toMatch(/preview/i);
    expect(inputs.allow_unsigned.description).toMatch(/unsigned/i);
    expect(preflight.env.REQUIRE_MAC).toBe(
      "${{ !inputs.allow_unsigned && (inputs.require_mac_signing || inputs.publish) }}",
    );
    expect(preflight.env.REQUIRE_WIN).toBe(
      "${{ !inputs.allow_unsigned && (inputs.require_win_signing || inputs.publish) }}",
    );
    expect(Object.keys(preflight.env).sort()).not.toContain("ALLOW_UNSIGNED");
    // Partial credentials fail regardless of the preview input.
    expect(preflight.run).toContain('|| "$mac" == partial');
    expect(preflight.run).toContain('|| "$pfx" == partial');
  });

  it("declares the achieved signing to the publisher and keeps strict publishing the default", () => {
    const app = publishReleaseJob.steps.find(
      (s: { id?: string }) => s.id === "app",
    );
    expect(app?.uses).toMatch(
      /^actions\/create-github-app-token@[0-9a-f]{40}$/,
    );
    expect(app?.with).toEqual({
      "app-id": secret("RELEASE_APP_ID"),
      "private-key": secret("RELEASE_APP_PRIVATE_KEY"),
      owner: "${{ github.repository_owner }}",
      repositories: "${{ github.event.repository.name }}",
      "permission-contents": "write",
    });
    const step = publishReleaseJob.steps.find((s: { env?: object }) =>
      JSON.stringify(s.env ?? {}).includes("SOURCE_SHA"),
    );
    expect(step.env).toMatchObject({
      GH_TOKEN: "${{ steps.app.outputs.token }}",
      MAC_SIGNED: "${{ needs.prepare.outputs.mac }}",
      WIN_SIGNED: "${{ needs.prepare.outputs.win_mode != 'none' }}",
      ALLOW_UNSIGNED: "${{ inputs.allow_unsigned }}",
      CLOUDFLARE_ACCOUNT_ID: secret("CLOUDFLARE_ACCOUNT_ID"),
      R2_DOWNLOADS_ACCESS_KEY_ID: secret("R2_DOWNLOADS_ACCESS_KEY_ID"),
      R2_DOWNLOADS_SECRET_ACCESS_KEY: secret("R2_DOWNLOADS_SECRET_ACCESS_KEY"),
      R2_DOWNLOADS_BUCKET: "oa-desktop-downloads",
    });
    expect(step.run).toBe(
      "node apps/desktop/scripts/desktop-release.mjs --publish",
    );
    expect(publishReleaseJob.steps.indexOf(app)).toBeLessThan(
      publishReleaseJob.steps.indexOf(step),
    );
  });

  it("refreshes the landing site after publishing with a narrow, secret-free job", () => {
    const refresh = jobs["refresh-landing"];
    expect(refresh.needs).toEqual(["publish-release"]);
    expect(refresh.if).toBe(
      "always() && !cancelled() && inputs.publish == true && needs.publish-release.result == 'success'",
    );
    expect(refresh.permissions).toEqual({ contents: "read", actions: "write" });
    expect(refresh.environment).toBeUndefined();
    expect(refresh["timeout-minutes"]).toBeLessThanOrEqual(10);
    expect(JSON.stringify(refresh)).not.toContain("secrets.");
    expect(JSON.stringify(refresh)).not.toContain("id-token");
    expect(JSON.stringify(refresh)).not.toContain("continue-on-error");
    expect(permissions).toEqual({ contents: "read" });
    const [checkout, dispatch] = refresh.steps;
    expect(checkout.with.ref).toBe("${{ github.sha }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(dispatch.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      GH_REPO: "${{ github.repository }}",
    });
    expect(dispatch.run).toContain("scripts/ci/landing-refresh-tag.sh");
    expect(dispatch.run).toContain(
      'gh workflow run release-please.yml --ref main -f tag="$tag"',
    );
    expect(dispatch.run).toContain("::notice::");
    expect(dispatch.run).toContain("-f landing_only=true");
    expect(dispatch.run).toContain("--supports-signing");
    expect(dispatch.run).toContain("predates unsigned-preview labeling");
    // The honesty check runs before the dispatch.
    expect(dispatch.run.indexOf("--supports-signing")).toBeLessThan(
      dispatch.run.indexOf("gh workflow run"),
    );
    expect(dispatch.run).toContain("exit 0");
  });

  // Runs the real ubuntu-latest shell step. Preview runs with no credentials
  // and nothing required still build unsigned rehearsals.
  it.skipIf(process.platform === "win32")(
    "builds unsigned when nothing is required and no credentials exist",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "oa-sign-none-"));
      const output = join(dir, "output");
      try {
        writeFileSync(output, "");
        const result = spawnSync("bash", ["-c", preflight.run], {
          encoding: "utf8",
          env: {
            ...Object.fromEntries(
              Object.keys(preflight.env).map((key) => [key, ""]),
            ),
            REQUIRE_MAC: "false",
            REQUIRE_WIN: "false",
            GITHUB_REF: "refs/heads/main",
            GITHUB_OUTPUT: output,
          },
        });
        expect(result.status).toBe(0);
        const outputs = readFileSync(output, "utf8");
        expect(outputs).toMatch(/^mac=false$/m);
        expect(outputs).toMatch(/^win_mode=none$/m);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("signs the staged files, packages them, signs setup, verifies and hashes before smoke and upload", () => {
    type Step = {
      if?: string;
      run?: string;
      uses?: string;
      with?: Record<string, unknown>;
    };
    const buildSteps: Step[] = buildWindows.steps;
    const signAppSteps: Step[] = signWindowsApp.steps;
    const pkgSteps: Step[] = packageWindows.steps;
    const signSetupSteps: Step[] = signWindows.steps;
    const verifySteps: Step[] = verifyWindows.steps;

    expect(
      buildSteps.some((s) =>
        s.run?.includes("package:win --stage --extract-uninstaller"),
      ),
    ).toBe(true);

    for (const steps of [signAppSteps, signSetupSteps]) {
      const login = steps.find((s) => s.uses?.startsWith("azure/login@"));
      expect(login?.uses).toMatch(/^azure\/login@[a-f0-9]{40}$/);
      expect(login?.if).toBe("env.WIN_SIGN_MODE == 'azure'");
      expect(login?.with).toEqual({
        "client-id": secret("AZURE_CLIENT_ID"),
        "tenant-id": secret("AZURE_TENANT_ID"),
        "subscription-id": secret("AZURE_SUBSCRIPTION_ID"),
      });
      const action = steps.find((s) =>
        s.uses?.startsWith("azure/artifact-signing-action@"),
      );
      expect(action?.uses).toMatch(
        /^azure\/artifact-signing-action@[a-f0-9]{40}$/,
      );
      expect(action?.if).toBe("env.WIN_SIGN_MODE == 'azure'");
      expect(action?.with).toMatchObject({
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
      expect(
        steps.find((s) => s.run?.includes("Import-PfxCertificate"))?.if,
      ).toBe("env.WIN_SIGN_MODE == 'pfx'");
      expect(steps.find((s) => s.run?.includes("-DeleteKey"))?.if).toBe(
        "always() && env.WIN_SIGN_MODE == 'pfx'",
      );
    }

    const appSign = signAppSteps.find((s) =>
      s.uses?.startsWith("azure/artifact-signing-action@"),
    );
    expect(appSign?.with?.["files-folder-filter"]).toBe("Open Artifacts.exe");
    expect(appSign?.with?.files).toContain("resources\\runtime\\node.exe");
    expect(appSign?.with?.files).toContain("uninstaller.exe");
    expect(
      signAppSteps.some(
        (s) =>
          s.run?.includes("verify-win-signature.ps1") &&
          s.run?.includes("uninstaller.exe"),
      ),
    ).toBe(true);

    expect(
      pkgSteps.some(
        (s) =>
          s.run?.includes("package:win --installer --pre-signed-app") &&
          s.if === "env.WIN_SIGN_MODE != 'none'",
      ),
    ).toBe(true);
    expect(
      pkgSteps.some(
        (s) =>
          s.run?.includes("package:win --installer --pre-staged") &&
          s.if === "env.WIN_SIGN_MODE == 'none'",
      ),
    ).toBe(true);

    const setupSign = signSetupSteps.find((s) =>
      s.uses?.startsWith("azure/artifact-signing-action@"),
    );
    expect(setupSign?.with?.["files-folder-filter"]).toBe("*-setup.exe");
    const setupVerifyIdx = signSetupSteps.findIndex((s) =>
      s.run?.includes("verify-win-signature.ps1"),
    );
    const checksumIdx = signSetupSteps.findIndex((s) =>
      s.run?.includes("--checksum"),
    );
    const uploadIdx = signSetupSteps.findIndex((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(setupVerifyIdx).toBeGreaterThan(
      signSetupSteps.indexOf(setupSign as Step),
    );
    expect(checksumIdx).toBeGreaterThan(setupVerifyIdx);
    expect(uploadIdx).toBeGreaterThan(checksumIdx);
    expect(
      verifySteps.some((s) => s.run?.includes("verify-packaged-win.ps1")),
    ).toBe(true);
  });

  it("guards every job reachable from sign-windows-app against transitive skip propagation (#5701)", () => {
    type Job = { needs?: string | string[]; if?: string };
    const allJobs = jobs as Record<string, Job>;
    const depsOf = (job: Job) =>
      Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];

    // Find every job transitively reachable from sign-windows-app.
    const reachable = new Set<string>();
    const queue = ["sign-windows-app"];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      for (const [name, job] of Object.entries(allJobs)) {
        if (!reachable.has(name) && depsOf(job).includes(current)) {
          reachable.add(name);
          queue.push(name);
        }
      }
    }
    expect([...reachable].sort()).toEqual([
      "package-windows",
      "publish-release",
      "refresh-landing",
      "sign-windows",
      "verify-windows",
    ]);

    // Every reachable job must opt out of GitHub Actions' implicit success()
    // wrapper (which skips downstream jobs when a transitive ancestor was
    // skipped) and explicitly guard on !cancelled() plus every direct need.
    for (const name of reachable) {
      const expr = allJobs[name].if ?? "";
      expect(expr, `${name}.if must call always()`).toContain("always()");
      expect(expr, `${name}.if must check !cancelled()`).toContain(
        "!cancelled()",
      );
      for (const dep of depsOf(allJobs[name])) {
        expect(expr, `${name}.if must check needs.${dep}.result`).toContain(
          `needs.${dep}.result == 'success'`,
        );
      }
    }

    // Minimal recursive-descent evaluator for GitHub Actions job `if` syntax.
    type EvalCtx = {
      cancelled: boolean;
      github: { ref: string };
      inputs: { publish: boolean };
      needs: Record<
        string,
        { result: string; outputs?: Record<string, string> }
      >;
    };
    const evalIf = (raw: string | undefined, ctx: EvalCtx): boolean => {
      if (!raw) throw new Error("Expected explicit job if expression");
      const tokens =
        raw.match(/&&|\|\||==|!=|[()!]|'[^']*'|[A-Za-z_][A-Za-z0-9_.-]*/g) ??
        [];
      let i = 0;
      const peek = () => tokens[i];
      const next = () => tokens[i++];
      const parseOr = (): boolean => {
        let val = parseAnd();
        while (peek() === "||") {
          next();
          val = parseAnd() || val;
        }
        return val;
      };
      const parseAnd = (): boolean => {
        let val = parseUnary();
        while (peek() === "&&") {
          next();
          val = parseUnary() && val;
        }
        return val;
      };
      const parseUnary = (): boolean => {
        if (peek() === "!") {
          next();
          return !parseUnary();
        }
        return Boolean(parseCompare());
      };
      const parseCompare = (): unknown => {
        const left = parsePrimary();
        if (peek() === "==" || peek() === "!=") {
          const op = next();
          const right = parsePrimary();
          return op === "==" ? left === right : left !== right;
        }
        return left;
      };
      const parsePrimary = (): unknown => {
        const tok = next();
        if (tok === "(") {
          const val = parseOr();
          if (next() !== ")") throw new Error(`Unclosed paren in: ${raw}`);
          return val;
        }
        if (tok === "always" && peek() === "(") {
          next();
          next();
          return true;
        }
        if (tok === "cancelled" && peek() === "(") {
          next();
          next();
          return ctx.cancelled;
        }
        if (tok === "true") return true;
        if (tok === "false") return false;
        if (tok?.startsWith("'") && tok.endsWith("'")) return tok.slice(1, -1);
        const parts = (tok ?? "").split(".");
        let cur: unknown = ctx;
        for (const p of parts) {
          if (cur && typeof cur === "object") {
            cur = (cur as Record<string, unknown>)[p];
          } else {
            return undefined;
          }
        }
        return cur;
      };
      const result = parseOr();
      if (i !== tokens.length) {
        throw new Error(`Unexpected token '${tokens[i]}' in: ${raw}`);
      }
      return result;
    };

    const runOrder = [
      "package-windows",
      "sign-windows",
      "verify-windows",
      "publish-release",
      "refresh-landing",
    ] as const;

    const simulate = (opts: {
      winMode: "none" | "azure" | "pfx";
      publish: boolean;
      cancelled?: boolean;
      overrides?: Record<string, string>;
    }) => {
      const results: Record<string, string> = {
        prepare: "success",
        "build-mac-arm64": "success",
        "build-mac-x64": "success",
        "sign-mac": "success",
        "verify-mac": "success",
        "build-windows": "success",
        "sign-windows-app": opts.winMode === "none" ? "skipped" : "success",
        ...opts.overrides,
      };
      const ctx: EvalCtx = {
        cancelled: opts.cancelled ?? false,
        github: { ref: "refs/heads/main" },
        inputs: { publish: opts.publish },
        needs: Object.fromEntries(
          Object.entries(results).map(([k, result]) => [
            k,
            {
              result,
              ...(k === "prepare"
                ? { outputs: { win_mode: opts.winMode } }
                : {}),
            },
          ]),
        ),
      };
      for (const name of runOrder) {
        if (opts.overrides && name in opts.overrides) {
          ctx.needs[name] = { result: opts.overrides[name] };
          results[name] = opts.overrides[name];
          continue;
        }
        const runs = evalIf(allJobs[name].if, ctx);
        const outcome = runs ? "success" : "skipped";
        results[name] = outcome;
        ctx.needs[name] = { result: outcome };
      }
      return results;
    };

    // Unsigned preview publish: sign-windows-app is skipped, everything else runs.
    const unsignedPublish = simulate({ winMode: "none", publish: true });
    for (const name of runOrder) {
      expect(unsignedPublish[name], name).toBe("success");
    }

    // Unsigned rehearsal (publish=false): Windows packaging/signing/verify run, publish & refresh skip.
    const unsignedRehearsal = simulate({ winMode: "none", publish: false });
    expect(unsignedRehearsal["package-windows"]).toBe("success");
    expect(unsignedRehearsal["sign-windows"]).toBe("success");
    expect(unsignedRehearsal["verify-windows"]).toBe("success");
    expect(unsignedRehearsal["publish-release"]).toBe("skipped");
    expect(unsignedRehearsal["refresh-landing"]).toBe("skipped");

    // Signed publish: all run.
    for (const winMode of ["azure", "pfx"] as const) {
      const signed = simulate({ winMode, publish: true });
      for (const name of runOrder) expect(signed[name], name).toBe("success");
      // Refuses to skip sign-windows-app when signing credentials exist.
      const unexpectedSkip = simulate({
        winMode,
        publish: true,
        overrides: { "sign-windows-app": "skipped" },
      });
      for (const name of runOrder) {
        expect(unexpectedSkip[name], `${winMode}:${name}`).toBe("skipped");
      }
    }

    // Cancelled workflow stops every reachable job.
    const cancelled = simulate({
      winMode: "none",
      publish: true,
      cancelled: true,
    });
    for (const name of runOrder) {
      expect(cancelled[name], `cancelled:${name}`).toBe("skipped");
    }

    // Non-main dispatch (prepare skipped) stops every reachable job.
    const skippedPrepare = simulate({
      winMode: "none",
      publish: true,
      overrides: { prepare: "skipped" },
    });
    for (const name of runOrder) {
      expect(skippedPrepare[name], `prepare-skipped:${name}`).toBe("skipped");
    }

    // Any failed or skipped direct dependency blocks publish-release and refresh-landing.
    for (const dep of [
      "prepare",
      "build-mac-arm64",
      "build-mac-x64",
      "sign-mac",
      "verify-mac",
      "build-windows",
      "package-windows",
      "sign-windows",
      "verify-windows",
    ]) {
      const depResults =
        dep === "build-mac-arm64" || dep === "build-mac-x64"
          ? { [dep]: "failure", "sign-mac": "skipped", "verify-mac": "skipped" }
          : { [dep]: "failure" };
      const failed = simulate({
        winMode: "none",
        publish: true,
        overrides: depResults,
      });
      expect(failed["publish-release"], `dep=${dep}`).toBe("skipped");
      expect(failed["refresh-landing"], `dep=${dep}`).toBe("skipped");
    }

    // Failed publish-release blocks refresh-landing.
    const failedPublish = simulate({
      winMode: "none",
      publish: true,
      overrides: { "publish-release": "failure" },
    });
    expect(failedPublish["refresh-landing"]).toBe("skipped");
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

  it("substitutes only the pre-signed uninstaller in isolated Windows packaging", () => {
    const setup = join("release path", "Desktop-setup.exe");
    const uninstaller = join("release path", "Desktop-setup.__uninstaller.exe");
    const signed = join("release path", "uninstaller.exe");
    const copy = vi.fn();
    const sign = preSignedUninstallerSigner(setup, signed, copy, () => true);
    sign(setup);
    expect(copy).not.toHaveBeenCalled();
    expect(() => sign("unexpected.exe")).toThrow(/Unexpected NSIS/);
    sign(uninstaller);
    expect(copy).toHaveBeenCalledWith(signed, uninstaller);
    const missing = preSignedUninstallerSigner(
      setup,
      signed,
      copy,
      () => false,
    );
    expect(() => missing(uninstaller)).toThrow(/Missing pre-signed/);
  });

  it("validates staged packaging flags for macOS and Windows", () => {
    expect(
      parseMacPackageArgs([
        "node",
        "package-mac.mjs",
        "--arch",
        "arm64",
        "--stage",
      ]),
    ).toEqual({
      arch: "arm64",
      stage: true,
      signStaged: false,
    });
    expect(
      parseMacPackageArgs([
        "node",
        "package-mac.mjs",
        "--arch",
        "x64",
        "--sign-staged",
      ]),
    ).toEqual({
      arch: "x64",
      stage: false,
      signStaged: true,
    });
    expect(() =>
      parseMacPackageArgs([
        "node",
        "package-mac.mjs",
        "--stage",
        "--sign-staged",
      ]),
    ).toThrow(/cannot be combined/);

    expect(
      parseWindowsArgs(["--stage", "--extract-uninstaller"]),
    ).toMatchObject({
      stage: true,
      extractUninstaller: true,
    });
    expect(parseWindowsArgs(["--installer", "--pre-signed-app"])).toMatchObject(
      {
        installer: true,
        preSignedApp: true,
      },
    );
    expect(parseWindowsArgs(["--installer", "--pre-staged"])).toMatchObject({
      installer: true,
      preStaged: true,
    });
    expect(() => parseWindowsArgs(["--extract-uninstaller"])).toThrow(
      /requires --stage/,
    );
    expect(() => parseWindowsArgs(["--pre-signed-app"])).toThrow(
      /require --installer/,
    );
    expect(() =>
      parseWindowsArgs(["--installer", "--azure", "--pre-signed-app"]),
    ).toThrow(/mutually exclusive/);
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

const marker = (mac: string, win: string) =>
  `<!-- oa-desktop-signing: mac=${mac} win=${win} -->`;

describe("immutable v*-desktop release publishing", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  function fixture(
    signing: { mac: "signed" | "unsigned"; win: "signed" | "unsigned" } = {
      mac: "signed",
      win: "signed",
    },
    tag = "v1.2.3-desktop",
  ) {
    const dir = mkdtempSync(join(tmpdir(), "oa-release-"));
    dirs.push(dir);
    const files = ["mac-arm64", "mac-x64", "win-x64"].flatMap((id) => {
      const root = join(dir, id);
      mkdirSync(root);
      const name = `Open-Artifacts-1.2.3-${id}${id === "win-x64" ? "-setup.exe" : ".dmg"}`;
      const digest = createHash("sha256").update(id).digest("hex");
      writeFileSync(join(root, name), id);
      writeFileSync(join(root, `${name}.sha256`), `${digest}  ${name}\n`);
      if (id !== "win-x64" && signing.mac === "signed") {
        const zip = name.replace(".dmg", ".zip");
        writeFileSync(join(root, zip), id);
        writeFileSync(join(root, `${zip}.sha256`), `${digest}  ${zip}\n`);
      }
      return checkInstaller(root, id, "1.2.3");
    });
    const release = {
      tag_name: tag,
      draft: false,
      prerelease: false,
      assets: files.map(({ name, digest }) => ({
        name,
        digest: `sha256:${digest}`,
        size: 10,
        state: "uploaded",
        browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/${tag}/${name}`,
      })),
    };
    return { dir, files, release, tag };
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

  it("hashes both stapled ZIPs and the signed setup, with a matching blockmap", async () => {
    const { dir } = fixture();
    const files = await releaseFiles(dir, "1.2.3");
    for (const name of ["latest-mac.yml", "latest.yml"]) {
      const info = parse(readFileSync(join(dir, name), "utf8"));
      expect(info.version).toBe("1.2.3");
      expect(info.files.map((f: { url: string }) => f.url)).toEqual(
        (name === "latest.yml"
          ? ["win-x64-setup.exe"]
          : ["mac-arm64.zip", "mac-x64.zip"]
        ).map((s) => `Open-Artifacts-1.2.3-${s}`),
      );
      for (const entry of info.files) {
        const file = files.find((f) => f.name === entry.url);
        if (!file) throw new Error("Missing feed asset");
        const bytes = readFileSync(file.path);
        expect(entry.sha512).toBe(
          createHash("sha512").update(bytes).digest("base64"),
        );
        expect(entry.size).toBe(bytes.length);
      }
    }
    const map = files.find((f) => f.name.endsWith(".exe.blockmap"));
    if (!map) throw new Error("Missing blockmap");
    const { gunzipSync } = await import("node:zlib");
    expect(
      JSON.parse(gunzipSync(readFileSync(map.path)).toString()).files[0].sizes,
    ).toEqual([7]);
    writeFileSync(
      join(dir, "mac-x64", "Open-Artifacts-1.2.3-mac-x64.zip"),
      "tampered",
    );
    const run = vi.fn();
    await expect(publishRelease(dir, "1.2.3", "sha", run)).rejects.toThrow(
      /checksum/,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("requires macOS ZIPs when mac is signed and skips auto-update manifests when unsigned (#5701)", async () => {
    const baseNames = [
      "Open-Artifacts-1.2.3-mac-arm64.dmg",
      "Open-Artifacts-1.2.3-mac-arm64.dmg.sha256",
      "Open-Artifacts-1.2.3-mac-x64.dmg",
      "Open-Artifacts-1.2.3-mac-x64.dmg.sha256",
      "Open-Artifacts-1.2.3-win-x64-setup.exe",
      "Open-Artifacts-1.2.3-win-x64-setup.exe.sha256",
    ];
    const macUpdateNames = [
      "Open-Artifacts-1.2.3-mac-arm64.zip",
      "Open-Artifacts-1.2.3-mac-x64.zip",
      "latest-mac.yml",
    ];
    const winUpdateNames = [
      "Open-Artifacts-1.2.3-win-x64-setup.exe.blockmap",
      "latest.yml",
    ];

    // Signed mac fails if its ZIP archives are absent.
    const missingZip = fixture({ mac: "unsigned", win: "unsigned" });
    await expect(
      releaseFiles(missingZip.dir, "1.2.3", { mac: "signed", win: "signed" }),
    ).rejects.toThrow(/ENOENT/);

    // Invalid signing status fails closed.
    await expect(
      releaseFiles(missingZip.dir, "1.2.3", {
        mac: "maybe",
        win: "unsigned",
      } as never),
    ).rejects.toThrow(/Invalid mac signing status/);

    // Both unsigned: only the 6 installers + sidecars, no manifests or blockmap.
    const bothUnsigned = fixture({ mac: "unsigned", win: "unsigned" });
    const unsignedFiles = await releaseFiles(bothUnsigned.dir, "1.2.3", {
      mac: "unsigned",
      win: "unsigned",
    });
    expect(unsignedFiles.map((f) => f.name)).toEqual(baseNames);
    expect(existsSync(join(bothUnsigned.dir, "latest-mac.yml"))).toBe(false);
    expect(existsSync(join(bothUnsigned.dir, "latest.yml"))).toBe(false);
    expect(
      existsSync(
        join(
          bothUnsigned.dir,
          "win-x64",
          "Open-Artifacts-1.2.3-win-x64-setup.exe.blockmap",
        ),
      ),
    ).toBe(false);
    const parsed = parseDesktopRelease({
      tag_name: "v1.2.3-desktop",
      draft: false,
      prerelease: false,
      body: releaseNotes("sha", { mac: "unsigned", win: "unsigned" }),
      assets: unsignedFiles.map(({ name, digest }) => ({
        name,
        digest: `sha256:${digest}`,
        size: 10,
        state: "uploaded",
        browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/${name}`,
      })),
    });
    expect(parsed?.version).toBe("1.2.3");
    expect(parsed?.tag).toBe("v1.2.3-desktop");
    expect(parsed?.signing).toEqual({ mac: "unsigned", win: "unsigned" });
    expect([...(parsed?.downloads.keys() ?? [])]).toEqual([
      "mac-arm64",
      "mac-x64",
      "win-x64",
    ]);

    // Mixed: mac signed, win unsigned -> includes mac ZIPs + latest-mac.yml only.
    const macOnly = fixture({ mac: "signed", win: "unsigned" });
    const macOnlyFiles = await releaseFiles(macOnly.dir, "1.2.3", {
      mac: "signed",
      win: "unsigned",
    });
    expect(macOnlyFiles.map((f) => f.name)).toEqual([
      ...baseNames,
      ...macUpdateNames,
    ]);
    expect(existsSync(join(macOnly.dir, "latest-mac.yml"))).toBe(true);
    expect(existsSync(join(macOnly.dir, "latest.yml"))).toBe(false);
    expect(
      existsSync(
        join(
          macOnly.dir,
          "win-x64",
          "Open-Artifacts-1.2.3-win-x64-setup.exe.blockmap",
        ),
      ),
    ).toBe(false);

    // Mixed: mac unsigned (no ZIPs), win signed -> includes blockmap + latest.yml only.
    const winOnly = fixture({ mac: "unsigned", win: "signed" });
    const winOnlyFiles = await releaseFiles(winOnly.dir, "1.2.3", {
      mac: "unsigned",
      win: "signed",
    });
    expect(winOnlyFiles.map((f) => f.name)).toEqual([
      ...baseNames,
      ...winUpdateNames,
    ]);
    expect(existsSync(join(winOnly.dir, "latest-mac.yml"))).toBe(false);
    expect(existsSync(join(winOnly.dir, "latest.yml"))).toBe(true);
  });

  it("publishes a brand-new immutable v*-desktop tag without mutating or deleting any tag", async () => {
    const { dir, release } = fixture();
    const files = await releaseFiles(dir, "1.2.3");
    const assets = files.map(({ name, digest }) => ({
      ...release.assets[0],
      name,
      digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/${name}`,
    }));
    const signedBody = marker("signed", "signed");
    const pause = vi.fn(async () => {});
    const uploadBase =
      "https://uploads.github.com/repos/open-artifacts-ai/open-artifacts/releases/42/assets";
    const run = vi.fn((...args: string[]) => {
      if (args[0] === "api" && String(args[2]).includes("matching-refs/tags/"))
        return "";
      if (
        args[0] === "api" &&
        args[2] === "POST" &&
        args[3] === "repos/{owner}/{repo}/releases"
      )
        return JSON.stringify({
          id: 42,
          draft: true,
          tag_name: "v1.2.3-desktop",
          target_commitish: "sha",
          upload_url: `${uploadBase}{?name,label}`,
        });
      if (
        args[0] === "api" &&
        args[2] === "POST" &&
        args[3].startsWith(uploadBase)
      )
        return JSON.stringify({ id: 100 });
      if (args[1] === "repos/{owner}/{repo}/releases/42")
        return JSON.stringify({
          id: 42,
          draft: true,
          tag_name: "v1.2.3-desktop",
          target_commitish: "sha",
          assets,
          body: signedBody,
        });
      if (args.includes("PATCH")) return "";
      if (args[1] === "repos/{owner}/{repo}/releases/tags/v1.2.3-desktop")
        return JSON.stringify({
          ...release,
          id: 42,
          tag_name: "v1.2.3-desktop",
          assets,
          body: signedBody,
        });
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    });
    const publishedTag = await publishRelease(dir, "1.2.3", "sha", run, pause);
    expect(publishedTag).toBe("v1.2.3-desktop");
    expect(pause).not.toHaveBeenCalled();
    expect(
      run.mock.calls.find((c) => c[3] === "repos/{owner}/{repo}/releases"),
    ).toEqual([
      "api",
      "--method",
      "POST",
      "repos/{owner}/{repo}/releases",
      "-f",
      "tag_name=v1.2.3-desktop",
      "-f",
      "target_commitish=sha",
      "-f",
      "name=Open Artifacts Desktop 1.2.3",
      "-f",
      expect.stringContaining("body="),
      "-F",
      "draft=true",
      "-F",
      "prerelease=false",
      "-f",
      "make_latest=false",
    ]);
    expect(
      run.mock.calls.filter(
        (c) => c[2] === "POST" && String(c[3]).startsWith(uploadBase),
      ),
    ).toHaveLength(files.length);
    const patches = run.mock.calls.filter((c) => c.includes("PATCH"));
    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual([
      "api",
      "--method",
      "PATCH",
      "repos/{owner}/{repo}/releases/42",
      "-F",
      "draft=false",
      "-F",
      "prerelease=false",
      "-f",
      "make_latest=false",
    ]);
    // Never uses ambiguous gh release view, renames any tag, or deletes a published release.
    expect(
      run.mock.calls.some((c) =>
        c.some(
          (arg) =>
            arg === "view" ||
            arg.startsWith("tag_name=desktop-") ||
            arg === "DELETE",
        ),
      ),
    ).toBe(false);
  });

  it("cleans up the unpublished draft on target_commitish mismatch or upload failure", async () => {
    const { dir, release } = fixture();
    const files = await releaseFiles(dir, "1.2.3");
    const assets = files.map(({ name, digest }) => ({
      ...release.assets[0],
      name,
      digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/${name}`,
    }));
    const uploadBase =
      "https://uploads.github.com/repos/open-artifacts-ai/open-artifacts/releases/77/assets";
    const deleted: string[] = [];
    let failUpload = false;
    let wrongSha = true;
    const run = vi.fn((...args: string[]) => {
      if (args[0] === "api" && String(args[2]).includes("matching-refs/tags/"))
        return "";
      if (args[2] === "POST" && args[3] === "repos/{owner}/{repo}/releases")
        return JSON.stringify({
          id: 77,
          draft: true,
          tag_name: "v1.2.3-desktop",
          target_commitish: "sha",
          upload_url: `${uploadBase}{?name,label}`,
        });
      if (args[2] === "POST" && String(args[3]).startsWith(uploadBase)) {
        if (failUpload) throw new Error("upload failed");
        return JSON.stringify({ id: 100 });
      }
      if (args[1] === "repos/{owner}/{repo}/releases/77")
        return JSON.stringify({
          id: 77,
          draft: true,
          tag_name: "v1.2.3-desktop",
          target_commitish: wrongSha ? "other-sha" : "sha",
          assets,
          body: marker("signed", "signed"),
        });
      if (args[2] === "DELETE") {
        deleted.push(args[3]);
        return "";
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    });

    await expect(publishRelease(dir, "1.2.3", "sha", run)).rejects.toThrow(
      /Incomplete desktop draft/,
    );
    expect(deleted).toEqual(["repos/{owner}/{repo}/releases/77"]);
    expect(run.mock.calls.some((c) => c.includes("PATCH"))).toBe(false);

    deleted.length = 0;
    wrongSha = false;
    failUpload = true;
    await expect(publishRelease(dir, "1.2.3", "sha", run)).rejects.toThrow(
      /upload failed/,
    );
    expect(deleted).toEqual(["repos/{owner}/{repo}/releases/77"]);
  });

  it("increments to v1.2.3-desktop.N when earlier immutable tags exist", async () => {
    const tag = "v1.2.3-desktop.2";
    const { dir, release } = fixture({ mac: "signed", win: "signed" }, tag);
    const files = await releaseFiles(dir, "1.2.3");
    const assets = files.map(({ name, digest }) => ({
      ...release.assets[0],
      name,
      digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/${tag}/${name}`,
    }));
    const signedBody = marker("signed", "signed");
    const uploadBase =
      "https://uploads.github.com/repos/open-artifacts-ai/open-artifacts/releases/99/assets";
    const run = vi.fn((...args: string[]) => {
      if (args[0] === "api" && String(args[2]).includes("matching-refs/tags/"))
        return "refs/tags/v1.2.3-desktop\nrefs/tags/v1.2.3-desktop.1\n";
      if (args[2] === "POST" && args[3] === "repos/{owner}/{repo}/releases")
        return JSON.stringify({
          id: 99,
          draft: true,
          tag_name: tag,
          target_commitish: "sha",
          upload_url: `${uploadBase}{?name,label}`,
        });
      if (args[2] === "POST" && String(args[3]).startsWith(uploadBase))
        return JSON.stringify({ id: 100 });
      if (args[1] === "repos/{owner}/{repo}/releases/99")
        return JSON.stringify({
          id: 99,
          draft: true,
          tag_name: tag,
          target_commitish: "sha",
          assets,
          body: signedBody,
        });
      if (args.includes("PATCH")) return "";
      if (args[1] === `repos/{owner}/{repo}/releases/tags/${tag}`)
        return JSON.stringify({
          ...release,
          id: 99,
          tag_name: tag,
          assets,
          body: signedBody,
        });
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    });
    expect(await publishRelease(dir, "1.2.3", "sha", run, async () => {})).toBe(
      tag,
    );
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

  // A happy-path gh double. Draft and live releases echo the given bodies.
  async function promotion(
    bodies: { draft?: string; live?: string } = {},
    signing?: { mac: "signed" | "unsigned"; win: "signed" | "unsigned" },
  ) {
    const declared = signing ?? { mac: "signed", win: "signed" };
    const tag = "v1.2.3-desktop";
    const { dir, release } = fixture(declared, tag);
    const files = await releaseFiles(dir, "1.2.3", declared);
    const assets = files.map(({ name, digest }) => ({
      ...release.assets[0],
      name,
      digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/${tag}/${name}`,
    }));
    const body = marker(declared.mac, declared.win);
    const uploadBase =
      "https://uploads.github.com/repos/open-artifacts-ai/open-artifacts/releases/2/assets";
    const run = vi.fn((...args: string[]) => {
      if (args[0] === "api" && String(args[2]).includes("matching-refs/tags/"))
        return "";
      if (args[2] === "POST" && args[3] === "repos/{owner}/{repo}/releases")
        return JSON.stringify({
          id: 2,
          draft: true,
          tag_name: tag,
          target_commitish: "sha",
          upload_url: `${uploadBase}{?name,label}`,
        });
      if (args[2] === "POST" && String(args[3]).startsWith(uploadBase))
        return JSON.stringify({ id: 100 });
      if (args[1] === "repos/{owner}/{repo}/releases/2")
        return JSON.stringify({
          id: 2,
          draft: true,
          tag_name: tag,
          target_commitish: "sha",
          assets,
          body: bodies.draft ?? body,
        });
      if (args.includes("PATCH") || args[2] === "DELETE") return "";
      return JSON.stringify({
        ...release,
        id: 2,
        tag_name: tag,
        assets,
        body: bodies.live ?? body,
      });
    });
    const notes = () => {
      const create =
        run.mock.calls.find(
          (c) => c[2] === "POST" && c[3] === "repos/{owner}/{repo}/releases",
        ) ?? [];
      return (create.find((arg) => arg.startsWith("body="))?.slice(5) ??
        "") as string;
    };
    const patches = () => run.mock.calls.filter((c) => c.includes("PATCH"));
    const publish = () =>
      signing
        ? publishRelease(dir, "1.2.3", "sha", run, async () => {}, signing)
        : publishRelease(dir, "1.2.3", "sha", run, async () => {});
    return { run, notes, patches, publish, release, assets, files };
  }

  it("defaults to signed on both platforms and writes the marker into the draft notes", async () => {
    const { publish, notes, patches } = await promotion();
    await publish();
    expect(notes()).toBe(
      [
        "Desktop build from sha.",
        "macOS: signed and notarized. Windows: signed.",
        marker("signed", "signed"),
      ].join("\n\n"),
    );
    expect(patches()).toHaveLength(1);
    expect(patches()[0]).toContain("make_latest=false");
  });

  it.each([
    [
      { mac: "unsigned", win: "unsigned" },
      "macOS: unsigned preview (verify the SHA-256 checksum before installing). Windows: unsigned preview (verify the SHA-256 checksum before installing).",
    ],
    [
      { mac: "signed", win: "unsigned" },
      "macOS: signed and notarized. Windows: unsigned preview (verify the SHA-256 checksum before installing).",
    ],
    [
      { mac: "unsigned", win: "signed" },
      "macOS: unsigned preview (verify the SHA-256 checksum before installing). Windows: signed.",
    ],
  ] as const)(
    "publishes the declared status %j and verifies it live",
    async (signing, line) => {
      const { publish, notes, patches } = await promotion({}, signing);
      await publish();
      const text = notes();
      expect(text).toBe(
        `Desktop build from sha.\n\n${line}\n\n${marker(signing.mac, signing.win)}`,
      );
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(patches()).toHaveLength(1);
    },
  );

  it("fails without mutating tags when the live release declares a different signing status", async () => {
    for (const live of [
      marker("signed", "unsigned"),
      marker("unsigned", "signed"),
      "Desktop build from sha.",
      `${marker("signed", "signed")}\n${marker("signed", "signed")}`,
    ]) {
      const { publish, patches } = await promotion({ live });
      await expect(publish()).rejects.toThrow(
        /verified installers|download check/,
      );
      expect(patches()).toHaveLength(1);
    }
    const { publish, patches } = await promotion(
      { live: marker("signed", "signed") },
      { mac: "signed", win: "unsigned" },
    );
    await expect(publish()).rejects.toThrow(/verified installers/);
    expect(patches()).toHaveLength(1);
  });

  it("refuses a draft whose notes lack the declared signing before publishing", async () => {
    const { publish, patches } = await promotion({
      draft: "Desktop build from sha.",
    });
    await expect(publish()).rejects.toThrow(/Incomplete desktop draft/);
    expect(patches()).toEqual([]);
  });

  it("checks the live signing in verifyRelease only when one is declared", () => {
    const { files, release } = fixture();
    const live = { ...release, body: marker("signed", "unsigned") };
    expect(() => verifyRelease(live, files, "1.2.3")).not.toThrow();
    expect(() =>
      verifyRelease(live, files, "1.2.3", { mac: "signed", win: "unsigned" }),
    ).not.toThrow();
    for (const signing of [
      { mac: "signed", win: "signed" },
      { mac: "unsigned", win: "unsigned" },
    ])
      expect(() => verifyRelease(live, files, "1.2.3", signing)).toThrow(
        /verified installers/,
      );
    // A legacy release without the marker never satisfies a declaration.
    expect(() =>
      verifyRelease(release, files, "1.2.3", { mac: "signed", win: "signed" }),
    ).toThrow(/verified installers/);
  });

  it("still rejects bad assets when a signing marker is present", () => {
    for (const change of [
      { digest: "sha256:bad" },
      { browser_download_url: "https://example.com" },
    ]) {
      const { files, release } = fixture();
      Object.assign(release.assets[4], change);
      expect(() =>
        verifyRelease(
          { ...release, body: marker("signed", "signed") },
          files,
          "1.2.3",
          { mac: "signed", win: "signed" },
        ),
      ).toThrow(/verified installers/);
    }
  });

  it("derives signing from the workflow environment and fails closed", () => {
    expect(signingFromEnv({ MAC_SIGNED: "true", WIN_SIGNED: "true" })).toEqual({
      mac: "signed",
      win: "signed",
    });
    expect(
      signingFromEnv({
        MAC_SIGNED: "true",
        WIN_SIGNED: "true",
        ALLOW_UNSIGNED: "false",
      }),
    ).toEqual({ mac: "signed", win: "signed" });
    const allow = { ALLOW_UNSIGNED: "true" };
    expect(
      signingFromEnv({ MAC_SIGNED: "false", WIN_SIGNED: "false", ...allow }),
    ).toEqual({ mac: "unsigned", win: "unsigned" });
    expect(
      signingFromEnv({ MAC_SIGNED: "true", WIN_SIGNED: "false", ...allow }),
    ).toEqual({ mac: "signed", win: "unsigned" });
    expect(
      signingFromEnv({ MAC_SIGNED: "false", WIN_SIGNED: "true", ...allow }),
    ).toEqual({ mac: "unsigned", win: "signed" });
    for (const env of [
      { MAC_SIGNED: "false", WIN_SIGNED: "true" },
      { MAC_SIGNED: "true", WIN_SIGNED: "false" },
      { MAC_SIGNED: "false", WIN_SIGNED: "false", ALLOW_UNSIGNED: "false" },
      { MAC_SIGNED: "false", WIN_SIGNED: "false", ALLOW_UNSIGNED: "" },
    ])
      expect(() => signingFromEnv(env), JSON.stringify(env)).toThrow(
        /without ALLOW_UNSIGNED=true/,
      );
    for (const env of [
      {},
      { MAC_SIGNED: "true" },
      { WIN_SIGNED: "true" },
      { MAC_SIGNED: "", WIN_SIGNED: "true" },
      { MAC_SIGNED: "TRUE", WIN_SIGNED: "true" },
      { MAC_SIGNED: "1", WIN_SIGNED: "true" },
      { MAC_SIGNED: "true", WIN_SIGNED: "yes", ...allow },
      { MAC_SIGNED: "true", WIN_SIGNED: "true", ALLOW_UNSIGNED: "yes" },
    ])
      expect(() => signingFromEnv(env), JSON.stringify(env)).toThrow(
        /must be "true" or "false"/,
      );
  });

  it("mirrors to R2 only after GitHub Release verification succeeds, skips cleanly when unset, and fails closed on partial R2 env", async () => {
    const { dir, release } = fixture();
    const files = await releaseFiles(dir, "1.2.3");
    const assets = files.map(({ name, digest }) => ({
      ...release.assets[0],
      name,
      digest: `sha256:${digest}`,
      browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/${name}`,
    }));
    const signedBody = marker("signed", "signed");
    const uploadBase =
      "https://uploads.github.com/repos/open-artifacts-ai/open-artifacts/releases/42/assets";
    const events: string[] = [];
    const makeRun = () =>
      vi.fn((...args: string[]) => {
        if (
          args[0] === "api" &&
          String(args[2]).includes("matching-refs/tags/")
        )
          return "";
        if (
          args[0] === "api" &&
          args[2] === "POST" &&
          args[3] === "repos/{owner}/{repo}/releases"
        ) {
          events.push("gh:create-draft");
          return JSON.stringify({
            id: 42,
            draft: true,
            tag_name: "v1.2.3-desktop",
            target_commitish: "sha",
            upload_url: `${uploadBase}{?name,label}`,
          });
        }
        if (
          args[0] === "api" &&
          args[2] === "POST" &&
          args[3].startsWith(uploadBase)
        )
          return JSON.stringify({ id: 100 });
        if (args[1] === "repos/{owner}/{repo}/releases/42")
          return JSON.stringify({
            id: 42,
            draft: true,
            tag_name: "v1.2.3-desktop",
            target_commitish: "sha",
            assets,
            body: signedBody,
          });
        if (args.includes("PATCH")) {
          events.push("gh:publish");
          return "";
        }
        if (args[1] === "repos/{owner}/{repo}/releases/tags/v1.2.3-desktop") {
          events.push("gh:verify-live");
          return JSON.stringify({
            ...release,
            id: 42,
            tag_name: "v1.2.3-desktop",
            published_at: "2026-12-28T17:00:00Z",
            assets,
            body: signedBody,
          });
        }
        throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      });

    // Partial R2 env fails closed before making any GitHub API call.
    const partialRun = makeRun();
    await expect(
      publishRelease(
        dir,
        "1.2.3",
        "sha",
        partialRun,
        async () => {},
        { mac: "signed", win: "signed" },
        { env: { R2_DOWNLOADS_ACCESS_KEY_ID: "only-key" } },
      ),
    ).rejects.toThrow(/Incomplete R2 credentials/);
    expect(partialRun).not.toHaveBeenCalled();

    // Direct malformed options.r2Config also fails closed before making any GitHub API call.
    const badCfgRun = makeRun();
    await expect(
      publishRelease(
        dir,
        "1.2.3",
        "sha",
        badCfgRun,
        async () => {},
        { mac: "signed", win: "signed" },
        {
          r2Config: {
            accountId: "bad",
            bucket: "oa-desktop-downloads",
            accessKeyId: "ak",
            secretAccessKey: "sk",
          },
        },
      ),
    ).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    expect(badCfgRun).not.toHaveBeenCalled();

    // Unset R2 env skips cleanly with a visible notice.
    const log = vi.fn();
    const unsetRun = makeRun();
    expect(
      await publishRelease(
        dir,
        "1.2.3",
        "sha",
        unsetRun,
        async () => {},
        { mac: "signed", win: "signed" },
        { env: {}, log },
      ),
    ).toBe("v1.2.3-desktop");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Skipping R2"));

    // Configured R2 env mirrors AFTER GitHub Release verification succeeds.
    events.length = 0;
    const configuredRun = makeRun();
    const r2Objects = new Map<string, { body: Buffer; etag: string }>();
    const r2PutKeys: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const key = new URL(url).pathname.slice("/oa-desktop-downloads/".length);
      if (method === "GET") {
        const obj = r2Objects.get(key);
        if (!obj) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(obj.body), {
          status: 200,
          headers: { ETag: obj.etag },
        });
      }
      if (r2PutKeys.length === 0) events.push("r2:first-upload");
      r2PutKeys.push(key);
      const chunks: Buffer[] = [];
      if (typeof init?.body === "string") {
        chunks.push(Buffer.from(init.body, "utf8"));
      } else if (Buffer.isBuffer(init?.body)) {
        chunks.push(init.body);
      } else if (init?.body && "getReader" in (init.body as object)) {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
        }
      }
      const buf = Buffer.concat(chunks);
      const etag = `"${createHash("md5").update(buf).digest("hex")}"`;
      r2Objects.set(key, { body: buf, etag });
      return new Response(null, { status: 200, headers: { ETag: etag } });
    });

    const winDigest = createHash("sha256")
      .update(
        readFileSync(
          join(dir, "win-x64", "Open-Artifacts-1.2.3-win-x64-setup.exe"),
        ),
      )
      .digest("hex");

    await publishRelease(
      dir,
      "1.2.3",
      "sha",
      configuredRun,
      async () => {},
      { mac: "signed", win: "signed" },
      {
        env: {
          CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
          R2_DOWNLOADS_ACCESS_KEY_ID: "ak_test",
          R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk_test",
          R2_DOWNLOADS_BUCKET: "oa-desktop-downloads",
          SIGNED_WINDOWS_INSTALLER_SHA256: winDigest,
        },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    expect(events).toEqual([
      "gh:create-draft",
      "gh:publish",
      "gh:verify-live",
      "r2:first-upload",
    ]);
    expect(
      r2PutKeys.filter((k) => k !== "desktop/.mirror-lock.json").slice(-3),
    ).toEqual([
      "desktop/desktop-release.json",
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
    ]);

    // When SIGNED_WINDOWS_INSTALLER_SHA256 is unset or mismatched, publishRelease omits desktop/latest.yml.
    for (const badPin of [undefined, "0".repeat(64)]) {
      r2PutKeys.length = 0;
      r2Objects.clear();
      const unpinnedRun = makeRun();
      await publishRelease(
        dir,
        "1.2.3",
        "sha",
        unpinnedRun,
        async () => {},
        { mac: "signed", win: "signed" },
        {
          env: {
            CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
            R2_DOWNLOADS_ACCESS_KEY_ID: "ak_test",
            R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk_test",
            R2_DOWNLOADS_BUCKET: "oa-desktop-downloads",
            ...(badPin ? { SIGNED_WINDOWS_INSTALLER_SHA256: badPin } : {}),
          },
          fetchImpl: fetchImpl as unknown as typeof fetch,
        },
      );
      expect(
        r2PutKeys.filter((k) => k !== "desktop/.mirror-lock.json").slice(-2),
        String(badPin),
      ).toEqual(["desktop/desktop-release.json", "desktop/latest-mac.yml"]);
      expect(r2Objects.has("desktop/latest.yml"), String(badPin)).toBe(false);
    }

    // Post-publish R2 failure wraps the error with the published tag and --mirror-r2 replay command.
    const failR2Run = makeRun();
    await expect(
      publishRelease(
        dir,
        "1.2.3",
        "sha",
        failR2Run,
        async () => {},
        { mac: "signed", win: "signed" },
        {
          env: {
            CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
            R2_DOWNLOADS_ACCESS_KEY_ID: "ak_test",
            R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk_test",
            R2_DOWNLOADS_BUCKET: "oa-desktop-downloads",
          },
          fetchImpl: vi.fn(
            async () => new Response(null, { status: 503 }),
          ) as unknown as typeof fetch,
        },
      ),
    ).rejects.toThrow(
      /GitHub Release v1\.2\.3-desktop was published and verified, but the R2 mirror phase failed.*--mirror-r2 v1\.2\.3-desktop/,
    );
  });

  it("replays R2 mirroring for an already-published GitHub Release via mirrorPublishedReleaseToR2 with validated redirects, byte-capped streaming, sanitized errors, and downgrade protection", async () => {
    const { dir } = fixture();
    const files = await releaseFiles(dir, "1.2.3");
    const byName = new Map(files.map((f) => [f.name, readFileSync(f.path)]));
    const liveRelease = {
      id: 42,
      draft: false,
      prerelease: false,
      tag_name: "v1.2.3-desktop",
      target_commitish: "a".repeat(40),
      published_at: "2026-12-28T17:00:00Z",
      body: marker("signed", "signed"),
      assets: files.map(({ name, digest }) => ({
        name,
        state: "uploaded",
        size: byName.get(name)?.length ?? 0,
        digest: `sha256:${digest}`,
        browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/v1.2.3-desktop/${name}`,
      })),
    };
    const run = vi.fn((...args: string[]) => {
      if (args[1] === "repos/{owner}/{repo}/releases/tags/v1.2.3-desktop") {
        return JSON.stringify(liveRelease);
      }
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    });
    const winDigest = files.find((f) => f.name.endsWith(".exe"))?.digest;
    if (!winDigest) throw new Error("missing win exe digest");
    const env = {
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      R2_DOWNLOADS_ACCESS_KEY_ID: "ak_test",
      R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk_test",
      R2_DOWNLOADS_BUCKET: "oa-desktop-downloads",
      SIGNED_WINDOWS_INSTALLER_SHA256: winDigest,
    };

    const makeStatefulR2 = (initial?: Record<string, string>) => {
      const store = new Map<string, { body: Buffer; etag: string }>();
      for (const [k, v] of Object.entries(initial ?? {})) {
        const body = Buffer.from(v, "utf8");
        store.set(k, {
          body,
          etag: `"${createHash("md5").update(body).digest("hex")}"`,
        });
      }
      const putKeys: string[] = [];
      const handle = async (url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const key = new URL(url).pathname.slice(
          "/oa-desktop-downloads/".length,
        );
        if (method === "GET") {
          const existing = store.get(key);
          if (!existing) return new Response(null, { status: 404 });
          return new Response(new Uint8Array(existing.body), {
            status: 200,
            headers: { ETag: existing.etag },
          });
        }
        putKeys.push(key);
        const chunks: Buffer[] = [];
        if (typeof init?.body === "string") {
          chunks.push(Buffer.from(init.body, "utf8"));
        } else if (Buffer.isBuffer(init?.body)) {
          chunks.push(init.body);
        } else if (init?.body && "getReader" in (init.body as object)) {
          const reader = (init.body as ReadableStream<Uint8Array>).getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(Buffer.from(value));
          }
        }
        const buf = Buffer.concat(chunks);
        const etag = `"${createHash("md5").update(buf).digest("hex")}"`;
        store.set(key, { body: buf, etag });
        return new Response(null, { status: 200, headers: { ETag: etag } });
      };
      return { store, putKeys, handle };
    };

    // 1. Happy replay path following a signed GitHub CDN 302 redirect (manual redirect mode).
    const r2Happy = makeStatefulR2();
    const cdnSeen: string[] = [];
    const replayFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://github.com/")) {
        expect(init?.redirect).toBe("manual");
        const name = url.split("/").pop() ?? "";
        return new Response(null, {
          status: 302,
          headers: {
            Location: `https://objects.githubusercontent.com/assets/${name}?X-Amz-Signature=ok%2F1`,
          },
        });
      }
      if (url.startsWith("https://objects.githubusercontent.com/")) {
        expect(init?.redirect).toBe("manual");
        cdnSeen.push(url);
        const name = new URL(url).pathname.split("/").pop() ?? "";
        const bytes = byName.get(name);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(bytes), { status: 200 });
      }
      return r2Happy.handle(url, init);
    });

    const res = await mirrorPublishedReleaseToR2("v1.2.3-desktop", {
      run,
      env,
      fetchImpl: replayFetch as unknown as typeof fetch,
    });
    expect(res.tag).toBe("v1.2.3-desktop");
    expect(cdnSeen).toHaveLength(files.length);
    expect(
      r2Happy.putKeys
        .filter((k) => k !== "desktop/.mirror-lock.json")
        .slice(-3),
    ).toEqual([
      "desktop/desktop-release.json",
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
    ]);

    // 1b. Replay without a matching SIGNED_WINDOWS_INSTALLER_SHA256 omits desktop/latest.yml and leaves prior latest.yml untouched.
    for (const badPin of [undefined, "0".repeat(64)]) {
      const priorWin = "version: 1.1.0\n";
      const r2Unpinned = makeStatefulR2({ "desktop/latest.yml": priorWin });
      const unpinnedFetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("https://github.com/")) {
          const name = url.split("/").pop() ?? "";
          const bytes = byName.get(name);
          return new Response(bytes ? new Uint8Array(bytes) : null, {
            status: bytes ? 200 : 404,
          });
        }
        return r2Unpinned.handle(url, init);
      });
      await mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run,
        env: {
          CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
          R2_DOWNLOADS_ACCESS_KEY_ID: env.R2_DOWNLOADS_ACCESS_KEY_ID,
          R2_DOWNLOADS_SECRET_ACCESS_KEY: env.R2_DOWNLOADS_SECRET_ACCESS_KEY,
          R2_DOWNLOADS_BUCKET: env.R2_DOWNLOADS_BUCKET,
          ...(badPin ? { SIGNED_WINDOWS_INSTALLER_SHA256: badPin } : {}),
        },
        fetchImpl: unpinnedFetch as unknown as typeof fetch,
      });
      expect(
        r2Unpinned.putKeys
          .filter((k) => k !== "desktop/.mirror-lock.json")
          .slice(-2),
        String(badPin),
      ).toEqual(["desktop/desktop-release.json", "desktop/latest-mac.yml"]);
      expect(
        r2Unpinned.store.get("desktop/latest.yml")?.body.toString("utf8"),
        String(badPin),
      ).toBe(priorWin);
    }

    // 2. Downgrade protection: refuses to overwrite mutable feeds when live R2 has v1.4.0-desktop.
    const r2Downgrade = makeStatefulR2({
      "desktop/desktop-release.json": JSON.stringify({
        version: "1.4.0",
        tag: "v1.4.0-desktop",
      }),
    });
    const downgradeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://github.com/")) {
        const name = url.split("/").pop() ?? "";
        const bytes = byName.get(name);
        return new Response(bytes ? new Uint8Array(bytes) : null, {
          status: bytes ? 200 : 404,
        });
      }
      return r2Downgrade.handle(url, init);
    });

    await expect(
      mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run,
        env,
        fetchImpl: downgradeFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/older release v1\.2\.3-desktop.*v1\.4\.0-desktop/);

    // 3. Blocked redirects (evil host, HTTP downgrade, path traversal) never get fetched.
    for (const badLocation of [
      "https://evil.example/payload.dmg?token=secret",
      "http://objects.githubusercontent.com/assets/file.dmg",
      "https://objects.githubusercontent.com/assets/../secret",
      "https://github.com/other/repo/releases/download/v1.2.3-desktop/x.dmg",
    ]) {
      const fetchedUrls: string[] = [];
      const badRedirectFetch = vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        return new Response(null, {
          status: 302,
          headers: { Location: badLocation },
        });
      });
      await expect(
        mirrorPublishedReleaseToR2("v1.2.3-desktop", {
          run,
          env,
          fetchImpl: badRedirectFetch as unknown as typeof fetch,
        }),
        badLocation,
      ).rejects.toThrow(/Refusing/);
      expect(fetchedUrls).toHaveLength(1);
    }

    // 4. Redirect hop cap exceeded (> 5 redirects).
    const hopLoopFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: {
            Location: "https://objects.githubusercontent.com/assets/hop",
          },
        }),
    );
    await expect(
      mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run,
        env,
        fetchImpl: hopLoopFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Too many redirects/);
    expect(hopLoopFetch).toHaveBeenCalledTimes(6);

    // 5. Streaming byte-cap aborts on the FIRST excess byte without pulling subsequent chunks.
    let pulledChunks = 0;
    let streamCancelled = false;
    const oversizeFetch = vi.fn(async (url: string) => {
      if (url.startsWith("https://github.com/")) {
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulledChunks += 1;
              // First chunk already exceeds the small fixture asset size.
              controller.enqueue(new Uint8Array(Buffer.alloc(1024, 0x41)));
            },
            cancel() {
              streamCancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status: 200 });
      }
      throw new Error("Should not touch R2 on oversized download");
    });
    await expect(
      mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run,
        env,
        fetchImpl: oversizeFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/exceeded declared size/);
    expect(pulledChunks).toBe(1);
    expect(streamCancelled).toBe(true);

    // 6. Non-200 HTTP status (e.g. 206 Partial Content) rejected.
    await expect(
      mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run,
        env,
        fetchImpl: vi.fn(
          async () => new Response("partial", { status: 206 }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 206/);

    // 7. Invalid JSON from GitHub CLI throws a fixed sanitized error never echoing raw response.
    await expect(
      mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run: vi.fn(() => "SENTINEL_SECRET_RAW_RESPONSE bad json"),
        env,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toBe(
        "Invalid JSON response from GitHub release lookup",
      );
      expect(err.message).not.toContain("SENTINEL_SECRET_RAW_RESPONSE");
      return true;
    });

    // 8. Async disk write error (ENOSPC) against a stalled stream rejects cleanly with zero
    // unhandled EventEmitter errors, cancels the stream, closes the handle, and cleans up tempDir.
    const tmpBase = mkdtempSync(join(tmpdir(), "oa-r2-enospc-"));
    dirs.push(tmpBase);
    let stalledCancelled = false;
    let handleClosed = false;
    const stalledFetch = vi.fn(async () => {
      let sentFirst = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(new Uint8Array(Buffer.from("ab")));
            return;
          }
          // Stall subsequent chunks until cancelled.
          return new Promise(() => {});
        },
        cancel() {
          stalledCancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    });
    const enospcOpen = vi.fn(async () => ({
      async write() {
        const err = Object.assign(
          new Error("ENOSPC: no space left on device"),
          {
            code: "ENOSPC",
          },
        );
        throw err;
      },
      async close() {
        handleClosed = true;
      },
    }));

    await expect(
      mirrorPublishedReleaseToR2("v1.2.3-desktop", {
        run,
        env,
        tmpBaseDir: tmpBase,
        fetchImpl: stalledFetch as unknown as typeof fetch,
        openFileImpl: enospcOpen as never,
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(stalledCancelled).toBe(true);
    expect(handleClosed).toBe(true);
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(tmpBase)).toEqual([]);
  });

  it("writes plain release notes without dashes or vendor names", () => {
    for (const mac of ["signed", "unsigned"] as const)
      for (const win of ["signed", "unsigned"] as const) {
        const text = releaseNotes("abc", { mac, win });
        expect(text).toContain(marker(mac, win));
        expect(text).not.toMatch(/[\u2013\u2014]/);
        expect(text).not.toMatch(/azure|apple|microsoft|github/i);
      }
    expect(() =>
      releaseNotes("abc", { mac: "maybe", win: "signed" } as never),
    ).toThrow(/mac/);
  });
});

describe("landing refresh tag selection", () => {
  const script = fileURLToPath(
    new URL("../../../scripts/ci/landing-refresh-tag.sh", import.meta.url),
  );
  const pick = (releases: unknown) => {
    const result = spawnSync("bash", [script, "-"], {
      encoding: "utf8",
      input: typeof releases === "string" ? releases : JSON.stringify(releases),
    });
    return { status: result.status, out: result.stdout.trim() };
  };
  const rel = (
    tagName: string,
    publishedAt: string,
    extra: Record<string, unknown> = {},
  ) => ({
    tagName,
    publishedAt,
    isDraft: false,
    isPrerelease: false,
    ...extra,
  });

  it.skipIf(process.platform === "win32")(
    "chooses the newest published stable server tag",
    () => {
      expect(
        pick([
          rel("v0.9.0", "2026-01-01T00:00:00Z"),
          rel("v0.10.0", "2026-03-01T00:00:00Z"),
          rel("v0.9.5", "2026-02-01T00:00:00Z"),
        ]),
      ).toEqual({ status: 0, out: "v0.10.0" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "ignores drafts, pre-releases, desktop channels and malformed tags",
    () => {
      expect(
        pick([
          rel("v1.0.0", "2026-01-01T00:00:00Z"),
          rel("v2.0.0", "2026-06-01T00:00:00Z", { isDraft: true }),
          rel("v2.0.1", "2026-06-02T00:00:00Z", { isPrerelease: true }),
          rel("v2.0.2-rc.1", "2026-06-03T00:00:00Z"),
          rel("v1.0.0-desktop", "2026-07-01T00:00:00Z"),
          rel("v1.0.0-desktop.1", "2026-07-02T00:00:00Z"),
          rel("desktop-stable", "2026-07-01T00:00:00Z"),
          rel("desktop-candidate-1.2.3-9-1", "2026-07-02T00:00:00Z"),
          rel("desktop-previous-1", "2026-07-03T00:00:00Z"),
          rel("v3.0", "2026-07-04T00:00:00Z"),
          rel("v3.0.0.1", "2026-07-05T00:00:00Z"),
          rel("xv3.0.0", "2026-07-06T00:00:00Z"),
          rel("v3.0.0\n", "2026-07-07T00:00:00Z"),
        ]),
      ).toEqual({ status: 0, out: "v1.0.0" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "prints nothing and succeeds when no stable tag exists",
    () => {
      expect(pick([])).toEqual({ status: 0, out: "" });
      expect(
        pick([
          rel("v1.0.0-desktop", "2026-07-01T00:00:00Z"),
          rel("desktop-stable", "2026-07-01T00:00:00Z"),
          rel("v1.0.0", "2026-07-01T00:00:00Z", { isDraft: true }),
        ]),
      ).toEqual({ status: 0, out: "" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails on unreadable input instead of guessing",
    () => {
      expect(pick("not json").status).not.toBe(0);
    },
  );
});

describe("landing refresh honesty guard", () => {
  const script = fileURLToPath(
    new URL("../../../scripts/ci/landing-refresh-tag.sh", import.meta.url),
  );
  const supports = (source: string) =>
    spawnSync("bash", [script, "--supports-signing"], {
      encoding: "utf8",
      input: source,
    }).status;

  it.skipIf(process.platform === "win32")(
    "accepts a tag whose shared source declares per-platform signing and immutable v*-desktop tags",
    () => {
      expect(
        supports(
          "export const DESKTOP_RELEASE_TAG_RE = /^v/;\nconst m = /<!-- oa-desktop-signing:/;\n",
        ),
      ).toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a tag that predates either the signing declaration or immutable v*-desktop tags, and empty input",
    () => {
      expect(supports("export const installers = [];\n")).toBe(1);
      expect(supports("const m = /<!-- oa-desktop-signing:/;\n")).toBe(1);
      expect(supports("export const DESKTOP_RELEASE_TAG_RE = /^v/;\n")).toBe(1);
      expect(supports("")).toBe(1);
    },
  );
});
