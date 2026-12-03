// PR and merge-group check (#3711): database migrations are additive. A
// migration may remove or rename a column or table only as the second step of
// the two-release pattern, with no person in the loop:
//   1. a release ships that no longer reads or writes the name;
//   2. a later migration drops it.
// The check applies every server migration, in order, to an in-memory SQLite
// twice: the newest stable release tag's set and HEAD's. A table or column the
// tag's schema has and HEAD's lacks is a removal (a rename removes the old
// name). Each removal passes only when the server code names it neither at
// HEAD nor at the tag. "Names it" means a SQL string in apps/server/src that
// mentions the column (in a file whose SQL also mentions its table), or the
// table, or a Drizzle declaration of it. Quoted SQL values ('needs_you') and
// plain identifiers in TypeScript (`const updates`) do not count.
// A table rebuild that keeps every column removes nothing and passes.
// Fails closed: no release tag, a git error or a migration that does not
// apply fails the check.
// Usage: node --experimental-strip-types scripts/ci/check-removals.ts
// Env: ROOT (repo, default this one), TAG (default: newest vX.Y.Z merged into
// HEAD), TARGET (default HEAD).
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const MIGRATIONS = "apps/server/migrations";
export const CODE = "apps/server/src";
export const GUIDANCE =
  "Database migrations are additive. To remove or rename a column or table, first ship a release that no longer reads or writes it, then drop it in a later release.";

export type File = { path: string; text: string };
export type Schema = Map<string, Set<string>>;
export type Removal = { table: string; column?: string };
export type Hit = { rev: string; path: string; line: number; why: string };

const internal = (t: string) =>
  t.startsWith("sqlite_") || t.startsWith("_cf_") || t === "d1_migrations";

/** Tables and their columns after applying `migrations` in name order. */
/** An in-memory database with `migrations` applied in name order. */
export function migrated(migrations: File[]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const m of [...migrations].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    try {
      db.exec(m.text);
    } catch (e) {
      db.close();
      throw new Error(
        `${m.path} does not apply: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  return db;
}

/** Tables and their columns (generated ones too) in `db`. */
export function schemaIn(db: DatabaseSync): Schema {
  const out: Schema = new Map();
  const tables = db
    .prepare("select name from sqlite_master where type = 'table'")
    .all() as { name: string }[];
  for (const { name } of tables) {
    if (internal(name)) continue;
    const cols = db
      .prepare("select name from pragma_table_xinfo(?)")
      .all(name) as { name: string }[];
    out.set(name.toLowerCase(), new Set(cols.map((c) => c.name.toLowerCase())));
  }
  return out;
}

/** Tables and their columns after applying `migrations` in name order. */
export function schemaOf(migrations: File[]): Schema {
  const db = migrated(migrations);
  try {
    return schemaIn(db);
  } finally {
    db.close();
  }
}

/** What `before` has that `after` lacks. A removed table hides its columns. */
export function removals(before: Schema, after: Schema): Removal[] {
  const out: Removal[] = [];
  for (const [table, cols] of before) {
    const now = after.get(table);
    if (!now) {
      out.push({ table });
      continue;
    }
    for (const column of cols)
      if (!now.has(column)) out.push({ table, column });
  }
  return out;
}

const SQLISH =
  /\b(select|insert|update|delete|from|where|join|values|returning|create|alter|drop|pragma)\b/i;

/** Identifier tokens of a SQL text, lower-cased; quoted values are skipped. */
export function sqlIdents(sql: string): Set<string> {
  const out = new Set<string>();
  const token =
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"((?:""|[^"])*)"|`((?:``|[^`])*)`|\[([^\]]*)\]|([A-Za-z_][\w$]*)/g;
  for (const m of sql.matchAll(token)) {
    const id = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (id !== undefined) out.add(id.toLowerCase());
  }
  return out;
}

type Query = {
  line: number;
  /** Identifier tokens of the composed SQL text. */
  ids: Set<string>;
  /** A part the scanner could not resolve sits where it could name a column. */
  opaque: boolean;
  /** A part the scanner could not resolve sits where a table name goes. */
  opaqueTable: boolean;
  /** Source of the unresolved parts that set `opaque` or `opaqueTable`. */
  holes: string[];
  /** `select *` or `a.*`: every column of the tables it names is read. */
  wildcard: boolean;
  /** Tables written by `insert into t values|select` with no column list. */
  positional: Set<string>;
  /** Starts like a statement; fragments and prose are judged where used. */
  statement: boolean;
  /** The composed text, when nothing in it is unresolved. */
  resolved: string | null;
};

type Scan = {
  /** One entry per SQL-looking string, template or `+` chain. */
  sql: Query[];
  /** Drizzle: sqliteTable("t", ...) and the column names declared in it. */
  drizzle: { table: string; line: number; columns: Map<string, number> }[];
};

/** Drizzle table objects by variable name: the SQL table and its columns by property. */
export type DrizzleIndex = Map<
  string,
  { table: string; cols: Map<string, string> }
>;

const parse = (file: File) =>
  ts.createSourceFile(
    file.path,
    file.text,
    ts.ScriptTarget.Latest,
    true,
    file.path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

/** First string-literal argument of any call in `n` (`text("space_id").notNull()`). */
function firstCallName(n: ts.Node): string | null {
  let found: string | null = null;
  const walk = (c: ts.Node): void => {
    if (found !== null) return;
    if (ts.isCallExpression(c)) {
      const a = c.arguments[0];
      if (
        a &&
        (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))
      ) {
        found = a.text;
        return;
      }
    }
    ts.forEachChild(c, walk);
  };
  walk(n);
  return found;
}

/** Every `const x = sqliteTable("t", { prop: col("name") })` in `code`. */
export function drizzleIndex(code: File[]): DrizzleIndex {
  const out: DrizzleIndex = new Map();
  for (const f of code) {
    if (!f.text.includes("sqliteTable")) continue;
    const visit = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isCallExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === "sqliteTable"
      ) {
        const [t, shape] = n.initializer.arguments;
        if (
          t &&
          (ts.isStringLiteral(t) || ts.isNoSubstitutionTemplateLiteral(t))
        ) {
          const cols = new Map<string, string>();
          if (shape && ts.isObjectLiteralExpression(shape))
            for (const prop of shape.properties)
              if (
                ts.isPropertyAssignment(prop) &&
                (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
              ) {
                const col = firstCallName(prop.initializer);
                if (col) cols.set(prop.name.text, col);
              }
          out.set(n.name.text, { table: t.text, cols });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(parse(f));
  }
  return out;
}

/**
 * A whole statement: it starts with a statement keyword, so prose that says
 * "select ... from" and fragments ("and x = ?") are not one.
 */
const STATEMENT =
  /^\s*\(?\s*(select|insert|update|delete|replace|with|create|alter|drop|pragma|values)\b/i;

/** SQL with quoted values and comments blanked, for shape tests. */
const bare = (sql: string) =>
  sql
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");

/** `select *`, `select a.*, ...`; `count(*)` and `a * b` are not. */
export function readsAll(sql: string): boolean {
  const t = bare(sql).replace(/\bcount\s*\(\s*\*\s*\)/gi, " ");
  return /(^|[\s,(])(?:[A-Za-z_][\w$]*\.|["`][^"`]+["`]\.)?\*(?=\s*(,|\bfrom\b|$))/i.test(
    t,
  );
}

const NAME = String.raw`(?:"(?:""|[^"])*"|\`(?:\`\`|[^\`])*\`|\[[^\]]*\]|[A-Za-z_][\w$]*)`;
const unquote = (n: string) => (/^["`[]/.test(n) ? n.slice(1, -1) : n);

/**
 * Tables an `insert into [schema.]t values|select` with no column list writes
 * in full. "" stands for a table name the scanner could not resolve.
 */
export function positionalInserts(sql: string): Set<string> {
  const out = new Set<string>();
  const re = new RegExp(
    String.raw`\b(?:insert|replace)\s+(?:or\s+[a-z]+\s+)?into\s+(?:(?:${NAME})\s*\.\s*)?(${NAME})?\s+(?:as\s+[A-Za-z_][\w$]*\s+)?(?:values|select|with|default)\b`,
    "gi",
  );
  for (const m of bare(sql).matchAll(re)) {
    const name = m[1] ? unquote(m[1]).toLowerCase() : "";
    // `into values`: the table was a hole (blanked before this runs).
    if (["values", "select", "with", "default"].includes(name)) out.add("");
    else out.add(name);
  }
  return out;
}

/** Stands for a part of a composed string the scanner could not resolve. */
const OPAQUE = "\u0000";

const literalText = (n: ts.Node): string | null =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
    ? n.text
    : null;

/** Unclosed-quote and unclosed-paren context of SQL text ending at a hole. */
function holeKind(before: string): "value" | "table" | "names" {
  const t = before.replaceAll(OPAQUE, "?");
  // Inside a SQL string: a value.
  if ((t.match(/'/g)?.length ?? 0) % 2 === 1) return "value";
  const end = t.trimEnd().toLowerCase();
  if (/\b(from|join|into|update|table)$/.test(end)) return "table";
  // A raw substitution is SQL text, even after `=` (`id = ${column}` reads a
  // column). Only `values (...)`, which cannot name a column, holds values.
  let depth = 0;
  for (let i = end.length - 1; i >= 0; i--) {
    const ch = end[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0)
        return /\bvalues\s*$/.test(end.slice(0, i)) ? "value" : "names";
      depth--;
    }
  }
  return "names";
}

type Decl = { file: number; node: ts.Expression | ts.FunctionDeclaration };
type Ctx = { file: number; params: Map<string, string> };

const strip = (e: ts.Expression): ts.Expression => {
  let x = e;
  while (
    ts.isParenthesizedExpression(x) ||
    ts.isAsExpression(x) ||
    ts.isSatisfiesExpression(x) ||
    ts.isNonNullExpression(x)
  )
    x = x.expression;
  return x;
};

/** The expressions a function returns, or null when it is not one. */
function returns(n: ts.Node): ts.Expression[] | null {
  const fn =
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isFunctionDeclaration(n)
      ? n
      : null;
  if (!fn?.body) return null;
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const walk = (c: ts.Node): void => {
    if (ts.isReturnStatement(c) && c.expression) out.push(c.expression);
    // Nested functions return for themselves.
    if (ts.isFunctionLike(c)) return;
    ts.forEachChild(c, walk);
  };
  ts.forEachChild(fn.body, walk);
  return out;
}

/**
 * Scans every file for SQL. Strings, templates and `+` chains are composed:
 * constants (same file, or exported from one file only), `[...].join()`,
 * both branches of a ternary, Drizzle table and column objects, and calls to
 * functions that return SQL (with their arguments bound). What is left is a
 * hole; a hole where a column or table name could go makes the query opaque.
 */
export function scanAll(code: File[]): Scanned {
  const drizzle = drizzleIndex(code);
  const sfs = code.map(parse);
  // Fail closed: a file the parser cannot read could hide any query.
  sfs.forEach((sf, i) => {
    const diags = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] })
      .parseDiagnostics;
    const d = diags?.[0];
    if (d)
      throw new Error(
        `${code[i]?.path} does not parse (${ts.flattenDiagnosticMessageText(d.messageText, " ")}), so its queries cannot be checked for removed columns. ${GUIDANCE}`,
      );
  });
  const local: Map<string, Decl | null>[] = sfs.map(() => new Map());
  const exported = new Map<string, Decl | null>();
  const put = (m: Map<string, Decl | null>, name: string, d: Decl) =>
    m.set(name, m.has(name) ? null : d);
  sfs.forEach((sf, file) => {
    const collect = (n: ts.Node): void => {
      const isExported = (x: ts.Node) =>
        ts.canHaveModifiers(x) &&
        (ts.getModifiers(x) ?? []).some(
          (mod) => mod.kind === ts.SyntaxKind.ExportKeyword,
        );
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isVariableDeclarationList(n.parent) &&
        (n.parent.flags & ts.NodeFlags.Const) !== 0
      ) {
        const d = { file, node: n.initializer };
        put(local[file] as Map<string, Decl | null>, n.name.text, d);
        const stmt = n.parent.parent;
        if (ts.isVariableStatement(stmt) && isExported(stmt))
          put(exported, n.name.text, d);
      }
      if (ts.isFunctionDeclaration(n) && n.name) {
        const d = { file, node: n };
        put(local[file] as Map<string, Decl | null>, n.name.text, d);
        if (isExported(n)) put(exported, n.name.text, d);
      }
      ts.forEachChild(n, collect);
    };
    collect(sf);
  });
  const lookup = (ctx: Ctx, name: string): Decl | null =>
    local[ctx.file]?.get(name) ?? exported.get(name) ?? null;

  let unknown: string[] = [];
  const hole = (e: ts.Node, ctx: Ctx) => {
    const sf = sfs[ctx.file] as ts.SourceFile;
    unknown.push(e.getText(sf).replace(/\s+/g, " ").slice(0, 60));
    return OPAQUE;
  };
  /** The text `e` evaluates to, with OPAQUE for what can't be known. */
  const compose = (e0: ts.Expression, ctx: Ctx, depth = 0): string => {
    const e = strip(e0);
    if (depth > 12) return hole(e, ctx);
    const lit = literalText(e);
    if (lit !== null) return lit;
    if (ts.isNumericLiteral(e)) return e.text;
    if (ts.isTemplateExpression(e))
      return (
        e.head.text +
        e.templateSpans
          .map((sp) => compose(sp.expression, ctx, depth + 1) + sp.literal.text)
          .join("")
      );
    // Drizzle's sql`...`: a substitution is a bound parameter unless it is a
    // Drizzle object or an SQL fragment (a name with "sql" in it, sql.raw,
    // sql.join). Unresolved fragments stay holes.
    if (ts.isTaggedTemplateExpression(e)) {
      const t = e.template;
      if (!ts.isTemplateExpression(t)) return t.text;
      if (e.tag.getText(sfs[ctx.file]) !== "sql")
        return compose(t, ctx, depth + 1);
      const sf = sfs[ctx.file] as ts.SourceFile;
      return (
        t.head.text +
        t.templateSpans
          .map((sp) => {
            const mark = unknown.length;
            const v = compose(sp.expression, ctx, depth + 1);
            if (
              v.includes(OPAQUE) &&
              !/sql|\.raw\(|\.join\(/i.test(sp.expression.getText(sf))
            ) {
              unknown.length = mark;
              return `?${sp.literal.text}`;
            }
            return v + sp.literal.text;
          })
          .join("")
      );
    }
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken)
        return (
          compose(e.left, ctx, depth + 1) + compose(e.right, ctx, depth + 1)
        );
      // `cond && "and x = ?"`: the text is the right side.
      if (op === ts.SyntaxKind.AmpersandAmpersandToken)
        return `${compose(e.right, ctx, depth + 1)} `;
      // `a ?? "b"`, `a || "b"`: either side may be the text.
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      )
        return `${compose(e.left, ctx, depth + 1)} ${compose(e.right, ctx, depth + 1)}`;
    }
    // Both branches: their names are all the query can read.
    if (ts.isConditionalExpression(e))
      return `${compose(e.whenTrue, ctx, depth + 1)} ${compose(e.whenFalse, ctx, depth + 1)}`;
    if (ts.isIdentifier(e)) {
      const bound = ctx.params.get(e.text);
      if (bound !== undefined) return bound;
      // A Drizzle table object renders as its table name.
      const table = drizzle.get(e.text)?.table;
      if (table) return table;
      const d = lookup(ctx, e.text);
      if (d && !ts.isFunctionDeclaration(d.node) && !returns(d.node))
        return compose(
          d.node as ts.Expression,
          { file: d.file, params: new Map() },
          depth + 1,
        );
      return hole(e, ctx);
    }
    if (e.kind === ts.SyntaxKind.NullKeyword) return "null";
    if (e.kind === ts.SyntaxKind.TrueKeyword) return "1";
    if (e.kind === ts.SyntaxKind.FalseKeyword) return "0";
    // A Drizzle column object (`artifacts.spaceId`) renders as table.column.
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
      const t = drizzle.get(e.expression.text);
      const col = t?.cols.get(e.name.text);
      if (t && col) return `${t.table}.${col}`;
    }
    if (ts.isCallExpression(e)) {
      // [..].join(sep) over a known array of strings.
      if (
        ts.isPropertyAccessExpression(e.expression) &&
        e.expression.name.text === "join"
      ) {
        let arr = strip(e.expression.expression);
        let arrCtx = ctx;
        // xs.map(() => "?").join(sep): one copy of what fn returns.
        if (
          ts.isCallExpression(arr) &&
          ts.isPropertyAccessExpression(arr.expression) &&
          arr.expression.name.text === "map" &&
          arr.arguments[0] &&
          returns(arr.arguments[0])
        ) {
          const fn = arr.arguments[0] as ts.ArrowFunction;
          const params = new Map(ctx.params);
          for (const p of fn.parameters)
            if (ts.isIdentifier(p.name)) params.set(p.name.text, OPAQUE);
          return (returns(fn) ?? [])
            .map((r) => compose(r, { file: ctx.file, params }, depth + 1))
            .join(" ");
        }
        // Array.from(...).join(sep): one copy is enough to read its names.
        if (ts.isCallExpression(arr)) return compose(arr, ctx, depth + 1);
        if (ts.isIdentifier(arr)) {
          const d = lookup(ctx, arr.text);
          if (d && !ts.isFunctionDeclaration(d.node)) {
            arr = strip(d.node);
            arrCtx = { file: d.file, params: new Map() };
          }
        }
        const sepArg = e.arguments[0];
        const sep = sepArg ? compose(sepArg, ctx, depth + 1) : ",";
        if (ts.isArrayLiteralExpression(arr))
          return arr.elements
            .map((x) =>
              ts.isSpreadElement(x)
                ? hole(x, arrCtx)
                : compose(x, arrCtx, depth + 1),
            )
            .join(sep);
      }
      // Array.from({ length: n }, (_, i) => `...`): one copy, with i as 0.
      if (
        ts.isPropertyAccessExpression(e.expression) &&
        ts.isIdentifier(e.expression.expression) &&
        e.expression.expression.text === "Array" &&
        e.expression.name.text === "from" &&
        e.arguments[1] &&
        returns(e.arguments[1])
      ) {
        const fn = e.arguments[1] as ts.ArrowFunction;
        const params = new Map(ctx.params);
        fn.parameters.forEach((p, i) => {
          if (ts.isIdentifier(p.name))
            params.set(p.name.text, i === 1 ? "0" : OPAQUE);
        });
        return (returns(fn) ?? [])
          .map((r) => compose(r, { file: ctx.file, params }, depth + 1))
          .join(" ");
      }
      // A function that returns SQL text, inlined with its arguments bound.
      if (ts.isIdentifier(e.expression)) {
        const d = lookup(ctx, e.expression.text);
        const fn = d?.node;
        const rets = fn ? returns(fn) : null;
        if (d && fn && rets && rets.length > 0) {
          const params = new Map<string, string>();
          const ps =
            ts.isArrowFunction(fn) ||
            ts.isFunctionExpression(fn) ||
            ts.isFunctionDeclaration(fn)
              ? fn.parameters
              : [];
          ps.forEach((p, i) => {
            if (!ts.isIdentifier(p.name)) return;
            const arg = e.arguments[i] ?? p.initializer;
            params.set(
              p.name.text,
              arg ? compose(arg, ctx, depth + 1) : OPAQUE,
            );
          });
          const inner = { file: d.file, params };
          return rets.map((r) => compose(r, inner, depth + 1)).join(" ");
        }
      }
    }
    return hole(e, ctx);
  };

  const isPlus = (n: ts.Node) =>
    ts.isBinaryExpression(n) &&
    n.operatorToken.kind === ts.SyntaxKind.PlusToken;
  return code.map((f, file) => {
    const sf = sfs[file] as ts.SourceFile;
    const line = (n: ts.Node) =>
      sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const out: Scan = { sql: [], drizzle: [] };
    const visit = (n: ts.Node): void => {
      // The top of a template or `+` chain, or a plain string literal.
      const top =
        (ts.isTemplateExpression(n) || isPlus(n) || literalText(n) !== null) &&
        !isPlus(n.parent) &&
        !ts.isTemplateSpan(n.parent);
      if (top) {
        unknown = [];
        // A tagged template is composed whole, so sql`` keeps its parameters.
        const whole = ts.isTaggedTemplateExpression(n.parent) ? n.parent : n;
        const text = compose(whole as ts.Expression, {
          file,
          params: new Map(),
        });
        const plain = text.replaceAll(OPAQUE, " ");
        if (SQLISH.test(plain)) {
          // Comments before the keyword (`/* lookup */ select ...`) don't hide it.
          const statement = STATEMENT.test(bare(plain));
          let opaque = false;
          let opaqueTable = false;
          const holes: string[] = [];
          let k = 0;
          for (
            let i = text.indexOf(OPAQUE);
            i >= 0;
            i = text.indexOf(OPAQUE, i + 1)
          ) {
            // A fragment or prose: its holes are judged where it is used.
            const kind = statement ? holeKind(text.slice(0, i)) : "value";
            if (kind === "names") opaque = true;
            if (kind === "table") opaqueTable = true;
            if (kind !== "value") holes.push(unknown[k] ?? "?");
            k++;
          }
          out.sql.push({
            line: line(n),
            ids: sqlIdents(plain),
            opaque,
            opaqueTable,
            holes,
            wildcard: readsAll(plain),
            positional: positionalInserts(plain),
            statement,
            resolved: text.includes(OPAQUE) ? null : text,
          });
        }
      }
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "sqliteTable"
      ) {
        const name = n.arguments[0] && literalText(n.arguments[0]);
        if (name) {
          const columns = new Map<string, number>();
          const cols = (c: ts.Node): void => {
            if (ts.isCallExpression(c)) {
              const first = c.arguments[0] && literalText(c.arguments[0]);
              if (first) columns.set(first.toLowerCase(), line(c));
            }
            ts.forEachChild(c, cols);
          };
          for (const a of n.arguments.slice(1)) cols(a);
          out.drizzle.push({
            table: name.toLowerCase(),
            line: line(n),
            columns,
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return { path: f.path, scan: out };
  });
}

/** One file on its own (tests). */
export const scan = (file: File): Scan =>
  (scanAll([file])[0] as { scan: Scan }).scan;

export type Scanned = { path: string; scan: Scan }[];

/**
 * How SQLite itself sees a fully resolved statement: "clean" when it prepares
 * on both the schema its code ran on and HEAD's, the error when it prepares on
 * the first and not on HEAD's (it uses something removed), and "unknown" when
 * it does not prepare on its own schema (a Durable Object's own tables, more
 * than one statement, a dialect SQLite rejects) or is not fully resolved.
 */
type Verdict = "clean" | "unknown" | { error: string };

export type Schemas = { own: DatabaseSync; head: DatabaseSync };

/** The statements of a SQL batch, split on `;` outside quotes and comments. */
export function statements(sql: string): string[] {
  const out: string[] = [];
  const token =
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|;|[^;'"`[\-/]+|[\s\S]/g;
  let cur = "";
  for (const m of sql.matchAll(token)) {
    if (m[0] === ";") {
      if (cur.trim()) out.push(cur);
      cur = "";
    } else cur += m[0];
  }
  // A trailing comment or blank is not a statement.
  if (cur.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim()) out.push(cur);
  return out;
}

function verdictOf(
  q: Query,
  db: Schemas,
  cache: Map<string, Verdict>,
): Verdict {
  if (q.resolved === null) return "unknown";
  const hit = cache.get(q.resolved);
  if (hit) return hit;
  const prepares = (d: DatabaseSync, sql: string): string | null => {
    try {
      d.prepare(sql);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  // Every statement of a batch (`exec("a; b")`), not only the first.
  let v: Verdict = "clean";
  for (const part of statements(q.resolved)) {
    if (prepares(db.own, part) !== null) {
      v = "unknown";
      break;
    }
    const error = prepares(db.head, part);
    if (error !== null && v === "clean") v = { error };
  }
  cache.set(q.resolved, v);
  return v;
}

const word = (text: string, name: string) =>
  new RegExp(`(^|[^\\w$])${name.replace(/[$]/g, "\\$")}([^\\w$]|$)`, "i").test(
    text,
  );

/** Where the code at `rev` still uses `r`; `gone` is every removal. */
export function references(
  rev: string,
  code: Scanned,
  r: Removal,
  db: Schemas,
  gone: Removal[] = [r],
  cache: Map<string, Verdict> = new Map(),
): Hit[] {
  const hits: Hit[] = [];
  for (const f of code) {
    const s = f.scan;
    const at = (line: number, why: string) =>
      hits.push({ rev, path: f.path, line, why });
    for (const d of s.drizzle) {
      if (d.table !== r.table) continue;
      if (!r.column) at(d.line, "Drizzle table");
      else if (d.columns.has(r.column))
        at(d.columns.get(r.column) ?? d.line, "Drizzle column");
    }
    for (const q of s.sql) {
      // Fragments and prose are judged inside the statements that use them.
      if (!q.statement) continue;
      const here = q.ids.has(r.table);
      const v = verdictOf(q, db, cache);
      if (v === "clean") {
        if (r.column && q.wildcard && here)
          at(q.line, "select * reads every column");
        // It prepares on HEAD's schema, but it names the removed column
        // and its table: SQLite may now bind that name to another table
        // in scope (a correlated subquery) and silently read other data.
        else if (r.column && here && q.ids.has(r.column))
          at(
            q.line,
            `names ${r.column}, which SQLite now binds elsewhere on HEAD's schema`,
          );
        continue;
      }
      if (v !== "unknown") {
        // It prepares on its own schema and not on HEAD's.
        const mine = r.column
          ? word(v.error, r.column) || word(v.error, r.table)
          : word(v.error, r.table);
        const anyone = gone.some(
          (g) =>
            word(v.error, g.table) || (g.column && word(v.error, g.column)),
        );
        if (mine || !anyone) at(q.line, `SQLite on HEAD's schema: ${v.error}`);
        continue;
      }
      // Not fully resolved, or not a statement SQLite takes on its own
      // schema: judge it by the names in it, conservatively.
      const unresolved =
        q.opaqueTable && !here
          ? ` (unresolved table name: ${q.holes.join(", ")})`
          : "";
      if (!r.column) {
        if (here) at(q.line, "SQL");
        else if (q.opaqueTable)
          at(
            q.line,
            `SQL with an unresolved table name: ${q.holes.join(", ")}`,
          );
        continue;
      }
      const maybe = here || q.opaqueTable;
      if (q.ids.has(r.column) && maybe)
        at(
          q.line,
          here
            ? "SQL"
            : `SQL naming ${r.column} with an unresolved table name: ${q.holes.join(", ")}`,
        );
      else if (q.positional.has(r.table) || q.positional.has(""))
        at(
          q.line,
          `insert with no column list writes every column${unresolved}`,
        );
      else if (q.wildcard && maybe)
        at(q.line, `select * reads every column${unresolved}`);
      else if (q.opaque && maybe)
        at(
          q.line,
          `SQL with an unresolved part where a column could be: ${q.holes.join(", ")}`,
        );
    }
  }
  return hits;
}

export const label = (r: Removal) =>
  r.column ? `${r.table}.${r.column}` : `table ${r.table}`;

/** The check itself, on already-read inputs. Returns error lines. */
export function check(input: {
  tag: string;
  target: string;
  tagMigrations: File[];
  targetMigrations: File[];
  tagCode: File[];
  targetCode: File[];
}): string[] {
  const tagDb = migrated(input.tagMigrations);
  const headDb = migrated(input.targetMigrations);
  try {
    const gone = removals(schemaIn(tagDb), schemaIn(headDb));
    const errors: string[] = [];
    if (gone.length === 0) return errors;
    const targetCode = scanAll(input.targetCode);
    const tagCode = scanAll(input.tagCode);
    const targetCache = new Map<string, Verdict>();
    const tagCache = new Map<string, Verdict>();
    for (const r of gone) {
      const seen = new Set<string>();
      const hits = [
        ...references(
          input.target,
          targetCode,
          r,
          { own: headDb, head: headDb },
          gone,
          targetCache,
        ),
        ...references(
          input.tag,
          tagCode,
          r,
          { own: tagDb, head: headDb },
          gone,
          tagCache,
        ),
      ].filter((h) => {
        const k = `${h.rev}:${h.path}:${h.line}`;
        return seen.has(k) ? false : (seen.add(k), true);
      });
      if (hits.length === 0) continue;
      const where = hits
        .slice(0, 5)
        .map((h) => `${h.rev}:${h.path}:${h.line} (${h.why})`)
        .join(", ");
      const more = hits.length > 5 ? ` and ${hits.length - 5} more` : "";
      errors.push(
        `${label(r)} is removed but still named: ${where}${more}. ${GUIDANCE}`,
      );
    }
    return errors;
  } finally {
    tagDb.close();
    headDb.close();
  }
}

// --- git plumbing -------------------------------------------------------

function gitIn(root: string) {
  return (args: string[], input?: string) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      input,
      maxBuffer: 256 * 1024 * 1024,
    });
}

/** Every blob under `dir` at `rev` whose path passes `keep`. */
export function filesAt(
  root: string,
  rev: string,
  dir: string,
  keep: (path: string) => boolean,
): File[] {
  const git = gitIn(root);
  const entries = git(["ls-tree", "-r", "-z", rev, "--", `${dir}/`])
    .split("\0")
    .filter(Boolean)
    .map((l) => {
      const [meta, path] = l.split("\t");
      const [, type, sha] = (meta ?? "").split(" ");
      return { type, sha, path: path ?? "" };
    })
    .filter((e) => e.type === "blob" && keep(e.path));
  if (entries.length === 0) return [];
  const out = execFileSync("git", ["-C", root, "cat-file", "--batch"], {
    input: `${entries.map((e) => e.sha).join("\n")}\n`,
    maxBuffer: 256 * 1024 * 1024,
  });
  const files: File[] = [];
  let at = 0;
  for (const e of entries) {
    const nl = out.indexOf(10, at);
    const header = out.subarray(at, nl).toString("utf8");
    const size = Number(header.split(" ")[2]);
    if (!Number.isFinite(size)) throw new Error(`git cat-file: ${header}`);
    files.push({
      path: e.path,
      text: out.subarray(nl + 1, nl + 1 + size).toString("utf8"),
    });
    at = nl + 1 + size + 1;
  }
  return files;
}

const isMigration = (p: string) => /\/\d{4}_[^/]*\.sql$/.test(p);
const isCode = (p: string) => /\.tsx?$/.test(p) && !p.endsWith(".d.ts");

export function newestTag(root: string, target: string): string {
  const tags = gitIn(root)(["tag", "--merged", target, "--list", "v*"])
    .split("\n")
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  const num = (t: string) => t.slice(1).split(".").map(Number);
  tags.sort((a, b) => {
    const [x, y] = [num(a), num(b)];
    for (let i = 0; i < 3; i++)
      if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  });
  const tag = tags.at(-1);
  if (!tag)
    throw new Error(
      `no release tag vX.Y.Z is merged into ${target} (is the checkout shallow? fetch tags)`,
    );
  return tag;
}

export function run(root: string, tagEnv?: string, target = "HEAD"): string[] {
  const tag = tagEnv || newestTag(root, target);
  return check({
    tag,
    target,
    tagMigrations: filesAt(root, tag, MIGRATIONS, isMigration),
    targetMigrations: filesAt(root, target, MIGRATIONS, isMigration),
    tagCode: filesAt(root, tag, CODE, isCode),
    targetCode: filesAt(root, target, CODE, isCode),
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const root =
    process.env.ROOT || join(dirname(fileURLToPath(import.meta.url)), "../..");
  try {
    const errors = run(root, process.env.TAG, process.env.TARGET || "HEAD");
    for (const e of errors) {
      console.log(`::error title=Non-additive migration::${e}`);
      console.error(e);
    }
    if (errors.length) process.exit(1);
    console.log(
      "ok: every removed column and table is unnamed in this and the previous release",
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`::error title=Non-additive migration check::${msg}`);
    console.error(msg);
    process.exit(1);
  }
}
