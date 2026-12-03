import { env } from "cloudflare:workers";
import { R, UploadCreatedSchema } from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sweepUploads } from "../src/services/uploads.js";
import { api, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const uuid = () => crypto.randomUUID();
const owner = () => login(`expiry-${uuid()}@x.com`);
const post = (cookie: string, path: string, body: unknown, e = env) =>
  api(app, path, cookie, { method: "POST", body }, e);
const sweep = (e = env) => sweepUploads(e, Date.now());

const row = (id: string) =>
  env.DB.prepare("select r2_key, consumed from uploads where id = ?")
    .bind(id)
    .first<{ r2_key: string; consumed: number }>();

async function slot(
  cookie: string,
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
  artifactId?: string,
) {
  const sha256 = Buffer.from(
    await crypto.subtle.digest("SHA-256", bytes),
  ).toString("hex");
  const created = await post(cookie, R.uploads, {
    artifactId,
    path,
    size: bytes.length,
    sha256,
  });
  expect(created.status).toBe(201);
  const up = UploadCreatedSchema.parse(await created.json());
  const put = () =>
    fetchAndWait(
      app,
      new Request(up.url, {
        method: "PUT",
        body: bytes,
        headers: { "content-length": String(bytes.length) },
      }),
    );
  expect((await put()).status).toBe(204);
  const stored = await row(up.uploadId);
  if (!stored) throw new Error("missing upload row");
  return { ...up, key: stored.r2_key, put };
}

const age = (id: string) =>
  env.DB.prepare("update uploads set created_at = 0 where id = ?")
    .bind(id)
    .run();

function override<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K],
): T {
  return new Proxy(target, {
    get(target, prop) {
      if (prop === key) return value;
      const original = Reflect.get(target, prop, target);
      return typeof original === "function" ? original.bind(target) : original;
    },
  });
}

function gate() {
  let signalReached!: () => void;
  let signalResume!: () => void;
  const reached = new Promise<void>((resolve) => {
    signalReached = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    signalResume = resolve;
  });
  return {
    pause: async () => {
      signalReached();
      await resume;
    },
    wait: (operation: Promise<unknown>) =>
      Promise.race([
        reached,
        operation.then(() => {
          throw new Error("operation completed before reaching gate");
        }),
      ]),
    release: () => signalResume(),
  };
}

function onClaim(before: () => Promise<void>, after?: () => void) {
  return {
    ...env,
    DB: override(env.DB, "prepare", (sql) => {
      const stmt = env.DB.prepare(sql);
      if (!sql.includes("returning id, r2_key")) return stmt;
      return override(stmt, "bind", (...args) => {
        const bound = stmt.bind(...args);
        return override(bound, "all", async <T>() => {
          await before();
          const result = await bound.all<T>();
          after?.();
          return result;
        });
      });
    }),
  };
}

function beforeCommit(pause: () => Promise<void>) {
  return {
    ...env,
    DB: override(env.DB, "batch", async <T>(stmts: D1PreparedStatement[]) => {
      await pause();
      return env.DB.batch<T>(stmts);
    }),
  };
}

it("atomically refuses a generic create that already materialized uploads before the expiry claim", async () => {
  const { cookie } = await owner();
  const bytes = new TextEncoder().encode("text");
  const expired = await slot(cookie, "a.txt", bytes);
  const fresh = await slot(cookie, "b.txt", bytes, expired.artifactId);
  await age(expired.uploadId);
  const commit = gate();
  const publish = post(
    cookie,
    R.artifacts,
    {
      id: expired.artifactId,
      title: "Generic expiry race",
      files: {
        "a.txt": { uploadId: expired.uploadId },
        "b.txt": { uploadId: fresh.uploadId },
      },
    },
    beforeCommit(commit.pause),
  );
  try {
    await commit.wait(publish);
    expect(await sweep()).toBe(1);
  } finally {
    commit.release();
    expect((await publish).status).toBe(409);
  }
  expect(await row(fresh.uploadId)).toMatchObject({ consumed: 0 });
  expect(await env.FILES.head(fresh.key)).not.toBeNull();
  expect(
    await env.DB.prepare("select 1 from artifacts where id = ?")
      .bind(expired.artifactId)
      .first(),
  ).toBeNull();
  expect(
    await env.DB.prepare("select 1 from reserved_artifacts where id = ?")
      .bind(expired.artifactId)
      .first(),
  ).not.toBeNull();
  const replacement = await slot(cookie, "a.txt", bytes, expired.artifactId);
  const retry = await post(cookie, R.artifacts, {
    id: expired.artifactId,
    title: "Generic expiry race",
    files: {
      "a.txt": { uploadId: replacement.uploadId },
      "b.txt": { uploadId: fresh.uploadId },
    },
  });
  expect(retry.status, await retry.clone().text()).toBe(201);
  expect(await row(fresh.uploadId)).toMatchObject({ consumed: 1 });
});

it("recovers a lost claim reply and failed R2 delete across concurrent sweeps", async () => {
  const { cookie } = await owner();
  const upload = await slot(cookie, "a.txt", new TextEncoder().encode("text"));
  await age(upload.uploadId);
  await env.DB.prepare(
    "update reserved_artifacts set created_at = 0 where id = ?",
  )
    .bind(upload.artifactId)
    .run();
  const uncertain = onClaim(
    async () => {},
    () => {
      throw new Error("lost D1 claim reply");
    },
  );
  await expect(sweep(uncertain)).rejects.toThrow("lost D1 claim reply");
  expect(await env.FILES.head(upload.key)).not.toBeNull();
  expect((await upload.put()).status).toBe(404);
  const unavailable = {
    ...env,
    FILES: override(env.FILES, "delete", async () => {
      throw new Error("R2 unavailable");
    }),
  };
  await expect(sweep(unavailable)).rejects.toThrow("R2 unavailable");
  expect(await row(upload.uploadId)).not.toBeNull();
  const reservation = () =>
    env.DB.prepare("select 1 from reserved_artifacts where id = ?")
      .bind(upload.artifactId)
      .first();
  expect(await reservation()).not.toBeNull();

  const deleting = gate();
  const cleanup = sweep({
    ...env,
    FILES: override(env.FILES, "delete", async (keys) => {
      await deleting.pause();
      await env.FILES.delete(keys);
    }),
  });
  try {
    await deleting.wait(cleanup);
    expect(await sweep()).toBe(1);
  } finally {
    deleting.release();
    expect(await cleanup).toBe(0);
  }
  expect(await row(upload.uploadId)).toBeNull();
  expect(await reservation()).toBeNull();
  expect(await env.FILES.head(upload.key)).toBeNull();
});

it("leaves an expired slot with a PUT in flight for the next sweep", async () => {
  const { cookie } = await owner();
  const up = UploadCreatedSchema.parse(
    await (await post(cookie, R.uploads, { path: "a.txt", size: 4 })).json(),
  );
  await age(up.uploadId);
  const writing = gate();
  const put = fetchAndWait(
    app,
    new Request(up.url, {
      method: "PUT",
      body: "text",
      headers: { "content-length": "4" },
    }),
    {
      ...env,
      FILES: override(
        env.FILES,
        "put",
        async (...args: Parameters<R2Bucket["put"]>) => {
          await writing.pause();
          return env.FILES.put(...args);
        },
      ),
    },
  );
  try {
    await writing.wait(put);
    expect(await sweep()).toBe(0);
  } finally {
    writing.release();
    expect((await put).status).toBe(204);
  }
  const stored = await row(up.uploadId);
  if (!stored) throw new Error("missing upload row");
  expect(await (await env.FILES.get(stored.r2_key))?.text()).toBe("text");
  expect(await sweep()).toBe(1);
  expect(await row(up.uploadId)).toBeNull();
  expect(await env.FILES.head(stored.r2_key)).toBeNull();
});
