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
