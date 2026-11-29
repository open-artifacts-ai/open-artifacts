// #2994 / #2999: verifies a built @open-artifacts/bus bundle leaves no
// workspace imports (@oa/* — static or dynamic import()) and, when given the
// installed tarball directory, that every external specifier resolves there.
// Usage: node --experimental-strip-types scripts/ci/check-bus-bundle.ts <bundle-dir> [--installed <pkg-dir>]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "check-bus-bundle";

const JS_EXT = /\.(?:[cm]?js)$/;

const SPECIFIER_PATTERNS: readonly RegExp[] = [
  // Static: import ... from "x", export ... from "x"
  /\bfrom\s*["']([^"'\n]+)["']/g,
  // Side-effect static: import "x"
  /(?:^|[;\n])\s*import\s+["']([^"'\n]+)["']/g,
  // Dynamic: import("x"), import('x'), import(`x`)
  /\bimport\s*\(\s*["'`]([^"'`$\n]+)["'`]\s*\)/g,
  // CommonJS: require("x"), require('x')
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
];

/** Extracts all static, dynamic, and CJS module specifiers from a JS bundle. */
export function extractBundleSpecifiers(code: string): string[] {
  const found = new Set<string>();
  for (const re of SPECIFIER_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(code); m !== null; m = re.exec(code)) {
      if (m[1]) found.add(m[1]);
    }
  }
  return [...found];
}

function listJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(p));
    else if (entry.isFile() && JS_EXT.test(entry.name)) out.push(p);
  }
  return out.sort();
}

export type BundleCheckResult = {
  ok: boolean;
  files: number;
  errors: string[];
};

export function checkBusBundle(
  bundleDir: string,
  opts: { installedPkgDir?: string } = {},
): BundleCheckResult {
  const root = resolve(bundleDir);
  if (!existsSync(root)) {
    return { ok: false, files: 0, errors: [`bundle dir not found: ${root}`] };
  }
  const files = listJsFiles(root);
  if (files.length === 0) {
    return { ok: false, files: 0, errors: [`no JS files found under ${root}`] };
  }

  const req = opts.installedPkgDir
    ? createRequire(join(resolve(opts.installedPkgDir), "package.json"))
    : null;
  const errors: string[] = [];

  for (const file of files) {
    const rel = relative(root, file);
    const code = readFileSync(file, "utf8");
    for (const spec of extractBundleSpecifiers(code)) {
      if (spec.startsWith("@oa/")) {
        errors.push(
          `${rel}: unresolved workspace import "${spec}" (add a bundle alias or import a bundled subpath)`,
        );
        continue;
      }
      if (
        !req ||
        spec.startsWith(".") ||
        spec.startsWith("/") ||
        isBuiltin(spec)
      ) {
        continue;
      }
      try {
        req.resolve(spec);
      } catch (e) {
        const codeErr = (e as NodeJS.ErrnoException).code;
        // Pure-ESM packages with an `exports` map lacking a `require` condition
        // throw ERR_PACKAGE_PATH_NOT_EXPORTED even when installed; check the
        // package's own package.json before failing.
        if (codeErr === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
          const pkgName = spec.startsWith("@")
            ? spec.split("/").slice(0, 2).join("/")
            : spec.split("/")[0];
          try {
            req.resolve(`${pkgName}/package.json`);
            continue;
          } catch {
            // fall through to error
          }
        }
        errors.push(
          `${rel}: external import "${spec}" does not resolve in ${opts.installedPkgDir} (${codeErr ?? String(e)})`,
        );
      }
    }
  }

  return { ok: errors.length === 0, files: files.length, errors };
}

function main(argv: string[]): number {
  let bundleDir: string | undefined;
  let installedPkgDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--installed") {
      installedPkgDir = argv[++i];
    } else if (!bundleDir) {
      bundleDir = a;
    }
  }
  if (!bundleDir) {
    console.error(
      `usage: ${NAME} <bundle-dir> [--installed <installed-pkg-dir>]`,
    );
    return 2;
  }
  const res = checkBusBundle(bundleDir, { installedPkgDir });
  if (!res.ok) {
    for (const err of res.errors) console.error(`::error::${NAME}: ${err}`);
    return 1;
  }
  console.log(`${NAME}: ok (${res.files} bundle file(s) checked)`);
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exit(main(process.argv.slice(2)));
}
