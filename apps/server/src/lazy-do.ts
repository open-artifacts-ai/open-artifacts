/**
 * Symbol method on lazy Durable Object entrypoint shells that returns the
 * already-loaded real DO instance (or undefined before first load).
 */
export const PEEK_LAZY_IMPL = Symbol("peekLazyImpl");

const LAZY_LOAD_POLL_MS = 5;
const LAZY_LOAD_MAX_WAITS = 3000;

function yieldOwnIoContext(): Promise<void> {
  const sched = (
    globalThis as { scheduler?: { wait?: (ms: number) => Promise<void> } }
  ).scheduler;
  if (typeof sched?.wait === "function") return sched.wait(LAZY_LOAD_POLL_MS);
  return new Promise<void>((resolve) => setTimeout(resolve, LAZY_LOAD_POLL_MS));
}

/**
 * Loads a lazy module once per isolate without sharing an in-flight dynamic
 * `import()` Promise across Durable Object or request I/O contexts.
 *
 * In workerd (including `@cloudflare/vitest-plugin`'s module runner), a dynamic
 * `import()` started inside one DO's I/O context cannot be awaited concurrently
 * by another DO (`Cannot perform I/O on behalf of a different Durable Object`).
 * Serializing the one-time load with a plain boolean and per-context
 * `scheduler.wait` keeps every caller inside its own I/O context and caches
 * only the resolved module object (never a Promise).
 */
export function createLazyModuleLoader<M>(
  load: () => Promise<M>,
): () => Promise<M> {
  let cached: M | undefined;
  let loading = false;
  return async () => {
    if (cached) return cached;
    let waits = 0;
    while (loading && waits < LAZY_LOAD_MAX_WAITS) {
      waits++;
      await yieldOwnIoContext();
      if (cached) return cached;
    }
    loading = true;
    try {
      const mod = await load();
      cached = mod;
      return mod;
    } finally {
      loading = false;
    }
  };
}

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

function findImplDescriptor(
  impl: object,
  prop: string | symbol,
): PropertyDescriptor | undefined {
  let cur: object | null = impl;
  while (cur && cur !== Object.prototype) {
    const desc = Reflect.getOwnPropertyDescriptor(cur, prop);
    if (desc) return desc;
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

/**
 * Wraps a lazy Durable Object shell instance in a Proxy so any property or
 * test-hook access (e.g. `runInDurableObject` inspecting `r.now`, `r.sql`,
 * `r.docLoads`, `r.indexer`, `r.env`, or spying on internal methods)
 * transparently forwards to the loaded real instance.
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
      if (prop === "ctx") return Reflect.get(t, prop, t);
      const impl = getSyncImpl(t);
      if (prop === "env") {
        return impl ? Reflect.get(impl, prop, impl) : Reflect.get(t, prop, t);
      }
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
    has(t, prop) {
      if (typeof prop === "symbol") return prop in t;
      const impl = getSyncImpl(t);
      return (impl !== undefined && prop in impl) || prop in t;
    },
    set(t, prop, value) {
      if (typeof prop === "symbol") return Reflect.set(t, prop, value, t);
      const impl = getSyncImpl(t);
      if (prop === "env") {
        const okT = Reflect.set(t, prop, value, t);
        return impl ? Reflect.set(impl, prop, value, impl) && okT : okT;
      }
      if (impl) return Reflect.set(impl, prop, value, impl);
      return Reflect.set(t, prop, value, t);
    },
    deleteProperty(t, prop) {
      if (typeof prop === "symbol") return Reflect.deleteProperty(t, prop);
      const impl = getSyncImpl(t);
      if (prop === "env") {
        const okT = Reflect.deleteProperty(t, prop);
        return impl ? Reflect.deleteProperty(impl, prop) && okT : okT;
      }
      if (impl) return Reflect.deleteProperty(impl, prop);
      return Reflect.deleteProperty(t, prop);
    },
    defineProperty(t, prop, descriptor) {
      if (typeof prop === "symbol") {
        return Reflect.defineProperty(t, prop, descriptor);
      }
      const impl = getSyncImpl(t);
      if (prop === "env") {
        const okT = Reflect.defineProperty(t, prop, descriptor);
        return impl
          ? Reflect.defineProperty(impl, prop, descriptor) && okT
          : okT;
      }
      if (impl) {
        const okI = Reflect.defineProperty(impl, prop, descriptor);
        if (!descriptor.configurable) {
          Reflect.defineProperty(t, prop, descriptor);
        }
        return okI;
      }
      return Reflect.defineProperty(t, prop, descriptor);
    },
    getOwnPropertyDescriptor(t, prop) {
      if (typeof prop === "symbol" || prop === "ctx") {
        return Reflect.getOwnPropertyDescriptor(t, prop);
      }
      const impl = getSyncImpl(t);
      if (impl) {
        const tDesc = Reflect.getOwnPropertyDescriptor(t, prop);
        if (tDesc && !tDesc.configurable) return tDesc;
        // Workerd RPC rejects methods that appear as own properties on the DO
        // instance (`Object.hasOwn(instance, key)`), so never synthesize an own
        // descriptor for methods already exposed on the shell prototype.
        const proto = Object.getPrototypeOf(t);
        if (proto && prop in proto) {
          return tDesc;
        }
        const iDesc = findImplDescriptor(impl, prop);
        if (iDesc?.configurable) return iDesc;
        return tDesc;
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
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
