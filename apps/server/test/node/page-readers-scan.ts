import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// The scanner behind page-readers-lint.test.ts: finds every read of data that
// hangs off a page, and says whether the guard is in the same statement.
//
// A guard counts only when it decides which rows the statement releases: it
// sits in WHERE, in a JOIN's ON, or in an EXISTS (it FILTERS), or it wraps each
// protected column (`case when <guard> then a.title end`, it REDACTS). A guard
// that is only projected as a column (`select level_sql as lv`) excludes
// nothing and does not count. Wildcard reads (`select *`, `a.*`, drizzle's
// `select().from(artifacts)`) release every column, so only a filter counts.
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
  /\.comments(?:List|GetWithLatest|Get|Participants|OpenMentions|TargetStates|ReplyTargets|TypedFirsts|HeldTargets|HeldCanon|HeldScan|AskAuthors|Status)\s*\(|\.markdown\s*\(|\bFILES\s*\.\s*(?:get|head)\s*\(/;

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

/** The clause a position is in, from the SQL text before it (paren-aware). */
function clauseBefore(text: string): Where | null {
  const t = text
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\$\{[^}]*\}/g, "?")
    .toLowerCase();
  const stack: (string | null)[] = [null];
  const re =
    /\(|\)|\b(select|from|join|where|on|having|group by|order by|limit|set|values|returning)\b/g;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    if (m[0] === "(") stack.push(null);
    else if (m[0] === ")") {
      if (stack.length > 1) stack.pop();
    } else stack[stack.length - 1] = m[1] ?? null;
  }
  let clause: string | null = null;
  for (let i = stack.length - 1; i >= 0 && !clause; i--)
    clause = stack[i] ?? null;
  if (!clause) return null;
  if (/\bor\s*\(?\s*$/.test(t)) return "other";
  if (clause === "select")
    return /\bcase\s+when\s*\(?\s*$/.test(t) ? "redact" : "other";
  return clause === "where" || clause === "on" || clause === "having"
    ? "filter"
    : "other";
}

/**
 * The SQL text of template `t` before the substitution that holds `occ`:
 * literal text only, earlier substitutions kept as `${...}` for clauseBefore.
 */
function textBefore(
  t: ts.TemplateExpression,
  occ: ts.Node,
  src: ts.SourceFile,
): string {
  let text = t.head.text;
  for (const span of t.templateSpans) {
    if (
      occ.getStart(src) >= span.expression.getStart(src) &&
      occ.getEnd() <= span.expression.getEnd()
    )
      return text;
    text += `\${${span.expression.getText(src)}}${span.literal.text}`;
  }
  return text;
}

/** Where a guard occurrence sits, climbing from it to `root`. */
function whereIs(occ: ts.Node, root: ts.Node, src: ts.SourceFile): Where {
  for (let p: ts.Node | undefined = occ.parent; p; p = p.parent) {
    if (ts.isTemplateExpression(p)) {
      const w = clauseBefore(textBefore(p, occ, src));
      if (w) return w;
    }
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression)) {
      const name = p.expression.name.text;
      const at = p.arguments.findIndex(
        (a) =>
          occ.getStart(src) >= a.getStart(src) && occ.getEnd() <= a.getEnd(),
      );
      if (at >= 0 && (name === "where" || name === "having")) return "filter";
      if (
        at >= 1 &&
        (name === "leftJoin" ||
          name === "innerJoin" ||
          name === "rightJoin" ||
          name === "fullJoin")
      )
        return "filter";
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

/** Whether every protected column in the raw statement's select lists is wrapped in `case when ${...} then`. */
function allProtectedRedacted(text: string): boolean {
  const lists = selectLists(text);
  if (lists.length === 0) return false;
  for (const list of lists)
    for (const item of splitList(list)) {
      if (WILDCARD_ITEM.test(item)) return false;
      if (
        new RegExp(`\\b(?:${PROTECTED})\\b`, "i").test(item) &&
        !/^\s*case\s+when\s*\$\{[\s\S]*?\}\s*then\b/i.test(item)
      )
        return false;
    }
  return true;
}

// ---- proofs: a read inside a function that takes an Authorized<..> proof

/** Names a function derives from its proof parameters (the proof itself, and anything computed from it). */
function proofNames(fn: ts.FunctionLikeDeclaration): Set<string> {
  const names = new Set<string>();
  for (const q of fn.parameters)
    if (
      q.type &&
      /\bAuthorized\b/.test(q.type.getText()) &&
      ts.isIdentifier(q.name)
    )
      names.add(q.name.text);
  if (names.size === 0 || !fn.body) return names;
  const mentions = (n: ts.Node | undefined): boolean => {
    if (!n) return false;
    let hit = false;
    const walk = (x: ts.Node): void => {
      if (hit) return;
      if (
        ts.isIdentifier(x) &&
        names.has(x.text) &&
        !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)
      )
        hit = true;
      else ts.forEachChild(x, walk);
    };
    walk(n);
    return hit;
  };
  for (let grew = true; grew; ) {
    grew = false;
    const walk = (x: ts.Node): void => {
      if (
        ts.isVariableDeclaration(x) &&
        ts.isIdentifier(x.name) &&
        !names.has(x.name.text) &&
        mentions(x.initializer)
      ) {
        names.add(x.name.text);
        grew = true;
      }
      ts.forEachChild(x, walk);
    };
    walk(fn.body);
  }
  return names;
}

const mentionsAny = (n: ts.Node, names: ReadonlySet<string>): boolean => {
  let hit = false;
  const walk = (x: ts.Node): void => {
    if (hit) return;
    if (
      ts.isIdentifier(x) &&
      names.has(x.text) &&
      !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)
    )
      hit = true;
    else ts.forEachChild(x, walk);
  };
  walk(n);
  return hit;
};

/** The nearest enclosing function that takes a proof, and the names derived from it. */
function proofScope(n: ts.Node): Set<string> | null {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent)
    if (isFn(p)) {
      const names = proofNames(p);
      if (names.size > 0) return names;
    }
  return null;
}

/** The expression a store read names its page (or file) by, if it is spelled in the call. */
function storeTarget(call: ts.CallExpression): ts.Node | null {
  const callee = call.expression.getText();
  if (/\bFILES\s*\.\s*(?:get|head)$/.test(callee))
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

    /** Guarded: a filter, or every protected column redacted (never for a wildcard). */
    const guardedSql = (
      stmt: ts.Node,
      lit: ts.Node | null,
      wildcard: boolean,
    ): boolean => {
      const occs = guardOccurrences(stmt, guardNames).map((o) => ({
        o,
        w: whereIs(o, stmt, src),
      }));
      if (occs.some((x) => x.w === "filter")) return true;
      if (wildcard) return false;
      if (!occs.some((x) => x.w === "redact")) return false;
      // Redaction counts only when each protected column is wrapped.
      if (lit && isStringy(lit)) return allProtectedRedacted(lit.getText(src));
      return false;
    };

    const push = (n: ts.Node, kind: Hit["kind"], what: string, ok: boolean) => {
      const proof = !ok ? proofScope(n) : null;
      let viaProof = false;
      if (proof) {
        if (kind === "store" && ts.isCallExpression(n)) {
          const target = storeTarget(n);
          viaProof = target
            ? mentionsAny(target, proof)
            : mentionsAny(n.expression, proof);
        } else viaProof = mentionsAny(statementOf(n), proof);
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
            // Redaction: this column sits in a `case when` template that holds the guard.
            let wrapped = false;
            for (
              let q: ts.Node | undefined = n.parent;
              q && q !== p;
              q = q.parent
            )
              if (
                ts.isTemplateExpression(q) &&
                /\bcase\s+when\b/i.test(q.getText(src)) &&
                guardOccurrences(q, guardNames).length > 0
              )
                wrapped = true;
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
  return { hits, markers, used };
}
