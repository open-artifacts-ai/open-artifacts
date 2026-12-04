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
