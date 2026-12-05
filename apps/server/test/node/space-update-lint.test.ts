import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// #1499, invariant 6 of the share-row contract: "Leaving a space leaves its
// folders." Every write that changes a page's `space_id` or `owner_id`
// without moving its whole folder sets `folder_id` (and `deleted_via`) to null
// in the same update. This test lists every UPDATE of artifacts.space_id or
// owner_id in the source, so a new one cannot skip the rule.

const SRC = join(import.meta.dirname, "../../src");

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

/** Comments out, so a mention in prose never counts. */
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

type Update = { set: string };

/** Every `update artifacts set ...` (SQL) and `.update(artifacts).set({...})` in `text`. */
function updatesOf(text: string): Update[] {
  const code = strip(text);
  const out: Update[] = [];
  for (const m of code.matchAll(
    /\bupdate\s+artifacts\s+set\s([\s\S]*?)(?=\bwhere\b|\breturning\b|`|"\s*[,)])/gi,
  ))
    out.push({ set: m[1] ?? "" });
  for (const m of code.matchAll(/\.update\(artifacts\)\s*\.set\(\{([^}]*)\}/g))
    out.push({ set: m[1] ?? "" });
  return out;
}

const writesSpace = (u: Update) =>
  /\b(space_id|owner_id|spaceId|ownerId)\b\s*[=:,}]/.test(u.set);
const clearsFolder = (u: Update) =>
  /\bfolder_id\s*=\s*null\b/i.test(u.set) &&
  /\bdeleted_via\s*=\s*null\b/i.test(u.set);

describe("every update of artifacts.space_id or owner_id leaves the folder", () => {
  const found = files(SRC).flatMap((f) =>
    updatesOf(readFileSync(f, "utf8"))
      .filter(writesSpace)
      .map((u) => ({ file: relative(SRC, f).split(sep).join("/"), u })),
  );

  it("lists the known writes, so the scan is not vacuous", () => {
    expect(found.map((f) => f.file).sort()).toEqual([
      "services/spaces.ts",
      "services/spaces.ts",
      "services/spaces.ts",
    ]);
  });

  it("each one sets folder_id and deleted_via to null in the same update", () => {
    expect(
      found
        .filter((f) => !clearsFolder(f.u))
        .map((f) => `${f.file}: ${f.u.set.slice(0, 60)}`),
    ).toEqual([]);
  });

  it("finds an update that skips the rule (self-test)", () => {
    const bad = updatesOf(
      'await env.DB.prepare("update artifacts set space_id = ?, owner_id = ? where id = ?")',
    );
    expect(
      bad.filter(writesSpace).filter((u) => !clearsFolder(u)),
    ).toHaveLength(1);
    const drizzle = updatesOf(
      "await db.update(artifacts).set({ spaceId: x }).where(eq(artifacts.id, id));",
    );
    expect(
      drizzle.filter(writesSpace).filter((u) => !clearsFolder(u)),
    ).toHaveLength(1);
    const ok = updatesOf(
      'prepare("update artifacts set owner_id = ?1, space_id = ?1, folder_id = null, deleted_via = null where id = ?2")',
    );
    expect(ok.filter(writesSpace).every(clearsFolder)).toBe(true);
    // A change that touches neither column is not this rule's.
    expect(
      updatesOf(
        'prepare("update artifacts set has_thumbnail = 1 where id = ?")',
      ).filter(writesSpace),
    ).toEqual([]);
  });
});
