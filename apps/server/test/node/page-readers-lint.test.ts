import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLASSES, type Hit, scanReaders } from "./page-readers-scan.js";

// Every read of data that hangs off a page (asks and comments, words, versions,
// titles and descriptions, search rows, inbox items, follows, held requests,
// listens, pictures, and the DO and R2 reads of a page) is held to the one
// guard. A read passes when its own statement carries the guard so that it
// FILTERS the rows it releases (pageCanSql / pageCanQuery / levelSql /
// listFilterSql / publicServable in WHERE, a JOIN's ON or an EXISTS) or
// REDACTS each protected column (`case when <guard> then a.title end`), or
// when it reads the page a function's `Authorized<...>` proof names. A guard
// that is only projected as a column does not count, and a wildcard read
// (`select *`, `a.*`, drizzle's `select().from(artifacts)`) needs a filter.
//
// Any other read is listed on its own statement, with a marker comment right
// above it: `// page-read-ok: <class> <reason>`. A marker covers one
// statement: a second read in the same function needs a marker of its own,
// and a marker no read stands on is stale and fails. Shaped like
// authz-lint.test.ts and revocation-lint.test.ts.

const SRC = join(import.meta.dirname, "../../src");
const FIXTURES = join(import.meta.dirname, "fixtures/page-readers");

const unlisted = (hits: Hit[]) => hits.filter((h) => !h.guarded && !h.marker);
const unguarded = (hits: Hit[]) => hits.filter((h) => !h.guarded);
const where = (h: Hit) => `${h.file}:${h.line} ${h.unit} (${h.what})`;

describe("page readers lint", () => {
  const scan = scanReaders(SRC);

  it("every read of page-linked data is guarded or listed on its statement", () => {
    expect(unlisted(scan.hits).map(where)).toEqual([]);
  });

  it("no marker is stale", () => {
    expect(
      scan.markers
        .filter((m) => !scan.used.has(m))
        .map((m) => `${m.file}:${m.line}`),
    ).toEqual([]);
  });

  it("a marker covers one read: none is shared by two", () => {
    expect(scan.shared.map((m) => `${m.file}:${m.line}`)).toEqual([]);
  });

  it("every marker has a known class and a reason", () => {
    for (const m of scan.markers) {
      expect(CLASSES, `${m.file}:${m.line}`).toContain(m.class);
      expect(m.reason.length, `${m.file}:${m.line}`).toBeGreaterThan(15);
    }
  });

  it("the scan sees the whole surface (guarded and listed sites)", () => {
    expect(scan.hits.length).toBeGreaterThan(60);
    expect(scan.hits.filter((h) => h.guarded).length).toBeGreaterThan(20);
    for (const kind of ["sql", "store"] as const)
      expect(scan.hits.some((h) => h.kind === kind)).toBe(true);
  });
});

describe("page readers lint: the scan catches a bad reader", () => {
  const all = scanReaders(FIXTURES);
  const bad = all.hits.filter((h) => h.file === "bad.ts");
  it("reports each unguarded form", () => {
    const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
    expect(by).toMatchObject({
      rawInbox: "inbox_items",
      listensTitle: "artifacts.title",
      drizzleAsks: "artifactAsks",
      drizzleTitle: "artifacts.title",
      threadRead: ".commentsList",
      roomRead: ".markdown",
      fileRead: "FILES.get",
    });
  });
  it("reports a wildcard read, raw and drizzle", () => {
    const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
    expect(by).toMatchObject({
      wildcardRaw: "artifacts.*",
      wildcardAlias: "artifacts.*",
      wildcardDrizzle: "artifacts.*",
    });
  });
  it("does not count a guard that is only projected, nor a half-redacted select", () => {
    const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
    expect(by).toMatchObject({
      projectedRaw: "artifacts.title",
      projectedDrizzle: "artifactAsks",
      halfRedacted: "artifacts.title",
    });
  });
  it("does not accept a read of another page inside a function that takes a proof", () => {
    const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
    expect(by).toMatchObject({ proofOtherPage: ".commentsList" });
  });
  it("passes a guard that filters or redacts, and a read of the proof's own page", () => {
    const good = all.hits.filter((h) => h.file === "good.ts");
    expect(good.length).toBeGreaterThanOrEqual(10);
    expect(unguarded(good)).toEqual([]);
  });
});

describe("page readers lint: a guard counts only where it removes the row, or redacts every page-linked column", () => {
  const all = scanReaders(FIXTURES);
  const bad = all.hits.filter((h) => h.file === "bad.ts");
  const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
  it("a guard in a LEFT join's ON releases the private title (raw and drizzle)", () => {
    expect(by).toHaveProperty("leftJoinGuard");
    expect(by).toHaveProperty("leftJoinGuardDrizzle");
  });
  it("a guard under OR removes nothing", () => {
    expect(by).toHaveProperty("orGuard");
  });
  it("a CASE that redacts the title but releases the comment text is not a guard", () => {
    expect(by).toHaveProperty("redactsOnlyTitle");
  });
  it("an EXISTS in WHERE and an INNER join's ON are guards", () => {
    const good = all.hits.filter((h) => h.file === "good.ts");
    const names = good.filter((h) => h.guarded).map((h) => h.unit);
    expect(names).toEqual(
      expect.arrayContaining(["guardedExists", "guardedInnerJoin", "redacted"]),
    );
  });
});

describe("page readers lint: a store read passes only on the id authorizedPage returned for the proof's action", () => {
  const all = scanReaders(FIXTURES);
  const bad = all.hits.filter((h) => h.file === "bad.ts");
  const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
  it("access.artifact.id, a proof for another action, and a key built from other parts are refused", () => {
    expect(by).toMatchObject({
      storeOnAccessId: ".commentsList",
      storeWrongAction: ".commentsList",
      keyFromElsewhere: "FILES.get",
    });
  });
  it("the page id from authorizedPage(proof, action), directly or by a constant, passes", () => {
    const good = all.hits.filter(
      (h) => h.file === "good.ts" && h.kind === "store",
    );
    expect(good.map((h) => h.unit).sort()).toEqual([
      "wrapperDerived",
      "wrapperKey",
      "wrapperRead",
    ]);
    expect(unguarded(good)).toEqual([]);
  });
});

describe("page readers lint: a shape the scan cannot classify needs its own marker", () => {
  const all = scanReaders(FIXTURES);
  const bad = all.hits.filter((h) => h.file === "bad.ts");
  const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
  it("a CTE, a UNION, a subquery in FROM and a dynamic fragment fail even with a guard in WHERE", () => {
    for (const unit of [
      "cteRead",
      "unionRead",
      "fromSubquery",
      "dynamicFragment",
    ])
      expect(by, unit).toHaveProperty(unit);
  });
  it("the same shape with a marker on its statement is listed", () => {
    const listed = all.hits.find((h) => h.unit === "listedCte");
    expect(listed?.guarded).toBe(false);
    expect(listed?.marker?.class).toBe("own-rows");
    expect(unlisted(listed ? [listed] : [])).toEqual([]);
  });
});

describe("page readers lint: a marker covers one statement", () => {
  const all = scanReaders(FIXTURES);
  const two = all.hits.filter(
    (h) => h.file === "marked.ts" && h.unit === "twoReads",
  );
  it("the second read in a listed function needs its own marker", () => {
    expect(two).toHaveLength(2);
    expect(two[0]?.marker?.class).toBe("writer");
    expect(two[1]?.marker).toBeNull();
    expect(unlisted(two)).toEqual([two[1]]);
  });
  it("a marker no read stands on is stale", () => {
    const stale = all.markers.filter((m) => !all.used.has(m));
    expect(stale.map((m) => m.file)).toEqual(["marked.ts"]);
    expect(stale[0]?.class).toBe("system");
  });
});

describe("page readers lint: forms that once passed, or hid a read (adversarial review of #3898)", () => {
  const all = scanReaders(FIXTURES);
  const attackFiles = readdirSync(FIXTURES).filter((f) =>
    f.startsWith("attacks-"),
  );
  const exported = attackFiles.flatMap((f) =>
    [
      ...readFileSync(join(FIXTURES, f), "utf8").matchAll(
        /^export (?:async )?(?:function|const) (\w+)/gm,
      ),
    ].map((m) => [f, m[1] as string] as const),
  );
  const hitsOf = (f: string, unit: string) =>
    all.hits.filter((h) => h.file === f && h.unit === unit);
  // A unit that reads nothing, one whose marker is shared (below), and the
  // rest: each has a read that is not guarded and not listed.
  const NO_READ = new Set(["a6NameLeakDefines"]);
  const MARKER_SHARED = new Set(["a14OneMarker", "a14ObjectMarked"]);

  it("the fixtures are there", () => {
    expect(attackFiles.length).toBe(3);
    expect(exported.length).toBeGreaterThan(35);
  });
  it("every attack is reported: some read of the unit is neither guarded nor listed", () => {
    const passed = exported
      .filter(([, u]) => !NO_READ.has(u) && !MARKER_SHARED.has(u))
      .filter(([f, u]) => unlisted(hitsOf(f, u)).length === 0)
      .map(([f, u]) => `${f} ${u}`);
    expect(passed).toEqual([]);
  });
  it("a read hidden behind one marker is refused: the marker covers two reads", () => {
    const shared = all.shared.map((m) => m.line);
    for (const u of MARKER_SHARED) {
      const hits = hitsOf("attacks-1.ts", u);
      expect(hits.length, u).toBe(2);
      expect(hits[0]?.marker, u).toBe(hits[1]?.marker);
      expect(shared, u).toContain(hits[0]?.marker?.line);
    }
  });
  it("a guard counts by what it is, not by its name: a same-named const, a ternary, a helper under OR, a note", () => {
    for (const u of ["a6NameLeak", "a15CondGuard", "a20Helper", "a20Note"])
      expect(
        unlisted(
          hitsOf(u.startsWith("a20") ? "attacks-3.ts" : "attacks-1.ts", u),
        ).length,
        u,
      ).toBe(1);
  });
  it("NOT, a comparison, a trailing OR and a comment are not a guard; nor is notInArray or notExists", () => {
    for (const u of [
      "a7Not",
      "a7Eq0",
      "a7TrailingOr",
      "a18Commented",
      "a8DrizzleOr",
      "a8DrizzleNot",
      "a8NotIn",
      "a8NotExists",
    ])
      expect(
        unlisted(
          hitsOf(u === "a18Commented" ? "attacks-2.ts" : "attacks-1.ts", u),
        ).length,
        u,
      ).toBe(1);
  });
  it("a guard on another page than the one the row hangs off is not a guard", () => {
    for (const u of ["a9OtherPage", "a9Subselect", "a17InOwner"])
      expect(
        unlisted(
          hitsOf(u.startsWith("a17") ? "attacks-2.ts" : "attacks-1.ts", u),
        ).length,
        u,
      ).toBe(1);
    expect(unlisted(hitsOf("attacks-2.ts", "a17Uncorrelated")).length).toBe(1);
    expect(
      unlisted(hitsOf("attacks-2.ts", "a17Drizzle")).length,
    ).toBeGreaterThan(0);
  });
  it("a read the scan used to miss is seen: comma join, quoted table, table constant, relational API, alias, full join, bucket variable, runtime by name, alias stub", () => {
    for (const u of [
      "a1CommaJoin",
      "a1bCommaTitle",
      "a2Quoted",
      "a3TableConst",
      "a4Relational",
      "a4RelationalTitle",
      "a4Alias",
      "a4FullJoin",
      "a12Bucket",
      "a13AliasData",
      "a16Thumb",
    ])
      expect(unlisted(hitsOf("attacks-1.ts", u)).length, u).toBeGreaterThan(0);
    expect(unlisted(hitsOf("attacks-2.ts", "a19GetByName")).length).toBe(1);
    expect(unlisted(hitsOf("attacks-2.ts", "a19DocRoomVar")).length).toBe(1);
  });
  it("a proof credits a store read of its own page only: SQL that mentions it, and a shadowing variable, are refused", () => {
    expect(unlisted(hitsOf("attacks-1.ts", "a10ProofMention")).length).toBe(1);
    expect(unlisted(hitsOf("attacks-1.ts", "a11ShadowLoop")).length).toBe(1);
    expect(unlisted(hitsOf("attacks-1.ts", "a11ShadowParam")).length).toBe(1);
  });
  it("another statement's guard (an argument of the same call) does not credit the read", () => {
    const hits = hitsOf("attacks-1.ts", "a5Combine");
    expect(
      hits.filter((h) => h.what === "inbox_items" && !h.guarded).length,
    ).toBe(1);
  });
});
