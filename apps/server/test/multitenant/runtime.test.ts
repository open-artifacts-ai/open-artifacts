import {
  applyD1Migrations,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { R } from "@oa/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { providerKeys } from "../../src/auth/jwks.js";
import { createPat, verifyPat } from "../../src/auth/pat.js";
import { retryRead, setRetryDeps, withRetries } from "../../src/db/retry.js";
import { stmt } from "../../src/db/stmt.js";
import { type Env, objectName } from "../../src/env.js";
import { runtimeFlags } from "../../src/flags/index.js";
import { oauthEnv } from "../../src/mcp/oauth-store.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import shared, {
  DirectorySync,
  type DoSnapshotPayload,
  handleDoMigration,
  StreamHub,
  UserPresence,
} from "../../src/multitenant/index.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import {
  CLOSE_FANOUT,
  INSTALL_INDEX,
  LATER_PASSES_MS,
} from "../../src/runtime/presence.js";
import { REVOKE_DRAINER } from "../../src/runtime/revoke-outbox.js";
import {
  getCachedAskSlots,
  setCachedAskSlots,
} from "../../src/services/ask-slots-cache.js";
import { allClashes } from "../../src/services/comments.js";
import {
  getPrivateReadMemory,
  setPrivateReadMemory,
} from "../../src/services/github-app.js";
import { writeInboxItems } from "../../src/services/inbox-items.js";
import {
  addSubscription,
  BUNDLE_MS,
  sendTestPush,
} from "../../src/services/push.js";
import {
  meaningIds,
  recallAccess,
  withQueryVector,
} from "../../src/services/user-word-recall.js";
import { b64u } from "../../src/services/web-push.js";
import { versionFiles } from "../../src/site/hub-data.js";
import { createTrackedExecutionContext } from "../helpers.js";
import { fakeAi } from "../recall-fakes.js";
import { tenant } from "./fixture.js";

const base = env as unknown as SharedEnv;
let A: ReturnType<typeof tenant>, B: typeof A;
let next = 0;
beforeEach(() => {
  const suffix = String(++next).padStart(10, "x");
  A = tenant(`ia${suffix}`);
  B = tenant(`ib${suffix}`);
});
const make = (config: typeof A) => withRetries(withTenantEnv(base, config));

async function populate(config: typeof A) {
  const e = make(config);
  const { DB } = e;
  const id = config.installId;
  await DB.batch([
    DB.prepare(
      "insert into users(id,email,name,role,created_at) values('u',?,?,'owner',1)",
    ).bind(config.vars.OWNER_EMAIL, id),
    DB.prepare(
      "insert into folders(id,space_id,name,depth,created_by,created_at,updated_at) values('folder','u',?,1,'u',1,1)",
    ).bind(id),
    DB.prepare(
      "insert into artifacts(id,owner_id,folder_id,title,format,created_at,updated_at) values('page','u','folder',?,'markdown',1,1)",
    ).bind(id),
    DB.prepare(
      "insert into artifact_search(rowid,artifact_id,title) select rowid,id,title from artifacts",
    ),
  ]);
  await oauthEnv(e).OAUTH_KV.put("client:shared", id);
  return createPat(e, "u", id);
}

it("isolates concurrent tenants with identical row, member, artifact, folder and OAuth keys", async () => {
  const [patA, patB] = await Promise.all([populate(A), populate(B)]);
  const a = make(A),
    b = make(B);
  expect(make(tenant(A.installId))).toBe(a);
  expect(
    make({ ...A, vars: { ...A.vars, OWNER_EMAIL: "changed@example.org" } }),
  ).not.toBe(a);
  const query =
    "select title,name from artifacts a join folders f on a.folder_id=f.id where a.id=?";
  expect(stmt(a.DB, query)).not.toBe(stmt(b.DB, query));
  for (const [e, own, other] of [
    [a, patA, patB],
    [b, patB, patA],
  ] as const) {
    expect(await stmt(e.DB, query).bind("page").first()).toEqual({
      title: e.INSTALL_ID,
      name: e.INSTALL_ID,
    });
    expect(await verifyPat(e, other.token)).toBeNull();
    expect(await verifyPat(e, own.token)).toMatchObject({
      label: e.INSTALL_ID,
    });
    expect(await oauthEnv(e).OAUTH_KV.get("client:shared")).toBe(e.INSTALL_ID);
  }
  await expect(
    b.DB.batch([a.DB.prepare("select * from users")]),
  ).rejects.toThrow("Foreign statement");
  const url = "https://issuer.example/jwks";
  expect(providerKeys(a, url)).not.toBe(providerKeys(b, url));
});

it("applies the canonical migrations once and restores data, FTS, triggers and rowids atomically", async () => {
  await populate(A);
  const src = base.WORKSPACE_DB.getByName(A.installId);
  const dst = base.WORKSPACE_DB.getByName(B.installId);
  await make(A)
    .DB.prepare(
      "insert into settings(rowid,key,value) values(9007199254740993,'wide',?)",
    )
    .bind(new Uint8Array([0, 1, 2]))
    .run();
  const data = await src.exportSnapshot();
  await runInDurableObject(src, (_obj, ctx) => migrate(ctx.storage));
  expect(await src.exportSnapshot()).toEqual(data);
  expect(data.find((t) => t.name === "d1_migrations")?.rows).toHaveLength(
    migrations.length,
  );
  await expect(
    Promise.resolve(dst.importSnapshot(data.slice(1))),
  ).rejects.toThrow("schema mismatch");
  await dst.importSnapshot(data);
  expect(await dst.exportSnapshot()).toEqual(data);
  await expect(Promise.resolve(src.importSnapshot(data))).rejects.toThrow(
    "fresh workspace",
  );
  const db = make(B).DB;
  expect(
    await db
      .prepare(
        "select cast(rowid as text) as id,value from settings where key='wide'",
      )
      .first(),
  ).toEqual({ id: "9007199254740993", value: [0, 1, 2] });
  expect(
    await db
      .prepare(
        "select artifact_id from artifact_search where artifact_search match ?",
      )
      .bind(A.installId)
      .first("artifact_id"),
  ).toBe("page");
  await db
    .prepare(
      "insert into users(id,email,name,role,created_at) values('v','v@example.com','V','member',2)",
    )
    .run();
  expect(
    await db.prepare("select id from spaces where id='v'").first("id"),
  ).toBe("v");
});

it("implements D1 bindings, results, errors and transactional rollback", async () => {
  const db = make(A).DB;
  const write = db
    .prepare("insert into settings(key,value) values(?,?)")
    .bind("same", "one");
  await expect(db.batch([write, write])).rejects.toThrow(/D1_ERROR.*UNIQUE/i);
  expect(
    await db.prepare("select value from settings where key='same'").first(),
  ).toBeNull();
  const r = await write.run();
  expect(r).toMatchObject({ success: true, results: [], meta: { changes: 1 } });
  expect(r.meta.last_row_id).toBeGreaterThan(0);
  const q = db
    .prepare("select ? as a,? as b,? as c,? as d")
    .bind(
      null,
      3,
      new Uint8Array([0, 5, 7]).subarray(1),
      new Uint8Array([1]).buffer,
    );
  expect(await q.raw({ columnNames: true })).toEqual([
    ["a", "b", "c", "d"],
    [null, 3, [5, 7], [1]],
  ]);
  expect((await q.all()).meta.changes).toBe(0);
  await expect(q.first("missing")).rejects.toThrow("D1_COLUMN_NOTFOUND");
  expect(() => q.bind({})).toThrow("D1_TYPE_ERROR");
  expect(await db.exec("SELECT 1;\nSELECT 2;")).toMatchObject({ count: 2 });
});

it("scopes nested DO bindings, live data, comments and bus state", async () => {
  const a = make(A),
    b = make(B);
  const hub = (e: typeof a) => {
    if (!e.BUS_HUB) throw new Error("missing bus");
    return e.BUS_HUB.getByName("bus:u");
  };
  const room = (e: typeof a) => e.ARTIFACT_RUNTIME.getByName("page");
  await Promise.all(
    [a, b].map(async (e) => {
      await room(e).set("items", "same", { value: e.INSTALL_ID }, "u:u");
      await room(e).commentsAdd({
        threadId: "shared",
        actor: { kind: "user", ref: "u" },
        rate: "u:u",
        anchor: { kind: "note" },
        version: 1,
        body: e.INSTALL_ID ?? "",
      });
    }),
  );
  await hub(a).setClearedRolesAcknowledged(true);
  expect(await hub(a).clearedRolesAcknowledged()).toBe(true);
  expect(await hub(b).clearedRolesAcknowledged()).toBe(false);
  for (const e of [a, b]) {
    expect(await room(e).get("items", "same")).toMatchObject({
      data: { value: e.INSTALL_ID },
    });
    expect((await room(e).commentsGet("shared")).comments[0].body).toBe(
      e.INSTALL_ID,
    );
  }
  const id = a.ARTIFACT_RUNTIME.idFromName("page");
  expect(id.name).toBe(`${A.installId}:page`);
  expect(() => b.ARTIFACT_RUNTIME.get(id)).toThrow();
  expect(() => b.ARTIFACT_RUNTIME.idFromString(id.toString())).toThrow();
  await runInDurableObject(room(a), async (obj, state) => {
    const scoped = obj as unknown as { env: typeof a; ctx: DurableObjectState };
    expect(objectName(scoped.ctx, scoped.env)).toBe("page");
    expect(state.storage.kv.get("workspace:name")).toBe(`${A.installId}:page`);
    expect(scoped.env.BUS_HUB?.idFromName("bus:u").name).toBe(
      `${A.installId}:bus:u`,
    );
    await scoped.env.DB.prepare(
      "insert into settings(key,value) values('nested','a')",
    ).run();
  });
  expect(
    await b.DB.prepare("select value from settings where key='nested'").first(),
  ).toBeNull();
});

it("registers an iPhone only with the hosted flag and all four shared APNs bindings (#5017)", async () => {
  const { token } = await populate(A);
  const apns = {
    APNS_KEY_P8: "test-only",
    APNS_KEY_ID: "ABC123DEFG",
    APNS_TEAM_ID: "TEAM123456",
    APNS_BUNDLE_ID: "ai.openartifacts.app",
  };
  const bindings: SharedEnv = { ...base, ...apns };
  const register = async (worker: SharedEnv, enabled = true) => {
    const ctx = createTrackedExecutionContext({
      TENANT: {
        ...A,
        vars: { ...A.vars, FLAG_OVERRIDES: `mobile.apns_push=${enabled}` },
      },
    });
    const res = await shared.fetch(
      new Request(`https://${A.vars.APP_HOST}${R.meApnsDevices}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceToken: "ab".repeat(32),
          environment: "sandbox",
          bundleId: apns.APNS_BUNDLE_ID,
        }),
      }) as Parameters<typeof shared.fetch>[0],
      worker,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res.status;
  };

  expect(withTenantEnv(bindings, A)).toMatchObject({ HOSTED: "1", ...apns });
  expect(await register(bindings, false)).toBe(404);
  for (const key of Object.keys(apns)) {
    expect(await register({ ...bindings, [key]: undefined }), key).toBe(404);
  }
  expect(await register(bindings)).toBe(201);
  // A cached tenant must lose access when the Worker drops a binding.
  delete bindings.APNS_KEY_P8;
  expect(await register(bindings)).toBe(404);
  // Dispatch props cannot supply a missing Worker secret.
  const vars = { ...A.vars, ...apns };
  expect(withTenantEnv(bindings, { ...A, vars }).APNS_KEY_P8).toBeUndefined();
});

it("wraps shared BROKER per tenant with x-oa-gate-install and invalidates cache on broker changes (#6219)", async () => {
  const seen: Array<{
    gateInstall: string | null;
    cfIp: string | null;
    body: string;
  }> = [];
  const makeBroker = (tag: string) =>
    ({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        seen.push({
          gateInstall: req.headers.get("x-oa-gate-install"),
          cfIp: req.headers.get("cf-connecting-ip"),
          body: await req.text(),
        });
        return new Response(tag, { status: 200 });
      },
    }) as unknown as Fetcher;

  const broker1 = makeBroker("b1");
  const broker2 = makeBroker("b2");
  const bindings: SharedEnv = { ...base, BROKER: broker1 };

  const envA = withTenantEnv(bindings, A);
  const envB = withTenantEnv(bindings, B);
  expect(envA).toBe(withTenantEnv(bindings, A));
  expect(envA.BROKER).toBeDefined();
  expect(envB.BROKER).toBeDefined();
  expect(envA.BROKER).not.toBe(envB.BROKER);

  // Even if a request carries a spoofed gate header or cf-connecting-ip,
  // the tenant wrapper stamps the tenant's own installId and strips cf-connecting-ip.
  const resA = await envA.BROKER?.fetch(
    new Request("https://auth.example/connectors/gmail/refresh", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-gate-install": B.installId,
        "cf-connecting-ip": "1.2.3.4",
      },
      body: '{"ok":1}',
    }),
  );
  expect(await resA?.text()).toBe("b1");
  const resB = await envB.BROKER?.fetch(
    new Request("https://auth.example/connectors/gmail/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":2}',
    }),
  );
  expect(await resB?.text()).toBe("b1");
  expect(seen).toEqual([
    { gateInstall: A.installId, cfIp: null, body: '{"ok":1}' },
    { gateInstall: B.installId, cfIp: null, body: '{"ok":2}' },
  ]);

  // Rotating base.BROKER invalidates the memoized tenant env.
  bindings.BROKER = broker2;
  const rotatedA = withTenantEnv(bindings, A);
  expect(rotatedA).not.toBe(envA);
  const resRotated = await rotatedA.BROKER?.fetch(
    new Request("https://auth.example/connectors/gmail/refresh", {
      method: "POST",
      body: "{}",
    }),
  );
  expect(await resRotated?.text()).toBe("b2");

  // Withdrawing base.BROKER invalidates the memoized tenant env and removes BROKER.
  delete bindings.BROKER;
  const withdrawnA = withTenantEnv(bindings, A);
  expect(withdrawnA).not.toBe(rotatedA);
  expect(withdrawnA.BROKER).toBeUndefined();
});

it("sends a hosted mention after a test and flushes the real bundle on cold wake (#4941)", async () => {
  await populate(A);
  const e = make(A);
  expect(e.HOSTED).toBe("1");
  const { publicKey } = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const endpoint = "https://fcm.googleapis.com/fcm/send/hosted";
  await addSubscription(e, "u", {
    endpoint,
    keys: {
      p256dh: b64u(
        new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)),
      ),
      auth: b64u(crypto.getRandomValues(new Uint8Array(16))),
    },
  });
  const mention = (id: string) =>
    writeInboxItems(e, [
      {
        userId: "u",
        kind: "mention",
        key: `person:${id}`,
        artifactId: "page",
        threadId: id,
        commentId: id,
        actor: { kind: "user", ref: "u", agent: { name: "Scout", via: null } },
        excerpt: "Please look",
        at: Date.now(),
      },
    ]);
  const start = Date.UTC(2099, 0, 1, 12);
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const topics: (string | null)[] = [];
  const provider = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      if (url !== endpoint) throw new Error("Unexpected provider");
      topics.push(new Headers(init?.headers).get("topic"));
      return new Response(null, { status: 201 });
    });
  try {
    await sendTestPush(e, "u");
    await mention("first");
    expect(topics).toEqual(["push-test", "needs-you"]);
    await mention("second");
    const stub = e.ARTIFACT_RUNTIME.getByName("push:u");
    expect(
      await runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm()),
    ).toBe(start + BUNDLE_MS);
    await evictDurableObject(stub);
    clock.mockReturnValue(start + BUNDLE_MS);
    const ns = base.ARTIFACT_RUNTIME;
    const cold = ns.get(ns.idFromString(stub.id.toString()));
    expect(await runDurableObjectAlarm(cold)).toBe(true);
    expect(topics).toEqual(["push-test", "needs-you", "needs-you"]);
    expect(
      await e.DB.prepare("select id from push_pending").first(),
    ).toBeNull();
    expect(
      await runInDurableObject(cold, (_, ctx) => ctx.storage.getAlarm()),
    ).toBeNull();
  } finally {
    provider.mockRestore();
    clock.mockRestore();
  }
});

it("takes identity only from dispatch props and rejects foreign hosts", async () => {
  async function health(host: string, config?: unknown) {
    const ctx = createTrackedExecutionContext({ TENANT: config });
    const res = await shared.fetch(
      new Request(`https://${host}/healthz`, {
        headers: { "X-Install-Id": B.installId },
      }) as Parameters<typeof shared.fetch>[0],
      base,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }
  expect((await health(A.vars.APP_HOST)).status).toBe(404);
  expect((await health(B.vars.APP_HOST, A)).status).toBe(404);
  for (const serving of [false, null, 0, "true", "false"]) {
    expect((await health(A.vars.APP_HOST, { ...A, serving })).status).toBe(404);
  }
  expect((await health(A.vars.APP_HOST, { ...A, serving: true })).status).toBe(
    200,
  );
  const [a, b] = await Promise.all(
    [A, B].map((c) => health(c.vars.APP_HOST, c)),
  );
  expect(await a.json()).toMatchObject({ installId: A.installId });
  expect(await b.json()).toMatchObject({ installId: B.installId });
});

it("isolates object bodies, multipart uploads, pagination, prefixes and deletes", async () => {
  const [a, b] = [make(A).FILES, make(B).FILES];
  await Promise.all([
    a.put("doc/file", "a"),
    b.put("doc/file", "b"),
    a.put("doc/file2", "a2"),
  ]);
  expect((await a.head("doc/file"))?.key).toBe("doc/file");
  expect(await (await b.get("doc/file"))?.text()).toBe("b");
  expect((await a.list({ delimiter: "/" })).delimitedPrefixes).toEqual([
    "doc/",
  ]);
  const first = await a.list({ prefix: "doc/", limit: 1 });
  expect(first.objects.map((o) => o.key)).toEqual(["doc/file"]);
  if (!first.truncated) throw new Error("expected a cursor");
  const { cursor } = first;
  await expect(b.list({ prefix: "doc/", cursor })).rejects.toThrow("cursor");
  expect((await a.list({ prefix: "doc/", cursor })).objects[0].key).toBe(
    "doc/file2",
  );
  expect(await a.get(`${B.installId}/doc/file`)).toBeNull();
  for (const path of [
    "../file",
    "dir/../file",
    "/file",
    "//file",
    "dir\\file",
    "file\0",
  ]) {
    await expect(a.get(path)).rejects.toThrow();
    await expect(a.list({ prefix: path })).rejects.toThrow();
    await expect(a.delete(["doc/file", path])).rejects.toThrow();
  }
  expect(await (await a.get("doc/file"))?.text()).toBe("a");
  const upload = await a.createMultipartUpload("multi");
  const part = await upload.uploadPart(1, "multipart data");
  expect(
    (await a.resumeMultipartUpload("multi", upload.uploadId).complete([part]))
      .key,
  ).toBe("multi");
  expect(await b.head("multi")).toBeNull();
  await a.delete(["doc/file", "doc/file2"]);
  expect(await a.head("doc/file")).toBeNull();
  expect(await (await b.get("doc/file"))?.text()).toBe("b");
});

it("isolates retries, quota keys and Quonfig snapshots even with a shared SDK key", async () => {
  const bindings = base;
  const [a, b] = [A, B].map((c) =>
    withTenantEnv(bindings, {
      ...c,
      vars: { ...c.vars, QUONFIG_SDK_KEY: "test-only" },
    }),
  );
  for (const e of [a, b]) {
    expect(await e.RL_ANON?.limit({ key: "same" })).toEqual({ success: true });
    expect(await e.RL_ANON?.limit({ key: "same" })).toEqual({ success: false });
  }

  const user = { id: "u", role: "owner" as const, email: "u@example.org" };
  const flag = "agents.consolidated_view";
  for (const e of [a, b, a]) {
    const flags = await runtimeFlags(e, user, undefined, {
      cache: { match: async () => undefined, put: async () => {} },
      fetchImpl: (async () =>
        Response.json({
          configs: [
            {
              key: flag,
              type: "feature_flag",
              valueType: "bool",
              default: {
                rules: [
                  { criteria: [], value: { type: "bool", value: e === a } },
                ],
              },
            },
          ],
        })) as typeof fetch,
    });
    expect(flags[flag]).toBe(e === a);
  }
  setRetryDeps({ sleep: async () => {}, random: () => 0, now: () => 1 });
  try {
    const down = () => Promise.reject(new Error("get: internal error (10001)"));
    for (let i = 0; i < 2; i++)
      await expect(retryRead("r2", down, a.FILES)).rejects.toThrow();
    let calls = 0;
    expect(
      await retryRead(
        "r2",
        () => (++calls === 1 ? down() : Promise.resolve("ok")),
        b.FILES,
      ),
    ).toBe("ok");
  } finally {
    setRetryDeps(null);
  }
});

it("forces vector filters and scopes direct ID reads, queries and deletes", async () => {
  const vectors = new Map<string, VectorizeVector>();
  const index = {
    async upsert(rows: VectorizeVector[]) {
      for (const v of rows) vectors.set(v.id, v);
      return { mutationId: "test" };
    },
    async getByIds(ids: string[]) {
      return ids.flatMap((id) => vectors.get(id) ?? []);
    },
    async deleteByIds(ids: string[]) {
      for (const id of ids) vectors.delete(id);
      return { mutationId: "test" };
    },
    async query(_v: unknown, opts: VectorizeQueryOptions) {
      expect(opts.filter?.installId).toBe(opts.namespace);
      const matches = [...vectors.values()]
        .filter((v) => v.metadata?.installId === opts.filter?.installId)
        .map((v) => ({ ...v, score: 1 }));
      return { matches, count: matches.length };
    },
  } as unknown as Vectorize;
  const bindings = {
    ...base,
    RECALL_INDEX: index,
    AI: fakeAi() as unknown as Ai,
  };
  B.vars.FLAG_OVERRIDES = "memory.semantic_recall";
  const [a, b] = [A, B].map((c) => withTenantEnv(bindings, c));
  const [ia, ib] = [a.RECALL_INDEX, b.RECALL_INDEX];
  if (!ia || !ib) throw new Error("missing index");
  await Promise.all([
    ia.upsert([
      {
        id: "same",
        values: [1],
        namespace: B.installId,
        metadata: { installId: B.installId },
      },
    ]),
    ib.upsert([{ id: "same", values: [2] }]),
  ]);
  expect(vectors.size).toBe(2);
  expect(
    (
      await ia.query([1], {
        namespace: B.installId,
        filter: { installId: B.installId },
      })
    ).matches[0].values,
  ).toEqual([1]);
  const recall = await recallAccess(b);
  if (recall.mode !== "hybrid") throw new Error("missing recall");
  expect(
    await withQueryVector(recall, "u", "memory_search", "q", (queryVector) =>
      meaningIds(recall, "u", { queryVector }),
    ),
  ).toEqual(["same"]);
  await ia.deleteByIds(["same"]);
  expect(await ia.getByIds(["same"])).toEqual([]);
  expect(await ib.getByIds(["same"])).toMatchObject([
    { id: "same", values: [2] },
  ]);
});

it("matches native D1 row and metadata semantics", async () => {
  const exercise = async (db: D1Database) => {
    // Give both SQLite connections the same prior last_insert_rowid().
    await db.prepare("create table parent(id integer primary key)").run();
    await db.prepare("insert into parent values(10)").run();
    const out = [];
    for (const sql of [
      "create table probe(id integer primary key, v blob)",
      "create trigger trace after insert on probe begin insert into parent values(new.id); end",
      "insert into probe values(11,x'0001') returning id,v",
      "select id,v from probe",
      "update probe set v=v where id=11",
      "update probe set v=null where id=12",
      "delete from probe",
    ]) {
      const {
        success,
        results,
        meta: { changes, last_row_id, changed_db },
      } = await db.prepare(sql).run();
      out.push({ success, results, changes, last_row_id, changed_db });
    }
    return out;
  };
  const native = (env as unknown as { DEDICATED: D1Database }).DEDICATED;
  expect(await exercise(make(A).DB)).toEqual(await exercise(native));
});

it("matches the dedicated D1 schema after applying the same migration files", async () => {
  const native = (env as unknown as { DEDICATED: D1Database }).DEDICATED;
  const { TEST_MIGRATIONS } = env as unknown as {
    TEST_MIGRATIONS: D1Migration[];
  };
  await applyD1Migrations(native, TEST_MIGRATIONS);
  const schema = async (db: D1Database) =>
    db
      .prepare(
        "select type,name,sql from sqlite_master where name not glob '_cf_*' and name not glob 'sqlite_*' and name not in ('d1_migrations','probe','trace','parent') order by type,name",
      )
      .raw();
  expect(await schema(make(A).DB)).toEqual(await schema(native));
});

it("rehydrates every shared class with scoped storage and the logical name", async () => {
  for (const config of [A, B]) {
    const e = make(config);
    for (const name of [
      "ARTIFACT_RUNTIME",
      "BUS_HUB",
      "DIRECTORY_SYNC",
      "USER_PRESENCE",
      "DOC_ROOM",
      "STREAM_HUB",
    ] as const) {
      const ns = e[name] as unknown as DurableObjectNamespace;
      const stub = ns.get(ns.idFromName("same:name"));
      await runInDurableObject(stub, (obj, ctx) => {
        const scoped = (obj as unknown as { env: typeof e }).env;
        expect(scoped.INSTALL_ID).toBe(config.installId);
        expect(objectName(ctx, scoped)).toBe("same:name");
        expect(scoped.OAUTH_KV).toBeUndefined();
        expect(scoped.ARTIFACT_RUNTIME.idFromName("inner").name).toBe(
          `${config.installId}:inner`,
        );
      });
    }
  }
});

it("never reuses a warmed page, name, private GitHub body or ask list for another tenant", async () => {
  await Promise.all([populate(A), populate(B)]);
  const [a, b] = [make(A), make(B)];
  for (const e of [a, b]) {
    await e.DB.prepare(
      "update artifacts set visibility='public' where id='page'",
    ).run();
    await e.DB.prepare(
      "insert into versions(artifact_id,version,entry,manifest,created_by,created_at) values ('page',1,?,'[]','u',1)",
    )
      .bind(e.INSTALL_ID)
      .run();
    expect((await versionFiles(e, "page", 1))?.entry).toBe(e.INSTALL_ID);
  }
  await a.DB.prepare(
    "insert into users(id,email,name,role,created_at) values ('v','v@example.org','Robin Hood','member',1),('w','w@example.org','Robin Hood','member',1)",
  ).run();
  expect([...(await allClashes(a)).values()]).toContainEqual(
    new Set(["v", "w"]),
  );
  expect((await allClashes(b)).size).toBe(0);
  setPrivateReadMemory(
    "same",
    { repo: "org/repo", data: "private", etag: null, expiresAt: 100 },
    a,
  );
  expect(getPrivateReadMemory("same", b)).toBeUndefined();
  setCachedAskSlots("page", "u", [], 1, undefined, a);
  expect(getCachedAskSlots("page", "u", 2, b)).toBeNull();
  expect(getCachedAskSlots("page", "u", 2, a)).toEqual([]);
});

it("rolls a failed migration back and only appends missing migrations", async () => {
  const db = base.WORKSPACE_DB.getByName(A.installId);
  await runInDurableObject(db, (_obj, { storage }) => {
    const { sql } = storage;
    sql.exec("insert into settings(key,value) values ('existing','keep')");
    const step = { name: "next.sql", sql: "create table upgrade_probe(x int)" };
    const steps = [...migrations, step];
    expect(() =>
      migrate(storage, [...steps, { name: "broken.sql", sql: "invalid" }]),
    ).toThrow(/broken.sql/);
    migrate(storage, steps);
    migrate(storage, steps);
    expect(
      sql.exec("select value from settings where key='existing'").one().value,
    ).toBe("keep");
    expect(sql.exec("select count(*) n from d1_migrations").one().n).toBe(
      steps.length,
    );
  });
});

it("keeps the hub's wake identity through a wipe and erases its member state", async () => {
  const hubs = [A, B].map((config) => {
    const hub = make(config).BUS_HUB?.getByName("bus:u");
    if (!hub) throw new Error("missing bus");
    return hub;
  });
  const [a, b] = hubs;
  await Promise.all(hubs.map((hub) => hub.setClearedRolesAcknowledged(true)));
  await runInDurableObject(a, (_obj, ctx) => {
    ctx.storage.kv.put("erase-me", "member data");
  });
  await a.wipe();
  await a.wipe();
  await runInDurableObject(a, (_obj, ctx) => {
    expect(ctx.storage.kv.get("workspace:name")).toBe(`${A.installId}:bus:u`);
    expect(ctx.storage.kv.get("erase-me")).toBeUndefined();
  });
  await evictDurableObject(a);
  // Wake through the physical ID without a name, as on a hibernation wake.
  const ns = base.BUS_HUB;
  if (!ns) throw new Error("missing bus");
  const unnamed = ns.idFromString(a.id.toString());
  expect(unnamed.name).toBeUndefined();
  expect(await ns.get(unnamed).clearedRolesAcknowledged()).toBe(false);
  expect(await b.clearedRolesAcknowledged()).toBe(true);
});

it("omits unset optional variables and compares hosts like the router", () => {
  const vars = {
    ...A.vars,
    QUONFIG_ENV: undefined,
    APP_HOST: ` ${A.vars.APP_HOST.toUpperCase()}.:443 `,
  };
  const env = withTenantEnv(base, { ...A, vars });
  expect(env).not.toHaveProperty("QUONFIG_ENV");
  expect(env).toBe(withTenantEnv(base, A));
  for (const CONTENT_HOST of [A.vars.APP_HOST, " .:443 "]) {
    expect(() =>
      withTenantEnv(base, { ...A, vars: { ...vars, CONTENT_HOST } }),
    ).toThrow("Invalid workspace configuration");
  }
});

it("scopes migration reads and writes to the selected workspace, including after eviction", async () => {
  const a = make(A),
    b = make(B);
  const target = (e: typeof a) => e.ARTIFACT_RUNTIME.getByName("same:name");
  await a.ARTIFACT_RUNTIME.getByName("source").set(
    "items",
    "k",
    { tenant: "A" },
    "u:u",
  );
  await b.ARTIFACT_RUNTIME.getByName("source").set(
    "items",
    "k",
    { tenant: "B" },
    "u:u",
  );
  await target(b).set("items", "k", { tenant: "B" }, "u:u");
  const before = await target(b).exportMigrationSnapshot();
  const url = "https://migration.internal/do/artifact_runtime/";
  const res = await handleDoMigration(new Request(`${url}source`), a);
  const data = await res.json<DoSnapshotPayload>();
  expect(data).toEqual(
    await a.ARTIFACT_RUNTIME.getByName("source").exportMigrationSnapshot(),
  );
  const put = await handleDoMigration(
    new Request(`${url}same%3Aname`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
    a,
  );
  expect(await put.json()).toEqual({ sha256: data.sha256 });
  await evictDurableObject(target(a));
  expect(await target(a).get("items", "k")).toMatchObject({
    data: { tenant: "A" },
  });
  expect(await target(b).exportMigrationSnapshot()).toEqual(before);
  await runInDurableObject(target(a), (_, ctx) => {
    expect(ctx.storage.kv.get("workspace:name")).toBe(
      `${A.installId}:same:name`,
    );
  });
});

it("renews warm alarm leases, rotates config and stops directory sync on suspension", async () => {
  const stub = base.DIRECTORY_SYNC?.getByName(`${A.installId}:sync`);
  if (!stub) throw new Error("Missing binding");
  await runInDurableObject(stub, async (_, ctx) => {
    const { SyncEngine } = await import("../../src/directory/sync.js");
    const start = Date.UTC(2099, 0, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const alarm = vi.spyOn(SyncEngine.prototype, "alarm").mockResolvedValue();
    let config = A;
    const fetch = vi.fn(async () => Response.json(config));
    try {
      const sync = new DirectorySync(ctx, {
        ...base,
        TENANT_CONFIG: { fetch } as unknown as Fetcher,
      });
      await ctx.blockConcurrencyWhile(async () => {});
      const state = sync as unknown as {
        env: Env;
        box: { tok: unknown; fault: unknown };
      };
      await sync.alarm();
      expect(alarm).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(state.env.ACCESS_CLIENT_SECRET).toBe("test-only");
      config = {
        ...A,
        configVersion: 2,
        vars: { ...A.vars, PLAN: undefined, ACCESS_CLIENT_SECRET: "rotated" },
      };
      clock.mockReturnValue(start + 60_000);
      await sync.alarm();
      expect(state.env.PLAN).toBeUndefined();
      expect(state.env.ACCESS_CLIENT_SECRET).toBe("rotated");
      expect(alarm).toHaveBeenCalledTimes(2);
      state.box.tok = { token: "synthetic" };
      state.box.fault = { stage: "internal" };
      await ctx.storage.setAlarm(start + 600_000);
      config = { ...config, serving: false, configVersion: "3" };
      clock.mockReturnValue(start + 120_000);
      await sync.alarm();
      expect(alarm).toHaveBeenCalledTimes(2);
      expect(state.box.tok).toBeNull();
      expect(state.box.fault).toBeNull();
      expect(await ctx.storage.getAlarm()).toBeNull();

      // The first alarm after restore must not reuse a negative result.
      config = { ...config, serving: true, configVersion: 4 };
      clock.mockReturnValue(start + 121_000);
      await sync.alarm();
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(alarm).toHaveBeenCalledTimes(3);

      // Stop during a live lease. Simulate a late handoff rearming the DO.
      config = { ...config, serving: false, configVersion: 5 };
      await sync.stop();
      state.box.tok = { token: "late" };
      await ctx.storage.setAlarm(start + 600_000);
      clock.mockReturnValue(start + 122_000);
      await sync.alarm();
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(alarm).toHaveBeenCalledTimes(3);
      expect(state.box.tok).toBeNull();
      expect(await ctx.storage.getAlarm()).toBeNull();
    } finally {
      clock.mockRestore();
      alarm.mockRestore();
    }
  });
});

function pausedWorkspace(): SharedEnv {
  return {
    ...base,
    TENANT_CONFIG: {
      fetch: async () => Response.json({ ...A, serving: false }),
    } as unknown as Fetcher,
  };
}

it("drains queued install closes and both follow-up sweeps while paused", async () => {
  const stub = base.USER_PRESENCE?.getByName(`${A.installId}:${INSTALL_INDEX}`);
  if (!stub) throw new Error("Missing binding");
  await runInDurableObject(stub, async (_, ctx) => {
    const presence = new UserPresence(ctx, pausedWorkspace());
    await ctx.blockConcurrencyWhile(async () => {});
    const start = Date.UTC(2099, 0, 1);
    presence.now = () => start;
    const closed: string[] = [];
    presence.closer = async (_env, id, actor, reason) => {
      if (actor === null && reason === "suspended") closed.push(id);
      return 1;
    };
    const ids = Array.from({ length: CLOSE_FANOUT + 1 }, (_, i) => `art${i}`);
    for (const id of ids) presence.seen(id);
    expect(await presence.closeInstall("suspended")).toMatchObject({
      closed: CLOSE_FANOUT,
      queued: 1,
    });
    await presence.alarm();
    expect(new Set(closed)).toEqual(new Set(ids));
    for (const delay of LATER_PASSES_MS) {
      expect(presence.pendingSweep()).toBe(start + delay);
      presence.now = () => start + delay;
      closed.length = 0;
      await presence.alarm();
      await presence.alarm();
      expect(new Set(closed)).toEqual(new Set(ids));
    }
    expect(presence.pendingSweep()).toBeNull();
  });
});

it("skips the revoke outbox while paused and drains on the first resumed alarm", async () => {
  const stub = base.USER_PRESENCE?.getByName(
    `${A.installId}:${REVOKE_DRAINER}`,
  );
  if (!stub) throw new Error("Missing binding");
  await runInDurableObject(stub, async (_, ctx) => {
    const workspace = pausedWorkspace();
    const presence = new UserPresence(ctx, workspace);
    await ctx.blockConcurrencyWhile(async () => {});
    const drain = vi.fn(async () => ({ remaining: false }));
    presence.drainer = drain;
    await presence.alarm();
    expect(drain).not.toHaveBeenCalled();
    workspace.TENANT_CONFIG = base.TENANT_CONFIG;
    await presence.alarm();
    expect(drain).toHaveBeenCalledTimes(1);
  });
});

it("closes every live stream socket on a paused alarm", async () => {
  const stub = base.STREAM_HUB?.getByName(`${A.installId}:owner:demo`);
  if (!stub) throw new Error("Missing binding");
  await runInDurableObject(stub, async (_, ctx) => {
    const hub = new StreamHub(ctx, pausedWorkspace());
    await ctx.blockConcurrencyWhile(async () => {});
    const closed = ["producer", "viewer"].map((role) => {
      const pair = new WebSocketPair();
      ctx.acceptWebSocket(pair[1], [`role:${role}`]);
      pair[1].serializeAttachment({ t: Date.now(), role });
      pair[0].accept();
      return new Promise<CloseEvent>((resolve) =>
        pair[0].addEventListener("close", resolve, { once: true }),
      );
    });
    expect(ctx.getWebSockets()).toHaveLength(2);
    await hub.alarm();
    for (const event of await Promise.all(closed)) {
      expect(event.code).toBe(4403);
      expect(event.reason).toBe("suspended");
    }
  });
});
