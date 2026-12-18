import { logInfo, logWarn } from "../log.js";
import { inheritRetries, retryRead } from "./retry-policy.js";
import { isStorageFailure } from "./storage-failure.js";

export {
  breakerOpen,
  isolateRetries,
  RETRY,
  type RetryDeps,
  resetBreaker,
  retryRead,
  type StoreKind,
  setRetryDeps,
  withReadBudget,
} from "./retry-policy.js";

// ---------------------------------------------------------------- d1

const WRITE_WORD =
  /\b(?:insert|update|delete|replace|upsert|returning|create|drop|alter|pragma|vacuum|analyze|reindex|attach|detach|begin|savepoint)\b/i;
const READ_START = /^(?:select|explain|with)\b/i;
const LEADING_NOISE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)/;

/**
 * True only for SQL that can't write: its first keyword (past leading
 * comments) is SELECT, EXPLAIN or WITH, and no write keyword appears
 * anywhere in the text, comments and string literals included. Erring
 * towards false is safe: an unclassified statement gets one try.
 */
export function isReadOnlySql(sql: string): boolean {
  let s = sql;
  for (let m = LEADING_NOISE.exec(s); m; m = LEADING_NOISE.exec(s))
    s = s.slice(m[0].length);
  return READ_START.test(s) && !WRITE_WORD.test(sql);
}

/**
 * isReadOnlySql per SQL text. Query builders send the same few hundred texts
 * (values are bound, not inlined), and the regex scan over a long statement
 * was a tenth of GET /api/v1/me's code CPU (#4553). Bounded: cleared when
 * full, so ad hoc texts can't grow it without limit.
 */
const readOnlyMemo = new Map<string, boolean>();
const READ_ONLY_MEMO_MAX = 2000;
function readOnlyCached(sql: string): boolean {
  let v = readOnlyMemo.get(sql);
  if (v === undefined) {
    v = isReadOnlySql(sql);
    if (readOnlyMemo.size >= READ_ONLY_MEMO_MAX) readOnlyMemo.clear();
    readOnlyMemo.set(sql, v);
  }
  return v;
}

type ReadMethod = "first" | "all" | "raw";
const READS: readonly ReadMethod[] = ["first", "all", "raw"];

/** A retrying statement -> the real statement it reads through. */
const realStatement = new WeakMap<object, D1PreparedStatement>();

/**
 * A read-only statement whose `first`, `all` and `raw` retry, and whose
 * `bind` returns the same kind: a plain object inheriting from the real
 * statement (Object.create, no Proxy), with those four as own properties.
 * The real statement itself is never changed (patching it in place recurses
 * when a binding hands back proxied statements, as test doubles do), and
 * the wrapped binding's batch() unwraps it (realStatement), so D1 always
 * receives real D1PreparedStatement objects. `run` is inherited untouched.
 */
function patchStatement(
  s: D1PreparedStatement,
  db: D1Database,
): D1PreparedStatement {
  const rec = s as unknown as Record<string, (...a: unknown[]) => unknown>;
  const p = Object.create(s) as Record<string, unknown>;
  for (const m of READS)
    p[m] = (...a: unknown[]) =>
      retryRead("d1", () => rec[m]?.(...a) as Promise<unknown>, db);
  p.bind = (...a: unknown[]) =>
    patchStatement(rec.bind?.(...a) as D1PreparedStatement, db);
  realStatement.set(p, s);
  return p as unknown as D1PreparedStatement;
}

/** The statements D1 itself should see: retrying ones unwrapped. */
const unwrapAll = (stmts: D1PreparedStatement[]): D1PreparedStatement[] =>
  stmts.map((x) => realStatement.get(x) ?? x);

/** Every wrapper made here, so wrapping one again is a no-op. */
const wrappers = new WeakSet<object>();
const d1Memo = new WeakMap<D1Database, D1Database>();
const kvMemo = new WeakMap<KVNamespace, KVNamespace>();
const envMemo = new WeakMap<object, object>();

/** `db` whose read-only statements retry: one wrapper per binding. */
export function retryingD1<T extends D1Database | undefined>(db: T): T {
  if (!db || wrappers.has(db)) return db;
  const hit = d1Memo.get(db);
  if (hit) return hit as T;
  const target = db as D1Database;
  const prepare = (sql: string) => {
    const s = target.prepare(sql);
    return readOnlyCached(sql) ? patchStatement(s, target) : s;
  };
  // Never retried: a batch may hold writes.
  const batch = (stmts: D1PreparedStatement[]) =>
    target.batch(unwrapAll(stmts));
  const w = new Proxy(target, {
    get(t, p) {
      if (p === "prepare") return prepare;
      if (p === "batch") return batch;
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  wrappers.add(w);
  d1Memo.set(target, w);
  return w as T;
}

// ---------------------------------------------------------------- kv

/** `kv` whose `get` retries: one wrapper per binding. */
export function retryingKv<T extends KVNamespace | undefined>(kv: T): T {
  if (!kv || wrappers.has(kv)) return kv;
  const hit = kvMemo.get(kv);
  if (hit) return hit as T;
  const target = kv as KVNamespace;
  const get = (...a: unknown[]) =>
    retryRead("kv", () =>
      (target.get as (...x: unknown[]) => Promise<unknown>).apply(target, a),
    );
  const w = new Proxy(target, {
    get(t, p) {
      if (p === "get") return get;
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  wrappers.add(w);
  kvMemo.set(target, w);
  return w as T;
}

// ---------------------------------------------------------------- r2

const r2Memo = new WeakMap<R2Bucket, R2Bucket>();
/** A retrying bucket -> the real one. */
const rawR2 = new WeakMap<R2Bucket, R2Bucket>();
const R2_RETRIED = new Set(["get", "head", "list", "delete"]);

/** Fixed fields for a final R2 failure: operation, binding, error code. Never keys. */
function logR2Failure(op: string, e: unknown): void {
  const msg = e instanceof Error ? e.message : "";
  logWarn("r2_failed", undefined, {
    op,
    bucket: "FILES",
    class: e instanceof Error ? e.name : typeof e,
    code: /\((\d+)\)$/.exec(msg)?.[1] ?? null,
    transient: isStorageFailure(e),
  });
}

/** `bucket` whose get, head, list and delete retry; every failure is logged. */
export function retryingR2<T extends R2Bucket | undefined>(bucket: T): T {
  if (!bucket || wrappers.has(bucket)) return bucket;
  const hit = r2Memo.get(bucket);
  if (hit) return hit as T;
  const target = bucket as R2Bucket;
  const w = new Proxy(target, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (typeof v !== "function") return v;
      const op = String(p);
      const call = (...a: unknown[]) =>
        (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
      if (op === "put")
        return (...a: unknown[]) =>
          call(...a).catch((e) => {
            logR2Failure(op, e);
            throw e;
          });
      if (!R2_RETRIED.has(op)) return v.bind(t);
      return (...a: unknown[]) =>
        retryRead("r2", () => call(...a), target).catch((e) => {
          logR2Failure(op, e);
          throw e;
        });
    },
  });
  wrappers.add(w);
  r2Memo.set(target, w);
  rawR2.set(w, target);
  inheritRetries(target, w);
  return w as T;
}

/**
 * put for a fresh key with bytes held in memory (string or buffer, never a
 * stream, no onlyIf): same key and same bytes each time, so a repeat is safe.
 */
export async function putIdempotent(
  bucket: R2Bucket,
  key: string,
  value: string | ArrayBuffer | ArrayBufferView,
  options?: Omit<R2PutOptions, "onlyIf">,
): Promise<R2Object | null> {
  // The raw bucket, so a try that is then retried logs only r2_retry.
  const raw = rawR2.get(bucket) ?? bucket;
  const size =
    typeof value === "string"
      ? new TextEncoder().encode(value).byteLength
      : value.byteLength;
  let tries = 0;
  try {
    return await retryRead(
      "r2",
      async () => {
        tries++;
        try {
          return await raw.put(key, value, options);
        } catch (e) {
          if (
            tries > 1 &&
            /\(10058\)$/.test(e instanceof Error ? e.message : "")
          ) {
            // The earlier try may have committed and lost its reply; this
            // replay hit R2's one-write-per-second-per-key limit. If the key
            // holds our bytes, the put succeeded.
            const head = await raw.head(key).catch(() => null);
            if (head && head.size === size) return head;
          }
          if (isStorageFailure(e))
            logInfo("r2_retry", { op: "put", bucket: "FILES" });
          throw e;
        }
      },
      raw,
    );
  } catch (e) {
    logR2Failure("put", e);
    throw e;
  }
}

// ---------------------------------------------------------------- env

/**
 * `env` with DB and OAUTH_KV read through retryingD1 and retryingKv. One
 * wrapper per Env (WeakMap), so caches keyed on Env or D1Database keep
 * hitting. A Proxy, so every other binding and var reads through live.
 */
export function withRetries<E extends object>(env: E): E {
  if (wrappers.has(env)) return env;
  const hit = envMemo.get(env);
  if (hit) return hit as E;
  const w = new Proxy(env, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (p === "DB") return retryingD1(v as D1Database | undefined);
      if (p === "OAUTH_KV") return retryingKv(v as KVNamespace | undefined);
      if (p === "FILES") return retryingR2(v as R2Bucket | undefined);
      return v;
    },
  });
  wrappers.add(w);
  envMemo.set(env, w);
  return w;
}
