import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Env } from "../env.js";
import { transferDoSnapshot } from "../page-reads/index.js";
import { restore, type Snapshot, snapshot } from "./snapshot.js";

const kinds = z.enum(["artifact_runtime", "bus_hub", "doc_room"]);
type Kind = z.infer<typeof kinds>;
const cell = z.union([
  z.null(),
  z.string(),
  z.number().finite(),
  z.strictObject({ bytes: z.string() }),
  z.strictObject({ integer: z.string().regex(/^-?\d{1,19}$/) }),
]);
const schema = z.strictObject({
  kind: kinds,
  empty: z.boolean(),
  tables: z.array(
    z.strictObject({
      name: z.string(),
      columns: z.array(z.string()),
      rows: z.array(z.array(cell)),
    }),
  ),
  kv: z.record(z.string(), z.string()).optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type DoSnapshotPayload = z.infer<typeof schema>;
export type EncodedSnapshot = DoSnapshotPayload["tables"];

function encode(data: Snapshot): EncodedSnapshot {
  return data.map(({ name, columns, rows }) => ({
    name,
    columns,
    rows: rows.map((row) =>
      row.map((value) =>
        value instanceof ArrayBuffer
          ? { bytes: Buffer.from(value).toString("base64") }
          : value,
      ),
    ),
  }));
}

function decode(tables: EncodedSnapshot): Snapshot {
  return tables.map(({ name, columns, rows }) => ({
    name,
    columns,
    rows: rows.map((row) =>
      row.map((value) => {
        if (!value || typeof value !== "object" || !("bytes" in value))
          return value;
        const bytes = Buffer.from(value.bytes, "base64");
        if (bytes.toString("base64") !== value.bytes)
          throw new Error("Invalid snapshot bytes");
        return new Uint8Array(bytes).buffer;
      }),
    ),
  }));
}

// Only logical application keys travel. Never copy a shared DO's workspace:name.
const artifactKeys = [
  "pushRecipient",
  "wordsArtifactId",
  "wordsRetry",
  "ie:room",
  "ie:leaves",
];
function structured(key: string) {
  return key !== "pushRecipient" && key !== "wordsArtifactId";
}

function payload(
  kind: Kind,
  tables: EncodedSnapshot,
  kv: Record<string, string> = {},
): DoSnapshotPayload {
  const pairs = Object.keys(kv)
    .sort()
    .map((key) => [key, kv[key]]);
  const empty = !pairs.length && tables.every((t) => !t.rows.length);
  const sha256 = createHash("sha256")
    .update(JSON.stringify({ tables, kv: pairs }))
    .digest("hex");
  return { kind, empty, tables, ...(pairs.length ? { kv } : {}), sha256 };
}

function parse(kind: Kind, input: unknown) {
  // Parsing also puts table and cell fields back in canonical order after JSON/RPC.
  const data = schema.parse(input);
  const keys = Object.keys(data.kv ?? {});
  if (
    data.kind !== kind ||
    keys.some((k) => kind !== "artifact_runtime" || !artifactKeys.includes(k))
  )
    throw new Error("Invalid snapshot kind or keys");
  const expected = payload(kind, data.tables, data.kv);
  if (data.empty !== expected.empty || data.sha256 !== expected.sha256)
    throw new Error("Snapshot checksum mismatch");
  return data;
}

export function exportSnapshot(storage: DurableObjectStorage, kind: Kind) {
  const tables = snapshot(storage.sql, "name");
  const kv: Record<string, string> = {};
  if (kind === "artifact_runtime") {
    // Keep the schema but leave viewer identities, private labels and leases
    // on the source. A migration disconnects all live clients.
    for (const table of tables) {
      if (table.name.startsWith("viewer_presence_")) table.rows = [];
    }
    for (const key of artifactKeys) {
      const value = storage.kv.get(key);
      if (value === undefined) continue;
      if (structured(key)) kv[key] = JSON.stringify(value);
      else if (typeof value === "string") kv[key] = value;
      else throw new Error("Invalid snapshot KV value");
    }
    // ArtifactRuntime creates exactly this singleton on first access. Keep any
    // different counters, even after the last user document is deleted.
    const totals = tables.find((t) => t.name === "totals");
    const seed: Record<string, string | number> = {
      _rowid_: 1,
      id: 1,
      bytes: 0,
      day: 0,
      writes: 0,
      cols: "{}",
    };
    if (
      totals?.rows.length === 1 &&
      totals.columns.every((column, i) => totals.rows[0][i] === seed[column])
    )
      totals.rows = [];
  }
  return payload(kind, encode(tables), kv);
}

// Verify the actual stored values before committing. A schema, constraint,
// type-affinity or digest failure rolls back both SQLite and synchronous KV.
export function importSnapshot(
  storage: DurableObjectStorage,
  kind: Kind,
  input: DoSnapshotPayload,
) {
  const data = parse(kind, input);
  const tables = decode(data.tables);
  return storage.transactionSync(() => {
    restore(storage.sql, tables, "name");
    if (kind === "artifact_runtime") {
      storage.sql.exec(
        "insert or ignore into totals (id, bytes, day, writes, cols) values (1, 0, 0, 0, '{}')",
      );
      for (const key of artifactKeys) {
        const value = data.kv?.[key];
        if (value === undefined) storage.kv.delete(key);
        else storage.kv.put(key, structured(key) ? JSON.parse(value) : value);
      }
    }
    const { sha256 } = exportSnapshot(storage, kind);
    if (sha256 !== data.sha256)
      throw new Error("Restored snapshot checksum mismatch");
    return { sha256 };
  });
}

// A rejection escaping blockConcurrencyWhile resets the DO. Keep a rejected
// import from discarding the target's open sockets and unflushed edits.
export async function migrateExclusively<T>(
  ctx: DurableObjectState,
  fn: () => Promise<T>,
): Promise<T> {
  const result = await ctx.blockConcurrencyWhile(async () => {
    try {
      return { value: await fn() };
    } catch (error) {
      return { error };
    }
  });
  if ("error" in result) throw result.error;
  return result.value;
}

export function closeMigrationSockets(ctx: DurableObjectState) {
  for (const ws of ctx.getWebSockets()) {
    try {
      // Disarm queued messages and close events from the previous room.
      ws.serializeAttachment(null);
      ws.close(1012, "workspace migration");
    } catch {
      // Already closed.
    }
  }
}

// Called only from a platform invocation, or SharedControl with withTenantEnv.
export async function handleDoMigration(
  req: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(req.url);
  const missing = () => new Response("Not found", { status: 404 });
  const match = /^\/do\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  const kind = kinds.safeParse(match?.[1]);
  if (
    url.origin !== "https://migration.internal" ||
    !kind.success ||
    !match?.[2] ||
    (req.method !== "GET" && req.method !== "PUT")
  )
    return missing();
  let name: string;
  try {
    name = decodeURIComponent(match[2]);
  } catch {
    return missing();
  }
  if (!name || name === "." || name === "..") return missing();
  let data: DoSnapshotPayload | undefined;
  if (req.method === "PUT") {
    try {
      data = parse(kind.data, await req.json());
    } catch {
      return new Response("Invalid migration snapshot", { status: 400 });
    }
  }
  const result = await transferDoSnapshot(env, kind.data, name, data);
  return result ? Response.json(result) : missing();
}
