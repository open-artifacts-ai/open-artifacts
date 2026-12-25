// Static evaluation of the string-building idioms used in server SQL. Never
// execute code from either revision. Keep a hole for every unknown fragment.
import { dirname, join } from "node:path";
import ts from "typescript";
import {
  CATALOG,
  FRAGMENT,
  fragmentHasWildcard,
  OPAQUE,
  type Query,
  queries,
  sqlIdents,
} from "./migration-sql.ts";

export type File = { path: string; text: string };

export type DrizzleIndex = Map<
  string,
  { table: string; cols: Map<string, string> }
>;

export const literalText = (n: ts.Node): string | null =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
    ? n.text
    : null;

function strip(e: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isNonNullExpression(e) ||
    // The value of an awaited call is what the async function returns.
    ts.isAwaitExpression(e)
  )
    e = e.expression;
  return e;
}

// Parsed once per process: the compiler's own declarations never change.
const libFiles = new Map<string, ts.SourceFile>();

const AMBIENT_TYPES = [
  "apps/server/node_modules/@cloudflare/workers-types/index.d.ts",
  "apps/server/node_modules/@types/node/index.d.ts",
];

// Bind locals, shadowing and imported aliases *within this revision*. The
// compiler host cannot read the working tree, node_modules or the other
// revision. `libs` are the same revision's workspace packages, so a constant
// or helper the server imports from one of them can be followed too.
function declarations(
  files: ts.SourceFile[],
  libs: File[] = [],
  modules?: string,
) {
  const sources = new Map(files.map((f) => [f.fileName, f]));
  const text = new Map(libs.map((f) => [f.path, f.text]));
  const parsed = new Map<string, ts.SourceFile>();
  // The standard library comes from the installed compiler, never from
  // either revision.
  const options: ts.CompilerOptions = {
    noEmit: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    // The standard library types are only worth their cost where installed
    // dependencies are read too (the real check, not the unit tests).
    noLib: modules === undefined,
    lib: modules === undefined ? undefined : ["lib.es2022.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    baseUrl: ".",
    paths: {},
  };
  const libDir = dirname(ts.getDefaultLibFilePath(options));
  const isLib = (name: string) => name.startsWith(`${libDir}/`);
  // Declarations of third-party packages (hono, zod, drizzle...) are read from
  // the installed dependencies, if given: they type values the code gets from
  // them. Never anything else on disk, and never executed.
  const installed = (name: string) =>
    modules !== undefined && /(?:^|\/)node_modules\//.test(name)
      ? join(modules, name)
      : undefined;
  const source = (name: string) => {
    const known =
      sources.get(name) ??
      parsed.get(name) ??
      (isLib(name) ? libFiles.get(name) : undefined);
    if (known) return known;
    const disk = installed(name);
    const body = isLib(name)
      ? ts.sys.readFile(name)
      : disk
        ? ts.sys.readFile(disk)
        : text.get(name);
    if (body === undefined) return;
    const sf = ts.createSourceFile(name, body, ts.ScriptTarget.Latest, true);
    (isLib(name) ? libFiles : parsed).set(name, sf);
    return sf;
  };
  // @oa/<package> and @oa/<package>/<subpath> are workspace sources.
  const paths: Record<string, string[]> = {};
  for (const path of text.keys()) {
    const m = /^packages\/([^/]+)\/src\/(.+)\.ts$/.exec(path);
    if (!m) continue;
    if (m[2] === "index") paths[`@oa/${m[1]}`] = [path];
    else paths[`@oa/${m[1]}/${m[2]}`] = [path];
  }
  options.paths = paths;
  // The ambient types the server is compiled with (D1, Request, process).
  const ambient = AMBIENT_TYPES.filter(
    (name) => modules !== undefined && ts.sys.fileExists(join(modules, name)),
  );
  const program = ts.createProgram([...sources.keys(), ...ambient], options, {
    getSourceFile: source,
    fileExists: (name) => {
      if (sources.has(name) || text.has(name)) return true;
      if (isLib(name)) return ts.sys.fileExists(name);
      const disk = installed(name);
      return !!disk && ts.sys.fileExists(disk);
    },
    directoryExists: (name) => {
      const disk = installed(name);
      return disk ? ts.sys.directoryExists(disk) : true;
    },
    readFile: (name) => {
      const disk = installed(name);
      return disk ? ts.sys.readFile(disk) : source(name)?.text;
    },
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => {},
  });
  const checker = program.getTypeChecker();
  const declaration = (name: ts.Identifier) => {
    const symbol = ts.isShorthandPropertyAssignment(name.parent)
      ? checker.getShorthandAssignmentValueSymbol(name.parent)
      : checker.getSymbolAtLocation(name);
    if (!symbol) return;
    return (
      symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol
    ).valueDeclaration;
  };
  // Everything the program read that is not scanned itself.
  const imported = () =>
    program.getSourceFiles().filter((sf) => !sources.has(sf.fileName));
  return { declaration, checker, imported };
}

type Fn = ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression;
const functionNode = (node: ts.Node | undefined): node is Fn =>
  !!node &&
  (ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node));

function returns(fn: Fn): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(fn.body, walk);
  return out;
}

const containsReturn = (n: ts.Node): boolean => {
  if (ts.isFunctionLike(n) && !ts.isSourceFile(n)) return false;
  if (ts.isReturnStatement(n)) return true;
  return !!ts.forEachChild(n, (c) => (containsReturn(c) ? true : undefined));
};

/** A whole number that `e` is, when its operands are literals or parameters
 * bound to a single number (a map callback's index). */
function whole(
  e0: ts.Expression,
  bound: (id: ts.Identifier) => unknown,
): number | undefined {
  const e = strip(e0);
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isIdentifier(e)) {
    const v = bound(e);
    return Array.isArray(v) && v.length === 1 && /^\d+$/.test(v[0] ?? "")
      ? Number(v[0])
      : undefined;
  }
  if (ts.isBinaryExpression(e)) {
    const l = whole(e.left, bound);
    const r = whole(e.right, bound);
    if (l === undefined || r === undefined) return;
    switch (e.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return l + r;
      case ts.SyntaxKind.MinusToken:
        return l - r;
      case ts.SyntaxKind.AsteriskToken:
        return l * r;
      case ts.SyntaxKind.PercentToken:
        return r ? l % r : undefined;
    }
  }
}

/** Whether a condition on known numbers holds, or undefined if it is unknown. */
function holds(
  e0: ts.Expression,
  bound: (id: ts.Identifier) => unknown,
): boolean | undefined {
  const e = strip(e0);
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (
    ts.isPrefixUnaryExpression(e) &&
    e.operator === ts.SyntaxKind.ExclamationToken
  ) {
    const v = holds(e.operand, bound);
    return v === undefined ? undefined : !v;
  }
  if (!ts.isBinaryExpression(e)) return;
  const op = e.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
    const [l, r] = [holds(e.left, bound), holds(e.right, bound)];
    return l === false || r === false ? false : l && r ? true : undefined;
  }
  if (op === ts.SyntaxKind.BarBarToken) {
    const [l, r] = [holds(e.left, bound), holds(e.right, bound)];
    return l === true || r === true
      ? true
      : l === false && r === false
        ? false
        : undefined;
  }
  const l = whole(e.left, bound);
  const r = whole(e.right, bound);
  if (l === undefined || r === undefined) return;
  switch (op) {
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsToken:
      return l === r;
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsToken:
      return l !== r;
    case ts.SyntaxKind.LessThanToken:
      return l < r;
    case ts.SyntaxKind.LessThanEqualsToken:
      return l <= r;
    case ts.SyntaxKind.GreaterThanToken:
      return l > r;
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return l >= r;
  }
}

/** The return expressions a call can reach. A leading `if (cond) return x;`
 * whose condition is known from the bound arguments (a map callback's index)
 * prunes the other paths. Any shape not understood keeps every return. */
function returnsFor(
  fn: Fn,
  bound: (id: ts.Identifier) => unknown,
): ts.Expression[] {
  if (!fn.body || !ts.isBlock(fn.body)) return returns(fn);
  const out: ts.Expression[] = [];
  for (const st of fn.body.statements) {
    if (ts.isReturnStatement(st)) {
      if (st.expression) out.push(st.expression);
      return out;
    }
    if (ts.isIfStatement(st) && !st.elseStatement) {
      const body = ts.isBlock(st.thenStatement)
        ? [...st.thenStatement.statements]
        : [st.thenStatement];
      const last = body[body.length - 1];
      if (
        !last ||
        !(ts.isReturnStatement(last) || ts.isThrowStatement(last)) ||
        body.slice(0, -1).some(containsReturn)
      )
        return returns(fn);
      const taken = holds(st.expression, bound);
      if (taken === false) continue;
      if (ts.isReturnStatement(last) && last.expression)
        out.push(last.expression);
      if (taken === true) return out;
      continue;
    }
    if (containsReturn(st)) return returns(fn);
  }
  return out;
}

// Alternatives are possible values of *one* string, not successive pieces
// of it. Joining mutually exclusive statements would pool unrelated names.
type Text = string[];
// Keep arguments as expressions until use. A helper may receive a whole
// array, a bound JS value, or a Drizzle fragment with different SQL semantics.
type Params = Map<ts.Declaration, Text | { expr: ts.Expression; ctx: Params }>;
const MAX_VARIANTS = 32;
const MAX_DEPTH = 48;
// What an omitted optional parameter is bound to.
const UNDEFINED: string[] = [""];
const MAX_OBJECT_STEPS = 400;
const MAX_STEPS = 100000;
const SQLISH =
  /\b(select|insert|update|delete|replace|with|values|create|alter|drop|pragma)\b/i;
function concatenate(parts: Text[], separator: Text = [""]): Text {
  let out = [""];
  const add = (choices: Text) => {
    if (out.length * choices.length > MAX_VARIANTS)
      choices = [choices.join(" ")];
    out = [...new Set(out.flatMap((prefix) => choices.map((s) => prefix + s)))];
  };
  parts.forEach((part, i) => {
    if (i) add(separator);
    add(part);
  });
  return out;
}

// A value substituted into a template is one of: false (raw SQL text), true
// (a Drizzle `sql` tag: ordinary values are bound, raw fragments are text) or
// "frag" (a local `{ sql, params }` tag: an object with a `sql` member is
// inlined, every other value is bound).
type Slot = boolean | "frag";

const assignment = (k: ts.SyntaxKind) =>
  k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
const rootIdentifier = (n: ts.Expression): ts.Identifier | undefined => {
  let e = n;
  while (
    ts.isPropertyAccessExpression(e) ||
    ts.isElementAccessExpression(e) ||
    ts.isParenthesizedExpression(e) ||
    ts.isNonNullExpression(e)
  )
    e = e.expression;
  return ts.isIdentifier(e) ? e : undefined;
};

const plus = (n: ts.Node) =>
  ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken;
const method = (n: ts.CallExpression) =>
  ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : "";

export function sqlScanner(
  files: ts.SourceFile[],
  drizzle: DrizzleIndex,
  libs: File[] = [],
  modules?: string,
) {
  const { declaration, checker, imported } = declarations(files, libs, modules);
  const initializer = (id: ts.Identifier) => {
    const d = declaration(id);
    return d && ts.isVariableDeclaration(d) && d.initializer
      ? strip(d.initializer)
      : d;
  };
  const resolveFunction = (id: ts.Identifier) => {
    let node = initializer(id);
    for (let i = 0; node && ts.isIdentifier(node) && i < MAX_DEPTH; i++) {
      node = initializer(node);
    }
    if (!functionNode(node) && !node) return;
    // `const { f } = await import("./x.js")`: the function it imports.
    const d = declaration(id);
    if (
      !functionNode(node) &&
      d &&
      ts.isBindingElement(d) &&
      ts.isIdentifier(d.name)
    ) {
      const target = checker.getTypeAtLocation(id).symbol?.valueDeclaration;
      if (target && functionNode(target) && target.body) return target;
      if (
        target &&
        ts.isVariableDeclaration(target) &&
        target.initializer &&
        functionNode(strip(target.initializer))
      )
        return strip(target.initializer) as Fn;
    }
    return functionNode(node) && node.body ? node : undefined;
  };
  const tableFor = (id: ts.Identifier) => {
    const d = declaration(id);
    if (!d) return drizzle.get(id.text);
    if (
      ts.isVariableDeclaration(d) &&
      ts.isIdentifier(d.name) &&
      d.initializer &&
      ts.isCallExpression(d.initializer) &&
      ts.isIdentifier(d.initializer.expression) &&
      d.initializer.expression.text === "sqliteTable"
    )
      return drizzle.get(d.name.text);
  };

  // Schema-driven copies enumerate tables and project live column names
  // from pragma_table_info. A caller-supplied projection still needs to
  // fail closed, even when the table came from the catalog.
  function columnInfo(e: ts.Expression, depth = 0): boolean {
    if (depth > MAX_DEPTH) return false;
    const from = (x: ts.Expression) => columnInfo(x, depth + 1);
    if (ts.isIdentifier(e)) {
      const init = initializer(e);
      return !!init && ts.isExpression(init) && from(init);
    }
    if (ts.isConditionalExpression(e))
      return [e.whenTrue, e.whenFalse].every(
        (x) => /^_?rowid_?$/i.test(literalText(x) ?? "") || from(x),
      );
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression))
      return false;
    if (method(e) === "exec" && e.arguments[0])
      return /^\s*select\s+name\b(?:\s*,\s*\w+)*\s+from\s+pragma_table_x?info\b/i.test(
        literalText(e.arguments[0]) ?? "",
      );
    return (
      ["toArray", "map", "filter", "sort", "join"].includes(method(e)) &&
      from(e.expression.expression)
    );
  }

  // Follow a map that preserves { name } and iteration over its result.
  function catalogRows(e: ts.Expression, field: string, depth = 0): boolean {
    if (depth > 8) return false;
    const from = (x: ts.Expression) => catalogRows(x, field, depth + 1);
    if (ts.isIdentifier(e)) {
      const init = initializer(e);
      return !!init && ts.isExpression(init) && from(init);
    }
    if (!ts.isCallExpression(e)) return false;
    if (ts.isIdentifier(e.expression)) {
      const fn = resolveFunction(e.expression);
      const rows = fn ? returns(fn) : [];
      return rows.length > 0 && rows.every(from);
    }
    if (!ts.isPropertyAccessExpression(e.expression)) return false;
    const receiver = e.expression.expression;
    const arg = e.arguments[0];
    if (method(e) === "exec" && arg)
      return (
        field === "name" &&
        /^\s*select\s+name\b(?:\s*,\s*\w+)*\s+from\s+pragma_table_list\b/i.test(
          literalText(arg) ?? "",
        )
      );
    if (method(e) === "map" && functionNode(arg)) {
      const param = arg.parameters[0]?.name;
      if (
        !param ||
        !ts.isObjectBindingPattern(param) ||
        !param.elements.some(
          (p) => !p.propertyName && p.name.getText() === "name",
        )
      )
        return false;
      const rows = returns(arg);
      return (
        rows.length > 0 &&
        rows.every((row) => {
          const obj = strip(row);
          return (
            ts.isObjectLiteralExpression(obj) &&
            obj.properties.some((p) => {
              if (p.name?.getText() !== field) return false;
              if (field === "name") return ts.isShorthandPropertyAssignment(p);
              if (ts.isShorthandPropertyAssignment(p))
                return columnInfo(p.name);
              return ts.isPropertyAssignment(p) && columnInfo(p.initializer);
            })
          );
        }) &&
        catalogRows(receiver, "name", depth + 1)
      );
    }
    return ["toArray", "entries"].includes(method(e)) && from(receiver);
  }

  function catalogValue(d: ts.Declaration): boolean {
    if (!ts.isBindingElement(d)) return false;
    const field = (d.propertyName ?? d.name).getText();
    let owner = d.parent.parent;
    if (ts.isBindingElement(owner)) owner = owner.parent.parent;
    if (
      ts.isVariableDeclaration(owner) &&
      ts.isForOfStatement(owner.parent.parent)
    )
      return catalogRows(owner.parent.parent.expression, field);
    if (!ts.isParameter(owner)) return false;
    const call = owner.parent.parent;
    return (
      ts.isCallExpression(call) &&
      method(call) === "map" &&
      ts.isPropertyAccessExpression(call.expression) &&
      catalogRows(call.expression.expression, field)
    );
  }
  // Only fold mutations of the same symbol that precede the use. In
  // particular a const array may acquire more columns after its initializer.
  const writes = new Map<ts.Declaration, ts.Expression[]>();
  const calls = new Map<Fn, ts.CallExpression[]>();
  // An object whose members are reassigned or deleted is not a constant.
  const mutated = new Set<ts.Declaration>();
  const joinedArrays = new Set<ts.ArrayLiteralExpression>();
  // Identifiers that are not the callee of a call or a declaration's name.
  const references: ts.Identifier[] = [];
  const boundCalls = new Map<string, ts.CallExpression[]>();
  /** A name bound by destructuring `await import(...)`. */
  function fromDynamicImport(b: ts.BindingElement): boolean {
    const decl = ts.findAncestor(b, ts.isVariableDeclaration);
    let init = decl?.initializer && strip(decl.initializer);
    while (init && ts.isAwaitExpression(init)) init = strip(init.expression);
    return (
      !!init &&
      ts.isCallExpression(init) &&
      init.expression.kind === ts.SyntaxKind.ImportKeyword
    );
  }
  // Calls of `x.name(...)`, and the uses of `name` as a value, by member name.
  const members = new Map<
    string,
    { calls: ts.CallExpression[]; others: number }
  >();
  const exportedAs = new Map<ts.Declaration, Set<string>>();
  // Files whose module namespace object is held as a value (via `import * as`,
  // `export * as`, or non-destructured dynamic `import(...)`), plus re-export
  // edges so bracket lookups on a namespace fail closed for every symbol it
  // exposes without poisoning unrelated modules that are only named-imported.
  const namespaceImported = new Set<ts.SourceFile>();
  const reexports = new Map<ts.SourceFile, Set<ts.SourceFile>>();
  let anyDynamicImport = false;
  const moduleSourceFile = (spec: ts.Expression): ts.SourceFile | undefined => {
    const sym = checker.getSymbolAtLocation(spec);
    return (
      sym?.valueDeclaration?.getSourceFile() ??
      sym?.declarations?.[0]?.getSourceFile()
    );
  };
  const noteExport = (d: ts.Declaration, name: string) => {
    const set = exportedAs.get(d) ?? new Set<string>();
    set.add(name);
    exportedAs.set(d, set);
  };
  const hasExport = (n: ts.Node) =>
    ts.canHaveModifiers(n) &&
    !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hasDefault = (n: ts.Node) =>
    ts.canHaveModifiers(n) &&
    !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  const noteMember = (name: string, call?: ts.CallExpression) => {
    const rec = members.get(name) ?? { calls: [], others: 0 };
    if (call) rec.calls.push(call);
    else rec.others++;
    members.set(name, rec);
  };
  const mayBeCallable = (t: ts.Type): boolean =>
    !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) ||
    t.getCallSignatures().length > 0 ||
    t.symbol?.name === "Function" ||
    (t.isUnion() && t.types.some(mayBeCallable)) ||
    (t.isIntersection() && t.types.some(mayBeCallable));
  const collect = (n: ts.Node): void => {
    if (
      ts.isImportDeclaration(n) &&
      n.importClause?.namedBindings &&
      ts.isNamespaceImport(n.importClause.namedBindings)
    ) {
      const target = moduleSourceFile(n.moduleSpecifier);
      if (target) namespaceImported.add(target);
      else if (
        ts.isStringLiteral(n.moduleSpecifier) &&
        n.moduleSpecifier.text.startsWith(".")
      )
        anyDynamicImport = true;
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
      const target = moduleSourceFile(n.moduleSpecifier);
      if (target) {
        if (n.exportClause && ts.isNamespaceExport(n.exportClause))
          namespaceImported.add(target);
        const set = reexports.get(n.getSourceFile()) ?? new Set();
        set.add(target);
        reexports.set(n.getSourceFile(), set);
      }
    }
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const spec = n.arguments[0];
      const lit = spec && literalText(strip(spec));
      if (lit === null) {
        anyDynamicImport = true;
      } else {
        // Walk past `await` and parens to see if the module object escapes
        // beyond named destructuring or direct `.prop` access.
        let top: ts.Node = n;
        while (
          ts.isAwaitExpression(top.parent) ||
          ts.isParenthesizedExpression(top.parent)
        )
          top = top.parent;
        const onlyNamed =
          (ts.isPropertyAccessExpression(top.parent) &&
            top.parent.expression === top) ||
          (ts.isVariableDeclaration(top.parent) &&
            top.parent.initializer === top &&
            ts.isObjectBindingPattern(top.parent.name));
        if (!onlyNamed) {
          const target = moduleSourceFile(strip(spec));
          if (target) namespaceImported.add(target);
          else if (lit.startsWith(".")) anyDynamicImport = true;
        }
      }
    }
    if (ts.isFunctionDeclaration(n) && hasExport(n)) {
      if (n.name) noteExport(n, n.name.text);
      if (hasDefault(n)) noteExport(n, "default");
    }
    if (ts.isVariableStatement(n) && hasExport(n)) {
      for (const decl of n.declarationList.declarations)
        if (ts.isIdentifier(decl.name)) noteExport(decl, decl.name.text);
    }
    if (ts.isExportSpecifier(n)) {
      if (!n.isTypeOnly && !n.parent.parent.isTypeOnly) {
        if (!ts.isIdentifier(n.name)) {
          // String-literal export name (`export { fn as "x" }`): fail closed.
          anyDynamicImport = true;
          noteMember("*");
        } else {
          const ref = n.propertyName ?? n.name;
          let target: ts.Declaration | undefined;
          const sym = checker.getSymbolAtLocation(n.name);
          if (sym) {
            const resolved =
              sym.flags & ts.SymbolFlags.Alias
                ? checker.getAliasedSymbol(sym)
                : sym;
            target = resolved.valueDeclaration;
          }
          if (!target && ts.isIdentifier(ref)) target = declaration(ref);
          if (target) noteExport(target, n.name.text);
        }
      }
    }
    if (ts.isExportAssignment(n) && ts.isIdentifier(n.expression)) {
      const d = declaration(n.expression);
      if (d) noteExport(d, "default");
    }
    if (ts.isPropertyAccessExpression(n))
      ts.isCallExpression(n.parent) && n.parent.expression === n
        ? noteMember(n.name.text, n.parent)
        : noteMember(n.name.text);
    if (ts.isBindingElement(n) && !fromDynamicImport(n))
      noteMember((n.propertyName ?? n.name).getText());
    if (ts.isElementAccessExpression(n)) {
      const isCall = ts.isCallExpression(n.parent) && n.parent.expression === n;
      const key = literalText(strip(n.argumentExpression));
      if (key !== null) {
        if (isCall) noteMember(key, n.parent as ts.CallExpression);
        else noteMember(key);
      } else if (isCall) {
        noteMember("*");
      } else {
        const isLhs =
          (ts.isBinaryExpression(n.parent) &&
            assignment(n.parent.operatorToken.kind) &&
            n.parent.left === n) ||
          ts.isDeleteExpression(n.parent);
        const keyType = checker.getTypeAtLocation(n.argumentExpression);
        const isNumericKey =
          ts.isNumericLiteral(strip(n.argumentExpression)) ||
          (!!(keyType.flags & ts.TypeFlags.NumberLike) &&
            !(keyType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)));
        if (
          !isLhs &&
          !isNumericKey &&
          mayBeCallable(checker.getTypeAtLocation(n))
        )
          noteMember("*");
      }
    }
    if (
      ts.isIdentifier(n) &&
      !(ts.isCallExpression(n.parent) && n.parent.expression === n) &&
      !(ts.isTaggedTemplateExpression(n.parent) && n.parent.tag === n) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) &&
      !ts.isImportSpecifier(n.parent) &&
      !ts.isExportSpecifier(n.parent) &&
      !ts.isBindingElement(n.parent) &&
      !(
        (ts.isFunctionDeclaration(n.parent) ||
          ts.isVariableDeclaration(n.parent) ||
          ts.isParameter(n.parent)) &&
        n.parent.name === n
      ) &&
      !ts.findAncestor(n, ts.isTypeNode)
    )
      references.push(n);
    const mutate = (target: ts.Expression) => {
      const id = rootIdentifier(target);
      const d = id && declaration(id);
      if (d) mutated.add(d);
    };
    if (
      ts.isBinaryExpression(n) &&
      assignment(n.operatorToken.kind) &&
      !ts.isIdentifier(n.left)
    )
      mutate(n.left);
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken ||
        n.operator === ts.SyntaxKind.MinusMinusToken)
    )
      mutate(n.operand);
    if (ts.isDeleteExpression(n)) mutate(n.expression);
    if (
      ts.isCallExpression(n) &&
      n.arguments[0] &&
      /^(?:Object\.(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\.(?:set|defineProperty|deleteProperty))$/.test(
        n.expression.getText(),
      )
    )
      mutate(n.arguments[0]);
    const write = (
      id: ts.Identifier,
      parts: readonly ts.Expression[],
      array = false,
      depth = 0,
    ): void => {
      const d = declaration(id);
      if (!d) return;
      // An array alias shares the original storage. A string copy does not.
      if (
        array &&
        depth < MAX_DEPTH &&
        ts.isVariableDeclaration(d) &&
        d.initializer &&
        ts.isIdentifier(d.initializer)
      ) {
        write(d.initializer, parts, true, depth + 1);
        return;
      }
      const previous = writes.get(d) ?? [];
      previous.push(...parts);
      writes.set(d, previous);
    };
    if (ts.isCallExpression(n)) {
      if (ts.isPropertyAccessExpression(n.expression) && method(n) === "join") {
        const receiver = strip(n.expression.expression);
        const parts = ts.isIdentifier(receiver)
          ? initializer(receiver)
          : receiver;
        if (parts && ts.isArrayLiteralExpression(parts))
          joinedArrays.add(parts);
      }
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        method(n) === "push" &&
        ts.isIdentifier(n.expression.expression)
      )
        write(n.expression.expression, n.arguments, true);
      if (ts.isIdentifier(n.expression)) {
        const fn = resolveFunction(n.expression);
        if (fn) {
          const uses = calls.get(fn) ?? [];
          uses.push(n);
          calls.set(fn, uses);
        }
        // `const { f } = await import("./x.js"); f(...)`
        const d = declaration(n.expression);
        if (d && ts.isBindingElement(d) && fromDynamicImport(d)) {
          const key = (d.propertyName ?? d.name).getText();
          boundCalls.set(key, [...(boundCalls.get(key) ?? []), n]);
        }
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      ts.isIdentifier(n.left) &&
      (n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    )
      write(n.left, [n.right]);
    if (
      ts.isBinaryExpression(n) &&
      ts.isElementAccessExpression(n.left) &&
      ts.isIdentifier(n.left.expression) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken
    )
      write(n.left.expression, [n.right], true);
    ts.forEachChild(n, collect);
  };
  for (const sf of [...files, ...imported()]) collect(sf);
  // Propagate namespace imports across re-export chains (`export { ... } from`,
  // `export * from`) so bracket access on a barrel reaches the defining module.
  const queue = [...namespaceImported];
  while (queue.length) {
    const cur = queue.pop() as ts.SourceFile;
    for (const next of reexports.get(cur) ?? []) {
      if (!namespaceImported.has(next)) {
        namespaceImported.add(next);
        queue.push(next);
      }
    }
  }
  // A function used as a value (a callback, an alias) can be called with
  // arguments no call site shows.
  const escapes = new Set<Fn>();
  for (const id of references) {
    // A plain unexported, un-reassigned alias `const pick = build` does not
    // escape `build`; any non-call use of `pick` resolves to `build` here.
    if (
      ts.isVariableDeclaration(id.parent) &&
      id.parent.initializer === id &&
      ts.isIdentifier(id.parent.name) &&
      !writes.has(id.parent) &&
      !exportedAs.has(id.parent)
    )
      continue;
    const fn = resolveFunction(id);
    if (fn) escapes.add(fn);
    const d = declaration(id);
    if (d && ts.isBindingElement(d) && fromDynamicImport(d))
      noteMember((d.propertyName ?? d.name).getText());
  }

  const updates = (
    id: ts.Identifier,
    assignments: boolean,
    at: ts.Node = id,
  ) => {
    const d = declaration(id);
    if (!d) return [];
    return (
      writes.get(d)?.filter((a) => {
        const assignment =
          ts.isBinaryExpression(a.parent) &&
          a.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        return (
          assignment === assignments &&
          (a.getSourceFile() !== at.getSourceFile() || a.end <= at.pos)
        );
      }) ?? []
    );
  };

  let unknown: string[] = [];
  let objectSteps = 0;
  let steps = 0;
  // A function being expanded is never expanded again inside itself.
  const active = new Set<Fn>();
  // Limit the product of independent choices *before* concatenation. Beyond
  // this budget retain both branches' names, as in the conservative fallback.
  let variants = 1;
  const alternatives = (values: Text): Text => {
    const distinct = [...new Set(values)];
    if (variants * distinct.length > MAX_VARIANTS) return [distinct.join(" ")];
    variants *= distinct.length;
    return distinct;
  };
  const hole = (n: ts.Node): Text => {
    const i = unknown.push(n.getText().replace(/\s+/g, " ").slice(0, 60)) - 1;
    return [`${OPAQUE}${i}${OPAQUE}`];
  };

  // What a value can be, from its declared type and a few global builtins.
  // A number or boolean can never name a column, and a string (or number)
  // substituted into a `{ sql, params }` tag is bound, not spliced.
  const BUILTIN_NUMBER =
    /^(?:Date\.now|Math\.\w+|Number|parseInt|parseFloat|Boolean|Number\.\w+|Array\.isArray)$/;
  const BUILTIN_STRING =
    /^(?:JSON\.stringify|String|encodeURIComponent|crypto\.randomUUID)$/;
  type Kind = "number" | "string" | null;
  const join = (kinds: Kind[]): Kind =>
    kinds.some((k) => k === null)
      ? null
      : kinds.includes("string")
        ? "string"
        : "number";
  const ofType = (t: ts.Type): Kind =>
    t.isUnion()
      ? join(t.types.map(ofType))
      : t.flags &
          (ts.TypeFlags.NumberLike |
            ts.TypeFlags.BooleanLike |
            ts.TypeFlags.BigIntLike |
            ts.TypeFlags.Null |
            ts.TypeFlags.Undefined |
            ts.TypeFlags.Void)
        ? "number"
        : t.flags & ts.TypeFlags.StringLike
          ? "string"
          : null;
  function kindOf(e0: ts.Expression, depth = 0): Kind {
    const e = strip(e0);
    if (depth > MAX_DEPTH) return null;
    const next = (x: ts.Expression) => kindOf(x, depth + 1);
    if (ts.isStringLiteralLike(e) || ts.isTemplateExpression(e))
      return "string";
    if (ts.isNumericLiteral(e) || ts.isBigIntLiteral(e)) return "number";
    if (
      e.kind === ts.SyntaxKind.TrueKeyword ||
      e.kind === ts.SyntaxKind.FalseKeyword ||
      e.kind === ts.SyntaxKind.NullKeyword
    )
      return "number";
    if (ts.isPrefixUnaryExpression(e))
      return e.operator === ts.SyntaxKind.ExclamationToken ||
        e.operator === ts.SyntaxKind.MinusToken ||
        e.operator === ts.SyntaxKind.PlusToken
        ? "number"
        : null;
    if (ts.isTypeOfExpression(e)) return "string";
    if (ts.isPropertyAccessExpression(e) && e.name.text === "length")
      return "number";
    if (ts.isConditionalExpression(e))
      return join([next(e.whenTrue), next(e.whenFalse)]);
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken)
        return join([next(e.left), next(e.right)]);
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      )
        return join([next(e.left), next(e.right)]);
      if (op === ts.SyntaxKind.AmpersandAmpersandToken)
        return join([next(e.left), next(e.right)]);
      if (op !== ts.SyntaxKind.CommaToken && !assignment(op)) return "number";
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const name = e.expression.name.text;
      const text = next(e.expression.expression) === "string";
      if (
        text &&
        /^(?:trim|trimStart|trimEnd|toLowerCase|toUpperCase|slice|substring|substr|replace|replaceAll|padStart|padEnd|repeat|normalize|concat|toString|charAt|at)$/.test(
          name,
        )
      )
        return "string";
      if (
        text &&
        /^(?:indexOf|lastIndexOf|charCodeAt|localeCompare|startsWith|endsWith|includes|search)$/.test(
          name,
        )
      )
        return "number";
    }
    if (ts.isCallExpression(e)) {
      const callee = e.expression.getText();
      const global =
        !ts.isIdentifier(e.expression) || !declaration(e.expression);
      const root = rootIdentifier(e.expression);
      if (
        global &&
        (!root || !declaration(root)) &&
        BUILTIN_NUMBER.test(callee)
      )
        return "number";
      if (
        global &&
        (!root || !declaration(root)) &&
        BUILTIN_STRING.test(callee)
      )
        return "string";
    }
    return ofType(checker.getTypeAtLocation(e));
  }

  /** A function that tags templates as `(strings, ...values) => ({ sql, params })`,
   * inlining a value that has a `sql` member and binding the rest, without
   * injecting hardcoded SQL literals inside its own body. */
  const fragTags = new Map<Fn, boolean>();
  function tagBodyOnlyPlaceholders(body: ts.ConciseBody): boolean {
    let ok = true;
    const walk = (n: ts.Node): void => {
      if (!ok) return;
      if (ts.isTemplateExpression(n)) {
        ok = false;
        return;
      }
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
        const parent = n.parent;
        const isGuardCheck =
          ts.isBinaryExpression(parent) &&
          (parent.operatorToken.kind === ts.SyntaxKind.InKeyword ||
            ts.isTypeOfExpression(parent.left) ||
            ts.isTypeOfExpression(parent.right));
        if (!isGuardCheck && !/^[\s?]*$/.test(n.text)) {
          ok = false;
          return;
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(body);
    return ok;
  }
  function isFragTagFn(fn: Fn): boolean {
    let hit = fragTags.get(fn);
    if (hit === undefined) {
      const rets = returns(fn);
      hit =
        !!fn.body &&
        fn.parameters[0]?.type?.getText() === "TemplateStringsArray" &&
        fn.parameters.some((p) => p.dotDotDotToken) &&
        rets.length > 0 &&
        rets.every((r) => {
          const o = strip(r);
          const names = ts.isObjectLiteralExpression(o)
            ? o.properties.map((p) => p.name?.getText())
            : [];
          return names.includes("sql") && names.includes("params");
        }) &&
        tagBodyOnlyPlaceholders(fn.body);
      fragTags.set(fn, hit);
    }
    return hit;
  }
  function isFragTag(tag: ts.Expression): boolean {
    const t = strip(tag);
    if (!ts.isIdentifier(t)) return false;
    const fn = resolveFunction(t);
    return !!fn && isFragTagFn(fn);
  }

  type Obj =
    | { kind: "object"; node: ts.ObjectLiteralExpression; ctx: Params }
    | { kind: "frag"; node: ts.TaggedTemplateExpression; ctx: Params }
    // dialect.sqlToQuery(x): Drizzle's own `{ sql, params }` for a Drizzle SQL.
    | { kind: "compiled"; node: ts.Expression; ctx: Params }
    // [sql, params]: a tuple read by destructuring.
    | { kind: "array"; node: ts.ArrayLiteralExpression; ctx: Params };

  // An unbound parameter is whatever its function's call sites pass.
  const resolving = new Set<ts.Declaration>();
  const reading = new Set<ts.Declaration>();
  let perCall: Fn | undefined;
  /** Every call that can reach `fn`, or null when one could be missed. A
   * function stored as `{ name: (x) => ... }` is called as `.name(...)`; an
   * exported function can also be reached as a member of its module. */
  function usesOf(fn: Fn): ts.CallExpression[] | null {
    if (ts.isPropertyAssignment(fn.parent)) {
      const slot = fn.parent.name.getText();
      const known = members.get(slot);
      if (!known || known.others || members.get("*")?.others) return null;
      return known.calls;
    }
    const direct = [...(calls.get(fn) ?? [])];
    const decl = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn;
    const names = exportedAs.get(decl);
    if (names) {
      if (
        (anyDynamicImport || namespaceImported.has(fn.getSourceFile())) &&
        members.get("*")?.others
      )
        return null;
      // A facade calls the `name` it implements: not a use of itself.
      const outside = (c: ts.CallExpression) =>
        !ts.findAncestor(c, (a) => a === fn);
      for (const name of names) {
        const viaModule = members.get(name);
        if (viaModule?.others) return null;
        direct.push(
          ...(viaModule?.calls ?? []).filter(outside),
          ...(boundCalls.get(name) ?? []).filter(outside),
        );
      }
    }
    return direct;
  }
  /** What `call` passes at `index`; follows `...args` forwarded from a rest
   * parameter to that function's own callers. */
  function argAt(
    call: ts.CallExpression,
    index: number,
    depth = 0,
  ): { exprs: ts.Expression[]; omitted: boolean } | null {
    let position = 0;
    for (const a of call.arguments) {
      if (ts.isSpreadElement(a)) {
        const x = strip(a.expression);
        const d = ts.isIdentifier(x) ? declaration(x) : undefined;
        if (!d || !ts.isParameter(d) || !d.dotDotDotToken || depth > 4)
          return null;
        const outer = d.parent;
        if (!functionNode(outer) || escapes.has(outer)) return null;
        const outerUses = usesOf(outer);
        if (!outerUses?.length) return null;
        const k = outer.parameters.indexOf(d) + (index - position);
        const exprs: ts.Expression[] = [];
        let omitted = false;
        for (const u of outerUses) {
          const r = argAt(u, k, depth + 1);
          if (!r) return null;
          exprs.push(...r.exprs);
          omitted ||= r.omitted;
        }
        return { exprs, omitted };
      }
      if (position === index) return { exprs: [a], omitted: false };
      position++;
    }
    return { exprs: [], omitted: true };
  }
  function callArgs(d: ts.Declaration | undefined): {
    args: ts.Expression[];
    omitted: boolean;
    fallback?: ts.Expression;
  } | null {
    if (!d || !ts.isParameter(d) || d.dotDotDotToken || writes.has(d))
      return null;
    const fn = d.parent;
    // The function whose statement is being read generically is read once
    // per call (with its arguments) instead.
    if (!functionNode(fn)) return null;
    if (fn === perCall) return null;
    if (escapes.has(fn)) return null;
    if (resolving.has(d)) return null;
    const uses = usesOf(fn);
    if (!uses?.length) return null;
    const index = fn.parameters.indexOf(d);
    const args: ts.Expression[] = [];
    let omitted = false;
    for (const call of uses) {
      const r = argAt(call, index);
      if (!r) return null;
      args.push(...r.exprs);
      omitted ||= r.omitted;
    }
    if (omitted && !d.questionToken && !d.initializer) return null;
    return { args, omitted, fallback: d.initializer };
  }

  /** The expression a plain object literal gives its member, with the
   * context to evaluate it in; undefined when the member is absent, and null
   * when it is unknown (a spread of something unknown could supply it). A
   * spread of known objects supplies only the members they have. */
  function member(
    node: ts.ObjectLiteralExpression,
    name: string,
    ctx: Params,
    depth = 0,
  ): { expr: ts.Expression; ctx: Params } | undefined | null {
    let found: { expr: ts.Expression; ctx: Params } | undefined;
    for (const p of node.properties) {
      if (ts.isSpreadAssignment(p)) {
        const spread =
          depth < MAX_DEPTH && objects(p.expression, ctx, depth + 1);
        if (!spread) return null;
        for (const o of spread) {
          if (o.kind !== "object") return null;
          const inner = member(o.node, name, o.ctx, depth + 1);
          if (inner === null) return null;
          if (inner) found = inner;
        }
        continue;
      }
      if (p.name?.getText().replace(/^["']|["']$/g, "") !== name) continue;
      if (ts.isPropertyAssignment(p)) found = { expr: p.initializer, ctx };
      else if (ts.isShorthandPropertyAssignment(p))
        found = { expr: p.name, ctx };
      else return null;
    }
    return found;
  }

  /** Every object literal (or `{ sql, params }` template) an expression can
   * be, or null when any possibility is unknown. */
  // Memoized per statement: nested guards would otherwise be re-explored
  // once per alternative of every enclosing guard.
  let objectCache = new Map<ts.Node, Map<Params, Obj[] | null>>();
  let memberCache = new Map<ts.Node, Map<Params, Map<Slot, Text>>>();
  function objects(e0: ts.Expression, ctx: Params, depth = 0): Obj[] | null {
    const byCtx = objectCache.get(e0) ?? new Map<Params, Obj[] | null>();
    objectCache.set(e0, byCtx);
    if (byCtx.has(ctx)) return byCtx.get(ctx) ?? null;
    byCtx.set(ctx, null);
    const found = resolveObjects(e0, ctx, depth);
    byCtx.set(ctx, found);
    return found;
  }
  function resolveObjects(
    e0: ts.Expression,
    ctx: Params,
    depth: number,
  ): Obj[] | null {
    const e = strip(e0);
    // Fail closed (an unknown object) rather than explore without limit.
    if (depth > MAX_DEPTH || ++objectSteps > MAX_OBJECT_STEPS) return null;
    if (ts.isObjectLiteralExpression(e))
      return [{ kind: "object", node: e, ctx }];
    if (ts.isArrayLiteralExpression(e))
      return [{ kind: "array", node: e, ctx }];
    if (ts.isTaggedTemplateExpression(e))
      return isFragTag(e.tag) ? [{ kind: "frag", node: e, ctx }] : null;
    const all = (xs: ts.Expression[], c: Params) => {
      const out: Obj[] = [];
      for (const x of xs) {
        const found = objects(x, c, depth + 1);
        if (!found) return null;
        out.push(...found);
      }
      return out;
    };
    if (ts.isConditionalExpression(e))
      return all([e.whenTrue, e.whenFalse], ctx);
    // null and undefined are no object; `a && b` is b or a falsy value.
    if (
      e.kind === ts.SyntaxKind.NullKeyword ||
      ts.isVoidExpression(e) ||
      (ts.isIdentifier(e) && e.text === "undefined" && !declaration(e))
    )
      return [];
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken)
        return all([e.right], ctx);
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      )
        return all([e.left, e.right], ctx);
    }
    if (
      ts.isCallExpression(e) &&
      method(e) === "sqlToQuery" &&
      e.arguments.length === 1
    )
      return [{ kind: "compiled", node: e.arguments[0], ctx }];
    if (ts.isIdentifier(e)) {
      const d = declaration(e);
      const bound = d && ctx.get(d);
      if (bound === UNDEFINED) return [];
      if (bound)
        return Array.isArray(bound)
          ? null
          : objects(bound.expr, bound.ctx, depth + 1);
      const supplied = callArgs(d);
      if (supplied && d) {
        resolving.add(d);
        try {
          const out: Obj[] = [];
          const all =
            supplied.fallback && supplied.omitted
              ? [...supplied.args, supplied.fallback]
              : supplied.args;
          for (const a of all) {
            const found = objects(a, new Map(), depth + 1);
            if (!found) return null;
            out.push(...found);
          }
          return out;
        } finally {
          resolving.delete(d);
        }
      }
      // A variable is what it starts as and what is assigned to it (a `let`
      // set in a try block); appended or element writes make it unknown.
      if (
        !d ||
        !ts.isVariableDeclaration(d) ||
        mutated.has(d) ||
        updates(e, false).length
      )
        return null;
      // A variable assigned from itself (`cas = { before: cas.before + x }`)
      // adds only what the assignments themselves say.
      if (reading.has(d)) return [];
      const init = initializer(e);
      const sources = [
        ...(init && ts.isExpression(init) ? [init] : []),
        ...updates(e, true),
      ];
      if (!sources.length) return null;
      reading.add(d);
      try {
        return all(sources, ctx);
      } finally {
        reading.delete(d);
      }
    }
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      const fn = resolveFunction(e.expression);
      const results = fn ? returns(fn) : [];
      if (!fn || !results.length || active.has(fn)) return null;
      active.add(fn);
      try {
        return all(results, bind(fn, e.arguments, ctx));
      } finally {
        active.delete(fn);
      }
    }
    if (
      ts.isElementAccessExpression(e) &&
      ts.isNumericLiteral(e.argumentExpression)
    ) {
      const base = objects(e.expression, ctx, depth + 1);
      if (!base) return null;
      const out: Obj[] = [];
      for (const o of base) {
        if (o.kind !== "array") return null;
        const k = Number(e.argumentExpression.text);
        if (o.node.elements.slice(0, k + 1).some(ts.isSpreadElement))
          return null;
        const el = o.node.elements[k];
        if (!el) continue;
        const found = objects(el, o.ctx, depth + 1);
        if (!found) return null;
        out.push(...found);
      }
      return out;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const base = objects(e.expression, ctx, depth + 1);
      if (!base) return null;
      const out: Obj[] = [];
      for (const o of base) {
        const x =
          o.kind === "object" ? member(o.node, e.name.text, o.ctx) : null;
        if (x === null) return null;
        if (x === undefined) continue; // absent: undefined, no object
        const found = objects(x.expr, x.ctx, depth + 1);
        if (!found) return null;
        out.push(...found);
      }
      return out;
    }
    return null;
  }

  /** A value no fragment can be, by its declared type: a primitive, or an
   * object type with known members, none of them `sql`. */
  function valueType(t: ts.Type): boolean {
    if (ofType(t) !== null) return true;
    if (t.isUnion()) return t.types.every(valueType);
    if (t.flags & ts.TypeFlags.Never) return true;
    if (!(t.flags & ts.TypeFlags.Object)) return false;
    if (checker.getIndexInfosOfType(t).length) return false;
    const props = checker.getPropertiesOfType(t);
    return props.length > 0 && !props.some((p) => p.name === "sql");
  }
  /** Each element an array expression can have, with the context to read it
   * in (spreads, pushes and assignments included); null if any is unknown. */
  function elementItems(
    x: ts.Expression,
    ctx: Params,
    depth = 0,
  ): { expr: ts.Expression; ctx: Params }[] | null {
    const e = strip(x);
    if (depth > MAX_DEPTH) return null;
    const next = (y: ts.Expression, c = ctx) => elementItems(y, c, depth + 1);
    const both = (xs: ts.Expression[]) => {
      const out: { expr: ts.Expression; ctx: Params }[] = [];
      for (const y of xs) {
        const r = next(y);
        if (!r) return null;
        out.push(...r);
      }
      return out;
    };
    if (ts.isArrayLiteralExpression(e)) {
      const out: { expr: ts.Expression; ctx: Params }[] = [];
      for (const el of e.elements) {
        if (ts.isSpreadElement(el)) {
          const r = next(el.expression);
          if (!r) return null;
          out.push(...r);
        } else out.push({ expr: el, ctx });
      }
      return out;
    }
    if (ts.isConditionalExpression(e)) return both([e.whenTrue, e.whenFalse]);
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      )
        return both([e.left, e.right]);
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return both([e.right]);
    }
    if (e.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(e))
      return [];
    if (ts.isIdentifier(e)) {
      const d = declaration(e);
      const bound = d && ctx.get(d);
      if (bound === UNDEFINED) return [];
      if (bound)
        return Array.isArray(bound) ? null : next(bound.expr, bound.ctx);
      const supplied = callArgs(d);
      if (supplied && d) {
        resolving.add(d);
        try {
          const all =
            supplied.fallback && supplied.omitted
              ? [...supplied.args, supplied.fallback]
              : supplied.args;
          const out: { expr: ts.Expression; ctx: Params }[] = [];
          for (const a of all) {
            const r = elementItems(a, new Map(), depth + 1);
            if (!r) return null;
            out.push(...r);
          }
          return out;
        } finally {
          resolving.delete(d);
        }
      }
      if (!d || !ts.isVariableDeclaration(d) || mutated.has(d)) return null;
      const init = initializer(e);
      const sources = [
        ...(init && ts.isExpression(init) ? [init] : []),
        ...updates(e, true),
      ];
      const out: { expr: ts.Expression; ctx: Params }[] = [];
      for (const y of sources) {
        const r = next(y);
        if (!r) return null;
        out.push(...r);
      }
      // `list.push(a, b)` adds the arguments themselves.
      for (const pushed of updates(e, false)) out.push({ expr: pushed, ctx });
      return out;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const owners = objects(e.expression, ctx, depth + 1);
      if (!owners) return null;
      const out: { expr: ts.Expression; ctx: Params }[] = [];
      for (const o of owners) {
        const m =
          o.kind === "object" ? member(o.node, e.name.text, o.ctx) : null;
        if (m === null) return null;
        if (m === undefined) continue;
        const r = next(m.expr, m.ctx);
        if (!r) return null;
        out.push(...r);
      }
      return out;
    }
    return null;
  }
  /** `const [a, b] = pair` and `for (const [a, b] of pairs)`: what an
   * element of a destructured tuple can be. */
  function destructured(
    e: ts.Identifier,
    ctx: Params,
    depth: number,
    slot: Slot,
  ): Text | null {
    const d = declaration(e);
    if (
      !d ||
      !ts.isBindingElement(d) ||
      !ts.isArrayBindingPattern(d.parent) ||
      d.dotDotDotToken
    )
      return null;
    const k = d.parent.elements.indexOf(d);
    const decl = d.parent.parent;
    if (!ts.isVariableDeclaration(decl)) return null;
    let tuples: Obj[] | null = null;
    if (decl.initializer) tuples = objects(decl.initializer, ctx, depth + 1);
    else if (ts.isForOfStatement(decl.parent.parent)) {
      const items = elementItems(decl.parent.parent.expression, ctx, depth + 1);
      if (items) {
        tuples = [];
        for (const it of items) {
          const found = objects(it.expr, it.ctx, depth + 1);
          if (!found) return null;
          tuples.push(...found);
        }
      }
    }
    if (!tuples) return null;
    const out: Text = [];
    for (const t of tuples) {
      if (t.kind !== "array") return null;
      const els = t.node.elements;
      if (els.slice(0, k + 1).some(ts.isSpreadElement)) return null;
      const el = els[k];
      if (el) out.push(...compose(el, t.ctx, depth + 1, slot));
    }
    return out.length ? alternatives(out) : [""];
  }

  /** A `{ sql, params }` pair, which the code builds from its own SQL text. */
  function fragShaped(t: ts.Type): boolean {
    if (t.isUnion())
      return t.types.every(
        (x) =>
          !!(x.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) ||
          fragShaped(x),
      );
    return !!t.getProperty("sql") && !!t.getProperty("params");
  }
  const fragmentHole = (n: ts.Node): Text => {
    const i =
      unknown.push(FRAGMENT + n.getText().replace(/\s+/g, " ").slice(0, 60)) -
      1;
    return [`${OPAQUE}${i}${OPAQUE}`];
  };
  /** The text of `x.sql` for a fragment made elsewhere in the code. */
  const fragmentText = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) &&
    e.name.text === "sql" &&
    fragShaped(checker.getTypeAtLocation(e.expression));

  /** The strings a type with only literal members can be. */
  function literalTypes(t: ts.Type): Text | null {
    const parts = t.isUnion() ? t.types : [t];
    if (parts.length > 8) return null;
    const out: Text = [];
    for (const p of parts) {
      if (p.isStringLiteral()) out.push(p.value);
      else if (p.isNumberLiteral()) out.push(String(p.value));
      else return null;
    }
    return out;
  }
  const isValue = (e: ts.Expression) => valueType(checker.getTypeAtLocation(e));

  /** An identifier imported from drizzle-orm (its operators and builders). */
  const drizzleFunction = (id: ts.Identifier) => {
    const symbol = checker.getSymbolAtLocation(id);
    return !!symbol?.declarations?.some((d) => {
      const spec = ts.findAncestor(d, ts.isImportDeclaration);
      return (
        !!spec &&
        ts.isStringLiteral(spec.moduleSpecifier) &&
        /^drizzle-orm(?:\/|$)/.test(spec.moduleSpecifier.text)
      );
    });
  };
  const userFiles = new Set(files.map((f) => f.fileName));
  /** Whether `x` is a Drizzle query builder whose `.toSQL()` only emits SQL
   * from Drizzle's declared schema (and raw `sql` fragments scanned directly). */
  function isDrizzleBuilder(x: ts.Expression, depth = 0): boolean {
    if (depth > MAX_DEPTH) return false;
    const e = strip(x);
    const toSql = checker.getTypeAtLocation(e).getProperty("toSQL");
    if (modules !== undefined) {
      return !!toSql?.declarations?.some((d) =>
        /[/\\]node_modules[/\\]drizzle-orm[/\\]/.test(
          d.getSourceFile().fileName,
        ),
      );
    }
    // Without installed node_modules (unit tests), refuse any user-defined
    // `toSQL` and require a Drizzle builder chain over a declared sqliteTable.
    if (
      toSql?.declarations?.some((d) =>
        userFiles.has(d.getSourceFile().fileName),
      )
    )
      return false;
    if (ts.isIdentifier(e)) {
      const init = initializer(e);
      return (
        !!init && ts.isExpression(init) && isDrizzleBuilder(init, depth + 1)
      );
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const m = method(e);
      if (
        (m === "from" || m === "insert" || m === "update" || m === "delete") &&
        e.arguments[0]
      ) {
        const arg = strip(e.arguments[0]);
        if (ts.isIdentifier(arg) && tableFor(arg)) return true;
      }
      return isDrizzleBuilder(e.expression.expression, depth + 1);
    }
    return false;
  }
  /** `...toSQL()`, directly or through variables, on a Drizzle query builder. */
  function builderQuery(x: ts.Expression, depth = 0): boolean {
    const e = strip(x);
    if (depth > MAX_DEPTH) return false;
    if (ts.isIdentifier(e)) {
      const init = initializer(e);
      return !!init && ts.isExpression(init) && builderQuery(init, depth + 1);
    }
    return (
      ts.isCallExpression(e) &&
      method(e) === "toSQL" &&
      ts.isPropertyAccessExpression(e.expression) &&
      isDrizzleBuilder(e.expression.expression)
    );
  }

  function bind(
    fn: Fn,
    args: readonly (Text | ts.Expression)[],
    ctx: Params,
  ): Params {
    const params = new Map(ctx);
    const spreadAt = args.findIndex(
      (a) => !Array.isArray(a) && ts.isSpreadElement(a),
    );
    fn.parameters.forEach((p, i) => {
      if (spreadAt >= 0 && i >= spreadAt) {
        params.set(p, hole(p.name));
        return;
      }
      const arg = args[i];
      if (arg) params.set(p, Array.isArray(arg) ? arg : { expr: arg, ctx });
      else if (p.initializer)
        params.set(p, { expr: p.initializer, ctx: new Map(params) });
      else if (p.questionToken) params.set(p, UNDEFINED);
      else params.set(p, hole(p.name));
    });
    return params;
  }

  function invoke(
    fn: Fn,
    args: readonly (Text | ts.Expression)[],
    ctx: Params,
    depth: number,
    slot: Slot = false,
  ): Text {
    if (active.has(fn)) return hole(fn);
    const params = bind(fn, args, ctx);
    const exprs = returnsFor(fn, (id) => {
      const d = declaration(id);
      return d && params.get(d);
    });
    if (!exprs.length) return hole(fn);
    active.add(fn);
    try {
      if (exprs.length === 1) return compose(exprs[0], params, depth + 1, slot);
      return alternatives(
        exprs.flatMap((r) => compose(r, params, depth + 1, slot)),
      );
    } finally {
      active.delete(fn);
    }
  }

  function elements(
    e0: ts.Expression,
    ctx: Params,
    depth: number,
    slot: Slot = false,
    at: ts.Node = e0,
  ): Text[] {
    const e = strip(e0);
    if (depth > MAX_DEPTH) return [hole(e)];
    const items = (xs: readonly ts.Expression[]) =>
      xs.flatMap((x) =>
        ts.isSpreadElement(x)
          ? elements(x.expression, ctx, depth + 1, slot)
          : [compose(x, ctx, depth + 1, slot)],
      );
    if (ts.isArrayLiteralExpression(e)) return items(e.elements);
    if (ts.isIdentifier(e)) {
      const d = declaration(e);
      const arg = d && ctx.get(d);
      if (arg && !Array.isArray(arg))
        return elements(arg.expr, arg.ctx, depth + 1, slot);
      if (d && catalogValue(d)) return [[CATALOG]];
      const init = initializer(e);
      if (init && ts.isExpression(init)) {
        const values = elements(init, ctx, depth + 1, slot, at);
        for (const x of updates(e, true, at)) {
          const left = ts.isBinaryExpression(x.parent) && x.parent.left;
          if (left && ts.isElementAccessExpression(left)) {
            const index = Number(left.argumentExpression.getText());
            const value = compose(x, ctx, depth + 1, slot);
            if (Number.isInteger(index) && index >= 0 && index < values.length)
              values[index] = alternatives([...values[index], ...value]);
            else values.push(value);
          } else values.push(...elements(x, ctx, depth + 1, slot));
        }
        return [...values, ...items(updates(e, false, at))];
      }
    }
    if (ts.isConditionalExpression(e))
      return [
        ...elements(e.whenTrue, ctx, depth + 1, slot),
        ...elements(e.whenFalse, ctx, depth + 1, slot),
      ];
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      const fn = resolveFunction(e.expression);
      if (fn) {
        const params = bind(fn, e.arguments, ctx);
        const results = returnsFor(fn, (id) => {
          const d = declaration(id);
          return d && params.get(d);
        });
        if (results.length)
          return results.flatMap((r) => elements(r, params, depth + 1, slot));
      }
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const receiver = e.expression.expression;
      // Array(n).fill("?") is a placeholder list for every runtime n.
      // One representative element also retains a filled-in identifier.
      if (
        method(e) === "fill" &&
        e.arguments.length === 1 &&
        (ts.isNewExpression(receiver) || ts.isCallExpression(receiver)) &&
        ts.isIdentifier(receiver.expression) &&
        receiver.expression.text === "Array"
      )
        return items(e.arguments);
      if (method(e) === "slice" && e.arguments.length === 0)
        return elements(receiver, ctx, depth + 1, slot);
      // text.split(/regex literal/) on a known text.
      if (method(e) === "split" && e.arguments.length === 1) {
        const sep0 = strip(e.arguments[0]);
        const sepInit = ts.isIdentifier(sep0) ? initializer(sep0) : sep0;
        const sep =
          sepInit && ts.isExpression(sepInit) ? strip(sepInit) : undefined;
        const texts = new Set(compose(receiver, ctx, depth + 1));
        const regex =
          sep && ts.isRegularExpressionLiteral(sep)
            ? sep.text
            : sep && literalText(sep) !== null
              ? literalText(sep)
              : null;
        if (regex !== null && ![...texts].some((t) => t.includes(OPAQUE))) {
          const re =
            sep && ts.isRegularExpressionLiteral(sep)
              ? new RegExp(
                  sep.text.slice(1, sep.text.lastIndexOf("/")),
                  sep.text
                    .slice(sep.text.lastIndexOf("/") + 1)
                    .replace("g", ""),
                )
              : undefined;
          const arrays = [...texts].map((t) =>
            re ? t.split(re) : t.split(regex as string),
          );
          // Position by position across the variants: a template and its
          // alternative alternate text and slot names alike.
          const length = Math.max(...arrays.map((a) => a.length));
          return Array.from({ length }, (_, i) => [
            ...new Set(
              arrays.flatMap((a) => (i < a.length ? [a[i] ?? ""] : [])),
            ),
          ]);
        }
      }
      if (method(e) === "concat") {
        return [
          ...elements(receiver, ctx, depth + 1, slot),
          ...e.arguments.flatMap((x) => {
            const init = ts.isIdentifier(x) ? initializer(x) : strip(x);
            return init && ts.isArrayLiteralExpression(init)
              ? elements(x, ctx, depth + 1, slot)
              : items([x]);
          }),
        ];
      }
      if (method(e) === "filter" && e.arguments[0]?.getText() === "Boolean")
        return elements(receiver, ctx, depth + 1, slot).filter((item) =>
          item.some(Boolean),
        );
      const from =
        ts.isIdentifier(receiver) &&
        receiver.text === "Array" &&
        method(e) === "from";
      const input = from ? e.arguments[0] : receiver;
      if (input && (from || method(e) === "map")) {
        const length =
          from &&
          ts.isObjectLiteralExpression(input) &&
          input.properties.find(
            (p) => ts.isPropertyAssignment(p) && p.name.getText() === "length",
          );
        const count =
          length &&
          ts.isPropertyAssignment(length) &&
          ts.isNumericLiteral(length.initializer)
            ? Number(length.initializer.text)
            : 0;
        const values =
          count > 0 && count <= MAX_VARIANTS
            ? Array.from({ length: count }, () => hole(input))
            : elements(input, ctx, depth + 1);
        const callback = e.arguments[from ? 1 : 0];
        if (!callback && from) return values;
        const fn =
          callback && ts.isIdentifier(callback)
            ? resolveFunction(callback)
            : callback;
        // For an unknown list, one iteration still resolves a placeholder
        // generator, while a callback using the element keeps a hole.
        if (functionNode(fn))
          return values.map((value, i) =>
            invoke(fn, [value, [String(i)]], ctx, depth + 1, slot),
          );
      }
    }
    return [hole(e)];
  }

  /** A Drizzle sql tag binds ordinary JS values, including literal strings.
   * Raw fragments, nested SQL and Drizzle objects produce SQL text. */
  function compose(
    e0: ts.Expression,
    ctx: Params,
    depth = 0,
    slot: Slot = false,
  ): Text {
    const e = strip(e0);
    if (++steps > MAX_STEPS) return hole(e);
    // Resolve terminal values even at the depth limit. A known Drizzle
    // table buried in a long chain of helpers is never a dynamic FROM.
    const lit = literalText(e);
    if (lit !== null) return [slot ? "?" : lit];
    if (ts.isIdentifier(e)) {
      const d = declaration(e);
      const bound = d && ctx.get(d);
      if (bound) {
        if (Array.isArray(bound)) return slot === true ? ["?"] : bound;
        return depth > MAX_DEPTH
          ? hole(e)
          : compose(bound.expr, bound.ctx, depth + 1, slot);
      }
      if (d && catalogValue(d)) return [CATALOG];
      const table = tableFor(e);
      if (table) return [table.table];
    }
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
      const t = tableFor(e.expression);
      const col = t?.cols.get(e.name.text);
      if (t && col) return [`${t.table}.${col}`];
    }
    if (depth > MAX_DEPTH) return hole(e);
    const part = (x: ts.Expression) => compose(x, ctx, depth + 1);
    const same = (x: ts.Expression) => compose(x, ctx, depth + 1, slot);
    // `query.toSQL().sql`: the SQL Drizzle generates from its declared
    // tables and columns. Those declarations are checked on their own, and
    // each raw `sql` fragment given to the builder is scanned where it is.
    if (ts.isPropertyAccessExpression(e) && builderQuery(e.expression))
      return [e.name.text === "sql" ? "?" : "0"];
    // `and(eq(t.a, b), ...)`: Drizzle's operators join their operands.
    if (
      ts.isCallExpression(e) &&
      ts.isIdentifier(e.expression) &&
      drizzleFunction(e.expression)
    )
      return concatenate(
        e.arguments.map((a) => compose(a, ctx, depth + 1, true)),
        [" "],
      );
    // `x.sql` or `x.guard.sql`: the member of every object `x` can be.
    // Inside a `{ sql, params }` tag, an object itself is inlined as its
    // `sql` member, and any other value is bound.
    const access = ts.isPropertyAccessExpression(e);
    const owners =
      access || slot === "frag"
        ? objects(access ? e.expression : e, ctx, depth + 1)
        : null;
    if (owners) {
      const name = access ? e.name.text : "sql";
      const values: Text = [];
      let known = true;
      for (const o of owners) {
        const x = o.kind === "object" ? member(o.node, name, o.ctx) : null;
        const as: Slot = access ? slot : false;
        const target =
          o.kind === "frag" && name === "sql"
            ? { expr: o.node as ts.Expression, ctx: o.ctx }
            : x;
        if (o.kind === "compiled") {
          values.push(
            ...(name === "sql"
              ? compose(o.node, o.ctx, depth + 1, true)
              : ["0"]),
          );
          continue;
        }
        if (target === undefined) {
          values.push(""); // an absent member is undefined
          continue;
        }
        if (!target) {
          known = false;
          break;
        }
        const byCtx = memberCache.get(target.expr) ?? new Map();
        memberCache.set(target.expr, byCtx);
        const bySlot = byCtx.get(target.ctx) ?? new Map<Slot, Text>();
        byCtx.set(target.ctx, bySlot);
        let text = bySlot.get(as);
        if (!text) {
          text = compose(target.expr, target.ctx, depth + 1, as);
          bySlot.set(as, text);
        }
        values.push(...text);
      }
      if (known) return values.length ? alternatives(values) : [""];
    }
    if (ts.isElementAccessExpression(e)) {
      // `slots[name]` on object literals, with the key's possible values.
      const owners = objects(e.expression, ctx, depth + 1);
      // `pair[0]` on tuples written out in the code.
      if (owners?.length && owners.every((o) => o.kind === "array")) {
        const keys = compose(e.argumentExpression, ctx, depth + 1);
        if (keys.every((k) => /^\d+$/.test(k))) {
          const found: Text = [];
          let known = true;
          for (const o of owners) {
            if (o.kind !== "array") continue;
            for (const k of keys) {
              const els = o.node.elements;
              const el = els[Number(k)];
              if (els.slice(0, Number(k) + 1).some(ts.isSpreadElement))
                known = false;
              else
                found.push(
                  ...(el ? compose(el, o.ctx, depth + 1, slot) : [""]),
                );
            }
          }
          if (known && found.length) return alternatives(found);
        }
      }
      if (owners?.length && owners.every((o) => o.kind === "object")) {
        const keys = compose(e.argumentExpression, ctx, depth + 1);
        const found: Text = [];
        let known = !keys.some((k) => k.includes(OPAQUE));
        for (const o of owners) {
          for (const k of keys) {
            const x = o.kind === "object" ? member(o.node, k, o.ctx) : null;
            if (!x) known = false;
            else found.push(...compose(x.expr, x.ctx, depth + 1, slot));
          }
        }
        if (known && found.length) return alternatives(found);
      }
    }
    if (!slot && ts.isElementAccessExpression(e)) {
      const indexes = part(e.argumentExpression);
      const values = elements(e.expression, ctx, depth + 1);
      return alternatives(indexes.flatMap((i) => values[Number(i)] ?? hole(e)));
    }
    if (
      ts.isTaggedTemplateExpression(e) ||
      (!slot && ts.isTemplateExpression(e))
    ) {
      const t = ts.isTaggedTemplateExpression(e) ? e.template : e;
      if (!ts.isTemplateExpression(t)) return [t.text];
      const tagged = ts.isTaggedTemplateExpression(e);
      const sql = tagged && e.tag.getText() === "sql";
      const mode: Slot = sql
        ? true
        : tagged && isFragTag(e.tag)
          ? "frag"
          : false;
      // A computed parameter number (e.g. ?${ids.length + 1}) is still
      // a bind slot. Do not waive arbitrary SQL substitutions after '?'.
      const fragment = (sp: ts.TemplateSpan, i: number) => {
        const before = i ? t.templateSpans[i - 1].literal : t.head;
        if (
          !sql &&
          before.text.endsWith("?") &&
          /^[\w.]+\.length(?:\s*\+\s*\d+)?$/.test(sp.expression.getText())
        )
          return ["1"];
        return compose(sp.expression, ctx, depth + 1, mode);
      };
      return concatenate([
        [t.head.text],
        ...t.templateSpans.flatMap((sp, i) => [
          fragment(sp, i),
          [sp.literal.text],
        ]),
      ]);
    }
    if (ts.isConditionalExpression(e)) {
      // A condition on a map callback's index picks its branch.
      const taken = holds(e.condition, (id) => {
        const d = declaration(id);
        return d && ctx.get(d);
      });
      if (taken !== undefined) return same(taken ? e.whenTrue : e.whenFalse);
      return alternatives([...same(e.whenTrue), ...same(e.whenFalse)]);
    }
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken && !slot)
        return concatenate([part(e.left), part(e.right)]);
      if (op === ts.SyntaxKind.AmpersandAmpersandToken)
        return alternatives(["", ...same(e.right)]);
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      )
        return alternatives([...same(e.left), ...same(e.right)]);
    }
    if (ts.isIdentifier(e)) {
      const init = initializer(e);
      if (
        init &&
        ts.isVariableDeclaration(init) &&
        ts.isForOfStatement(init.parent.parent)
      ) {
        const values = elements(
          init.parent.parent.expression,
          ctx,
          depth + 1,
        ).flat();
        return values.length ? alternatives(values) : hole(e);
      }
      if (!slot && init && ts.isArrayLiteralExpression(init))
        return concatenate(elements(e, ctx, depth + 1), [","]);
      if (init && ts.isVariableDeclaration(init) && !init.initializer) {
        const assigned = updates(e, true);
        if (assigned.length) return alternatives(assigned.flatMap(same));
      }
      if (init && ts.isExpression(init) && !functionNode(init)) {
        const values = [same(init), ...updates(e, true).map(same)];
        const base =
          values.length > 1 ? alternatives(values.flat()) : values[0];
        return concatenate([base, ...updates(e, false).map(same)]);
      }
    }
    if (!slot && ts.isArrayLiteralExpression(e))
      return concatenate(elements(e, ctx, depth + 1), [","]);
    if (ts.isCallExpression(e)) {
      if (ts.isPropertyAccessExpression(e.expression)) {
        const receiver = e.expression.expression;
        const sql = ts.isIdentifier(receiver) && receiver.text === "sql";
        const [first, second] = e.arguments;
        if (
          !slot &&
          (method(e) === "map" ||
            (method(e) === "from" && receiver.getText() === "Array"))
        )
          return concatenate(elements(e, ctx, depth + 1), [","]);
        if (
          !slot &&
          (method(e) === "replaceAll" || method(e) === "replace") &&
          first &&
          second &&
          literalText(first) !== null &&
          literalText(second) !== null
        ) {
          // Literal search and replacement: replace in each known text. A
          // hole may stand for any text, so the replacement can also appear
          // beside it.
          const [from, to] = [
            literalText(first) as string,
            literalText(second) as string,
          ];
          return part(receiver).flatMap((value) => {
            const done =
              method(e) === "replace"
                ? value.replace(from, to)
                : value.replaceAll(from, to);
            return value.includes(OPAQUE) ? [done, `${value} ${to}`] : [done];
          });
        }
        if (
          !slot &&
          [
            "trim",
            "trimStart",
            "trimEnd",
            "toLowerCase",
            "toUpperCase",
          ].includes(method(e)) &&
          e.arguments.length === 0
        )
          return part(receiver);
        if (sql && first && method(e) === "raw") return part(first);
        if (sql && first && method(e) === "identifier")
          return part(first).map((s) => `"${s.replaceAll('"', '""')}"`);
        if (!slot && method(e) === "reduce" && first) {
          const fn = ts.isIdentifier(first) ? resolveFunction(first) : first;
          if (functionNode(fn)) {
            const parts = elements(receiver, ctx, depth + 1);
            let acc = second ? part(second) : parts[0];
            if (!acc) return hole(e);
            for (let i = second ? 0 : 1; i < parts.length; i++) {
              acc = invoke(fn, [acc, parts[i], [String(i)]], ctx, depth + 1);
              if (acc.some((s) => s.length > 65536)) return hole(e);
            }
            return acc;
          }
        }
        if (method(e) === "join" && (!slot || sql)) {
          const array = sql ? first : receiver;
          const sep = sql ? second : first;
          if (array) {
            const separator = sep ? part(sep) : [sql ? "" : ","];
            const joined = (x: ts.Expression) =>
              concatenate(elements(x, ctx, depth + 1, sql), separator);
            const init = ts.isIdentifier(array)
              ? initializer(array)
              : strip(array);
            if (init && ts.isConditionalExpression(init))
              return alternatives([
                ...joined(init.whenTrue),
                ...joined(init.whenFalse),
              ]);
            return joined(array);
          }
        }
        if (!slot && method(e) === "concat")
          return concatenate([part(receiver), ...e.arguments.map(part)]);
      }
      if (ts.isIdentifier(e.expression)) {
        const fn = resolveFunction(e.expression);
        if (fn) return invoke(fn, e.arguments, ctx, depth + 1, slot);
      }
    }
    if (slot === true && !/sql/i.test(e.getText())) return ["?"];
    // A number cannot name a column. In a `{ sql, params }` tag a string is
    // bound, not spliced.
    if (ts.isIdentifier(e)) {
      const tuple = destructured(e, ctx, depth, slot);
      if (tuple) return tuple;
    }
    const kind = kindOf(e);
    if (slot === "frag" && kind) return ["?"];
    if (kind === "number") return ["0"];
    if (slot === "frag" && isValue(e)) return ["?"];
    // A value whose type lists its few possible strings.
    const literals = literalTypes(checker.getTypeAtLocation(e));
    if (literals && slot !== true) return slot === "frag" ? ["?"] : literals;
    // An unbound parameter: whatever each call site passes.
    if (ts.isIdentifier(e)) {
      const d = declaration(e);
      const supplied = callArgs(d);
      if (supplied && d) {
        resolving.add(d);
        try {
          const values: Text = [];
          for (const a of supplied.args)
            values.push(...compose(a, new Map(), depth + 1, slot));
          if (supplied.omitted)
            values.push(
              ...(supplied.fallback
                ? compose(supplied.fallback, new Map(), depth + 1, slot)
                : [""]),
            );
          return alternatives(values);
        } finally {
          resolving.delete(d);
        }
      }
    }
    if (ts.isNumericLiteral(e)) return [e.text];
    if (e.kind === ts.SyntaxKind.NullKeyword) return ["null"];
    if (e.kind === ts.SyntaxKind.TrueKeyword) return ["1"];
    if (e.kind === ts.SyntaxKind.FalseKeyword) return ["0"];
    if (
      fragmentText(e) ||
      (slot === "frag" && fragShaped(checker.getTypeAtLocation(e)))
    )
      return fragmentHole(e);
    return hole(e);
  }

  /** Text that becomes (part of) the `sql` of a `{ sql, params }` pair. */
  function madeAsFragment(root: ts.Expression): boolean {
    const p = root.parent;
    if (ts.isTaggedTemplateExpression(root)) return isFragTag(root.tag);
    if (ts.isTaggedTemplateExpression(p)) return isFragTag(p.tag);
    if (
      ts.isPropertyAssignment(p) &&
      p.name.getText() === "sql" &&
      ts.isObjectLiteralExpression(p.parent)
    )
      return !!member(p.parent, "params", new Map());
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression)) {
      const fn = resolveFunction(p.expression);
      return (
        !!fn &&
        returns(fn).some((r) => {
          const o = strip(r);
          return (
            ts.isObjectLiteralExpression(o) &&
            !!member(o, "sql", new Map()) &&
            !!member(o, "params", new Map())
          );
        })
      );
    }
    return false;
  }

  /** A D1Database adapter (`prepare`/`exec`) wraps caller-supplied SQL strings
   * into `{ sql, params }` for transport; those SQL strings are already checked
   * at every `.prepare(...)` / `.exec(...)` call site and never escape as
   * composable SQL fragments. */
  function isD1AdapterQuery(
    obj: ts.ObjectLiteralExpression,
    sqlExpr: ts.Expression,
  ): boolean {
    const expr = strip(sqlExpr);
    if (!ts.isIdentifier(expr)) return false;
    const d = declaration(expr);
    if (!d || !ts.isParameter(d) || writes.has(d)) return false;
    const adapter = ts.findAncestor(
      obj,
      (a) =>
        (functionNode(a) && a.type?.getText().trim() === "D1Database") ||
        (ts.isVariableDeclaration(a) &&
          a.type?.getText().trim() === "D1Database"),
    );
    if (!adapter) return false;
    const owner = ts.findAncestor(obj, (a) => {
      if (a === adapter) return "quit";
      return (
        (ts.isFunctionDeclaration(a) || ts.isMethodDeclaration(a)) &&
        !!a.name &&
        ts.isIdentifier(a.name) &&
        (a.name.text === "prepare" || a.name.text === "exec")
      );
    });
    if (!owner) return false;
    if (d.parent === owner && d.name.getText() === "sql") return true;
    if (
      ts.isArrowFunction(d.parent) &&
      ts.isCallExpression(d.parent.parent) &&
      method(d.parent.parent) === "map" &&
      ts.isPropertyAccessExpression(d.parent.parent.expression)
    ) {
      let cur: ts.Expression = d.parent.parent.expression.expression;
      while (
        ts.isCallExpression(cur) &&
        ts.isPropertyAccessExpression(cur.expression)
      ) {
        if (
          !["trim", "trimStart", "trimEnd", "split"].includes(
            cur.expression.name.text,
          )
        )
          return false;
        cur = cur.expression.expression;
      }
      const src = ts.isIdentifier(cur) ? declaration(cur) : undefined;
      return (
        !!src && ts.isParameter(src) && src.parent === owner && !writes.has(src)
      );
    }
    return false;
  }

  /** The SQL words of every `{ sql, params }` made in the code, even a bare
   * predicate like "a.x = ?" that is no statement; and whether any such text
   * has a part this reading cannot see. */
  const fragmentWords = new Set<string>();
  let fragmentsKnown = true;
  const fragmentTexts = (n: ts.Node): ts.Expression[] => {
    if (ts.isObjectLiteralExpression(n)) {
      const text = member(n, "sql", new Map());
      const params = member(n, "params", new Map());
      if (text === null || params === null) {
        const hasSqlProp = n.properties.some(
          (p) =>
            !ts.isSpreadAssignment(p) &&
            p.name?.getText().replace(/^["']|["']$/g, "") === "sql",
        );
        const ctxType = checker.getContextualType(n);
        if (
          hasSqlProp ||
          fragShaped(checker.getTypeAtLocation(n)) ||
          (ctxType && fragShaped(ctxType))
        )
          fragmentsKnown = false;
        return text ? [text.expr] : [];
      }
      if (!text || !params) return [];
      const enclosing = ts.findAncestor(n, ts.isFunctionLike);
      if (functionNode(enclosing)) {
        const decl = ts.isVariableDeclaration(enclosing.parent)
          ? enclosing.parent
          : enclosing;
        if (
          isFragTagFn(enclosing) &&
          !escapes.has(enclosing) &&
          !exportedAs.has(decl) &&
          !calls.get(enclosing)?.length
        )
          return [];
      }
      if (isD1AdapterQuery(n, text.expr)) return [];
      return [text.expr];
    }
    if (ts.isTaggedTemplateExpression(n)) return isFragTag(n.tag) ? [n] : [];
    return [];
  };
  const noteFragments = (n: ts.Node) => {
    for (const expr of fragmentTexts(n)) {
      variants = 1;
      objectSteps = 0;
      steps = 0;
      objectCache = new Map();
      memberCache = new Map();
      unknown = [];
      for (const text of compose(expr, new Map(), 0, false)) {
        for (const m of text.matchAll(
          new RegExp(`${OPAQUE}(\\d+)${OPAQUE}`, "g"),
        ))
          if (!unknown[Number(m[1])]?.startsWith(FRAGMENT))
            fragmentsKnown = false;
        const clean = text.replaceAll(OPAQUE, " ");
        if (fragmentHasWildcard(clean)) fragmentsKnown = false;
        for (const id of sqlIdents(clean)) fragmentWords.add(id);
      }
    }
  };

  /** Expand pure rest-parameter forwarding calls `(...args) => f(...args)`
   * to the outer function's callers; returns null if any caller is unknown. */
  function expandForwards(
    list: ts.CallExpression[],
    seen = new Set<Fn>(),
  ): ts.CallExpression[] | null {
    const out: ts.CallExpression[] = [];
    for (const call of list) {
      if (
        call.arguments.length === 1 &&
        ts.isSpreadElement(call.arguments[0])
      ) {
        const x = strip(call.arguments[0].expression);
        const d = ts.isIdentifier(x) ? declaration(x) : undefined;
        if (
          d &&
          ts.isParameter(d) &&
          d.dotDotDotToken &&
          functionNode(d.parent) &&
          d.parent.parameters.indexOf(d) === 0
        ) {
          const outer = d.parent;
          if (escapes.has(outer) || seen.has(outer)) return null;
          const outerUses = usesOf(outer);
          if (!outerUses?.length) return null;
          const expanded = expandForwards(outerUses, new Set([...seen, outer]));
          if (!expanded) return null;
          out.push(...expanded);
          continue;
        }
      }
      out.push(call);
    }
    return out;
  }

  const scanner = (n: ts.Node): Query[] => {
    noteFragments(n);
    let root: ts.Expression | undefined;
    if (ts.isCallExpression(n)) {
      if (method(n) === "exec" || method(n) === "prepare")
        root = n.arguments[0];
      else if (ts.isIdentifier(n.expression) && n.expression.text === "stmt")
        root = n.arguments[1];
      else if (["join", "concat", "reduce"].includes(method(n))) root = n;
      if (
        root &&
        root !== n &&
        !ts.isCallExpression(root) &&
        !ts.isIdentifier(root)
      )
        return [];
    } else if (
      ts.isExpression(n) &&
      (ts.isTemplateExpression(n) || plus(n) || literalText(n) !== null)
    )
      root = ts.isTaggedTemplateExpression(n.parent) ? n.parent : n;
    if (!root || plus(n.parent) || ts.isTemplateSpan(n.parent)) return [];
    // Array elements may be pieces of a quoted value or a SQL comment.
    // Check them in the context in which the join puts them.
    if (
      ts.isArrayLiteralExpression(root.parent) &&
      joinedArrays.has(root.parent)
    )
      return [];
    const literal = literalText(root);
    if (literal !== null && !SQLISH.test(literal)) return [];
    // A SQL-producing helper is evaluated with each call's arguments. Also
    // judging the bare return with unbound parameters would reject safe calls.
    const prepared =
      ts.isCallExpression(root.parent) &&
      ["prepare", "exec"].includes(method(root.parent)) &&
      root.parent.arguments[0] === root;
    const result = prepared ? root.parent : root;
    const fn = ts.findAncestor(result, ts.isFunctionLike);
    const rawUses = functionNode(fn) ? usesOf(fn) : undefined;
    const uses =
      rawUses && rawUses.length > 0 ? expandForwards(rawUses) : undefined;
    const line =
      n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
    unknown = [];
    const evaluate = (expr: ts.Expression, params: Params) => {
      variants = 1;
      objectSteps = 0;
      steps = 0;
      objectCache = new Map();
      memberCache = new Map();
      const out: Query[] = [];
      const all = compose(expr, params);
      const fragmentRoot = madeAsFragment(root);
      for (const text of new Set(all))
        if (SQLISH.test(text))
          for (const q of queries(text, line, unknown))
            out.push(fragmentRoot ? { ...q, fragmentRoot } : q);
      return out;
    };
    perCall = uses?.length && functionNode(fn) ? fn : undefined;
    const source = evaluate(root, new Map());
    perCall = undefined;
    if (!uses?.length || !functionNode(fn)) return source;
    // A function used as a value can be called with anything: keep the
    // reading that leaves its parameters unknown.
    if (escapes.has(fn)) return source;
    if (
      fn.body !== result &&
      !ts.isReturnStatement(result.parent) &&
      !source.some((q) => q.holes.length > 0)
    )
      return source;
    // A fragment gets composed by the surrounding statement. Expanding
    // every call to a shared expression helper here would duplicate work.
    if (!prepared && !source.length) return source;
    return uses.flatMap((call) => {
      const statements = evaluate(root, bind(fn, call.arguments, new Map()));
      if (!statements.length) return source;
      return prepared && source.length === 1
        ? statements.map((q) => ({ ...q, template: source[0] }))
        : statements;
    });
  };
  return Object.assign(scanner, {
    fragments: () => ({ words: fragmentWords, known: fragmentsKnown }),
  });
}
