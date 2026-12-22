// Use the same SQLite tokens for splitting batches, hiding comments, and
// inspecting names. A '--' or ';' inside a quoted value is just text.
const SQL_TOKEN =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\[[^\]]*(?:\]|$)|[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|[:@$][\w$]+|\?\d*|\s+|./g;
const comment = (s: string) => s.startsWith("--") || s.startsWith("/*");
const quoted = (s: string) => /^["`[]/.test(s);
const unquote = (s: string) =>
  s
    .slice(1, -1)
    .replaceAll(s[0] + s[0], s[0])
    .toLowerCase();

const STATEMENT =
  /^\s*(?:\(\s*)*(?:explain\s+(?:query\s+plan\s+)?)?(?:select|insert|update|delete|replace|with|create|alter|drop|pragma|values)\b/i;
const TABLE = /\b(?:from|join|into|update|table)\s*$/i;

/** Split outside quotes and comments, including before unresolved fragments. */
export function statements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let nonempty = false;
  for (const { 0: token, index } of sql.matchAll(TOKEN)) {
    if (token === ";") {
      if (nonempty) out.push(sql.slice(start, index));
      start = index + 1;
      nonempty = false;
    } else if (token.trim() && !comment(token)) nonempty = true;
  }
  if (nonempty) out.push(sql.slice(start));
  return out;
}

// Mark unresolved substitutions with their index so that inlining a parameter
// twice or splitting a batch cannot shift the source of a later diagnostic.
export const OPAQUE = "\u0000";
// A table enumerated from SQLite's own schema (for example during a
// snapshot) is different from a table name supplied by an unknown caller.
export const CATALOG = "\u0001";
const HOLE = new RegExp(`${OPAQUE}(\\d+)${OPAQUE}`, "g");
const TOKEN = new RegExp(`${HOLE.source}|${SQL_TOKEN.source}`, "g");

export type Query = {
  line: number;
  /** Source template, for parameters specialized at known helper calls. */
  template?: Query;
  ids: Set<string>;
  opaque: boolean;
  opaqueTable: boolean;
  catalogTable: boolean;
  holes: string[];
  wildcard: boolean;
  positional: Set<string>;
  resolved: string | null;
};

/** A raw substitution, even after '=', is SQL. Keep only actual value slots
 * (quoted strings and a VALUES tuple) out of the conservative name check. */
function holeKind(before: string): "table" | "names" | "value" {
  if (
    TABLE.test(before) ||
    /\b(?:from|join|into|update|table)\s+\S+\.\s*$/i.test(before)
  )
    return "table";
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    if (before[i] === ")") depth++;
    else if (before[i] === "(") {
      if (!depth)
        return /\bvalues\s*$/i.test(before.slice(0, i)) ? "value" : "names";
      depth--;
    }
  }
  return "names";
}

/** Inspect one statement at a time. Preserve names in identifier positions
 * (SQLite even accepts FROM 'widgets'), never strings in value positions. */
function inspect(sql: string, line: number, sources: string[]) {
  const ids = new Set<string>();
  const holes: string[] = [];
  const head: string[] = [];
  let headGlued = false;
  let opaqueTable = false;
  let catalogTable = false;
  let opaque = false;
  let shape = "";
  const record = (index: string) => {
    const kind = holeKind(shape);
    if (kind === "value") return;
    if (kind === "table") opaqueTable = true;
    else opaque = true;
    holes.push(sources[Number(index)] ?? "?");
  };
  for (const m of sql.matchAll(TOKEN)) {
    const t = m[0];
    const isComment = comment(t);
    if (!isComment && t.trim() && head.length < 2) {
      head.push(t);
      if (head.length === 2) {
        const next = sql[(m.index ?? 0) + t.length];
        headGlued = next === OPAQUE || next === CATALOG;
      }
    }
    const value =
      t.startsWith("'") && !TABLE.test(shape) && !shape.trimEnd().endsWith(".");
    if (t.includes(CATALOG) && !isComment && !value && TABLE.test(shape))
      catalogTable = true;
    if (t.includes(OPAQUE) && !isComment && !value)
      for (const [, index] of t.matchAll(HOLE)) record(index);
    // CAST(x AS text) and x AS text don't read a column named text.
    // This also matters for opaque statements that SQLite can't prepare.
    const alias = /\bas\s*$/i.test(shape);
    if (isComment || t.includes(OPAQUE)) shape += " ";
    else if (value) shape += "''";
    else if (quoted(t) || t.startsWith("'")) {
      const name = unquote(t);
      if (!alias) ids.add(name);
      shape += `"${name.replaceAll('"', '""')}"`;
    } else {
      if (!alias && /^[A-Za-z_\u0080-\uFFFF]/.test(t)) ids.add(t.toLowerCase());
      shape += t;
    }
  }
  return {
    shape,
    // SQLite forbids an unquoted reserved keyword as UPDATE's target table, so
    // prose like "Update from Alice: ..." is never a SQL statement. A glued
    // substitution (e.g. `UPDATE from${suffix}`) is still a valid identifier.
    isSql:
      STATEMENT.test(shape) &&
      !(
        !headGlued &&
        /^update$/i.test(head[0] ?? "") &&
        /^from$/i.test(head[1] ?? "")
      ),
    query: {
      line,
      ids,
      opaque,
      opaqueTable,
      catalogTable,
      holes,
      wildcard: wildcard(shape),
      positional: positional(shape),
      resolved:
        opaque || opaqueTable || catalogTable ? null : sql.replace(HOLE, "?"),
    },
  };
}

export function queries(sql: string, line: number, sources: string[]): Query[] {
  const out: Query[] = [];
  for (const part of statements(sql)) {
    const { isSql, query } = inspect(part, line, sources);
    if (isSql) out.push(query);
  }
  return out;
}

/** SELECT *, w.* and RETURNING *, excluding count(*) and multiplication. */
function wildcard(shape: string): boolean {
  return /(?:\bselect\b(?:\s+(?:all|distinct)\b)?|\breturning\b|,|\.)\s*\*(?=\s*(?:,|\bfrom\b|\)|$))/i.test(
    shape,
  );
}

const NAME = String.raw`(?:"(?:""|[^"])*"|[A-Za-z_][\w$]*)`;
const INSERT = new RegExp(
  String.raw`\b(?:insert|replace)\s+(?:or\s+[a-z]+\s+)?into\s+(?:(?:${NAME})\s*\.\s*)?(${NAME})?\s+(?:as\s+${NAME}\s+)?(?:values|select|with|default)\b`,
  "gi",
);

/** Tables written positionally. An empty name denotes a dynamic table. */
function positional(shape: string): Set<string> {
  const out = new Set<string>();
  for (const m of shape.matchAll(INSERT)) {
    const table = m[1] ?? "";
    out.add(quoted(table) ? unquote(table) : table.toLowerCase());
  }
  return out;
}

export const sqlIdents = (sql: string) => inspect(sql, 1, []).query.ids;
export const readsAll = (sql: string) => inspect(sql, 1, []).query.wildcard;
export const positionalInserts = (sql: string) =>
  inspect(sql, 1, []).query.positional;

/** Stand in for bind parameters during EXPLAIN. Names are resolved at prepare
 * time, independently of parameter values. Keep quoted text intact. */
export function withoutParameters(sql: string): string {
  return sql.replace(TOKEN, (token) =>
    /^[:@$?]/.test(token) ? " NULL " : token,
  );
}
