import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkBusBundle, extractBundleSpecifiers } from "./check-bus-bundle.ts";

const SCRIPT_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-bus-bundle.ts",
);

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-check-bus-bundle-"));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("check-bus-bundle (#2999)", () => {
  it("extracts static, dynamic, and CJS module specifiers with kind", () => {
    const code = `
      import x from "node:fs";
      export { y } from "@oa/shared";
      import "@oa/side-effect";
      const a = await import("@oa/bus-protocol");
      const b = await import('@oa/bus-ipc');
      const c = await import(\`@oa/shared/secrets\`);
      const d = require("@oa/bus-daemon");
    `;
    expect(extractBundleSpecifiers(code)).toEqual(
      expect.arrayContaining([
        { specifier: "node:fs", kind: "esm" },
        { specifier: "@oa/shared", kind: "esm" },
        { specifier: "@oa/side-effect", kind: "esm" },
        { specifier: "@oa/bus-protocol", kind: "esm" },
        { specifier: "@oa/bus-ipc", kind: "esm" },
        { specifier: "@oa/shared/secrets", kind: "esm" },
        { specifier: "@oa/bus-daemon", kind: "cjs" },
      ]),
    );
  });

  it("fails on static and dynamic @oa/* workspace imports", () => {
    for (const [label, snippet] of [
      ["static from", 'import { x } from "@oa/shared";'],
      ["dynamic double-quoted", 'const m = await import("@oa/bus-protocol");'],
      ["dynamic single-quoted", "const m = await import('@oa/bus-ipc');"],
      ["dynamic template", "const m = await import(`@oa/shared/secrets`);"],
      ["side-effect import", 'import "@oa/shared";'],
      ["require", 'const m = require("@oa/bus-daemon");'],
    ] as const) {
      const dir = makeTemp();
      writeFileSync(join(dir, "index.js"), snippet);
      const res = checkBusBundle(dir);
      expect(res.ok, label).toBe(false);
      expect(res.errors[0], label).toMatch(
        /unresolved workspace import "@oa\//,
      );
    }
  });

  it("resolves external imports with Node ESM/CJS conditions (import-only passes, unexported subpath fails)", () => {
    const root = makeTemp();
    const dist = join(root, "dist");
    const installed = join(
      root,
      "clean",
      "node_modules",
      "@open-artifacts",
      "bus",
    );
    const esmOnlyDir = join(root, "clean", "node_modules", "esm-only-pkg");
    mkdirSync(dist, { recursive: true });
    mkdirSync(installed, { recursive: true });
    mkdirSync(esmOnlyDir, { recursive: true });
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ name: "@open-artifacts/bus", type: "module" }),
    );
    writeFileSync(
      join(esmOnlyDir, "package.json"),
      JSON.stringify({
        name: "esm-only-pkg",
        type: "module",
        exports: {
          ".": { import: "./index.js" },
          "./package.json": "./package.json",
        },
      }),
    );
    writeFileSync(join(esmOnlyDir, "index.js"), "export const ok = true;\n");
    writeFileSync(join(esmOnlyDir, "secret.js"), "export const nope = true;\n");

    // 1. Valid import-only entry passes ESM resolution.
    writeFileSync(
      join(dist, "index.js"),
      'import fs from "node:fs";\nconst m = await import("esm-only-pkg");\nconsole.log(fs, m);\n',
    );
    expect(checkBusBundle(dist, { installedPkgDir: installed })).toEqual({
      ok: true,
      files: 1,
      errors: [],
    });

    // 2. Unexported subpath fails with ERR_PACKAGE_PATH_NOT_EXPORTED even though package.json is exported.
    writeFileSync(
      join(dist, "index.js"),
      'const bad = await import("esm-only-pkg/secret");\nconsole.log(bad);\n',
    );
    const unexported = checkBusBundle(dist, { installedPkgDir: installed });
    expect(unexported.ok).toBe(false);
    expect(unexported.errors[0]).toMatch(/ERR_PACKAGE_PATH_NOT_EXPORTED/);

    // 3. Missing dependency fails.
    writeFileSync(
      join(dist, "index.js"),
      'const missing = await import("missing-dep-xyz");\nconsole.log(missing);\n',
    );
    const bad = checkBusBundle(dist, { installedPkgDir: installed });
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toMatch(/missing-dep-xyz/);
  });

  it("ignores import/require text inside comments and string literals", () => {
    const code = `
      /*
       * import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
       * await import("@oa/not-real");
       */
      const equalCode = 'require("ajv/dist/runtime/equal").default';
      const hint = "import('@oa/in-a-string')";
      console.log(equalCode, hint);
    `;
    expect(extractBundleSpecifiers(code)).toEqual([]);
  });

  it("fails when the bundle directory has no JS files", () => {
    const dir = makeTemp();
    const res = checkBusBundle(dir);
    expect(res.ok).toBe(false);
    expect(res.errors[0]).toMatch(/no JS files/);
  });

  it("CLI with CI flags resolves from the installed dir, rejects checkout-only deps, and rejects missing export targets", () => {
    const root = makeTemp();
    const dist = join(root, "dist");
    const clean = join(root, "clean");
    const installed = join(clean, "node_modules", "@open-artifacts", "bus");
    const esmOnlyDir = join(clean, "node_modules", "installed-esm-only");
    const brokenExportDir = join(clean, "node_modules", "broken-export-pkg");
    const dirExportDir = join(clean, "node_modules", "dir-export-pkg");
    const cjsDir = join(clean, "node_modules", "installed-cjs-pkg");
    mkdirSync(dist, { recursive: true });
    mkdirSync(installed, { recursive: true });
    mkdirSync(esmOnlyDir, { recursive: true });
    mkdirSync(brokenExportDir, { recursive: true });
    mkdirSync(join(dirExportDir, "sub"), { recursive: true });
    mkdirSync(cjsDir, { recursive: true });

    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ name: "@open-artifacts/bus", type: "module" }),
    );
    writeFileSync(
      join(esmOnlyDir, "package.json"),
      JSON.stringify({
        name: "installed-esm-only",
        type: "module",
        exports: { ".": { import: "./index.js" } },
      }),
    );
    writeFileSync(join(esmOnlyDir, "index.js"), "export const ok = true;\n");

    writeFileSync(
      join(brokenExportDir, "package.json"),
      JSON.stringify({
        name: "broken-export-pkg",
        type: "module",
        exports: { ".": { import: "./missing.js" } },
      }),
    );

    writeFileSync(
      join(dirExportDir, "package.json"),
      JSON.stringify({
        name: "dir-export-pkg",
        type: "module",
        exports: { ".": { import: "./sub" } },
      }),
    );

    writeFileSync(
      join(cjsDir, "package.json"),
      JSON.stringify({ name: "installed-cjs-pkg", main: "./index.cjs" }),
    );
    writeFileSync(
      join(cjsDir, "index.cjs"),
      "module.exports = { ok: true };\n",
    );

    const runCli = () =>
      spawnSync(
        process.execPath,
        [
          "--experimental-import-meta-resolve",
          "--experimental-strip-types",
          SCRIPT_PATH,
          dist,
          "--installed",
          installed,
        ],
        { cwd: clean, encoding: "utf8" },
      );

    // 1. Installed-only ESM package + valid CJS require pass.
    writeFileSync(
      join(dist, "index.js"),
      'const a = await import("installed-esm-only");\nconst b = require("installed-cjs-pkg");\nconsole.log(a, b);\n',
    );
    const okRes = runCli();
    expect(okRes.status, okRes.stderr).toBe(0);

    // 2. Checkout-only dependency (typescript) fails because resolution uses the installed dir, not the checkout.
    writeFileSync(
      join(dist, "index.js"),
      'const ts = await import("typescript");\nconsole.log(ts);\n',
    );
    const checkoutOnly = runCli();
    expect(checkoutOnly.status).toBe(1);
    expect(checkoutOnly.stderr).toMatch(/typescript/);

    // 3. Export pointing to a missing file fails.
    writeFileSync(
      join(dist, "index.js"),
      'const broken = await import("broken-export-pkg");\nconsole.log(broken);\n',
    );
    const missingTarget = runCli();
    expect(missingTarget.status).toBe(1);
    expect(missingTarget.stderr).toMatch(/resolved target is not a file/);

    // 4. Export pointing to a directory fails (Node refuses directory imports).
    writeFileSync(
      join(dist, "index.js"),
      'const dirPkg = await import("dir-export-pkg");\nconsole.log(dirPkg);\n',
    );
    const dirTarget = runCli();
    expect(dirTarget.status).toBe(1);
    expect(dirTarget.stderr).toMatch(/resolved target is not a file/);
  });
});
