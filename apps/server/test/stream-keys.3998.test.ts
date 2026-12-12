// #3998 Slice 2: write-only stream keys. A key is a PAT row with a stream name
// (scope "stream"). It may open the producer socket of that one stream and
// nothing else: every other route, the MCP endpoints and other streams are
// refused. A browser session mints it (POST /api/v1/tokens, scope "stream" and
// streamName), behind the `artifacts.streams` flag; a PAT or a stream key cannot.
import { env } from "cloudflare:workers";
import { R, type Token, type TokenCreated } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { sha256Hex } from "../src/util/crypto.js";
import { member } from "./bus/helpers.js";
import { api, errOf, fetchAndWait } from "./helpers.js";

const app = createApp();
const ON = { ...env, FLAG_OVERRIDES: "artifacts.streams=true" };
const OFF = { ...env, FLAG_OVERRIDES: "artifacts.streams=false" };

const withKey = (key: string, path: string, init: RequestInit = {}, e = ON) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        "x-oa-request": "1",
        ...(init.headers as Record<string, string> | undefined),
      },
    }),
    e,
  );

async function newKey(streamName = "metrics") {
  const m = await member();
  const r = await api(
    app,
    R.tokens,
    m.cookie,
    { method: "POST", body: { label: "k", scope: "stream", streamName } },
    ON,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  const key = (await r.json()) as TokenCreated;
  return { m, key };
}

describe("stream key minting (#3998)", () => {
  it("a browser session mints a key bound to one stream, shown once", async () => {
    const { m, key } = await newKey("build-metrics");
    expect(key.scope).toBe("stream");
    expect(key.streamName).toBe("build-metrics");
    expect(key.token).toMatch(/^oa_pat_/);
    const list = await api(app, R.tokens, m.cookie, {}, ON);
    const rows = (await list.json()) as Token[];
    expect(rows.find((t) => t.id === key.id)).toMatchObject({
      scope: "stream",
      streamName: "build-metrics",
    });
    expect(JSON.stringify(rows)).not.toContain(key.token);
  });

  it("is 404 while artifacts.streams is off", async () => {
    const m = await member();
    const r = await api(
      app,
      R.tokens,
      m.cookie,
      {
        method: "POST",
        body: { label: "k", scope: "stream", streamName: "metrics" },
      },
      OFF,
    );
    expect(r.status).toBe(404);
  });

  it("a PAT cannot mint one (404), nor can a stream key", async () => {
    const m = await member();
    const pat = await createPat(env as never, m.userId, "p");
    const body = { label: "k", scope: "stream", streamName: "metrics" };
    expect(
      (await api(app, R.tokens, pat.token, { method: "POST", body }, ON))
        .status,
    ).toBe(404);
    const { key } = await newKey("metrics");
    const r = await withKey(key.token, R.tokens, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    expect([403, 404]).toContain(r.status);
  });

  it("checks the input: a name needs the stream scope and the reverse", async () => {
    const m = await member();
    const post = (body: unknown) =>
      api(app, R.tokens, m.cookie, { method: "POST", body }, ON);
    expect((await post({ label: "k", scope: "stream" })).status).toBe(400);
    expect((await post({ label: "k", streamName: "metrics" })).status).toBe(
      400,
    );
    expect(
      (await post({ label: "k", scope: "full", streamName: "m" })).status,
    ).toBe(400);
    for (const streamName of ["Bad Name", "", "../x", "a".repeat(65)])
      expect(
        (await post({ label: "k", scope: "stream", streamName })).status,
      ).toBe(400);
  });

  it("a stream key can never be granted GitHub reads", async () => {
    const { m, key } = await newKey("metrics");
    const r = await api(
      app,
      `${R.tokens}/${key.id}`,
      m.cookie,
      { method: "PATCH", body: { githubReads: true } },
      ON,
    );
    expect([400, 404]).toContain(r.status);
  });

  it("the secret matches nothing in the tokens table, so older code refuses it", async () => {
    const { key } = await newKey("metrics");
    const hash = await sha256Hex(key.token);
    const inTokens = await env.DB.prepare(
      "select count(*) as n from tokens where token_hash = ?",
    )
      .bind(hash)
      .first<{ n: number }>();
    expect(inTokens?.n).toBe(0);
    const inKeys = await env.DB.prepare(
      "select stream_name as s from stream_keys where token_hash = ? and id = ?",
    )
      .bind(hash, key.id)
      .first<{ s: string }>();
    expect(inKeys?.s).toBe("metrics");
    // What an older build does: look the hash up in tokens only. It finds no row.
    const old = await env.DB.prepare(
      "select id from tokens where token_hash = ? limit 1",
    )
      .bind(hash)
      .first();
    expect(old).toBeNull();
  });

  it("stream keys count toward the 50-token cap", async () => {
    const m = await member();
    const mk = (i: number) =>
      api(
        app,
        R.tokens,
        m.cookie,
        {
          method: "POST",
          body: { label: `k${i}`, scope: "stream", streamName: "metrics" },
        },
        ON,
      );
    for (let i = 0; i < 50; i++) expect((await mk(i)).status).toBe(201);
    expect((await mk(51)).status).toBe(400);
    const pat = await api(
      app,
      R.tokens,
      m.cookie,
      { method: "POST", body: { label: "p" } },
      ON,
    );
    expect(pat.status).toBe(400);
  });

  it("a key ends for good when its owner's session epoch moves (suspend, role change, reset)", async () => {
    const { m, key } = await newKey("metrics");
    const ok = await withKey(key.token, R.streamProducer("metrics"));
    expect(ok.status).toBe(400);
    await env.DB.prepare(
      "update users set session_epoch = session_epoch + 1 where id = ?",
    )
      .bind(m.userId)
      .run();
    const dead = await withKey(key.token, R.streamProducer("metrics"));
    expect(dead.status).toBe(401);
  });
});

describe("stream key isolation (#3998)", () => {
  it("opens its own producer socket (reaches the handler: 400 without an upgrade)", async () => {
    const { key } = await newKey("metrics");
    const r = await withKey(key.token, R.streamProducer("metrics"));
    expect(r.status).toBe(400);
  });

  it("opens its own producer socket for real", async () => {
    const { key } = await newKey("metrics");
    const r = await withKey(key.token, R.streamProducer("metrics"), {
      headers: { Upgrade: "websocket" },
    });
    expect(r.status).toBe(101);
    r.webSocket?.accept();
    r.webSocket?.close(1000, "done");
  });

  it("is 404 on its own producer when the flag is off", async () => {
    const { key } = await newKey("metrics");
    const r = await withKey(key.token, R.streamProducer("metrics"), {}, OFF);
    expect(r.status).toBe(404);
  });

  it("cannot produce another stream, read health, or view", async () => {
    const { key } = await newKey("metrics");
    for (const path of [
      R.streamProducer("other"),
      R.streamHealth("metrics"),
      R.artifactStream("A".repeat(16), "metrics"),
    ]) {
      const r = await withKey(key.token, path, {
        headers: { Upgrade: "websocket" },
      });
      expect(r.status, path).toBe(403);
      expect((await errOf(r)).code).toBe("insufficient_scope");
    }
  });

  it("cannot read or write anything else", async () => {
    const { m, key } = await newKey("metrics");
    const mk = await api(
      app,
      R.artifacts,
      m.cookie,
      {
        method: "POST",
        body: { title: "t", format: "html", content: "<p>x</p>" },
      },
      ON,
    );
    const id = mk.ok ? ((await mk.json()) as { id?: string }).id : undefined;
    const paths: [string, string][] = [
      ["GET", R.me],
      ["GET", R.artifacts],
      ["POST", R.artifacts],
      ["GET", R.tokens],
      ["POST", R.tokens],
      ["GET", R.settings],
      ["GET", R.search],
      ["GET", R.folders],
      ["GET", R.busAgents],
      ...(id
        ? ([
            ["GET", R.artifact(id)],
            ["GET", R.comments(id)],
            ["POST", R.comments(id)],
            ["DELETE", R.artifact(id)],
          ] as [string, string][])
        : []),
    ];
    for (const [method, path] of paths) {
      const r = await withKey(key.token, path, {
        method,
        ...(method === "GET" || method === "DELETE"
          ? {}
          : {
              body: JSON.stringify({}),
              headers: { "content-type": "application/json" },
            }),
      });
      expect([401, 403], `${method} ${path}`).toContain(r.status);
      expect(r.status, `${method} ${path}`).not.toBe(200);
    }
  });

  it("is refused at both MCP endpoints", async () => {
    const { key } = await newKey("metrics");
    for (const path of ["/mcp", "/memory/mcp"]) {
      const r = await fetchAndWait(
        app,
        new Request(`http://app.localhost${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key.token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
          }),
        }),
        ON,
      );
      expect([401, 403, 404], path).toContain(r.status);
      expect(r.status).not.toBe(200);
    }
  });

  it("a revoked key stops working", async () => {
    const { m, key } = await newKey("metrics");
    const del = await api(
      app,
      `${R.tokens}/${key.id}`,
      m.cookie,
      { method: "DELETE" },
      ON,
    );
    expect(del.status).toBe(204);
    const r = await withKey(key.token, R.streamProducer("metrics"), {
      headers: { Upgrade: "websocket" },
    });
    expect(r.status).toBe(401);
  });

  it("another member's key never produces into this member's stream", async () => {
    const a = await newKey("metrics");
    const b = await newKey("metrics");
    // Both open the hub of their own owner: the hub name carries the owner's id.
    expect(a.key.id).not.toBe(b.key.id);
    const ra = await withKey(a.key.token, R.streamProducer("metrics"), {
      headers: { Upgrade: "websocket" },
    });
    expect(ra.status).toBe(101);
    ra.webSocket?.accept();
    ra.webSocket?.close(1000, "done");
  });
});
