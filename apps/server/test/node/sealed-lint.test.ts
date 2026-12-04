import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// #1499, "The sealed rule lives in auth/": the SQL that says a page or folder
// is sealed (`kind = 'sealed'`, a `'sealed'` kind literal in TypeScript) is
// written in apps/server/src/auth/ only (sealed.ts, authz.ts, folders.ts), so
// no reader invents its own copy of the rule and drifts from authorize().
// Anything else calls sealedSql / sealedRaw / notSealedRaw / sealedOkRaw /
// notSealedPageSql, or publicServableSql / publicServableRaw. A place that
// must name the kind is listed below with its reason; a stale entry fails.

const SRC = join(import.meta.dirname, "../../src");
const LITERAL = /'sealed'|"sealed"/;

type Site = { file: string; contains: string; reason: string };
const ALLOWED: readonly Site[] = [
  {
    file: "services/members.ts",
    contains: "kind = 'sealed'",
    reason:
      "purgeSealed deletes the sealed folders themselves (they hold no page and are not a page read): the writer side of the sealed folder, run only by member erase after its claim",
  },
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

/** Every line of src outside auth/, migrations and comments that names the sealed kind. */
function hits(): { file: string; line: string }[] {
  const out: { file: string; line: string }[] = [];
  for (const path of files(SRC)) {
    const file = relative(SRC, path);
    if (file.startsWith("auth/") || file.startsWith("db/migrations")) continue;
    for (const raw of readFileSync(path, "utf8").split("\n")) {
      const line = raw.trim();
      if (/^(\*|\/\/|\/\*)/.test(line)) continue;
      if (LITERAL.test(line)) out.push({ file, line });
    }
  }
  return out;
}

const listed = (h: { file: string; line: string }) =>
  ALLOWED.some((s) => s.file === h.file && h.line.includes(s.contains));

describe("the sealed kind is written in auth/ only", () => {
  it("every other mention is a listed site", () => {
    // db/schema.ts holds the table: its index, check and column words.
    const loose = hits()
      .filter((h) => h.file !== "db/schema.ts")
      .filter((h) => !listed(h))
      .map((h) => `${h.file}: ${h.line}`);
    expect(loose).toEqual([]);
  });
  it("no ALLOWED entry is stale", () => {
    const all = hits();
    const stale = ALLOWED.filter(
      (s) => !all.some((h) => h.file === s.file && h.line.includes(s.contains)),
    ).map((s) => `${s.file}: ${s.contains}`);
    expect(stale).toEqual([]);
  });
  it("sees a planted literal (the lint can fail)", () => {
    const planted = "where sf.kind = 'sealed'";
    expect(LITERAL.test(planted)).toBe(true);
    expect(LITERAL.test('const k = "sealed";')).toBe(true);
    expect(LITERAL.test("sealedSql()")).toBe(false);
  });
});
