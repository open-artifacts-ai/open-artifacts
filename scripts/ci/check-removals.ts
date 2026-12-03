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
export function schemaOf(migrations: File[]): Schema {
  const db = new DatabaseSync(":memory:");
  try {
    for (const m of [...migrations].sort((a, b) =>
      a.path < b.path ? -1 : 1,
    )) {
      try {
        db.exec(m.text);
      } catch (e) {
        throw new Error(
          `${m.path} does not apply: ${e instanceof Error ? e.message : e}`,
        );
      }
    }
    const out: Schema = new Map();
    const tables = db
      .prepare("select name from sqlite_master where type = 'table'")
      .all() as { name: string }[];
    for (const { name } of tables) {
      if (internal(name)) continue;
      const cols = db
        .prepare(`select name from pragma_table_info(?)`)
        .all(name) as { name: string }[];
      out.set(
        name.toLowerCase(),
        new Set(cols.map((c) => c.name.toLowerCase())),
      );
    }
    return out;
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

type Scan = {
  /** One entry per SQL-looking string literal. */
  sql: { line: number; ids: Set<string> }[];
  /** Drizzle: sqliteTable("t", ...) and the column names declared in it. */
  drizzle: { table: string; line: number; columns: Map<string, number> }[];
};

const literalText = (n: ts.Node): string | null => {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
    return n.text;
  if (ts.isTemplateExpression(n))
    return [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(
      " ? ",
    );
  return null;
};

export function scan(file: File): Scan {
  const sf = ts.createSourceFile(
    file.path,
    file.text,
    ts.ScriptTarget.Latest,
    false,
    file.path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const line = (n: ts.Node) =>
    sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const out: Scan = { sql: [], drizzle: [] };
  const visit = (n: ts.Node): void => {
    const text = literalText(n);
    if (text !== null && SQLISH.test(text))
      out.sql.push({ line: line(n), ids: sqlIdents(text) });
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
        out.drizzle.push({ table: name.toLowerCase(), line: line(n), columns });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Where the code at `rev` still names `r`. */
export function references(rev: string, code: File[], r: Removal): Hit[] {
  const hits: Hit[] = [];
  for (const f of code) {
    const s = scan(f);
    for (const d of s.drizzle) {
      if (d.table !== r.table) continue;
      if (!r.column)
        hits.push({ rev, path: f.path, line: d.line, why: "Drizzle table" });
      else if (d.columns.has(r.column))
        hits.push({
          rev,
          path: f.path,
          line: d.columns.get(r.column) ?? d.line,
          why: "Drizzle column",
        });
    }
    if (!r.column) {
      for (const q of s.sql)
        if (q.ids.has(r.table))
          hits.push({ rev, path: f.path, line: q.line, why: "SQL" });
      continue;
    }
    if (!s.sql.some((q) => q.ids.has(r.table))) continue;
    for (const q of s.sql)
      if (q.ids.has(r.column))
        hits.push({ rev, path: f.path, line: q.line, why: "SQL" });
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
  const gone = removals(
    schemaOf(input.tagMigrations),
    schemaOf(input.targetMigrations),
  );
  const errors: string[] = [];
  for (const r of gone) {
    const hits = [
      ...references(input.target, input.targetCode, r),
      ...references(input.tag, input.tagCode, r),
    ];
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
