// Fixture for page-readers-lint.test.ts (adversarial review of #3898): every
// export reads page-linked data in a way the scan once passed or missed. Each
// unit must be reported (no guard, no marker), or its marker must be shared.
declare const db: any;
declare const sql: any;
declare const artifactAsks: any;
declare function listFilterSql(...a: unknown[]): unknown;
declare function or(...a: unknown[]): unknown;
declare function eq(...a: unknown[]): unknown;
// A20 a helper whose text names a guard counts as a guard, wherever the guard sits inside it.
const mine = (c: any) => or(listFilterSql(c, "all"), eq(artifactAsks.open, 1));
export function a20Helper(c: unknown) {
  return db.select().from(artifactAsks).where(mine(c));
}
const debugNote = { why: "callers must add listFilterSql(c) themselves" };
export function a20Note() {
  return db.select().from(artifactAsks).where(sql`${debugNote} is not null`);
}
