// #4263 Slice 2 behind `artifacts.react_runtime`: shell-less chunked MCP upload
// (append_upload_chunk) and the publish_artifact importKey. Flag off: the tool
// is not listed and calls, REST included, fail closed; importKey is refused
// (never silently dropped). Flag on: ordered, bounded chunks join into the
// upload, which publishes as { uploadId }; importKey makes a re-publish a new
// version of the same artifact.
import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  LIMITS,
  newId,
  type Page,
  R,
  type UploadChunkResult,
  type UploadCreated,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { purgeUploadChunks } from "../src/page-reads/index.js";
import { appendUploadChunk } from "../src/services/upload-chunks.js";
import { putUpload, sweepUploads } from "../src/services/uploads.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const E = (flags: string): Env =>
  ({
    ...(env as object),
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
  }) as unknown as Env;
const ON = E("artifacts.react_runtime=true");
const OFF = E("");

let alice: { cookie: string; userId: string };
let bob: { cookie: string; userId: string };

beforeAll(async () => {
  alice = await login(`rr-alice-${tag}@x.com`);
  bob = await login(`rr-bob-${tag}@x.com`);
});

const memberOf = async (who: { userId: string }) => {
  const m = await getUser(env as Env, who.userId);
  if (!m) throw new Error("no user");
  return m;
};
const b64 = (s: string) => btoa(s);
const create = async (
  who: { cookie: string },
  body: Record<string, unknown>,
  e: Env = ON,
) => {
  const r = await api(app, R.uploads, who.cookie, { method: "POST", body }, e);
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as UploadCreated;
};
const row = (id: string) =>
  env.DB.prepare(
    "select size, received_at, consumed, digest from uploads where id = ?",
  )
    .bind(id)
    .first<{
      size: number;
      received_at: number | null;
      consumed: number;
      digest: string | null;
    }>();
const chunkRows = async (id: string) =>
  (
    await env.DB.prepare(
      "select count(*) n from upload_chunks where upload_id = ?",
    )
      .bind(id)
      .first<{ n: number }>()
  )?.n;

describe("append_upload_chunk (service)", () => {
  it("flag off: refused with the disabled error and nothing is stored", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.bin" });
    await expect(
      appendUploadChunk(OFF, user, {
        uploadId: up.uploadId,
        index: 0,
        data: b64("hi"),
        encoding: "base64",
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      details: { reason: "feature_disabled" },
    });
    expect(await chunkRows(up.uploadId)).toBe(0);
  });

  it("flag on: ordered chunks join; publish takes { uploadId } above 128 KB", async () => {
    const user = await memberOf(alice);
    const html = `<!doctype html><body>${"abcdefghij".repeat(30_000)}</body>`;
    expect(html.length).toBeGreaterThan(LIMITS.inlineBytes);
    const up = await create(alice, { path: "index.html" });
    const size = LIMITS.uploadChunkBytes;
    const parts: string[] = [];
    for (let i = 0; i < html.length; i += size)
      parts.push(html.slice(i, i + size));
    let last: UploadChunkResult | undefined;
    for (const [i, p] of parts.entries()) {
      last = await appendUploadChunk(ON, user, {
        uploadId: up.uploadId,
        index: i,
        data: b64(p),
        encoding: "base64",
        final: i === parts.length - 1,
      });
      if (i < parts.length - 1) {
        expect(last).toMatchObject({ complete: false, nextIndex: i + 1 });
      }
    }
    expect(last).toMatchObject({ complete: true, receivedBytes: html.length });
    expect(await chunkRows(up.uploadId)).toBe(0);
    const stored = await row(up.uploadId);
    expect(stored?.size).toBe(html.length);
    expect(stored?.received_at).not.toBeNull();
    const r = await api(
      app,
      R.artifacts,
      alice.cookie,
      {
        method: "POST",
        body: {
          id: up.artifactId,
          title: "big",
          entry: "index.html",
          files: { "index.html": { uploadId: up.uploadId } },
        },
      },
      ON,
    );
    expect(r.status, await r.clone().text()).toBe(201);
    expect((await row(up.uploadId))?.consumed).toBe(1);
  });

  it("utf8 encoding sends text as is", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.md", size: 5 });
    const r = await appendUploadChunk(ON, user, {
      uploadId: up.uploadId,
      index: 0,
      data: "héllo".slice(0, 1) + "ell",
      encoding: "utf8",
      final: false,
    });
    expect(r.receivedBytes).toBe(4);
    const done = await appendUploadChunk(ON, user, {
      uploadId: up.uploadId,
      index: 1,
      data: "o",
      encoding: "utf8",
      final: true,
    });
    expect(done).toMatchObject({ complete: true, receivedBytes: 5 });
  });

  it("rejects a repeat, a gap, a bad chunk and an overrun, cleanly", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.bin", size: 6 });
    const send = (index: number, data: string, extra = {}) =>
      appendUploadChunk(ON, user, {
        uploadId: up.uploadId,
        index,
        data,
        encoding: "base64",
        ...extra,
      });
    await expect(send(1, b64("abc"))).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "chunk_order", nextIndex: 0 },
    });
    await send(0, b64("abc"));
    await expect(send(0, b64("abc"))).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "chunk_order", nextIndex: 1 },
    });
    await expect(send(2, b64("abc"))).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(send(1, "not base64!")).rejects.toMatchObject({
      code: "bad_request",
      details: { reason: "invalid_base64" },
    });
    await expect(send(1, "ab c")).rejects.toMatchObject({
      code: "bad_request",
    });
    // 3 + 4 bytes is over the declared 6.
    await expect(send(1, b64("defg"))).rejects.toMatchObject({
      code: "bad_request",
      details: { reason: "over_declared_size" },
    });
    expect(await chunkRows(up.uploadId)).toBe(1);
    // A short total on the last chunk: the join fails, the last chunk is dropped and can be resent.
    await expect(send(1, b64("de"), { final: true })).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(await chunkRows(up.uploadId)).toBe(1);
    expect(await send(1, b64("def"), { final: true })).toMatchObject({
      complete: true,
      receivedBytes: 6,
    });
    // Complete: no more chunks, and no signed PUT.
    await expect(send(2, b64("x"))).rejects.toMatchObject({ code: "conflict" });
  });

  it("rejects an oversized chunk (decoded) before storing it", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.bin" });
    await expect(
      appendUploadChunk(ON, user, {
        uploadId: up.uploadId,
        index: 0,
        data: b64("x".repeat(LIMITS.uploadChunkBytes + 1)),
        encoding: "base64",
      }),
    ).rejects.toMatchObject({
      code: "too_large",
      details: { reason: "chunk_too_large" },
    });
    expect(await chunkRows(up.uploadId)).toBe(0);
    await expect(
      appendUploadChunk(ON, user, {
        uploadId: up.uploadId,
        index: 0,
        data: "",
        encoding: "utf8",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("an unsized upload is capped at the file limit in total", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.bin" });
    // Park the running total just under the cap, then push over it.
    await env.DB.prepare(
      "insert into upload_chunks (upload_id, idx, r2_key, size, created_at) values (?, 0, 'x', ?, 1)",
    )
      .bind(up.uploadId, LIMITS.fileBytes - 2)
      .run();
    await expect(
      appendUploadChunk(ON, user, {
        uploadId: up.uploadId,
        index: 1,
        data: b64("abc"),
        encoding: "base64",
      }),
    ).rejects.toMatchObject({ code: "too_large" });
    expect(await chunkRows(up.uploadId)).toBe(1);
    await env.DB.prepare("delete from upload_chunks where upload_id = ?")
      .bind(up.uploadId)
      .run();
  });

  it("another member's upload, an unknown one and an expired one answer 404", async () => {
    const user = await memberOf(bob);
    const up = await create(alice, { path: "a.bin" });
    const args = { index: 0, data: b64("x"), encoding: "base64" as const };
    await expect(
      appendUploadChunk(ON, user, { uploadId: up.uploadId, ...args }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      appendUploadChunk(ON, user, { uploadId: newId(), ...args }),
    ).rejects.toMatchObject({ code: "not_found" });
    const mine = await memberOf(alice);
    await expect(
      appendUploadChunk(
        ON,
        mine,
        { uploadId: up.uploadId, ...args },
        undefined,
        Date.now() + (LIMITS.uploadUrlTtlSec + 1) * 1000,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("a signed PUT is refused once chunks exist", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.bin" });
    await appendUploadChunk(ON, user, {
      uploadId: up.uploadId,
      index: 0,
      data: b64("abc"),
      encoding: "base64",
    });
    const u = new URL(up.url);
    await expect(
      putUpload(
        ON,
        up.uploadId,
        u.searchParams.get("exp") ?? "",
        u.searchParams.get("sig") ?? "",
        new Request("http://x/", {
          method: "PUT",
          body: "abc",
          headers: { "content-length": "3" },
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("the sweep removes the chunk rows and part objects of an old upload", async () => {
    const user = await memberOf(alice);
    const up = await create(alice, { path: "a.bin" });
    await appendUploadChunk(ON, user, {
      uploadId: up.uploadId,
      index: 0,
      data: b64("abc"),
      encoding: "base64",
    });
    const part = await env.DB.prepare(
      "select r2_key from upload_chunks where upload_id = ?",
    )
      .bind(up.uploadId)
      .first<{ r2_key: string }>();
    expect(await env.FILES.head(part?.r2_key ?? "")).not.toBeNull();
    await sweepUploads(
      env as Env,
      Date.now() + (LIMITS.uploadTtlHours + 1) * 3600_000,
    );
    expect(await chunkRows(up.uploadId)).toBe(0);
    expect(await env.FILES.head(part?.r2_key ?? "")).toBeNull();
  });
});

describe("append_upload_chunk (MCP)", () => {
  it("flag off: a call is refused with the disabled error and stores nothing", async () => {
    const pat = (await createPat(env as never, alice.userId, "rr")).token;
    const on = await connect(pat, { env: ON });
    const off = await connect(pat, { env: OFF });
    try {
      const up = (await tool(on, "create_upload", { path: "a.bin" }))
        .structuredContent as UploadCreated;
      const listed = async (c: typeof on) =>
        (await c.listTools()).tools.map((t) => t.name);
      expect(await listed(on)).toContain("append_upload_chunk");
      // #5661: unlisted while off, and a call is still refused.
      expect(await listed(off)).not.toContain("append_upload_chunk");
      const r = await tool(off, "append_upload_chunk", {
        uploadId: up.uploadId,
        index: 0,
        data: "eA==",
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(
        "Feature artifacts.react_runtime is disabled on this instance.",
      );
      expect(await chunkRows(up.uploadId)).toBe(0);
    } finally {
      await close(on);
      await close(off);
    }
  });

  it("create_upload, chunks, publish_artifact by uploadId", async () => {
    const pat = (await createPat(env as never, alice.userId, "rr2")).token;
    const c = await connect(pat, { env: ON });
    try {
      const up = (await tool(c, "create_upload", { path: "doc.md" }))
        .structuredContent as UploadCreated;
      const a = await tool(c, "append_upload_chunk", {
        uploadId: up.uploadId,
        index: 0,
        data: b64("# Hello\n"),
      });
      expect(a.isError, textOf(a)).toBeFalsy();
      expect(a.structuredContent).toMatchObject({
        nextIndex: 1,
        complete: false,
      });
      const dup = await tool(c, "append_upload_chunk", {
        uploadId: up.uploadId,
        index: 0,
        data: b64("# Hello\n"),
      });
      expect(dup.isError).toBe(true);
      expect(textOf(dup)).toContain("Send chunk 1 next");
      const f = await tool(c, "append_upload_chunk", {
        uploadId: up.uploadId,
        index: 1,
        data: b64("world"),
        final: true,
      });
      expect(f.structuredContent).toMatchObject({
        complete: true,
        receivedBytes: 13,
      });
      const p = await tool(c, "publish_artifact", {
        id: up.artifactId,
        title: "chunked",
        format: "markdown",
        files: { "doc.md": { uploadId: up.uploadId } },
        entry: "doc.md",
      });
      expect(p.isError, textOf(p)).toBeFalsy();
    } finally {
      await close(c);
    }
  });
});

describe("importKey", () => {
  const publish = (
    who: { cookie: string },
    body: Record<string, unknown>,
    e: Env,
  ) =>
    api(
      app,
      R.artifacts,
      who.cookie,
      {
        method: "POST",
        body: { title: "k", format: "markdown", content: "v1", ...body },
      },
      e,
    );
  const keyOf = async (who: { cookie: string }, id: string, e: Env) =>
    (
      (await (
        await api(app, R.artifact(id), who.cookie, {}, e)
      ).json()) as ArtifactSummary
    ).importKey;

  it("flag off: refused with a clean error, nothing created", async () => {
    const key = `claude:${tag}:off`;
    const r = await publish(alice, { importKey: key }, OFF);
    expect(r.status).toBe(400);
    const e = await errOf(r);
    expect(e.details).toMatchObject({
      path: "importKey",
      reason: "feature_disabled",
    });
    expect(e.message).toContain("artifacts.react_runtime");
    const n = await env.DB.prepare(
      "select count(*) n from artifacts where import_key = ?",
    )
      .bind(key)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
    // Without the key, nothing changes and no importKey is reported.
    const ok = await publish(alice, {}, OFF);
    expect(ok.status).toBe(201);
    const id = ((await ok.json()) as { id: string }).id;
    expect(await keyOf(alice, id, OFF)).toBeUndefined();
  });

  it("flag on: a re-publish with the same key is a new version of the same artifact", async () => {
    const key = `claude:${tag}:c1:a1`;
    const first = await publish(alice, { importKey: key }, ON);
    expect(first.status, await first.clone().text()).toBe(201);
    const a = (await first.json()) as { id: string; version: number };
    const again = await publish(alice, { importKey: key, content: "v2" }, ON);
    expect(again.status, await again.clone().text()).toBe(201);
    const b = (await again.json()) as { id: string; version: number };
    expect(b.id).toBe(a.id);
    expect(b.version).toBe(a.version + 1);
    const n = await env.DB.prepare(
      "select count(*) n from artifacts where owner_id = ? and import_key = ?",
    )
      .bind(alice.userId, key)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
    // The owner sees the key, on get and in the list; another member does not.
    expect(await keyOf(alice, a.id, ON)).toBe(key);
    const list = (await (
      await api(app, R.artifacts, alice.cookie, {}, ON)
    ).json()) as Page<ArtifactSummary>;
    expect(list.items.find((i) => i.id === a.id)?.importKey).toBe(key);
    // The same id with the same key is the same version publish.
    const withId = await publish(
      alice,
      { id: a.id, importKey: key, content: "v3" },
      ON,
    );
    expect(withId.status, await withId.clone().text()).toBe(201);
  });

  it("is unique per owner: another owner's identical key makes their own artifact", async () => {
    const key = `claude:${tag}:shared`;
    const a = (await (await publish(alice, { importKey: key }, ON)).json()) as {
      id: string;
    };
    const b = (await (await publish(bob, { importKey: key }, ON)).json()) as {
      id: string;
    };
    expect(b.id).not.toBe(a.id);
    expect(await keyOf(bob, b.id, ON)).toBe(key);
  });

  it("a key held by another artifact, a trashed one, or an existing id is a clear 4xx", async () => {
    const key = `claude:${tag}:held`;
    const a = (await (await publish(alice, { importKey: key }, ON)).json()) as {
      id: string;
    };
    // An existing page that is not the key's artifact cannot take the key.
    const plain = (await (await publish(alice, {}, ON)).json()) as {
      id: string;
    };
    const clash = await publish(alice, { id: plain.id, importKey: key }, ON);
    expect(clash.status).toBe(409);
    expect((await errOf(clash)).details).toMatchObject({
      reason: "import_key_taken",
      id: a.id,
    });
    // An existing artifact with no key does not take one by publishing (MCP, which versions by id).
    const pat = (await createPat(env as never, alice.userId, "rr3")).token;
    const c = await connect(pat, { env: ON });
    try {
      const late = await tool(c, "publish_artifact", {
        id: plain.id,
        importKey: `${key}:2`,
        format: "markdown",
        content: "x",
      });
      expect(late.isError).toBe(true);
      expect(textOf(late)).toContain(
        "importKey binds when an artifact is created",
      );
    } finally {
      await close(c);
    }
    // A settings-only publish cannot carry it.
    const s = await api(
      app,
      R.artifacts,
      alice.cookie,
      { method: "POST", body: { id: a.id, title: "renamed", importKey: key } },
      ON,
    );
    expect(s.status).toBe(400);
    // Trashed: restore first.
    await env.DB.prepare("update artifacts set deleted_at = ? where id = ?")
      .bind(Date.now(), a.id)
      .run();
    const trashed = await publish(alice, { importKey: key }, ON);
    expect(trashed.status).toBe(409);
    expect((await errOf(trashed)).details).toMatchObject({
      reason: "import_key_trashed",
    });
  });

  it("a reserved id with a fresh key creates the artifact with the key (the upload flow)", async () => {
    const key = `claude:${tag}:upload`;
    const up = await create(alice, { path: "index.html" });
    const user = await memberOf(alice);
    await appendUploadChunk(ON, user, {
      uploadId: up.uploadId,
      index: 0,
      data: b64("<p>hi</p>"),
      encoding: "base64",
      final: true,
    });
    const r = await publish(
      alice,
      {
        id: up.artifactId,
        importKey: key,
        format: undefined,
        content: undefined,
        entry: "index.html",
        files: { "index.html": { uploadId: up.uploadId } },
      },
      ON,
    );
    expect(r.status, await r.clone().text()).toBe(201);
    expect(await keyOf(alice, up.artifactId, ON)).toBe(key);
  });

  it("the database refuses a second row with the same (owner, key)", async () => {
    const key = `claude:${tag}:db`;
    await publish(alice, { importKey: key }, ON);
    const dup = (await (await publish(alice, {}, ON)).json()) as { id: string };
    await expect(
      env.DB.prepare("update artifacts set import_key = ? where id = ?")
        .bind(key, dup.id)
        .run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("a fresh reservation with a held key lands as a new version of the key's artifact, with its uploads", async () => {
    const key = `claude:${tag}:reimport`;
    const first = (await (
      await publish(alice, { importKey: key }, ON)
    ).json()) as { id: string; version: number };
    const up = await create(alice, { path: "index.html" });
    const user = await memberOf(alice);
    await appendUploadChunk(ON, user, {
      uploadId: up.uploadId,
      index: 0,
      data: b64("<p>second</p>"),
      encoding: "base64",
      final: true,
    });
    const r = await publish(
      alice,
      {
        id: up.artifactId,
        importKey: key,
        format: undefined,
        content: undefined,
        entry: "index.html",
        files: { "index.html": { uploadId: up.uploadId } },
      },
      ON,
    );
    expect(r.status, await r.clone().text()).toBe(201);
    const out = (await r.json()) as { id: string; version: number };
    expect(out.id).toBe(first.id);
    expect(out.version).toBe(first.version + 1);
    expect((await row(up.uploadId))?.consumed).toBe(1);
    const reserved = await env.DB.prepare(
      "select count(*) n from artifacts where id = ?",
    )
      .bind(up.artifactId)
      .first<{ n: number }>();
    expect(reserved?.n).toBe(up.artifactId === first.id ? 1 : 0);
  });

  it("byte-identical content under a held key writes no new version", async () => {
    const key = `claude:${tag}:same`;
    const first = (await (
      await publish(alice, { importKey: key, content: "same bytes" }, ON)
    ).json()) as { id: string; version: number };
    const again = await publish(
      alice,
      { importKey: key, content: "same bytes" },
      ON,
    );
    expect(again.status, await again.clone().text()).toBe(201);
    expect(await again.json()).toMatchObject({
      id: first.id,
      version: first.version,
    });
    const count = async () =>
      (
        await env.DB.prepare(
          "select count(*) n from versions where artifact_id = ?",
        )
          .bind(first.id)
          .first<{ n: number }>()
      )?.n;
    expect(await count()).toBe(first.version);
    const changed = (await (
      await publish(alice, { importKey: key, content: "other bytes" }, ON)
    ).json()) as { version: number };
    expect(changed.version).toBe(first.version + 1);
    expect(await count()).toBe(first.version + 1);
  });
});

describe("chunk storage (#4263 review)", () => {
  it("purgeUploadChunks deletes part objects in batches of at most 1000 keys", async () => {
    const id = (await create(alice, { path: "p.bin" })).uploadId;
    const n = 2300;
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < n; i++)
      stmts.push(
        env.DB.prepare(
          "insert into upload_chunks (upload_id, idx, r2_key, size, created_at) values (?, ?, ?, 1, 0)",
        ).bind(id, i, `${id}.parts/${i}`),
      );
    for (let i = 0; i < stmts.length; i += 90)
      await env.DB.batch(stmts.slice(i, i + 90));
    const sizes: number[] = [];
    const spied = {
      ...(env as object),
      FILES: {
        delete: async (k: string | string[]) => {
          sizes.push(Array.isArray(k) ? k.length : 1);
        },
      },
    } as unknown as Env;
    await purgeUploadChunks(spied, [id]);
    expect(sizes).toEqual([1000, 1000, 300]);
    expect(await chunkRows(id)).toBe(0);
  });
});
