import type { Env } from "../src/env.js";

/**
 * `e` with a D1 binding that runs `f` once, before or after the `nth` (first
 * by default) statement whose SQL matches `match`: a fixed interleaving point
 * for a revocation or a write between two stages of one read. No sleeps and
 * no timers: the callback runs in the statement's own turn. Statements run
 * inside DB.batch never fire it.
 */
export function raced(
  e: Env,
  match: RegExp,
  when: "before" | "after",
  f: () => Promise<void>,
  nth = 1,
): Env {
  let seen = 0;
  let fired = false;
  const fire = async (k: number) => {
    if (fired || k !== nth) return;
    fired = true;
    await f();
  };
  const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(st, {
      get(t, k) {
        if (k === "bind") return (...a: unknown[]) => wrap(t.bind(...a), sql);
        if (
          (k === "first" || k === "all" || k === "run" || k === "raw") &&
          match.test(sql)
        )
          return async (...a: unknown[]) => {
            seen += 1;
            const at = seen;
            if (when === "before") await fire(at);
            const r = await (
              t[k] as (...x: unknown[]) => Promise<unknown>
            ).apply(t, a);
            if (when === "after") await fire(at);
            return r;
          };
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  const DB = new Proxy(e.DB, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...e, DB };
}
