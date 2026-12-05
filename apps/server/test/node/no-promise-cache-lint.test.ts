import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Module-level Promise caches in Cloudflare Workers poison an isolate under
// `handle_cross_request_promise_resolution` when the request that created the
// cached Promise ends or aborts before it settles: the unsettled Promise stays
// pinned in module state and every later request awaiting it fails with an
// unrecoverable cross-request error until the isolate is evicted.
//
// Cache resolved plain values (T) strictly AFTER `await` completes — never
// store a `Promise<T>` in module-scope state.

const REPO_ROOT = join(import.meta.dirname, "../../../..");

const WORKER_ROOTS = [
  "apps/server/src",
  "apps/auth-broker/src",
  "apps/directory-broker/src",
  "apps/demo-ops/src",
  "packages/auth-core/src",
  "packages/broker-core/src",
  "packages/shared/src",
] as const;

/**
 * Test-only hooks stripped from production bundles (`__OA_TEST_HOOKS_ALLOWED__`
 * is `"false"` in wrangler.template.jsonc, enforced by check-no-test-hooks.ts).
 */
const EXCLUDED_FILES = new Set(["apps/server/src/test-hooks/otp-wait.ts"]);

const PROMISE_NAMES = new Set(["Promise", "PromiseLike"]);

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walkTsFiles(full);
    if (
      !entry.name.endsWith(".ts") ||
      entry.name.endsWith(".d.ts") ||
      entry.name.endsWith(".generated.ts")
    ) {
      return [];
    }
    return [full];
  });
}

function entityNameText(name: ts.EntityName): string {
  if (ts.isIdentifier(name)) return name.text;
  return name.right.text;
}

function isAsyncLocalStorageExpr(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === "AsyncLocalStorage";
  if (ts.isPropertyAccessExpression(expr))
    return expr.name.text === "AsyncLocalStorage";
  return false;
}

/**
 * Returns true if `node` (a TypeNode) references `Promise`, `PromiseLike`, or
 * any type/interface/class in `flagged`, ignoring function/method signatures
 * and `AsyncLocalStorage<...>` (which is strictly per-request scoped).
 */
function typeContainsFlagged(
  node: ts.Node,
  flagged: ReadonlySet<string>,
): boolean {
  if (
    ts.isFunctionTypeNode(node) ||
    ts.isConstructorTypeNode(node) ||
    ts.isMethodSignature(node) ||
    ts.isMethodDeclaration(node)
  ) {
    return false;
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = entityNameText(node.typeName);
    if (name === "AsyncLocalStorage") return false;
    if (PROMISE_NAMES.has(name) || flagged.has(name)) return true;
    return (
      node.typeArguments?.some((arg) => typeContainsFlagged(arg, flagged)) ??
      false
    );
  }
  if (ts.isPropertySignature(node)) {
    return node.type ? typeContainsFlagged(node.type, flagged) : false;
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && typeContainsFlagged(child, flagged)) found = true;
  });
  return found;
}

/**
 * Returns true if `expr` initializes or holds a `Promise` or an instance of a
 * flagged type/class, ignoring function expressions/arrows and
 * `new AsyncLocalStorage<...>()`.
 */
function exprContainsFlagged(
  expr: ts.Expression,
  flagged: ReadonlySet<string>,
): boolean {
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return false;

  if (ts.isParenthesizedExpression(expr)) {
    return exprContainsFlagged(expr.expression, flagged);
  }
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return (
      typeContainsFlagged(expr.type, flagged) ||
      exprContainsFlagged(expr.expression, flagged)
    );
  }
  if (ts.isTypeAssertionExpression(expr)) {
    return (
      typeContainsFlagged(expr.type, flagged) ||
      exprContainsFlagged(expr.expression, flagged)
    );
  }
  if (ts.isNewExpression(expr)) {
    if (isAsyncLocalStorageExpr(expr.expression)) return false;
    if (ts.isIdentifier(expr.expression)) {
      const callee = expr.expression.text;
      if (PROMISE_NAMES.has(callee) || flagged.has(callee)) return true;
    }
    if (expr.typeArguments?.some((t) => typeContainsFlagged(t, flagged))) {
      return true;
    }
    return (
      expr.arguments?.some((a) => exprContainsFlagged(a, flagged)) ?? false
    );
  }
  if (ts.isCallExpression(expr)) {
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      PROMISE_NAMES.has(expr.expression.expression.text)
    ) {
      return true;
    }
    if (expr.typeArguments?.some((t) => typeContainsFlagged(t, flagged))) {
      return true;
    }
    return expr.arguments.some((a) => exprContainsFlagged(a, flagged));
  }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) {
        if (exprContainsFlagged(prop.initializer, flagged)) return true;
      } else if (ts.isSpreadAssignment(prop)) {
        if (exprContainsFlagged(prop.expression, flagged)) return true;
      }
    }
    return false;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.some((el) => exprContainsFlagged(el, flagged));
  }
  return false;
}

function heritageMatchesFlagged(
  clauses: ts.NodeArray<ts.HeritageClause> | undefined,
  flagged: ReadonlySet<string>,
): boolean {
  if (!clauses) return false;
  for (const clause of clauses) {
    for (const t of clause.types) {
      if (ts.isIdentifier(t.expression) && flagged.has(t.expression.text)) {
        return true;
      }
      if (t.typeArguments?.some((a) => typeContainsFlagged(a, flagged))) {
        return true;
      }
    }
  }
  return false;
}

interface Violation {
  file: string;
  line: number;
  name: string;
}

function scanSource(code: string, file: string): Violation[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);

  const typeAliases: ts.TypeAliasDeclaration[] = [];
  const interfaces: ts.InterfaceDeclaration[] = [];
  const classes: ts.ClassDeclaration[] = [];

  const collectDecls = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node)) typeAliases.push(node);
    else if (ts.isInterfaceDeclaration(node)) interfaces.push(node);
    else if (ts.isClassDeclaration(node)) classes.push(node);
    ts.forEachChild(node, collectDecls);
  };
  collectDecls(sf);

  // Fixed-point resolution across type aliases, interfaces, and classes that
  // contain non-function properties referencing Promise<...>.
  const flagged = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const decl of typeAliases) {
      const name = decl.name.text;
      if (flagged.has(name)) continue;
      if (typeContainsFlagged(decl.type, flagged)) {
        flagged.add(name);
        changed = true;
      }
    }
    for (const decl of interfaces) {
      const name = decl.name.text;
      if (flagged.has(name)) continue;
      const hasFlaggedMember =
        heritageMatchesFlagged(decl.heritageClauses, flagged) ||
        decl.members.some(
          (m) =>
            ts.isPropertySignature(m) &&
            m.type !== undefined &&
            typeContainsFlagged(m.type, flagged),
        );
      if (hasFlaggedMember) {
        flagged.add(name);
        changed = true;
      }
    }
    for (const decl of classes) {
      const name = decl.name?.text;
      if (!name || flagged.has(name)) continue;
      const hasFlaggedField =
        heritageMatchesFlagged(decl.heritageClauses, flagged) ||
        decl.members.some(
          (m) =>
            ts.isPropertyDeclaration(m) &&
            ((m.type !== undefined && typeContainsFlagged(m.type, flagged)) ||
              (m.initializer !== undefined &&
                exprContainsFlagged(m.initializer, flagged))),
        );
      if (hasFlaggedField) {
        flagged.add(name);
        changed = true;
      }
    }
  }

  const violations: Violation[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (
        decl.initializer &&
        (ts.isArrowFunction(decl.initializer) ||
          ts.isFunctionExpression(decl.initializer))
      ) {
        continue;
      }
      const badType =
        decl.type !== undefined && typeContainsFlagged(decl.type, flagged);
      const badInit =
        decl.initializer !== undefined &&
        exprContainsFlagged(decl.initializer, flagged);
      if (badType || badInit) {
        const { line } = sf.getLineAndCharacterOfPosition(decl.getStart(sf));
        violations.push({
          file,
          line: line + 1,
          name: decl.name.getText(sf),
        });
      }
    }
  }
  return violations;
}

describe("no module-level Promise caches in Worker code", () => {
  it("zero Worker source files cache a Promise in module-scope state", () => {
    const violations: Violation[] = [];
    for (const root of WORKER_ROOTS) {
      const absRoot = join(REPO_ROOT, root);
      for (const absFile of walkTsFiles(absRoot)) {
        const rel = relative(REPO_ROOT, absFile).split(sep).join("/");
        if (EXCLUDED_FILES.has(rel)) continue;
        const code = readFileSync(absFile, "utf8");
        violations.push(...scanSource(code, rel));
      }
    }
    expect(violations.map((v) => `${v.file}:${v.line} (${v.name})`)).toEqual(
      [],
    );
  });

  it("catches direct Map/WeakMap Promise caches, type-aliased caches, and singleton class fields", () => {
    const direct = scanSource(
      `
      const keys = new Map<string, Promise<CryptoKey>>();
      const oa = new WeakMap<object, Promise<string>>();
      let slot: { secret: string; keys: Promise<string> } | undefined;
      const eager = Promise.resolve("x");
      `,
      "direct.ts",
    );
    expect(direct.map((v) => v.name)).toEqual(["keys", "oa", "slot", "eager"]);

    const aliased = scanSource(
      `
      type CachedHeader = { created: number; value: Promise<string> };
      const headersByKey = new WeakMap<CryptoKey, Map<string, CachedHeader>>();
      interface MarkerEntry { mode: string; done: Promise<void>; }
      let synced: MarkerEntry | null = null;
      `,
      "aliased.ts",
    );
    expect(aliased.map((v) => v.name)).toEqual(["headersByKey", "synced"]);

    const singletonClass = scanSource(
      `
      class JwksCache {
        private readonly imported = new Map<string, Promise<CryptoKey>>();
      }
      const isolateJwks = new JwksCache();
      `,
      "singleton.ts",
    );
    expect(singletonClass.map((v) => v.name)).toEqual(["isolateJwks"]);
  });

  it("allows resolved-value caches, async functions, AsyncLocalStorage, and uninstantiated DO classes", () => {
    const safe = scanSource(
      `
      import { AsyncLocalStorage } from "node:async_hooks";
      const keys = new Map<string, CryptoKey>();
      const oa = new WeakMap<object, { tag: string | null }>();
      const load = async (): Promise<string> => "ok";
      const handlers: Record<string, () => Promise<void>> = {
        run: async () => {},
      };
      type PlanScope = { pending?: Promise<string> };
      const scope = new AsyncLocalStorage<PlanScope>();
      export class DocRoom {
        private chain: Promise<void> = Promise.resolve();
      }
      `,
      "safe.ts",
    );
    expect(safe).toEqual([]);
  });
});
