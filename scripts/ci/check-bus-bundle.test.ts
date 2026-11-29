import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkBusBundle, extractBundleSpecifiers } from "./check-bus-bundle.ts";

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
  it("extracts static, dynamic, and CJS module specifiers", () => {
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
        "node:fs",
        "@oa/shared",
        "@oa/side-effect",
        "@oa/bus-protocol",
        "@oa/bus-ipc",
        "@oa/shared/secrets",
        "@oa/bus-daemon",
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

  it("verifies external imports resolve in the installed tarball directory", () => {
    const root = makeTemp();
    const dist = join(root, "dist");
    const installed = join(
      root,
      "clean",
      "node_modules",
      "@open-artifacts",
      "bus",
    );
    const depDir = join(root, "clean", "node_modules", "real-dep");
    mkdirSync(dist, { recursive: true });
    mkdirSync(installed, { recursive: true });
    mkdirSync(depDir, { recursive: true });
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ name: "@open-artifacts/bus" }),
    );
    writeFileSync(
      join(depDir, "package.json"),
      JSON.stringify({ name: "real-dep", main: "index.js" }),
    );
    writeFileSync(join(depDir, "index.js"), "module.exports = {};\n");

    // Passes when every non-builtin external resolves in the installed tarball.
    writeFileSync(
      join(dist, "index.js"),
      'import fs from "node:fs";\nimport { ok } from "real-dep";\nconsole.log(fs, ok);\n',
    );
    expect(checkBusBundle(dist, { installedPkgDir: installed })).toEqual({
      ok: true,
      files: 1,
      errors: [],
    });

    // Fails when a dynamic or static external import is missing from the tarball.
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
});
