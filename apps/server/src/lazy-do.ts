/**
 * Symbol method on lazy Durable Object entrypoint shells that returns the
 * already-loaded real DO instance (or undefined before first load).
 */
export const PEEK_LAZY_IMPL = Symbol("peekLazyImpl");

/**
 * Helper for lightweight Durable Object entrypoint shells that dynamically
 * import their real implementation on first invocation.
 *
 * Every listed RPC / lifecycle method is installed directly on `proto` at
 * module load time so Cloudflare Workers RPC and Hibernatable WebSockets
 * discover all methods normally while deferring heavy transitive imports
 * (AI SDK, MCP, Yjs, ProseMirror, Zod, Drizzle) out of Worker startup.
 *
 * When the real instance is already loaded (e.g. after `blockConcurrencyWhile`
 * completes), synchronous methods execute synchronously so `runInDurableObject`
 * callers see identical sync return values; otherwise they await lazy load.
 */
export function defineLazyMethods<T extends object>(
  proto: object,
  methods: readonly (keyof T & string)[],
  getImpl: (self: unknown) => Promise<T>,
  getSyncImpl: (self: unknown) => T | undefined,
): void {
  for (const name of methods) {
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function (this: unknown, ...args: unknown[]) {
        const sync = getSyncImpl(this);
        if (sync) {
          const fn = sync[name] as (...a: unknown[]) => unknown;
          return fn.apply(sync, args);
        }
        return getImpl(this).then((impl) => {
          const fn = impl[name] as (...a: unknown[]) => unknown;
          return fn.apply(impl, args);
        });
      },
    });
  }
}

/**
 * Wraps a lazy Durable Object shell instance in a Proxy so any property or
 * test-hook access (e.g. `runInDurableObject` inspecting `r.now`, `r.sql`,
 * `r.docLoads`, `r.indexer`) transparently forwards to the loaded real instance
 * once `blockConcurrencyWhile` has initialized it.
 */
export function createLazyDoProxy<T extends object, S extends object>(
  target: S,
  getSyncImpl: (self: S) => T | undefined,
): S {
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === PEEK_LAZY_IMPL) return () => getSyncImpl(t);
      if (typeof prop === "symbol") {
        const v = Reflect.get(t, prop, t);
        return typeof v === "function" ? v.bind(t) : v;
      }
      if (prop === "ctx" || prop === "env") return Reflect.get(t, prop, t);
      const impl = getSyncImpl(t);
      if (impl && prop in impl) {
        // Keep shell prototype overrides (e.g. multitenant subclass `alarm()`)
        // when the property exists directly on the shell chain and is a method
        // overridden by a subclass; otherwise forward to the real instance.
        const ownOrProto = Reflect.get(t, prop, receiver);
        if (prop === "alarm" && typeof ownOrProto === "function") {
          return ownOrProto.bind(receiver);
        }
        const v = Reflect.get(impl, prop, impl);
        return typeof v === "function" ? v.bind(impl) : v;
      }
      const v = Reflect.get(t, prop, receiver);
      return typeof v === "function" ? v.bind(receiver) : v;
    },
    set(t, prop, value) {
      if (typeof prop === "symbol") return Reflect.set(t, prop, value, t);
      const impl = getSyncImpl(t);
      if (impl) return Reflect.set(impl, prop, value, impl);
      return Reflect.set(t, prop, value, t);
    },
  });
}

/**
 * Extracts public instance method names from a Durable Object class `T`,
 * excluding base `DurableObject` members. Used with `AssertExactMethods` to
 * fail `tsc` if a method is added to or removed from the real class without
 * updating its lazy shell.
 */
export type PublicMethodNames<T, Base = object> = {
  [K in Exclude<keyof T, keyof Base>]: T[K] extends (
    ...args: never[]
  ) => unknown
    ? K & string
    : never;
}[Exclude<keyof T, keyof Base>];

/** Compile-time assertion that `Actual` equals `Expected`. */
export type AssertExactMethods<
  Expected extends string,
  Actual extends string,
> = [Exclude<Expected, Actual>, Exclude<Actual, Expected>] extends [
  never,
  never,
]
  ? true
  : never;
