import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// The scanner behind page-readers-lint.test.ts: finds every read of data that
// hangs off a page, and says whether the guard is in the same statement.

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
  // The folders model (#1499): who may reach a page, and by what path.
  "share_rows",
  "shares",
  "folders",
  "folder_paths",
  "artifacts_folder_live",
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
  "shareRows",
  "shares",
  "folders",
  "folderPaths",
];

const RAW_TABLE = new RegExp(
  `\\b(?:from|join)\\s+(?:\\$\\{\\s*)?(${[...TABLES, ...DRIZZLE].join("|")})\\b`,
  "gi",
);
// A literal that reads artifacts and names the words a page carries.
const RAW_ARTIFACT_WORDS =
  /\b(?:from|join)\s+artifacts\b[\s\S]*\b(?:title|description|thumbnail_version|has_thumbnail)\b|\b(?:title|description|thumbnail_version|has_thumbnail)\b[\s\S]*\b(?:from|join)\s+artifacts\b/i;
const DRIZZLE_JOIN = new Set(["from", "leftJoin", "innerJoin", "rightJoin"]);

const GUARD =
  /\b(?:pageCanSql|pageCanQuery|levelSql|listFilterSql|readsSharesSql|publicServableSql|publicServableRaw)\s*\(|\bpublicServable(?:Sql|Raw)\b/;

/** Store reads: DO threads, the doc room, R2 files. */
const STORE_READ =
  /\.comments(?:List|GetWithLatest|Get|Participants|OpenMentions|TargetStates|ReplyTargets|TypedFirsts|HeldTargets|HeldCanon|HeldScan|AskAuthors|Status)\s*\(|\.markdown\s*\(|\bFILES\s*\.\s*(?:get|head)\s*\(/;

export type Hit = {
  file: string;
  unit: string;
  kind: "sql" | "store";
  /** What matched (a table, or the store call). */
  what: string;
  line: number;
  guarded: boolean;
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
 * A read inside a function that takes the Access authorize() returned (a
 * parameter typed `Authorized<...>`) is the wrapper form: it cannot run
 * before the check, because its caller has no such value until authorize()
 * has passed.
 */
function takesAccess(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent)
    if (
      (ts.isFunctionDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isArrowFunction(p) ||
        ts.isFunctionExpression(p)) &&
      p.parameters.some(
        (q) => q.type && /\bAuthorized\b/.test(q.type.getText()),
      )
    )
      return true;
  return false;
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

export function scanReaders(root: string): Hit[] {
  const out: Hit[] = [];
  for (const file of files(root)) {
    const rel = relative(root, file).split("\\").join("/");
    if (rel.startsWith("db/")) continue;
    const text = readFileSync(file, "utf8");
    const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (n: ts.Node) =>
      src.getLineAndCharacterOfPosition(n.getStart()).line + 1;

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
    const guarded = (stmt: ts.Node) => {
      const t = stmt.getText(src);
      if (GUARD.test(t)) return true;
      for (const g of guardNames)
        if (new RegExp(`\\b${g}\\b`).test(t)) return true;
      return false;
    };
    const push = (n: ts.Node, kind: Hit["kind"], what: string, ok: boolean) =>
      out.push({
        file: rel,
        unit: unitOf(n),
        kind,
        what,
        line: lineOf(n),
        guarded: ok || takesAccess(n),
      });

    const visit = (n: ts.Node): void => {
      // 1. SQL text: a string or template that reads a page-linked table.
      if (isStringy(n) && !isStringy(n.parent)) {
        const t = n.getText(src).replace(/delete\s+from\s+\w+/gi, "");
        RAW_TABLE.lastIndex = 0;
        const m = RAW_TABLE.exec(t);
        if (m?.[1]) push(n, "sql", m[1], guarded(statementOf(n)));
        else if (RAW_ARTIFACT_WORDS.test(t))
          push(n, "sql", "artifacts.title", guarded(statementOf(n)));
      }
      // 2. drizzle: .from(T) / .leftJoin(T, ...) over a page-linked table.
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        DRIZZLE_JOIN.has(n.expression.name.text)
      ) {
        const a0 = n.arguments[0];
        if (a0 && ts.isIdentifier(a0) && DRIZZLE.includes(a0.text))
          push(n, "sql", a0.text, guarded(statementOf(n)));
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
            push(n, "sql", `artifacts.${n.name.text}`, guarded(statementOf(p)));
            break;
          }
          if (ts.isBlock(p) || ts.isSourceFile(p)) break;
        }
      }
      // 4. store reads.
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(src);
        const m = STORE_READ.exec(`${callee}(`);
        if (m) push(n, "store", m[0].replace(/[\s(]/g, ""), false);
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return out;
}
