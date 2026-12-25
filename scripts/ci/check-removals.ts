// PR and merge-group check (#3711): database migrations are additive. A
// migration may remove or rename a column or table only as the second step of
// the two-release pattern, with no person in the loop:
//   1. a release ships that no longer reads or writes the name;
//   2. a later migration drops it.
// The check applies every server migration, in order, to an in-memory SQLite
// twice: the newest stable release tag's set and HEAD's. A table or column the
// tag's schema has and HEAD's lacks is a removal (a rename removes the old
// name). Each removal passes only when the server code names it neither at
// HEAD nor at the tag. Each composed SQL statement in apps/server/src is
// checked independently, along with Drizzle table and column declarations.
// Quoted SQL values and plain identifiers in TypeScript do not count.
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
import {
  type DrizzleIndex,
  type File,
  literalText,
  sqlScanner,
} from "./migration-composition.ts";
import { CATALOG, type Query, withoutParameters } from "./migration-sql.ts";

export type { DrizzleIndex } from "./migration-composition.ts";
export {
  positionalInserts,
  readsAll,
  sqlIdents,
  statements,
} from "./migration-sql.ts";

export const MIGRATIONS = "apps/server/migrations";
export const CODE = "apps/server/src";
export const GUIDANCE =
  "Database migrations are additive. To remove or rename a column or table, first ship a release that no longer reads or writes it, then drop it in a later release.";

export type { File } from "./migration-composition.ts";
export type Schema = Map<string, Set<string>>;
export type Removal = { table: string; column?: string };
export type Hit = { rev: string; path: string; line: number; why: string };

const internal = (t: string) =>
  t.startsWith("sqlite_") || t.startsWith("_cf_") || t === "d1_migrations";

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

type Scan = {
  /** One entry per statement, even inside a composed batch. */
  sql: Query[];
  /** Drizzle: sqliteTable("t", ...) and the column names declared in it. */
  drizzle: { table: string; line: number; columns: Map<string, number> }[];
};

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
 * Scans every file for SQL. Strings, templates and `+` chains are composed:
 * local and imported constants, `[...].join()`,
 * both branches of a ternary, Drizzle table and column objects, and calls to
 * functions that return SQL (with their arguments bound). What is left is a
 * hole; a hole where a column or table name could go makes the query opaque.
 */
export function scanAll(
  code: File[],
  libs: File[] = [],
  modules?: string,
): Scanned {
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
  const scanSql = sqlScanner(sfs, drizzle, libs, modules);
  const result = code.map((f, file) => {
    const sf = sfs[file] as ts.SourceFile;
    const line = (n: ts.Node) =>
      sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const out: Scan = { sql: [], drizzle: [] };
    const visit = (n: ts.Node): void => {
      out.sql.push(...scanSql(n));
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
  }) as Scanned;
  result.fragments = scanSql.fragments();
  return result;
}

/** One file on its own (tests). */
export const scan = (file: File): Scan =>
  (scanAll([file])[0] as { scan: Scan }).scan;

export type Scanned = { path: string; scan: Scan }[] & {
  /** The SQL words of every `{ sql, params }` made in the code. */
  fragments?: { words: Set<string>; known: boolean };
};

/**
 * How SQLite itself sees a fully resolved statement: "clean" when it prepares
 * on both the schema its code ran on and HEAD's, the error when it prepares on
 * the first and not on HEAD's (it uses something removed), and "unknown" when
 * it does not prepare on its own schema (a Durable Object's own tables,
 * a dialect SQLite rejects) or is not fully resolved. A "clean" statement
 * still needs its pre-drop column bindings checked.
 */
type Verdict = "clean" | "unknown" | { error: string };

type Bindings = Map<string, [string, string][]>;
export type Schemas = {
  own: DatabaseSync;
  head: DatabaseSync;
  before?: Bindings;
  /** What the code's own SQL text names, for a fragment made elsewhere. */
  vocabulary?: Vocabulary;
};
/** A `{ sql, params }` fragment is SQL the code writes somewhere, so one that
 * cannot be followed to its source can only say what some SQL text says. If
 * a fragment's own text is not fully known, it could say anything. */
export type Vocabulary = { names: Set<string>; known: boolean };
export function vocabularyOf(code: Scanned): Vocabulary {
  const names = new Set<string>(code.fragments?.words);
  let known = code.fragments?.known ?? true;
  for (const { scan } of code)
    for (const q of scan.sql) {
      for (const id of q.ids) names.add(id);
      if (q.fragmentRoot && (q.opaque || q.opaqueTable || q.catalogTable))
        known = false;
    }
  return { names, known };
}

/** Successful preparation on both schemas does not prove that the name
 * still binds to the same table. Ask SQLite what each candidate actually
 * read before the drop, even for a query found only at HEAD. One subprocess
 * covers both revisions and all removals. Unknowns retain the name check. */
function bindingsBeforeDrop(
  db: DatabaseSync,
  code: Scanned,
  gone: Removal[],
): Bindings {
  const candidates = new Set<string>();
  for (const { scan } of code) {
    for (const q of scan.sql) {
      if (
        q.resolved &&
        gone.some((r) => r.column && (q.wildcard || q.ids.has(r.column)))
      )
        candidates.add(q.resolved);
    }
  }
  const sql = [...candidates];
  if (!sql.length) return new Map();
  // Recreate just the released schema. Virtual tables create their own shadow
  // tables, and indexes with no SQL are created by their table's constraints.
  const schema = db
    .prepare(`select sql from sqlite_schema
    where sql is not null and name not glob 'sqlite_*'
      and tbl_name not in (select name from pragma_table_list where type = 'shadow')
    order by type <> 'table', rowid`)
    .all()
    .map((row) => row.sql);
  const output = execFileSync(
    "python3",
    [fileURLToPath(new URL("./migration-bindings.py", import.meta.url))],
    {
      input: JSON.stringify({ schema, statements: sql.map(withoutParameters) }),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const rows = JSON.parse(output) as ([string, string][] | null)[];
  const bindings: Bindings = new Map();
  rows.forEach((cols, i) => {
    if (cols) bindings.set(sql[i], cols);
  });
  return bindings;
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
  let v: Verdict = "unknown";
  if (prepares(db.own, q.resolved) === null) {
    const error = db.own === db.head ? null : prepares(db.head, q.resolved);
    v = error === null ? "clean" : { error };
  }
  cache.set(q.resolved, v);
  return v;
}

const word = (text: string, name: string) =>
  new RegExp(
    `(^|[^\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w$]|$)`,
    "i",
  ).test(text);

/** On an incomplete statement keep the table-local, conservative rule.
 * Do not pool possible names from another statement, even in one exec. */
function possibleReference(
  q: Query,
  r: Removal,
  vocabulary?: Vocabulary,
): string | undefined {
  const here = q.ids.has(r.table);
  if (
    q.fragment &&
    (!vocabulary?.known || vocabulary.names.has(r.column ?? r.table))
  )
    return `SQL fragment made elsewhere that could name ${r.column ?? r.table}`;
  const parts = q.holes.join(", ");
  if (!r.column) {
    if (here) return "SQL";
    if (q.opaqueTable) return `SQL with an unresolved table name: ${parts}`;
    return;
  }
  // Snapshot copies discover the live schema. An explicit column, a
  // wildcard or a positional write still depends on that column.
  const maybe = here || q.opaqueTable || q.catalogTable;
  const unresolved =
    q.opaqueTable && !here ? ` (unresolved table name: ${parts})` : "";
  if (q.ids.has(r.column) && maybe)
    return here || q.catalogTable
      ? "SQL"
      : `SQL naming ${r.column} with an unresolved table name: ${parts}`;
  if (
    q.positional.has(r.table) ||
    q.positional.has("") ||
    q.positional.has(CATALOG)
  )
    return `insert with no column list writes every column${unresolved}`;
  if (q.wildcard && maybe) return `select * reads every column${unresolved}`;
  if (q.opaque && maybe)
    return `SQL with an unresolved part where a column could be: ${parts}`;
}

function reference(
  q: Query,
  r: Removal,
  db: Schemas,
  gone: Removal[],
  cache: Map<string, Verdict>,
) {
  const v = verdictOf(q, db, cache);
  if (v === "unknown") return possibleReference(q, r, db.vocabulary);
  if (v !== "clean") {
    // SQLite rejected the old statement. Attribute the error to the named
    // removal, or fail closed if SQLite's message names none of them.
    const named = (g: Removal) =>
      word(v.error, g.table) || (g.column && word(v.error, g.column));
    if (named(r) || !gone.some(named))
      return `SQLite on HEAD's schema: ${v.error}`;
    return;
  }
  if (!r.column || (!q.wildcard && !q.ids.has(r.column))) return;
  const reads = q.resolved && db.before?.get(q.resolved);
  if (!reads) return possibleReference(q, r, db.vocabulary);
  if (!reads.some(([t, c]) => t === r.table && c === r.column)) return;
  if (q.wildcard) return "select * reads every column";
  return `names ${r.column}, which SQLite now binds elsewhere on HEAD's schema`;
}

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
      const why = reference(q, r, db, gone, cache);
      if (!why) continue;
      // Preserve the parameter at the helper definition in diagnostics,
      // but require a reference in the actual composed statement.
      const source = q.template && possibleReference(q.template, r);
      at(q.line, source && source !== why ? `${source}, ${why}` : why);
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
  /** Workspace package sources the code imports, read to resolve its SQL. */
  tagLibs?: File[];
  targetLibs?: File[];
  /** Directory whose node_modules hold the packages' type declarations. */
  modules?: string;
}): string[] {
  const tagDb = migrated(input.tagMigrations);
  const headDb = migrated(input.targetMigrations);
  try {
    const gone = removals(schemaIn(tagDb), schemaIn(headDb));
    const errors: string[] = [];
    if (gone.length === 0) return errors;
    const targetCode = scanAll(
      input.targetCode,
      input.targetLibs,
      input.modules,
    );
    const tagCode = scanAll(input.tagCode, input.tagLibs, input.modules);
    const before = bindingsBeforeDrop(tagDb, [...tagCode, ...targetCode], gone);
    const targetVocabulary = vocabularyOf(targetCode);
    const tagVocabulary = vocabularyOf(tagCode);
    const targetCache = new Map<string, Verdict>();
    const tagCache = new Map<string, Verdict>();
    for (const r of gone) {
      const seen = new Set<string>();
      const hits = [
        ...references(
          input.target,
          targetCode,
          r,
          { own: headDb, head: headDb, before, vocabulary: targetVocabulary },
          gone,
          targetCache,
        ),
        ...references(
          input.tag,
          tagCode,
          r,
          { own: tagDb, head: headDb, before, vocabulary: tagVocabulary },
          gone,
          tagCache,
        ),
      ].filter((h) => {
        const k = `${h.rev}:${h.path}:${h.line}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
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
const isLib = (p: string) =>
  /^packages\/[^/]+\/src\/.+\.ts$/.test(p) &&
  !p.endsWith(".d.ts") &&
  !/\.(?:test|spec)\.ts$/.test(p);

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
    modules: root,
    tagLibs: filesAt(root, tag, "packages", isLib),
    targetLibs: filesAt(root, target, "packages", isLib),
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
