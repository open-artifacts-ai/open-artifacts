import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// The scanner behind page-readers-lint.test.ts: finds every read of data that
// hangs off a page, and says whether the guard is in the same statement.
//
// A guard counts only when it removes the row: it sits in WHERE, in an INNER
// join's ON, or in an EXISTS / IN of the WHERE (it FILTERS). A guard in a
// LEFT, RIGHT, FULL or CROSS join's ON never counts (the preserved row
// survives), nor one under OR or NOT, nor one that is only projected as a
// column. Or it REDACTS: every returned column that comes from a page-linked
// table (every watched table and all its columns) is wrapped in
// `case when <guard> then <column> end`; one unwrapped page-linked column
// fails. Wildcard reads (`select *`, `a.*`, drizzle's `select().from(artifacts)`)
// release every column, so only a filter counts.
//
// A store read (runtimeStub, idFromName, FILES.get, any DO or R2 accessor)
// passes only when its target is the value of authorizedPage(<proof>, <the
// action the proof was minted for>) in the same function, directly or through
// a variable; never access.artifact.id or another expression.
//
// A query shape the scan cannot classify (a CTE, a UNION, a subquery in FROM,
// SQL built by a helper or by concatenation, a dynamic fragment) never passes
// on its own: it needs its own marker.
//
// A read that is not guarded is listed one by one: a marker comment on its
// statement, `// page-read-ok: <class> <reason>`. A second read in the same
// function needs a marker of its own; a marker no read needs is stale.

/** D1 tables whose rows describe a page (raw names; drizzle identifiers below). */
const TABLES = [
  "artifact_asks",
  "held_requests",
  "held_request_items",
  "agent_listens",
  "inbox_items",
  "inbox_later",
  "inbox_mutes",
  "chat_messages",
  "chat_pictures",
  "comment_pictures",
  "push_pending",
  "follows",
  "role_follows",
  "versions",
  "artifact_search",
  "user_words",
  "artifact_ask_slots",
];
const DRIZZLE = [
  "artifactAsks",
  "heldRequests",
  "heldRequestItems",
  "agentListens",
  "inboxItems",
  "inboxLater",
  "inboxMutes",
  "chatMessages",
  "chatPictures",
  "commentPictures",
  "pushPending",
  "follows",
  "versions",
];

const RAW_TABLE = new RegExp(
  `\\b(?:from|join)\\s+(?:\\$\\{\\s*)?(${[...TABLES, ...DRIZZLE].join("|")})\\b`,
  "gi",
);
const PROTECTED = "title|description|thumbnail_version|has_thumbnail";
// A literal that reads artifacts and names the words a page carries.
const RAW_ARTIFACT_WORDS = new RegExp(
  `\\b(?:from|join)\\s+artifacts\\b[\\s\\S]*\\b(?:${PROTECTED})\\b|\\b(?:${PROTECTED})\\b[\\s\\S]*\\b(?:from|join)\\s+artifacts\\b`,
  "i",
);
const RAW_ARTIFACTS = /\b(?:from|join)\s+artifacts\b/i;
const DRIZZLE_JOIN = new Set(["from", "leftJoin", "innerJoin", "rightJoin"]);

const GUARD_NAMES = new Set([
  "pageCanSql",
  "pageCanQuery",
  "levelSql",
  "listFilterSql",
  "readsSharesSql",
  "publicServableSql",
  "publicServableRaw",
]);
const GUARD =
  /\b(?:pageCanSql|pageCanQuery|levelSql|listFilterSql|readsSharesSql|publicServableSql|publicServableRaw)\s*\(|\bpublicServable(?:Sql|Raw)\b/;

/** Store reads: DO threads, the doc room, R2 files. */
const STORE_READ =
  /\.comments(?:List|GetWithLatest|Get|Participants|OpenMentions|TargetStates|ReplyTargets|TypedFirsts|HeldTargets|HeldCanon|HeldScan|AskAuthors|Status)\s*\(|\.markdown\s*\(|\bFILES\s*\.\s*(?:get|head|list)\s*\(/;

export const CLASSES = [
  "after-authorize",
  "after-guard",
  "fragment",
  "not-page-data",
  "oversight",
  "own-rows",
  "per-recipient",
  "public",
  "signed",
  "system",
  "writer",
] as const;

export type Marker = {
  file: string;
  line: number;
  class: string;
  reason: string;
  /** Source offset of the comment: how a read finds the marker on its statement. */
  pos: number;
};

export type Hit = {
  file: string;
  unit: string;
  kind: "sql" | "store";
  /** What matched (a table, or the store call). */
  what: string;
  line: number;
  guarded: boolean;
  /** The marker on the read's statement, when it has one. */
  marker: Marker | null;
  /** The first line of the statement a marker goes above. */
  anchorLine: number;
};

export type Scan = {
  hits: Hit[];
  markers: Marker[];
  /** Markers some unguarded read stands on. */
  used: Set<Marker>;
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

const isStringy = (n: ts.Node) =>
  ts.isStringLiteral(n) ||
  ts.isNoSubstitutionTemplateLiteral(n) ||
  ts.isTemplateExpression(n);

const isFn = (p: ts.Node): p is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(p) ||
  ts.isMethodDeclaration(p) ||
  ts.isArrowFunction(p) ||
  ts.isFunctionExpression(p);

/** The name of the nearest enclosing function, method or variable function. */
function unitOf(n: ts.Node): string {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) &&
      p.name &&
      ts.isIdentifier(p.name)
    )
      return p.name.text;
    if (
      (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) &&
      ts.isVariableDeclaration(p.parent) &&
      ts.isIdentifier(p.parent.name)
    )
      return p.parent.name.text;
  }
  // Module level: the declared name, else "<module>".
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent)
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name))
      return p.name.text;
  return "<module>";
}

/**
 * The statement a read belongs to: climb through the call chain it sits in
 * (property access, calls, awaits, parentheses, string concatenation) and stop
 * at an array, an object, a function or a statement.
 */
function statementOf(n: ts.Node): ts.Node {
  let cur = n;
  for (;;) {
    const p = cur.parent;
    if (!p) return cur;
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isAwaitExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTaggedTemplateExpression(p) ||
      ts.isTemplateSpan(p) ||
      ts.isTemplateExpression(p) ||
      (ts.isBinaryExpression(p) &&
        p.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
      (ts.isPropertyAccessExpression(p) && p.expression === cur) ||
      ts.isCallExpression(p)
    ) {
      cur = p;
      continue;
    }
    return cur;
  }
}

/** The statement that carries a read's marker: the member of a statement list (or class) it sits in. */
function anchorOf(n: ts.Node): ts.Node {
  let cur = n;
  while (cur.parent) {
    const p = cur.parent;
    if (
      ts.isBlock(p) ||
      ts.isSourceFile(p) ||
      ts.isModuleBlock(p) ||
      ts.isCaseClause(p) ||
      ts.isDefaultClause(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p)
    )
      return cur;
    cur = p;
  }
  return cur;
}

// ---- guard position: does it filter, or redact, or only project?

type Where = "filter" | "redact" | "other";

type Frame = {
  clause: string | null;
  join: string;
  or: boolean;
  opener: string;
};

const OPENER_OK = /^(?:and|where|on|having|exists|in|)$/;

/**
 * The clause a position is in, from the SQL text before it (paren-aware).
 * "filter" only when the guard removes the row: the clause is WHERE / HAVING /
 * an INNER join's ON, not under OR, and every enclosing level is the same kind
 * of clause reached through a plain group, EXISTS or IN (never NOT, a
 * function, a select list or a FROM).
 */
function clauseBefore(text: string, after = ""): Where | null {
  const t = text
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\$\{[^}]*\}/g, "?")
    .toLowerCase();
  const stack: Frame[] = [
    { clause: null, join: "inner", or: false, opener: "" },
  ];
  const re =
    /\(|\)|\b(?:(left|right|full|cross|natural|inner)\s+(?:outer\s+)?)?(join)\b|\b(select|from|where|on|having|group by|order by|limit|set|values|returning|or|union|with)\b/g;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const top = stack[stack.length - 1] as Frame;
    if (m[0] === "(") {
      const before = /(?:^|[^\w])((?:not\s+)?[a-z_]\w*)\s*$/.exec(
        t.slice(0, m.index),
      );
      stack.push({
        clause: null,
        join: "inner",
        or: false,
        opener: (before?.[1] ?? "").replace(/\s+/g, " "),
      });
    } else if (m[0] === ")") {
      if (stack.length > 1) stack.pop();
    } else if (m[2]) {
      top.clause = "join";
      top.join = m[1] ?? "inner";
      top.or = false;
    } else if (m[3] === "or") top.or = true;
    else if (m[3] === "union") top.clause = "union";
    else {
      top.clause = m[3] ?? null;
      top.or = false;
    }
  }
  // The effective clause of a frame: a bare group inherits its parent's.
  const eff = (i: number): { clause: string | null; join: string } => {
    for (let k = i; k >= 0; k--) {
      const f = stack[k] as Frame;
      if (f.clause) return { clause: f.clause, join: f.join };
    }
    return { clause: null, join: "inner" };
  };
  const inner = stack[stack.length - 1] as Frame;
  const here = eff(stack.length - 1);
  if (!here.clause) return null;
  if (here.clause === "select")
    return /\bcase\s+when\s*\(?\s*$/.test(t) ? "redact" : "other";
  const removes = (c: { clause: string | null; join: string }) =>
    c.clause === "where" ||
    c.clause === "having" ||
    (c.clause === "on" && c.join === "inner");
  if (!removes(here)) return "other";
  if (inner.or || /^\s*or\b/.test(after)) return "other";
  for (let i = stack.length - 1; i >= 1; i--) {
    const f = stack[i] as Frame;
    const parent = stack[i - 1] as Frame;
    // A group that opened a select (subquery) is reached through EXISTS or IN.
    if (!OPENER_OK.test(f.opener)) return "other";
    const pe = eff(i - 1);
    if (!removes(pe) || parent.or) return "other";
    if (f.clause === "select" && !/^(?:exists|in)$/.test(f.opener))
      return "other";
  }
  return "filter";
}

/**
 * The SQL text of template `t` before the substitution that holds `occ`:
 * literal text only, earlier substitutions kept as `${...}` for clauseBefore;
 * and the literal text right after it.
 */
function textAround(
  t: ts.TemplateExpression,
  occ: ts.Node,
  src: ts.SourceFile,
): { before: string; after: string } {
  let text = t.head.text;
  for (const span of t.templateSpans) {
    if (
      occ.getStart(src) >= span.expression.getStart(src) &&
      occ.getEnd() <= span.expression.getEnd()
    )
      return { before: text, after: span.literal.text };
    text += `\${${span.expression.getText(src)}}${span.literal.text}`;
  }
  return { before: text, after: "" };
}

/** Where a guard occurrence sits, climbing from it to `root`. */
function whereIs(occ: ts.Node, root: ts.Node, src: ts.SourceFile): Where {
  for (let p: ts.Node | undefined = occ.parent; p; p = p.parent) {
    if (ts.isTemplateExpression(p)) {
      const { before, after } = textAround(p, occ, src);
      const w = clauseBefore(before, after);
      if (w) return w;
    }
    if (
      ts.isCallExpression(p) &&
      ts.isIdentifier(p.expression) &&
      (p.expression.text === "or" || p.expression.text === "not")
    )
      return "other";
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression)) {
      const name = p.expression.name.text;
      const at = p.arguments.findIndex(
        (a) =>
          occ.getStart(src) >= a.getStart(src) && occ.getEnd() <= a.getEnd(),
      );
      if (at >= 0 && (name === "where" || name === "having")) return "filter";
      // Only an INNER join's ON removes the row; the others keep the left one.
      if (at >= 1 && name === "innerJoin") return "filter";
    }
    if (p === root) break;
  }
  return "other";
}

/** Guard calls and guard-const references inside `root`. */
function guardOccurrences(
  root: ts.Node,
  guardNames: ReadonlySet<string>,
): ts.Node[] {
  const out: ts.Node[] = [];
  const walk = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      GUARD_NAMES.has(n.expression.text)
    )
      out.push(n);
    else if (
      ts.isIdentifier(n) &&
      (guardNames.has(n.text) || n.text.startsWith("publicServable")) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !ts.isVariableDeclaration(n.parent) &&
      !ts.isImportSpecifier(n.parent)
    )
      out.push(n);
    ts.forEachChild(n, walk);
  };
  walk(root);
  return out;
}

/** Top-level comma-split of a select list. */
function splitList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of list) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Every select list of a raw statement (text between `select` and its `from`). */
function selectLists(text: string): string[] {
  const out: string[] = [];
  const re = /\bselect\b([\s\S]*?)\bfrom\b/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] ?? "");
  return out;
}

const WILDCARD_ITEM = /^\s*(?:\w+\.)?\*\s*$/;
const isWildcardList = (list: string) =>
  splitList(list.replace(/\b\w+\s*\(\s*\*\s*\)/g, "0")).some((i) =>
    WILDCARD_ITEM.test(i),
  );

const PAGE_LINKED = new Set<string>([...TABLES, "artifacts"]);
const SQL_WORDS = new Set(
  "as null case when then else end and or not is in like between distinct exists true false asc desc cast integer text real".split(
    " ",
  ),
);
const NOT_ALIAS = new Set(
  "where on left right inner outer cross full natural join group order limit having union select set using".split(
    " ",
  ),
);

/** The select list of the outermost select and its FROM text, or null when the statement does not start as a plain select. */
function outerSelect(text: string): { list: string; rest: string } | null {
  const m = /^\s*select\b/i.exec(text);
  if (!m) return null;
  let depth = 0;
  const re = /\(|\)|\bfrom\b/gi;
  const start = m[0].length;
  for (let x = re.exec(text); x; x = re.exec(text)) {
    if (x.index < start) continue;
    if (x[0] === "(") depth++;
    else if (x[0] === ")") depth--;
    else if (depth === 0)
      return {
        list: text.slice(start, x.index),
        rest: text.slice(x.index + x[0].length),
      };
  }
  return null;
}

/** alias (or name) -> table for every FROM / JOIN source of the statement. */
function sources(rest: string): Map<string, string> | null {
  const out = new Map<string, string>();
  const re = /\b(?:from|join)\s+([a-z_]\w*)(?:\s+(?:as\s+)?([a-z_]\w*))?/gi;
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const table = (m[1] ?? "").toLowerCase();
    const al = (m[2] ?? "").toLowerCase();
    out.set(al && !NOT_ALIAS.has(al) ? al : table, table);
    out.set(table, table);
  }
  return /\b(?:from|join)\s*[(${]/i.test(rest) ? null : out;
}

/**
 * Whether every returned column that comes from a page-linked table is wrapped
 * in `case when <guard> then ... end`. A column that cannot be traced to a
 * table, a wildcard, and a dynamic fragment all fail.
 */
function allPageColumnsRedacted(
  text: string,
  guardExprs: ReadonlySet<string>,
): boolean {
  const body = text.replace(/^[`'"]|[`'"]$/g, "");
  const sel = outerSelect(body);
  if (!sel) return false;
  const src = sources(sel.rest);
  if (!src) return false;
  const tables = new Set(src.values());
  for (const item of splitList(sel.list)) {
    const w =
      /^\s*case\s+when\s*\$\{([^}]*)\}\s*then\b([\s\S]*)\bend\b\s*(?:as\s+\w+)?\s*$/i.exec(
        item,
      );
    if (w && guardExprs.has((w[1] ?? "").trim())) {
      const then = w[2] ?? "";
      if (/\belse\b(?!\s+null\b)/i.test(then) || then.includes("${"))
        return false;
      continue;
    }
    if (item.includes("${")) return false;
    const plain = item
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/\bas\s+\w+\s*$/i, "")
      .replace(/\b\d+\b/g, "");
    if (/\*/.test(plain)) {
      if ([...tables].some((x) => PAGE_LINKED.has(x))) return false;
      continue;
    }
    for (const m of plain.matchAll(/\b([a-z_]\w*)\.([a-z_]\w*)\b/gi)) {
      const table = src.get((m[1] ?? "").toLowerCase());
      if (!table || PAGE_LINKED.has(table)) return false;
    }
    const bare = plain
      .replace(/\b[a-z_]\w*\.[a-z_]\w*\b/gi, "")
      .replace(/\b[a-z_]\w*\s*\(/gi, "(");
    for (const m of bare.matchAll(/\b([a-z_]\w*)\b/gi)) {
      const word = (m[1] ?? "").toLowerCase();
      if (SQL_WORDS.has(word)) continue;
      if (tables.size !== 1 || PAGE_LINKED.has([...tables][0] ?? ""))
        return false;
    }
  }
  return true;
}

/**
 * A statement shape the scan cannot classify: a CTE, a UNION, a subquery in
 * FROM or JOIN, SQL joined from pieces, or a `${...}` fragment that is neither
 * a guard nor a list of placeholders.
 */
function unclassifiable(
  lit: ts.Node,
  src: ts.SourceFile,
  guardExprs: ReadonlySet<string>,
): boolean {
  // The SQL text itself: the substitutions are judged one by one below.
  const text = lit.getText(src).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "?");
  if (
    ts.isBinaryExpression(lit.parent) &&
    lit.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
  )
    return true;
  if (/^[`'"]\s*\(?\s*with\b/i.test(text) || /\bunion\b/i.test(text))
    return true;
  if (/\b(?:from|join)\s*\(/i.test(text)) return true;
  if (ts.isTemplateExpression(lit))
    for (const span of lit.templateSpans) {
      const e = span.expression.getText(src).trim();
      if (guardExprs.has(e)) continue;
      // drizzle's sql`...`: a substitution is a bound value or a column,
      // unless it is raw or nested SQL text.
      if (ts.isTaggedTemplateExpression(lit.parent)) {
        if (/\bsql\.raw\s*\(|\bsql\s*`/.test(e)) return true;
        continue;
      }
      if (
        /^[\w.]+\.map\(\(\)\s*=>\s*["']\?["']\)\.join\(\s*["'],["']\s*\)$/.test(
          e,
        )
      )
        continue;
      return true;
    }
  return false;
}

// ---- proofs: a read inside a function that takes an Authorized<"action"> proof

type ProofScope = {
  /** proof parameter -> the one action its type names */
  proofs: Map<string, string>;
  /** constants holding authorizedPage(<proof>, <that action>) */
  vars: Set<string>;
};

const strip = (n: ts.Node): ts.Node => {
  let x = n;
  while (
    ts.isParenthesizedExpression(x) ||
    ts.isAsExpression(x) ||
    ts.isNonNullExpression(x) ||
    ts.isAwaitExpression(x)
  )
    x = x.expression;
  return x;
};

/** authorizedPage(<proof param>, "<the proof's own action>"). */
function isAuthorizedCall(n: ts.Node, scope: ProofScope): boolean {
  const c = strip(n);
  if (
    !ts.isCallExpression(c) ||
    !ts.isIdentifier(c.expression) ||
    c.expression.text !== "authorizedPage"
  )
    return false;
  const [p, a] = c.arguments;
  if (!p || !a || !ts.isIdentifier(p) || !ts.isStringLiteralLike(a))
    return false;
  return scope.proofs.get(p.text) === a.text;
}

/** The nearest enclosing function that takes a proof, with the constants that hold its page id. */
function proofScope(n: ts.Node): ProofScope | null {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (!isFn(p)) continue;
    const proofs = new Map<string, string>();
    for (const q of p.parameters) {
      const m =
        q.type && /\bAuthorized\s*<\s*"([^"]+)"\s*>/.exec(q.type.getText());
      if (m?.[1] && ts.isIdentifier(q.name)) proofs.set(q.name.text, m[1]);
    }
    if (proofs.size === 0) continue;
    const scope: ProofScope = { proofs, vars: new Set() };
    const walk = (x: ts.Node): void => {
      if (
        ts.isVariableDeclaration(x) &&
        ts.isIdentifier(x.name) &&
        x.initializer &&
        ts.isVariableDeclarationList(x.parent) &&
        x.parent.flags & ts.NodeFlags.Const &&
        isAuthorizedCall(x.initializer, scope)
      )
        scope.vars.add(x.name.text);
      ts.forEachChild(x, walk);
    };
    if (p.body) walk(p.body);
    return scope;
  }
  return null;
}

/** The target is the return value of authorizedPage(proof, action): the call, a constant holding it, or a key built only from those. */
function isAuthorizedTarget(n: ts.Node, scope: ProofScope): boolean {
  const x = strip(n);
  if (isAuthorizedCall(x, scope)) return true;
  if (ts.isIdentifier(x)) return scope.vars.has(x.text);
  if (ts.isTemplateExpression(x))
    return x.templateSpans.every((s) =>
      isAuthorizedTarget(s.expression, scope),
    );
  return false;
}

/** The statement spells the authorized page id: the call or a constant that holds it. */
function mentionsAuthorized(n: ts.Node, scope: ProofScope): boolean {
  let hit = false;
  const walk = (x: ts.Node): void => {
    if (hit) return;
    if (isAuthorizedCall(x, scope)) hit = true;
    else if (
      ts.isIdentifier(x) &&
      scope.vars.has(x.text) &&
      !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)
    )
      hit = true;
    else ts.forEachChild(x, walk);
  };
  walk(n);
  return hit;
}

/** The expression a store read names its page (or file) by, if it is spelled in the call. */
function storeTarget(call: ts.CallExpression): ts.Node | null {
  const callee = call.expression.getText();
  if (/\bFILES\s*\.\s*(?:get|head|list)$/.test(callee))
    return call.arguments[0] ?? null;
  if (
    ts.isIdentifier(call.expression) &&
    call.expression.text === "runtimeStub"
  )
    return call.arguments[1] ?? null;
  if (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === "idFromName"
  )
    return call.arguments[0] ?? null;
  let found: ts.Node | null = null;
  const walk = (x: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(x)) {
      const f = x.expression;
      if (ts.isIdentifier(f) && f.text === "runtimeStub")
        found = x.arguments[1] ?? null;
      else if (ts.isPropertyAccessExpression(f) && f.name.text === "idFromName")
        found = x.arguments[0] ?? null;
    }
    if (!found) ts.forEachChild(x, walk);
  };
  walk(call.expression);
  return found;
}

export function scanReaders(root: string): Scan {
  const hits: Hit[] = [];
  const markers: Marker[] = [];
  const used = new Set<Marker>();
  for (const file of files(root)) {
    const rel = relative(root, file).split("\\").join("/");
    if (rel.startsWith("db/")) continue;
    const text = readFileSync(file, "utf8");
    const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (n: ts.Node) =>
      src.getLineAndCharacterOfPosition(n.getStart()).line + 1;

    // The markers of this file, by comment offset.
    const here = new Map<number, Marker>();
    const MARK = /\/\/\s*page-read-ok:[^\n]*/g;
    for (let m = MARK.exec(text); m; m = MARK.exec(text)) {
      const body = /\/\/\s*page-read-ok:\s*(\S+)\s*(.*)$/.exec(m[0]);
      const mk: Marker = {
        file: rel,
        line: src.getLineAndCharacterOfPosition(m.index).line + 1,
        class: body?.[1] ?? "",
        reason: (body?.[2] ?? "").trim(),
        pos: m.index,
      };
      here.set(m.index, mk);
      markers.push(mk);
    }
    const markerOn = (anchor: ts.Node): Marker | null => {
      for (const r of ts.getLeadingCommentRanges(text, anchor.getFullStart()) ??
        []) {
        const mk = here.get(r.pos);
        if (mk) return mk;
      }
      return null;
    };

    // Local consts whose initializer holds a guard: a statement that uses the
    // name carries the guard (const g = pageCanQuery(...); `... ${g.sql}`).
    const guardNames = new Set<string>();
    const collect = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        GUARD.test(n.initializer.getText(src))
      )
        guardNames.add(n.name.text);
      ts.forEachChild(n, collect);
    };
    collect(src);

    const exprsOf = (occs: ts.Node[]) =>
      new Set(
        occs.flatMap((o) => [
          o.getText(src).trim(),
          ...(ts.isPropertyAccessExpression(o.parent) &&
          o.parent.expression === o
            ? [o.parent.getText(src)]
            : []),
        ]),
      );

    /** Guarded: a filter, or every page-linked column redacted (never for a wildcard); never for a shape the scan cannot classify. */
    const guardedSql = (
      stmt: ts.Node,
      lit: ts.Node | null,
      wildcard: boolean,
    ): boolean => {
      const all = guardOccurrences(stmt, guardNames);
      const exprs = exprsOf(all);
      if (lit && isStringy(lit) && unclassifiable(lit, src, exprs))
        return false;
      const occs = all.map((o) => ({ o, w: whereIs(o, stmt, src) }));
      if (occs.some((x) => x.w === "filter")) return true;
      if (wildcard) return false;
      if (!occs.some((x) => x.w === "redact")) return false;
      // Redaction counts only when every page-linked column is wrapped.
      if (lit && isStringy(lit))
        return allPageColumnsRedacted(lit.getText(src), exprs);
      return false;
    };

    const push = (n: ts.Node, kind: Hit["kind"], what: string, ok: boolean) => {
      const scope = !ok ? proofScope(n) : null;
      let viaProof = false;
      if (scope) {
        if (kind === "store" && ts.isCallExpression(n)) {
          const target = storeTarget(n);
          viaProof = target ? isAuthorizedTarget(target, scope) : false;
        } else viaProof = mentionsAuthorized(statementOf(n), scope);
      }
      const guarded = ok || viaProof;
      const mk = guarded ? null : markerOn(anchorOf(n));
      if (mk) used.add(mk);
      hits.push({
        file: rel,
        unit: unitOf(n),
        kind,
        what,
        line: lineOf(n),
        guarded,
        marker: mk,
        anchorLine:
          src.getLineAndCharacterOfPosition(anchorOf(n).getStart()).line + 1,
      });
    };

    const PAGE_IDS = new Set<string>(["artifacts", ...DRIZZLE]);
    /** Every field of the select that names a page-linked table is a `case when <guard> then ... end` template. */
    const drizzleRedacted = (sel: ts.CallExpression): boolean => {
      const arg = sel.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
      for (const prop of arg.properties) {
        if (!ts.isPropertyAssignment(prop)) return false;
        let linked = false;
        const walk = (x: ts.Node): void => {
          if (
            ts.isPropertyAccessExpression(x) &&
            ts.isIdentifier(x.expression) &&
            PAGE_IDS.has(x.expression.text)
          )
            linked = true;
          ts.forEachChild(x, walk);
        };
        walk(prop.initializer);
        if (!linked) continue;
        const init = prop.initializer;
        const ok =
          ts.isTaggedTemplateExpression(init) &&
          ts.isTemplateExpression(init.template) &&
          /^\s*case\s+when\s*$/i.test(init.template.head.text) &&
          init.template.templateSpans.length > 0 &&
          guardOccurrences(
            (init.template.templateSpans[0] as ts.TemplateSpan).expression,
            guardNames,
          ).length > 0 &&
          !/\belse\b(?!\s+null\b)/i.test(
            init.template.templateSpans.map((x) => x.literal.text).join(" "),
          );
        if (!ok) return false;
      }
      return true;
    };

    const visit = (n: ts.Node): void => {
      // 1. SQL text: a string or template that reads a page-linked table.
      if (isStringy(n) && !isStringy(n.parent)) {
        const t = n.getText(src).replace(/delete\s+from\s+\w+/gi, "");
        RAW_TABLE.lastIndex = 0;
        const m = RAW_TABLE.exec(t);
        const wild = selectLists(t).some(isWildcardList);
        if (m?.[1]) push(n, "sql", m[1], guardedSql(statementOf(n), n, wild));
        else if (RAW_ARTIFACT_WORDS.test(t))
          push(
            n,
            "sql",
            "artifacts.title",
            guardedSql(statementOf(n), n, wild),
          );
        else if (RAW_ARTIFACTS.test(t) && wild)
          push(n, "sql", "artifacts.*", guardedSql(statementOf(n), n, true));
      }
      // 2. drizzle: .from(T) / .leftJoin(T, ...) over a page-linked table.
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        DRIZZLE_JOIN.has(n.expression.name.text)
      ) {
        const a0 = n.arguments[0];
        if (a0 && ts.isIdentifier(a0) && DRIZZLE.includes(a0.text))
          push(n, "sql", a0.text, guardedSql(statementOf(n), null, true));
        // 2b. drizzle whole-row read of artifacts: select() with no fields,
        // or a field that is the whole table.
        if (a0 && ts.isIdentifier(a0) && a0.text === "artifacts") {
          let sel: ts.CallExpression | null = null;
          for (let x: ts.Node = n.expression.expression; ; ) {
            if (ts.isCallExpression(x)) {
              if (ts.isPropertyAccessExpression(x.expression)) {
                if (x.expression.name.text === "select") {
                  sel = x;
                  break;
                }
                x = x.expression.expression;
                continue;
              }
              break;
            }
            if (ts.isPropertyAccessExpression(x) || ts.isAwaitExpression(x)) {
              x = ts.isAwaitExpression(x) ? x.expression : x.expression;
              continue;
            }
            break;
          }
          const arg = sel?.arguments[0];
          const whole =
            sel !== null &&
            (!arg ||
              (ts.isObjectLiteralExpression(arg) &&
                arg.properties.some(
                  (p) =>
                    (ts.isSpreadAssignment(p) &&
                      /getTableColumns\(\s*artifacts\s*\)|^artifacts$/.test(
                        p.expression.getText(src),
                      )) ||
                    (ts.isPropertyAssignment(p) &&
                      ts.isIdentifier(p.initializer) &&
                      p.initializer.text === "artifacts") ||
                    (ts.isShorthandPropertyAssignment(p) &&
                      p.name.text === "artifacts"),
                )));
          if (whole)
            push(
              n,
              "sql",
              "artifacts.*",
              guardedSql(statementOf(n), null, true),
            );
        }
      }
      // 3. drizzle: artifacts.title / artifacts.description in a select.
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "artifacts" &&
        (n.name.text === "title" || n.name.text === "description")
      ) {
        for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
          if (
            ts.isCallExpression(p) &&
            ts.isPropertyAccessExpression(p.expression) &&
            p.expression.name.text === "select"
          ) {
            const stmt = statementOf(p);
            const occs = guardOccurrences(stmt, guardNames).map((o) =>
              whereIs(o, stmt, src),
            );
            // Redaction: every page-linked field of the select sits in a
            // `case when <guard> then ... end` template.
            const wrapped = drizzleRedacted(p as ts.CallExpression);
            push(
              n,
              "sql",
              `artifacts.${n.name.text}`,
              occs.includes("filter") || wrapped,
            );
            break;
          }
          if (ts.isBlock(p) || ts.isSourceFile(p)) break;
        }
      }
      // 4. store reads: the accessor (runtimeStub, idFromName) and the reads on it.
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(src);
        const m = STORE_READ.exec(`${callee}(`);
        if (m) push(n, "store", m[0].replace(/[\s(]/g, ""), false);
        else if (
          (ts.isIdentifier(n.expression) &&
            n.expression.text === "runtimeStub") ||
          (ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "idFromName")
        ) {
          // Not again when a read on it is already a hit of the same chain.
          let chain: ts.Node = n;
          let read = false;
          while (chain.parent && !read) {
            const up: ts.Node = chain.parent;
            if (
              (ts.isPropertyAccessExpression(up) && up.expression === chain) ||
              (ts.isCallExpression(up) && up.expression === chain)
            ) {
              if (
                ts.isCallExpression(up) &&
                STORE_READ.test(`${up.expression.getText(src)}(`)
              )
                read = true;
              chain = up;
            } else break;
          }
          // idFromName reaches a page's store only on the page namespaces
          // (the doc room, the artifact runtime), not the bus or directory hubs.
          let fnNode: ts.Node = n;
          while (fnNode.parent && !isFn(fnNode)) fnNode = fnNode.parent;
          const pageNs = /\b(?:DOC_ROOM|ARTIFACT_RUNTIME)\b/.test(
            fnNode.getText(src),
          );
          if (!read && (pageNs || ts.isIdentifier(n.expression)))
            push(
              n,
              "store",
              n.expression.getText(src).replace(/.*\./, ""),
              false,
            );
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return { hits, markers, used };
}
