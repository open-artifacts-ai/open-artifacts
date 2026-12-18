import type { Env } from "../src/env.js";

/**
 * An env whose D1 runs `after` once, directly after the first statement or
 * batch the code under test completes. Deterministic: the competing write
 * lands exactly between two of the code's own database reads, with no timer.
 * Statements the code prepares are unwrapped again for `batch`.
 */
export function hookAfterFirstD1(base: Env, after: () => Promise<void>): Env {
  let fired = false;
  const fire = async () => {
    if (fired) return;
    fired = true;
    await after();
  };
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (st: D1PreparedStatement): D1PreparedStatement => {
    const w = new Proxy(st, {
      get(t, k) {
        if (k === "bind")
          return (...a: unknown[]) => wrap(t.bind(...(a as never[])));
        if (k === "all" || k === "first" || k === "run" || k === "raw")
          return async (...a: unknown[]) => {
            const r = await (
              t as unknown as Record<string, (...x: unknown[]) => unknown>
            )[k as string]?.(...a);
            await fire();
            return r;
          };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    real.set(w, st);
    return w;
  };
  const db = new Proxy(base.DB, {
    get(t, k) {
      if (k === "prepare") return (q: string) => wrap(t.prepare(q));
      if (k === "batch")
        return async (sts: D1PreparedStatement[]) => {
          const r = await t.batch(sts.map((s) => real.get(s) ?? s));
          await fire();
          return r;
        };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...(base as object), DB: db } as unknown as Env;
}
