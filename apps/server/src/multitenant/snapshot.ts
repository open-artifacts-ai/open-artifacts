// Logical, same-schema snapshots for provisioning. Identifiers and trigger SQL
// always come from the destination schema. The caller only supplies row data.
const quote = (id: string) => `"${id.replaceAll('"', '""')}"`;
type ColumnOrder = "cid" | "name";
function layout(sql: SqlStorage, columnOrder: ColumnOrder) {
  return sql
    .exec<{ name: string; wr: number }>(`select name,wr from pragma_table_list
    where schema='main' and type in ('table','virtual')
    and (name not glob 'sqlite_*' or name='sqlite_sequence')
    and name not glob '_cf_*' order by name='sqlite_sequence', name`)
    .toArray()
    .map(({ name, wr }) => {
      const columns = sql
        .exec<{ name: string; pk: number }>(
          "select name,pk from pragma_table_info(?) order by cid",
          name,
        )
        .toArray();
      const names = columns.map((c) => c.name);
      // ALTER TABLE appends columns. An upgraded object can have the same
      // logical schema as a fresh one in a different physical order.
      if (columnOrder === "name") names.sort();
      if (!wr) names.unshift("_rowid_");
      const order = wr
        ? columns
            .filter((c) => c.pk)
            .sort((a, b) => a.pk - b.pk)
            .map((c) => quote(c.name))
            .join(",")
        : "_rowid_";
      return { name, columns: names, order };
    });
}

// workerd exposes SQLite integers as JS numbers. Project out-of-range values
// as decimal text before crossing that boundary, including rowids.
type Cell = SqlStorageValue | { integer: string };
function projection(column: string) {
  const c = quote(column);
  return `CASE WHEN typeof(${c})='integer' AND ${c} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${c} AS TEXT) ELSE ${c} END, typeof(${c})`;
}
function checkFinite(value: Cell) {
  if (typeof value === "number" && !Number.isFinite(value))
    throw new Error("Non-finite snapshot REAL");
}
function decode(values: SqlStorageValue[]) {
  const row: Cell[] = [];
  for (let i = 0; i < values.length; i += 2) {
    const value = values[i];
    checkFinite(value);
    row.push(
      values[i + 1] === "integer" && typeof value === "string"
        ? { integer: value }
        : value,
    );
  }
  return row;
}
export type Snapshot = {
  name: string;
  columns: string[];
  rows: Cell[][];
}[];

export function snapshot(
  sql: SqlStorage,
  columnOrder: ColumnOrder = "cid",
): Snapshot {
  return layout(sql, columnOrder).map(({ name, columns, order }) => {
    const rows = Array.from(
      sql
        .exec(
          `select ${columns.map(projection)} from ${quote(name)} order by ${order}`,
        )
        .raw(),
      decode,
    );
    return { name, columns, rows };
  });
}

export function restore(
  sql: SqlStorage,
  data: Snapshot,
  columnOrder: ColumnOrder = "cid",
) {
  const tables = layout(sql, columnOrder);
  if (data.length !== tables.length)
    throw new Error("Snapshot schema mismatch");
  const triggers = sql
    .exec<{ name: string; sql: string }>(
      "select name,sql from sqlite_master where type='trigger' order by rowid",
    )
    .toArray();
  sql.exec("PRAGMA defer_foreign_keys=ON");
  for (const trigger of triggers)
    sql.exec(`drop trigger ${quote(trigger.name)}`);
  // Clear migration seeds first. Replaying a trigger would duplicate outbox,
  // membership and personal-space rows already present in the snapshot.
  for (const { name } of tables) sql.exec(`delete from ${quote(name)}`);
  for (const [i, { name, columns }] of tables.entries()) {
    const table = data[i];
    if (
      table.name !== name ||
      JSON.stringify(columns) !== JSON.stringify(table.columns)
    )
      throw new Error("Snapshot schema mismatch");
    if (name === "sqlite_sequence") sql.exec("delete from sqlite_sequence");
    const insert = `insert into ${quote(name)} (${columns.map(quote)}) values`;
    for (const row of table.rows) {
      if (row.length !== columns.length)
        throw new Error("Snapshot row mismatch");
      const values: SqlStorageValue[] = [];
      const placeholders = row.map((cell) => {
        if (
          cell !== null &&
          typeof cell === "object" &&
          !(cell instanceof ArrayBuffer)
        ) {
          if (
            !/^-?\d+$/.test(cell.integer) ||
            BigInt.asIntN(64, BigInt(cell.integer)).toString() !== cell.integer
          )
            throw new Error("Invalid snapshot integer");
          values.push(cell.integer);
          return "cast(? as integer)";
        }
        checkFinite(cell);
        values.push(cell);
        return "?";
      });
      sql.exec(`${insert} (${placeholders})`, ...values);
    }
  }
  for (const trigger of triggers) sql.exec(trigger.sql);
  if (sql.exec("pragma foreign_key_check").toArray().length)
    throw new Error("Invalid snapshot references");
}
