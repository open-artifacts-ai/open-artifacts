// SQLite validates the syntax separately in check-migrations-additive. Here
// we only recognize operations whose shape is known to preserve existing rows.
export const NON_ADDITIVE_MARK = "-- oa:non-additive";
export const ADDITIVE_REVIEWED_MARK = "-- oa:additive-reviewed";

export function migrationMarker(sql: string) {
  return sql.split("\n", 1)[0].trimEnd();
}

export function hasMigrationVerification(sql: string): boolean {
  for (const match of sql.matchAll(/--[^\n]*|\/\*[\s\S]*?\*\/|\s+|./g)) {
    const part = match[0];
    if (/^-- oa:verify[ \t]+\S/.test(part)) return true;
    if (part.trim() && !part.startsWith("--") && !part.startsWith("/*")) break;
  }
  return false;
}

function tokenize(sql: string): string[] | null {
  if (sql.includes("\0") || sql.includes("\uFFFD")) return null;
  const tokens: string[] = [];
  // Quoted values cannot supply keywords or statement boundaries. A lone
  // opening delimiter reaching the fallback means the input was truncated.
  const lex =
    /--[^\n]*|\/\*[\s\S]*?\*\/|\/\*|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[\w$]+|\s+|./gs;
  for (const [part] of sql.matchAll(lex)) {
    if (part === "/*") return null;
    if (part.startsWith("--") || part.startsWith("/*") || !part.trim())
      continue;
    if ("'\"`[".includes(part[0])) {
      if (part.length === 1) return null;
      // Retain the delimiter so a quoted name never acts as a keyword.
      tokens.push(part[0] === "'" ? "'" : part);
    } else {
      tokens.push(part.toUpperCase());
    }
  }
  return tokens;
}

const identifier = (word: string) =>
  !!word && (/^[A-Z_][\w$]*$/.test(word) || '"`['.includes(word[0]));

function nameOf(word: string) {
  if (!'"`['.includes(word[0])) return word;
  const inner = word.slice(1, -1);
  const name =
    word[0] === "[" ? inner : inner.replaceAll(word[0].repeat(2), word[0]);
  // SQLite folds ASCII case only.
  return name.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function afterName(words: string[], start: number) {
  if (!identifier(words[start])) return -1;
  if (words[start + 1] !== ".") return start + 1;
  return identifier(words[start + 2]) ? start + 3 : -1;
}

// SQLite qualifies the index name, not the table after ON. Keep schemas
// distinct even when a quoted identifier itself contains a dot.
function tableKey(words: string[], end: number, table = words[end - 1]) {
  const schema = words[end - 2] === "." ? nameOf(words[end - 3]) : "MAIN";
  return JSON.stringify([schema, nameOf(table)]);
}

type Migration = {
  created: Set<string>;
  nullable: Map<string, Set<string>>;
};

// Replace each parenthesized expression with one token. Keep its position
// so DEFAULT (expr) and functions in an index never look like bare values.
function topLevel(words: string[], start: number) {
  const result: string[] = [];
  let depth = 0;
  for (const word of words.slice(start)) {
    if (word === ")" && depth === 0) break;
    if (depth === 0) result.push(word);
    if (word === "(") depth++;
    if (word === ")") depth--;
  }
  return result;
}

function addColumn(words: string[], op: number, migration: Migration) {
  const column = op + (words[op + 1] === "COLUMN" ? 2 : 1);
  if (!identifier(words[column])) return "unreadable";
  const terms = topLevel(words, column + 1);
  let required = false;
  let nonNullDefault = false;
  let hasDefault = false;
  for (const [i, term] of terms.entries()) {
    const next = terms[i + 1];
    if (
      term === "UNIQUE" ||
      term === "STORED" ||
      (term === "PRIMARY" && next === "KEY")
    )
      return "column_constraint";
    if (term === "ON" && next === "CONFLICT" && terms[i + 2] === "REPLACE")
      return "replace";
    if (term === "NOT" && next === "NULL" && terms[i - 1] !== "IS")
      required = true;
    if (term !== "DEFAULT") continue;
    if (hasDefault) return "column_default";
    hasDefault = true;
    if (next === "NULL") continue;
    const number = next === "+" || next === "-" ? terms[i + 2] : next;
    if (
      next !== "'" &&
      !/^(?:0X[0-9A-F]+|(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?)$/.test(number)
    )
      return "column_default";
    nonNullDefault = true;
  }
  if (required && !nonNullDefault) return "not_null";
  if (terms.includes("REFERENCES") && nonNullDefault) return "references";
  // A virtual generated value can be non-NULL even without a DEFAULT.
  if (!nonNullDefault && !terms.includes("AS")) {
    const table = tableKey(words, op);
    const columns = migration.nullable.get(table) ?? new Set<string>();
    columns.add(nameOf(words[column]));
    migration.nullable.set(table, columns);
  }
  return null;
}

function uniqueIndex(words: string[], on: number, migration: Migration) {
  if (!identifier(words[on + 1]) || words[on + 2] !== "(") return "unknown";
  const table = tableKey(words, on, words[on + 1]);
  if (migration.created.has(table)) return null;
  const columns = migration.nullable.get(table);
  if (columns) {
    const terms = topLevel(words, on + 3);
    for (const [i, term] of terms.entries()) {
      if (
        (i === 0 || terms[i - 1] === ",") &&
        (i === terms.length - 1 || terms[i + 1] === ",") &&
        identifier(term) &&
        columns.has(nameOf(term))
      )
        return null;
    }
  }
  return "unique_index";
}

function classify(words: string[], migration: Migration): string | null {
  const [verb, kind, third] = words;
  switch (verb) {
    case "SELECT":
      return kind ? null : "unreadable";
    case "CREATE": {
      if (words.some((w, i) => w === "CONFLICT" && words[i + 1] === "REPLACE"))
        return "replace";
      const compound =
        (kind === "VIRTUAL" && third === "TABLE") ||
        (kind === "UNIQUE" && third === "INDEX");
      if (!compound && !["TABLE", "INDEX", "VIEW"].includes(kind))
        return "unknown";
      let start = compound ? 3 : 2;
      if (
        words[start] === "IF" &&
        words[start + 1] === "NOT" &&
        words[start + 2] === "EXISTS"
      )
        start += 3;
      const end = afterName(words, start);
      if (end < 0 || !words[end]) return "unreadable";
      switch (compound ? third : kind) {
        case "INDEX":
          if (words[end] !== "ON" || !words.includes("(")) return "unknown";
          return kind === "UNIQUE" ? uniqueIndex(words, end, migration) : null;
        case "VIEW":
          return words.includes("AS") ? null : "unknown";
        default:
          if (
            kind === "VIRTUAL"
              ? words[end] !== "USING"
              : !["(", "AS"].includes(words[end])
          )
            return "unknown";
          migration.created.add(tableKey(words, end));
          return null;
      }
    }
    case "DROP":
      if (kind === "TABLE") return "drop_table";
      if (kind !== "INDEX") return "unknown";
      return afterName(
        words,
        third === "IF" && words[3] === "EXISTS" ? 4 : 2,
      ) === words.length
        ? null
        : "unreadable";
    case "ALTER": {
      if (kind !== "TABLE") return "unknown";
      const op = afterName(words, 2);
      if (words[op] === "RENAME") return "rename";
      if (words[op] === "DROP") return "drop_column";
      if (words[op] !== "ADD") return "unknown";
      return addColumn(words, op, migration);
    }
    case "INSERT": {
      if (kind === "OR" && third === "REPLACE") return "replace";
      const into = kind === "OR" && third === "IGNORE" ? 3 : 1;
      if (words[into] !== "INTO") return "unknown";
      if (words.some((w, i) => w === "DO" && words[i + 1] === "UPDATE"))
        return "upsert";
      const end = afterName(words, into + 1);
      return end > 0 &&
        words.slice(end).some((w) => w === "SELECT" || w === "VALUES")
        ? null
        : "unknown";
    }
    case "REPLACE":
    case "UPDATE":
    case "DELETE":
      return verb.toLowerCase();
    default:
      return "unknown";
  }
}

export function nonAdditiveReason(sql: string): string | null {
  if (migrationMarker(sql) === NON_ADDITIVE_MARK) return "marker";
  const tokens = tokenize(sql);
  if (!tokens?.length) return "unreadable";
  const migration: Migration = { created: new Set(), nullable: new Map() };
  let start = 0;
  let depth = 0;
  let trigger = false;
  let body = false;
  let seen = false;
  for (let i = 0; i <= tokens.length; i++) {
    const word = tokens[i];
    if (word === "(") depth++;
    if (word === ")" && --depth < 0) return "unreadable";
    if (depth) {
      // SQLite permits semicolons in strings, never within an expression.
      if (word === ";" || !word) return "unreadable";
      continue;
    }
    if (
      !body &&
      word === "TRIGGER" &&
      tokens[start] === "CREATE" &&
      (i === start + 1 ||
        (i === start + 2 && ["TEMP", "TEMPORARY"].includes(tokens[start + 1])))
    )
      trigger = true;
    if (trigger && word === "BEGIN") {
      if (!tokens.slice(start, i).includes("ON")) return "unreadable";
      trigger = false;
      body = true;
      start = i + 1;
      continue;
    }
    if (word && word !== ";") continue;
    if (trigger || (body && (!word || i === start || tokens[start] === "END")))
      return "unreadable";
    if (i > start) {
      const reason = classify(tokens.slice(start, i), migration);
      if (reason) return reason;
      seen = true;
    }
    start = i + 1;
    // Only END immediately following a body statement's semicolon closes
    // the trigger. Nested CASE ... END expressions remain in that statement.
    if (body && tokens[start] === "END") {
      body = false;
      start++;
      i++;
      if (tokens[start] && tokens[start] !== ";") return "unreadable";
    }
  }
  return seen ? null : "unreadable";
}

// Keep the PR contract and the guard comparing release tags in sync.
// Additive review cannot disguise destructive operations as safe.
export function migrationReviewError(sql: string): string | null {
  const marker = migrationMarker(sql);
  if (
    (marker === NON_ADDITIVE_MARK || marker === ADDITIVE_REVIEWED_MARK) &&
    !hasMigrationVerification(sql)
  )
    return "describe the verification plan in a -- oa:verify <text> header before the first statement";
  if (marker === NON_ADDITIVE_MARK) return null;
  const reason = nonAdditiveReason(sql);
  if (!reason) return null;
  return `${reason} requires ${NON_ADDITIVE_MARK} and -- oa:verify <text>. Otherwise make the SQL structurally additive (optional ${ADDITIVE_REVIEWED_MARK} with verification). Drops and renames also require the two-release check (pnpm check-migrations-additive).`;
}
