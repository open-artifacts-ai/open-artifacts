import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { oauthApi } from "../src/mcp/oauth-api.js";
import {
  BACKFILLED_KEY,
  COPY_GEN_KEY,
  captureAuthorizationStoreOutcome,
  finishAuthorizationStoreOutcome,
  KV_WRITES_OFF_KEY,
  oauthEnv,
  oauthMaintenancePage,
  resetOAuthStoreMarkers,
} from "../src/mcp/oauth-store.js";
import { maintenanceBudget } from "../src/services/maintenance-budget.js";

beforeEach(async () => {
  resetOAuthStoreMarkers();
  await env.DB.prepare("delete from settings where key in (?, ?, ?)")
    .bind(BACKFILLED_KEY, COPY_GEN_KEY, KV_WRITES_OFF_KEY)
    .run();
});

it("selects one canonical global client page with metadata legacy and filtered continuation", async () => {
  const user = newId(),
    other = newId(),
    client = newId(),
    a = newId(),
    b = newId();
  const first = `grant:${user}:${newId()}`,
    second = `grant:${user}:${a}`,
    legacy = `grant:${other}:${b}`;
  const list = vi
    .fn()
    .mockResolvedValueOnce({
      keys: [{ name: first, metadata: { clientId: "different" } }],
      list_complete: false,
      cursor: "raw-next",
    })
    .mockResolvedValueOnce({
      keys: [
        { name: second, metadata: { clientId: client } },
        { name: legacy },
      ],
      list_complete: true,
    });
  const get = vi.fn(
    async (key: string, options?: { type: string } | string) => {
      if (key !== legacy) return null;
      const value = { id: b, userId: other, clientId: client };
      return typeof options === "object" && options.type === "json"
        ? value
        : JSON.stringify(value);
    },
  );
  const e = {
    ...env,
    OAUTH_STORE: "kv",
    OAUTH_KV: { list, get } as unknown as KVNamespace,
  };
  const api = oauthApi(e);
  const empty = await api.selectClientRetirementPage(client);
  expect(empty.members).toEqual([]);
  expect(empty.cursor).toEqual(expect.any(String));
  expect(list).toHaveBeenCalledTimes(1);
  expect(get).not.toHaveBeenCalled();
  const last = await api.selectClientRetirementPage(client, empty.cursor);
  expect(last.members).toEqual([
    { userId: user, grantId: a },
    { userId: other, grantId: b },
  ]);
  expect(last.cursor).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(2);
  expect(list.mock.calls[1]?.[0]).toMatchObject({
    prefix: "grant:",
    limit: 2,
    cursor: "raw-next",
  });
  expect(get).toHaveBeenCalledTimes(1);
});

it("keeps global dual phases and tombstones authoritative over a legacy KV page", async () => {
  const user = newId(),
    other = newId(),
    client = newId(),
    alive = newId(),
    dead = newId(),
    legacy = newId();
  const aliveKey = `grant:${user}:${alive}`,
    deadKey = `grant:${user}:${dead}`,
    legacyKey = `grant:${other}:${legacy}`;
  await env.DB.batch([
    env.DB.prepare(
      "insert into oauth_kv(key,value,expires_at,metadata) values (?,?,null,?)",
    ).bind(
      aliveKey,
      JSON.stringify({ id: alive, userId: user, clientId: client }),
      JSON.stringify({ clientId: client }),
    ),
    env.DB.prepare(
      "insert into oauth_kv(key,value,expires_at,metadata) values (?,'',-1,null)",
    ).bind(deadKey),
  ]);
  const list = vi.fn(async () => ({
    keys: [
      { name: deadKey, metadata: { clientId: client } },
      { name: legacyKey },
    ],
    list_complete: true,
  }));
  const get = vi.fn(async (key: string) =>
    key === legacyKey
      ? JSON.stringify({ id: legacy, userId: other, clientId: client })
      : null,
  );
  const api = oauthApi({
    ...env,
    OAUTH_STORE: "dual",
    OAUTH_KV: { list, get } as unknown as KVNamespace,
  });
  const d1 = await api.selectClientRetirementPage(client);
  expect(d1.members).toEqual([{ userId: user, grantId: alive }]);
  expect(d1.cursor).toEqual(expect.any(String));
  expect(list).not.toHaveBeenCalled();
  const kv = await api.selectClientRetirementPage(client, d1.cursor);
  expect(kv.members).toEqual([{ userId: other, grantId: legacy }]);
  expect(kv.cursor).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledExactlyOnceWith(legacyKey, "text");
});

it.each([false, true])(
  "classifies a real canonical D1 put with tombstone=%s without changing public return semantics",
  async (suppressed) => {
    const e = oauthEnv({ ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined });
    const owner = newId();
    const userId = newId();
    const grantId = newId();
    const key = `grant:${userId}:${grantId}`;
    if (suppressed) await e.OAUTH_KV.delete(key);
    const cap = captureAuthorizationStoreOutcome(e, {
      owner,
      effectId: `oauth:effect:${owner}:new-grant-put:${grantId}:0000000000000000`,
      kind: "new-grant-put",
      userId,
      grantId,
      tokenIds: [],
    });
    expect(
      await e.OAUTH_KV.put(
        key,
        JSON.stringify({ id: grantId, userId, clientId: "ordinary-client" }),
      ),
    ).toBeUndefined();
    expect(finishAuthorizationStoreOutcome(e, cap)).toMatchObject({
      owner,
      method: "settled",
      authoritative: suppressed ? "suppressed" : "applied",
    });
    const row = await env.DB.prepare(
      "select value,expires_at from oauth_kv where key=?",
    )
      .bind(key)
      .first<{ value: string; expires_at: number | null }>();
    expect(row).not.toBeNull();
    if (suppressed) {
      expect(row?.expires_at).toBeLessThan(0);
      expect(row?.value).toBe("");
    } else expect(JSON.parse(row?.value as string).id).toBe(grantId);
  },
);

it("does not infer an earlier write from a fresh canonical outcome tracker", async () => {
  const e = oauthEnv({ ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined });
  const owner = newId();
  const userId = newId();
  const grantId = newId();
  await e.OAUTH_KV.put(
    `grant:${userId}:${grantId}`,
    JSON.stringify({ id: grantId, userId, clientId: "prior-client" }),
  );
  const cap = captureAuthorizationStoreOutcome(e, {
    owner,
    effectId: `oauth:effect:${owner}:new-grant-put:${grantId}:0000000000000000`,
    kind: "new-grant-put",
    userId,
    grantId,
    tokenIds: [],
  });
  expect(finishAuthorizationStoreOutcome(e, cap)).toMatchObject({
    method: "unknown",
    authoritative: "unknown",
  });
});

it("imports the patched canonical API and preserves an empty filtered page", async () => {
  const userId = newId();
  const first = `grant:${userId}:child:annotation`;
  const second = `grant:${userId}:grant`;
  const list = vi
    .fn()
    .mockResolvedValueOnce({
      keys: [{ name: first }],
      list_complete: false,
      cursor: "raw-next-page",
    })
    .mockResolvedValueOnce({
      keys: [{ name: second }],
      list_complete: true,
    });
  const get = vi.fn(async (key: string) =>
    JSON.stringify(
      key === first
        ? { annotation: true }
        : { id: "grant", userId, clientId: "client", scope: [] },
    ),
  );
  const e = {
    ...env,
    OAUTH_STORE: "kv",
    OAUTH_KV: { list, get } as unknown as KVNamespace,
  };
  const oauth = oauthApi(e);
  const empty = await oauth.listUserGrantsPage(userId);
  expect(empty.items).toEqual([]);
  expect(empty.cursor).toBeTypeOf("string");
  expect(list).toHaveBeenCalledTimes(1);
  const last = await oauth.listUserGrantsPage(userId, {
    cursor: empty.cursor,
  });
  expect(last.items.map((g) => g.id)).toEqual(["grant"]);
  expect(last.cursor).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(2);
  expect(list.mock.calls[1]?.[0]).toEqual({
    prefix: `grant:${userId}:`,
    limit: 2,
    cursor: "raw-next-page",
  });
});

it("uses one uncached D1 page per call and binds continuation to target and mode", async () => {
  const userId = newId();
  for (const id of ["a", "b", "c"])
    await env.DB.prepare("insert into oauth_kv(key,value) values (?,?)")
      .bind(
        `grant:${userId}:${id}`,
        JSON.stringify({ id, userId, clientId: "client", scope: [] }),
      )
      .run();
  const b = maintenanceBudget(env.DB);
  const e = {
    ...env,
    DB: b.DB,
    OAUTH_STORE: "d1",
    OAUTH_KV: undefined,
  };
  const page = await oauthMaintenancePage(e, { kind: "user-grants", userId });
  expect(page.records.map((r) => r.key)).toEqual([
    `grant:${userId}:a`,
    `grant:${userId}:b`,
  ]);
  expect(b.census.statements).toBe(4); // marker read/stamp + authority + page
  const last = await oauthMaintenancePage(
    e,
    { kind: "user-grants", userId },
    page.cursor,
  );
  expect(last.records.map((r) => r.key)).toEqual([`grant:${userId}:c`]);
  expect(last.cursor).toBeUndefined();
  expect(b.census.statements).toBe(6); // fresh authority + one page, no fallback
  await expect(
    oauthMaintenancePage(
      e,
      { kind: "user-grants", userId: newId() },
      page.cursor,
    ),
  ).rejects.toThrow("mismatched");
});

it("keeps a dual KV continuation even when D1 tombstones filter the whole page", async () => {
  const userId = newId();
  const key = `grant:${userId}:retired`;
  await env.DB.prepare(
    "insert into oauth_kv(key,value,expires_at) values (?,'',-1)",
  )
    .bind(key)
    .run();
  const list = vi.fn().mockResolvedValue({
    keys: [{ name: key }],
    list_complete: false,
    cursor: "after-dead-page",
  });
  const get = vi.fn();
  const e = {
    ...env,
    OAUTH_STORE: "dual",
    OAUTH_KV: { list, get } as unknown as KVNamespace,
  };
  const first = await oauthMaintenancePage(e, { kind: "user-grants", userId });
  expect(first.records).toEqual([]);
  expect(first.cursor).toBeTypeOf("string");
  expect(list).not.toHaveBeenCalled();
  const kv = await oauthMaintenancePage(
    e,
    { kind: "user-grants", userId },
    first.cursor,
  );
  expect(kv.records).toEqual([]);
  expect(kv.cursor).toBeTypeOf("string");
  expect(list).toHaveBeenCalledTimes(1);
  expect(get).not.toHaveBeenCalled();
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(COPY_GEN_KEY, "new-copy-generation")
    .run();
  await expect(
    oauthMaintenancePage(e, { kind: "user-grants", userId }, kv.cursor),
  ).rejects.toThrow("stale");
});

it("refuses a fresh cursorless KV scan when cached-valid markers become writes-off", async () => {
  const list = vi.fn().mockResolvedValue({ keys: [], list_complete: true });
  const e = {
    ...env,
    OAUTH_STORE: "kv",
    OAUTH_KV: { list } as unknown as KVNamespace,
  };
  const target = { kind: "user-grants" as const, userId: newId() };
  await oauthMaintenancePage(e, target);
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(KV_WRITES_OFF_KEY, "1000")
    .run();
  await expect(oauthMaintenancePage(e, target)).rejects.toThrow("KV is stale");
  expect(list).toHaveBeenCalledTimes(1);
});

it("refuses a fresh cursorless D1 scan after its required copy markers disappear", async () => {
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(BACKFILLED_KEY, "1")
    .run();
  const e = { ...env, OAUTH_STORE: "d1" };
  const target = { kind: "user-grants" as const, userId: newId() };
  await oauthMaintenancePage(e, target);
  await env.DB.prepare("delete from settings where key in (?,?)")
    .bind(BACKFILLED_KEY, KV_WRITES_OFF_KEY)
    .run();
  await expect(oauthMaintenancePage(e, target)).rejects.toThrow(
    "no complete KV -> D1 copy",
  );
});
