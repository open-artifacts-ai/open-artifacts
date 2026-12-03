import { env } from "cloudflare:workers";
import { R, UploadCreatedSchema } from "@oa/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { resetBreaker, setRetryDeps } from "../src/db/retry.js";
import { purgeBackoff, purgeDeleted } from "../src/services/artifacts.js";
import { runMaintenance } from "../src/services/maintenance.js";
import { api, fetchAndWait, login } from "./helpers.js";

const app = createApp(),
  day = 86400000;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetBreaker();
  setRetryDeps(null);
  await purgeDeleted(env, Date.now() + 100 * day);
});
async function fixture(leases = 0) {
  const a = await login(`purge-fault-${crypto.randomUUID()}@example.test`);
  await env.DB.prepare(
    "insert into settings(key,value) values('upload_protocol','2') on conflict(key) do update set value='2'",
  ).run();
  const page = await api(app, R.artifacts, a.cookie, {
    method: "POST",
    body: { title: "purge-fault", format: "markdown", content: "original" },
  });
  expect(page.status).toBe(201);
  const { id } = (await page.json()) as { id: string };
  for (let i = 0; i < leases; i++) {
    const r = await api(app, R.uploads, a.cookie, {
      method: "POST",
      body: { artifactId: id, path: `staged-${i}.txt`, size: 3 },
    });
    expect(r.status).toBe(201);
    const u = UploadCreatedSchema.parse(await r.json());
    expect(
      (
        await fetchAndWait(
          app,
          new Request(u.url, {
            method: "PUT",
            headers: { "content-length": "3" },
            body: "abc",
          }),
        )
      ).status,
    ).toBe(204);
  }
  await env.DB.prepare("update artifacts set deleted_at=? where id=?")
    .bind(Date.now() - 31 * day, id)
    .run();
  await env.DB.prepare(
    "delete from settings where key='upload_purge_artifact_cursor'",
  ).run();
  return id;
}
const row = (id: string) =>
  env.DB.prepare(
    "select id,purge_attempts,purge_after from artifacts where id=?",
  )
    .bind(id)
    .first<{ id: string; purge_attempts: number; purge_after: number }>();
it.each(["list", "delete"] as const)(
  "R2 %s failure preserves the fence/backoff and resumes on a later bounded call",
  async (operation) => {
    const id = await fixture();
    let calls = 0;
    const FILES = new Proxy(env.FILES, {
      get(t, k) {
        const v = Reflect.get(t, k, t);
        if (k === operation)
          return async () => {
            calls++;
            throw Error("injected non-transient R2 failure");
          };
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const now = Date.now(),
      r = await runMaintenance({ ...env, FILES }, "purge", { at: now });
    expect(r.complete).toBe(false);
    expect(calls).toBeGreaterThan(0);
    expect(r.r2Failures).toBeGreaterThan(0);
    expect(r.census.statements).toBeLessThanOrEqual(48);
    expect(await row(id)).toMatchObject({
      purge_attempts: 1,
      purge_after: now + purgeBackoff(1),
    });
    expect(
      await env.DB.prepare(
        "select artifact_id from upload_purge_fences where artifact_id=?",
      )
        .bind(id)
        .first(),
    ).not.toBeNull();
    const recovered = await runMaintenance(env, "purge", { at: now + day + 1 });
    expect(recovered.complete).toBe(true);
    expect(recovered.progress).toBe(1);
    expect(await row(id)).toBeNull();
    console.warn(
      "PURGE_R2_RECOVERY",
      JSON.stringify({ operation, failed: r, recovered }),
    );
  },
);
it.each([false, true])(
  "terminal batch failure with committed=%s stays atomic and replay-safe",
  async (committed) => {
    const id = await fixture(3);
    let terminal = 0;
    const DB = new Proxy(env.DB, {
      get(t, k) {
        if (k === "batch")
          return async (items: D1PreparedStatement[]) => {
            if (items.length === 9) {
              terminal++;
              if (committed) await t.batch(items);
              throw Error(
                "D1_ERROR: Network connection lost at terminal transaction",
              );
            }
            return t.batch(items);
          };
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const now = Date.now(),
      r = await runMaintenance({ ...env, DB }, "purge", { at: now });
    expect(terminal).toBe(1);
    expect(r.complete).toBe(false);
    expect(r.census.failedCalls).toBe(1);
    expect(r.census.statements).toBeLessThanOrEqual(48);
    const current = await row(id);
    expect(current === null).toBe(committed);
    if (!committed) {
      expect(current?.purge_attempts).toBe(1);
      expect(
        (await runMaintenance(env, "purge", { at: now + day + 1 })).progress,
      ).toBe(1);
    } else
      expect(
        (await runMaintenance(env, "purge", { at: now + day + 1 })).progress,
      ).toBe(0);
    expect(await row(id)).toBeNull();
    expect(
      await env.DB.prepare("select count(*) n from uploads where artifact_id=?")
        .bind(id)
        .first("n"),
    ).toBe(0);
    expect(
      (await env.FILES.list({ prefix: `files/${id}/` })).objects,
    ).toHaveLength(0);
    console.warn(
      "PURGE_TERMINAL_FAULT",
      JSON.stringify({ committed, terminal, report: r }),
    );
  },
);
it("charges three physical protocol attempts before reclaiming three staged cells and finalizing", async () => {
  const id = await fixture(3);
  let attempts = 0;
  const DB = new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare")
        return (sql: string) => {
          const raw = t.prepare(sql);
          if (!sql.includes("key = 'upload_protocol'")) return raw;
          return new Proxy(raw, {
            get(q, m) {
              if (m === "first")
                return async (column?: string) => {
                  attempts++;
                  if (attempts < 3)
                    throw Error(
                      "D1_ERROR: internal error; retry protocol fixture",
                    );
                  return column === undefined ? q.first() : q.first(column);
                };
              const v = Reflect.get(q, m, q);
              return typeof v === "function" ? v.bind(q) : v;
            },
          });
        };
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  vi.useFakeTimers();
  setRetryDeps({ random: () => 0 });
  resetBreaker();
  const pending = runMaintenance({ ...env, DB }, "purge", { at: Date.now() });
  await vi.runAllTimersAsync();
  const r = await pending;
  expect(attempts).toBeGreaterThanOrEqual(3);
  expect(r.census.failedCalls).toBe(2);
  expect(r.complete).toBe(false);
  expect(r.progress).toBe(1);
  expect(r.census.statements).toBeLessThanOrEqual(48);
  expect(await row(id)).toBeNull();
  console.warn(
    "PURGE_PROTOCOL_THREE_ATTEMPTS",
    JSON.stringify({ attempts, report: r }),
  );
});
