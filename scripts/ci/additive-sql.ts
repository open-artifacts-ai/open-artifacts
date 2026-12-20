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
    /--[^\n]*|\/\*[\s\S]*?\*\/|\/\*|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$]+|\s+|./gs;
  for (const [part] of sql.matchAll(lex)) {
    if (part === "/*") return null;
    if (part.startsWith("--") || part.startsWith("/*") || !part.trim())
      continue;
    if ("'\"`[".includes(part[0])) {
      if (part.length === 1) return null;
      tokens.push("?");
    } else {
      tokens.push(part.toUpperCase());
    }
  }
  return tokens;
}

const identifier = (word: string) =>
  !!word && /^(?:[A-Z_][\w$]*|\?)$/.test(word);
function afterName(words: string[], start: number) {
  if (!identifier(words[start])) return -1;
  if (words[start + 1] !== ".") return start + 1;
  return identifier(words[start + 2]) ? start + 3 : -1;
}

function classify(words: string[]): string | null {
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
          return words[end] === "ON" && words.includes("(") ? null : "unknown";
        case "VIEW":
          return words.includes("AS") ? null : "unknown";
        default:
          return (
            kind === "VIRTUAL"
              ? words[end] === "USING"
              : ["(", "AS"].includes(words[end])
          )
            ? null
            : "unknown";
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
      return identifier(words[op + (words[op + 1] === "COLUMN" ? 2 : 1)])
        ? null
        : "unreadable";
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
      const reason = classify(tokens.slice(start, i));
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
