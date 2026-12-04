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
// The guard must be a conjunct of the WHERE, not only inside it: the text
// before it ends in WHERE, AND, ON or an opening group (never NOT or an
// operator), nothing after it compares it or ORs it (in raw SQL or drizzle's
// sql``), and no `or`, `not`, `notInArray` or `notExists` sits between it and
// the statement. SQL comments never count.
//
// A name is not a guard: a const counts only when its initializer IS a guard
// call (no ternary, no helper), resolved by scope (a same-named variable of
// another function is another name). A helper counts only when its returned
// expression is `and(<guard>, ...)` (never under OR), and then its calls
// carry the guard. A local array of conditions the statement spreads
// (`.where(and(...conds))`) is read element by element.
//
// The guard must check the page the read releases: the alias.column it names
// is the hit table's own page key, or an artifacts alias tied to every
// page-linked source by key equalities (`a.id = i.artifact_id`, an IN on the
// key). A source only tested in an EXISTS / IN subquery is not released.
//
// A store read (runtimeStub, idFromName, getByName, FILES.get, any DO or R2
// accessor, an alias of runtimeStub) passes only when its target is the value
// of authorizedPage(<proof>, <the action the proof was minted for>) in the
// same function, directly or through a variable that scope resolves to that
// `const`; never access.artifact.id or another expression. SQL is never
// credited by a proof: it carries the guard itself.
//
// A query shape the scan cannot classify (a CTE, a UNION, a subquery in FROM,
// SQL built by a helper or by concatenation, a dynamic fragment, a table named
// by `${...}`) never passes on its own: it needs its own marker.
//
// A read that is not guarded is listed one by one: a marker comment on its
// statement (or on its array element, object member or conditional branch),
// `// page-read-ok: <class> <reason>`. One marker covers one read: a marker
// two reads stand on fails; a marker no read needs is stale.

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
  "listed_deliveries",
  "version_contributors",
  "legacy_viewer_comments",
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
  "listedDeliveries",
  "versionContributors",
  "legacyViewerComments",
];

// An optional `<schema>.` before a table name: `main.inbox_items`.
const QUAL = '(?:["`\\[]?\\w+["`\\]]?\\s*\\.\\s*)?';
// A table after FROM, JOIN or a comma, bare, quoted, schema-qualified or `${table}`.
const RAW_TABLE = new RegExp(
  `(?:\\b(?:from|join)\\s+${QUAL}|,\\s*)(?:\\$\\{\\s*)?["\`\\[]?(${[...TABLES, ...DRIZZLE].join("|")})\\b`,
  "gi",
);
// A table name the scan cannot read: FROM / JOIN / a comma, then a substitution.
const RAW_DYNAMIC_TABLE = new RegExp(
  `\\b(?:from|join)\\s+\\$\\{(?!\\s*(?:${[...TABLES, ...DRIZZLE].join("|")})\\b)`,
  "i",
);
const PROTECTED = "title|description|thumbnail_version|has_thumbnail";
// A literal that reads artifacts and names the words a page carries.
const ART_SRC = `(?:\\b(?:from|join)\\s+${QUAL}|,\\s*)["\`\\[]?artifacts\\b`;
const RAW_ARTIFACT_WORDS = new RegExp(
  `${ART_SRC}[\\s\\S]*\\b(?:${PROTECTED})\\b|\\b(?:${PROTECTED})\\b[\\s\\S]*${ART_SRC}`,
  "i",
);
const RAW_ARTIFACTS = new RegExp(ART_SRC, "i");
const DRIZZLE_JOIN = new Set([
  "from",
  "leftJoin",
  "innerJoin",
  "rightJoin",
  "fullJoin",
]);

/** The builder methods that start a select. */
const SELECTS = new Set(["select", "selectDistinct", "selectDistinctOn"]);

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

/** The env bindings that reach a page's stores. */
const PAGE_STORES = new Set(["FILES", "ARTIFACT_RUNTIME", "DOC_ROOM"]);

/** Store reads: DO threads, the doc room, R2 files. */
const STORE_READ =
  /\.comments(?:List|GetWithLatest|Get|Participants|OpenMentions|TargetStates|ReplyTargets|TypedFirsts|HeldTargets|HeldCanon|HeldScan|AskAuthors|Status)\s*\(|\.markdown\s*\(/;

/**
 * Methods of the page's runtime stub that return nothing, a flag or a count of
 * the caller's own writing: a call through an accessor alias to any other
 * method is a read of the page's store (a write that hands back a stored
 * comment or thread releases words as much as a read does).
 */
const DO_NO_WORDS = new Set([
  "commentsHeldRetryArm",
  "commentsTake",
  "commentsUnhold",
  "commentsParticipantSet",
  "commentsTargetsWithdraw",
  "commentsFinishHeld",
  "commentsThreadReplyRefund",
  "commentsTargetSettle",
  "commentsImport",
  "setRaw",
  "delete",
  "storageSetRaw",
  "storageDelete",
  "commentsDelete",
  "scheduleIndex",
  "closeSockets",
  "destroy",
]);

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
  /** Markers more than one read stands on: a marker covers one read. */
  shared: Marker[];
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

/** Calls that only combine the conditions of one WHERE. */
const CONDITION_CALLS = new Set([
  "and",
  "or",
  "not",
  "exists",
  "notExists",
  "inArray",
  "notInArray",
]);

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
      // A call: as its callee, or as the argument of a method call
      // (`.prepare(lit)`, `.where(x)`), never as the argument of a plain
      // function: `combine(read1, read2)` is two statements.
      (ts.isCallExpression(p) &&
        (p.expression === cur ||
          ts.isPropertyAccessExpression(p.expression) ||
          (ts.isIdentifier(p.expression) &&
            CONDITION_CALLS.has(p.expression.text))))
    ) {
      cur = p;
      continue;
    }
    return cur;
  }
}

/**
 * The places a read's marker may go, innermost first: an element of an array,
 * a member of an object and a branch of a conditional (so two reads in one
 * statement can each carry their own), then the statement that holds it (the
 * member of a statement list, or class, it sits in). The last is the statement.
 */
function anchorsOf(n: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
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
    ) {
      out.push(cur);
      return out;
    }
    if (
      ts.isArrayLiteralExpression(p) ||
      ts.isObjectLiteralExpression(p) ||
      (ts.isConditionalExpression(p) && p.condition !== cur)
    )
      out.push(cur);
    cur = p;
  }
  out.push(cur);
  return out;
}

const anchorOf = (n: ts.Node): ts.Node => anchorsOf(n).at(-1) as ts.Node;

// ---- names: what an identifier stands for (lexical scope, never by text)

const boundNames = (n: ts.BindingName): string[] =>
  ts.isIdentifier(n)
    ? [n.text]
    : n.elements.flatMap((e) =>
        ts.isOmittedExpression(e) ? [] : boundNames(e.name),
      );

/**
 * The declaration an identifier refers to: the nearest enclosing scope that
 * declares the name (a parameter, a const or let of a block, a loop variable,
 * a catch variable). A same-named variable elsewhere in the file does not count.
 */
function resolveDecl(id: ts.Identifier): ts.Node | null {
  const name = id.text;
  const inList = (l: ts.VariableDeclarationList | undefined) =>
    l?.declarations.find((d) => boundNames(d.name).includes(name)) ?? null;
  for (let p: ts.Node | undefined = id.parent; p; p = p.parent) {
    if (isFn(p)) {
      const q = p.parameters.find((x) => boundNames(x.name).includes(name));
      if (q) return q;
    }
    if (
      ts.isBlock(p) ||
      ts.isSourceFile(p) ||
      ts.isModuleBlock(p) ||
      ts.isCaseBlock(p)
    ) {
      const stmts = ts.isCaseBlock(p)
        ? p.clauses.flatMap((c) => [...c.statements])
        : [...p.statements];
      for (const st of stmts) {
        if (ts.isVariableStatement(st)) {
          const d = inList(st.declarationList);
          if (d) return d;
        } else if (
          (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
          st.name?.text === name
        )
          return st;
        else if (ts.isImportDeclaration(st) && st.importClause) {
          const c = st.importClause;
          const nb = c.namedBindings;
          if (
            c.name?.text === name ||
            (nb && ts.isNamespaceImport(nb) && nb.name.text === name) ||
            (nb &&
              ts.isNamedImports(nb) &&
              nb.elements.some((e) => e.name.text === name))
          )
            return st;
        }
      }
    }
    if (
      (ts.isForOfStatement(p) ||
        ts.isForInStatement(p) ||
        ts.isForStatement(p)) &&
      p.initializer &&
      ts.isVariableDeclarationList(p.initializer)
    ) {
      const d = inList(p.initializer);
      if (d) return d;
    }
    if (
      ts.isCatchClause(p) &&
      p.variableDeclaration &&
      boundNames(p.variableDeclaration.name).includes(name)
    )
      return p.variableDeclaration;
  }
  return null;
}

/** `const x = <await/paren/as of> <call>` of the named guard: the only way a name carries a guard. */
function guardConstOf(id: ts.Identifier): ts.CallExpression | null {
  const d = resolveDecl(id);
  if (
    !d ||
    !ts.isVariableDeclaration(d) ||
    !ts.isIdentifier(d.name) ||
    !ts.isVariableDeclarationList(d.parent) ||
    !(d.parent.flags & ts.NodeFlags.Const) ||
    !d.initializer
  )
    return null;
  const c = strip(d.initializer);
  return ts.isCallExpression(c) &&
    ts.isIdentifier(c.expression) &&
    GUARD_NAMES.has(c.expression.text)
    ? c
    : null;
}

/**
 * A helper that is a guard: `const forMe = (c) => and(listFilterSql(c, "all"), ...)`
 * or a function whose one return is that. The guard must be the expression or
 * a direct conjunct of it (never under OR or NOT), so a call of the helper
 * carries the guard to where it is called. Returns that guard call.
 */
function guardHelperOf(
  id: ts.Identifier,
  seen: ReadonlySet<ts.Node> = new Set(),
): ts.CallExpression | null {
  const d = resolveDecl(id);
  if (!d || seen.has(d)) return null;
  let body: ts.Node | undefined;
  if (
    ts.isVariableDeclaration(d) &&
    ts.isIdentifier(d.name) &&
    d.initializer &&
    (ts.isArrowFunction(d.initializer) ||
      ts.isFunctionExpression(d.initializer))
  )
    body = d.initializer.body;
  else if (ts.isFunctionDeclaration(d)) body = d.body;
  if (!body) return null;
  let e: ts.Node | undefined = body;
  if (ts.isBlock(body)) {
    const rets = body.statements.filter(ts.isReturnStatement);
    const only = body.statements.filter(
      (x) => !ts.isVariableStatement(x) && !ts.isReturnStatement(x),
    );
    if (rets.length !== 1 || only.length > 0) return null;
    e = rets[0]?.expression;
  }
  if (!e) return null;
  const root = strip(e);
  const next = new Set(seen).add(d);
  // The guards of the helper's expression, where a direct conjunct.
  const conj = (x: ts.Node): ts.CallExpression | null => {
    const c = strip(x);
    if (ts.isCallExpression(c) && ts.isIdentifier(c.expression)) {
      if (GUARD_NAMES.has(c.expression.text)) return c;
      if (c.expression.text === "and")
        for (const a of c.arguments) {
          const r = conj(a);
          if (r) return r;
        }
      else return guardHelperOf(c.expression, next);
    }
    return null;
  };
  return conj(root);
}

// ---- guard position: does it filter, or redact, or only project?

type Where = "filter" | "redact" | "other";

type Frame = {
  /** The first keyword of the group (`select` for a subquery). */
  first?: string;
  clause: string | null;
  join: string;
  or: boolean;
  opener: string;
};

const OPENER_OK = /^(?:and|where|on|having|exists|in|)$/;

/**
 * SQL text with strings blanked, substitutions as `?`, comments removed,
 * lower-cased. `before` is text that ends where the guard is: a line comment
 * or a block comment still open there swallows the guard (null).
 */
function cleanSql(text: string, before: boolean): string | null {
  let t = text
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\$\{[^}]*\}/g, "?")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
  if (before) {
    if (/\/\*/.test(t)) return null;
    const lines = t.split("\n");
    if (/--/.test(lines[lines.length - 1] ?? "")) return null;
    t = lines
      .map((l, i) => (i < lines.length - 1 ? l.replace(/--.*$/, "") : l))
      .join("\n");
  } else {
    t = t.replace(/\/\*[\s\S]*$/, " ").replace(/--[^\n]*/g, " ");
  }
  return t.toLowerCase();
}

/** What follows the guard makes it something other than a conjunct of the WHERE: a comparison, an operator, an OR in a group that holds it. */
function tailBad(after: string, levelCall = false): boolean {
  let t = cleanSql(after, false) ?? "";
  // levelSql(...) is the caller's level or NULL: `is not null` is the check.
  if (levelCall) t = t.replace(/^(\s*\)*\s*)is\s+not\s+null\b/, "$1");
  if (
    /^\s*\)*\s*(?:=|<|>|!|\|\||\+|-|\*|\/|%|\b(?:is|in|like|glob|between|not|match|regexp|collate)\b)/.test(
      t,
    )
  )
    return true;
  let depth = 0;
  for (const m of t.matchAll(/\(|\)|\bor\b/g)) {
    if (m[0] === "(") depth++;
    else if (m[0] === ")") depth--;
    else if (depth <= 0) return true;
  }
  return false;
}

/**
 * The clause a position is in, from the SQL text before it (paren-aware).
 * "filter" only when the guard removes the row: the clause is WHERE / HAVING /
 * an INNER join's ON, the guard is a direct conjunct (the text before it ends
 * in WHERE, AND, ON, HAVING or an opening group; never NOT, an operator or a
 * function), no OR sits in a group that holds it (before or after), and every
 * enclosing level is the same kind of clause reached through a plain group,
 * EXISTS or IN (never NOT, a function, a select list or a FROM).
 */
function clauseBefore(
  text: string,
  after = "",
  levelCall = false,
  /** A scalar subquery in a select list is reached as well (an equality that correlates it to the row). */
  scalarOk = false,
): Where | null {
  const t = cleanSql(text, true);
  if (t === null) return "other";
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
      top.first ??= m[3];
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
  if (inner.or || tailBad(after, levelCall)) return "other";
  // A conjunct: right after WHERE, AND, ON, HAVING or an opening group.
  if (!/(?:\b(?:where|and|on|having)|\()\s*$/.test(t)) return "other";
  for (let i = stack.length - 1; i >= 1; i--) {
    const f = stack[i] as Frame;
    const parent = stack[i - 1] as Frame;
    // A group that opened a select (subquery) is reached through EXISTS or IN.
    if (!OPENER_OK.test(f.opener)) return "other";
    if (scalarOk && f.first === "select" && f.opener === "") continue;
    const pe = eff(i - 1);
    if (!removes(pe) || parent.or) return "other";
    if (f.clause === "select" && !/^(?:exists|in)$/.test(f.opener))
      return "other";
  }
  return "filter";
}

/** A fragment (a drizzle sql`...` or a piece of SQL text with no clause of its own): the guard is one conjunct of it. */
function fragmentOk(before: string, after: string, levelCall = false): boolean {
  const t = cleanSql(before, true);
  if (t === null) return false;
  const tt = t.trimEnd();
  if (tt !== "" && !/(?:\band|\()$/.test(tt)) return false;
  const frames: boolean[] = [false];
  for (const m of t.matchAll(/\(|\)|\bor\b/g)) {
    if (m[0] === "(") frames.push(false);
    else if (m[0] === ")") {
      if (frames.length > 1) frames.pop();
    } else frames[frames.length - 1] = true;
  }
  if (frames.some(Boolean)) return false;
  return !tailBad(after, levelCall);
}

/**
 * The SQL text of template `t` before the substitution that holds `occ`:
 * literal text only, earlier substitutions kept as `${...}` for clauseBefore;
 * and all the literal text after it (later substitutions as `${}`).
 */
function textAround(
  t: ts.TemplateExpression,
  occ: ts.Node,
  src: ts.SourceFile,
): { before: string; after: string } {
  let text = t.head.text;
  for (let i = 0; i < t.templateSpans.length; i++) {
    const span = t.templateSpans[i] as ts.TemplateSpan;
    if (
      occ.getStart(src) >= span.expression.getStart(src) &&
      occ.getEnd() <= span.expression.getEnd()
    ) {
      let after = span.literal.text;
      for (const rest of t.templateSpans.slice(i + 1))
        after += `\${}${rest.literal.text}`;
      return { before: text, after };
    }
    text += `\${${span.expression.getText(src)}}${span.literal.text}`;
  }
  return { before: text, after: "" };
}

/** A call that turns a guard around or only widens: OR, NOT, a negated membership. */
const NEGATING = new Set([
  "or",
  "not",
  "notInArray",
  "notExists",
  "isNull",
  "isNotNull",
]);

/** Calls that carry a conjunct on up to a WHERE: AND, and the tests EXISTS and IN. */
const CARRIERS = new Set(["and", "exists", "inArray"]);

/**
 * Where a guard occurrence sits, climbing from it to `root`. The climb checks
 * every level up to the root, not only the first clause it finds: a guard in
 * a nested builder's `.where` filters the outer statement only when that
 * builder is a direct `exists()` / `inArray()` argument of the outer WHERE's
 * conjuncts; under `not exists ${...}` in sql``, in a select field, a join or
 * a FROM, it filters nothing.
 */
function whereIs(occ: ts.Node, root: ts.Node, src: ts.SourceFile): Where {
  let found: Where | null = null;
  // The WHERE was found at a builder method (`.where`, an inner join): the
  // levels above it are checked. A clause of a raw SQL text is its own statement.
  let byMethod = false;
  let via = VIA.get(occ);
  // Where the occurrence stands for the arguments below: itself, or the use of its array.
  let ref: ts.Node = occ;
  for (let p: ts.Node | undefined = occ.parent; p; p = p.parent) {
    // The array of conditions the occurrence sits in: continue from where it is used.
    if (via && ts.isArrayLiteralExpression(p)) {
      p = via;
      ref = via;
      via = undefined;
    }
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression)) {
      // OR, NOT and the like anywhere above the guard, up to the statement.
      if (NEGATING.has(p.expression.text)) return "other";
      // Before the WHERE: only `and(...)` may sit between the guard and it.
      if (found === null && p.expression.text !== "and") return "other";
      // After it, a nested builder is reached only through EXISTS, IN and AND.
      if (byMethod && !CARRIERS.has(p.expression.text)) return "other";
    }
    if (found === null && ts.isBinaryExpression(p)) return "other";
    // A select field (`{ ok: <builder> }`) releases the value, it removes no row.
    if (
      byMethod &&
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
    )
      return "other";
    if (ts.isTemplateExpression(p)) {
      const { before, after } = textAround(p, occ, src);
      if (found === null) {
        const levelCall =
          ts.isCallExpression(occ) &&
          ts.isIdentifier(occ.expression) &&
          occ.expression.text === "levelSql";
        const w = clauseBefore(before, after, levelCall);
        if (w) found = w;
        else if (!fragmentOk(before, after, levelCall)) return "other";
      } else if (byMethod && !nestedOk(before, after)) return "other";
    }
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression)) {
      const name = p.expression.name.text;
      const at = p.arguments.findIndex(
        (a) =>
          ref.getStart(src) >= a.getStart(src) && ref.getEnd() <= a.getEnd(),
      );
      if (found === null) {
        if (at >= 0 && (name === "where" || name === "having")) {
          found = "filter";
          byMethod = true;
          // Only an INNER join's ON removes the row; the others keep the left one.
        } else if (at >= 1 && name === "innerJoin") {
          found = "filter";
          byMethod = true;
        }
      } else if (
        byMethod &&
        at >= 0 &&
        !(
          name === "where" ||
          name === "having" ||
          (name === "innerJoin" && at >= 1)
        )
      )
        // Above a found WHERE, an argument of any other method (select, from,
        // a join's table, orderBy) is no filter of the outer statement.
        return "other";
    }
    if (p === root) break;
    ref = p;
  }
  return found ?? "other";
}

/** A template that holds a nested builder above its WHERE: the builder is one conjunct, or the operand of a plain EXISTS / IN. */
function nestedOk(before: string, after: string): boolean {
  const t = cleanSql(before, true);
  if (t === null) return false;
  const tt = t.trimEnd();
  if (/\bnot\s+(?:exists|in)$/.test(tt) || /\bnot\s*\($/.test(tt)) return false;
  if (tt === "" || /(?:\band|\(|\bwhere|\bexists|\bin)$/.test(tt))
    return !tailBad(after);
  return false;
}

/**
 * Occurrences that sit in a conditions array a statement spreads or passes
 * (`const conds = [levelSql(...), ...]` then `.where(and(...conds))`): the
 * identifier that uses the array, for the climb in whereIs to continue from.
 */
const VIA = new WeakMap<ts.Node, ts.Node>();

/** Guard calls and guard-const references inside `root`. */
function guardOccurrences(root: ts.Node, seen = new Set<ts.Node>()): ts.Node[] {
  const out: ts.Node[] = [];
  const walk = (n: ts.Node): void => {
    // A local array of conditions, used here: its elements are in this statement.
    if (
      ts.isIdentifier(n) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !ts.isVariableDeclaration(n.parent)
    ) {
      const d = resolveDecl(n);
      if (
        d &&
        ts.isVariableDeclaration(d) &&
        ts.isVariableDeclarationList(d.parent) &&
        d.parent.flags & ts.NodeFlags.Const &&
        d.initializer &&
        ts.isArrayLiteralExpression(d.initializer) &&
        !seen.has(d.initializer)
      ) {
        const inner = guardOccurrences(
          d.initializer,
          new Set(seen).add(d.initializer),
        );
        for (const o of inner) {
          if (!VIA.has(o) || ts.isArrayLiteralExpression(o.parent))
            VIA.set(o, n);
          out.push(o);
        }
      }
    }
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      (GUARD_NAMES.has(n.expression.text) || guardHelperOf(n.expression))
    )
      out.push(n);
    else if (
      ts.isIdentifier(n) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !ts.isVariableDeclaration(n.parent) &&
      !ts.isImportSpecifier(n.parent) &&
      (n.text.startsWith("publicServable") || guardConstOf(n))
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

const WILDCARD_ITEM = /^\s*(?:["`[]?\w+["`\]]?\s*\.\s*)?\*\s*$/;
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
  /** proof parameter (the declaration) -> the one action its type names */
  proofs: Map<ts.Node, string>;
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

/** authorizedPage(<proof param>, "<the proof's own action>"): the parameter is the one in scope there, not a same-named loop or callback variable. */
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
  const d = resolveDecl(p);
  return d !== null && scope.proofs.get(d) === a.text;
}

/** The nearest enclosing function that takes a proof. */
function proofScope(n: ts.Node): ProofScope | null {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (!isFn(p)) continue;
    const proofs = new Map<ts.Node, string>();
    for (const q of p.parameters) {
      const m =
        q.type && /\bAuthorized\s*<\s*"([^"]+)"\s*>/.exec(q.type.getText());
      if (m?.[1] && ts.isIdentifier(q.name)) proofs.set(q, m[1]);
    }
    if (proofs.size > 0) return { proofs };
  }
  return null;
}

/** The constant an identifier names, when it is `const x = authorizedPage(<proof>, <its action>)` (resolved by scope, so a shadowing variable is another name). */
function isAuthorizedConst(id: ts.Identifier, scope: ProofScope): boolean {
  const d = resolveDecl(id);
  return (
    d !== null &&
    ts.isVariableDeclaration(d) &&
    ts.isIdentifier(d.name) &&
    ts.isVariableDeclarationList(d.parent) &&
    !!(d.parent.flags & ts.NodeFlags.Const) &&
    !!d.initializer &&
    isAuthorizedCall(d.initializer, scope)
  );
}

/** The target is the return value of authorizedPage(proof, action): the call, a constant holding it, or a key built only from those. */
function isAuthorizedTarget(n: ts.Node, scope: ProofScope): boolean {
  const x = strip(n);
  if (isAuthorizedCall(x, scope)) return true;
  if (ts.isIdentifier(x)) return isAuthorizedConst(x, scope);
  if (ts.isTemplateExpression(x))
    return x.templateSpans.every((s) =>
      isAuthorizedTarget(s.expression, scope),
    );
  return false;
}

/** The expression a store read names its page (or file) by, if it is spelled in the call. */
function storeTarget(
  call: ts.CallExpression,
  stubs: ReadonlyMap<string, number>,
): ts.Node | null {
  const callee = call.expression.getText();
  if (/\bFILES\s*\.\s*(?:get|head|list)$/.test(callee))
    return call.arguments[0] ?? null;
  // The argument an accessor takes the page id from: runtimeStub's second, or
  // the alias's own parameter that flows into runtimeStub's id.
  const idArg = (f: ts.Expression): number | undefined => {
    if (!ts.isIdentifier(f)) return undefined;
    if (f.text === "runtimeStub") return 1;
    return stubs.get(f.text);
  };
  const at = idArg(call.expression);
  if (at !== undefined) return call.arguments[at] ?? null;
  if (
    ts.isPropertyAccessExpression(call.expression) &&
    (call.expression.name.text === "idFromName" ||
      call.expression.name.text === "getByName")
  )
    return call.arguments[0] ?? null;
  let found: ts.Node | null = null;
  const walk = (x: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(x)) {
      const f = x.expression;
      const i = idArg(f);
      if (i !== undefined) found = x.arguments[i] ?? null;
      else if (
        ts.isPropertyAccessExpression(f) &&
        (f.name.text === "idFromName" || f.name.text === "getByName")
      )
        found = x.arguments[0] ?? null;
    }
    if (!found) ts.forEachChild(x, walk);
  };
  walk(call.expression);
  return found;
}

// ---- binding: the guard must check the page the read releases

/** The guard call behind an occurrence: the call itself, or the const that holds it. */
function guardCallOf(occ: ts.Node): ts.CallExpression | null {
  if (ts.isCallExpression(occ))
    return ts.isIdentifier(occ.expression) &&
      !GUARD_NAMES.has(occ.expression.text)
      ? guardHelperOf(occ.expression)
      : occ;
  if (ts.isIdentifier(occ)) return guardConstOf(occ);
  return null;
}

/** The `alias.column` the guard checks, when the call spells it (pageCanQuery's literal, pageCanSql's column). */
function guardColumn(call: ts.CallExpression): string | null {
  const name = ts.isIdentifier(call.expression) ? call.expression.text : "";
  if (name === "pageCanQuery") {
    const a = call.arguments[2];
    return a && ts.isStringLiteralLike(a) ? a.text : null;
  }
  if (name === "pageCanSql") {
    const a = call.arguments[1];
    if (!a) return null;
    const t = a.getText();
    return (
      /sql\.raw\(\s*["'`]([\w.]+)["'`]\s*\)/.exec(t)?.[1] ??
      /\$\{\s*(\w+\.\w+)\s*\}/.exec(t)?.[1] ??
      null
    );
  }
  return null;
}

const KEYS = new Set(["artifact_id", "artifactId", "id"]);

type Binding = {
  sources: Map<string, string>;
  /** Equalities of the statement: [alias, column, alias, column], lower-cased; those between two page keys tie two sources to one page. */
  eqs: [string, string, string, string][];
  /** The sources whose rows the statement releases (not those only tested in an EXISTS or an IN subquery). */
  required: Set<string>;
  /**
   * levelSql and readsSharesSql read the statement's own `spaces` and
   * `shares`: true when `spaces` is joined on the page's space and `shares` on
   * the page AND the caller's email (a share of anyone else lifts the level).
   */
  levels: boolean;
};

/** The text without the groups that only test rows: `exists (...)`, `not exists (...)`, `in (select ...)`. */
function withoutTests(text: string): string {
  const open =
    /\b(?:exists\s*\(|in\s*\(\s*select\b)|\b(?:notExists|inArray|exists)\(/g;
  let out = "";
  let at = 0;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    if (m.index < at) continue;
    let depth = 0;
    let i = text.indexOf("(", m.index);
    const start = i;
    for (; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && --depth === 0) break;
    }
    out += text.slice(at, start);
    at = i + 1;
    open.lastIndex = at;
  }
  return out + text.slice(at);
}

/**
 * Whether a guard checks the page the statement reads. `sources` maps each
 * alias of a page-linked table to the table's name ("artifacts" or another);
 * `eqs` are the equalities of the statement; those between two page keys (the
 * statement's `a.id = i.artifact_id`, `x.artifact_id in (select y.id ...)`).
 * The guard's own column names an alias; every page-linked source must be
 * the same page as it, through the key equalities. A guard with no column of
 * its own (levelSql, listFilterSql, publicServable) checks the statement's
 * `artifacts`.
 */
function bound(call: ts.CallExpression | null, binding: Binding): boolean {
  const { sources, eqs, required } = binding;
  if (sources.size === 0) return false;
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while ((parent.get(r) ?? r) !== r) r = parent.get(r) as string;
    return r;
  };
  for (const a of sources.keys()) parent.set(a, a);
  for (const [x, xc, y, yc] of eqs) {
    const tx = sources.get(x);
    const ty = sources.get(y);
    if (
      tx !== undefined &&
      ty !== undefined &&
      xc.replace(/_/g, "") === keyOf(tx) &&
      yc.replace(/_/g, "") === keyOf(ty)
    )
      parent.set(find(x), find(y));
  }
  const everyConnectedTo = (g: string) =>
    [...required].every((a) => find(a) === find(g));
  const col = call ? guardColumn(call) : null;
  if (col) {
    const [alias, key] = col.toLowerCase().split(".");
    const table = alias ? sources.get(alias) : undefined;
    if (!alias || !key || !table) return false;
    if (key.replace(/_/g, "") !== keyOf(table)) return false;
    return everyConnectedTo(alias);
  }
  if (call && ts.isIdentifier(call.expression)) {
    const n = call.expression.text;
    if (n === "pageCanQuery" || n === "pageCanSql") return false;
  }
  // levelSql and readsSharesSql are right only over the caller's own share.
  const level =
    call && ts.isIdentifier(call.expression)
      ? call.expression.text === "levelSql" ||
        call.expression.text === "readsSharesSql"
      : false;
  if (level && !binding.levels) return false;
  // levelSql, listFilterSql, publicServable: the statement's own artifacts.
  return [...sources.entries()].some(
    ([alias, table]) => table === "artifacts" && everyConnectedTo(alias),
  );
}

/** The page-key column of a table, lower-cased without underscores (artifact_id and artifactId alike). */
const keyOf = (table: string) => (table === "artifacts" ? "id" : "artifactid");
const PAGE_TABLE_ALT = [...TABLES, "artifacts"].join("|");

/** The aliases a raw statement releases rows of: its sources outside the groups that only test. */
function requiredOf(
  text: string,
  sources: ReadonlyMap<string, string>,
): Set<string> {
  const t = (cleanSql(withoutTests(text), false) ?? "").replace(/["`]/g, "");
  const out = new Set<string>();
  const re = new RegExp(
    `(?:\\b(?:from|join)\\s+|,\\s*)(${PAGE_TABLE_ALT})\\b(?:\\s+(?:as\\s+)?([a-z_]\\w*))?`,
    "gi",
  );
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const table = (m[1] ?? "").toLowerCase();
    const al = (m[2] ?? "").toLowerCase();
    const name = al && !NOT_ALIAS.has(al) ? al : table;
    if (sources.has(name)) out.add(name);
  }
  return out;
}

/** Raw SQL: `spaces` joined on the page's space and `shares` on the page and the caller's email (unaliased: levelSql names the tables). */
function rawLevels(t: string): boolean {
  const spaces =
    /\bjoin\s+spaces\s+on\s+(?:spaces\.id\s*=\s*artifacts\.space_id|artifacts\.space_id\s*=\s*spaces\.id)\b/.test(
      t,
    );
  const on =
    /\bjoin\s+shares\s+on\b([\s\S]*?)(?=\b(?:left|inner|right|full|cross)\s+join\b|\bjoin\b|\bwhere\b|\bgroup\s+by\b|\border\s+by\b|\blimit\b|$)/.exec(
      t,
    )?.[1] ?? "";
  const shares =
    /\bshares\.artifact_id\s*=\s*artifacts\.id\b|\bartifacts\.id\s*=\s*shares\.artifact_id\b/.test(
      on,
    ) && /\bshares\.email\s*=/.test(on);
  return spaces && shares;
}

/** Raw SQL: alias -> table of every page-linked source, and the key equalities. */
function rawBinding(text: string): Binding {
  // A drizzle column inside sql`...` (`${artifacts.id}`) is an alias.column.
  const t = (
    cleanSql(text.replace(/\$\{\s*(\w+\.\w+)\s*\}/g, "$1"), false) ?? ""
  ).replace(/["`]/g, "");
  const sources = new Map<string, string>();
  const re = new RegExp(
    `(?:\\b(?:from|join)\\s+|,\\s*)(${PAGE_TABLE_ALT})\\b(?:\\s+(?:as\\s+)?([a-z_]\\w*))?`,
    "gi",
  );
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const table = (m[1] ?? "").toLowerCase();
    const al = (m[2] ?? "").toLowerCase();
    sources.set(al && !NOT_ALIAS.has(al) ? al : table, table);
  }
  // An equality ties two sources to one page only where it filters rows: a
  // conjunct of the WHERE or of an INNER join's ON, never in a select list,
  // an ORDER BY, under OR or NOT (the same position test as the guard's).
  const eqs: Binding["eqs"] = [];
  const conjunct = (m: RegExpMatchArray): boolean =>
    clauseBefore(
      t.slice(0, m.index),
      t.slice((m.index ?? 0) + m[0].length),
      false,
      true,
    ) === "filter";
  for (const m of t.matchAll(/\b(\w+)\.(\w+)\s*=\s*(\w+)\.(\w+)\b/g))
    if (conjunct(m)) eqs.push(m.slice(1, 5) as Binding["eqs"][number]);
  for (const m of t.matchAll(
    /\b(\w+)\.(\w+)\s+in\s*\(\s*select\s+(?:distinct\s+)?(\w+)\.(\w+)\b/g,
  ))
    if (conjunct(m)) eqs.push(m.slice(1, 5) as Binding["eqs"][number]);
  return {
    sources,
    eqs,
    required: requiredOf(text, sources),
    levels: rawLevels(t),
  };
}

/**
 * drizzle: identifier -> table of every page-linked source of the chain, and
 * its key equalities. An `eq` or `inArray` counts only as a filtering conjunct
 * (whereIs: a direct conjunct of a WHERE or an INNER join's ON, never under
 * OR or NOT, nor in a select field or an ORDER BY).
 */
function drizzleBinding(
  stmt: ts.Node,
  src: ts.SourceFile,
  aliases: ReadonlyMap<string, string>,
): Binding {
  const text = stmt.getText(src);
  const sources = new Map<string, string>();
  const base = (n: string) => aliases.get(n) ?? n;
  const linked = (n: string) =>
    base(n) === "artifacts" || DRIZZLE.includes(base(n));
  for (const m of text.matchAll(
    /\.(?:from|leftJoin|innerJoin|rightJoin|fullJoin)\(\s*(\w+)/g,
  ))
    if (linked(m[1] as string))
      sources.set((m[1] as string).toLowerCase(), base(m[1] as string));
  const eqs: Binding["eqs"] = [];
  const col = (x: ts.Node | undefined): [string, string] | null =>
    x && ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression)
      ? [x.expression.text.toLowerCase(), x.name.text.toLowerCase()]
      : null;
  const walk = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      whereIs(n, stmt, src) === "filter"
    ) {
      if (n.expression.text === "eq") {
        const a = col(n.arguments[0]);
        const b = col(n.arguments[1]);
        if (a && b) eqs.push([a[0], a[1], b[0], b[1]]);
      } else if (n.expression.text === "inArray") {
        const a = col(n.arguments[0]);
        const m = /\.select\(\s*\{\s*\w+\s*:\s*(\w+)\.(\w+)/.exec(
          n.arguments[1]?.getText(src) ?? "",
        );
        if (a && m)
          eqs.push([
            a[0],
            a[1],
            (m[1] as string).toLowerCase(),
            (m[2] as string).toLowerCase(),
          ]);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(stmt);
  const required = new Set<string>();
  for (const m of withoutTests(text).matchAll(
    /\.(?:from|leftJoin|innerJoin|rightJoin|fullJoin)\(\s*(\w+)/g,
  ))
    if (sources.has((m[1] as string).toLowerCase()))
      required.add((m[1] as string).toLowerCase());
  // The level joins: `.leftJoin(spaces, <on the page's space>)` and
  // `.leftJoin(shares, <on the page and the caller's email>)`.
  let spaceJoin = false;
  let shareJoin = false;
  const joins = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      /^(?:left|inner)Join$/.test(n.expression.name.text)
    ) {
      const [t0, on] = n.arguments;
      const o = on?.getText(src) ?? "";
      if (t0?.getText(src) === "spaces")
        spaceJoin ||=
          /\bspaces\.id\b/.test(o) && /\bartifacts\.spaceId\b/.test(o);
      if (t0?.getText(src) === "shares")
        shareJoin ||=
          /\bshares\.artifactId\b/.test(o) &&
          /\bartifacts\.id\b/.test(o) &&
          /\bshares\.email\b/.test(o);
    }
    ts.forEachChild(n, joins);
  };
  joins(stmt);
  return { sources, eqs, required, levels: spaceJoin && shareJoin };
}

export function scanReaders(root: string): Scan {
  const hits: Hit[] = [];
  const markers: Marker[] = [];
  const used = new Set<Marker>();
  const count = new Map<Marker, number>();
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
    const markerOn = (anchors: ts.Node[]): Marker | null => {
      for (const anchor of anchors) {
        // On its own line above, or after the `?` / `[` / `:` right before it.
        const ranges = [
          ...(ts.getLeadingCommentRanges(text, anchor.getFullStart()) ?? []),
          ...(ts.getTrailingCommentRanges(text, anchor.getFullStart()) ?? []),
        ];
        for (const r of ranges) {
          const mk = here.get(r.pos);
          if (mk) return mk;
        }
      }
      return null;
    };

    // Page-linked drizzle tables, and the aliases of them: alias(artifacts, "a").
    const aliases = new Map<string, string>();
    const collectAliases = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer
      ) {
        const c = strip(n.initializer);
        const a0 = ts.isCallExpression(c) ? c.arguments[0] : undefined;
        if (
          ts.isCallExpression(c) &&
          ts.isIdentifier(c.expression) &&
          c.expression.text === "alias" &&
          a0 &&
          ts.isIdentifier(a0) &&
          (a0.text === "artifacts" || DRIZZLE.includes(a0.text))
        )
          aliases.set(n.name.text, aliases.get(a0.text) ?? a0.text);
      }
      ts.forEachChild(n, collectAliases);
    };
    collectAliases(src);
    const baseOf = (n: string) => aliases.get(n) ?? n;
    const isDrizzleLinked = (n: string) => DRIZZLE.includes(baseOf(n));
    const isArtifactsId = (n: string) => baseOf(n) === "artifacts";
    // Accessor functions: `const stub = (env, id) => runtimeStub(env, id)`,
    // with the index of the parameter that flows into runtimeStub's id.
    const stubAliases = new Map<string, number>();
    const collectStubs = (n: ts.Node): void => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        (ts.isArrowFunction(n.initializer) ||
          ts.isFunctionExpression(n.initializer))
      ) {
        const b = n.initializer.body;
        const e = ts.isBlock(b) ? null : strip(b);
        if (
          e &&
          ts.isCallExpression(e) &&
          ts.isIdentifier(e.expression) &&
          e.expression.text === "runtimeStub"
        ) {
          const idArg = e.arguments[1];
          const i =
            idArg && ts.isIdentifier(idArg)
              ? n.initializer.parameters.findIndex(
                  (q) => ts.isIdentifier(q.name) && q.name.text === idArg.text,
                )
              : -1;
          stubAliases.set(n.name.text, i >= 0 ? i : 1);
        }
      }
      ts.forEachChild(n, collectStubs);
    };
    collectStubs(src);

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

    /** Guarded: a filter, or every page-linked column redacted (never for a wildcard); never for a shape the scan cannot classify. The guard must check the page the read releases. */
    const guardedSql = (
      stmt: ts.Node,
      lit: ts.Node | null,
      wildcard: boolean,
    ): boolean => {
      const all = guardOccurrences(stmt);
      const exprs = exprsOf(all);
      if (lit && isStringy(lit) && unclassifiable(lit, src, exprs))
        return false;
      const binding = bindingOf(stmt);
      const ties = (o: ts.Node) => bound(guardCallOf(o), binding);
      const occs = all.map((o) => ({ o, w: whereIs(o, stmt, src) }));
      if (occs.some((x) => x.w === "filter" && ties(x.o))) return true;
      if (wildcard) return false;
      if (!occs.some((x) => x.w === "redact" && ties(x.o))) return false;
      // Redaction counts only when every page-linked column is wrapped.
      if (lit && isStringy(lit))
        return allPageColumnsRedacted(lit.getText(src), exprs);
      return false;
    };

    const push = (n: ts.Node, kind: Hit["kind"], what: string, ok: boolean) => {
      // A proof credits a store read of the page it names, never a SQL read:
      // SQL carries the guard itself.
      const scope = !ok && kind === "store" ? proofScope(n) : null;
      let viaProof = false;
      if (scope && ts.isCallExpression(n)) {
        const target = storeTarget(n, stubAliases);
        viaProof = target ? isAuthorizedTarget(target, scope) : false;
      }
      const guarded = ok || viaProof;
      const mk = guarded ? null : markerOn(anchorsOf(n));
      if (mk) {
        used.add(mk);
        count.set(mk, (count.get(mk) ?? 0) + 1);
      }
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

    const PAGE_IDS = new Set<string>([
      "artifacts",
      ...DRIZZLE,
      ...aliases.keys(),
    ]);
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
          ).length > 0 &&
          !/\belse\b(?!\s+null\b)/i.test(
            init.template.templateSpans.map((x) => x.literal.text).join(" "),
          );
        if (!ok) return false;
      }
      return true;
    };

    /** The chain of reads on a store accessor: the first method called on it. */
    const methodOn = (call: ts.CallExpression): string | null => {
      const up = call.parent;
      return ts.isPropertyAccessExpression(up) && up.expression === call
        ? up.name.text
        : null;
    };
    /** The sources of a whole statement: its SQL literals and its drizzle chain together. */
    const bindingOf = (stmt: ts.Node): Binding => {
      const out: Binding = {
        sources: new Map(),
        eqs: [],
        required: new Set(),
        levels: false,
      };
      const add = (b: Binding) => {
        out.levels ||= b.levels;
        for (const [k, v] of b.sources) out.sources.set(k, v);
        out.eqs.push(...b.eqs);
        for (const r of b.required) out.required.add(r);
      };
      const walk = (x: ts.Node): void => {
        if (isStringy(x) && !isStringy(x.parent))
          add(rawBinding(x.getText(src)));
        else ts.forEachChild(x, walk);
      };
      walk(stmt);
      add(drizzleBinding(stmt, src, aliases));
      return out;
    };
    const drizzleOk = (stmt: ts.Node, sel: ts.CallExpression): boolean => {
      const binding = bindingOf(stmt);
      const occs = guardOccurrences(stmt).map((o) => ({
        o,
        w: whereIs(o, stmt, src),
      }));
      const ties = (o: ts.Node) => bound(guardCallOf(o), binding);
      if (occs.some((x) => x.w === "filter" && ties(x.o))) return true;
      return (
        occs.some((x) => x.w === "redact" && ties(x.o)) && drizzleRedacted(sel)
      );
    };

    // A dynamic table name matters where the function names a page-linked table.
    const PAGE_NAMED = new RegExp(
      `\\b(?:${TABLES.filter((x) => x.includes("_")).join("|")})\\b`,
    );
    /** `from ${NAME}` where NAME is imported from a module that is not the schema: a table name the scan cannot read. */
    const importedTableName = (n: ts.Node): boolean => {
      if (!ts.isTemplateExpression(n)) return false;
      let before = n.head.text;
      for (const span of n.templateSpans) {
        const e = span.expression;
        if (/\b(?:from|join)\s+$/i.test(before) && ts.isIdentifier(e)) {
          const d = resolveDecl(e);
          if (
            d &&
            ts.isImportDeclaration(d) &&
            ts.isStringLiteral(d.moduleSpecifier) &&
            !/\bschema\b/.test(d.moduleSpecifier.text)
          )
            return true;
        }
        before = span.literal.text;
      }
      return false;
    };
    const unitMentionsPageTable = (n: ts.Node): boolean => {
      let f: ts.Node = n;
      while (f.parent && !isFn(f)) f = f.parent;
      return PAGE_NAMED.test(f.getText(src));
    };

    /** A `+` chain of string literals (and substitution-free templates), at its root: its joined text; else null. */
    const concatOf = (n: ts.Node): string | null => {
      if (
        !ts.isBinaryExpression(n) ||
        n.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
        (ts.isBinaryExpression(n.parent) &&
          n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
      )
        return null;
      const parts: string[] = [];
      const leaves = (x: ts.Node): boolean => {
        if (ts.isParenthesizedExpression(x)) return leaves(x.expression);
        if (
          ts.isBinaryExpression(x) &&
          x.operatorToken.kind === ts.SyntaxKind.PlusToken
        )
          return leaves(x.left) && leaves(x.right);
        if (isStringy(x)) {
          parts.push(x.getText(src).replace(/^[`'"]|[`'"]$/g, ""));
          return true;
        }
        // A non-literal piece stands as a substitution.
        parts.push("${?}");
        return true;
      };
      return leaves(n) && parts.length > 1 ? parts.join("") : null;
    };
    /** A literal that is one piece of a `+` chain: the chain's root reads it. */
    const inConcat = (n: ts.Node): boolean => {
      let p: ts.Node = n.parent;
      while (ts.isParenthesizedExpression(p)) p = p.parent;
      return (
        ts.isBinaryExpression(p) &&
        p.operatorToken.kind === ts.SyntaxKind.PlusToken
      );
    };

    /**
     * The page-linked table an expression names, through an import rename
     * (`import { inboxItems as items2 }`), a namespace member (`schema.inboxItems`)
     * and a local const (`const T = chatMessages`); its base name, or null.
     */
    const linkedTable = (e: ts.Node, depth = 0): string | null => {
      if (depth > 6) return null;
      const x = strip(e);
      const named = (n: string) =>
        n === "artifacts" || DRIZZLE.includes(n) ? n : null;
      if (ts.isPropertyAccessExpression(x)) return named(x.name.text);
      if (!ts.isIdentifier(x)) return null;
      const base = aliases.get(x.text) ?? x.text;
      const direct = named(base);
      const d = resolveDecl(x);
      if (!d) return direct;
      if (ts.isImportDeclaration(d)) {
        const nb = d.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          const el = nb.elements.find((y) => y.name.text === x.text);
          if (el) return named(el.propertyName?.text ?? el.name.text);
        }
        return direct;
      }
      if (
        ts.isVariableDeclaration(d) &&
        ts.isIdentifier(d.name) &&
        d.initializer &&
        ts.isVariableDeclarationList(d.parent) &&
        d.parent.flags & ts.NodeFlags.Const
      )
        return direct ?? linkedTable(d.initializer, depth + 1);
      return direct;
    };

    const visit = (n: ts.Node): void => {
      // 1. SQL text: a string or template that reads a page-linked table.
      // A chain of literals joined by `+` is one text (read as a whole, at the
      // chain's root); its pieces alone name no table.
      const concatRoot = concatOf(n);
      if (
        (isStringy(n) && !isStringy(n.parent) && !inConcat(n)) ||
        concatRoot
      ) {
        let t = concatRoot ?? n.getText(src);
        // A table named by a constant: `from ${T}` with const T = "inbox_items".
        if (ts.isTemplateExpression(n))
          for (const span of n.templateSpans) {
            const e = span.expression;
            if (!ts.isIdentifier(e)) continue;
            const d = resolveDecl(e);
            const v =
              d &&
              ts.isVariableDeclaration(d) &&
              d.initializer &&
              ts.isStringLiteralLike(d.initializer)
                ? d.initializer.text
                : null;
            if (v !== null)
              t = t.replace(
                new RegExp(
                  `((?:\\b(?:from|join)\\s+|,\\s*))\\$\\{\\s*${e.text}\\s*\\}`,
                ),
                `$1${v}`,
              );
          }
        // A comment between the words hides nothing from SQLite.
        t = t.replace(/\/\*[\s\S]*?\*\//g, " ");
        // UPDATE / INSERT / DELETE ... RETURNING hands back the row's columns:
        // a read of the table. Without RETURNING a write reads nothing.
        const returning = /\breturning\b([\s\S]*)$/i.exec(t)?.[1];
        let tables = t;
        if (returning !== undefined)
          tables = t
            .replace(/\bupdate\s+(?:or\s+\w+\s+)?/gi, "from ")
            .replace(/\binsert\s+(?:or\s+\w+\s+)?into\s+/gi, "from ")
            .replace(/\bdelete\s+from\s+/gi, "from ");
        else t = t.replace(/delete\s+from\s+(?:\w+|\$\{[^}]*\})/gi, "");
        if (returning === undefined) tables = t;
        RAW_TABLE.lastIndex = 0;
        const m = RAW_TABLE.exec(tables);
        const wild = selectLists(t).some(isWildcardList);
        const at = n;
        if (m?.[1]) push(at, "sql", m[1], guardedSql(statementOf(n), n, wild));
        else if (
          RAW_DYNAMIC_TABLE.test(t) &&
          /\b(?:select|insert|update|delete)\b/i.test(t) &&
          (unitMentionsPageTable(n) || importedTableName(n))
        )
          // `from ${x}` where x is not a const string the scan can read.
          push(at, "sql", "${table}", false);
        else if (
          returning !== undefined &&
          /\b(?:update|insert\s+into|delete\s+from)\s+artifacts\b/i.test(t) &&
          new RegExp(`\\b(?:${PROTECTED})\\b|\\*`, "i").test(returning)
        )
          push(at, "sql", "artifacts.title", false);
        else if (RAW_ARTIFACT_WORDS.test(t))
          push(
            at,
            "sql",
            "artifacts.title",
            guardedSql(statementOf(n), n, wild),
          );
        else if (RAW_ARTIFACTS.test(t) && wild)
          push(at, "sql", "artifacts.*", guardedSql(statementOf(n), n, true));
      }
      // 2. drizzle: .from(T) / .leftJoin(T, ...) over a page-linked table.
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        DRIZZLE_JOIN.has(n.expression.name.text)
      ) {
        const a0 = n.arguments[0];
        const lt = a0 ? linkedTable(a0) : null;
        if (a0 && lt && DRIZZLE.includes(lt))
          push(
            n,
            "sql",
            ts.isIdentifier(a0) && DRIZZLE.includes(baseOf(a0.text))
              ? a0.text
              : lt,
            guardedSql(statementOf(n), null, true),
          );
        // 2b. drizzle whole-row read of artifacts: select() with no fields,
        // or a field that is the whole table.
        if (a0 && lt === "artifacts") {
          let sel: ts.CallExpression | null = null;
          for (let x: ts.Node = n.expression.expression; ; ) {
            if (ts.isCallExpression(x)) {
              if (ts.isPropertyAccessExpression(x.expression)) {
                if (SELECTS.has(x.expression.name.text)) {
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
          // selectDistinctOn(on, fields): the fields are the second argument.
          const arg =
            sel && ts.isPropertyAccessExpression(sel.expression)
              ? sel.arguments[
                  sel.expression.name.text === "selectDistinctOn" ? 1 : 0
                ]
              : undefined;
          const names = ["artifacts", ...aliases.keys()].filter(isArtifactsId);
          const isTable = (t: string) => names.includes(t.trim());
          // A fields argument that is not an object literal (a const, a call
          // such as getTableColumns(artifacts), a helper) names columns the
          // scan cannot see: a whole-row read.
          const whole =
            sel !== null &&
            (!arg ||
              !ts.isObjectLiteralExpression(arg) ||
              (ts.isObjectLiteralExpression(arg) &&
                arg.properties.some(
                  (p) =>
                    (ts.isSpreadAssignment(p) &&
                      (isTable(p.expression.getText(src)) ||
                        (/^getTableColumns\(\s*(\w+)\s*\)$/.test(
                          p.expression.getText(src),
                        ) &&
                          isTable(
                            /\(\s*(\w+)\s*\)/.exec(
                              p.expression.getText(src),
                            )?.[1] ?? "",
                          )))) ||
                    (ts.isPropertyAssignment(p) &&
                      ts.isIdentifier(p.initializer) &&
                      isTable(p.initializer.text)) ||
                    (ts.isShorthandPropertyAssignment(p) &&
                      isTable(p.name.text)),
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
      // 2d. drizzle UPDATE / INSERT / DELETE ... .returning(): the row's columns come back.
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "returning"
      ) {
        for (let x: ts.Node = n.expression.expression; ; ) {
          if (
            ts.isCallExpression(x) &&
            ts.isPropertyAccessExpression(x.expression)
          ) {
            const nm = x.expression.name.text;
            const t0 = x.arguments[0] ? linkedTable(x.arguments[0]) : null;
            if (/^(?:update|insert|delete)$/.test(nm) && t0) {
              push(
                n,
                "sql",
                `${nm} ${t0}`,
                guardedSql(statementOf(n), null, true),
              );
              break;
            }
            x = x.expression.expression;
          } else if (ts.isPropertyAccessExpression(x)) x = x.expression;
          else if (ts.isAwaitExpression(x) || ts.isParenthesizedExpression(x))
            x = x.expression;
          else break;
        }
      }
      // 2c. drizzle's relational API: db.query.<table>.findMany(...).
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "query" &&
        (n.name.text === "artifacts" || DRIZZLE.includes(n.name.text))
      )
        push(n, "sql", `query.${n.name.text}`, false);
      // 3. drizzle: artifacts.title / .description / .thumbnailVersion / .hasThumbnail in a select.
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        isArtifactsId(n.expression.text) &&
        /^(?:title|description|thumbnailVersion|hasThumbnail)$/.test(
          n.name.text,
        )
      ) {
        for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
          if (
            ts.isCallExpression(p) &&
            ts.isPropertyAccessExpression(p.expression) &&
            SELECTS.has(p.expression.name.text)
          ) {
            const stmt = statementOf(p);
            push(
              n,
              "sql",
              `artifacts.${n.name.text}`,
              drizzleOk(stmt, p as ts.CallExpression),
            );
            break;
          }
          if (ts.isBlock(p) || ts.isSourceFile(p)) break;
        }
      }
      // 4. store reads: the accessor (runtimeStub, idFromName) and the reads on it.
      if (ts.isCallExpression(n)) {
        const fx = n.expression;
        const name = ts.isPropertyAccessExpression(fx) ? fx.name.text : "";
        const readName = (): string | null => {
          if (!ts.isPropertyAccessExpression(fx)) return null;
          if (STORE_READ.test(`.${name}(`)) return `.${name}`;
          if (
            /^(?:get|head|list)$/.test(name) &&
            /\bFILES$/.test(fx.expression.getText(src))
          )
            return `FILES.${name}`;
          return null;
        };
        const m = readName();
        if (m) push(n, "store", m, false);
        else if (ts.isIdentifier(fx) && stubAliases.has(fx.text)) {
          // Through an accessor alias: every method that reads is a read; an
          // alias that escapes (kept in a variable, passed on) is one too.
          const meth = methodOn(n);
          if (meth === null) push(n, "store", fx.text, false);
          // A method named in STORE_READ is a hit at its own call.
          else if (!STORE_READ.test(`.${meth}(`) && !DO_NO_WORDS.has(meth))
            push(n, "store", `.${meth}`, false);
        } else if (
          (ts.isIdentifier(fx) && fx.text === "runtimeStub") ||
          (ts.isPropertyAccessExpression(fx) &&
            (name === "idFromName" || name === "getByName"))
        ) {
          // Not again when a read on it is already a hit of the same chain.
          let chain: ts.Node = n;
          let read = false;
          while (chain.parent && !read) {
            const up: ts.Node = chain.parent;
            if (
              (ts.isPropertyAccessExpression(up) && up.expression === chain) ||
              (ts.isCallExpression(up) && up.expression === chain) ||
              // rooms.get(rooms.idFromName(x)): the id is the argument of get().
              (ts.isCallExpression(up) &&
                ts.isPropertyAccessExpression(up.expression) &&
                up.expression.name.text === "get" &&
                up.arguments.includes(chain as ts.Expression))
            ) {
              if (ts.isCallExpression(up)) {
                const f = up.expression;
                if (
                  ts.isPropertyAccessExpression(f) &&
                  (STORE_READ.test(`.${f.name.text}(`) ||
                    (/^(?:get|head|list)$/.test(f.name.text) &&
                      /\bFILES$/.test(f.expression.getText(src))))
                )
                  read = true;
              }
              chain = up;
            } else break;
          }
          // idFromName reaches a page's store only on the page namespaces
          // (the doc room, the artifact runtime), not the bus or directory hubs.
          let fnNode: ts.Node = n;
          while (fnNode.parent && !isFn(fnNode)) fnNode = fnNode.parent;
          // A namespace got through a call (`runtimeNs(env).getByName(id)`) is
          // one the function does not name: it counts as a page namespace.
          const pageNs =
            /\b(?:DOC_ROOM|ARTIFACT_RUNTIME)\b/.test(fnNode.getText(src)) ||
            (ts.isPropertyAccessExpression(fx) &&
              ts.isCallExpression(strip(fx.expression)));
          if (!read && (pageNs || ts.isIdentifier(fx)))
            push(n, "store", fx.getText(src).replace(/.*\./, ""), false);
        }
      }
      // 5. a page store (the files bucket, the page runtime and doc room
      // namespaces) that is held in a variable, returned, passed on, taken by
      // element access (`env["FILES"]`) or destructured (`{ FILES: bucket }`):
      // reads through it are invisible to the scan. Only the direct chain
      // (`env.FILES.get(...)`, `env.DOC_ROOM.idFromName(...)`) is read above.
      const storeName = (x: ts.Node): string | null => {
        if (ts.isPropertyAccessExpression(x)) return x.name.text;
        if (
          ts.isElementAccessExpression(x) &&
          ts.isStringLiteralLike(x.argumentExpression)
        )
          return x.argumentExpression.text;
        if (ts.isBindingElement(x) && ts.isObjectBindingPattern(x.parent))
          return (x.propertyName ?? x.name)
            .getText(src)
            .replace(/^["']|["']$/g, "");
        return null;
      };
      const sn = storeName(n);
      if (sn !== null && PAGE_STORES.has(sn)) {
        const up = n.parent;
        const element =
          ts.isElementAccessExpression(n) || ts.isBindingElement(n);
        // Handed on: returned, an arrow's value, a call argument (the one
        // write helper, putIdempotent, takes the bucket and reads nothing),
        // an array element or an object member.
        const handedOn =
          ts.isReturnStatement(up) ||
          (ts.isArrowFunction(up) && up.body === n) ||
          (ts.isCallExpression(up) &&
            up.arguments.includes(n as ts.Expression) &&
            !(
              ts.isIdentifier(up.expression) &&
              up.expression.text === "putIdempotent"
            )) ||
          ts.isArrayLiteralExpression(up) ||
          ts.isPropertyAssignment(up) ||
          ts.isShorthandPropertyAssignment(up);
        // The bucket kept in a variable: reads through it carry no name.
        const held =
          sn === "FILES" &&
          ((ts.isVariableDeclaration(up) && up.initializer === n) ||
            (ts.isBinaryExpression(up) &&
              up.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              up.right === n));
        if (element || handedOn || held) push(n, "store", sn, false);
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  const shared = markers.filter((m) => (count.get(m) ?? 0) > 1);
  return { hits, markers, used, shared };
}
