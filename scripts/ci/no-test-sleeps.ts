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

const TEST_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh)$/;

/** Test files: a folder named test/tests/e2e, or a *.test / *.spec / test_* / *_test file anywhere. */
export const isTest = (path: string) =>
  TEST_EXT.test(path) &&
  (/(^|\/)(test|tests|e2e)\//.test(path) ||
    /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(path) ||
    /(^|\/)(test_[^/]+|[^/]+_test)\.(py|sh)$/.test(path));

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

const isTimersModule = (spec: string) =>
  spec === "node:timers" || spec === "timers" || isTimersPromises(spec);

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

const GLOBAL_RECEIVERS = new Set(["globalThis", "window", "global", "self"]);

type TimerName =
  | "setTimeout"
  | "clearTimeout"
  | "setInterval"
  | "clearInterval";
type ScheduleTimerApi = "setTimeout" | "setInterval";

type TimerBindings = {
  setTimeout: Set<ts.Node>;
  clearTimeout: Set<ts.Node>;
  setInterval: Set<ts.Node>;
  clearInterval: Set<ts.Node>;
  namespaces: Set<ts.Node>;
  promisify: Set<ts.Node>;
  promisifyCustom: Set<ts.Node>;
  utilNamespaces: Set<ts.Node>;
};

const isUtilModule = (spec: string) => spec === "node:util" || spec === "util";

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isModuleImportExpr(
  expr: ts.Expression,
  match: (spec: string) => boolean,
): boolean {
  const unwrapped = unwrapExpr(expr);
  const inner = ts.isAwaitExpression(unwrapped)
    ? unwrapExpr(unwrapped.expression)
    : unwrapped;
  return (
    ts.isCallExpression(inner) &&
    (inner.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(inner.expression) &&
        inner.expression.text === "require")) &&
    !!inner.arguments[0] &&
    ts.isStringLiteral(inner.arguments[0]) &&
    match(inner.arguments[0].text)
  );
}

const isTimersImportExpr = (expr: ts.Expression): boolean =>
  isModuleImportExpr(expr, isTimersModule);

const isUtilImportExpr = (expr: ts.Expression): boolean =>
  isModuleImportExpr(expr, isUtilModule);

function isPromisifyCallee(
  expr: ts.Expression,
  bindings: TimerBindings,
): boolean {
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e)) {
    const resolved = resolveBinding(e);
    if (resolved) return bindings.promisify.has(resolved);
    return e.text === "promisify";
  }
  if (
    (ts.isPropertyAccessExpression(e) && e.name.text === "promisify") ||
    (ts.isElementAccessExpression(e) &&
      ts.isStringLiteral(e.argumentExpression) &&
      e.argumentExpression.text === "promisify")
  ) {
    if (isUtilImportExpr(e.expression)) return true;
    if (ts.isIdentifier(e.expression)) {
      const resolved = resolveBinding(e.expression);
      return !!resolved && bindings.utilNamespaces.has(resolved);
    }
  }
  return false;
}

function isPromisifyCustomExpr(
  expr: ts.Expression,
  bindings: TimerBindings,
): boolean {
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e)) {
    const resolved = resolveBinding(e);
    return !!resolved && bindings.promisifyCustom.has(resolved);
  }
  if (
    (ts.isPropertyAccessExpression(e) && e.name.text === "custom") ||
    (ts.isElementAccessExpression(e) &&
      ts.isStringLiteral(e.argumentExpression) &&
      e.argumentExpression.text === "custom")
  ) {
    return isPromisifyCallee(e.expression, bindings);
  }
  // `Symbol.for("nodejs.util.promisify.custom")`
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    ts.isIdentifier(e.expression.expression) &&
    e.expression.expression.text === "Symbol" &&
    e.expression.name.text === "for" &&
    e.arguments[0] &&
    ts.isStringLiteral(e.arguments[0]) &&
    e.arguments[0].text === "nodejs.util.promisify.custom"
  ) {
    return true;
  }
  return false;
}

/** Collects imported/aliased `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`, `node:timers`, and `node:util` `promisify` bindings. */
function collectTimerBindings(sf: ts.SourceFile): TimerBindings {
  const bindings: TimerBindings = {
    setTimeout: new Set(),
    clearTimeout: new Set(),
    setInterval: new Set(),
    clearInterval: new Set(),
    namespaces: new Set(),
    promisify: new Set(),
    promisifyCustom: new Set(),
    utilNamespaces: new Set(),
  };
  const recordProp = (prop: string, target: ts.Node) => {
    if (prop === "setTimeout") bindings.setTimeout.add(target);
    else if (prop === "clearTimeout") bindings.clearTimeout.add(target);
    else if (prop === "setInterval") bindings.setInterval.add(target);
    else if (prop === "clearInterval") bindings.clearInterval.add(target);
  };
  const recordObjectPattern = (
    pat: ts.ObjectBindingPattern,
    onProp: (prop: string, target: ts.Node) => void,
  ) => {
    for (const el of pat.elements) {
      if (!ts.isIdentifier(el.name)) continue;
      const prop = el.propertyName
        ? ts.isIdentifier(el.propertyName) ||
          ts.isStringLiteral(el.propertyName)
          ? el.propertyName.text
          : undefined
        : el.name.text;
      if (prop) onProp(prop, el.name);
    }
  };
  const recordUtilProp = (prop: string, target: ts.Node) => {
    if (prop === "promisify") bindings.promisify.add(target);
  };
  visit(sf, (n) => {
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      n.importClause
    ) {
      const spec = n.moduleSpecifier.text;
      if (isTimersModule(spec)) {
        if (n.importClause.name) bindings.namespaces.add(n.importClause.name);
        const nb = n.importClause.namedBindings;
        if (nb) {
          if (ts.isNamespaceImport(nb)) bindings.namespaces.add(nb.name);
          else if (ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              const orig = el.propertyName
                ? el.propertyName.text
                : el.name.text;
              recordProp(orig, el.name);
            }
          }
        }
      } else if (isUtilModule(spec)) {
        if (n.importClause.name)
          bindings.utilNamespaces.add(n.importClause.name);
        const nb = n.importClause.namedBindings;
        if (nb) {
          if (ts.isNamespaceImport(nb)) bindings.utilNamespaces.add(nb.name);
          else if (ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              const orig = el.propertyName
                ? el.propertyName.text
                : el.name.text;
              recordUtilProp(orig, el.name);
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(n) && n.initializer) {
      if (isTimersImportExpr(n.initializer)) {
        if (ts.isIdentifier(n.name)) bindings.namespaces.add(n.name);
        else if (ts.isObjectBindingPattern(n.name))
          recordObjectPattern(n.name, recordProp);
      } else if (isUtilImportExpr(n.initializer)) {
        if (ts.isIdentifier(n.name)) bindings.utilNamespaces.add(n.name);
        else if (ts.isObjectBindingPattern(n.name))
          recordObjectPattern(n.name, recordUtilProp);
      } else if (ts.isObjectBindingPattern(n.name)) {
        if (isPromisifyCallee(n.initializer, bindings)) {
          recordObjectPattern(n.name, (prop, target) => {
            if (prop === "custom") bindings.promisifyCustom.add(target);
          });
        } else if (ts.isIdentifier(n.initializer)) {
          const resolved = resolveBinding(n.initializer);
          if (
            GLOBAL_RECEIVERS.has(n.initializer.text) ||
            (resolved && bindings.namespaces.has(resolved))
          ) {
            recordObjectPattern(n.name, recordProp);
          } else if (resolved && bindings.utilNamespaces.has(resolved)) {
            recordObjectPattern(n.name, recordUtilProp);
          }
        }
      } else if (ts.isIdentifier(n.name)) {
        if (isTimerCallee(n.initializer, "setTimeout", bindings))
          bindings.setTimeout.add(n.name);
        else if (isTimerCallee(n.initializer, "clearTimeout", bindings))
          bindings.clearTimeout.add(n.name);
        else if (isTimerCallee(n.initializer, "setInterval", bindings))
          bindings.setInterval.add(n.name);
        else if (isTimerCallee(n.initializer, "clearInterval", bindings))
          bindings.clearInterval.add(n.name);
        else if (isPromisifyCallee(n.initializer, bindings))
          bindings.promisify.add(n.name);
        else if (isPromisifyCustomExpr(n.initializer, bindings))
          bindings.promisifyCustom.add(n.name);
      }
    }
    return undefined;
  });
  return bindings;
}

function isTimerReceiver(
  expr: ts.Expression,
  bindings: TimerBindings,
): boolean {
  if (isTimersImportExpr(expr)) return true;
  if (!ts.isIdentifier(expr)) return false;
  const resolved = resolveBinding(expr);
  if (resolved) return bindings.namespaces.has(resolved);
  return GLOBAL_RECEIVERS.has(expr.text);
}

function isTimerCallee(
  expr: ts.Expression,
  name: TimerName,
  bindings: TimerBindings,
): boolean {
  if (ts.isIdentifier(expr)) {
    const resolved = resolveBinding(expr);
    if (resolved) return bindings[name].has(resolved);
    return expr.text === name;
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === name &&
    isTimerReceiver(expr.expression, bindings)
  )
    return true;
  if (
    ts.isElementAccessExpression(expr) &&
    ts.isStringLiteral(expr.argumentExpression) &&
    expr.argumentExpression.text === name &&
    isTimerReceiver(expr.expression, bindings)
  )
    return true;
  return false;
}

/** Finds a binding with `name` declared in a `BindingName` (ident or destructuring). */
function findInBindingName(
  binding: ts.BindingName,
  name: string,
): ts.Node | undefined {
  if (ts.isIdentifier(binding)) {
    return binding.text === name ? binding : undefined;
  }
  for (const el of binding.elements) {
    if (ts.isOmittedExpression(el)) continue;
    const hit = findInBindingName(el.name, name);
    if (hit) return hit;
  }
  return undefined;
}

/** Finds a `var` binding hoisted to `fnBody` without entering nested functions. */
function findHoistedVar(node: ts.Node, name: string): ts.Node | undefined {
  let found: ts.Node | undefined;
  visit(node, (n) => {
    if (found) return false;
    if (n !== node && isFunctionLike(n)) return false;
    if (
      ts.isVariableDeclarationList(n) &&
      !(n.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
    ) {
      for (const d of n.declarations) {
        const hit = findInBindingName(d.name, name);
        if (hit) {
          found = hit;
          return false;
        }
      }
    }
    return undefined;
  });
  return found;
}

/** Checks bindings declared directly by `scope`. */
function findBindingInScope(scope: ts.Node, name: string): ts.Node | undefined {
  if (
    ts.isBlock(scope) ||
    ts.isSourceFile(scope) ||
    ts.isCaseClause(scope) ||
    ts.isDefaultClause(scope)
  ) {
    for (const stmt of scope.statements) {
      if (ts.isVariableStatement(stmt)) {
        const list = stmt.declarationList;
        const isBlockScoped = !!(
          list.flags &
          (ts.NodeFlags.Let | ts.NodeFlags.Const)
        );
        if (isBlockScoped || ts.isSourceFile(scope)) {
          for (const d of list.declarations) {
            const hit = findInBindingName(d.name, name);
            if (hit) return hit;
          }
        }
      } else if (
        (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
        stmt.name?.text === name
      ) {
        return stmt.name;
      } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
        const ic = stmt.importClause;
        if (ic.name?.text === name) return ic.name;
        const nb = ic.namedBindings;
        if (nb) {
          if (ts.isNamespaceImport(nb) && nb.name.text === name) return nb.name;
          if (ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              if (el.name.text === name) return el.name;
            }
          }
        }
      }
    }
    if (ts.isSourceFile(scope)) return findHoistedVar(scope, name);
  }
  if (
    ts.isForStatement(scope) ||
    ts.isForInStatement(scope) ||
    ts.isForOfStatement(scope)
  ) {
    const init = scope.initializer;
    if (init && ts.isVariableDeclarationList(init)) {
      for (const d of init.declarations) {
        const hit = findInBindingName(d.name, name);
        if (hit) return hit;
      }
    }
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration) {
    const hit = findInBindingName(scope.variableDeclaration.name, name);
    if (hit) return hit;
  }
  if (isFunctionLike(scope)) {
    for (const p of scope.parameters) {
      const hit = findInBindingName(p.name, name);
      if (hit) return hit;
    }
    if (scope.body) {
      const hit = findHoistedVar(scope.body, name);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** Resolves `ident` to its lexically enclosing declaration node (if any). */
function resolveBinding(ident: ts.Identifier): ts.Node | undefined {
  let cur: ts.Node | undefined = ident.parent;
  while (cur) {
    const hit = findBindingInScope(cur, ident.text);
    if (hit) return hit;
    cur = cur.parent;
  }
  return undefined;
}

/** Collects named local functions declared directly in `execBody`, keyed by binding node. */
function localFunctions(
  execBody: ts.Node,
): Map<
  ts.Node,
  ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration
> {
  const map = new Map<
    ts.Node,
    ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration
  >();
  visit(execBody, (n) => {
    if (n !== execBody && isFunctionLike(n)) {
      if (ts.isFunctionDeclaration(n) && n.name) map.set(n.name, n);
      return false;
    }
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer
    ) {
      const fn = unwrapExpr(n.initializer);
      if (isFunctionLike(fn)) {
        map.set(n.name, fn);
        return false;
      }
    }
    return undefined;
  });
  return map;
}

/** Unwraps `.unref()` / `.ref()` chains around a `setTimeout(...)` call and returns the target binding node. */
function timerAssignedBinding(call: ts.CallExpression): ts.Node | undefined {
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
    return p.name;
  if (
    p &&
    ts.isBinaryExpression(p) &&
    p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    p.right === cur &&
    ts.isIdentifier(p.left)
  )
    return resolveBinding(p.left);
  return undefined;
}

/**
 * True if `execBody` contains a `clearTimeout(timer)` referencing the same
 * lexical binding as `timerBinding`, reachable from a path outside `timerCall`
 * (ignoring unreferenced local functions and local functions only referenced
 * inside `timerCall`).
 */
function hasIndependentClear(
  execBody: ts.Node,
  timerCall: ts.CallExpression,
  timerBinding: ts.Node,
  bindings: TimerBindings,
): boolean {
  const locals = localFunctions(execBody);
  const localNodes = new Set<ts.Node>(locals.values());
  const visited = new Set<ts.Node>();
  const queue: ts.Node[] = [execBody];
  let cleared = false;

  const isPropertyOrDeclName = (id: ts.Identifier): boolean => {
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
        (isTimerCallee(n.expression, "clearTimeout", bindings) ||
          isTimerCallee(n.expression, "clearInterval", bindings)) &&
        n.arguments[0] &&
        ts.isIdentifier(n.arguments[0]) &&
        resolveBinding(n.arguments[0]) === timerBinding
      ) {
        cleared = true;
        return false;
      }
      if (ts.isIdentifier(n) && !isPropertyOrDeclName(n)) {
        const binding = resolveBinding(n);
        const fn = binding ? locals.get(binding) : undefined;
        if (fn && !visited.has(fn)) {
          visited.add(fn);
          queue.push(fn);
        }
      }
      return undefined;
    });
  }
  return cleared;
}

const PURE_READ_METHODS = new Set([
  "includes",
  "indexOf",
  "lastIndexOf",
  "slice",
  "join",
  "at",
  "concat",
  "toString",
  "hasOwnProperty",
]);

const CALLBACK_READ_METHODS = new Set([
  "map",
  "filter",
  "some",
  "every",
  "find",
  "findIndex",
]);

/** True if `ident` appears in a write position (direct assignment, destructuring assignment, `for..in`/`for..of` target, or update). */
function isWriteTarget(ident: ts.Identifier): boolean {
  let cur: ts.Node = ident;
  while (cur.parent) {
    const p = cur.parent;
    if (
      ts.isBinaryExpression(p) &&
      p.left === cur &&
      p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      return true;
    if (
      (ts.isForInStatement(p) || ts.isForOfStatement(p)) &&
      p.initializer === cur
    )
      return true;
    if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
      return (
        p.operator === ts.SyntaxKind.PlusPlusToken ||
        p.operator === ts.SyntaxKind.MinusMinusToken
      );
    if (
      ts.isArrayLiteralExpression(p) ||
      ts.isObjectLiteralExpression(p) ||
      ts.isShorthandPropertyAssignment(p) ||
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      ts.isSpreadElement(p) ||
      ts.isParenthesizedExpression(p)
    ) {
      cur = p;
      continue;
    }
    return false;
  }
  return false;
}

/** True if `binding` is ever reassigned (directly, via destructuring, or in a loop) anywhere in its source file. */
function isBindingReassigned(binding: ts.Node): boolean {
  let reassigned = false;
  visit(binding.getSourceFile(), (n) => {
    if (reassigned) return false;
    if (
      ts.isIdentifier(n) &&
      n !== binding &&
      resolveBinding(n) === binding &&
      isWriteTarget(n)
    ) {
      reassigned = true;
      return false;
    }
    return undefined;
  });
  return reassigned;
}

/** True if `call` invokes a callback read method whose callback cannot receive the 3rd `array` parameter (nor `arguments`). */
function isSafeCallbackReadCall(
  method: string,
  call: ts.CallExpression,
): boolean {
  if (!CALLBACK_READ_METHODS.has(method)) return false;
  const arg0 = call.arguments[0];
  if (arg0 && ts.isIdentifier(arg0)) {
    const b = resolveBinding(arg0);
    if (!b?.parent) return false;
    if (
      ts.isVariableDeclaration(b.parent) &&
      b.parent.parent &&
      ts.isVariableDeclarationList(b.parent.parent) &&
      !(b.parent.parent.flags & ts.NodeFlags.Const)
    )
      return false;
    if (ts.isFunctionDeclaration(b.parent) && isBindingReassigned(b))
      return false;
  }
  const cb = resolveFunction(arg0);
  if (!cb?.body) return false;
  // A 3rd parameter (or `...rest` or `arguments` in a non-arrow function) receives the array itself.
  if (
    cb.parameters.length > 2 ||
    cb.parameters.some((param) => !!param.dotDotDotToken)
  )
    return false;
  if (!ts.isArrowFunction(cb)) {
    let usesArguments = false;
    visit(cb.body, (n) => {
      if (usesArguments) return false;
      if (ts.isIdentifier(n) && n.text === "arguments") {
        usesArguments = true;
        return false;
      }
      return undefined;
    });
    if (usesArguments) return false;
  }
  return true;
}

/** True if a call expression is a known read-only assertion/inspection (`expect(...)`, `assert.*(...)`, `console.*(...)`, `JSON.stringify(...)`, `Array.isArray(...)`). */
function isReadOnlyCall(call: ts.CallExpression): boolean {
  const e = call.expression;
  if (ts.isIdentifier(e))
    return (
      e.text === "expect" ||
      e.text === "assert" ||
      e.text === "Boolean" ||
      e.text === "String"
    );
  if (ts.isPropertyAccessExpression(e)) {
    const obj = ts.isIdentifier(e.expression) ? e.expression.text : "";
    if (obj === "assert" || obj === "console" || obj === "expect") return true;
    if (obj === "JSON" && e.name.text === "stringify") return true;
    if (obj === "Array" && e.name.text === "isArray") return true;
    if (
      obj === "Promise" &&
      (e.name.text === "race" ||
        e.name.text === "any" ||
        e.name.text === "all" ||
        e.name.text === "allSettled")
    )
      return true;
    if (e.name.text === "enable" || e.name.text === "useFakeTimers")
      return true;
  }
  return false;
}

/** True if every reference to `binding` (and any shallow copies/aliases of it) is strictly read-only. */
function isUnmutatedConstBinding(
  binding: ts.Node,
  seen = new Set<ts.Node>(),
): boolean {
  if (seen.has(binding)) return true;
  seen.add(binding);
  const sf = binding.getSourceFile();
  let mutated = false;
  visit(sf, (n) => {
    if (mutated) return false;
    if (ts.isIdentifier(n) && n !== binding && resolveBinding(n) === binding) {
      // Walk up property/element access chains (e.g. `opts.apis[0]`).
      let cur: ts.Node = n;
      while (
        cur.parent &&
        ((ts.isPropertyAccessExpression(cur.parent) &&
          cur.parent.expression === cur) ||
          (ts.isElementAccessExpression(cur.parent) &&
            cur.parent.expression === cur) ||
          ts.isParenthesizedExpression(cur.parent) ||
          ts.isAsExpression(cur.parent) ||
          ts.isNonNullExpression(cur.parent))
      ) {
        cur = cur.parent;
      }
      const p = cur.parent;
      if (!p) return undefined;
      // Direct assignment or delete on `binding` or any nested property/element.
      if (
        (ts.isBinaryExpression(p) &&
          p.left === cur &&
          p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        ts.isDeleteExpression(p) ||
        ts.isPrefixUnaryExpression(p) ||
        ts.isPostfixUnaryExpression(p)
      ) {
        mutated = true;
        return false;
      }
      // Calling a method on `opts` or `opts.apis`: only strictly read-only dot methods are safe.
      if (ts.isCallExpression(p) && p.expression === cur) {
        if (
          ts.isPropertyAccessExpression(cur) &&
          (PURE_READ_METHODS.has(cur.name.text) ||
            isSafeCallbackReadCall(cur.name.text, p))
        ) {
          return undefined;
        }
        mutated = true;
        return false;
      }
      // Spread `{ ...opts }`: safe only if the enclosing object literal is not assigned to a mutated binding.
      if (ts.isSpreadAssignment(p) && p.expression === cur) {
        const objLit = p.parent;
        const objParent = objLit?.parent;
        if (
          objParent &&
          ts.isVariableDeclaration(objParent) &&
          ts.isIdentifier(objParent.name)
        ) {
          if (!isUnmutatedConstBinding(objParent.name, seen)) {
            mutated = true;
            return false;
          }
          return undefined;
        }
        if (
          objParent &&
          ts.isCallExpression(objParent) &&
          isReadOnlyCall(objParent)
        ) {
          return undefined;
        }
        mutated = true;
        return false;
      }
      // Aliasing `const a = opts.apis` — safe only if `a` is also unmutated.
      if (ts.isVariableDeclaration(p) && p.initializer === cur) {
        if (
          !ts.isIdentifier(p.name) ||
          !isUnmutatedConstBinding(p.name, seen)
        ) {
          mutated = true;
          return false;
        }
        return undefined;
      }
      // Passing as a call argument — safe only for known read-only calls (`expect`, `assert.*`, `enable`, etc.).
      if (
        ts.isCallExpression(p) &&
        p.arguments.includes(cur as ts.Expression)
      ) {
        if (!isReadOnlyCall(p)) {
          mutated = true;
          return false;
        }
        return undefined;
      }
      // Pure read comparisons (e.g., `opts.apis[0] === "setTimeout"`).
      if (ts.isBinaryExpression(p)) return undefined;
      mutated = true;
      return false;
    }
    return undefined;
  });
  return !mutated;
}

/** Resolves an inline object literal or an unmutated `const` identifier initialized with one. */
function resolveStaticObjectLiteral(
  expr: ts.Expression,
  seen = new Set<ts.Node>(),
): ts.ObjectLiteralExpression | undefined {
  const e = unwrapExpr(expr);
  if (ts.isObjectLiteralExpression(e)) return e;
  if (ts.isIdentifier(e)) {
    const binding = resolveBinding(e);
    if (
      binding &&
      !seen.has(binding) &&
      binding.parent &&
      ts.isVariableDeclaration(binding.parent) &&
      binding.parent.parent &&
      ts.isVariableDeclarationList(binding.parent.parent) &&
      binding.parent.parent.flags & ts.NodeFlags.Const &&
      binding.parent.initializer &&
      isUnmutatedConstBinding(binding)
    ) {
      seen.add(binding);
      return resolveStaticObjectLiteral(binding.parent.initializer, seen);
    }
  }
  return undefined;
}

/** Checks if an options object's array property (`apis` or `toFake`) statically guarantees `timerApi` is mocked. */
function fakesSetTimeoutOption(
  arg: ts.Expression | undefined,
  propName: "apis" | "toFake",
  timerApi: ScheduleTimerApi = "setTimeout",
): boolean {
  if (!arg) return true;
  const rootObj = resolveStaticObjectLiteral(arg);
  if (!rootObj) return false;
  let ok = true;
  const applyObj = (
    obj: ts.ObjectLiteralExpression,
    seen: Set<ts.Node>,
  ): void => {
    for (const p of obj.properties) {
      if (ts.isSpreadAssignment(p)) {
        const spreadObj = resolveStaticObjectLiteral(p.expression, seen);
        if (!spreadObj || seen.has(spreadObj)) {
          ok = false;
        } else {
          seen.add(spreadObj);
          applyObj(spreadObj, seen);
          seen.delete(spreadObj);
        }
        continue;
      }
      if (ts.isShorthandPropertyAssignment(p)) {
        if (p.name.text === propName) ok = false;
        continue;
      }
      if (ts.isPropertyAssignment(p)) {
        if (ts.isComputedPropertyName(p.name)) {
          ok = false;
          continue;
        }
        const key =
          ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)
            ? p.name.text
            : undefined;
        if (key === propName) {
          ok =
            ts.isArrayLiteralExpression(p.initializer) &&
            p.initializer.elements.some(
              (el) => ts.isStringLiteral(el) && el.text === timerApi,
            );
        }
        continue;
      }
      // Getters / methods / unknown property kinds cannot be statically trusted.
      ok = false;
    }
  };
  applyObj(rootObj, new Set<ts.Node>([rootObj]));
  return ok;
}

/** Returns `"enable"` / `"disable"` if `call` toggles fake `timerApi` timers. */
function fakeTimerToggle(
  call: ts.CallExpression,
  timerApi: ScheduleTimerApi = "setTimeout",
): "enable" | "disable" | undefined {
  const expr = call.expression;
  if (!ts.isPropertyAccessExpression(expr)) return undefined;
  const method = expr.name.text;
  // `mock.timers.enable(...)` / `t.mock.timers.enable(...)` / `*.timers.reset()`
  if (
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "timers"
  ) {
    if (method === "enable") {
      return fakesSetTimeoutOption(call.arguments[0], "apis", timerApi)
        ? "enable"
        : undefined;
    }
    if (method === "reset") return "disable";
  }
  // `vi.useFakeTimers(...)` / `jest.useFakeTimers(...)` / `sinon.useFakeTimers(...)`
  if (
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "vi" ||
      expr.expression.text === "jest" ||
      expr.expression.text === "sinon")
  ) {
    if (method === "useFakeTimers") {
      return fakesSetTimeoutOption(call.arguments[0], "toFake", timerApi)
        ? "enable"
        : undefined;
    }
    if (method === "useRealTimers") return "disable";
  }
  return undefined;
}

/** True if `n` introduces conditional or optional control flow that may not execute. */
function isConditionalNode(n: ts.Node): boolean {
  return (
    ts.isIfStatement(n) ||
    ts.isConditionalExpression(n) ||
    ts.isSwitchStatement(n) ||
    ts.isForStatement(n) ||
    ts.isForInStatement(n) ||
    ts.isForOfStatement(n) ||
    ts.isWhileStatement(n) ||
    ts.isDoStatement(n) ||
    ts.isCatchClause(n) ||
    (ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
  );
}

/**
 * Scans a single statement for fake-timer toggles, following same-file helper
 * calls (e.g., `installClock()` / `resetClock()`). Only unconditional paths
 * can enable fake timers; any reset/useRealTimers (even inside a conditional
 * branch) conservatively disables them.
 */
function statementFakeTimerState(
  stmt: ts.Statement,
  cur: boolean,
  timerApi: ScheduleTimerApi = "setTimeout",
  seenFns = new Set<ts.Node>(),
): boolean {
  let active = cur;
  const walkNode = (n: ts.Node, conditional: boolean): void => {
    if (isFunctionLike(n)) {
      // Allow `beforeEach(() => { ... })` / `beforeAll(() => { ... })` at describe scope.
      if (
        !conditional &&
        n.parent &&
        ts.isCallExpression(n.parent) &&
        ts.isIdentifier(n.parent.expression) &&
        (n.parent.expression.text === "beforeEach" ||
          n.parent.expression.text === "beforeAll") &&
        n.parent.arguments[0] === n
      ) {
        ts.forEachChild(n, (child) => walkNode(child, false));
      }
      return;
    }
    if (ts.isCallExpression(n)) {
      const toggle = fakeTimerToggle(n, timerApi);
      if (toggle === "enable" && !conditional) active = true;
      else if (toggle === "disable") active = false;
      else if (ts.isIdentifier(n.expression)) {
        const helper = resolveFunction(n.expression);
        if (helper?.body && !seenFns.has(helper.body)) {
          const isAsync = !!helper.modifiers?.some(
            (m) => m.kind === ts.SyntaxKind.AsyncKeyword,
          );
          const awaited = !!(n.parent && ts.isAwaitExpression(n.parent));
          const helperCond = conditional || (isAsync && !awaited);
          seenFns.add(helper.body);
          if (ts.isBlock(helper.body)) {
            for (const s of helper.body.statements) {
              walkNode(s, helperCond);
            }
          } else {
            walkNode(helper.body, helperCond);
          }
          seenFns.delete(helper.body);
        }
      }
    }
    const nextCond = conditional || isConditionalNode(n);
    ts.forEachChild(n, (child) => walkNode(child, nextCond));
  };
  walkNode(stmt, false);
  return active;
}

/** True when `node` executes under unconditionally active fake `timerApi` timers in its enclosing scopes. */
function hasFakeSetTimeoutActive(
  node: ts.Node,
  initialActive = false,
  stopAt?: ts.Node,
  timerApi: ScheduleTimerApi = "setTimeout",
): boolean {
  // Collect enclosing statement lists from outermost to innermost, pairing each
  // with the direct child statement containing `node`.
  const layers: Array<{
    statements: readonly ts.Statement[];
    targetStmt: ts.Statement;
  }> = [];
  let child: ts.Node = node;
  let parent: ts.Node | undefined = node.parent;
  while (parent) {
    if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
      const stmt = parent.statements.find(
        (s) => s === child || (s.pos <= child.pos && child.end <= s.end),
      );
      if (stmt)
        layers.push({ statements: parent.statements, targetStmt: stmt });
    }
    if (parent === stopAt) break;
    child = parent;
    parent = parent.parent;
  }
  layers.reverse();

  let active = initialActive;
  for (const { statements, targetStmt } of layers) {
    for (const stmt of statements) {
      if (stmt === targetStmt) break;
      active = statementFakeTimerState(stmt, active, timerApi);
    }
  }
  return active;
}

/** Follows simple `const b = a` alias chains to the root binding that originally captured the timer. */
function rootCapturedBinding(binding: ts.Node): ts.Node {
  let cur = binding;
  const seen = new Set<ts.Node>([cur]);
  while (
    cur.parent &&
    ts.isVariableDeclaration(cur.parent) &&
    cur.parent.initializer &&
    ts.isIdentifier(cur.parent.initializer)
  ) {
    const next = resolveBinding(cur.parent.initializer);
    if (!next || seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  return cur;
}

const isVariableOrBindingDecl = (node: ts.Node): boolean =>
  !!node.parent &&
  (ts.isVariableDeclaration(node.parent) || ts.isBindingElement(node.parent));

/**
 * True when `expr` evaluates to a `setTimeout` that is currently patched by
 * active fake timers at `siteNode` (not a reference captured before fake timers
 * were enabled or a hoisted `node:timers` ESM import).
 */
function isMockedTimerExpr(expr: ts.Expression, siteNode: ts.Node): boolean {
  if (!hasFakeSetTimeoutActive(siteNode)) return false;
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e)) {
    const binding = resolveBinding(e);
    if (!binding) return true;
    const root = rootCapturedBinding(binding);
    if (isVariableOrBindingDecl(root)) {
      return hasFakeSetTimeoutActive(root);
    }
    return false;
  }
  if (
    (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) &&
    ts.isIdentifier(e.expression)
  ) {
    const receiverBinding = resolveBinding(e.expression);
    if (!receiverBinding && GLOBAL_RECEIVERS.has(e.expression.text))
      return true;
    if (receiverBinding) {
      const root = rootCapturedBinding(receiverBinding);
      if (isVariableOrBindingDecl(root)) {
        return hasFakeSetTimeoutActive(root);
      }
    }
  }
  return false;
}
function isMockedTimerCall(
  call: ts.CallExpression,
  body: ts.Node,
  entryClockActive: boolean,
  timerApi: ScheduleTimerApi = "setTimeout",
): boolean {
  const clockActive = hasFakeSetTimeoutActive(
    call,
    entryClockActive,
    body,
    timerApi,
  );
  if (!clockActive) return false;

  const expr = call.expression;
  if (ts.isIdentifier(expr)) {
    const binding = resolveBinding(expr);
    // Unshadowed global `setTimeout` / `setInterval` is looked up dynamically at call time.
    if (!binding) return true;
    const root = rootCapturedBinding(binding);
    // A local variable/destructured alias is only mocked if its original capture happened under active fake timers.
    if (isVariableOrBindingDecl(root)) {
      return hasFakeSetTimeoutActive(root, false, undefined, timerApi);
    }
    return false;
  }
  if (
    (ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)) &&
    ts.isIdentifier(expr.expression)
  ) {
    const receiverBinding = resolveBinding(expr.expression);
    if (!receiverBinding && GLOBAL_RECEIVERS.has(expr.expression.text))
      return true;
    if (receiverBinding) {
      const root = rootCapturedBinding(receiverBinding);
      if (isVariableOrBindingDecl(root)) {
        return hasFakeSetTimeoutActive(root, false, undefined, timerApi);
      }
    }
  }
  return false;
}

/** Resolves a function-like node from an expression (inline or same-file identifier binding). */
function resolveFunction(
  arg: ts.Expression | undefined,
):
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.FunctionDeclaration
  | undefined {
  if (!arg) return undefined;
  const e = unwrapExpr(arg);
  if (isFunctionLike(e)) return e;
  if (ts.isIdentifier(e)) {
    const binding = resolveBinding(e);
    const parent = binding?.parent;
    if (parent && ts.isFunctionDeclaration(parent)) return parent;
    if (parent && ts.isVariableDeclaration(parent) && parent.initializer) {
      const init = unwrapExpr(parent.initializer);
      if (isFunctionLike(init)) return init;
    }
  }
  return undefined;
}

/** True if `expr` references any binding in `targets`. */
function referencesAnyBinding(expr: ts.Node, targets: Set<ts.Node>): boolean {
  let hit = false;
  visit(expr, (n) => {
    if (hit) return false;
    if (ts.isIdentifier(n)) {
      const b = resolveBinding(n);
      if (b && targets.has(b)) {
        hit = true;
        return false;
      }
    }
    return undefined;
  });
  return hit;
}

/** True when a `new Promise(exec)` uses `setTimeout` or `setInterval` without a real signal cancel or active fake clock. */
function isBareTimeoutPromise(
  node: ts.NewExpression,
  bindings: TimerBindings,
): boolean {
  const exec = resolveFunction(node.arguments?.[0]);
  if (!exec?.body) return false;
  const initialSettle = new Set<ts.Node>();
  for (const p of exec.parameters) {
    if (ts.isIdentifier(p.name)) initialSettle.add(p.name);
  }
  const entryTimeoutClock = hasFakeSetTimeoutActive(
    node,
    false,
    undefined,
    "setTimeout",
  );
  const entryIntervalClock = hasFakeSetTimeoutActive(
    node,
    false,
    undefined,
    "setInterval",
  );
  const queue: Array<{
    body: ts.Node;
    settle: Set<ts.Node>;
    timeoutClock: boolean;
    intervalClock: boolean;
  }> = [
    {
      body: exec.body,
      settle: initialSettle,
      timeoutClock: entryTimeoutClock,
      intervalClock: entryIntervalClock,
    },
  ];
  const seen = new Map<ts.Node, Set<string>>();
  const markSeen = (b: ts.Node, tc: boolean, ic: boolean): boolean => {
    const key = `${tc ? 1 : 0}${ic ? 1 : 0}`;
    let set = seen.get(b);
    if (!set) {
      set = new Set();
      seen.set(b, set);
    }
    if (set.has(key)) return false;
    set.add(key);
    return true;
  };
  markSeen(exec.body, entryTimeoutClock, entryIntervalClock);
  let bad = false;
  while (queue.length > 0 && !bad) {
    const { body, settle, timeoutClock, intervalClock } = queue.shift() as {
      body: ts.Node;
      settle: Set<ts.Node>;
      timeoutClock: boolean;
      intervalClock: boolean;
    };
    visit(body, (n) => {
      if (bad) return false;
      if (ts.isCallExpression(n)) {
        const timerApi: ScheduleTimerApi | undefined = isTimerCallee(
          n.expression,
          "setTimeout",
          bindings,
        )
          ? "setTimeout"
          : isTimerCallee(n.expression, "setInterval", bindings)
            ? "setInterval"
            : undefined;
        if (timerApi) {
          const clock =
            timerApi === "setTimeout" ? timeoutClock : intervalClock;
          if (isMockedTimerCall(n, body, clock, timerApi)) return undefined;
          const timerBinding = timerAssignedBinding(n);
          if (
            !timerBinding ||
            !hasIndependentClear(body, n, timerBinding, bindings)
          ) {
            bad = true;
            return false;
          }
        } else if (
          ts.isIdentifier(n.expression) &&
          !isTimerCallee(n.expression, "clearTimeout", bindings) &&
          !isTimerCallee(n.expression, "clearInterval", bindings)
        ) {
          const target = resolveFunction(n.expression);
          if (target?.body) {
            const nextTc = hasFakeSetTimeoutActive(
              n,
              timeoutClock,
              body,
              "setTimeout",
            );
            const nextIc = hasFakeSetTimeoutActive(
              n,
              intervalClock,
              body,
              "setInterval",
            );
            // Only follow helpers that receive a settle callback (resolve/reject).
            const nextSettle = new Set<ts.Node>();
            for (let i = 0; i < n.arguments.length; i++) {
              if (referencesAnyBinding(n.arguments[i], settle)) {
                const param = target.parameters[i];
                if (param && ts.isIdentifier(param.name))
                  nextSettle.add(param.name);
              }
            }
            if (nextSettle.size > 0 && markSeen(target.body, nextTc, nextIc)) {
              queue.push({
                body: target.body,
                settle: nextSettle,
                timeoutClock: nextTc,
                intervalClock: nextIc,
              });
            }
          }
        }
      }
      return undefined;
    });
  }
  return bad;
}

/** True if `expr` refers to the built-in `Promise` constructor (`Promise` or `globalThis.Promise`). */
function isPromiseCtor(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e)) return e.text === "Promise" && !resolveBinding(e);
  if (
    (ts.isPropertyAccessExpression(e) && e.name.text === "Promise") ||
    (ts.isElementAccessExpression(e) &&
      ts.isStringLiteral(e.argumentExpression) &&
      e.argumentExpression.text === "Promise")
  ) {
    return (
      ts.isIdentifier(e.expression) &&
      GLOBAL_RECEIVERS.has(e.expression.text) &&
      !resolveBinding(e.expression)
    );
  }
  return false;
}

/** True if `call` invokes `Promise.withResolvers()` (including `globalThis.Promise.withResolvers` or `.call`/`.apply`). */
function isPromiseWithResolversCall(call: ts.CallExpression): boolean {
  const e = unwrapExpr(call.expression);
  const isWithResolversProp = (node: ts.Expression): boolean => {
    const u = unwrapExpr(node);
    if (
      (ts.isPropertyAccessExpression(u) && u.name.text === "withResolvers") ||
      (ts.isElementAccessExpression(u) &&
        ts.isStringLiteral(u.argumentExpression) &&
        u.argumentExpression.text === "withResolvers")
    ) {
      return isPromiseCtor(u.expression);
    }
    return false;
  };
  if (isWithResolversProp(e)) return true;
  if (
    ts.isPropertyAccessExpression(e) &&
    (e.name.text === "call" || e.name.text === "apply")
  ) {
    return isWithResolversProp(e.expression);
  }
  return false;
}

/** True if `node` accesses `.resolve` or `.reject` on a binding in `deferred`. */
function isDeferredSettleAccess(
  node: ts.Node,
  deferred: Set<ts.Node>,
): boolean {
  if (deferred.size === 0) return false;
  if (
    ts.isPropertyAccessExpression(node) &&
    (node.name.text === "resolve" || node.name.text === "reject") &&
    ts.isIdentifier(node.expression)
  ) {
    const b = resolveBinding(node.expression);
    return !!(b && deferred.has(b));
  }
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteral(node.argumentExpression) &&
    (node.argumentExpression.text === "resolve" ||
      node.argumentExpression.text === "reject") &&
    ts.isIdentifier(node.expression)
  ) {
    const b = resolveBinding(node.expression);
    return !!(b && deferred.has(b));
  }
  return false;
}

/** True if `expr` (or a same-file function/const it references) references a settle binding or `.resolve`/`.reject` on a deferred binding. */
function referencesSettleOrDeferred(
  expr: ts.Node,
  settle: Set<ts.Node>,
  deferred: Set<ts.Node>,
  seenBindings = new Set<ts.Node>(),
): boolean {
  let hit = false;
  visit(expr, (n) => {
    if (hit) return false;
    if (isDeferredSettleAccess(n, deferred)) {
      hit = true;
      return false;
    }
    if (ts.isIdentifier(n)) {
      const b = resolveBinding(n);
      if (b && settle.has(b)) {
        hit = true;
        return false;
      }
      if (b && deferred.has(b)) {
        const p = n.parent;
        const isPromiseOnlyProp =
          p &&
          ((ts.isPropertyAccessExpression(p) &&
            p.expression === n &&
            p.name.text === "promise") ||
            (ts.isElementAccessExpression(p) &&
              p.expression === n &&
              ts.isStringLiteral(p.argumentExpression) &&
              p.argumentExpression.text === "promise"));
        if (!isPromiseOnlyProp) {
          hit = true;
          return false;
        }
      }
      if (b && !seenBindings.has(b) && b.parent) {
        const p = n.parent;
        const isPropName =
          p &&
          ((ts.isPropertyAccessExpression(p) && p.name === n) ||
            (ts.isPropertyAssignment(p) && p.name === n));
        if (!isPropName) {
          let target: ts.Node | undefined;
          if (ts.isFunctionDeclaration(b.parent) && b.parent.body) {
            target = b.parent.body;
          } else if (
            ts.isVariableDeclaration(b.parent) &&
            b.parent.initializer
          ) {
            target = b.parent.initializer;
          }
          if (target) {
            seenBindings.add(b);
            if (
              referencesSettleOrDeferred(target, settle, deferred, seenBindings)
            ) {
              hit = true;
              return false;
            }
          }
        }
      }
    }
    return undefined;
  });
  return hit;
}

/** Collects `const r = d.resolve` / `const { resolve } = d` / `const d2 = d` / `const r2 = resolve` aliases inside `body`. */
function collectDeferredAliases(
  body: ts.Node,
  settle: Set<ts.Node>,
  deferred: Set<ts.Node>,
): Set<ts.Node> {
  const aliasDecls = new Set<ts.Node>();
  if (deferred.size === 0 && settle.size === 0) return aliasDecls;
  let changed = true;
  while (changed) {
    changed = false;
    visit(body, (n) => {
      if (!ts.isVariableDeclaration(n) || !n.initializer) return undefined;
      const init = unwrapExpr(n.initializer);
      const isSettleBindCall =
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === "bind" &&
        (isDeferredSettleAccess(
          unwrapExpr(init.expression.expression),
          deferred,
        ) ||
          (ts.isIdentifier(unwrapExpr(init.expression.expression)) &&
            settle.has(
              resolveBinding(
                unwrapExpr(init.expression.expression) as ts.Identifier,
              ) as ts.Node,
            )));
      if (
        (isDeferredSettleAccess(init, deferred) || isSettleBindCall) &&
        ts.isIdentifier(n.name)
      ) {
        if (!settle.has(n.name)) {
          settle.add(n.name);
          aliasDecls.add(n);
          changed = true;
        }
      } else if (ts.isIdentifier(init)) {
        const b = resolveBinding(init);
        if (b && settle.has(b) && ts.isIdentifier(n.name)) {
          if (!settle.has(n.name)) {
            settle.add(n.name);
            aliasDecls.add(n);
            changed = true;
          }
        } else if (b && deferred.has(b)) {
          if (ts.isIdentifier(n.name) && !deferred.has(n.name)) {
            deferred.add(n.name);
            aliasDecls.add(n);
            changed = true;
          } else if (ts.isObjectBindingPattern(n.name)) {
            for (const el of n.name.elements) {
              if (!ts.isIdentifier(el.name)) continue;
              const prop = el.propertyName
                ? ts.isIdentifier(el.propertyName) ||
                  ts.isStringLiteral(el.propertyName)
                  ? el.propertyName.text
                  : undefined
                : el.name.text;
              if (
                (prop === "resolve" || prop === "reject") &&
                !settle.has(el.name)
              ) {
                settle.add(el.name);
                aliasDecls.add(n);
                changed = true;
              }
            }
          }
        }
      }
      return undefined;
    });
  }
  return aliasDecls;
}

/** True if `node` (or property `propKey` of container `node`) is used in a position that can invoke or register it as a callback. */
function isInvocableUse(
  node: ts.Node,
  scope: ts.Node,
  timerCall: ts.CallExpression,
  seen = new Set<string>(),
  propKey?: string,
  awaitCutoff?: number,
): boolean {
  let cur = node;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isTypeAssertionExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (!p) return false;
  if (ts.isCallExpression(p)) {
    if (p.expression === cur) return propKey === undefined;
    if (p.arguments.includes(cur as ts.Expression)) return !isReadOnlyCall(p);
    return false;
  }
  if (
    propKey === undefined &&
    ts.isPropertyAccessExpression(p) &&
    p.expression === cur &&
    (p.name.text === "call" || p.name.text === "apply") &&
    p.parent &&
    ts.isCallExpression(p.parent) &&
    p.parent.expression === p
  ) {
    return true;
  }
  if (propKey !== undefined) {
    if (ts.isPropertyAccessExpression(p) && p.expression === cur) {
      if (p.name.text !== propKey) return false;
      return isInvocableUse(p, scope, timerCall, seen, undefined, awaitCutoff);
    }
    if (ts.isElementAccessExpression(p) && p.expression === cur) {
      const arg = unwrapExpr(p.argumentExpression);
      if (
        (ts.isStringLiteral(arg) || ts.isNumericLiteral(arg)) &&
        arg.text !== propKey
      ) {
        return false;
      }
      return isInvocableUse(p, scope, timerCall, seen, undefined, awaitCutoff);
    }
  }
  if (
    ts.isBinaryExpression(p) &&
    p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    p.right === cur
  ) {
    return true;
  }
  if (ts.isReturnStatement(p)) return true;
  if (ts.isShorthandPropertyAssignment(p) && p.parent) {
    return isInvocableUse(
      p.parent,
      scope,
      timerCall,
      seen,
      propKey === undefined ? p.name.text : undefined,
      awaitCutoff,
    );
  }
  if (ts.isPropertyAssignment(p) && p.initializer === cur && p.parent) {
    const key =
      propKey === undefined &&
      (ts.isIdentifier(p.name) ||
        ts.isStringLiteral(p.name) ||
        ts.isNumericLiteral(p.name))
        ? p.name.text
        : undefined;
    return isInvocableUse(p.parent, scope, timerCall, seen, key, awaitCutoff);
  }
  if (ts.isSpreadAssignment(p) && p.parent) {
    return isInvocableUse(
      p.parent,
      scope,
      timerCall,
      seen,
      propKey,
      awaitCutoff,
    );
  }
  if (ts.isArrayLiteralExpression(p)) {
    const idx = p.elements.indexOf(cur as ts.Expression);
    const key = propKey === undefined && idx >= 0 ? String(idx) : undefined;
    return isInvocableUse(p, scope, timerCall, seen, key, awaitCutoff);
  }
  if (ts.isSpreadElement(p) && p.parent) {
    return isInvocableUse(
      p.parent,
      scope,
      timerCall,
      seen,
      undefined,
      awaitCutoff,
    );
  }
  if (ts.isVariableDeclaration(p) && p.initializer === cur) {
    const checkBindingRefs = (
      binding: ts.Identifier,
      nextKey: string | undefined,
    ): boolean => {
      const visitKey = `${binding.pos}:${nextKey ?? "*"}`;
      if (seen.has(visitKey)) return false;
      seen.add(visitKey);
      let invoked = false;
      visit(scope, (ref) => {
        if (invoked || ref === timerCall) return false;
        if (awaitCutoff !== undefined && ref.getStart() >= awaitCutoff)
          return false;
        if (
          ts.isIdentifier(ref) &&
          ref !== binding &&
          resolveBinding(ref) === binding &&
          isInvocableUse(ref, scope, timerCall, seen, nextKey, awaitCutoff)
        ) {
          invoked = true;
          return false;
        }
        return undefined;
      });
      return invoked;
    };
    if (ts.isIdentifier(p.name)) return checkBindingRefs(p.name, propKey);
    if (ts.isObjectBindingPattern(p.name) && propKey !== undefined) {
      for (const el of p.name.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const key = el.propertyName
          ? ts.isIdentifier(el.propertyName) ||
            ts.isStringLiteral(el.propertyName)
            ? el.propertyName.text
            : undefined
          : el.name.text;
        if (key === propKey && checkBindingRefs(el.name, undefined)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Resolves the elements of an inline array literal or a local array variable populated via `.push`/`.unshift`/index assignment before `beforePos`. */
function resolveArrayElementsBefore(
  expr: ts.Expression,
  beforePos: number,
  scope: ts.Node,
  seen = new Set<ts.Node>(),
): ts.Expression[] | undefined {
  const expand = (
    list: readonly ts.Expression[],
  ): ts.Expression[] | undefined => {
    const out: ts.Expression[] = [];
    for (const el of list) {
      if (ts.isSpreadElement(el)) {
        const inner = resolveArrayElementsBefore(
          el.expression,
          beforePos,
          scope,
          seen,
        );
        if (!inner) return undefined;
        out.push(...inner);
      } else {
        out.push(el);
      }
    }
    return out;
  };
  const e = unwrapExpr(expr);
  if (ts.isArrayLiteralExpression(e)) return expand(e.elements);
  if (ts.isIdentifier(e)) {
    const binding = resolveBinding(e);
    if (
      !binding ||
      seen.has(binding) ||
      !binding.parent ||
      !ts.isVariableDeclaration(binding.parent) ||
      !binding.parent.initializer
    ) {
      return undefined;
    }
    seen.add(binding);
    const base = resolveArrayElementsBefore(
      binding.parent.initializer,
      beforePos,
      scope,
      seen,
    );
    if (!base) return undefined;
    const isInsideConditional = (node: ts.Node): boolean => {
      let cur: ts.Node | undefined = node.parent;
      while (cur && cur !== scope) {
        if (isConditionalNode(cur)) return true;
        cur = cur.parent;
      }
      return false;
    };
    const out = [...base];
    let unknownMutation = false;
    visit(scope, (n) => {
      if (unknownMutation) return false;
      if (n !== scope && isFunctionLike(n)) return false;
      if (n.getStart() >= beforePos) return false;
      if (
        ts.isIdentifier(n) &&
        n !== binding &&
        resolveBinding(n) === binding
      ) {
        const p = n.parent;
        if (!p) return undefined;
        if (
          ts.isPropertyAccessExpression(p) &&
          p.expression === n &&
          p.parent &&
          ts.isCallExpression(p.parent) &&
          p.parent.expression === p
        ) {
          const method = p.name.text;
          if (method === "push" || method === "unshift") {
            if (isInsideConditional(p.parent)) return undefined;
            const added = expand(p.parent.arguments);
            if (!added) {
              unknownMutation = true;
              return false;
            }
            if (method === "unshift") out.unshift(...added);
            else out.push(...added);
            return undefined;
          }
          if (PURE_READ_METHODS.has(method)) return undefined;
          unknownMutation = true;
          return false;
        }
        if (
          ts.isElementAccessExpression(p) &&
          p.expression === n &&
          p.parent &&
          ts.isBinaryExpression(p.parent) &&
          p.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          p.parent.left === p
        ) {
          if (isInsideConditional(p.parent)) return undefined;
          const idxExpr = unwrapExpr(p.argumentExpression);
          if (ts.isNumericLiteral(idxExpr)) {
            const idx = Number(idxExpr.text);
            if (Number.isInteger(idx) && idx >= 0 && idx <= out.length) {
              out[idx] = p.parent.right;
              return undefined;
            }
          }
          out.push(p.parent.right);
          return undefined;
        }
        if (
          ts.isCallExpression(p) &&
          p.arguments.includes(n) &&
          isReadOnlyCall(p)
        ) {
          return undefined;
        }
        if (
          ts.isBinaryExpression(p) &&
          p.left === n &&
          p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
          unknownMutation = true;
          return false;
        }
        if (
          ts.isPropertyAccessExpression(p) &&
          p.expression === n &&
          p.name.text === "length"
        ) {
          return undefined;
        }
        if (ts.isCallExpression(p) && p.arguments.includes(n)) {
          unknownMutation = true;
          return false;
        }
      }
      return undefined;
    });
    return unknownMutation ? undefined : out;
  }
  return undefined;
}

/** Unwraps `expect(inner).resolves.<matcher>(...)` / `expect(inner).rejects.<matcher>(...)` to `inner`. */
function unwrapExpectPromise(expr: ts.Expression): ts.Expression {
  const u = unwrapExpr(expr);
  if (!ts.isCallExpression(u)) return u;
  let cur: ts.Expression = u.expression;
  let sawResolvesOrRejects = false;
  while (ts.isPropertyAccessExpression(cur)) {
    if (cur.name.text === "resolves" || cur.name.text === "rejects") {
      sawResolvesOrRejects = true;
    }
    cur = unwrapExpr(cur.expression);
  }
  if (
    sawResolvesOrRejects &&
    ts.isCallExpression(cur) &&
    ((ts.isIdentifier(cur.expression) && cur.expression.text === "expect") ||
      (ts.isPropertyAccessExpression(cur.expression) &&
        ts.isIdentifier(cur.expression.expression) &&
        cur.expression.expression.text === "expect")) &&
    cur.arguments[0]
  ) {
    return unwrapExpr(cur.arguments[0]);
  }
  return u;
}

/**
 * True if `expr` is a statically non-settling (or, when `ignoreReject` is true for `Promise.any`,
 * non-fulfilling) promise before `atPos` in `scope`: e.g. `new Promise(() => {})`,
 * `Promise.reject(...)`, or a `Promise.withResolvers()` whose resolver is not invoked before `atPos`.
 */
function isNeverFulfillingExpr(
  expr: ts.Expression,
  ignoreReject: boolean,
  atPos: number,
  scope: ts.Node,
  seen = new Set<ts.Node>(),
): boolean {
  const u = unwrapExpr(expr);
  if (
    ignoreReject &&
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    u.expression.name.text === "reject" &&
    isPromiseCtor(u.expression.expression)
  ) {
    return true;
  }
  if (ts.isNewExpression(u) && isPromiseCtor(u.expression)) {
    const exec = resolveFunction(u.arguments?.[0]);
    if (exec?.body) {
      let throwsInExec = false;
      if (!ignoreReject) {
        visit(exec.body, (n) => {
          if (throwsInExec) return false;
          if (n !== exec.body && isFunctionLike(n)) return false;
          if (ts.isThrowStatement(n)) {
            throwsInExec = true;
            return false;
          }
          return undefined;
        });
      }
      if (!throwsInExec) {
        const checkedParams = ignoreReject
          ? exec.parameters.slice(0, 1)
          : exec.parameters.slice(0, 2);
        const paramBindings = new Set<ts.Node>();
        for (const param of checkedParams) {
          if (ts.isIdentifier(param.name)) paramBindings.add(param.name);
        }
        if (
          paramBindings.size === 0 ||
          !referencesAnyBinding(exec.body, paramBindings)
        ) {
          return true;
        }
      }
    }
  }
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression)) {
    const method = u.expression.name.text;
    if (method === "then" || method === "catch" || method === "finally") {
      return isNeverFulfillingExpr(
        u.expression.expression,
        false,
        atPos,
        scope,
        seen,
      );
    }
  }
  if (ts.isIdentifier(u)) {
    const b = resolveBinding(u);
    if (b && !seen.has(b) && b.parent) {
      if (ts.isVariableDeclaration(b.parent) && b.parent.initializer) {
        seen.add(b);
        return isNeverFulfillingExpr(
          b.parent.initializer,
          ignoreReject,
          atPos,
          scope,
          seen,
        );
      }
      if (
        ts.isBindingElement(b.parent) &&
        b.parent.parent &&
        ts.isObjectBindingPattern(b.parent.parent) &&
        b.parent.parent.parent &&
        ts.isVariableDeclaration(b.parent.parent.parent) &&
        b.parent.parent.parent.initializer &&
        ts.isCallExpression(unwrapExpr(b.parent.parent.parent.initializer)) &&
        isPromiseWithResolversCall(
          unwrapExpr(b.parent.parent.parent.initializer) as ts.CallExpression,
        )
      ) {
        const otherSettle = new Set<ts.Node>();
        for (const el of b.parent.parent.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const prop = el.propertyName
            ? ts.isIdentifier(el.propertyName) ||
              ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : undefined
            : el.name.text;
          if (
            ignoreReject
              ? prop === "resolve"
              : prop === "resolve" || prop === "reject"
          ) {
            otherSettle.add(el.name);
          }
        }
        if (otherSettle.size === 0) return true;
        const decl = b.parent.parent.parent;
        const init = decl.initializer;
        const skip = new Set<ts.Node>([decl]);
        if (
          init &&
          !hasNonTimerSettle(
            scope,
            unwrapExpr(init) as ts.CallExpression,
            skip,
            otherSettle,
            new Set(),
            atPos,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Finds the end position of the earliest `await` of this deferred's promise directly in `scope`. */
function firstPromiseAwaitEnd(
  scope: ts.Node,
  promiseBindings: Set<ts.Node>,
  deferred: Set<ts.Node>,
): number | undefined {
  const promises = new Set<ts.Node>(promiseBindings);
  const isDeferredPromiseAccess = (node: ts.Node): boolean => {
    const u = ts.isExpression(node) ? unwrapExpr(node) : node;
    return (
      ((ts.isPropertyAccessExpression(u) && u.name.text === "promise") ||
        (ts.isElementAccessExpression(u) &&
          ts.isStringLiteral(u.argumentExpression) &&
          u.argumentExpression.text === "promise")) &&
      ts.isIdentifier(u.expression) &&
      deferred.has(resolveBinding(u.expression) as ts.Node)
    );
  };
  const awaitsPromiseDirectly = (
    expr: ts.Expression,
    atPos: number,
  ): boolean => {
    const u = unwrapExpectPromise(expr);
    if (isDeferredPromiseAccess(u)) return true;
    if (ts.isIdentifier(u)) {
      const b = resolveBinding(u);
      return !!(b && promises.has(b));
    }
    if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression)) {
      const method = u.expression.name.text;
      if (method === "then" || method === "catch" || method === "finally") {
        return awaitsPromiseDirectly(u.expression.expression, atPos);
      }
      if (
        method === "resolve" &&
        isPromiseCtor(u.expression.expression) &&
        u.arguments[0]
      ) {
        return awaitsPromiseDirectly(u.arguments[0], atPos);
      }
      if (
        (method === "all" || method === "allSettled") &&
        isPromiseCtor(u.expression.expression) &&
        u.arguments[0]
      ) {
        const elems = resolveArrayElementsBefore(u.arguments[0], atPos, scope);
        if (elems) {
          return elems.some((el) => awaitsPromiseDirectly(el, atPos));
        }
      }
      if (
        (method === "race" || method === "any") &&
        isPromiseCtor(u.expression.expression) &&
        u.arguments[0]
      ) {
        const elems = resolveArrayElementsBefore(u.arguments[0], atPos, scope);
        const contenders = elems?.filter(
          (el) => !isNeverFulfillingExpr(el, method === "any", atPos, scope),
        );
        if (contenders && contenders.length > 0) {
          return contenders.every((el) => awaitsPromiseDirectly(el, atPos));
        }
      }
    }
    return false;
  };

  visit(scope, (n) => {
    if (n !== scope && isFunctionLike(n)) return false;
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer &&
      ts.isIdentifier(n.name) &&
      awaitsPromiseDirectly(n.initializer, n.getStart())
    ) {
      promises.add(n.name);
    }
    return undefined;
  });

  let minEnd: number | undefined;
  visit(scope, (n) => {
    if (n !== scope && isFunctionLike(n)) return false;
    if (
      ((ts.isAwaitExpression(n) &&
        awaitsPromiseDirectly(n.expression, n.getStart())) ||
        (ts.isReturnStatement(n) &&
          n.expression &&
          awaitsPromiseDirectly(n.expression, n.getStart()))) &&
      (minEnd === undefined || n.end < minEnd)
    ) {
      minEnd = n.end;
    }
    return undefined;
  });
  return minEnd;
}

/**
 * Finds the earliest start position of a `finally`-block `clearTimeout`/`clearInterval`
 * of `timerBinding` directly in `scope` whose `try` block awaits this deferred's promise
 * (and is not followed by a later direct `await promise` or `return promise`).
 */
function finallyClearCutoff(
  scope: ts.Node,
  timerCall: ts.CallExpression,
  timerBinding: ts.Node,
  bindings: TimerBindings,
  promiseBindings: Set<ts.Node>,
  deferred: Set<ts.Node>,
  awaitCutoff: number | undefined,
): number | undefined {
  const isDeferredRef = (node: ts.Node): boolean => {
    let found = false;
    visit(node, (sub) => {
      if (found) return false;
      if (ts.isIdentifier(sub)) {
        const b = resolveBinding(sub);
        if (b && (promiseBindings.has(b) || deferred.has(b))) {
          found = true;
          return false;
        }
      }
      return undefined;
    });
    return found;
  };
  const tryBlockAwaitsDeferred = (tryBlock: ts.Block): boolean => {
    let hit = false;
    visit(tryBlock, (node) => {
      if (hit) return false;
      if (isFunctionLike(node)) return false;
      if (ts.isAwaitExpression(node)) {
        const u = unwrapExpectPromise(node.expression);
        // Skip multi-branch `Promise.race`/`Promise.any` pending-state checks that include an independent participant.
        if (
          ts.isCallExpression(u) &&
          ts.isPropertyAccessExpression(u.expression) &&
          (u.expression.name.text === "race" ||
            u.expression.name.text === "any") &&
          isPromiseCtor(u.expression.expression) &&
          u.arguments[0]
        ) {
          const isAny = u.expression.name.text === "any";
          const elems = resolveArrayElementsBefore(
            u.arguments[0],
            node.getStart(),
            scope,
          );
          const contenders = elems?.filter(
            (el) => !isNeverFulfillingExpr(el, isAny, node.getStart(), scope),
          );
          if (contenders?.some((el) => !isDeferredRef(el))) {
            return undefined;
          }
        }
        if (isDeferredRef(node.expression)) {
          hit = true;
          return false;
        }
      }
      return undefined;
    });
    return hit;
  };

  let minStart: number | undefined;
  visit(scope, (n) => {
    if (n === timerCall) return false;
    if (n !== scope && isFunctionLike(n)) return false;
    if (
      ts.isCallExpression(n) &&
      (isTimerCallee(n.expression, "clearTimeout", bindings) ||
        isTimerCallee(n.expression, "clearInterval", bindings)) &&
      n.arguments[0] &&
      ts.isIdentifier(n.arguments[0]) &&
      resolveBinding(n.arguments[0]) === timerBinding
    ) {
      let cur: ts.Node | undefined = n.parent;
      while (cur && cur !== scope) {
        if (
          ts.isTryStatement(cur) &&
          cur.finallyBlock &&
          n.pos >= cur.finallyBlock.pos &&
          n.end <= cur.finallyBlock.end
        ) {
          if (
            tryBlockAwaitsDeferred(cur.tryBlock) &&
            (awaitCutoff === undefined || awaitCutoff <= cur.finallyBlock.end)
          ) {
            const cutoff = cur.finallyBlock.getStart();
            if (minStart === undefined || cutoff < minStart) minStart = cutoff;
          }
          break;
        }
        cur = cur.parent;
      }
    }
    return undefined;
  });
  return minStart;
}

/** True if `scope` reaches an invocable `resolve`/`reject` use before `awaitCutoff` from a path outside `timerCall`. */
function hasNonTimerSettle(
  scope: ts.Node,
  timerCall: ts.CallExpression,
  skipNodes: Set<ts.Node>,
  settle: Set<ts.Node>,
  deferred: Set<ts.Node>,
  awaitCutoff?: number,
): boolean {
  const locals = localFunctions(scope);
  const localNodes = new Set<ts.Node>(locals.values());
  const visited = new Set<ts.Node>();
  const queue: ts.Node[] = [scope];
  let hit = false;

  const isPropertyOrDeclName = (id: ts.Identifier): boolean => {
    const p = id.parent;
    if (!p) return false;
    return (
      (ts.isPropertyAccessExpression(p) && p.name === id) ||
      (ts.isPropertyAssignment(p) && p.name === id) ||
      (ts.isVariableDeclaration(p) && p.name === id) ||
      (ts.isFunctionDeclaration(p) && p.name === id)
    );
  };

  while (queue.length > 0 && !hit) {
    const rootNode = queue.shift() as ts.Node;
    const cutoff = rootNode === scope ? awaitCutoff : undefined;
    visit(rootNode, (n) => {
      if (hit || n === timerCall || skipNodes.has(n)) return false;
      if (cutoff !== undefined && n.getStart() >= cutoff) return false;
      if (n !== rootNode && localNodes.has(n)) return false;
      if (
        isDeferredSettleAccess(n, deferred) &&
        isInvocableUse(n, scope, timerCall, new Set(), undefined, cutoff)
      ) {
        hit = true;
        return false;
      }
      if (ts.isIdentifier(n) && !isPropertyOrDeclName(n)) {
        const b = resolveBinding(n);
        if (
          b &&
          settle.has(b) &&
          n !== b &&
          isInvocableUse(n, scope, timerCall, new Set(), undefined, cutoff)
        ) {
          hit = true;
          return false;
        }
        const fn = b ? locals.get(b) : undefined;
        if (
          fn &&
          !visited.has(fn) &&
          isInvocableUse(n, scope, timerCall, new Set(), undefined, cutoff)
        ) {
          visited.add(fn);
          queue.push(fn);
        }
      }
      return undefined;
    });
  }
  return hit;
}

/** True when `Promise.withResolvers()` is settled by `setTimeout` or `setInterval` without a real signal cancel or active fake clock. */
function isBareWithResolversPromise(
  call: ts.CallExpression,
  bindings: TimerBindings,
): boolean {
  const initialSettle = new Set<ts.Node>();
  const initialDeferred = new Set<ts.Node>();
  const initialPromises = new Set<ts.Node>();
  const skipNodes = new Set<ts.Node>([call]);

  let cur: ts.Node = call;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isTypeAssertionExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (p && ts.isVariableDeclaration(p) && p.initializer === cur) {
    skipNodes.add(p);
    if (ts.isIdentifier(p.name)) {
      initialDeferred.add(p.name);
    } else if (ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const prop = el.propertyName
          ? ts.isIdentifier(el.propertyName) ||
            ts.isStringLiteral(el.propertyName)
            ? el.propertyName.text
            : undefined
          : el.name.text;
        if (prop === "resolve" || prop === "reject") initialSettle.add(el.name);
        else if (prop === "promise") initialPromises.add(el.name);
      }
    }
  } else if (
    p &&
    ts.isBinaryExpression(p) &&
    p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    p.right === cur
  ) {
    skipNodes.add(p);
    if (ts.isIdentifier(p.left)) {
      const b = resolveBinding(p.left);
      if (b) initialDeferred.add(b);
    } else if (ts.isObjectLiteralExpression(p.left)) {
      for (const prop of p.left.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          const b = resolveBinding(prop.name);
          if (
            b &&
            (prop.name.text === "resolve" || prop.name.text === "reject")
          )
            initialSettle.add(b);
          else if (b && prop.name.text === "promise") initialPromises.add(b);
        } else if (
          ts.isPropertyAssignment(prop) &&
          (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
          ts.isIdentifier(prop.initializer)
        ) {
          const b = resolveBinding(prop.initializer);
          if (
            b &&
            (prop.name.text === "resolve" || prop.name.text === "reject")
          )
            initialSettle.add(b);
          else if (b && prop.name.text === "promise") initialPromises.add(b);
        }
      }
    }
  }

  if (initialSettle.size === 0 && initialDeferred.size === 0) return false;

  let scope: ts.Node | undefined = call.parent;
  while (
    scope &&
    !ts.isBlock(scope) &&
    !ts.isCaseClause(scope) &&
    !ts.isDefaultClause(scope) &&
    !ts.isModuleBlock(scope) &&
    !ts.isSourceFile(scope)
  ) {
    scope = scope.parent;
  }
  if (!scope) return false;

  const entryTimeoutClock = hasFakeSetTimeoutActive(
    scope,
    false,
    undefined,
    "setTimeout",
  );
  const entryIntervalClock = hasFakeSetTimeoutActive(
    scope,
    false,
    undefined,
    "setInterval",
  );

  const queue: Array<{
    body: ts.Node;
    settle: Set<ts.Node>;
    deferred: Set<ts.Node>;
    timeoutClock: boolean;
    intervalClock: boolean;
    isRootScope: boolean;
  }> = [
    {
      body: scope,
      settle: initialSettle,
      deferred: initialDeferred,
      timeoutClock: entryTimeoutClock,
      intervalClock: entryIntervalClock,
      isRootScope: true,
    },
  ];
  const seen = new Map<ts.Node, Set<string>>();
  const markSeen = (b: ts.Node, tc: boolean, ic: boolean): boolean => {
    const key = `${tc ? 1 : 0}${ic ? 1 : 0}`;
    let set = seen.get(b);
    if (!set) {
      set = new Set();
      seen.set(b, set);
    }
    if (set.has(key)) return false;
    set.add(key);
    return true;
  };
  markSeen(scope, entryTimeoutClock, entryIntervalClock);

  let bad = false;
  while (queue.length > 0 && !bad) {
    const item = queue.shift() as {
      body: ts.Node;
      settle: Set<ts.Node>;
      deferred: Set<ts.Node>;
      timeoutClock: boolean;
      intervalClock: boolean;
      isRootScope: boolean;
    };
    const { body, settle, deferred, timeoutClock, intervalClock, isRootScope } =
      item;
    const aliasDecls = collectDeferredAliases(body, settle, deferred);
    const localSkips = new Set<ts.Node>([...skipNodes, ...aliasDecls]);
    const awaitCutoff = isRootScope
      ? firstPromiseAwaitEnd(body, initialPromises, deferred)
      : undefined;

    visit(body, (n) => {
      if (bad) return false;
      if (ts.isCallExpression(n)) {
        const timerApi: ScheduleTimerApi | undefined = isTimerCallee(
          n.expression,
          "setTimeout",
          bindings,
        )
          ? "setTimeout"
          : isTimerCallee(n.expression, "setInterval", bindings)
            ? "setInterval"
            : undefined;
        if (timerApi) {
          if (!referencesSettleOrDeferred(n, settle, deferred))
            return undefined;
          const clock =
            timerApi === "setTimeout" ? timeoutClock : intervalClock;
          if (isMockedTimerCall(n, body, clock, timerApi)) return undefined;
          const timerBinding = timerAssignedBinding(n);
          const independentClear =
            !!timerBinding &&
            hasIndependentClear(body, n, timerBinding, bindings);
          const clearCutoff =
            isRootScope && timerBinding
              ? finallyClearCutoff(
                  body,
                  n,
                  timerBinding,
                  bindings,
                  initialPromises,
                  deferred,
                  awaitCutoff,
                )
              : undefined;
          const effectiveCutoff =
            awaitCutoff !== undefined && clearCutoff !== undefined
              ? Math.min(awaitCutoff, clearCutoff)
              : (awaitCutoff ?? clearCutoff);
          const nonTimerSettle =
            !isRootScope ||
            hasNonTimerSettle(
              body,
              n,
              localSkips,
              settle,
              deferred,
              effectiveCutoff,
            );
          if (!independentClear || !nonTimerSettle) {
            bad = true;
            return false;
          }
        } else if (
          ts.isIdentifier(n.expression) &&
          !isTimerCallee(n.expression, "clearTimeout", bindings) &&
          !isTimerCallee(n.expression, "clearInterval", bindings)
        ) {
          const target = resolveFunction(n.expression);
          if (target?.body) {
            const nextTc = hasFakeSetTimeoutActive(
              n,
              timeoutClock,
              body,
              "setTimeout",
            );
            const nextIc = hasFakeSetTimeoutActive(
              n,
              intervalClock,
              body,
              "setInterval",
            );
            const nextSettle = new Set<ts.Node>();
            const nextDeferred = new Set<ts.Node>();
            for (let i = 0; i < n.arguments.length; i++) {
              const arg = unwrapExpr(n.arguments[i]);
              const param = target.parameters[i];
              if (!param || !ts.isIdentifier(param.name)) continue;
              if (
                ts.isIdentifier(arg) &&
                deferred.has(resolveBinding(arg) as ts.Node)
              ) {
                nextDeferred.add(param.name);
              } else if (referencesSettleOrDeferred(arg, settle, deferred)) {
                nextSettle.add(param.name);
              }
            }
            if (
              (nextSettle.size > 0 || nextDeferred.size > 0) &&
              markSeen(target.body, nextTc, nextIc)
            ) {
              queue.push({
                body: target.body,
                settle: nextSettle,
                deferred: nextDeferred,
                timeoutClock: nextTc,
                intervalClock: nextIc,
                isRootScope: false,
              });
            }
          }
        }
      }
      return undefined;
    });
  }
  return bad;
}

const scriptKindFor = (file: string): ts.ScriptKind => {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs"))
    return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
};

/** Masks Python comments (`#...`) and string literals while keeping line breaks intact. */
function maskPython(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = text.slice(i, i + 3) === ch.repeat(3);
      const delim = triple ? ch.repeat(3) : ch;
      out.push(" ".repeat(delim.length));
      i += delim.length;
      while (i < text.length) {
        if (text[i] === "\\" && i + 1 < text.length) {
          out.push(text[i + 1] === "\n" ? " \n" : "  ");
          i += 2;
          continue;
        }
        if (triple ? text.slice(i, i + 3) === delim : text[i] === delim) {
          out.push(" ".repeat(delim.length));
          i += delim.length;
          break;
        }
        out.push(text[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/** Scans Python test files for `time.sleep`, `asyncio.sleep`, `trio.sleep`, `anyio.sleep`, module aliases, or imported `sleep`. */
function scanPython(text: string, file: string): Hit[] {
  const rawLines = text.split("\n");
  const maskedText = maskPython(text);
  const maskedLines = maskedText.split("\n");
  const byLine = new Map<number, Hit>();
  const addLine = (lineNum: number) => {
    if (!byLine.has(lineNum)) {
      byLine.set(lineNum, {
        file,
        line: lineNum,
        why: "python sleep",
        text: (rawLines[lineNum - 1] ?? "").trim(),
      });
    }
  };
  const lineOfOffset = (offset: number) =>
    maskedText.slice(0, offset).split("\n").length;

  const modAliases = new Set(["time", "asyncio", "trio", "anyio"]);
  const sleepAliases = new Set<string>();
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Multi-line or single-line `from (time|asyncio|trio|anyio) import ... sleep ...`
  for (const m of maskedText.matchAll(
    /\bfrom\s+(?:time|asyncio|trio|anyio)\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/g,
  )) {
    const names = m[1] ?? m[2] ?? "";
    if (/\bsleep\b/.test(names)) {
      addLine(lineOfOffset(m.index ?? 0));
      const asMatch = names.match(/\bsleep\s+as\s+([A-Za-z_]\w*)/);
      sleepAliases.add(asMatch?.[1] ?? "sleep");
    }
  }
  // `import time as clock` (single-line or backslash-continued)
  for (const m of maskedText.matchAll(
    /\bimport\s+[^\n]*(?:\\\n[^\n]*)*\b(?:time|asyncio|trio|anyio)\s+as\s+([A-Za-z_]\w*)/g,
  )) {
    if (m[1]) modAliases.add(m[1]);
  }

  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i] ?? "";
    for (const m of line.matchAll(
      /\b(?:time|asyncio|trio|anyio)\s+as\s+([A-Za-z_]\w*)/g,
    )) {
      if (/\bimport\b/.test(line) && m[1]) modAliases.add(m[1]);
    }
    const modAlt = [...modAliases].map(escapeRe).join("|");
    // Track `pause = clock.sleep`
    const assignMatch = line.match(
      new RegExp(`^\\s*([A-Za-z_]\\w*)\\s*=\\s*(?:${modAlt})\\.sleep\\b`),
    );
    if (assignMatch?.[1]) sleepAliases.add(assignMatch[1]);

    const modCallRe = new RegExp(`\\b(?:${modAlt})\\.sleep\\s*\\(`);
    const aliasCallRe =
      sleepAliases.size > 0
        ? new RegExp(
            `(?:^|[^.\\w])(?:${[...sleepAliases].map(escapeRe).join("|")})\\s*\\(`,
          )
        : undefined;
    if (
      modCallRe.test(line) ||
      /\bawait\s+sleep\s*\(/.test(line) ||
      (aliasCallRe ? aliasCallRe.test(line) : false)
    ) {
      addLine(i + 1);
    }
  }
  return [...byLine.entries()].sort(([a], [b]) => a - b).map(([, hit]) => hit);
}

/**
 * Masks shell `#` comments with spaces and quoted string literals with `x`
 * (keeping `\n` so line numbers stay exact and args like `sleep "$s"` stay
 * visible), while preserving executable command substitutions (`$(...)` and
 * `` `...` ``) inside double quotes.
 */
const SHELL_INTERPRETERS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);

/** Replaces quoted spans containing whitespace/metachars with `x`, and unquotes simple words (`'sh'`, `'-xc'`). */
const collapseQuotedArgs = (s: string): string =>
  s.replace(
    /'([^']*)'|"((?:\\.|[^"\\])*)"/g,
    (_m, sq: string | undefined, dq: string | undefined) => {
      const inner = sq !== undefined ? sq : (dq ?? "").replace(/\\(.)/g, "$1");
      return inner === "" || /[\s;&|<>()`]/.test(inner) ? "x" : inner;
    },
  );

/** Inserts a leading space before redirection operators attached to a command word (e.g. `sleep</dev/null`). */
const separateAttachedRedirs = (s: string): string =>
  s.replace(
    /(^|\s)(\d*(?:<<<|<<-?|>>|<>|<&|>&|&>|&>>|<|>))|(<<<|<<-?|>>|<>|<&|>&|&>|&>>|<|>)/g,
    (
      _m,
      lead: string | undefined,
      fdRedir: string | undefined,
      redir: string,
    ) => (fdRedir ? `${lead ?? ""}${fdRedir}` : ` ${redir}`),
  );

/** Returns the command word of a shell segment (after control keywords, redirections, env assignments, and wrappers). */
function segmentCommandWord(seg: string): {
  cmd: string;
  argCount: number;
  args: string[];
} {
  const normalized = separateAttachedRedirs(collapseQuotedArgs(seg));
  const words = stripRedirections(
    normalized.trim().split(/\s+/).filter(Boolean),
  );
  let i = 0;
  while (i < words.length && SHELL_CONTROL_KW.has(words[i] ?? "")) i++;
  while (i < words.length) {
    const w = words[i] ?? "";
    if (/^[A-Za-z_]\w*=/.test(w)) {
      i++;
      continue;
    }
    if (w === "env") {
      i++;
      while (i < words.length && /^-/.test(words[i] ?? "")) {
        const flag = words[i] ?? "";
        i++;
        if (flag === "-u" || flag === "-C" || flag === "-S") i++;
      }
      continue;
    }
    if (w === "command") {
      const next = words[i + 1] ?? "";
      if (next === "-v" || next === "-V")
        return { cmd: "", argCount: 0, args: [] };
      i++;
      if (words[i] === "-p" || words[i] === "--") i++;
      continue;
    }
    if (w === "exec" || w === "nohup") {
      i++;
      continue;
    }
    break;
  }
  return {
    cmd: (words[i] ?? "").replace(/\\/g, ""),
    argCount: Math.max(0, words.length - i - 1),
    args: words.slice(i + 1),
  };
}

const isShellCFlag = (a: string) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a);
const isShellSFlag = (a: string) => /^-[A-Za-z]*s[A-Za-z]*$/.test(a);

/** Splits a shell line into command segments without splitting fd redirections (`2>&1`, `<&0`, `&>`). */
const splitShellSegments = (line: string): string[] =>
  line.split(/&&|\|\||(?<![<>])&(?!>)|[;|{()`]/);

/** Removes shell redirection tokens (e.g. `</dev/null`, `< /dev/null`, `2>&1`) from `args`. */
function stripRedirections(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (/^\d*(?:<<<|<<-?|>>|<>|<&|>&|&>|&>>|<|>)$/.test(a)) {
      // Standalone redirection operator: skip its target word too.
      i++;
      continue;
    }
    if (/^\d*(?:<<<|<<-?|>>|<>|<&|>&|&>|&>>|<|>)/.test(a)) {
      // Attached redirection (e.g. `</dev/null`, `2>&1`): skip this token.
      continue;
    }
    out.push(a);
  }
  return out;
}

/** Parses POSIX shell options (`-c`, `-s`, `-o <opt>`) stopping at `--`, `-`, or the first operand. */
function parseShellInvocation(nonRedir: string[]): {
  hasC: boolean;
  hasS: boolean;
  operands: string[];
} {
  let hasC = false;
  let hasS = false;
  let i = 0;
  while (i < nonRedir.length) {
    const a = nonRedir[i] ?? "";
    if (a === "--" || a === "-") {
      i++;
      break;
    }
    if (!a.startsWith("-") && !a.startsWith("+")) break;
    if (a.startsWith("-")) {
      if (isShellCFlag(a)) hasC = true;
      if (isShellSFlag(a)) hasS = true;
    }
    if (/^[-+][A-Za-z]*o$/.test(a)) {
      i += 2;
      continue;
    }
    i++;
  }
  return { hasC, hasS, operands: nonRedir.slice(i) };
}

/** True when a shell invocation reads commands from stdin (neither `-c` nor a script file operand). */
function shellReadsStdinAsCode(nonRedir: string[]): boolean {
  const { hasC, hasS, operands } = parseShellInvocation(nonRedir);
  if (hasC) return false;
  if (hasS) return true;
  return operands.length === 0;
}

/** True if the raw line ending at `nl` ends with an active (uncommented, odd-count) backslash continuation. */
function isRawLineContinuation(src: string, nl: number): boolean {
  let bs = 0;
  while (nl - 1 - bs >= 0 && src[nl - 1 - bs] === "\\") bs++;
  if (bs % 2 === 0) return false;
  const lineStart = src.lastIndexOf("\n", nl - 1) + 1;
  const line = collapseQuotedArgs(src.slice(lineStart, nl));
  // If `#` starts a comment on this line (at start or after whitespace), trailing `\` is inside the comment.
  return !/(?:^|\s)#/.test(line);
}

/** Returns the logical shell line prefix before `idx`, joining active `\\\n` continuations. */
const logicalLinePrefix = (src: string, idx: number): string => {
  let start = idx;
  while (start > 0) {
    const nl = src.lastIndexOf("\n", start - 1);
    if (nl === -1) {
      start = 0;
      break;
    }
    if (isRawLineContinuation(src, nl)) {
      start = nl - 1;
      continue;
    }
    start = nl + 1;
    break;
  }
  return src.slice(start, idx).replace(/\\\n/g, "");
};

/** True when `<<` on `linePrefix` feeds stdin directly as shell code (not when `-c` or a script file is given). */
function isShellInterpreterCmd(linePrefix: string): boolean {
  const parts = splitShellSegments(collapseQuotedArgs(linePrefix));
  const last = parts[parts.length - 1] ?? "";
  const { cmd, args } = segmentCommandWord(last);
  const base = cmd.split("/").pop() ?? "";
  if (!SHELL_INTERPRETERS.has(base)) return false;
  return shellReadsStdinAsCode(stripRedirections(args));
}

/** True when a quoted token right after `linePrefix` is (part of) the command name itself (`'sleep'`, `s"l"eep`, `'sh'`). */
function isCommandWordPosition(linePrefix: string): boolean {
  const parts = splitShellSegments(collapseQuotedArgs(linePrefix));
  const last = parts[parts.length - 1] ?? "";
  if (/(?:^|\s|\S)\d*(?:<<<|<<-?|>>|<>|<&|>&|&>|&>>|<|>)\s*$/.test(last))
    return false;
  const { cmd, args } = segmentCommandWord(last);
  if (cmd === "") return true;
  return args.length === 0 && !/\s$/.test(last);
}

/** True when a quoted string immediately following `linePrefix` is shell code (e.g. `sh -xc '...'`, `sh <<< '...'`, `eval "..."`). */
function isShellInlineCodePrefix(linePrefix: string): boolean {
  const parts = splitShellSegments(collapseQuotedArgs(linePrefix));
  const last = parts[parts.length - 1] ?? "";
  const { cmd, args } = segmentCommandWord(last);
  const base = cmd.split("/").pop() ?? "";
  if (base === "eval") return true;
  if (!SHELL_INTERPRETERS.has(base)) return false;
  const nonRedir = stripRedirections(args);
  // `sh <<< 'sleep 0.01'` feeds stdin to the shell only when stdin is executed as code.
  if (/<<<\s*$/.test(last)) return shellReadsStdinAsCode(nonRedir);
  // A quoted string immediately after a redirection operator (`< "my file"`, `>"out"`) is a filename, not `-c` code.
  if (/(?:^|\s|\S)\d*(?:<<-?|>>|<>|<&|>&|&>|&>>|<|>)\s*$/.test(last))
    return false;
  // For `sh -c <script> [arg0 arg1 ...]`, only the first operand after options is code.
  const { hasC, operands } = parseShellInvocation(nonRedir);
  return hasC && operands.length === 0;
}

/**
 * Masks shell `#` comments with spaces and quoted string literals with `x`
 * (keeping `\n` so line numbers stay exact and args like `sleep "$s"` stay
 * visible), while preserving executable command substitutions (`$(...)` and
 * `` `...` ``) inside double quotes and shell code fed via `sh <<'END'`.
 */
function maskShell(text: string): string {
  const out: string[] = [];
  let i = 0;

  type Heredoc = {
    delim: string;
    stripTabs: boolean;
    quoted: boolean;
    execShell: boolean;
  };
  const heredocs: Heredoc[] = [];

  const scanArithmetic = (): void => {
    let depth = 0;
    while (i < text.length) {
      if (text[i] === "(") {
        depth++;
        out.push("(");
        i++;
        continue;
      }
      if (text[i] === ")") {
        if (depth === 0 && text[i + 1] === ")") {
          out.push("))");
          i += 2;
          return;
        }
        if (depth > 0) depth--;
        out.push(")");
        i++;
        continue;
      }
      out.push(text[i]);
      i++;
    }
  };

  const consumeHeredocs = (): void => {
    while (heredocs.length > 0 && i < text.length) {
      const hd = heredocs.shift() as Heredoc;
      const bodyLines: string[] = [];
      let closingRaw: string | undefined;
      let hadTrailingNewline = false;
      while (i < text.length) {
        const lineEnd = text.indexOf("\n", i);
        const end = lineEnd === -1 ? text.length : lineEnd;
        const rawLine = text.slice(i, end);
        const trimmed = hd.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
        if (trimmed === hd.delim) {
          closingRaw = rawLine;
          hadTrailingNewline = lineEnd !== -1;
          i = lineEnd === -1 ? end : lineEnd + 1;
          break;
        }
        if (hd.execShell) {
          bodyLines.push(rawLine);
          i = lineEnd === -1 ? end : lineEnd + 1;
          continue;
        }
        if (hd.quoted) {
          out.push("x".repeat(rawLine.length));
          i = end;
        } else {
          // Unquoted heredoc: mask literal text, preserve `$(...)` and `` `...` ``.
          while (i < end) {
            if (text[i] === "\\" && i + 1 < end) {
              out.push("xx");
              i += 2;
              continue;
            }
            if (text[i] === "$" && text[i + 1] === "(") {
              if (text[i + 2] === "(") {
                out.push("$((");
                i += 3;
                scanArithmetic();
                continue;
              }
              out.push("$(");
              i += 2;
              scanNormal(")");
              continue;
            }
            if (text[i] === "`") {
              out.push("`");
              i++;
              scanNormal("`");
              continue;
            }
            out.push("x");
            i++;
          }
        }
        if (lineEnd !== -1) {
          out.push("\n");
          i = lineEnd + 1;
        }
      }
      if (hd.execShell && bodyLines.length > 0) {
        out.push(maskShell(bodyLines.join("\n")));
        out.push("\n");
      }
      if (closingRaw !== undefined) {
        out.push("x".repeat(closingRaw.length));
        if (hadTrailingNewline) out.push("\n");
      }
    }
  };

  const scanNormal = (stopChar?: ")" | "`"): void => {
    let parenDepth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (stopChar === ")" && ch === "(") {
        parenDepth++;
        out.push(ch);
        i++;
        continue;
      }
      if (stopChar === ")" && ch === ")") {
        out.push(ch);
        i++;
        if (parenDepth === 0) return;
        parenDepth--;
        continue;
      }
      if (stopChar === "`" && ch === "`") {
        out.push(ch);
        i++;
        return;
      }
      if (ch === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
        out.push("$((");
        i += 3;
        scanArithmetic();
        out.push("x");
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        out.push("$(");
        i += 2;
        scanNormal(")");
        // Command substitution is part of a word, so a `#` right after `)` is not a comment.
        out.push("x");
        continue;
      }
      if (!stopChar && ch === "`") {
        out.push("`");
        i++;
        scanNormal("`");
        out.push("x");
        continue;
      }
      if (ch === "(" && text[i + 1] === "(") {
        out.push("((");
        i += 2;
        scanArithmetic();
        continue;
      }
      if (ch === "\\") {
        if (text[i + 1] === "\n") {
          // Line continuation: preserve `\n` for line numbers, mark with `\u0000` so `scanShell` joins logical lines.
          out.push("\u0000\n");
          i += 2;
          continue;
        }
        if (i + 1 < text.length) {
          const next = text[i + 1] ?? "";
          // Mask escaped metacharacters (`\;`, `\&`, `\|`, `\\`, etc.) as `xx` so they never split commands or continue lines.
          out.push(/[;&|<>(){}`#\s\\]/.test(next) ? "xx" : `${ch}${next}`);
          i += 2;
          continue;
        }
      }
      if (ch === "\n") {
        out.push("\n");
        i++;
        if (!stopChar && heredocs.length > 0) consumeHeredocs();
        continue;
      }
      if (ch === "<" && text[i + 1] === "<" && text[i + 2] === "<") {
        // Bash here-string `<<<`: consume all three `<` so the last two don't open a heredoc.
        out.push("<<<");
        i += 3;
        continue;
      }
      if (ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
        const execShell = isShellInterpreterCmd(logicalLinePrefix(text, i));
        out.push("<<");
        i += 2;
        let stripTabs = false;
        if (text[i] === "-") {
          stripTabs = true;
          out.push("-");
          i++;
        }
        while (i < text.length && (text[i] === " " || text[i] === "\t")) {
          out.push(text[i]);
          i++;
        }
        let delim = "";
        let quoted = false;
        while (i < text.length && !/[\s;&|<>()]/.test(text[i] ?? "")) {
          const c = text[i];
          if (c === "'" || c === '"') {
            quoted = true;
            out.push("x");
            i++;
            while (i < text.length && text[i] !== c && text[i] !== "\n") {
              delim += text[i];
              out.push("x");
              i++;
            }
            if (text[i] === c) {
              out.push("x");
              i++;
            }
          } else if (
            c === "\\" &&
            i + 1 < text.length &&
            text[i + 1] !== "\n"
          ) {
            quoted = true;
            delim += text[i + 1];
            out.push("xx");
            i += 2;
          } else {
            delim += c;
            out.push(c);
            i++;
          }
        }
        if (delim) heredocs.push({ delim, stripTabs, quoted, execShell });
        continue;
      }
      if (ch === "#") {
        // Walk back past `\\\n` line continuations (`"\u0000\n"`) to find the real preceding char.
        let prevOut = "";
        for (let k = out.length - 1; k >= 0; k--) {
          if (out[k] === "\u0000\n") continue;
          const chunk = out[k] ?? "";
          if (chunk.length > 0) {
            prevOut = chunk.slice(-1);
            break;
          }
        }
        // Only start a comment at a real word boundary (not after `${x}`, `foo\`, or `foo\\\n`).
        if (prevOut === "" || /[\s;&|()`]/.test(prevOut)) {
          while (i < text.length && text[i] !== "\n") {
            out.push(" ");
            i++;
          }
          continue;
        }
      }
      if (ch === "'") {
        const prefix = logicalLinePrefix(text, i);
        const execInline = isShellInlineCodePrefix(prefix);
        const cmdPos = !execInline && isCommandWordPosition(prefix);
        i++;
        let inner = "";
        while (i < text.length) {
          if (text[i] === "'") {
            i++;
            break;
          }
          inner += text[i];
          i++;
        }
        if (execInline) {
          out.push("; ", maskShell(inner), " ;");
        } else if (cmdPos && !/[\s;&|<>()`]/.test(inner)) {
          out.push(inner);
        } else {
          out.push("x", inner.replace(/[^\n]/g, "x"), "x");
        }
        continue;
      }
      if (ch === '"') {
        const prefix = logicalLinePrefix(text, i);
        const execInline = isShellInlineCodePrefix(prefix);
        const cmdPos = !execInline && isCommandWordPosition(prefix);
        if (execInline || cmdPos) {
          const savedIdx = i;
          i++;
          let inner = "";
          while (i < text.length) {
            if (text[i] === "\\" && i + 1 < text.length) {
              inner += text[i + 1];
              i += 2;
              continue;
            }
            if (text[i] === '"') {
              i++;
              break;
            }
            inner += text[i];
            i++;
          }
          if (execInline) {
            out.push("; ", maskShell(inner), " ;");
            continue;
          }
          if (
            !inner.includes("$(") &&
            !inner.includes("`") &&
            !/[\s;&|<>()`]/.test(inner)
          ) {
            out.push(inner);
            continue;
          }
          i = savedIdx;
        }
        scanDoubleQuoted();
        continue;
      }
      out.push(ch);
      i++;
    }
  };

  const scanDoubleQuoted = (): void => {
    out.push("x");
    i++;
    while (i < text.length) {
      if (text[i] === "\\" && i + 1 < text.length) {
        out.push(text[i + 1] === "\n" ? "x\n" : "xx");
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        out.push("x");
        i++;
        return;
      }
      if (text[i] === "$" && text[i + 1] === "(") {
        out.push("$(");
        i += 2;
        scanNormal(")");
        continue;
      }
      if (text[i] === "`") {
        out.push("`");
        i++;
        scanNormal("`");
        continue;
      }
      out.push(text[i] === "\n" ? "\n" : "x");
      i++;
    }
  };

  scanNormal();
  return out.join("");
}

const SHELL_CONTROL_KW = new Set([
  "if",
  "elif",
  "then",
  "else",
  "while",
  "until",
  "do",
  "!",
  "time",
]);

/** True if a single masked shell command segment invokes `sleep <duration>`. */
function segmentInvokesSleep(seg: string): boolean {
  const { cmd, argCount } = segmentCommandWord(seg);
  return (
    (cmd === "sleep" || cmd === "/bin/sleep" || cmd === "/usr/bin/sleep") &&
    argCount > 0
  );
}

/** Scans shell test scripts for `sleep <duration>` commands. */
function scanShell(text: string, file: string): Hit[] {
  const rawLines = text.split("\n");
  const maskedLines = maskShell(text).split("\n");
  const hits: Hit[] = [];
  for (let i = 0; i < maskedLines.length; i++) {
    const startLine = i;
    let logical = maskedLines[i] ?? "";
    while (logical.endsWith("\u0000") && i + 1 < maskedLines.length) {
      i++;
      logical = logical.slice(0, -1) + (maskedLines[i] ?? "");
    }
    const segments = splitShellSegments(logical);
    if (segments.some(segmentInvokesSleep)) {
      hits.push({
        file,
        line: startLine + 1,
        why: "shell sleep",
        text: (rawLines[startLine] ?? "").trim(),
      });
    }
  }
  return hits;
}

/** Every bare wait in `text`, in line order. No exemptions (#3115). */
export function scanText(text: string, file = ""): Hit[] {
  if (file.endsWith(".py")) return scanPython(text, file);
  if (file.endsWith(".sh")) return scanShell(text, file);

  const rawLines = text.split("\n");
  // Force ESM parsing for standalone files with top-level `await` (e.g., a
  // single-line `.test.mjs` with no static `import`/`export` declaration) so
  // TypeScript parses `await` as `AwaitExpression` instead of an identifier.
  const isCjs = file.endsWith(".cjs") || file.endsWith(".cts");
  const parseText = isCjs ? text : `${text}\nexport {};\n`;
  const sf = ts.createSourceFile(
    file || "test.ts",
    parseText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  );
  const bindings = collectTimerBindings(sf);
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

  const hasPromisesBinding = (pat: ts.ObjectBindingPattern): boolean =>
    pat.elements.some((el) => {
      if (!ts.isIdentifier(el.name)) return false;
      const prop = el.propertyName
        ? ts.isIdentifier(el.propertyName) ||
          ts.isStringLiteral(el.propertyName)
          ? el.propertyName.text
          : undefined
        : el.name.text;
      return prop === "promises";
    });

  visit(sf, (n) => {
    // `import ... from "node:timers/promises"` or `import { promises } from "node:timers"`
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      (isTimersPromises(n.moduleSpecifier.text) ||
        (isTimersModule(n.moduleSpecifier.text) &&
          n.importClause?.namedBindings &&
          ts.isNamedImports(n.importClause.namedBindings) &&
          n.importClause.namedBindings.elements.some(
            (el) =>
              (el.propertyName ? el.propertyName.text : el.name.text) ===
              "promises",
          )))
    ) {
      add(n, "timers/promises");
    } else if (
      // `import("node:timers/promises")` or `require("node:timers/promises")`
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0]) &&
      isTimersPromises(n.arguments[0].text)
    ) {
      add(n, "timers/promises");
    } else if (
      // `const { promises } = require("node:timers")` / `await import("node:timers")` / `timers`
      ts.isVariableDeclaration(n) &&
      ts.isObjectBindingPattern(n.name) &&
      n.initializer &&
      hasPromisesBinding(n.name) &&
      (isTimersImportExpr(n.initializer) ||
        (ts.isIdentifier(n.initializer) &&
          bindings.namespaces.has(resolveBinding(n.initializer) as ts.Node)))
    ) {
      add(n, "timers/promises");
    } else if (
      // `timers.promises` / `(await import("node:timers")).promises` / `require("node:timers").promises`
      ((ts.isPropertyAccessExpression(n) && n.name.text === "promises") ||
        (ts.isElementAccessExpression(n) &&
          ts.isStringLiteral(n.argumentExpression) &&
          n.argumentExpression.text === "promises")) &&
      (isTimersImportExpr(n.expression) ||
        (ts.isIdentifier(n.expression) &&
          bindings.namespaces.has(resolveBinding(n.expression) as ts.Node)))
    ) {
      add(n, "timers/promises");
    } else if (
      // `promisify(setTimeout)` / `util.promisify(setTimeout)` (unless fake setTimeout is active)
      ts.isCallExpression(n) &&
      isPromisifyCallee(n.expression, bindings) &&
      n.arguments[0] &&
      isTimerCallee(n.arguments[0], "setTimeout", bindings) &&
      !isMockedTimerExpr(n.arguments[0], n)
    ) {
      add(n, "promisify(setTimeout)");
    } else if (
      // `setTimeout[util.promisify.custom]` / `setTimeout[custom]` (unless fake setTimeout is active)
      ts.isElementAccessExpression(n) &&
      isTimerCallee(n.expression, "setTimeout", bindings) &&
      isPromisifyCustomExpr(n.argumentExpression, bindings) &&
      !isMockedTimerExpr(n.expression, n)
    ) {
      add(n, "promisify(setTimeout)");
    } else if (
      // `const { [promisify.custom]: pause } = setTimeout` (unless fake setTimeout is active)
      ts.isVariableDeclaration(n) &&
      ts.isObjectBindingPattern(n.name) &&
      n.initializer &&
      isTimerCallee(n.initializer, "setTimeout", bindings) &&
      !isMockedTimerExpr(n.initializer, n) &&
      n.name.elements.some(
        (el) =>
          el.propertyName &&
          ts.isComputedPropertyName(el.propertyName) &&
          isPromisifyCustomExpr(el.propertyName.expression, bindings),
      )
    ) {
      add(n, "promisify(setTimeout)");
    } else if (
      // `function sleep*(...)`
      ts.isFunctionDeclaration(n) &&
      n.name &&
      isSleepName(n.name.text)
    ) {
      add(n, "sleep");
    } else if (
      // `const sleep* = ...`
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      isSleepName(n.name.text) &&
      n.initializer &&
      isFunctionLike(n.initializer)
    ) {
      add(n, "sleep");
    } else if (
      // `await sleep*(...)`
      ts.isAwaitExpression(n) &&
      ts.isCallExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      isSleepName(n.expression.expression.text)
    ) {
      add(n, "sleep");
    } else if (
      // `.waitForTimeout(...)`
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "waitForTimeout"
    ) {
      add(n, "waitForTimeout");
    } else if (
      // `new Promise(...)` calling `setTimeout` / `setInterval` without an independent clear
      ts.isNewExpression(n) &&
      isPromiseCtor(n.expression) &&
      isBareTimeoutPromise(n, bindings)
    ) {
      add(n, "setTimeout promise");
    } else if (
      // `Promise.withResolvers()` settled by `setTimeout` / `setInterval` without an independent clear
      ts.isCallExpression(n) &&
      isPromiseWithResolversCall(n) &&
      isBareWithResolversPromise(n, bindings)
    ) {
      add(n, "Promise.withResolvers timer");
    }
    return undefined;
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
