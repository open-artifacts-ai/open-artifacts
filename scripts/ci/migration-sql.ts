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
// The source of a hole that stands for a `{ sql, params }` fragment made
// elsewhere in the code, not for arbitrary text.
export const FRAGMENT = "\u0002fragment: ";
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
  /** Holds a fragment made elsewhere: its text is some SQL the code writes. */
  fragment: boolean;
  /** This text is itself such a fragment. */
  fragmentRoot?: boolean;
  wildcard: boolean;
  positional: Set<string>;
  resolved: string | null;
};

/** A raw substitution, even after '=', is SQL. Keep only actual value slots
 * (quoted strings and a VALUES tuple) out of the conservative name check. */
function holeKind(
  end: string,
  open: { values: boolean } | undefined,
): "table" | "names" | "value" {
  if (
    TABLE.test(end) ||
    /\b(?:from|join|into|update|table)\s+\S+\.\s*$/i.test(end)
  )
    return "table";
  return open?.values ? "value" : "names";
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
  let fragment = false;
  let opaque = false;
  // The normalized statement is built piecewise: matching a pattern against
  // a growing string is quadratic on a long statement. Only its end and its
  // innermost open parenthesis decide what comes next.
  const pieces: string[] = [];
  let end = "";
  const open: { values: boolean }[] = [];
  const append = (piece: string) => {
    for (const ch of piece) {
      if (ch === "(") open.push({ values: /\bvalues\s*$/i.test(end) });
      else if (ch === ")") open.pop();
      end = (end + ch).slice(-256);
    }
    pieces.push(piece);
  };
  // The text before this point when what it ends with is not blank.
  const tail = () => (/\S/.test(end) ? end : pieces.join(""));
  const record = (index: string) => {
    if (sources[Number(index)]?.startsWith(FRAGMENT)) {
      fragment = true;
      return;
    }
    const kind = holeKind(tail(), open[open.length - 1]);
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
      t.startsWith("'") &&
      !TABLE.test(tail()) &&
      !tail().trimEnd().endsWith(".");
    if (t.includes(CATALOG) && !isComment && !value && TABLE.test(tail()))
      catalogTable = true;
    if (t.includes(OPAQUE) && !isComment && !value)
      for (const [, index] of t.matchAll(HOLE)) record(index);
    // CAST(x AS text) and x AS text don't read a column named text.
    // This also matters for opaque statements that SQLite can't prepare.
    const alias = /\bas\s*$/i.test(tail());
    if (isComment || t.includes(OPAQUE)) append(" ");
    else if (value) append("''");
    else if (quoted(t) || t.startsWith("'")) {
      const name = unquote(t);
      if (!alias) ids.add(name);
      append(`"${name.replaceAll('"', '""')}"`);
    } else {
      if (!alias && /^[A-Za-z_\u0080-\uFFFF]/.test(t)) ids.add(t.toLowerCase());
      append(t);
    }
  }
  const shape = pieces.join("");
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
      fragment,
      wildcard: wildcard(shape),
      positional: positional(shape),
      resolved:
        opaque || opaqueTable || catalogTable || fragment
          ? null
          : sql.replace(HOLE, "?"),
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

/** SELECT *, w.* and RETURNING *, excluding count(*) and multiplication,
 * and a star over a derived table or a CTE defined in the statement: that
 * expands the subquery's own select list, which is checked where it is. */
function wildcard(shape: string): boolean {
  return (
    /(?:\bselect\b(?:\s+(?:all|distinct)\b)?|\breturning\b|,|\.)\s*\*(?=\s*(?:,|\bfrom\b|\)|;|$))/i.test(
      shape,
    ) && readsBaseColumns(shape)
  );
}

/** Whether a `{ sql, params }` fragment contains a `*` that could expand
 * columns of a base table (either inside a base-table SELECT/RETURNING or as
 * a bare/qualified projection fragment such as `*`, `w.*`, or `id, *`).
 * Multiplication (`a * b`) and `count(*)` are not wildcards. */
export function fragmentHasWildcard(sql: string): boolean {
  const pieces: string[] = [];
  for (const [t] of sql.matchAll(TOKEN)) {
    if (comment(t)) pieces.push(" ");
    else if (t.startsWith("'")) pieces.push("''");
    else pieces.push(t);
  }
  const shape = pieces.join("");
  if (!shape.includes("*")) return false;
  if (readsBaseColumns(shape)) return true;
  const toks = [...shape.matchAll(TOKEN)]
    .map((m) => m[0])
    .filter((t) => t.trim() && !comment(t));
  // Check for any wildcard `*` outside a SELECT/WITH statement (e.g. a bare
  // projection fragment `"*"`, `"w.*"`, or `"id, *"` spliced into SELECT).
  let depth = 0;
  let inSelect = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] as string;
    const l = t.toLowerCase();
    if (t === "(") depth++;
    else if (t === ")") depth = Math.max(0, depth - 1);
    else if (t === ";") inSelect = false;
    else if (depth === 0 && (l === "select" || l === "with")) inSelect = true;
    else if (t === "*") {
      const prev = toks[i - 1];
      const next = toks[i + 1];
      // count(*) is an aggregate, not a column wildcard.
      if (prev === "(" && next === ")" && /^count$/i.test(toks[i - 2] ?? ""))
        continue;
      if (
        !inSelect &&
        (prev === undefined ||
          prev === "," ||
          prev === "." ||
          /^(?:select|distinct|all|returning)$/i.test(prev))
      )
        return true;
    }
  }
  return false;
}

const CLAUSE_END = new Set([
  "where",
  "group",
  "order",
  "limit",
  "window",
  "having",
]);
const SET_OP = new Set(["union", "intersect", "except"]);
const JOIN_WORD = new Set([
  "join",
  "left",
  "right",
  "full",
  "inner",
  "outer",
  "cross",
  "natural",
]);
type Source = { alias: string | null; derived: boolean };
type Select = {
  phase: "projection" | "from" | "rest";
  stars: (string | null)[];
  sources: Source[];
  expect: boolean;
  on: boolean;
};

/** Whether some star expands the columns of a base table (or of something
 * this scan cannot see into). Fails closed on anything it does not follow. */
function readsBaseColumns(shape: string): boolean {
  const toks = [...shape.matchAll(TOKEN)]
    .map((m) => m[0])
    .filter((t) => t.trim() && !comment(t));
  const name = (t: string) => (quoted(t) ? unquote(t) : t.toLowerCase());
  const keyword = (t: string | undefined) => {
    const l = (t ?? "").toLowerCase();
    return (
      CLAUSE_END.has(l) ||
      SET_OP.has(l) ||
      JOIN_WORD.has(l) ||
      l === "on" ||
      l === "using" ||
      l === "returning"
    );
  };
  const exempt = (s: Select) =>
    s.stars.every((star) =>
      star === null
        ? s.sources.length > 0 && s.sources.every((x) => x.derived)
        : s.sources.some((x) => x.alias === star && x.derived),
    );
  let bad = false;
  const run = (start: number, inheritedCtes: ReadonlySet<string>): number => {
    let i = start;
    let cur: Select | null = null;
    let returning = false;
    let localCtes = new Set(inheritedCtes);
    const close = () => {
      if (cur && !exempt(cur)) bad = true;
      cur = null;
    };
    // The parenthesis at toks[i], read as a derived table or skipped whole.
    const group = (at: number): { next: number; derived: boolean } => {
      const first = (toks[at + 1] ?? "").toLowerCase();
      const end = run(at + 1, localCtes);
      return {
        next: end + 1,
        derived: first === "select" || first === "with" || first === "values",
      };
    };
    while (i < toks.length) {
      const t = toks[i] as string;
      const l = t.toLowerCase();
      if (t === ")") {
        close();
        return i;
      }
      if (t === ";") {
        close();
        returning = false;
        localCtes = new Set(inheritedCtes);
        i++;
        continue;
      }
      if (l === "with") {
        close();
        returning = false;
        i++;
        const recursive = (toks[i] ?? "").toLowerCase() === "recursive";
        if (recursive) i++;
        while (i < toks.length) {
          const cteTok = toks[i];
          if (!cteTok || !/^[A-Za-z_"`[]/.test(cteTok)) break;
          const cteName = name(cteTok);
          i++;
          // Optional CTE column list: `c(a, b) AS (...)`
          if (toks[i] === "(") i = run(i + 1, localCtes) + 1;
          if ((toks[i] ?? "").toLowerCase() !== "as") break;
          i++;
          if ((toks[i] ?? "").toLowerCase() === "not") i++;
          if ((toks[i] ?? "").toLowerCase() === "materialized") i++;
          if (toks[i] !== "(") break;
          if (recursive) localCtes.add(cteName);
          i = run(i + 1, localCtes) + 1;
          localCtes.add(cteName);
          if (toks[i] === ",") {
            i++;
            continue;
          }
          break;
        }
        continue;
      }
      if (l === "select") {
        close();
        returning = false;
        cur = {
          phase: "projection",
          stars: [],
          sources: [],
          expect: false,
          on: false,
        };
        i++;
        continue;
      }
      if (l === "returning") {
        close();
        returning = true;
        i++;
        continue;
      }
      if (returning && t === "*") {
        const prev = toks[i - 1] ?? "";
        if (/^(?:returning|,)$/i.test(prev) || prev === ".") bad = true;
      }
      const s: Select | null = cur;
      if (s && s.phase === "projection") {
        if (l === "from") {
          s.phase = "from";
          s.expect = true;
          i++;
          continue;
        }
        if (t === "*") {
          const prev = toks[i - 1] ?? "";
          if (/^(?:select|distinct|all|,)$/i.test(prev)) s.stars.push(null);
          else if (prev === "." && toks[i - 2])
            s.stars.push(name(toks[i - 2] as string));
        }
      } else if (s && s.phase === "from") {
        if (SET_OP.has(l)) {
          close();
          i++;
          continue;
        }
        if (CLAUSE_END.has(l)) {
          s.phase = "rest";
          i++;
          continue;
        }
        if (l === "join" || t === ",") {
          s.expect = true;
          s.on = false;
          i++;
          continue;
        }
        if (l === "on" || l === "using") {
          s.on = true;
          s.expect = false;
          i++;
          continue;
        }
        if (s.expect && !s.on) {
          if (JOIN_WORD.has(l)) {
            i++;
            continue;
          }
          s.expect = false;
          let source: Source;
          if (t === "(") {
            const g = group(i);
            source = { alias: null, derived: g.derived };
            i = g.next;
          } else {
            const nm = name(t);
            if (toks[i + 1] === ".") {
              // Schema-qualified table (`main.widgets`): never a CTE.
              const tbl = toks[i + 2] ? name(toks[i + 2] as string) : nm;
              source = { alias: tbl, derived: false };
              i += toks[i + 2] ? 3 : 2;
            } else if (toks[i + 1] === "(") {
              // A table-valued function reads whatever it returns.
              const g = group(i + 1);
              source = { alias: nm, derived: false };
              i = g.next;
            } else {
              source = { alias: nm, derived: localCtes.has(nm) };
              i++;
            }
          }
          if (/^as$/i.test(toks[i] ?? "")) i++;
          const alias = toks[i];
          if (
            alias &&
            /^[A-Za-z_"`[]/.test(alias) &&
            !keyword(alias) &&
            !/^from$/i.test(alias)
          ) {
            source.alias = name(alias);
            i++;
          }
          s.sources.push(source);
          continue;
        }
      }
      if (t === "(") {
        i = run(i + 1, localCtes) + 1;
        continue;
      }
      i++;
    }
    close();
    return i;
  };
  run(0, new Set());
  return bad;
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
