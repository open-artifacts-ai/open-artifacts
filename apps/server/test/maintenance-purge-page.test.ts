import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { runMaintenance } from "../src/services/maintenance.js";
import { login } from "./helpers.js";

it("bounds physical purge candidate reads across 10000 backoff rows and advances last-examined cursor", async () => {
  const now = Date.now();
  const owner = await login("purge-page@example.test");
  await env.DB.prepare(
    "insert into settings(key,value) values ('upload_protocol','2') on conflict(key) do update set value='2'",
  ).run();
  await env.DB.prepare(`with recursive n(x) as (select 1 union all select x+1 from n where x<10000)
 insert into artifacts(id,owner_id,title,format,created_at,updated_at,deleted_at,purge_after)
 select 'purge-page-'||printf('%06d',x),?,'backoff','markdown',0,0,x,? from n`)
    .bind(owner.userId, now + 86400000)
    .run();
  let reads = 0;
  const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(t, k) {
        if (k === "bind") return (...args: unknown[]) => wrap(t.bind(...args));
        if (k === "all")
          return async () => {
            const r = await t.all();
            reads += r.meta.rows_read;
            return r;
          };
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  const DB = new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare")
        return (sql: string) =>
          sql.includes("from artifacts a indexed by artifacts_deleted_idx")
            ? wrap(t.prepare(sql))
            : t.prepare(sql);
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  for (const last of [0, 9900]) {
    const rid = last
      ? await env.DB.prepare("select rowid r from artifacts where id=?")
          .bind(`purge-page-${String(last).padStart(6, "0")}`)
          .first<number>("r")
      : 0;
    await env.DB.prepare(
      "insert into settings(key,value) values ('upload_purge_artifact_cursor',?) on conflict(key) do update set value=excluded.value",
    )
      .bind(JSON.stringify([last, rid]))
      .run();
    reads = 0;
    const r = await runMaintenance({ ...env, DB }, "purge", { at: now });
    const cursor = await env.DB.prepare(
      "select value from settings where key='upload_purge_artifact_cursor'",
    ).first<string>("value");
    console.warn("RPC_PURGE_RAW_PAGE", last, reads, cursor, JSON.stringify(r));
    expect(reads).toBeLessThanOrEqual(128);
    expect(r.complete).toBe(true);
    expect(r.progress).toBe(0);
    expect(JSON.parse(cursor!)[0]).toBe(last + 32);
  }
});

it("wraps an empty tail in the same bounded purge invocation", async () => {
  const now = Date.now();
  const owner = await login("purge-wrap@example.test");
  await env.DB.prepare(
    "delete from artifacts where id like 'purge-page-%'",
  ).run();
  await env.DB.prepare(
    "insert into artifacts(id,owner_id,title,format,created_at,updated_at,deleted_at) values('purge-wrap',?,'wrap','markdown',0,0,?)",
  )
    .bind(owner.userId, now - 31 * 86400000)
    .run();
  await env.DB.prepare(
    "insert into settings(key,value) values('upload_purge_artifact_cursor',?) on conflict(key) do update set value=excluded.value",
  )
    .bind(JSON.stringify([now, 9999999]))
    .run();
  const r = await runMaintenance(env, "purge", { at: now });
  expect(r.complete).toBe(true);
  expect(r.progress).toBe(1);
  expect(r.census.statements).toBeLessThanOrEqual(48);
  expect(
    await env.DB.prepare(
      "select id from artifacts where id='purge-wrap'",
    ).first(),
  ).toBeNull();
  console.warn("PURGE_EMPTY_TAIL_WRAP", JSON.stringify(r));
});
