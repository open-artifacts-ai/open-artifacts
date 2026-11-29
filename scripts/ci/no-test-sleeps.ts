// Guards the anti-flake rule: tests control time with fake timers or wait on
// a signal, never sleep. Zero sleeps in tests, no baseline, no exemptions (#3115).
//
// Usage: node --experimental-strip-types scripts/ci/no-test-sleeps.ts

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const JS_TEST_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh)$/;
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-assets",
  ".wrangler",
  ".git",
  ".next",
  ".turbo",
  "coverage",
]);
const GLOBALS = new Set(["globalThis", "window", "global", "self"]);

/** Test files: a folder named test/tests/e2e, or a *.test / *.spec / test_* / *_test file. */
export const isTest = (path: string): boolean => {
  const norm = path.replaceAll("\\", "/");
  if (!TEST_EXT.test(norm)) return false;
  return (
    /(^|\/)(test|tests|e2e)\//.test(norm) ||
    /(^|\/)[^/]+\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(norm) ||
    /(^|\/)(test_[^/]+|[^/]+_test)\.(py|sh)$/.test(norm)
  );
};

export type Hit = { file: string; line: number; why: string; text: string };
type ScheduleApi = "setTimeout" | "setInterval";
type FnNode = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
type FnMap = Map<string, FnNode>;

const isSleepName = (s: string) => /^sleep\w*$/.test(s);
const isTimersPromises = (s: string) =>
  s === "node:timers/promises" || s === "timers/promises";
const isTimersMod = (s: string) =>
  s === "node:timers" || s === "timers" || isTimersPromises(s);
const isFn = (
  n: ts.Node | undefined,
): n is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration =>
  !!n &&
  (ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isFunctionDeclaration(n));

function unwrap(expr: ts.Expression): ts.Expression {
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

function visit(node: ts.Node, fn: (n: ts.Node) => boolean | undefined): void {
  if (fn(node) === false) return;
  ts.forEachChild(node, (c) => visit(c, fn));
}

const propKey = (
  name: ts.PropertyName | undefined,
  fallback?: string,
): string | undefined =>
  !name
    ? fallback
    : ts.isIdentifier(name) || ts.isStringLiteral(name)
      ? name.text
      : undefined;

function isModImport(expr: ts.Expression, match: (s: string) => boolean) {
  const u = unwrap(expr);
  const inner = ts.isAwaitExpression(u) ? unwrap(u.expression) : u;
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

function timerCalleeName(
  expr: ts.Expression,
  timerAliases: Map<string, string>,
): string | undefined {
  const u = unwrap(expr);
  if (ts.isIdentifier(u)) return timerAliases.get(u.text) ?? u.text;
  if (ts.isPropertyAccessExpression(u)) {
    const recv = unwrap(u.expression);
    if (
      isModImport(recv, isTimersMod) ||
      (ts.isIdentifier(recv) &&
        (GLOBALS.has(recv.text) || timerAliases.get(recv.text) === "*"))
    ) {
      return u.name.text;
    }
  }
  return undefined;
}

const isAbortSignalTimeout = (expr: ts.Expression): boolean => {
  const u = unwrap(expr);
  return (
    ts.isCallExpression(u) &&
    ts.isPropertyAccessExpression(u.expression) &&
    u.expression.name.text === "timeout" &&
    ts.isIdentifier(u.expression.expression) &&
    u.expression.expression.text === "AbortSignal"
  );
};

function collectAliases(sf: ts.SourceFile) {
  const timers = new Map<string, string>();
  const timerDecls = new Map<string, ts.Node>();
  const fns: FnMap = new Map();
  visit(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) fns.set(n.name.text, n);
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer
    ) {
      const init = unwrap(n.initializer);
      if (isFn(init)) fns.set(n.name.text, init);
      else if (isModImport(init, isTimersMod)) timers.set(n.name.text, "*");
      else {
        const t = timerCalleeName(init, timers);
        if (
          t === "setTimeout" ||
          t === "clearTimeout" ||
          t === "setInterval" ||
          t === "clearInterval"
        ) {
          timers.set(n.name.text, t);
          timerDecls.set(
            n.name.text,
            (ts.isIdentifier(init) && timerDecls.get(init.text)) || n,
          );
        }
      }
    }
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      isTimersMod(n.moduleSpecifier.text) &&
      n.importClause
    ) {
      if (n.importClause.name) timers.set(n.importClause.name.text, "*");
      const nb = n.importClause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) timers.set(nb.name.text, "*");
      else if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          timers.set(el.name.text, el.propertyName?.text ?? el.name.text);
          timerDecls.set(el.name.text, n);
        }
      }
    }
    return undefined;
  });
  return { timers, timerDecls, fns };
}

function findDeclInScope(ident: ts.Identifier): ts.Node | undefined {
  for (let cur: ts.Node | undefined = ident.parent; cur; cur = cur.parent) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (const s of cur.statements) {
        if (ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === ident.text) return d;
          }
        } else if (
          ts.isImportDeclaration(s) &&
          s.importClause?.namedBindings &&
          ts.isNamedImports(s.importClause.namedBindings) &&
          s.importClause.namedBindings.elements.some(
            (e) => e.name.text === ident.text,
          )
        ) {
          return s;
        }
      }
    }
  }
  return undefined;
}

function isMockedTimerCall(
  expr: ts.Expression,
  site: ts.Node,
  api: ScheduleApi,
  timerDecls: Map<string, ts.Node>,
): boolean {
  if (!hasFakeTimer(site, api)) return false;
  const u = unwrap(expr);
  if (ts.isIdentifier(u) && timerDecls.has(u.text)) {
    let decl = findDeclInScope(u);
    const seen = new Set<ts.Node>();
    while (
      decl &&
      !seen.has(decl) &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.isIdentifier(unwrap(decl.initializer))
    ) {
      seen.add(decl);
      const next = findDeclInScope(unwrap(decl.initializer) as ts.Identifier);
      if (!next) break;
      decl = next;
    }
    if (decl) return hasFakeTimer(decl, api);
  }
  return true;
}

function resolveFn(arg: ts.Expression | undefined, fns: FnMap) {
  if (!arg) return undefined;
  const u = unwrap(arg);
  if (isFn(u)) return u;
  return ts.isIdentifier(u) ? fns.get(u.text) : undefined;
}

function fakesApi(
  arg: ts.Expression | undefined,
  key: "apis" | "toFake",
  api: ScheduleApi,
): boolean {
  if (!arg) return true;
  const u = unwrap(arg);
  if (!ts.isObjectLiteralExpression(u)) return false;
  for (const p of u.properties) {
    if (!ts.isPropertyAssignment(p)) return false;
    if (propKey(p.name) === key) {
      return (
        ts.isArrayLiteralExpression(p.initializer) &&
        p.initializer.elements.some(
          (el) => ts.isStringLiteral(el) && el.text === api,
        )
      );
    }
  }
  return true;
}

function fakeTimerToggle(call: ts.CallExpression, api: ScheduleApi) {
  const e = call.expression;
  if (!ts.isPropertyAccessExpression(e)) return undefined;
  const m = e.name.text;
  if (
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === "timers"
  ) {
    if (m === "enable")
      return fakesApi(call.arguments[0], "apis", api) ? "enable" : undefined;
    if (m === "reset") return "disable";
  }
  if (
    ts.isIdentifier(e.expression) &&
    (e.expression.text === "vi" ||
      e.expression.text === "jest" ||
      e.expression.text === "sinon")
  ) {
    if (m === "useFakeTimers")
      return fakesApi(call.arguments[0], "toFake", api) ? "enable" : undefined;
    if (m === "useRealTimers") return "disable";
  }
  return undefined;
}

const isConditional = (n: ts.Node) =>
  ts.isIfStatement(n) ||
  ts.isConditionalExpression(n) ||
  ts.isSwitchStatement(n) ||
  ts.isForStatement(n) ||
  ts.isForInStatement(n) ||
  ts.isForOfStatement(n) ||
  ts.isWhileStatement(n) ||
  ts.isDoStatement(n) ||
  ts.isCatchClause(n);

function hasFakeTimer(node: ts.Node, api: ScheduleApi): boolean {
  const layers: Array<{ stmts: readonly ts.Statement[]; stop: ts.Statement }> =
    [];
  for (let c: ts.Node = node, p = node.parent; p; c = p, p = p.parent) {
    if (ts.isBlock(p) || ts.isSourceFile(p)) {
      const stop = p.statements.find(
        (s) => s === c || (s.pos <= c.pos && c.end <= s.end),
      );
      if (stop) layers.push({ stmts: p.statements, stop });
    }
  }
  layers.reverse();
  let active = false;
  const walk = (n: ts.Node, cond: boolean) => {
    if (isFn(n)) {
      if (
        !cond &&
        n.parent &&
        ts.isCallExpression(n.parent) &&
        ts.isIdentifier(n.parent.expression) &&
        (n.parent.expression.text === "beforeEach" ||
          n.parent.expression.text === "beforeAll") &&
        n.parent.arguments[0] === n
      ) {
        ts.forEachChild(n, (ch) => walk(ch, false));
      }
      return;
    }
    if (ts.isCallExpression(n)) {
      const t = fakeTimerToggle(n, api);
      if (t === "enable" && !cond) active = true;
      else if (t === "disable") active = false;
    }
    const nextCond = cond || isConditional(n);
    ts.forEachChild(n, (ch) => walk(ch, nextCond));
  };
  for (const { stmts, stop } of layers) {
    for (const s of stmts) {
      if (s === stop) break;
      walk(s, false);
    }
  }
  return active;
}

function assignedTimerName(call: ts.CallExpression): string | undefined {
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
  ) {
    return p.left.text;
  }
  return undefined;
}

function hasClearOutside(
  scope: ts.Node,
  timerCall: ts.CallExpression,
  timerVar: string,
  timers: Map<string, string>,
): boolean {
  let hit = false;
  visit(scope, (n) => {
    if (hit || n === timerCall) return false;
    if (ts.isCallExpression(n)) {
      const name = timerCalleeName(n.expression, timers);
      if (
        (name === "clearTimeout" || name === "clearInterval") &&
        n.arguments[0] &&
        ts.isIdentifier(n.arguments[0]) &&
        n.arguments[0].text === timerVar
      ) {
        hit = true;
        return false;
      }
    }
    return undefined;
  });
  return hit;
}

function callbackRefs(
  cbExpr: ts.Expression | undefined,
  names: Set<string>,
  fns: FnMap,
  deferred?: Set<string>,
  deferredProp?: "resolve" | "reject",
): boolean {
  if (!cbExpr || (!names.size && !deferred?.size)) return false;
  const check = (rootNode: ts.Node): boolean => {
    let hit = false;
    visit(rootNode, (n) => {
      if (hit) return false;
      if (
        deferred?.size &&
        deferredProp &&
        ts.isPropertyAccessExpression(n) &&
        n.name.text === deferredProp &&
        ts.isIdentifier(n.expression) &&
        deferred.has(n.expression.text)
      ) {
        hit = true;
        return false;
      }
      if (ts.isIdentifier(n) && names.has(n.text)) {
        const p = n.parent;
        const isPropName =
          p &&
          ((ts.isPropertyAccessExpression(p) && p.name === n) ||
            (ts.isPropertyAssignment(p) && p.name === n));
        if (!isPropName) {
          hit = true;
          return false;
        }
      }
      return undefined;
    });
    return hit;
  };
  if (check(cbExpr)) return true;
  const fn = resolveFn(cbExpr, fns);
  return fn?.body ? check(fn.body) : false;
}

const isPromiseCtor = (expr: ts.Expression): boolean => {
  const u = unwrap(expr);
  return (
    (ts.isIdentifier(u) && u.text === "Promise") ||
    (ts.isPropertyAccessExpression(u) &&
      u.name.text === "Promise" &&
      ts.isIdentifier(u.expression) &&
      GLOBALS.has(u.expression.text))
  );
};

/**
 * Checks `new Promise(exec)`:
 * - `setTimeout`/`setInterval` calling `resolve` without active fake timers is banned unconditionally.
 * - A `reject` deadline guard is allowed only when cleared by `clearTimeout`/`clearInterval` outside the timer call.
 */
function isBareTimeoutPromise(
  node: ts.NewExpression,
  timers: Map<string, string>,
  timerDecls: Map<string, ts.Node>,
  fns: FnMap,
): boolean {
  const exec = resolveFn(node.arguments?.[0], fns);
  const body = exec?.body;
  if (!body) return false;
  const resolves = new Set<string>();
  const rejects = new Set<string>();
  if (exec.parameters[0] && ts.isIdentifier(exec.parameters[0].name))
    resolves.add(exec.parameters[0].name.text);
  if (exec.parameters[1] && ts.isIdentifier(exec.parameters[1].name))
    rejects.add(exec.parameters[1].name.text);

  let bad = false;
  visit(body, (n) => {
    if (bad || !ts.isCallExpression(n)) return undefined;
    const api = timerCalleeName(n.expression, timers);
    if (api !== "setTimeout" && api !== "setInterval") return undefined;
    if (isMockedTimerCall(n.expression, n, api, timerDecls)) return undefined;
    if (callbackRefs(n.arguments[0], resolves, fns)) {
      bad = true;
      return false;
    }
    const tv = assignedTimerName(n);
    if (!tv || !hasClearOutside(body, n, tv, timers)) {
      bad = true;
      return false;
    }
    return undefined;
  });
  return bad;
}

/**
 * Checks `Promise.withResolvers()` in its enclosing block:
 * - `setTimeout`/`setInterval` calling `resolve`/`d.resolve` without active fake timers is banned unconditionally.
 * - `setTimeout`/`setInterval` calling `reject`/`d.reject` requires `clearTimeout`/`clearInterval` outside the timer call.
 */
function isBareWithResolvers(
  call: ts.CallExpression,
  timers: Map<string, string>,
  timerDecls: Map<string, ts.Node>,
  fns: FnMap,
): boolean {
  const resolves = new Set<string>();
  const rejects = new Set<string>();
  const deferred = new Set<string>();
  const decl = call.parent;
  if (decl && ts.isVariableDeclaration(decl) && decl.initializer === call) {
    if (ts.isIdentifier(decl.name)) deferred.add(decl.name.text);
    else if (ts.isObjectBindingPattern(decl.name)) {
      for (const el of decl.name.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const k = propKey(el.propertyName, el.name.text);
        if (k === "resolve") resolves.add(el.name.text);
        else if (k === "reject") rejects.add(el.name.text);
      }
    }
  }
  if (!resolves.size && !rejects.size && !deferred.size) return false;
  let scope: ts.Node | undefined = call.parent;
  while (scope && !ts.isBlock(scope) && !ts.isSourceFile(scope))
    scope = scope.parent;
  if (!scope) return false;

  let bad = false;
  visit(scope, (n) => {
    if (bad || !ts.isCallExpression(n)) return undefined;
    const api = timerCalleeName(n.expression, timers);
    if (api !== "setTimeout" && api !== "setInterval") return undefined;
    const callsRes = callbackRefs(
      n.arguments[0],
      resolves,
      fns,
      deferred,
      "resolve",
    );
    const callsRej = callbackRefs(
      n.arguments[0],
      rejects,
      fns,
      deferred,
      "reject",
    );
    if (!callsRes && !callsRej) return undefined;
    if (isMockedTimerCall(n.expression, n, api, timerDecls)) return undefined;
    if (callsRes) {
      bad = true;
      return false;
    }
    const tv = assignedTimerName(n);
    if (!tv || !hasClearOutside(scope, n, tv, timers)) {
      bad = true;
      return false;
    }
    return undefined;
  });
  return bad;
}

function scanPython(text: string, file: string): Hit[] {
  const raw = text.split("\n");
  const stripped = text
    .replace(/("""[\s\S]*?"""|'''[\s\S]*?''')/g, (m) =>
      m.replace(/[^\n]/g, " "),
    )
    .replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, (m) => " ".repeat(m.length))
    .replace(/#[^\n]*/g, (m) => " ".repeat(m.length));
  const hasImportSleep =
    /\bfrom\s+(?:time|asyncio|trio|anyio)\s+import\s+[\s\S]*?\bsleep\b/.test(
      stripped,
    );
  return stripped.split("\n").flatMap((line, i) =>
    /\b(?:time|asyncio|trio|anyio)\.sleep\s*\(/.test(line) ||
    /\bawait\s+sleep\s*\(/.test(line) ||
    (hasImportSleep && /(?:^|[^.\w])sleep\s*\(/.test(line))
      ? [
          {
            file,
            line: i + 1,
            why: "python sleep",
            text: (raw[i] ?? "").trim(),
          },
        ]
      : [],
  );
}

function scanShell(text: string, file: string): Hit[] {
  return text.split("\n").flatMap((raw, i) => {
    const masked = raw
      .replace(/'[^']*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/(^|\s)#.*$/, "");
    return /(?:^|[;&|(]|\b(?:if|then|elif|else|do|env|exec|command)\s+)(?:\s*[A-Za-z_]\w*=\S+\s+)*\s*sleep\s+\S/.test(
      masked,
    )
      ? [{ file, line: i + 1, why: "shell sleep", text: raw.trim() }]
      : [];
  });
}

const scriptKindFor = (f: string) =>
  f.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : f.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : /\.(js|mjs|cjs)$/.test(f)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

/** Every bare wait in `text`, in line order. No exemptions (#3115). */
export function scanText(text: string, file = ""): Hit[] {
  if (file.endsWith(".py")) return scanPython(text, file);
  if (file.endsWith(".sh")) return scanShell(text, file);
  if (file && !JS_TEST_EXT.test(file)) return [];

  const raw = text.split("\n");
  const isCjs = file.endsWith(".cjs") || file.endsWith(".cts");
  const sf = ts.createSourceFile(
    file || "test.ts",
    isCjs ? text : `${text}\nexport {};\n`,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  );
  const { timers, timerDecls, fns } = collectAliases(sf);
  const isTimeoutSignalRef = (expr: ts.Expression | undefined): boolean => {
    if (!expr) return false;
    const u = unwrap(expr);
    if (isAbortSignalTimeout(u)) return true;
    if (!ts.isIdentifier(u)) return false;
    const decl = findDeclInScope(u);
    return !!(
      decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      isAbortSignalTimeout(decl.initializer)
    );
  };
  const byLine = new Map<number, Hit>();
  const add = (node: ts.Node, why: string) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (!byLine.has(line))
      byLine.set(line, { file, line, why, text: (raw[line - 1] ?? "").trim() });
  };

  visit(sf, (n) => {
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      (isTimersPromises(n.moduleSpecifier.text) ||
        (isTimersMod(n.moduleSpecifier.text) &&
          n.importClause?.namedBindings &&
          ts.isNamedImports(n.importClause.namedBindings) &&
          n.importClause.namedBindings.elements.some(
            (el) => (el.propertyName?.text ?? el.name.text) === "promises",
          )))
    ) {
      add(n, "timers/promises");
    } else if (ts.isCallExpression(n) && isModImport(n, isTimersPromises)) {
      add(n, "timers/promises");
    } else if (
      ts.isPropertyAccessExpression(n) &&
      n.name.text === "promises" &&
      (isModImport(n.expression, isTimersMod) ||
        (ts.isIdentifier(n.expression) &&
          timers.get(n.expression.text) === "*"))
    ) {
      add(n, "timers/promises");
    } else if (
      ts.isCallExpression(n) &&
      ((ts.isIdentifier(n.expression) && n.expression.text === "promisify") ||
        (ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "promisify")) &&
      n.arguments[0] &&
      timerCalleeName(n.arguments[0], timers) === "setTimeout" &&
      !isMockedTimerCall(n.arguments[0], n, "setTimeout", timerDecls)
    ) {
      add(n, "promisify(setTimeout)");
    } else if (
      (ts.isFunctionDeclaration(n) && n.name && isSleepName(n.name.text)) ||
      (ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        isSleepName(n.name.text) &&
        n.initializer &&
        isFn(unwrap(n.initializer))) ||
      (ts.isAwaitExpression(n) &&
        ts.isCallExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        isSleepName(n.expression.expression.text))
    ) {
      add(n, "sleep");
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "waitForTimeout"
    ) {
      add(n, "waitForTimeout");
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "Atomics" &&
      (n.expression.name.text === "wait" ||
        n.expression.name.text === "waitAsync") &&
      n.arguments.length >= 4 &&
      !((arg) =>
        (ts.isIdentifier(arg) &&
          (arg.text === "Infinity" || arg.text === "undefined")) ||
        ts.isVoidExpression(arg) ||
        (ts.isPropertyAccessExpression(arg) &&
          ts.isIdentifier(arg.expression) &&
          arg.expression.text === "Number" &&
          arg.name.text === "POSITIVE_INFINITY"))(unwrap(n.arguments[3]))
    ) {
      add(n, "Atomics.wait");
    } else if (
      ts.isCallExpression(n) &&
      ((ts.isIdentifier(n.expression) && n.expression.text === "once") ||
        (ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "once")) &&
      isTimeoutSignalRef(n.arguments[0]) &&
      n.arguments[1] &&
      ts.isStringLiteral(n.arguments[1]) &&
      n.arguments[1].text === "abort"
    ) {
      add(n, "AbortSignal.timeout wait");
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "addEventListener" &&
      isTimeoutSignalRef(n.expression.expression) &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0]) &&
      n.arguments[0].text === "abort"
    ) {
      add(n, "AbortSignal.timeout wait");
    } else if (
      ts.isNewExpression(n) &&
      isPromiseCtor(n.expression) &&
      isBareTimeoutPromise(n, timers, timerDecls, fns)
    ) {
      add(n, "setTimeout promise");
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "withResolvers" &&
      isPromiseCtor(n.expression.expression) &&
      isBareWithResolvers(n, timers, timerDecls, fns)
    ) {
      add(n, "Promise.withResolvers timer");
    }
    return undefined;
  });

  return [...byLine.entries()].sort(([x], [y]) => x - y).map(([, h]) => h);
}

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...walk(join(dir, e.name)));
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
    if (isTest(rel)) hits.push(...scanText(readFileSync(file, "utf8"), rel));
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
