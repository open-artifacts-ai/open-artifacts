import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ALLOW, type AllowTag } from "./page-reads-allowlist.js";
import { type Hit, scanSource, taintedUnits } from "./page-reads-scan.js";

// docs/design/page-reads.md, "The lint". src/page-reads/ is the one module
// that reads page-linked data for a caller. Outside it, a file may not import
// the page-linked drizzle tables, name a page-linked table in any string,
// touch the runtime, doc room or file stores, or reach a table through
// drizzle's relational API. The question is about names, so it is decidable:
// the lint never has to judge whether a guard filters the row it releases
// (the shape that failed in #3898). A file that still does any of it is
// listed in page-reads-allowlist.ts with its exact hit count, and that list
// only shrinks.

const SRC = join(import.meta.dirname, "../../src");
const MODULE = "page-reads/";
/** Where the tables and the client are defined: not readers. */
const DEFINITIONS: Readonly<Record<string, string>> = {
  "db/schema.ts": "defines the tables",
  "db/client.ts": "builds the drizzle instance over the schema",
};
/** The module's public surface: only these leave src/page-reads/index.ts. */
const API = [
  "authorizePage",
  "callerOfProof",
  "listensFor",
  "pageOf",
  "readCommentThreads",
  "readableTitles",
  "setThreadStatus",
  "storeCall",
].sort();
const TAGS: readonly AllowTag[] = ["not yet moved", "prose", "declaration"];

const rel = (abs: string) => relative(SRC, abs).split(sep).join("/");
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out.sort();
}

/** Hits per file outside the module and the definitions. */
function scanAll(): Map<string, Hit[]> {
  const out = new Map<string, Hit[]>();
  for (const f of sources(SRC)) {
    const r = rel(f);
    if (r.startsWith(MODULE) || r in DEFINITIONS) continue;
    const hits = scanSource(f, readFileSync(f, "utf8"));
    if (hits.length) out.set(r, hits);
  }
  return out;
}

const show = (file: string, hits: Hit[]) =>
  hits.map((h) => `${file}:${h.line} ${h.kind} in ${h.unit}: ${h.text}`);

describe("page-reads module lint", () => {
  const found = scanAll();

  it("no file outside src/page-reads/ reads page-linked data, unless listed with its exact count", () => {
    const bad: string[] = [];
    for (const [file, hits] of found) {
      const e = ALLOW[file];
      if (!e)
        bad.push(
          `${file}: ${hits.length} unlisted hit(s); read through src/page-reads/ instead`,
          ...show(file, hits),
        );
      else if (hits.length > e.hits)
        bad.push(
          `${file}: ${hits.length} hits, allowlist says ${e.hits}; a new read goes through src/page-reads/`,
          ...show(file, hits),
        );
      else if (hits.length < e.hits)
        bad.push(
          `${file}: ${hits.length} hits, allowlist says ${e.hits}; lower the count (the list only shrinks)`,
        );
    }
    expect(bad).toEqual([]);
  });

  it("the allowlist has no stale entry, and every entry has a known tag and a reason where one is due", () => {
    const bad: string[] = [];
    for (const [file, e] of Object.entries(ALLOW)) {
      if (!found.has(file)) bad.push(`${file}: no hit left; delete the entry`);
      if (!TAGS.includes(e.tag)) bad.push(`${file}: unknown tag ${e.tag}`);
      if (e.tag !== "not yet moved" && !e.reason?.trim())
        bad.push(`${file}: a "${e.tag}" entry needs a reason`);
      if (!(e.hits > 0)) bad.push(`${file}: hits must be positive`);
    }
    expect(bad).toEqual([]);
  });

  it("a prose or declaration entry carries no table import, no SQL-shaped string and no store call", () => {
    const bad: string[] = [];
    for (const [file, e] of Object.entries(ALLOW)) {
      if (e.tag === "not yet moved") continue;
      for (const h of found.get(file) ?? []) {
        const sqlish =
          /\b(select|insert|update|delete|returning|join)\b/i.test(h.text) ||
          /\bfrom\s+[a-z_.]+\s+(where|join|as|[a-z]\b)/i.test(h.text);
        if (h.kind === "table" || h.kind === "query" || sqlish)
          bad.push(...show(file, [h]));
        if (e.tag === "prose" && h.kind === "store" && h.text !== "FILES")
          bad.push(...show(file, [h]));
      }
    }
    expect(bad).toEqual([]);
  });

  it("the module's API is exactly the reviewed list, and only index.ts is imported from outside", () => {
    const index = join(SRC, MODULE, "index.ts");
    const sf = ts.createSourceFile(
      index,
      readFileSync(index, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const names: string[] = [];
    for (const st of sf.statements) {
      if (!ts.isExportDeclaration(st) || st.isTypeOnly) continue;
      const c = st.exportClause;
      expect(c && ts.isNamedExports(c)).toBe(true);
      if (c && ts.isNamedExports(c))
        for (const el of c.elements)
          if (!el.isTypeOnly) names.push(el.name.text);
      // Only functions and types leave the module: never a table or a stub.
    }
    expect(sf.statements.every((s) => ts.isExportDeclaration(s))).toBe(true);
    expect(names.sort()).toEqual(API);
    const bad: string[] = [];
    for (const f of sources(SRC)) {
      const r = rel(f);
      if (r.startsWith(MODULE)) continue;
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/from\s+"([^"]*page-reads\/[^"]+)"/g))
        if (!/page-reads\/index\.js$/.test(m[1] as string))
          bad.push(`${r}: imports ${m[1]}; use src/page-reads/index.ts`);
    }
    expect(bad).toEqual([]);
  });

  it("the scanner sees each kind of hit", () => {
    const f = join(SRC, "services", "probe.ts");
    const kinds = (text: string) => scanSource(f, text).map((h) => h.kind);
    expect(kinds(`import { artifacts } from "../db/schema.js";`)).toEqual([
      "table",
    ]);
    expect(kinds(`import * as s from "../db/schema.js";`)).toEqual(["table"]);
    expect(kinds(`import type { artifacts } from "../db/schema.js";`)).toEqual(
      [],
    );
    expect(kinds(`import { users } from "../db/schema.js";`)).toEqual([]);
    expect(kinds(`export { follows } from "../db/schema.js";`)).toEqual([
      "table",
    ]);
    expect(kinds(`const s = "SELECT title FROM Artifacts";`)).toEqual(["sql"]);
    expect(kinds("const s = `from/**/chat_messages`;")).toEqual(["sql"]);
    expect(kinds(`const s = "/api/artifacts/x";`)).toEqual([]);
    expect(kinds(`const s = "Open Artifacts";`)).toEqual([]);
    expect(kinds(`const b = env.FILES;`)).toEqual(["store"]);
    expect(kinds(`const b = env["DOC_ROOM"];`)).toEqual(["store"]);
    expect(kinds(`runtimeStub(env, id).commentsList("all");`)).toEqual([
      "store",
    ]);
    expect(kinds(`db.query.inboxItems.findMany();`)).toEqual(["query"]);
    expect(kinds(`db.query[k].findMany();`)).toEqual(["query"]);
    expect(kinds(`c.req.query("status");`)).toEqual([]);
  });
});

describe("the 29 readers of attack round 2 fail the module lint", () => {
  const dir = join(import.meta.dirname, "fixtures", "page-reads");
  // Placed as if they were src/services/: outside the module.
  const at = (name: string) => join(SRC, "services", "attack", name);
  const files = new Map([
    [at("attacks.ts"), readFileSync(join(dir, "attacks.ts"), "utf8")],
    [at("names.ts"), readFileSync(join(dir, "names.ts"), "utf8")],
  ]);
  const ATTACKS = [
    "b1EqInSelect",
    "b2EqUnderOr",
    "b3DrizzleOrJoin",
    "b4NestedNotExists",
    "b5ScalarSubquery",
    "b6LevelAnyShare",
    "b7Distinct",
    "b7DistinctWhole",
    "b8QuotedStar",
    "b8MainQualified",
    "b8CommentBeforeTable",
    "b9UpdateReturning",
    "b9DeleteReturning",
    "b10Concat",
    "b11AliasArgOrder",
    "b12NsGetter",
    "b13FilesElem",
    "b13FilesRenamed",
    "b14SchemaNs",
    "b14Renamed",
    "b15DrizzleReturning",
    "b16ActionMismatch",
    "c1NotEq",
    "c2ScalarExistsField",
    "c3TableColumns",
    "c4ColsConst",
    "c5ImportedTableName",
    "c6RenamedImport",
    "c7LocalConst",
  ];

  it("lists all 29, each exported from the fixture", () => {
    expect(new Set(ATTACKS).size).toBe(29);
    const text = files.get(at("attacks.ts")) as string;
    for (const a of ATTACKS)
      expect(text).toMatch(new RegExp(`export function ${a}\\(`));
  });

  it("every one of them reaches a hit, so the lint fails it", () => {
    const tainted = taintedUnits(files).get(at("attacks.ts")) as Set<string>;
    expect(ATTACKS.filter((a) => !tainted.has(a))).toEqual([]);
  });

  it("each fixture file fails the lint on its own (unlisted hits)", () => {
    for (const [f, text] of files)
      expect(scanSource(f, text).length).toBeGreaterThan(0);
  });

  it("a reader written through the module's API has no hit (control)", () => {
    const f = at("good.ts");
    expect(scanSource(f, readFileSync(join(dir, "good.ts"), "utf8"))).toEqual(
      [],
    );
  });
});
