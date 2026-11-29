// Guards the anti-flake rule Leo set (#3115): tests control time with fake
// timers or wait on a signal, never sleep. Zero sleeps in tests, no allowlist,
// no exemptions (not even this checker's own test file).
//
// Parses every test file in the repo (.ts, .tsx, .mts, .js, .mjs, including
// root-level *.test.* / *.spec.*) with the TypeScript AST and flags:
// - `await sleep*(...)` or `sleep*` helper definitions
// - Playwright's `.waitForTimeout(...)`
// - `node:timers/promises` / `timers/promises` imports or requires
// - `new Promise(...)` executors whose `setTimeout(...)` has no independent
//   `clearTimeout(timerVar)` cancellation path outside the timer callback
//
// Usage: node --experimental-strip-types scripts/ci/no-test-sleeps.ts

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const TEST_EXT = /\.(ts|tsx|mts|js|mjs)$/;

/** Test files: a folder named test or e2e, or a *.test / *.spec file anywhere. */
export const isTest = (path: string) =>
  /(^|\/)(test|e2e)\//.test(path) ||
  /\.(test|spec)\.(ts|tsx|mts|js|mjs)$/.test(path) ||
  /(^|\/)tests\/[^/]+\.(ts|tsx|mts|js|mjs)$/.test(path);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-assets",
  ".wrangler",
  ".turbo",
  ".next",
  ".cache",
  "coverage",
  "proofshot-artifacts",
]);

export type Hit = { file: string; line: number; why: string; text: string };

const isTimersPromises = (spec: string) =>
  spec === "node:timers/promises" || spec === "timers/promises";

const isSleepName = (name: string) => /^sleep\w*$/.test(name);

const isFunctionLike = (
  n: ts.Node | undefined,
): n is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration =>
  !!n &&
  (ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isFunctionDeclaration(n));

/** Walks `node` calling `fn`; skips subtrees where `fn` returns `false`. */
function visit(node: ts.Node, fn: (n: ts.Node) => boolean | undefined): void {
  if (fn(node) === false) return;
  ts.forEachChild(node, (child) => visit(child, fn));
}

/** Collects named local functions declared directly in `execBody`. */
function localFunctions(
  execBody: ts.Node,
): Map<
  string,
  ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration
> {
  const map = new Map<
    string,
    ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration
  >();
  visit(execBody, (n) => {
    if (n !== execBody && isFunctionLike(n)) {
      if (ts.isFunctionDeclaration(n) && n.name) map.set(n.name.text, n);
      return false;
    }
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      isFunctionLike(n.initializer)
    ) {
      map.set(n.name.text, n.initializer);
      return false;
    }
  });
  return map;
}

/** Unwraps `.unref()` / `.ref()` chains around a `setTimeout(...)` call. */
function timerAssignedVar(call: ts.CallExpression): string | undefined {
  let cur: ts.Node = call;
  while (
    cur.parent &&
    ((ts.isPropertyAccessExpression(cur.parent) &&
      cur.parent.expression === cur) ||
      (ts.isCallExpression(cur.parent) && cur.parent.expression === cur) ||
      ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name))
    return p.name.text;
  if (
    p &&
    ts.isBinaryExpression(p) &&
    p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    p.right === cur &&
    ts.isIdentifier(p.left)
  )
    return p.left.text;
  return undefined;
}

/**
 * True if `execBody` contains a `clearTimeout(timerVar)` reachable from a path
 * outside `timerCall` (ignoring unreferenced local functions and local
 * functions only referenced inside `timerCall`).
 */
function hasIndependentClear(
  execBody: ts.Node,
  timerCall: ts.CallExpression,
  timerVar: string,
): boolean {
  const locals = localFunctions(execBody);
  const localNodes = new Set<ts.Node>(locals.values());
  const visited = new Set<ts.Node>();
  const queue: ts.Node[] = [execBody];
  let cleared = false;

  const isPropertyName = (id: ts.Identifier): boolean => {
    const p = id.parent;
    if (!p) return false;
    return (
      (ts.isPropertyAccessExpression(p) && p.name === id) ||
      (ts.isPropertyAssignment(p) && p.name === id) ||
      (ts.isVariableDeclaration(p) && p.name === id) ||
      (ts.isFunctionDeclaration(p) && p.name === id)
    );
  };

  while (queue.length > 0 && !cleared) {
    const rootNode = queue.shift() as ts.Node;
    visit(rootNode, (n) => {
      if (cleared || n === timerCall) return false;
      // Skip local function bodies during the initial pass; only enter them
      // when referenced from a reachable non-timer path.
      if (n !== rootNode && localNodes.has(n)) return false;
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "clearTimeout" &&
        n.arguments[0] &&
        ts.isIdentifier(n.arguments[0]) &&
        n.arguments[0].text === timerVar
      ) {
        cleared = true;
        return false;
      }
      if (ts.isIdentifier(n) && !isPropertyName(n)) {
        const fn = locals.get(n.text);
        if (fn && !visited.has(fn)) {
          visited.add(fn);
          queue.push(fn);
        }
      }
    });
  }
  return cleared;
}

/** True when a `new Promise(exec)` uses `setTimeout` without a real signal cancel. */
function isBareTimeoutPromise(node: ts.NewExpression): boolean {
  const exec = node.arguments?.[0];
  if (!isFunctionLike(exec) || !exec.body) return false;
  let bad = false;
  visit(exec.body, (n) => {
    if (bad) return false;
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "setTimeout"
    ) {
      const timerVar = timerAssignedVar(n);
      if (!timerVar || !hasIndependentClear(exec.body, n, timerVar)) {
        bad = true;
        return false;
      }
    }
  });
  return bad;
}

const scriptKindFor = (file: string): ts.ScriptKind => {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
};

/** Every bare wait in `text`, in line order. No exemptions (#3115). */
export function scanText(text: string, file = ""): Hit[] {
  const rawLines = text.split("\n");
  const sf = ts.createSourceFile(
    file || "test.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  );
  const byLine = new Map<number, Hit>();
  const add = (node: ts.Node, why: string) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (!byLine.has(line)) {
      byLine.set(line, {
        file,
        line,
        why,
        text: (rawLines[line - 1] ?? "").trim(),
      });
    }
  };

  visit(sf, (n) => {
    // `import ... from "node:timers/promises"`
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      isTimersPromises(n.moduleSpecifier.text)
    ) {
      add(n, "timers/promises");
      return;
    }
    // `import("node:timers/promises")` or `require("node:timers/promises")`
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0]) &&
      isTimersPromises(n.arguments[0].text)
    ) {
      add(n, "timers/promises");
      return;
    }
    // `function sleep*(...)`
    if (ts.isFunctionDeclaration(n) && n.name && isSleepName(n.name.text)) {
      add(n, "sleep");
      return;
    }
    // `const sleep* = ...`
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      isSleepName(n.name.text) &&
      n.initializer &&
      isFunctionLike(n.initializer)
    ) {
      add(n, "sleep");
      return;
    }
    // `await sleep*(...)`
    if (
      ts.isAwaitExpression(n) &&
      ts.isCallExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      isSleepName(n.expression.expression.text)
    ) {
      add(n, "sleep");
      return;
    }
    // `.waitForTimeout(...)`
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "waitForTimeout"
    ) {
      add(n, "waitForTimeout");
      return;
    }
    // `new Promise(...)` calling `setTimeout` without an independent clearTimeout
    if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "Promise" &&
      isBareTimeoutPromise(n)
    ) {
      add(n, "setTimeout promise");
      return;
    }
  });

  return [...byLine.entries()].sort(([a], [b]) => a - b).map(([, hit]) => hit);
}

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      out.push(...walk(join(dir, e.name)));
    } else if (TEST_EXT.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
  return out;
};

/** Every bare wait in the tree (including root-level test files). */
export function scan(baseDir: string): Hit[] {
  const hits: Hit[] = [];
  for (const file of walk(baseDir)) {
    const rel = relative(baseDir, file);
    if (!isTest(rel)) continue;
    hits.push(...scanText(readFileSync(file, "utf8"), rel));
  }
  return hits;
}

const main = () => {
  const hits = scan(root);
  if (hits.length > 0) {
    for (const h of hits)
      console.log(`no-test-sleeps: ${h.file}:${h.line}: ${h.why}: ${h.text}`);
    console.log(
      "no-test-sleeps: tests control time with fake timers or wait on a signal, never sleep (zero sleeps, no exemptions).",
    );
    process.exitCode = 1;
    return;
  }
  console.log("no-test-sleeps: ok, 0 sleeps");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
