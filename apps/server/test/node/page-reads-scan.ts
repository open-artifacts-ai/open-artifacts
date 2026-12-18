import { createHash } from "node:crypto";
import { dirname, posix, resolve, sep } from "node:path";
import ts from "typescript";

// The page-reads lint's scanner (docs/design/page-reads.md, "The lint"). It
// asks questions about NAMES and about which local bindings hold them, which
// the syntax tree and the TypeScript binder answer exactly; it never decides
// whether a guard filters a row. Outside src/page-reads/, each of these is a
// HIT, counted once per occurrence:
// - table: an import (or re-export) of a page-linked table from the drizzle
//   schema, any namespace or default import of the schema, and any dynamic
//   import that is not a plain string or names the schema;
// - ref: each REFERENCE to a binding that holds page access: an imported
//   page table, a store, the schema namespace, or any local alias of one
//   (below);
// - export: each export of such a binding;
// - sql: a string (any literal, any template part, a template or `+` chain
//   folded from same-file string constants) that names a page-linked table as
//   a word, with and without its SQL comments, any case;
// - store: the runtime, doc room or file store, by binding name or accessor,
//   as an identifier, a property name or a string;
// - query: drizzle's relational API reaching a page table (`X.query.<table>`,
//   `X.query[...]`);
// - meta: drizzle and JS metadata that walks from one table to another
//   (getTableConfig, foreign keys, `db._`, `Symbol.for`, own-symbol reflection).
//
// A local ALIAS is any binding of the same file (resolved by the TypeScript
// checker, so shadowing is exact) that is given page access: a variable,
// parameter default or destructured name whose initializer holds a hit or a
// reference to an alias; a function or class whose body does; a variable
// assigned (`x = ...`, `x.p = ...`) or filled (`x.push(...)`, `x.set(...)`,
// `Object.assign(x, ...)`) with one; a parameter of a same-file function
// called with one; a callback parameter of a call on one; a `for...of`
// variable over one. A value read with `await` is data, not access: rows,
// objects and lists that a read returned are not aliases.

/** Drizzle exports of page-linked tables (src/db/schema.ts); db/client.ts PAGE_LINKED is the same list. */
export const TABLE_EXPORTS: readonly string[] = [
  "artifacts",
  "versions",
  "designRequests",
  "versionContributors",
  "shares",
  "legacyViewerComments",
  "artifactAsks",
  "heldRequests",
  "heldRequestItems",
  "listedDeliveries",
  "agentListens",
  "inboxItems",
  "inboxLater",
  "chatMessages",
  "inboxMutes",
  "pushPending",
  "uploads",
  "follows",
  "askFollows",
  "commentPictures",
  "chatPictures",
  "spaces",
];

/** Page-linked table names in SQL (the schema's plus the migration-only ones). */
export const SQL_TABLES: readonly string[] = [
  "artifacts",
  "versions",
  "version_contributors",
  "design_requests",
  "shares",
  "legacy_viewer_comments",
  "artifact_asks",
  "artifact_ask_slots",
  "held_requests",
  "held_request_items",
  "listed_deliveries",
  "agent_listens",
  "inbox_items",
  "inbox_agent_threads",
  "agent_comment_activity",
  "inbox_later",
  "chat_messages",
  "chat_pictures",
  "comment_pictures",
  "inbox_mutes",
  "push_pending",
  "uploads",
  "follows",
  "ask_follows",
  "spaces",
  "sites",
  "user_words",
  "user_words_search",
  "user_word_vectors",
  "user_words_copy_origins",
  "user_words_embed_queue",
  "user_word_vector_deletes",
  "recall_vectors",
  "artifact_search",
];

/** Bindings and accessors of the stores that hold page content. */
export const STORE_NAMES: readonly string[] = [
  "ARTIFACT_RUNTIME",
  "DOC_ROOM",
  "FILES",
  "runtimeStub",
];

/** Names that walk table metadata: from an allowed table to a page table, or to every table. */
export const META_NAMES: readonly string[] = [
  "getTableConfig",
  "InlineForeignKeys",
  "ExtraConfigBuilder",
  "extractTablesRelationalConfig",
  "fullSchema",
  "tableNamesMap",
  "getOwnPropertySymbols",
  "getOwnPropertyDescriptors",
  "ownKeys",
];

export type HitKind =
  | "table"
  | "ref"
  | "export"
  | "sql"
  | "store"
  | "query"
  | "meta";
export type Hit = {
  kind: HitKind;
  /** 1-based line. */
  line: number;
  /** The top-level declaration it sits in (its name), `<imports>`, `<exports>`, `default` or `<top>`. */
  unit: string;
  /**
   * What the hit is, as an allowlist names it: the identifier or the
   * expression; for a string of up to 40 characters, the whole string; for a
   * longer one, the word it names, as `…word…`.
   */
  text: string;
  /** For people: a string hit's word with 30 characters around it; else text. */
  context: string;
  /** The whole string, for a string hit; else the same as text. */
  full: string;
  /** In a type, an interface or a type alias: no value is read there. */
  inType: boolean;
  /** Inside a foreign key's `.references(() => ...)` or `foreignKey(...)`. */
  inForeignKey: boolean;
  /** The table-name argument of a `sqliteTable("...")` call. */
  tableName: boolean;
  /** The innermost statement around the hit, whitespace collapsed. */
  stmt: string;
};

/**
 * Deterministic per-statement key for permanent allowlist entries: the unit,
 * a SHA-256 prefix of the exact collapsed statement text, and a short preview.
 * Changing any token in the statement changes the key.
 */
export function stmtKey(h: Pick<Hit, "unit" | "stmt">): string {
  const hash = createHash("sha256").update(h.stmt).digest("hex").slice(0, 12);
  const preview = h.stmt.length <= 56 ? h.stmt : `${h.stmt.slice(0, 53)}...`;
  return `${h.unit} [${hash}] ${preview}`;
}

// A table name as a word. Not after a letter, digit, _, $, / or - (a URL
// path such as /api/artifacts is not SQL) and not the product name "Open
// Artifacts"; any case, since SQL names are case-insensitive. A `.` before it
// still counts (main.inbox_items).
const SQL_WORD = new RegExp(
  `(?<![A-Za-z0-9_$/-])(?<!Open[ \\u00a0])(?:${SQL_TABLES.join("|")})(?![A-Za-z0-9_$/-])`,
  "i",
);
const STORE_WORD = new RegExp(
  `(?<![A-Za-z0-9_$])(?:${STORE_NAMES.join("|")})(?![A-Za-z0-9_$])`,
);
const stripSqlComments = (t: string) =>
  t.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

/**
 * The first table word in `t`, tested on the text as it is AND with SQL
 * comments stripped: stripping alone hid a table after a quoted '--' (attack
 * round 3, S6), and the raw text alone misses a table right after a comment.
 */
function sqlWord(t: string): { at: number; word: string; in: string } | null {
  const raw = SQL_WORD.exec(t);
  if (raw) return { at: raw.index, word: raw[0], in: t };
  const s = stripSqlComments(t);
  const m = SQL_WORD.exec(s);
  return m ? { at: m.index, word: m[0], in: s } : null;
}

const excerpt = (m: { at: number; word: string; in: string }): string =>
  m.in
    .slice(Math.max(0, m.at - 30), m.at + m.word.length + 30)
    .replace(/\s+/g, " ")
    .trim();

/** The specifier names the drizzle schema module (src/db/schema). */
export function isSchemaSpecifier(fromFile: string, spec: string): boolean {
  if (/(^|\/)db\/schema(\.js|\.ts)?$/.test(spec)) return true;
  if (!spec.startsWith(".")) return false;
  return resolveSpecifier(fromFile, spec).endsWith("/src/db/schema");
}

/** The absolute path (no extension) a relative specifier names. */
export const resolveSpecifier = (fromFile: string, spec: string): string =>
  resolve(dirname(fromFile), spec)
    .split(sep)
    .join(posix.sep)
    .replace(/\.(js|ts)$/, "");

const topName = (st: ts.Statement): string => {
  if (
    (ts.isFunctionDeclaration(st) ||
      ts.isClassDeclaration(st) ||
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isEnumDeclaration(st)) &&
    st.name
  )
    return st.name.text;
  if (ts.isVariableStatement(st)) {
    const d = st.declarationList.declarations[0];
    if (d && ts.isIdentifier(d.name)) return d.name.text;
  }
  if (ts.isImportDeclaration(st)) return "<imports>";
  if (ts.isExportDeclaration(st)) return "<exports>";
  if (ts.isExportAssignment(st)) return "default";
  return "<top>";
};

const MUTATORS = new Set(["push", "unshift", "splice", "set", "add"]);
const NOT_CALLBACK_HOSTS = new Set(["then", "catch", "finally"]);

/** Strip parentheses, `as`, `satisfies` and `!`. */
function bare(e: ts.Expression): ts.Expression {
  for (;;) {
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isTypeAssertionExpression(e)
    )
      e = e.expression;
    else return e;
  }
}

/**
 * A value a read returned: the expression awaits something (outside any
 * function inside it), so what it holds is rows, an object or a list, not
 * access. `await import(...)` is the exception: a module is access.
 */
function isData(e: ts.Expression): boolean {
  let awaits = false;
  const walk = (n: ts.Node): void => {
    if (awaits || ts.isFunctionLike(n) || ts.isClassLike(n)) return;
    if (ts.isAwaitExpression(n)) {
      const inner = bare(n.expression);
      if (
        !(
          ts.isCallExpression(inner) &&
          inner.expression.kind === ts.SyntaxKind.ImportKeyword
        )
      )
        awaits = true;
    }
    ts.forEachChild(n, walk);
  };
  walk(e);
  return awaits;
}

/** In a type position: a type node, an interface or a type alias. */
function inTypePosition(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (
      ts.isTypeNode(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p)
    )
      return true;
    if (ts.isSourceFile(p)) return false;
  }
  return false;
}

function inForeignKey(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isCallExpression(p)) {
      const c = p.expression;
      if (ts.isPropertyAccessExpression(c) && c.name.text === "references")
        return true;
      if (ts.isIdentifier(c) && c.text === "foreignKey") return true;
    }
    if (ts.isSourceFile(p)) return false;
  }
  return false;
}

function isTableNameArg(n: ts.Node): boolean {
  const p = n.parent;
  return (
    !!p &&
    ts.isCallExpression(p) &&
    ts.isIdentifier(p.expression) &&
    p.expression.text === "sqliteTable" &&
    p.arguments[0] === n
  );
}

/** The identifier is a name being declared, a property name or a label: not a reference. */
function notAReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return true;
  if (ts.isShorthandPropertyAssignment(p)) return false;
  if (
    (ts.isPropertyAccessExpression(p) && p.name === id) ||
    (ts.isPropertyAssignment(p) && p.name === id) ||
    (ts.isMethodDeclaration(p) && p.name === id) ||
    (ts.isPropertyDeclaration(p) && p.name === id) ||
    (ts.isPropertySignature(p) && p.name === id) ||
    (ts.isGetAccessor(p) && p.name === id) ||
    (ts.isSetAccessor(p) && p.name === id) ||
    (ts.isBindingElement(p) && p.propertyName === id) ||
    (ts.isQualifiedName(p) && p.right === id) ||
    ts.isLabeledStatement(p) ||
    ts.isBreakOrContinueStatement(p) ||
    ts.isImportSpecifier(p) ||
    ts.isImportClause(p) ||
    ts.isNamespaceImport(p) ||
    ts.isExportSpecifier(p)
  )
    return true;
  const named = p as ts.Node & { name?: ts.Node };
  return (
    (ts.isVariableDeclaration(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) ||
      ts.isParameter(p) ||
      ts.isBindingElement(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p)) &&
    named.name === id
  );
}

/** Every identifier a binding name (or an assignment target) declares. */
function boundNames(n: ts.BindingName | ts.Expression): ts.Identifier[] {
  if (ts.isIdentifier(n)) return [n];
  if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n))
    return n.elements.flatMap((e) =>
      ts.isBindingElement(e) ? boundNames(e.name) : [],
    );
  if (ts.isObjectLiteralExpression(n))
    return n.properties.flatMap((p) =>
      ts.isShorthandPropertyAssignment(p)
        ? [p.name]
        : ts.isPropertyAssignment(p)
          ? boundNames(p.initializer)
          : ts.isSpreadAssignment(p)
            ? boundNames(p.expression)
            : [],
    );
  if (ts.isArrayLiteralExpression(n))
    return n.elements.flatMap((e) =>
      ts.isSpreadElement(e) ? boundNames(e.expression) : boundNames(e),
    );
  if (ts.isBinaryExpression(n)) return boundNames(n.left);
  return [];
}

/** The variable at the root of `a.b[c].d`. */
function rootOf(e: ts.Expression): ts.Identifier | null {
  const b = bare(e);
  if (ts.isIdentifier(b)) return b;
  if (ts.isPropertyAccessExpression(b) || ts.isElementAccessExpression(b))
    return rootOf(b.expression);
  return null;
}

const exported = (n: ts.Node): boolean =>
  ts.canHaveModifiers(n) &&
  !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

function scanOne(sf: ts.SourceFile, checker: ts.TypeChecker): Hit[] {
  const file = sf.fileName;
  const hits: Hit[] = [];
  /** Nodes that are hits in themselves: holding one is access. */
  const staticHit = new Set<ts.Node>();
  /**
   * Aliases. "strong": holds a hit or a strong alias. "weak": got access only
   * through a parameter (a same-file call or a callback passed it one): its
   * references count, but it never makes the function around it an alias, or
   * a generic helper such as `all(sql, q)` would taint every caller.
   */
  const tainted = new Map<ts.Symbol, "strong" | "weak">();
  const unitOf = new Map<ts.Node, string>();
  for (const st of sf.statements) unitOf.set(st, topName(st));
  const unit = (n: ts.Node): string => {
    let p: ts.Node = n;
    while (p.parent && !ts.isSourceFile(p.parent)) p = p.parent;
    return unitOf.get(p) ?? "<top>";
  };
  const stmtOf = (n: ts.Node): string => {
    let p: ts.Node = n;
    while (p.parent && !ts.isStatement(p) && !ts.isSourceFile(p.parent))
      p = p.parent;
    return p.getText(sf).replace(/\s+/g, " ").trim();
  };
  const at = (n: ts.Node) =>
    sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (
    kind: HitKind,
    n: ts.Node,
    text: string,
    full = text,
    context = text,
  ) =>
    hits.push({
      kind,
      line: at(n),
      unit: unit(n),
      text,
      context,
      full,
      inType: inTypePosition(n),
      inForeignKey: inForeignKey(n),
      tableName: isTableNameArg(n),
      stmt: stmtOf(n),
    });
  const symbolOf = (id: ts.Identifier): ts.Symbol | undefined => {
    const p = id.parent;
    if (p && ts.isShorthandPropertyAssignment(p) && p.name === id)
      return checker.getShorthandAssignmentValueSymbol(p);
    if (p && ts.isExportSpecifier(p))
      return checker.getExportSpecifierLocalTargetSymbol(p);
    return checker.getSymbolAtLocation(id);
  };
  const taint = (
    id: ts.Identifier,
    how: "strong" | "weak" = "strong",
  ): boolean => {
    const s = checker.getSymbolAtLocation(id);
    if (!s) return false;
    const was = tainted.get(s);
    if (was === "strong" || was === how) return false;
    tainted.set(s, how);
    return true;
  };

  // String constants of this file, for folding `"inbox_" + "items"` and
  // `art${"ifacts"}` (attack round 3, a12).
  const folding = new Set<ts.Node>();
  const fold = (e: ts.Expression): string | null => {
    const b = bare(e);
    if (ts.isStringLiteral(b) || ts.isNoSubstitutionTemplateLiteral(b))
      return b.text;
    if (ts.isTemplateExpression(b)) {
      let out = b.head.text;
      for (const s of b.templateSpans)
        out += (fold(s.expression) ?? "\u0000") + s.literal.text;
      return out;
    }
    if (
      ts.isBinaryExpression(b) &&
      b.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const l = fold(b.left);
      const r = fold(b.right);
      return l === null && r === null
        ? null
        : (l ?? "\u0000") + (r ?? "\u0000");
    }
    if (ts.isIdentifier(b)) {
      const d = checker.getSymbolAtLocation(b)?.valueDeclaration;
      if (
        d &&
        ts.isVariableDeclaration(d) &&
        d.initializer &&
        d.getSourceFile() === sf &&
        ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const &&
        !folding.has(d)
      ) {
        folding.add(d);
        const v = fold(d.initializer);
        folding.delete(d);
        return v;
      }
    }
    return null;
  };

  // 1. Hits in themselves: imports, strings, store names, metadata, relational API.
  const seedImports = (n: ts.ImportDeclaration): void => {
    const spec = n.moduleSpecifier;
    if (!ts.isStringLiteral(spec)) return;
    const c = n.importClause;
    if (!c || c.isTypeOnly) return;
    const schema = isSchemaSpecifier(file, spec.text);
    if (schema && c.name) {
      add("table", n, `import ${c.name.text}`);
      taint(c.name);
    }
    const b = c.namedBindings;
    if (schema && b && ts.isNamespaceImport(b)) {
      add("table", n, `import * as ${b.name.text}`);
      taint(b.name);
    }
    if (b && ts.isNamedImports(b))
      for (const el of b.elements) {
        if (el.isTypeOnly) continue;
        const imported = (el.propertyName ?? el.name).text;
        if (schema && TABLE_EXPORTS.includes(imported)) {
          add("table", el, `import ${imported}`);
          taint(el.name);
        } else if (STORE_NAMES.includes(imported)) taint(el.name);
      }
  };
  const stringHit = (n: ts.Node, text: string): boolean => {
    const m =
      sqlWord(text) ??
      ((s) => (s ? { at: s.index, word: s[0], in: text } : null))(
        STORE_WORD.exec(text),
      );
    if (!m) return false;
    const short = text.replace(/\s+/g, " ").trim();
    const key = short.length <= 40 ? short : `…${m.word}…`;
    add(SQL_WORD.test(m.word) ? "sql" : "store", n, key, text, excerpt(m));
    return true;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) {
      seedImports(n);
      if (n.importClause) visit(n.importClause);
      return;
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
      const spec = n.moduleSpecifier;
      if (
        ts.isStringLiteral(spec) &&
        isSchemaSpecifier(file, spec.text) &&
        !n.isTypeOnly
      ) {
        if (!n.exportClause || ts.isNamespaceExport(n.exportClause))
          add("table", n, "re-export of the schema");
        else
          for (const el of n.exportClause.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (!el.isTypeOnly && TABLE_EXPORTS.includes(imported))
              add("table", el, `re-export ${imported}`);
          }
      }
      if (n.exportClause) visit(n.exportClause);
      return;
    }
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      const a = n.arguments[0];
      if (!a || !ts.isStringLiteralLike(a) || isSchemaSpecifier(file, a.text)) {
        add("table", n, "dynamic import");
        staticHit.add(n);
      }
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "Symbol" &&
      n.expression.name.text === "for"
    ) {
      add("meta", n, "Symbol.for");
      staticHit.add(n);
    } else if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n)
    ) {
      const p = n.parent;
      const isSpecifier =
        (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) &&
        p.moduleSpecifier === n;
      if (!isSpecifier) {
        if (stringHit(n, n.text)) staticHit.add(n);
        else if (n.text.startsWith("drizzle:")) {
          add("meta", n, n.text);
          staticHit.add(n);
        } else if (n.text === "_" && ts.isElementAccessExpression(p)) {
          add("meta", n, `["_"]`);
          staticHit.add(n);
        }
      }
    } else if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
      if (STORE_NAMES.includes(n.text)) {
        add("store", n, n.text);
        staticHit.add(n);
      } else if (META_NAMES.includes(n.text)) {
        add("meta", n, n.text);
        staticHit.add(n);
      }
    } else if (ts.isPropertyAccessExpression(n) && n.name.text === "_") {
      add("meta", n, n.getText(sf).slice(0, 80));
      staticHit.add(n);
    } else if (
      ts.isPropertyAccessExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "query" &&
      TABLE_EXPORTS.includes(n.name.text)
    ) {
      add("query", n, n.getText(sf).slice(0, 80));
      staticHit.add(n);
    } else if (
      ts.isElementAccessExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "query"
    ) {
      add("query", n, n.getText(sf).slice(0, 80));
      staticHit.add(n);
    }
    // A folded template or `+` chain: a hit only when no part of it was one.
    if (
      ts.isTemplateExpression(n) ||
      (ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        !(
          ts.isBinaryExpression(n.parent) &&
          n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
        ))
    ) {
      const before = hits.length;
      ts.forEachChild(n, visit);
      const partHit = hits
        .slice(before)
        .some((h) => h.kind === "sql" || h.kind === "store");
      const f = partHit ? null : fold(n as ts.Expression);
      if (f !== null && stringHit(n, f)) staticHit.add(n);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // 2. Aliases, to a fixed point.
  const refTo = (id: ts.Identifier): "strong" | "weak" | null => {
    if (notAReference(id)) return null;
    const s = symbolOf(id);
    return (s && tainted.get(s)) ?? null;
  };
  const isRef = (id: ts.Identifier): boolean => refTo(id) !== null;
  /** The subtree holds a hit or a reference to an alias (strong ones only, if asked); types aside. */
  const holds = (n: ts.Node, strong = false): boolean => {
    if (staticHit.has(n)) return true;
    if (ts.isTypeNode(n)) return false;
    if (ts.isIdentifier(n)) {
      const r = refTo(n);
      return strong ? r === "strong" : r !== null;
    }
    return !!ts.forEachChild(n, (k) => (holds(k, strong) ? true : undefined));
  };
  /** How an expression hands on access: null for none (or data a read returned). */
  const access = (e: ts.Expression | undefined): "strong" | "weak" | null =>
    !e || isData(e)
      ? null
      : holds(e, true)
        ? "strong"
        : holds(e)
          ? "weak"
          : null;
  const localFunction = (
    callee: ts.Expression,
  ): ts.SignatureDeclaration | null => {
    const b = bare(callee);
    if (!ts.isIdentifier(b)) return null;
    const d = checker.getSymbolAtLocation(b)?.valueDeclaration;
    if (!d || d.getSourceFile() !== sf) return null;
    if (ts.isFunctionDeclaration(d)) return d;
    if (ts.isVariableDeclaration(d) && d.initializer) {
      const i = bare(d.initializer);
      if (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) return i;
    }
    return null;
  };
  const taintParams = (f: ts.SignatureDeclaration, i?: number): boolean => {
    let changed = false;
    f.parameters.forEach((p, k) => {
      if (i === undefined || k === i || (p.dotDotDotToken && k <= i))
        for (const id of boundNames(p.name))
          changed = taint(id, "weak") || changed;
    });
    return changed;
  };
  const step = (n: ts.Node): boolean => {
    let changed = false;
    const mark = (names: ts.Identifier[], how: "strong" | "weak" | null) => {
      if (how) for (const id of names) changed = taint(id, how) || changed;
    };
    if (ts.isVariableDeclaration(n) && n.initializer) {
      // A function value is an alias only through strong access, like a
      // function declaration.
      const i = bare(n.initializer);
      const fn =
        ts.isArrowFunction(i) ||
        ts.isFunctionExpression(i) ||
        ts.isClassExpression(i);
      mark(
        boundNames(n.name),
        fn ? (holds(i, true) ? "strong" : null) : access(n.initializer),
      );
    } else if (ts.isParameter(n) && n.initializer)
      mark(boundNames(n.name), access(n.initializer));
    else if (ts.isBindingElement(n) && n.initializer)
      mark(boundNames(n.name), access(n.initializer));
    else if (
      (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) &&
      n.name &&
      holds(n, true)
    )
      mark([n.name], "strong");
    else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      access(n.right)
    ) {
      const root = rootOf(n.left);
      mark(root ? [root] : boundNames(n.left), access(n.right));
    } else if (ts.isForOfStatement(n) && access(n.expression)) {
      const init = n.initializer;
      const how = access(n.expression);
      if (ts.isVariableDeclarationList(init))
        for (const d of init.declarations) mark(boundNames(d.name), how);
      else mark(boundNames(init), how);
    } else if (ts.isCallExpression(n)) {
      const c = bare(n.expression);
      const args = [...n.arguments];
      // Filling a container with access: x.push(t), m.set(k, t), Object.assign(x, t).
      const filled = (xs: ts.Expression[]) =>
        xs.some((a) => access(a) === "strong")
          ? "strong"
          : xs.some((a) => access(a))
            ? "weak"
            : null;
      if (ts.isPropertyAccessExpression(c) && MUTATORS.has(c.name.text)) {
        const r = rootOf(c.expression);
        if (r) mark([r], filled(args));
      }
      if (
        ts.isPropertyAccessExpression(c) &&
        ts.isIdentifier(c.expression) &&
        c.expression.text === "Object" &&
        c.name.text === "assign"
      ) {
        const r = args[0] ? rootOf(args[0]) : null;
        if (r) mark([r], filled(args.slice(1)));
      }
      // A same-file function called with access: that parameter is an alias.
      const f = localFunction(c);
      if (f)
        args.forEach((a, i) => {
          if (access(a)) changed = taintParams(f, i) || changed;
        });
      // A callback on access (TABLES.map(t => ...)): its parameters are aliases.
      const host =
        ts.isPropertyAccessExpression(c) &&
        !NOT_CALLBACK_HOSTS.has(c.name.text) &&
        access(c.expression);
      if (host)
        for (const a of args) {
          const fn = bare(a);
          if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
            changed = taintParams(fn) || changed;
        }
    }
    ts.forEachChild(n, (k) => {
      changed = step(k) || changed;
    });
    return changed;
  };
  for (let i = 0; i < 50 && step(sf); i++);

  // 3. Each reference to an alias, and each export of one.
  const refs = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      if (
        !STORE_NAMES.includes(n.text) &&
        !inTypePosition(n) &&
        !ts.isExportSpecifier(n.parent) &&
        isRef(n)
      )
        add("ref", n, n.text);
      return;
    }
    ts.forEachChild(n, refs);
  };
  refs(sf);
  const isTainted = (id: ts.Identifier) => {
    const s = checker.getSymbolAtLocation(id);
    return !!s && tainted.has(s);
  };
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && exported(st))
      for (const d of st.declarationList.declarations)
        for (const id of boundNames(d.name))
          if (isTainted(id)) add("export", id, id.text);
    if (
      (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
      st.name &&
      exported(st) &&
      isTainted(st.name)
    )
      add("export", st.name, st.name.text);
    if (ts.isExportAssignment(st) && access(st.expression))
      add("export", st, "default");
    if (
      ts.isExportDeclaration(st) &&
      !st.moduleSpecifier &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    )
      for (const el of st.exportClause.elements) {
        const s = checker.getExportSpecifierLocalTargetSymbol(el);
        if (s && tainted.has(s)) add("export", el, el.name.text);
      }
  }
  return hits.sort((a, b) => a.line - b.line);
}

/** Every hit in each of `files` (path to text), from one program: one binder, exact scopes. */
export function scanFiles(
  files: ReadonlyMap<string, string>,
): Map<string, Hit[]> {
  const opts: ts.CompilerOptions = {
    noLib: true,
    noResolve: true,
    types: [],
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
  };
  const host = ts.createCompilerHost(opts);
  host.getSourceFile = (f, lv) => {
    const t = files.get(f);
    return t === undefined ? undefined : ts.createSourceFile(f, t, lv, true);
  };
  host.fileExists = (f) => files.has(f);
  host.readFile = (f) => files.get(f);
  const program = ts.createProgram([...files.keys()], opts, host);
  const checker = program.getTypeChecker();
  const out = new Map<string, Hit[]>();
  for (const f of files.keys()) {
    const sf = program.getSourceFile(f);
    out.set(f, sf ? scanOne(sf, checker) : []);
  }
  return out;
}

/** Every hit in one source file (its path is used only to resolve imports). */
export function scanSource(file: string, text: string): Hit[] {
  return scanFiles(new Map([[file, text]])).get(file) ?? [];
}

/**
 * Every module a file names: static imports and re-exports, `import()` and
 * `require()` with a string, and `import("...")` types. For the check that
 * only src/page-reads/index.ts is imported from outside (a regex missed
 * `import()`, attack round 3, N1).
 */
export function moduleSpecifiers(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    )
      out.push(n.moduleSpecifier.text);
    else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0])
    )
      out.push(n.arguments[0].text);
    else if (
      ts.isImportTypeNode(n) &&
      ts.isLiteralTypeNode(n.argument) &&
      ts.isStringLiteral(n.argument.literal)
    )
      out.push(n.argument.literal.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * For the attack fixtures: which top-level declarations of `files` reach a
 * hit, directly or through a binding imported from another file in `files`
 * whose declaration there has a hit. The lint itself fails on the hits; this
 * only says WHICH reader each hit belongs to.
 */
export function taintedUnits(
  files: ReadonlyMap<string, string>,
): Map<string, Set<string>> {
  const scanned = scanFiles(files);
  const out = new Map<string, Set<string>>();
  const withHits = new Map<string, Set<string>>();
  for (const [file, hits] of scanned) {
    const units = new Set(hits.map((h) => h.unit));
    out.set(file, units);
    withHits.set(file.replace(/\.(js|ts)$/, ""), units);
  }
  for (const [file, text] of files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const fromOther = new Set<string>();
    for (const st of sf.statements)
      if (
        ts.isImportDeclaration(st) &&
        ts.isStringLiteral(st.moduleSpecifier) &&
        st.importClause?.namedBindings &&
        ts.isNamedImports(st.importClause.namedBindings)
      ) {
        const src = resolveSpecifier(file, st.moduleSpecifier.text);
        for (const el of st.importClause.namedBindings.elements)
          if (withHits.get(src)?.has((el.propertyName ?? el.name).text))
            fromOther.add(el.name.text);
      }
    const t = out.get(file) as Set<string>;
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st)) continue;
      let uses = false;
      const walk = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && fromOther.has(n.text)) uses = true;
        ts.forEachChild(n, walk);
      };
      walk(st);
      if (uses) t.add(topName(st));
    }
  }
  return out;
}
