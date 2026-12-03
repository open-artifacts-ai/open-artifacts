import { env } from "cloudflare:workers";
import { R, UploadCreatedSchema } from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { purgeNow } from "../src/services/artifacts.js";
import { runMaintenance } from "../src/services/maintenance.js";
import { api, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const owner = () => login(`stage-access-${crypto.randomUUID()}@x.com`);
async function activate() {
  await env.DB.prepare(
    "insert into settings(key,value) values ('upload_protocol','2') on conflict(key) do update set value='2'",
  ).run();
}
async function page(cookie: string) {
  const r = await api(app, R.artifacts, cookie, {
    method: "POST",
    body: { title: "Staged access", format: "markdown", content: "original" },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as { id: string };
}
async function upload(cookie: string, id: string) {
  const r = await api(app, R.uploads, cookie, {
    method: "POST",
    body: { artifactId: id, path: "a.txt", size: 3 },
  });
  expect(r.status, await r.clone().text()).toBe(201);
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
  return u;
}

it("stolen staged intents cannot cross members or artifacts even with editor access", async () => {
  const a = await owner(),
    b = await owner(),
    c = await owner();
  await activate();
  const first = await page(a.cookie),
    second = await page(b.cookie);
  for (const [email, role] of [
    [b.userId, "editor"],
    [c.userId, "viewer"],
  ] as const) {
    const address = await env.DB.prepare("select email from users where id = ?")
      .bind(email)
      .first<string>("email");
    const r = await api(app, R.shares(first.id), a.cookie, {
      method: "PUT",
      body: { email: address, role },
    });
    expect(r.status, await r.clone().text()).toBe(200);
  }
  const held = await upload(a.cookie, first.id);
  const consume = (cookie: string | null, id: string, uploadId: string) =>
    api(app, R.versions(id), cookie, {
      method: "POST",
      body: {
        id,
        title: "Published staged access",
        entry: "a.txt",
        files: { "a.txt": { uploadId } },
      },
    });
  for (const [cookie, id] of [
    [b.cookie, first.id],
    [b.cookie, second.id],
    [a.cookie, second.id],
  ] as const) {
    const rejected = await consume(cookie, id, held.uploadId);
    expect(rejected.status, await rejected.clone().text()).toBe(
      cookie === a.cookie ? 404 : 400,
    );
    if (cookie !== a.cookie)
      expect(await rejected.json()).toMatchObject({
        error: { details: { reason: "invalid_upload" } },
      });
  }
  expect((await consume(c.cookie, first.id, held.uploadId)).status).toBe(404);
  expect((await consume(null, first.id, held.uploadId)).status).toBe(401);
  expect(
    (
      await api(app, R.uploads, c.cookie, {
        method: "POST",
        body: { artifactId: first.id, path: "c.txt" },
      })
    ).status,
  ).toBe(404);
  expect(
    await env.DB.prepare("select consumed from uploads where id = ?")
      .bind(held.uploadId)
      .first("consumed"),
  ).toBe(0);
  const own = await upload(b.cookie, first.id);
  expect((await consume(b.cookie, first.id, own.uploadId)).status).toBe(201);
  expect(
    await env.DB.prepare("select consumed from uploads where id = ?")
      .bind(held.uploadId)
      .first("consumed"),
  ).toBe(0);
  expect((await consume(a.cookie, first.id, held.uploadId)).status).toBe(201);
});

it.each(["manual", "age"] as const)(
  "a restore racing the final %s-purge transaction cannot resurrect deleted assets",
  async (mode) => {
    const a = await owner();
    await activate();
    const { id } = await page(a.cookie);
    let signal!: () => void, release!: () => void;
    const reached = new Promise<void>((r) => {
      signal = r;
    });
    const resume = new Promise<void>((r) => {
      release = r;
    });
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (statements.length === 9) {
              signal();
              await resume;
            }
            return target.batch(statements);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    if (mode === "age")
      await env.DB.prepare("update artifacts set deleted_at=? where id=?")
        .bind(Date.now() - 31 * 86400000, id)
        .run();
    const purging =
      mode === "manual"
        ? purgeNow({ ...env, DB }, id)
        : runMaintenance({ ...env, DB }, "purge", { at: Date.now() });
    await Promise.race([
      reached,
      purging.then(() => {
        throw new Error("Purge missed final transaction gate");
      }),
    ]);
    try {
      const restore = await api(app, R.restoreDeleted(id), a.cookie, {
        method: "POST",
      });
      expect(restore.status, await restore.clone().text()).toBe(404);
      expect(
        await env.DB.prepare(
          "select purge_now from upload_purge_fences where artifact_id = ?",
        )
          .bind(id)
          .first("purge_now"),
      ).toBe(mode === "manual" ? 1 : 0);
    } finally {
      release();
    }
    const result = await purging;
    if (typeof result === "boolean") expect(result).toBe(true);
    else {
      expect(result.complete).toBe(true);
      expect(result.progress).toBe(1);
      expect(result.census.statements).toBeLessThanOrEqual(48);
      console.warn("PURGE_AGE_RESTORE_RACE", JSON.stringify(result));
    }
    expect(
      await env.DB.prepare("select id from artifacts where id = ?")
        .bind(id)
        .first(),
    ).toBeNull();
    expect(
      await env.DB.prepare(
        "select artifact_id from upload_purge_fences where artifact_id = ?",
      )
        .bind(id)
        .first(),
    ).toBeNull();
  },
);
