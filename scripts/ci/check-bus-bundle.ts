// #2994 / #2999: verifies a built @open-artifacts/bus bundle leaves no
// workspace imports (@oa/* — static or dynamic import()) and, when given the
// installed tarball directory, that every external specifier resolves there
// using Node's exact ESM (import.meta.resolve) or CJS (createRequire) resolver.
// Uses TypeScript's AST parser so comments and string literals are ignored.
// Usage: node --experimental-import-meta-resolve --experimental-strip-types scripts/ci/check-bus-bundle.ts <bundle-dir> [--installed <pkg-dir>]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const NAME = "check-bus-bundle";

const JS_EXT = /\.(?:[cm]?js)$/;

export type ExtractedSpecifier = {
  specifier: string;
  kind: "esm" | "cjs";
};

function staticStringLiteral(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

/** Extracts all real static, dynamic import(), and require() specifiers via AST. */
export function extractBundleSpecifiers(code: string): ExtractedSpecifier[] {
  const sf = ts.createSourceFile(
    "bundle.js",
    code,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const seen = new Set<string>();
  const out: ExtractedSpecifier[] = [];
  const add = (specifier: string, kind: "esm" | "cjs") => {
    const key = `${kind}:${specifier}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ specifier, kind });
  };
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier
    ) {
      const spec = staticStringLiteral(node.moduleSpecifier);
      if (spec) add(spec, "esm");
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = staticStringLiteral(node.arguments[0]);
        if (spec) add(spec, "esm");
      } else if (ts.isIdentifier(callee) && callee.text === "require") {
        const spec = staticStringLiteral(node.arguments[0]);
        if (spec) add(spec, "cjs");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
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

  const pkgJsonPath = opts.installedPkgDir
    ? join(resolve(opts.installedPkgDir), "package.json")
    : null;
  const req = pkgJsonPath ? createRequire(pkgJsonPath) : null;
  const parentUrl = pkgJsonPath ? pathToFileURL(pkgJsonPath).href : null;
  const errors: string[] = [];

  for (const file of files) {
    const rel = relative(root, file);
    const code = readFileSync(file, "utf8");
    for (const { specifier: spec, kind } of extractBundleSpecifiers(code)) {
      if (spec.startsWith("@oa/")) {
        errors.push(
          `${rel}: unresolved workspace import "${spec}" (add a bundle alias or import a bundled subpath)`,
        );
        continue;
      }
      if (
        !req ||
        !parentUrl ||
        spec.startsWith(".") ||
        spec.startsWith("/") ||
        isBuiltin(spec)
      ) {
        continue;
      }
      try {
        if (kind === "esm") {
          const resolved = import.meta.resolve(spec, parentUrl);
          if (resolved.startsWith("file:")) {
            const target = fileURLToPath(resolved);
            if (!existsSync(target) || !statSync(target).isFile()) {
              throw new Error(`resolved target is not a file: ${target}`);
            }
          }
        } else {
          req.resolve(spec);
        }
      } catch (e) {
        const codeErr = (e as NodeJS.ErrnoException).code;
        errors.push(
          `${rel}: external ${kind} import "${spec}" does not resolve in ${opts.installedPkgDir} (${codeErr ?? String(e)})`,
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
