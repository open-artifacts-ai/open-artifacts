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
// store a `Promise<T>` or `PromiseLike<T>` in module-scope state.

const REPO_ROOT = join(import.meta.dirname, "../../../..");

const WORKER_ROOTS = [
  "apps/server/src",
  "apps/auth-broker/src",
  "apps/directory-broker/src",
  "apps/demo-ops/src",
  "packages/auth-core/src",
  "packages/broker-core/src",
  "packages/doc-ops/src",
  "packages/doc-schema/src",
  "packages/shared/src",
] as const;

/**
 * Test-only hooks stripped from production bundles (`__OA_TEST_HOOKS_ALLOWED__`
 * is `"false"` in wrangler.template.jsonc, enforced by check-no-test-hooks.ts).
 */
const EXCLUDED_FILES = new Set(["apps/server/src/test-hooks/otp-wait.ts"]);

const PROMISE_NAMES = new Set(["Promise", "PromiseLike"]);
const COLLECTION_NAMES = new Set(["Map", "WeakMap", "Set"]);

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

function hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
  return ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false;
}

function isAsyncLocalStorageExpr(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === "AsyncLocalStorage";
  if (ts.isPropertyAccessExpression(expr))
    return expr.name.text === "AsyncLocalStorage";
  return false;
}

function isCryptoSubtleCall(callee: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const target = callee.expression;
  if (ts.isPropertyAccessExpression(target) && target.name.text === "subtle") {
    if (
      ts.isIdentifier(target.expression) &&
      target.expression.text === "crypto"
    )
      return true;
    if (
      ts.isPropertyAccessExpression(target.expression) &&
      ts.isIdentifier(target.expression.expression) &&
      target.expression.expression.text === "globalThis" &&
      target.expression.name.text === "crypto"
    ) {
      return true;
    }
  }
  return false;
}

function isFetchCall(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee) && callee.text === "fetch") return true;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "fetch") {
    return true;
  }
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
  if (ts.isPropertySignature(node) || ts.isIndexSignatureDeclaration(node)) {
    return node.type ? typeContainsFlagged(node.type, flagged) : false;
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && typeContainsFlagged(child, flagged)) found = true;
  });
  return found;
}

interface ExprContext {
  flagged: ReadonlySet<string>;
  asyncFunctions: ReadonlySet<string>;
  isPromiseVar?: (name: string) => boolean;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

/**
 * Returns true if `expr` initializes or evaluates to a `Promise`/`PromiseLike`,
 * a call to a Promise-producing API (`fetch`, `crypto.subtle.*`, `Promise.*`,
 * same-file `async` function, or async IIFE), a tracked local Promise variable,
 * or an instance/container of a flagged type/class.
 *
 * Ignores function expressions/arrows, `await ...` (which unwraps a Promise to
 * its resolved value), and `new AsyncLocalStorage<...>()`.
 */
function exprContainsFlagged(expr: ts.Expression, ctx: ExprContext): boolean {
  if (
    ts.isArrowFunction(expr) ||
    ts.isFunctionExpression(expr) ||
    ts.isAwaitExpression(expr)
  ) {
    return false;
  }
  if (ts.isIdentifier(expr)) {
    return ctx.isPromiseVar?.(expr.text) ?? false;
  }
  if (ts.isParenthesizedExpression(expr)) {
    return exprContainsFlagged(expr.expression, ctx);
  }
  if (ts.isNonNullExpression(expr)) {
    return exprContainsFlagged(expr.expression, ctx);
  }
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return (
      typeContainsFlagged(expr.type, ctx.flagged) ||
      exprContainsFlagged(expr.expression, ctx)
    );
  }
  if (ts.isTypeAssertionExpression(expr)) {
    return (
      typeContainsFlagged(expr.type, ctx.flagged) ||
      exprContainsFlagged(expr.expression, ctx)
    );
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      exprContainsFlagged(expr.whenTrue, ctx) ||
      exprContainsFlagged(expr.whenFalse, ctx)
    );
  }
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    return (
      exprContainsFlagged(expr.left, ctx) ||
      exprContainsFlagged(expr.right, ctx)
    );
  }
  if (ts.isNewExpression(expr)) {
    if (isAsyncLocalStorageExpr(expr.expression)) return false;
    if (ts.isIdentifier(expr.expression)) {
      const callee = expr.expression.text;
      if (PROMISE_NAMES.has(callee) || ctx.flagged.has(callee)) return true;
    }
    if (expr.typeArguments?.some((t) => typeContainsFlagged(t, ctx.flagged))) {
      return true;
    }
    return expr.arguments?.some((a) => exprContainsFlagged(a, ctx)) ?? false;
  }
  if (ts.isCallExpression(expr)) {
    const callee = unwrapParens(expr.expression);
    if (isFetchCall(callee) || isCryptoSubtleCall(callee)) return true;
    if (ts.isIdentifier(callee) && ctx.asyncFunctions.has(callee.text)) {
      return true;
    }
    if (
      (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) &&
      hasModifier(callee, ts.SyntaxKind.AsyncKeyword)
    ) {
      return true;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      if (
        ts.isIdentifier(callee.expression) &&
        PROMISE_NAMES.has(callee.expression.text)
      ) {
        return true;
      }
      if (
        callee.name.text === "then" ||
        callee.name.text === "catch" ||
        callee.name.text === "finally"
      ) {
        return true;
      }
    }
    if (expr.typeArguments?.some((t) => typeContainsFlagged(t, ctx.flagged))) {
      return true;
    }
    return expr.arguments.some((a) => exprContainsFlagged(a, ctx));
  }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) {
        if (exprContainsFlagged(prop.initializer, ctx)) return true;
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (ctx.isPromiseVar?.(prop.name.text)) return true;
      } else if (ts.isSpreadAssignment(prop)) {
        if (exprContainsFlagged(prop.expression, ctx)) return true;
      }
    }
    return false;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.some((el) => exprContainsFlagged(el, ctx));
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
      if (
        ts.isIdentifier(t.expression) &&
        (PROMISE_NAMES.has(t.expression.text) || flagged.has(t.expression.text))
      ) {
        return true;
      }
      if (t.typeArguments?.some((a) => typeContainsFlagged(a, flagged))) {
        return true;
      }
    }
  }
  return false;
}

function isCollectionType(type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isTypeReferenceNode(type)) {
    return COLLECTION_NAMES.has(entityNameText(type.typeName));
  }
  if (ts.isUnionTypeNode(type)) {
    return type.types.some((t) => isCollectionType(t));
  }
  return false;
}

function isCollectionInit(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  const inner = unwrapParens(expr);
  if (ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)) {
    return isCollectionType(inner.type) || isCollectionInit(inner.expression);
  }
  return (
    ts.isNewExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    COLLECTION_NAMES.has(inner.expression.text)
  );
}

function returnsPromiseType(type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  return typeContainsFlagged(type, new Set());
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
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
  const asyncFunctions = new Set<string>();

  const collectDecls = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node)) typeAliases.push(node);
    else if (ts.isInterfaceDeclaration(node)) interfaces.push(node);
    else if (ts.isClassDeclaration(node)) classes.push(node);
    else if (ts.isFunctionDeclaration(node) && node.name) {
      if (
        hasModifier(node, ts.SyntaxKind.AsyncKeyword) ||
        returnsPromiseType(node.type)
      ) {
        asyncFunctions.add(node.name.text);
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = unwrapParens(node.initializer);
      if (
        (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
        (hasModifier(init, ts.SyntaxKind.AsyncKeyword) ||
          returnsPromiseType(init.type))
      ) {
        asyncFunctions.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectDecls);
  };
  collectDecls(sf);

  // Fixed-point resolution across type aliases, interfaces, and classes that
  // contain non-function properties or index signatures referencing
  // Promise/PromiseLike.
  const flagged = new Set<string>();
  const baseCtx: ExprContext = { flagged, asyncFunctions };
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
            (ts.isPropertySignature(m) || ts.isIndexSignatureDeclaration(m)) &&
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
            !hasModifier(m, ts.SyntaxKind.StaticKeyword) &&
            ((m.type !== undefined && typeContainsFlagged(m.type, flagged)) ||
              (m.initializer !== undefined &&
                exprContainsFlagged(m.initializer, baseCtx))),
        );
      if (hasFlaggedField) {
        flagged.add(name);
        changed = true;
      }
    }
  }

  const violations: Violation[] = [];
  const reported = new Set<string>();
  const report = (node: ts.Node, name: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const key = `${line + 1}:${name}`;
    if (reported.has(key)) return;
    reported.add(key);
    violations.push({ file, line: line + 1, name });
  };

  // Track module-scope collections (Map/WeakMap/Set) and module-scope `let`
  // variables so deferred writes inside functions are also caught.
  const moduleCollections = new Set<string>();
  const moduleLets = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isLet = (stmt.declarationList.flags & ts.NodeFlags.Const) === 0;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          if (
            isCollectionType(decl.type) ||
            isCollectionInit(decl.initializer)
          ) {
            moduleCollections.add(decl.name.text);
          }
          if (
            isLet &&
            (!decl.initializer ||
              (!ts.isArrowFunction(decl.initializer) &&
                !ts.isFunctionExpression(decl.initializer)))
          ) {
            moduleLets.add(decl.name.text);
          }
        }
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
          exprContainsFlagged(decl.initializer, baseCtx);
        if (badType || badInit) {
          report(decl, decl.name.getText(sf));
        }
      }
    }
  }

  // Flag `static` class fields containing Promise/PromiseLike or initialized
  // with a Promise expression (static fields live at module scope).
  for (const decl of classes) {
    const className = decl.name?.text ?? "<anonymous>";
    for (const member of decl.members) {
      if (
        !ts.isPropertyDeclaration(member) ||
        !hasModifier(member, ts.SyntaxKind.StaticKeyword)
      ) {
        continue;
      }
      if (
        member.initializer &&
        (ts.isArrowFunction(member.initializer) ||
          ts.isFunctionExpression(member.initializer))
      ) {
        continue;
      }
      const badType =
        member.type !== undefined && typeContainsFlagged(member.type, flagged);
      const badInit =
        member.initializer !== undefined &&
        exprContainsFlagged(member.initializer, baseCtx);
      if (badType || badInit) {
        report(member, `${className}.${member.name.getText(sf)}`);
      }
    }
  }

  // Scan function/method bodies and top-level statements for deferred writes of
  // Promise expressions into module-scope Map/WeakMap/Set or module-scope `let`.
  const isAssignOp = (kind: ts.SyntaxKind) =>
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken;

  interface LexicalScope {
    declared: Set<string>;
    promiseVars: Set<string>;
    parent: LexicalScope | null;
  }

  const findOwner = (
    scope: LexicalScope,
    name: string,
  ): LexicalScope | null => {
    let cur: LexicalScope | null = scope;
    while (cur) {
      if (cur.declared.has(name)) return cur;
      cur = cur.parent;
    }
    return null;
  };

  const isShadowedFromModule = (scope: LexicalScope, name: string): boolean => {
    const owner = findOwner(scope, name);
    return owner !== null && owner.parent !== null;
  };

  const isPromiseVarInScope = (scope: LexicalScope, name: string): boolean => {
    const owner = findOwner(scope, name);
    if (owner) return owner.promiseVars.has(name);
    let cur: LexicalScope | null = scope;
    while (cur) {
      if (cur.promiseVars.has(name)) return true;
      cur = cur.parent;
    }
    return false;
  };

  const scanScope = (node: ts.Node, scope: LexicalScope) => {
    const ctx: ExprContext = {
      flagged,
      asyncFunctions,
      isPromiseVar: (name) => isPromiseVarInScope(scope, name),
    };

    const visit = (cur: ts.Node) => {
      if (
        cur !== node &&
        (ts.isFunctionDeclaration(cur) ||
          ts.isFunctionExpression(cur) ||
          ts.isArrowFunction(cur) ||
          ts.isMethodDeclaration(cur))
      ) {
        const fnScope: LexicalScope = {
          declared: new Set(),
          promiseVars: new Set(),
          parent: scope,
        };
        for (const param of cur.parameters) {
          collectBindingNames(param.name, fnScope.declared);
          if (
            ts.isIdentifier(param.name) &&
            param.type &&
            typeContainsFlagged(param.type, flagged)
          ) {
            fnScope.promiseVars.add(param.name.text);
          }
        }
        if (cur.body) scanScope(cur.body, fnScope);
        return;
      }

      if (
        cur !== node &&
        (ts.isBlock(cur) ||
          ts.isForStatement(cur) ||
          ts.isForInStatement(cur) ||
          ts.isForOfStatement(cur) ||
          ts.isCatchClause(cur) ||
          ts.isCaseBlock(cur))
      ) {
        const childScope: LexicalScope = {
          declared: new Set(),
          promiseVars: new Set(),
          parent: scope,
        };
        if (ts.isCatchClause(cur)) {
          if (cur.variableDeclaration) {
            collectBindingNames(
              cur.variableDeclaration.name,
              childScope.declared,
            );
          }
          scanScope(cur.block, childScope);
          return;
        }
        scanScope(cur, childScope);
        return;
      }

      if (cur !== node && ts.isVariableDeclaration(cur)) {
        const names = new Set<string>();
        collectBindingNames(cur.name, names);
        for (const n of names) {
          scope.declared.add(n);
          scope.promiseVars.delete(n);
        }
        if (ts.isIdentifier(cur.name)) {
          const isPromType =
            cur.type !== undefined && typeContainsFlagged(cur.type, flagged);
          const isPromInit =
            cur.initializer !== undefined &&
            exprContainsFlagged(cur.initializer, ctx);
          if (isPromType || isPromInit) {
            scope.promiseVars.add(cur.name.text);
          }
        }
      }

      if (
        ts.isBinaryExpression(cur) &&
        isAssignOp(cur.operatorToken.kind) &&
        ts.isIdentifier(cur.left)
      ) {
        const target = cur.left.text;
        const owner = findOwner(scope, target);
        const rhsIsPromise = exprContainsFlagged(cur.right, ctx);
        if (moduleLets.has(target) && !isShadowedFromModule(scope, target)) {
          if (rhsIsPromise) report(cur, target);
        } else if (rhsIsPromise) {
          (owner ?? scope).promiseVars.add(target);
        } else if (
          cur.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (owner === null || owner === scope)
        ) {
          (owner ?? scope).promiseVars.delete(target);
        }
      }

      if (
        ts.isCallExpression(cur) &&
        ts.isPropertyAccessExpression(cur.expression) &&
        ts.isIdentifier(cur.expression.expression)
      ) {
        const obj = cur.expression.expression.text;
        const method = cur.expression.name.text;
        if (moduleCollections.has(obj) && !isShadowedFromModule(scope, obj)) {
          if (method === "set" && cur.arguments.length >= 2) {
            const valArg = cur.arguments[1];
            if (valArg && exprContainsFlagged(valArg, ctx)) {
              report(cur, `${obj}.set`);
            }
          } else if (method === "add" && cur.arguments.length >= 1) {
            const valArg = cur.arguments[0];
            if (valArg && exprContainsFlagged(valArg, ctx)) {
              report(cur, `${obj}.add`);
            }
          }
        }
      }

      ts.forEachChild(cur, visit);
    };

    ts.forEachChild(node, visit);
  };

  scanScope(sf, { declared: new Set(), promiseVars: new Set(), parent: null });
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
  }, 30_000);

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

  it("catches PromiseLike everywhere, static class fields, and interface/type index signatures", () => {
    const promiseLike = scanSource(
      `
      const a = new Map<string, PromiseLike<string>>();
      type Alias = { p: PromiseLike<number> };
      let b: Alias | null = null;
      interface Thenable extends PromiseLike<string> {}
      let c: Thenable | undefined;
      class Holder {
        field: PromiseLike<boolean> | null = null;
      }
      const d = new Holder();
      `,
      "promise-like.ts",
    );
    expect(promiseLike.map((v) => v.name)).toEqual(["a", "b", "c", "d"]);

    const staticFields = scanSource(
      `
      class StaticCaches {
        static byKey = new Map<string, Promise<string>>();
        static like: PromiseLike<void> | null = null;
        static eager = Promise.resolve(1);
        static fetched = fetch("https://example.com");
      }
      `,
      "static-fields.ts",
    );
    expect(staticFields.map((v) => v.name)).toEqual([
      "StaticCaches.byKey",
      "StaticCaches.like",
      "StaticCaches.eager",
      "StaticCaches.fetched",
    ]);

    const indexSigs = scanSource(
      `
      interface IfaceMap {
        [k: string]: Promise<string>;
      }
      interface IfaceLikeMap {
        [k: string]: PromiseLike<number>;
      }
      type LitMap = { [k: string]: PromiseLike<string> };
      const i1: IfaceMap = {};
      const i2: IfaceLikeMap = {};
      const l1: LitMap = {};
      `,
      "index-sigs.ts",
    );
    expect(indexSigs.map((v) => v.name)).toEqual(["i1", "i2", "l1"]);
  });

  it("catches module-scope vars initialized from fetch, crypto.subtle, Promise.*, new Promise, and same-file async functions", () => {
    const inits = scanSource(
      `
      async function makeAsync() { return "ok"; }
      const arrowAsync = async () => 123;
      const a = fetch("https://example.com");
      const b = crypto.subtle.digest("SHA-256", new Uint8Array());
      const c = Promise.all([]);
      const d = new Promise<void>((r) => r());
      const e = makeAsync();
      let f = arrowAsync();
      `,
      "module-inits.ts",
    );
    expect(inits.map((v) => v.name)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("catches deferred writes to module-scope Map/WeakMap/Set and assignments to module-scope let vars", () => {
    const deferred = scanSource(
      `
      async function loadValue(k: string) { return k; }
      const cache = new Map<string, unknown>();
      const weak = new WeakMap<object, unknown>();
      const bag = new Set<unknown>();
      let slot: unknown = null;

      function writeAll(obj: object, k: string, external: Promise<string>) {
        cache.set(k, Promise.resolve("v"));
        cache.set(k, loadValue(k));
        const pending = fetch("https://example.com");
        cache.set(k, pending);
        weak.set(obj, external);
        bag.add(crypto.subtle.digest("SHA-256", new Uint8Array()));
        slot = loadValue(k);
      }
      `,
      "deferred.ts",
    );
    expect(deferred.map((v) => v.name)).toEqual([
      "cache.set",
      "cache.set",
      "cache.set",
      "weak.set",
      "bag.add",
      "slot",
    ]);

    const methodFetchAndBlockShadow = scanSource(
      `
      const cache = new Map<string, unknown>();
      function writeFetcher(
        env: { ASSETS: { fetch(r: Request): Promise<Response> } },
        stub: { fetch(r: Request): Promise<Response> },
        key: string,
        req: Request,
      ) {
        cache.set(key, env.ASSETS.fetch(req));
        cache.set(key, stub.fetch(req));
        {
          const cache = new Map<string, Promise<Response>>();
          cache.set(key, fetch(req));
        }
        cache.set(key, fetch(req));
      }
      `,
      "method-fetch-and-block-shadow.ts",
    );
    expect(methodFetchAndBlockShadow.map((v) => v.name)).toEqual([
      "cache.set",
      "cache.set",
      "cache.set",
    ]);

    const blockAssignedOuter = scanSource(
      `
      const cache = new Map<string, unknown>();
      function assignInBlock() {
        let p: unknown;
        {
          p = fetch("/");
        }
        cache.set("k", p);
        let q: unknown;
        {
          q ??= fetch("/");
        }
        cache.set("k2", q);
        {
          const cache = new Map();
        }
        cache.set("k3", fetch("/"));
      }
      `,
      "block-assigned-outer.ts",
    );
    expect(blockAssignedOuter.map((v) => v.name)).toEqual([
      "cache.set",
      "cache.set",
      "cache.set",
    ]);
  });

  it("allows resolved-value caches, awaited writes, shadowed locals, async functions, AsyncLocalStorage, and uninstantiated DO classes", () => {
    const safe = scanSource(
      `
      import { AsyncLocalStorage } from "node:async_hooks";
      const keys = new Map<string, CryptoKey>();
      const oa = new WeakMap<object, { tag: string | null }>();
      let latest: string | null = null;
      const load = async (): Promise<string> => "ok";
      const handlers: Record<string, () => Promise<void>> = {
        run: async () => {},
      };
      type PlanScope = { pending?: Promise<string> };
      const scope = new AsyncLocalStorage<PlanScope>();
      export class DocRoom {
        private chain: Promise<void> = Promise.resolve();
        static helper = async () => "ok";
      }
      async function populate(k: string) {
        const val = await load();
        latest = val;
        keys.set(k, await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]) as CryptoKey);
      }
      function shadowed() {
        const keys = new Map<string, Promise<string>>();
        keys.set("local", Promise.resolve("fine-in-local-scope"));
      }
      `,
      "safe.ts",
    );
    expect(safe).toEqual([]);
  });
});
