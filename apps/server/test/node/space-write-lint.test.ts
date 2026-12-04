import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// #1499 slice 1, invariant 6 and "Address changes": three rules over the
// source, the way shares-lint pins reads of `shares`.
// 1. Every write that changes a page's `space_id` or `owner_id` sets
//    `folder_id` and `deleted_via` to null in the same update, so a page that
//    leaves a space never keeps a pointer into a folder it left.
// 2. Every statement that deletes `shares` rows by address has a matching
//    `share_rows` statement beside it (email move, erase, directory deletion).
// 3. Every mention of `share_rows` sits in a listed file; a new one fails
//    until listed with its reason.
// 4. Every place that serves a page on its public visibility alone excludes a
//    sealed page (a stray public row must never serve Memory).

const SRC = join(import.meta.dirname, "../../src");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}
const files = walk(SRC).map((p) => ({
  rel: relative(SRC, p).split("\\").join("/"),
  text: readFileSync(p, "utf8"),
}));
const code = (t: string) =>
  t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("a write that changes a page's space or owner clears its folder", () => {
  // `update artifacts set <assignments> where`, raw SQL in a template or string.
  const UPDATE = /update\s+artifacts\s+set\s+([\s\S]*?)\bwhere\b/gi;
  const hits: { rel: string; set: string }[] = [];
  for (const f of files)
    for (const m of code(f.text).matchAll(UPDATE))
      if (/\b(space_id|owner_id)\s*=/i.test(m[1] ?? ""))
        hits.push({ rel: f.rel, set: m[1] ?? "" });

  it("finds the three writers (the lint is not vacuous)", () => {
    expect(hits.map((h) => h.rel).sort()).toEqual([
      "services/spaces.ts",
      "services/spaces.ts",
      "services/spaces.ts",
    ]);
  });

  it("each sets folder_id and deleted_via to null in the same update", () => {
    for (const h of hits) {
      expect(h.set, `${h.rel}: ${h.set.slice(0, 80)}`).toMatch(
        /folder_id\s*=\s*null/i,
      );
      expect(h.set, `${h.rel}: ${h.set.slice(0, 80)}`).toMatch(
        /deleted_via\s*=\s*null/i,
      );
    }
  });

  it("no drizzle update of the artifacts table sets spaceId or ownerId", () => {
    const bad = files
      .filter((f) =>
        /\.update\(artifacts\)\s*\.set\(\{[^}]*\b(spaceId|ownerId)\b/.test(
          code(f.text),
        ),
      )
      .map((f) => f.rel);
    expect(bad).toEqual([]);
  });
});

describe("a treatment that drops an address's page shares drops its folder rows", () => {
  // Keyed by the address alone (not "this page and this address").
  const BY_ADDRESS =
    /delete from shares\s+where\s+(?:\$\{\w+\}\s+and\s+)?email\s*=/i;
  const treatments = files.filter((f) => BY_ADDRESS.test(code(f.text)));
  it("is exactly email move, member erase and directory deletion", () => {
    expect(treatments.map((f) => f.rel).sort()).toEqual([
      "directory/apply.ts",
      "services/email-move.ts",
      "services/members.ts",
    ]);
  });
  for (const f of treatments)
    it(`${f.rel} also deletes the address's share_rows`, () => {
      expect(code(f.text)).toMatch(/delete from share_rows/i);
    });
  it("email move re-keys them too, the higher role winning", () => {
    const t = code(
      files.find((f) => f.rel === "services/email-move.ts")?.text ?? "",
    );
    expect(t).toMatch(/insert into share_rows/i);
    expect(t).toMatch(/on conflict[^`]*share_rows|share_rows\.role/i);
  });
});

describe("every mention of share_rows is in a listed file", () => {
  const ALLOWED: Record<string, string> = {
    "db/schema.ts": "the table",
    "auth/grants.ts": "the merged grant and the held-grant fragments",
    "auth/folders.ts": "folder level and the visible trail (rule 10)",
    "services/folders.ts":
      "folder trash, restore, purge and member erase drop their folder rows",
    "runtime/revoke-outbox.ts":
      "the revoke outbox reads who held a row on a folder before it closes",
    "services/notices.ts": "guest-share notices read folder rows beside pages",
    "services/shares.ts": "inherited grantees on the share list, read-only",
    "services/email-move.ts": "re-key on an address change",
    "services/members.ts": "member erase drops the address's rows",
    "directory/apply.ts": "directory deletion drops the address's rows",
  };
  it("lists exactly the files that mention it", () => {
    const using = files
      .filter((f) => /\bshare_rows\b|\bshareRows\b/.test(code(f.text)))
      .map((f) => f.rel)
      .sort();
    expect(using).toEqual(Object.keys(ALLOWED).sort());
  });
});

describe("public serving excludes a sealed page", () => {
  // Each reads `visibility = 'public'` as the whole reason to serve a page.
  const SERVING = [
    "content/app.ts",
    "routes/shell.ts",
    "site/app.ts",
    "site/hub-data.ts",
    "site/hub.ts",
  ];
  for (const rel of SERVING)
    it(`${rel} checks the page's folder is not sealed`, () => {
      const t = code(files.find((f) => f.rel === rel)?.text ?? "");
      // Through publicServableRaw/Sql (auth/authz.ts), which carry the sealed
      // rule, or its own sealed check (content/app.ts).
      expect(t).toMatch(
        /publicServable(?:Raw|Sql)\(|kind\s*=\s*'sealed'|row\.sealed|\.sealed/,
      );
    });
  it("publicServableRaw and publicServableSql carry the sealed rule", () => {
    const t = code(files.find((f) => f.rel === "auth/authz.ts")?.text ?? "");
    expect(t).toMatch(/publicServableRaw[\s\S]{0,200}notSealedRaw\(alias\)/);
    expect(t).toMatch(/publicServableSql[\s\S]{0,200}not \$\{sealedSql\(\)\}/);
  });
  it("isPubliclyServable takes the sealed flag", () => {
    const t = code(files.find((f) => f.rel === "auth/policy.ts")?.text ?? "");
    expect(t).toMatch(/!a\.sealed/);
  });
});
