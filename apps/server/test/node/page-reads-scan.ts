import { dirname, posix, resolve, sep } from "node:path";
import ts from "typescript";

// The page-reads lint's scanner (docs/design/page-reads.md, "The lint"). It
// asks only questions about NAMES that the syntax tree answers exactly; it
// never decides whether a guard filters a row. Outside src/page-reads/:
// - table: an import (or re-export, or dynamic import) of a page-linked table
//   from the drizzle schema, or any namespace or default import of it;
// - sql: a string (any literal, any template part) that names a page-linked
//   table as a word, SQL comments stripped, any case;
// - store: the runtime, doc room or file store, by binding name or accessor,
//   as an identifier, a property name or a string;
// - query: drizzle's relational API reaching a page-linked table
//   (`db.query.<table>`, `db.query[...]`, `fullSchema`).
// Each of these is a hit, wherever it sits. A file outside the module passes
// only with no hits, or with exactly the hits its allowlist entry counts.

/** Drizzle exports of page-linked tables (src/db/schema.ts). */
export const TABLE_EXPORTS: readonly string[] = [
  "artifacts",
  "versions",
  "versionContributors",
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
  "follows",
  "commentPictures",
  "chatPictures",
];

/** Page-linked table names in SQL (the schema's plus the migration-only ones). */
export const SQL_TABLES: readonly string[] = [
  "artifacts",
  "versions",
  "version_contributors",
  "legacy_viewer_comments",
  "artifact_asks",
  "artifact_ask_slots",
  "held_requests",
  "held_request_items",
  "listed_deliveries",
  "agent_listens",
  "inbox_items",
  "inbox_later",
  "chat_messages",
  "chat_pictures",
  "comment_pictures",
  "inbox_mutes",
  "push_pending",
  "follows",
  "user_words",
  "user_words_search",
  "user_word_vectors",
  "user_words_copy_origins",
  "user_words_embed_queue",
  "user_word_vector_deletes",
  "artifact_search",
];

/** Bindings and accessors of the stores that hold page content. */
export const STORE_NAMES: readonly string[] = [
  "ARTIFACT_RUNTIME",
  "DOC_ROOM",
  "FILES",
  "runtimeStub",
];

export type HitKind = "table" | "sql" | "store" | "query";
export type Hit = {
  kind: HitKind;
  /** 1-based line. */
  line: number;
  /** The top-level declaration it sits in, or `import:<local>` for an import. */
  unit: string;
  text: string;
};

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

/** The specifier names the drizzle schema module (src/db/schema). */
export function isSchemaSpecifier(fromFile: string, spec: string): boolean {
  if (/(^|\/)db\/schema(\.js|\.ts)?$/.test(spec)) return true;
  if (!spec.startsWith(".")) return false;
  const abs = resolve(dirname(fromFile), spec)
    .split(sep)
    .join(posix.sep)
    .replace(/\.(js|ts)$/, "");
  return abs.endsWith("/src/db/schema");
}

const topName = (st: ts.Statement): string => {
  if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name)
    return st.name.text;
  if (ts.isVariableStatement(st)) {
    const d = st.declarationList.declarations[0];
    if (d && ts.isIdentifier(d.name)) return d.name.text;
  }
  return "<top>";
};

/** Every hit in one source file (its path is used only to resolve imports). */
export function scanSource(file: string, text: string): Hit[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const hits: Hit[] = [];
  const at = (n: ts.Node) =>
    sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (kind: HitKind, n: ts.Node, unit: string, t: string) =>
    hits.push({ kind, line: at(n), unit, text: t.slice(0, 120) });

  const schemaImport = (
    n: ts.ImportDeclaration | ts.ExportDeclaration,
  ): void => {
    const spec = n.moduleSpecifier;
    if (!spec || !ts.isStringLiteral(spec)) return;
    if (!isSchemaSpecifier(file, spec.text)) return;
    if (ts.isImportDeclaration(n)) {
      const c = n.importClause;
      if (!c || c.isTypeOnly) return;
      if (c.name) add("table", n, `import:${c.name.text}`, "default import");
      const b = c.namedBindings;
      if (b && ts.isNamespaceImport(b))
        add("table", n, `import:${b.name.text}`, "namespace import");
      if (b && ts.isNamedImports(b))
        for (const el of b.elements) {
          if (el.isTypeOnly) continue;
          const imported = (el.propertyName ?? el.name).text;
          if (TABLE_EXPORTS.includes(imported))
            add("table", el, `import:${el.name.text}`, imported);
        }
      return;
    }
    if (n.isTypeOnly) return;
    if (!n.exportClause || ts.isNamespaceExport(n.exportClause))
      add("table", n, "<top>", "re-export of the schema");
    else
      for (const el of n.exportClause.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (!el.isTypeOnly && TABLE_EXPORTS.includes(imported))
          add("table", el, "<top>", imported);
      }
  };

  const visit = (n: ts.Node, unit: string): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) schemaImport(n);
    else if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      const a = n.arguments[0];
      if (!a || !ts.isStringLiteralLike(a) || isSchemaSpecifier(file, a.text))
        add("table", n, unit, "dynamic import");
    } else if (
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateHead(n) ||
      ts.isTemplateMiddle(n) ||
      ts.isTemplateTail(n)
    ) {
      // Import specifiers are paths, not SQL.
      const p = n.parent;
      const isSpecifier =
        (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) &&
        p.moduleSpecifier === n;
      if (!isSpecifier) {
        if (SQL_WORD.test(stripSqlComments(n.text)))
          add("sql", n, unit, n.text);
        else if (STORE_WORD.test(n.text)) add("store", n, unit, n.text);
      }
    } else if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
      if (STORE_NAMES.includes(n.text)) add("store", n, unit, n.text);
      else if (n.text === "fullSchema") add("query", n, unit, n.text);
    } else if (
      ts.isPropertyAccessExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "query" &&
      TABLE_EXPORTS.includes(n.name.text)
    )
      add("query", n, unit, n.getText(sf));
    else if (
      ts.isElementAccessExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "query"
    )
      add("query", n, unit, n.getText(sf));
    ts.forEachChild(n, (k) => visit(k, unit));
  };
  for (const st of sf.statements) visit(st, topName(st));
  return hits;
}

/**
 * For the attack fixtures: which top-level declarations of `files` reach a hit,
 * directly, through an import hit's binding, through another tainted
 * top-level declaration of the same file, or through a binding imported from
 * a tainted declaration of another file in `files`. The lint itself fails on
 * the hits; this only says WHICH reader each hit belongs to.
 */
export function taintedUnits(
  files: ReadonlyMap<string, string>,
): Map<string, Set<string>> {
  type Info = {
    refs: Map<string, Set<string>>;
    imports: Map<string, { from: string; name: string }>;
  };
  const infos = new Map<string, Info>();
  const out = new Map<string, Set<string>>();
  for (const [file, text] of files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const refs = new Map<string, Set<string>>();
    const imports = new Map<string, { from: string; name: string }>();
    for (const st of sf.statements) {
      if (
        ts.isImportDeclaration(st) &&
        ts.isStringLiteral(st.moduleSpecifier)
      ) {
        const b = st.importClause?.namedBindings;
        if (b && ts.isNamedImports(b))
          for (const el of b.elements)
            imports.set(el.name.text, {
              from: resolve(dirname(file), st.moduleSpecifier.text).replace(
                /\.(js|ts)$/,
                "",
              ),
              name: (el.propertyName ?? el.name).text,
            });
        continue;
      }
      const name = topName(st);
      const ids = refs.get(name) ?? new Set<string>();
      const walk = (n: ts.Node): void => {
        if (ts.isIdentifier(n)) ids.add(n.text);
        ts.forEachChild(n, walk);
      };
      walk(st);
      refs.set(name, ids);
    }
    infos.set(file, { refs, imports });
    const t = new Set<string>();
    for (const h of scanSource(file, text))
      t.add(h.unit.startsWith("import:") ? h.unit.slice(7) : h.unit);
    out.set(file, t);
  }
  const key = (f: string) => f.replace(/\.(js|ts)$/, "");
  for (let changed = true; changed; ) {
    changed = false;
    for (const [file, info] of infos) {
      const t = out.get(file) as Set<string>;
      for (const [local, src] of info.imports) {
        if (t.has(local)) continue;
        const other = [...out].find(([f]) => key(f) === src.from)?.[1];
        if (other?.has(src.name)) {
          t.add(local);
          changed = true;
        }
      }
      for (const [unit, ids] of info.refs) {
        if (t.has(unit)) continue;
        if ([...ids].some((i) => i !== unit && t.has(i))) {
          t.add(unit);
          changed = true;
        }
      }
    }
  }
  return out;
}
