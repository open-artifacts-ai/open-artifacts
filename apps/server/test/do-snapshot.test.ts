import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { Env } from "../src/env.js";
import app from "../src/index.js";
import type { DoSnapshotPayload } from "../src/multitenant/do-snapshot.js";
import { restore, snapshot } from "../src/multitenant/snapshot.js";
import { createTrackedExecutionContext } from "./helpers.js";

const e = env as unknown as Env;
const ns = e.ARTIFACT_RUNTIME;
const bus = e.BUS_HUB;
const docs = e.DOC_ROOM;
if (!bus || !docs) throw new Error("Missing migration bindings");

function request(
  path: string,
  method = "GET",
  data?: unknown,
  props: Record<string, unknown> = { MIGRATION: true },
  hosted = "1",
) {
  return app.fetch(
    new Request(`https://${path}`, {
      method,
      headers: {
        "x-oa-migration": "true",
        MIGRATION: "true",
        "x-forwarded-host": "migration.internal",
      },
      body: JSON.stringify(data),
    }) as Parameters<typeof app.fetch>[0],
    { ...e, HOSTED: hosted },
    createTrackedExecutionContext(props),
  );
}
const route = "migration.internal/do/artifact_runtime/";

it("rejects spoofed props, other hosts, routes, methods, bad payloads and self-hosted invocations", async () => {
  const path = `${route}test`;
  const source = ns.getByName("private");
  await source.set("items", "k", { secret: true }, "u:u");
  const data = await source.exportMigrationSnapshot();
  for (const props of [
    {},
    { MIGRATION: "true" },
    { MIGRATION: 1 },
    { MIGRATION: false },
  ]) {
    expect((await request(path, "GET", undefined, props)).status).toBe(404);
    expect((await request(path, "PUT", data, props)).status).toBe(404);
  }
  expect((await ns.getByName("test").exportMigrationSnapshot()).empty).toBe(
    true,
  );
  for (const invalid of [
    "other.internal/do/doc_room/x",
    route,
    `${route}%zz`,
    `${route}a/b`,
    "migration.internal/do/unknown/x",
    "migration.internal/",
  ]) {
    expect((await request(invalid)).status).toBe(404);
  }
  expect((await request(path, "GET", undefined, undefined, "0")).status).toBe(
    404,
  );
  expect((await request(path, "POST")).status).toBe(404);
  for (const bad of [
    {},
    { ...data, empty: true },
    { ...data, sha256: "0".repeat(64) },
    { ...data, kind: "doc_room" },
  ]) {
    expect((await request(path, "PUT", bad)).status).toBe(400);
  }
});

it("elides only the fresh totals seed, preserves KV-only state and removes stale KV", async () => {
  for (const stub of [
    bus.getByName("empty"),
    docs.getByName("empty"),
    ns.getByName("empty"),
  ]) {
    const data = await stub.exportMigrationSnapshot();
    expect(data.empty).toBe(true);
    expect(data.tables.every((t) => !t.rows.length)).toBe(true);
    await stub.importMigrationSnapshot(data);
    expect(await stub.exportMigrationSnapshot()).toEqual(data);
  }
  const stub = ns.getByName("kv");
  const empty = await stub.exportMigrationSnapshot();
  await runInDurableObject(stub, (_, ctx) =>
    ctx.storage.kv.put("pushRecipient", "u"),
  );
  expect(await stub.exportMigrationSnapshot()).toMatchObject({
    empty: false,
    kv: { pushRecipient: "u" },
  });
  await stub.importMigrationSnapshot(empty);
  expect(await stub.exportMigrationSnapshot()).toEqual(empty);
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("update totals set writes=1");
  });
  expect((await stub.exportMigrationSnapshot()).empty).toBe(false);
});

it("round-trips an artifact via platform JSON with live comments, picks, reactions and data", async () => {
  const source = ns.getByName("page/a");
  // Older runtimes appended recorded_at after deleted_at. On fresh
  // objects COMMENTS_SCHEMA creates those columns in the opposite order.
  await runInDurableObject(source, (_, ctx) => {
    ctx.storage.sql.exec(`create table comments (
      id text primary key, thread_id text not null, body text not null,
      author text not null, created_at text not null, edited_at text, deleted_at text
    )`);
  });
  const actor = { kind: "user", ref: "u" } as const;
  const ids = { threadId: "thread", commentId: "root" };
  await source.commentsAdd({
    ...ids,
    actor,
    rate: "u:u",
    anchor: { kind: "note" },
    version: 1,
    body: "Choose",
    participants: [
      { kind: "agent", owner: "u", key: "k", name: "Editor", namespace: "ns" },
    ],
    extras: {
      ask: {
        question: "Proceed?",
        options: [
          { id: "yes", label: "Proceed" },
          { id: "no", label: "Wait" },
        ],
        to: [{ kind: "user", key: "u" }],
      },
    },
  });
  await source.commentsAnswer({
    ...ids,
    by: actor,
    optionId: "yes",
    rate: "u:u",
    canDecide: true,
    guest: false,
  });
  await source.toggleReaction({
    ...ids,
    actorKey: "u:u",
    actorName: "Alice",
    emoji: "👍",
  });
  await source.set("items", "a", { title: "π" }, "u:u");
  await source.storageSet("u:u", "color", "green");
  await runInDurableObject(source, (_, ctx) => {
    ctx.storage.kv.put("pushRecipient", "u");
    ctx.storage.kv.put("ie:leaves", { draft: { text: "edited" } });
  });
  const response = await request(`${route}page%2Fa`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const data = await response.json<DoSnapshotPayload>();
  expect(data.empty).toBe(false);
  expect(data.kv?.pushRecipient).toBe("u");
  for (const name of [
    "comment_asks",
    "comment_ask_picks",
    "comment_participants",
    "comment_reactions",
  ]) {
    expect(
      data.tables.find((t) => t.name === name)?.rows.length,
      name,
    ).toBeGreaterThan(0);
  }
  data.kv = Object.fromEntries(Object.entries(data.kv ?? {}).reverse());
  const put = await request(`${route}page%2Fb`, "PUT", data);
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({ sha256: data.sha256 });
  const target = ns.getByName("page/b");
  expect(await target.exportMigrationSnapshot()).toEqual(data);
  expect(await target.commentsList("all")).toEqual(
    await source.commentsList("all"),
  );
  expect(await target.commentsGet("thread")).toEqual(
    await source.commentsGet("thread"),
  );
  expect(await target.get("items", "a")).toEqual(
    await source.get("items", "a"),
  );
  expect(await target.storageGet("u:u", "color")).toBe("green");
  await runInDurableObject(target, async (_, ctx) => {
    expect(await ctx.storage.get("pushRecipient")).toBe("u");
    expect(ctx.storage.kv.get("ie:leaves")).toEqual({
      draft: { text: "edited" },
    });
  });
});

it("restores bus state, pending deliveries and offline session deadlines", async () => {
  const source = bus.getByName("bus:a");
  const target = bus.getByName("bus:b");
  await runInDurableObject(source, (_, ctx) => {
    const sql = ctx.storage.sql;
    const now = Date.now();
    sql.exec(
      "insert into machines(id,org_id,label,created_at,disconnected_at) values ('m','owner','Laptop',?,?)",
      now,
      now,
    );
    sql.exec(
      "insert into agents(id,org_id,namespace,name,kind,machine_id,native_ref,live,updated_at) values ('a','owner','ns','Builder','codex','m','ref',1,?)",
      now,
    );
    sql.exec(
      "insert into roles(id,org_id,namespace,name,lname,agent_id,set_at) values ('r','owner','ns','Lead','lead','a',?)",
      now,
    );
    sql.exec(
      "insert into cleared_roles(id,org_id,namespace,name,lname,cleared_at) values ('old','owner','ns','Old','old',?)",
      now,
    );
    sql.exec("insert into role_follows values ('r','page')");
    sql.exec(
      "insert into receipts(id,org_id,namespace,to_agent,to_name,from_agent,from_name,state,size,created_at,expires_at) values ('msg','owner','ns','a','Builder','sender','Peer','pending',4,?,?)",
      now,
      now + 60000,
    );
    sql.exec(
      "insert into mail(id,org_id,to_agent,body,created_at,expires_at) values ('msg','owner','a','body',?,?)",
      now,
      now + 60000,
    );
  });
  expect((await source.putLink("ns", "peer")).ok).toBe(true);
  expect((await source.putReach("ns", "Lead", "other")).ok).toBe(true);
  const data = await source.exportMigrationSnapshot();
  expect(
    await target.importMigrationSnapshot(JSON.parse(JSON.stringify(data))),
  ).toEqual({ sha256: data.sha256 });
  expect(await target.exportMigrationSnapshot()).toEqual(data);
  for (const method of [
    "listRoles",
    "listLinks",
    "listClearedRoles",
    "listReach",
  ] as const) {
    const before = await source[method]();
    expect(before).toHaveLength(1);
    expect(await target[method]()).toEqual(before);
  }
  expect((await target.snapshot()).connected).toEqual([]);
  await runInDurableObject(target, async (_, ctx) => {
    expect(await ctx.storage.getAlarm()).not.toBeNull();
  });
});

function sign(data: DoSnapshotPayload) {
  data.sha256 = createHash("sha256")
    .update(
      JSON.stringify({
        tables: data.tables,
        kv: Object.entries(data.kv ?? {}).sort(),
      }),
    )
    .digest("hex");
  return data;
}

it("rolls back malformed schemas, checksums and SQLite affinity changes on a populated target", async () => {
  const target = ns.getByName("unchanged");
  await target.set("items", "k", { value: 1 }, "u:u");
  await runInDurableObject(target, (_, ctx) =>
    ctx.storage.kv.put("pushRecipient", "original"),
  );
  const before = await target.exportMigrationSnapshot();
  const bad = structuredClone(before);
  bad.tables.at(-1)?.columns.push("unexpected");
  await expect(
    Promise.resolve(target.importMigrationSnapshot(sign(bad))),
  ).rejects.toThrow(/schema mismatch/);
  const changed = structuredClone(before);
  changed.kv = { pushRecipient: "changed" };
  await expect(
    Promise.resolve(target.importMigrationSnapshot(changed)),
  ).rejects.toThrow(/checksum mismatch/);
  const docs = changed.tables.find((t) => t.name === "docs");
  if (!docs) throw new Error("Missing docs");
  docs.rows[0][docs.columns.indexOf("size")] = "42";
  await expect(
    Promise.resolve(target.importMigrationSnapshot(sign(changed))),
  ).rejects.toThrow(/checksum mismatch/);
  expect(await target.exportMigrationSnapshot()).toEqual(before);
});

it("rejects non-finite REALs on both sides of SQLite", async () => {
  const stub = ns.getByName("real");
  await runInDurableObject(stub, (_, ctx) => {
    const { sql } = ctx.storage;
    sql.exec("create table floats(x real)");
    const data = snapshot(sql);
    data[0].rows.push([1, Infinity]);
    expect(() => ctx.storage.transactionSync(() => restore(sql, data))).toThrow(
      /Non-finite/,
    );
    sql.exec("insert into floats values (1e999)");
    expect(() => snapshot(sql)).toThrow(/Non-finite/);
  });
});

it("preserves int64 extremes and blobs over JSON", async () => {
  const stub = docs.getByName("wire");
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec(
      "insert into meta(rowid,k,v) values (-9223372036854775808,'binary',x'00FF01'),(9223372036854775807,'max',9223372036854775807)",
    );
  });
  const data = await stub.exportMigrationSnapshot();
  const rows = data.tables.find((t) => t.name === "meta")?.rows;
  expect(rows).toEqual([
    [{ integer: "-9223372036854775808" }, "binary", { bytes: "AP8B" }],
    [
      { integer: "9223372036854775807" },
      "max",
      { integer: "9223372036854775807" },
    ],
  ]);
  const target = docs.getByName("wire-target");
  await target.importMigrationSnapshot(JSON.parse(JSON.stringify(data)));
  expect(await target.exportMigrationSnapshot()).toEqual(data);
  if (!rows) throw new Error("Missing meta");
  for (const value of [{ bytes: "!" }, { integer: "9223372036854775808" }]) {
    rows[0][2] = value;
    await expect(
      Promise.resolve(target.importMigrationSnapshot(sign(data))),
    ).rejects.toThrow(/Invalid snapshot/);
  }
  expect(await target.exportMigrationSnapshot()).toEqual(
    await stub.exportMigrationSnapshot(),
  );
});

it("rejects dot-segment DO names in the internal migration endpoint", async () => {
  for (const seg of ["%2e", "%2e%2e"]) {
    const res = await request(`migration.internal/do/artifact_runtime/${seg}`);
    expect(res.status).toBe(404);
  }
});
