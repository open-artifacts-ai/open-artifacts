// Static evaluation of the string-building idioms used in server SQL. Never
// execute code from either revision. Keep a hole for every unknown fragment.
import ts from "typescript";
import { CATALOG, OPAQUE, type Query, queries } from "./migration-sql.ts";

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
    ts.isNonNullExpression(e)
  )
    e = e.expression;
  return e;
}

// Bind locals, shadowing and imported aliases *within this revision*. The
// compiler host cannot read the working tree, packages or the other revision.
function declarations(files: ts.SourceFile[]) {
  const sources = new Map(files.map((f) => [f.fileName, f]));
  const program = ts.createProgram(
    [...sources.keys()],
    {
      noLib: true,
      noEmit: true,
      types: [],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
    {
      getSourceFile: (name) => sources.get(name),
      fileExists: (name) => sources.has(name),
      readFile: (name) => sources.get(name)?.text,
      getDefaultLibFileName: () => "",
      getCurrentDirectory: () => "",
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      writeFile: () => {},
    },
  );
  const checker = program.getTypeChecker();
  return (name: ts.Identifier) => {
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

// Alternatives are possible values of *one* string, not successive pieces
// of it. Joining mutually exclusive statements would pool unrelated names.
type Text = string[];
// Keep arguments as expressions until use. A helper may receive a whole
// array, a bound JS value, or a Drizzle fragment with different SQL semantics.
type Params = Map<ts.Declaration, Text | { expr: ts.Expression; ctx: Params }>;
const MAX_VARIANTS = 32;
const MAX_DEPTH = 16;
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

const plus = (n: ts.Node) =>
  ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken;
const method = (n: ts.CallExpression) =>
  ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : "";

export function sqlScanner(files: ts.SourceFile[], drizzle: DrizzleIndex) {
  const declaration = declarations(files);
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
    return functionNode(node) ? node : undefined;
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
  const joinedArrays = new Set<ts.ArrayLiteralExpression>();
  const collect = (n: ts.Node): void => {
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
  for (const sf of files) collect(sf);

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

  function bind(
    fn: Fn,
    args: readonly (Text | ts.Expression)[],
    ctx: Params,
  ): Params {
    const params = new Map(ctx);
    fn.parameters.forEach((p, i) => {
      const arg = args[i];
      if (arg) params.set(p, Array.isArray(arg) ? arg : { expr: arg, ctx });
      else if (p.initializer)
        params.set(p, { expr: p.initializer, ctx: new Map(params) });
      else params.set(p, hole(p.name));
    });
    return params;
  }

  function invoke(
    fn: Fn,
    args: readonly (Text | ts.Expression)[],
    ctx: Params,
    depth: number,
    slot = false,
  ): Text {
    const params = bind(fn, args, ctx);
    const exprs = returns(fn);
    if (!exprs.length) return hole(fn);
    if (exprs.length === 1) return compose(exprs[0], params, depth + 1, slot);
    return alternatives(
      exprs.flatMap((r) => compose(r, params, depth + 1, slot)),
    );
  }

  function elements(
    e0: ts.Expression,
    ctx: Params,
    depth: number,
    slot = false,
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
        const results = returns(fn);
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
    slot = false,
  ): Text {
    const e = strip(e0);
    // Resolve terminal values even at the depth limit. A known Drizzle
    // table buried in a long chain of helpers is never a dynamic FROM.
    const lit = literalText(e);
    if (lit !== null) return [slot ? "?" : lit];
    if (ts.isIdentifier(e)) {
      const d = declaration(e);
      const bound = d && ctx.get(d);
      if (bound) {
        if (Array.isArray(bound)) return slot ? ["?"] : bound;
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
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
      const obj = initializer(e.expression);
      if (obj && ts.isObjectLiteralExpression(obj)) {
        const prop = obj.properties.find(
          (p) => p.name?.getText() === e.name.text,
        );
        if (prop && ts.isPropertyAssignment(prop))
          return same(prop.initializer);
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
      const sql = ts.isTaggedTemplateExpression(e) && e.tag.getText() === "sql";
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
        return compose(sp.expression, ctx, depth + 1, sql);
      };
      return concatenate([
        [t.head.text],
        ...t.templateSpans.flatMap((sp, i) => [
          fragment(sp, i),
          [sp.literal.text],
        ]),
      ]);
    }
    if (ts.isConditionalExpression(e))
      return alternatives([...same(e.whenTrue), ...same(e.whenFalse)]);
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
          method(e) === "replaceAll" &&
          first &&
          second &&
          literalText(first) === '"' &&
          literalText(second) === '""'
        )
          return part(receiver).map((value) => value.replaceAll('"', '""'));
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
    if (slot && !/sql/i.test(e.getText())) return ["?"];
    if (ts.isNumericLiteral(e)) return [e.text];
    if (e.kind === ts.SyntaxKind.NullKeyword) return ["null"];
    if (e.kind === ts.SyntaxKind.TrueKeyword) return ["1"];
    if (e.kind === ts.SyntaxKind.FalseKeyword) return ["0"];
    return hole(e);
  }

  return (n: ts.Node): Query[] => {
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
    const uses = functionNode(fn) ? calls.get(fn) : undefined;
    const line =
      n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
    unknown = [];
    const evaluate = (expr: ts.Expression, params: Params) => {
      variants = 1;
      const out: Query[] = [];
      for (const text of new Set(compose(expr, params)))
        if (SQLISH.test(text)) out.push(...queries(text, line, unknown));
      return out;
    };
    const source = evaluate(root, new Map());
    if (!uses || !functionNode(fn)) return source;
    if (
      fn.body !== result &&
      !ts.isReturnStatement(result.parent) &&
      !source.some((q) =>
        q.holes.some((h) => fn.parameters.some((p) => p.name.getText() === h)),
      )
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
}
