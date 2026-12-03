import { env } from "cloudflare:workers";
import {
  DESIGN_CREATE_PATH,
  DesignCommitSchema,
  designPath,
  LIMITS,
  newId,
  R,
  UploadCreatedSchema,
} from "@oa/shared";
import { beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { purgeNow } from "../src/services/artifacts.js";
import { admitStage, sweepStaging } from "../src/services/upload-staging.js";
import { sweepUploads } from "../src/services/uploads.js";
import { api, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const owner = () => login(`stage-${crypto.randomUUID()}@example.com`);
const cryptoHash = async (body: string) =>
  Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
  ).toString("hex");

let legacy: {
  cookie: string;
  ready: ReturnType<typeof UploadCreatedSchema.parse>;
  pending: ReturnType<typeof UploadCreatedSchema.parse>;
  key: string;
};

beforeAll(async () => {
  const { cookie } = await owner();
  const ready = await create(cookie);
  expect((await put(ready.url, "legacy")).status).toBe(204);
  const pending = await create(cookie, {
    artifactId: ready.artifactId,
    path: "pending.txt",
  });
  const key = await env.DB.prepare("select r2_key from uploads where id = ?")
    .bind(pending.uploadId)
    .first<string>("r2_key");
  if (!key) throw new Error("missing legacy key");
  await env.DB.prepare(
    "update uploads set received_at = -1, created_at = 0 where id = ?",
  )
    .bind(pending.uploadId)
    .run();
  await env.FILES.put(key, "old bytes");
  legacy = { cookie, ready, pending, key };
  await env.DB.prepare(
    "insert into settings (key, value) values ('upload_protocol', '2')",
  ).run();
});

async function create(cookie: string, body: Record<string, unknown> = {}) {
  const response = await api(app, R.uploads, cookie, {
    method: "POST",
    body: { path: "a.txt", ...body },
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return UploadCreatedSchema.parse(await response.json());
}

const put = (url: string, body: string, e = env) =>
  fetchAndWait(
    app,
    new Request(url, {
      method: "PUT",
      body,
      headers: { "content-length": String(body.length) },
    }),
    e,
  );

const row = (id: string) =>
  env.DB.prepare("select * from uploads where id = ?").bind(id).first<{
    stage_cell: number | null;
    stage_charge: number;
    stage_phase: string;
    stage_attempt: string;
    durable_key: string;
    consumed: number;
  }>();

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

it("keeps a received legacy upload publishable and repeatedly reaps exact old pending keys", async () => {
  const { cookie, pending, ready, key } = legacy;
  const pub = await api(app, R.artifacts, cookie, {
    method: "POST",
    body: {
      id: ready.artifactId,
      title: "Legacy ready",
      files: { "a.txt": { uploadId: ready.uploadId } },
    },
  });
  expect(pub.status, await pub.clone().text()).toBe(201);
  await sweepUploads(env, Date.now());
  expect(await row(pending.uploadId)).toBeNull();
  expect(await env.FILES.head(key)).toBeNull();
  await env.FILES.put(key, "late old write");
  await sweepUploads(env, Date.now());
  expect(await env.FILES.head(key)).toBeNull();
  expect(
    await (
      await api(app, R.versionFile(ready.artifactId, 1, "a.txt"), cookie)
    ).text(),
  ).toBe("legacy");
});

it("resets a native checksum mismatch and publishes only the raw prepared bytes", async () => {
  const { cookie } = await owner();
  const up = await create(cookie, { sha256: await cryptoHash("abc") });
  expect(await row(up.uploadId)).toMatchObject({ stage_charge: 0 });
  const wrong = await put(up.url, "xyz");
  expect(wrong.status, await wrong.clone().text()).toBe(400);
  expect(await row(up.uploadId)).toMatchObject({
    stage_phase: "open",
    stage_charge: 0,
  });
  const sent = await put(up.url, "abc");
  expect(sent.status, await sent.clone().text()).toBe(204);
  const prepared = await row(up.uploadId);
  expect(prepared).toMatchObject({ stage_phase: "ready", stage_charge: 6 });
  expect(await (await env.FILES.get(prepared?.durable_key ?? ""))?.text()).toBe(
    "abc",
  );
  expect((await put(up.url, "abc")).status).toBe(409);
  await expect(
    env.DB.prepare("update uploads set consumed = 1 where id = ?")
      .bind(up.uploadId)
      .run(),
  ).rejects.toThrow("incompatible update");
  await expect(
    env.DB.prepare("delete from uploads where id = ?").bind(up.uploadId).run(),
  ).rejects.toThrow("incompatible delete");
  const published = await api(app, R.artifacts, cookie, {
    method: "POST",
    body: {
      id: up.artifactId,
      title: "Prepared",
      files: { "a.txt": { uploadId: up.uploadId } },
    },
  });
  expect(published.status, await published.clone().text()).toBe(201);
  expect(await row(up.uploadId)).toMatchObject({
    consumed: 1,
    stage_cell: null,
    stage_charge: 0,
  });
  await sweepUploads(env, Date.now() + 30 * 86_400_000);
  expect(
    await (
      await api(app, R.versionFile(up.artifactId, 1, "a.txt"), cookie)
    ).text(),
  ).toBe("abc");

  let destructive = 0;
  const floor = {
    ...env,
    UPLOAD_STAGE_COMPAT_ONLY: "1",
    FILES: override(env.FILES, "delete", async () => {
      destructive++;
    }),
  };
  await expect(sweepUploads(floor, Date.now())).rejects.toThrow(
    "staging-compatible",
  );
  await expect(purgeNow(floor, up.artifactId)).rejects.toThrow(
    "staging-compatible",
  );
  expect(destructive).toBe(0);
  expect(
    await (
      await api(
        app,
        R.versionFile(up.artifactId, 1, "a.txt"),
        cookie,
        {},
        floor,
      )
    ).text(),
  ).toBe("abc");
});

it("fences a delayed PUT, releases the charge and admits a fresh lease", async () => {
  const { cookie, userId } = await owner();
  const up = await create(cookie, { size: 3 });
  let release!: () => void;
  let reached!: () => void;
  const blocked = new Promise<void>((r) => {
    reached = r;
  });
  const resume = new Promise<void>((r) => {
    release = r;
  });
  const wrapped = {
    ...env,
    FILES: override(env.FILES, "put", (async (
      ...args: Parameters<R2Bucket["put"]>
    ) => {
      if (args[2]?.customMetadata?.kind === "envelope") {
        reached();
        await resume;
      }
      return env.FILES.put(...args);
    }) as R2Bucket["put"]),
  };
  const pending = put(up.url, "abc", wrapped);
  try {
    await Promise.race([
      blocked,
      pending.then(() => {
        throw new Error("missing gate");
      }),
    ]);
    const before = await row(up.uploadId);
    expect(before).toMatchObject({ stage_phase: "writing", stage_charge: 6 });
    expect(
      await sweepStaging(
        env,
        Date.now() + LIMITS.uploadUrlTtlSec * 1000 + 1,
        userId,
      ),
    ).toBe(1);
    expect(await row(up.uploadId)).toBeNull();
    const fresh = await create(cookie, { artifactId: up.artifactId, size: 3 });
    expect((await row(fresh.uploadId))?.stage_cell).toBe(before?.stage_cell);
    expect((await put(fresh.url, "xyz")).status).toBe(204);
  } finally {
    release();
  }
  expect((await pending).status).toBe(409);
});

function onUploadStatement(
  condition: (sql: string) => boolean,
  fault: (statement: D1PreparedStatement) => D1PreparedStatement,
) {
  return override(env.DB, "prepare", (sql) => {
    const statement = env.DB.prepare(sql);
    if (!condition(sql)) return statement;
    return override(statement, "bind", (...args) =>
      fault(statement.bind(...args)),
    );
  });
}

it("recovers an exact lost start reply and reclaims an uncommitted completion", async () => {
  const { cookie, userId } = await owner();
  const a = await create(cookie);
  let lost = false;
  const start = onUploadStatement(
    (sql) => sql.includes("update uploads as slot"),
    (stmt) =>
      override(stmt, "first", (async () => {
        const result = await stmt.first();
        if (!lost) {
          lost = true;
          throw new Error("lost start reply");
        }
        return result;
      }) as D1PreparedStatement["first"]),
  );
  expect((await put(a.url, "abc", { ...env, DB: start })).status).toBe(204);
  expect(lost).toBe(true);

  const b = await create(cookie, { artifactId: a.artifactId, path: "b.txt" });
  const finish = onUploadStatement(
    (sql) => sql.includes("set received_at = ?, stage_phase = 'ready'"),
    (stmt) =>
      override(stmt, "run", async () => {
        throw new Error("completion did not execute");
      }),
  );
  expect((await put(b.url, "xyz", { ...env, DB: finish })).status).toBe(500);
  const interrupted = await row(b.uploadId);
  expect(interrupted).toMatchObject({
    stage_phase: "preparing",
    stage_charge: 6,
  });
  expect(
    await (await env.FILES.get(interrupted?.durable_key ?? ""))?.text(),
  ).toBe("xyz");
  expect((await put(b.url, "xyz")).status).toBe(409);
  expect(await sweepStaging(env, Date.now() + 3_601_000, userId)).toBe(1);
  expect(await row(b.uploadId)).toBeNull();
  expect(await env.FILES.head(interrupted?.durable_key ?? "")).toBeNull();
  expect(await row(a.uploadId)).toMatchObject({ stage_phase: "ready" });
  const fresh = await create(cookie, {
    artifactId: a.artifactId,
    path: "b.txt",
  });
  expect((await put(fresh.url, "xyz")).status).toBe(204);
});

it("holds bytes while claimed and atomically refuses a second charge at the ceiling", async () => {
  const { cookie, userId } = await owner();
  const first = await create(cookie, { size: LIMITS.fileBytes });
  // Leave exactly one payload byte worth of quota. Both concurrent unsized
  // PUTs can read the same preflight state. Only one D1 claim can spend it.
  for (let i = 0; i < 6; i++)
    await create(cookie, {
      artifactId: first.artifactId,
      path: `cap-${i}.txt`,
      size: LIMITS.fileBytes,
    });
  await create(cookie, {
    artifactId: first.artifactId,
    path: "last.txt",
    size: LIMITS.fileBytes - 1,
  });
  const a = await create(cookie, {
    artifactId: first.artifactId,
    path: "a.txt",
  });
  const b = await create(cookie, {
    artifactId: first.artifactId,
    path: "b.txt",
  });
  const results = await Promise.all([put(a.url, "a"), put(b.url, "b")]);
  expect(results.map((result) => result.status).sort()).toEqual([204, 429]);
  expect(
    await env.DB.prepare(
      "select sum(stage_charge) as total from uploads where user_id = ?",
    )
      .bind(userId)
      .first("total"),
  ).toBe(4 * LIMITS.publishBytes);
});

it("prepares a maximum-count manifest without per-file publication R2 calls", {
  timeout: 120_000,
}, async () => {
  const { cookie, userId } = await owner();
  const first = await create(cookie);
  const files: Record<string, { uploadId: string }> = {};
  const now = Date.now();
  for (let offset = 0; offset < LIMITS.filesPerVersion; offset += 20) {
    const indices = Array.from({ length: 20 }, (_, j) => offset + j);
    await Promise.all(
      indices.map(async (i) => {
        const path = i === 0 ? "a.txt" : `prepared-${i}.txt`;
        const id = i === 0 ? first.uploadId : newId();
        if (i !== 0)
          expect(
            await admitStage(env, {
              id,
              artifactId: first.artifactId,
              userId,
              size: 0,
              type: "text/plain",
              path,
              digest: null,
              now,
              reserve: false,
            }),
          ).toBe(true);
        files[path] = { uploadId: id };
        // Seed the already-prepared state so the test isolates the final
        // publish budget. Other tests exercise the real prep pipeline.
        const stored = await row(id);
        if (!stored) throw new Error("missing staged row");
        await env.FILES.put(stored.durable_key, "x", {
          httpMetadata: { contentType: "text/plain" },
        });
        await env.DB.prepare(`update uploads set size = 1, stage_charge = 2, stage_phase = 'ready',
         received_at = ?, stage_revision = stage_revision + 1 where id = ?`)
          .bind(now, id)
          .run();
      }),
    );
  }
  const rejected = await api(app, R.uploads, cookie, {
    method: "POST",
    body: { artifactId: first.artifactId, path: "over.txt" },
  });
  expect(rejected.status, await rejected.clone().text()).toBe(429);
  const operations = {
    get: 0,
    head: 0,
    put: 0,
    delete: 0,
    list: 0,
    prepare: 0,
    batch: 0,
  };
  const counted = {
    ...env,
    FILES: new Proxy(env.FILES, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (
            prop === "get" ||
            prop === "head" ||
            prop === "put" ||
            prop === "delete" ||
            prop === "list"
          )
            operations[prop]++;
          return value.apply(target, args);
        };
      },
    }),
    DB: new Proxy(env.DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (prop === "prepare" || prop === "batch") operations[prop]++;
          return value.apply(target, args);
        };
      },
    }),
  };
  const published = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        id: first.artifactId,
        title: "Maximum files",
        entry: "a.txt",
        files,
      },
    },
    counted,
  );
  expect(published.status, await published.clone().text()).toBe(201);
  expect(
    await env.DB.prepare(
      "select count(*) n from uploads where user_id = ? and stage_cell is not null",
    )
      .bind(userId)
      .first("n"),
  ).toBe(0);
  expect(
    await env.DB.prepare(
      "select sum(stage_charge) n from uploads where user_id = ?",
    )
      .bind(userId)
      .first("n"),
  ).toBe(0);
  // A full manifest frees every cell in its commit, before nightly cleanup.
  await create(cookie, { artifactId: first.artifactId, path: "next.txt" });
  expect(operations.get).toBeLessThanOrEqual(3);
  expect(
    operations.put + operations.head + operations.delete + operations.list,
  ).toBeLessThanOrEqual(12);
  expect(operations.prepare + operations.batch).toBeLessThan(100);
  console.info("1000-file prepared publication binding calls", operations);
  const manifest = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = 1",
  )
    .bind(first.artifactId)
    .first<string>("manifest");
  expect(JSON.parse(manifest ?? "[]")).toHaveLength(LIMITS.filesPerVersion);
});

it("blocks undelete after the immediate purge fence and resumes a lost purge reply", async () => {
  const { cookie } = await owner();
  const up = await create(cookie);
  expect((await put(up.url, "old")).status).toBe(204);
  const key = (await row(up.uploadId))?.durable_key ?? "";
  expect(
    (
      await api(app, R.artifacts, cookie, {
        method: "POST",
        body: {
          id: up.artifactId,
          title: "Purge",
          files: { "a.txt": { uploadId: up.uploadId } },
        },
      })
    ).status,
  ).toBe(201);
  let deleted = false;
  const failing = {
    ...env,
    FILES: override(env.FILES, "delete", async (keys) => {
      await env.FILES.delete(keys);
      if ([keys].flat().includes(key)) {
        deleted = true;
        throw new Error("lost purge R2 reply");
      }
    }),
  };
  await expect(purgeNow(failing, up.artifactId)).rejects.toThrow(
    "lost purge R2 reply",
  );
  expect(deleted).toBe(true);
  expect(
    await env.DB.prepare(
      "select 1 from upload_purge_fences where artifact_id = ?",
    )
      .bind(up.artifactId)
      .first(),
  ).not.toBeNull();
  expect(
    (
      await api(app, R.restoreDeleted(up.artifactId), cookie, {
        method: "POST",
      })
    ).status,
  ).toBe(404);
  expect(await purgeNow(env, up.artifactId)).toBe(true);
  expect(await purgeNow(env, up.artifactId)).toBe(true);
  expect(await row(up.uploadId)).toBeNull();
});

async function stageDesignImage() {
  const { cookie, userId } = await owner();
  const element = crypto.randomUUID();
  const post = (path: string, body: unknown) =>
    api(app, path, cookie, { method: "POST", body });
  const created = await post(DESIGN_CREATE_PATH, {
    requestId: crypto.randomUUID(),
    title: "Staged native image",
    pages: [
      {
        id: crypto.randomUUID(),
        name: "Page",
        boards: [
          {
            id: crypto.randomUUID(),
            name: "Board",
            device: "desktop",
            elements: [{ id: element, kind: "image" }],
          },
        ],
      },
    ],
  });
  const { id } = DesignCommitSchema.parse(await created.json());
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
    ),
    (ch) => ch.charCodeAt(0),
  );
  const sha256 = Buffer.from(
    await crypto.subtle.digest("SHA-256", bytes),
  ).toString("hex");
  const path = `design/assets/${sha256}.png`;
  const up = await create(cookie, {
    artifactId: id,
    path,
    size: bytes.length,
    sha256,
  });
  const uploaded = await fetchAndWait(
    app,
    new Request(up.url, {
      method: "PUT",
      body: bytes,
      headers: { "content-length": String(bytes.length) },
    }),
  );
  expect(uploaded.status, await uploaded.clone().text()).toBe(204);
  const input = {
    requestId: crypto.randomUUID(),
    baseVersion: 1,
    changes: [
      {
        field: `appearance.${element}`,
        revision: null,
        value: { image: path },
      },
    ],
    uploads: { [path]: up.uploadId },
  };
  return { id, cookie, userId, bytes, path, up, input, post };
}

it("atomically refuses a staged Design commit if expiry wins after materialization", async () => {
  const { id, cookie, userId, path, up, input } = await stageDesignImage();
  let signal!: () => void;
  let release!: () => void;
  const atBatch = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wrapped = {
    ...env,
    DB: override(env.DB, "batch", async <T>(stmts: D1PreparedStatement[]) => {
      signal();
      await resume;
      return env.DB.batch<T>(stmts);
    }),
  };
  const commit = api(
    app,
    designPath(id),
    cookie,
    { method: "POST", body: input },
    wrapped,
  );
  try {
    await Promise.race([
      atBatch,
      commit.then(() => {
        throw new Error("missing commit gate");
      }),
    ]);
    expect(await sweepStaging(env, Date.now() + 25 * 3_600_000, userId)).toBe(
      1,
    );
  } finally {
    release();
  }
  expect((await commit).status).toBe(409);
  expect(await row(up.uploadId)).toBeNull();
  expect((await api(app, R.versionFile(id, 2, path), cookie)).status).toBe(404);
  expect(
    await env.DB.prepare(
      "select 1 from design_requests where artifact_id = ? and request_id = ?",
    )
      .bind(id, input.requestId)
      .first(),
  ).toBeNull();
});

it("keeps a staged Design image pinned through exact receipt replay, Undo and Restore", async () => {
  const { id, cookie, bytes, path, input, post } = await stageDesignImage();
  const saved = await post(designPath(id), input);
  expect(saved.status, await saved.clone().text()).toBe(200);
  const receipt = await saved.json();
  await sweepUploads(env, Date.now() + 25 * 3_600_000);
  const verify = async (v: number) => {
    const r = await api(app, R.versionFile(id, v, path), cookie);
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes);
  };
  await verify(2);
  const undone = await post(`${designPath(id)}/undo`, {
    requestId: crypto.randomUUID(),
    version: 2,
  });
  expect(undone.status).toBe(200);
  expect((await api(app, R.versionFile(id, 3, path), cookie)).status).toBe(404);
  const restored = await post(R.restoreVersion(id, 2), {});
  expect(restored.status, await restored.clone().text()).toBe(201);
  await verify(DesignCommitSchema.parse(await restored.json()).version);
  expect(await (await post(designPath(id), input)).json()).toEqual(receipt);
});

it("prepares the full per-file limit over native R2 streams with a supplied checksum", async () => {
  const { cookie } = await owner();
  const bytes = new Uint8Array(LIMITS.fileBytes).fill(0x61);
  const sha256 = Buffer.from(
    await crypto.subtle.digest("SHA-256", bytes),
  ).toString("hex");
  const up = await create(cookie, { size: bytes.length, sha256 });
  const response = await fetchAndWait(
    app,
    new Request(up.url, {
      method: "PUT",
      body: bytes,
      headers: { "content-length": String(bytes.length) },
    }),
  );
  expect(response.status, await response.clone().text()).toBe(204);
  const prepared = await row(up.uploadId);
  expect(prepared).toMatchObject({
    stage_phase: "ready",
    stage_charge: 2 * LIMITS.fileBytes,
  });
  expect(await env.FILES.head(prepared?.durable_key ?? "")).toMatchObject({
    size: LIMITS.fileBytes,
  });
});

it("distinguishes lost verifier acknowledgement from a recoverable durable copy reply", async () => {
  const { cookie, userId } = await owner();
  const fresh = async () => create(cookie, { sha256: await cryptoHash("abc") });
  const first = await fresh();
  const fault = (kind: string) => ({
    ...env,
    FILES: override(env.FILES, "put", (async (
      ...args: Parameters<R2Bucket["put"]>
    ) => {
      const object = await env.FILES.put(...args);
      if (args[2]?.customMetadata?.kind === kind)
        throw new Error(`lost ${kind} reply`);
      return object;
    }) as R2Bucket["put"]),
  });
  expect((await put(first.url, "abc", fault("verified"))).status).toBe(500);
  expect(await row(first.uploadId)).toMatchObject({
    stage_phase: "open",
    stage_charge: 0,
  });
  expect((await put(first.url, "abc")).status).toBe(204);

  const second = await fresh();
  expect((await put(second.url, "abc", fault("payload"))).status).toBe(204);
  const prepared = await row(second.uploadId);
  expect(prepared).toMatchObject({ stage_phase: "ready", stage_charge: 6 });
  const failedDelete = {
    ...env,
    FILES: override(env.FILES, "delete", async (keys) => {
      await env.FILES.delete(keys);
      if ([keys].flat().includes(prepared?.durable_key ?? ""))
        throw new Error("lost cleanup reply");
    }),
  };
  await sweepStaging(failedDelete, Date.now() + 25 * 3_600_000, userId);
  expect(await row(second.uploadId)).toMatchObject({
    consumed: 2,
    stage_charge: 6,
  });
  await sweepStaging(env, Date.now() + 25 * 3_600_000, userId);
  expect(await row(second.uploadId)).toBeNull();
});

it("keeps each failed terminal DELETE charged until the atomic retry can reclaim its cell", async () => {
  const { cookie, userId } = await owner();
  const cutoff = Date.now() + 25 * 3_600_000;
  const held: { id: string; cell: number | null }[] = [];
  // An actual SQLite error after the release UPDATE exercises transaction
  // rollback, rather than a proxy that prevents the whole batch starting.
  await env.DB.prepare(
    `create trigger test_fail_terminal_upload_delete before delete on uploads
       when old.user_id = '${userId}' and old.consumed = 2
       begin select raise(abort, 'terminal DELETE unavailable'); end`,
  ).run();
  try {
    for (let i = 0; i < 4; i++) {
      const up = await create(cookie, { size: 3 });
      const current = await row(up.uploadId);
      if (!current) throw new Error("Missing admitted row");
      expect(held.every(({ cell }) => cell !== current.stage_cell)).toBe(true);
      held.push({ id: up.uploadId, cell: current.stage_cell });
      expect(await sweepStaging(env, cutoff, userId)).toBe(0);
      expect(await row(up.uploadId)).toMatchObject({
        // The sweep intentionally examines at most three cells per pass.
        consumed: i < 3 ? 2 : 0,
        stage_cell: current.stage_cell,
        stage_charge: 6,
      });
    }
    expect(
      await env.DB.prepare(`select count(*) as n from uploads where user_id = ?
      and consumed = 2 and stage_cell is null`)
        .bind(userId)
        .first("n"),
    ).toBe(0);
  } finally {
    await env.DB.prepare("drop trigger test_fail_terminal_upload_delete").run();
  }
  let lost = false;
  const uncertain = {
    ...env,
    DB: override(
      env.DB,
      "batch",
      async <T>(statements: D1PreparedStatement[]) => {
        const result = await env.DB.batch<T>(statements);
        if (!lost) {
          lost = true;
          throw new Error("terminal transaction reply lost");
        }
        return result;
      },
    ),
  };
  expect(await sweepStaging(uncertain, cutoff, userId)).toBe(2);
  // All three transactions committed, including the one whose response
  // was lost. Only the fourth, unvisited lease remains.
  for (const { id } of held.slice(0, 3)) expect(await row(id)).toBeNull();
  expect(await sweepStaging(env, cutoff, userId)).toBe(1);
  for (const { id } of held) expect(await row(id)).toBeNull();
  const reused = await create(cookie, { size: 3 });
  expect(await row(reused.uploadId)).toMatchObject({
    stage_cell: held[0]?.cell,
  });
});

it("compat floor allows inline publication but refuses upload-backed publication", async () => {
  const { cookie } = await owner();
  const up = await create(cookie, { size: 3 });
  expect((await put(up.url, "abc")).status).toBe(204);
  const floor = { ...env, UPLOAD_STAGE_COMPAT_ONLY: "1" };
  const ordinary = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        title: "Inline compatibility",
        format: "markdown",
        content: "safe",
      },
    },
    floor,
  );
  expect(ordinary.status, await ordinary.clone().text()).toBe(201);
  const backed = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        id: up.artifactId,
        title: "Blocked",
        files: { "a.txt": { uploadId: up.uploadId } },
      },
    },
    floor,
  );
  expect(backed.status).toBe(409);
  expect(await row(up.uploadId)).toMatchObject({ consumed: 0 });
});

it("two members exhausting their cells and rates cannot starve a third member", {
  timeout: 120_000,
}, async () => {
  const saturated = await Promise.all([owner(), owner()]);
  const now = Date.now();
  for (const member of saturated) {
    const first = await create(member.cookie);
    for (let offset = 1; offset < LIMITS.filesPerVersion; offset += 20) {
      await Promise.all(
        Array.from(
          { length: Math.min(20, LIMITS.filesPerVersion - offset) },
          async (_, j) => {
            expect(
              await admitStage(env, {
                id: newId(),
                artifactId: first.artifactId,
                userId: member.userId,
                size: 0,
                type: "text/plain",
                path: `held-${offset + j}.txt`,
                digest: null,
                now,
                reserve: false,
              }),
            ).toBe(true);
          },
        ),
      );
    }
    // Refused attempts reach the same real admission path and saturate only
    // this member. They must never debit a shared or another member bucket.
    for (let offset = 0; offset < 6; offset++)
      await Promise.all(
        Array.from({ length: 20 }, async () => {
          expect(
            await admitStage(env, {
              id: newId(),
              artifactId: first.artifactId,
              userId: member.userId,
              size: 0,
              type: "text/plain",
              path: "over.txt",
              digest: null,
              now,
              reserve: false,
            }),
          ).toBe(false);
        }),
      );
    const rejected = await api(app, R.uploads, member.cookie, {
      method: "POST",
      body: { path: "over.txt" },
    });
    expect(rejected.status).toBe(429);
  }
  const fresh = await owner();
  const accepted = await create(fresh.cookie);
  expect(await row(accepted.uploadId)).toMatchObject({ stage_cell: 0 });
  expect(
    await env.DB.prepare(
      "select count(*) n from uploads where user_id in (?, ?) and stage_cell is not null",
    )
      .bind(saturated[0].userId, saturated[1].userId)
      .first("n"),
  ).toBe(2000);
  expect(
    await env.DB.prepare(
      "select starts from upload_admission_rate where member_id = ?",
    )
      .bind(fresh.userId)
      .first("starts"),
  ).toBe(1);
});
