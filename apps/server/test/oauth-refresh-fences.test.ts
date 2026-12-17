import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { recoverSettledOAuthWriter } from "../src/mcp/oauth-receipts.js";
import {
  parseRefreshPin,
  refreshGrantKeySQL,
  refreshPinKeySQL,
} from "../src/mcp/oauth-refresh-fences.js";
import { D1KvStore, sweepOAuthStore } from "../src/mcp/oauth-store.js";
import {
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";

const hex = (s: string) =>
  Array.from(new TextEncoder().encode(s))
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
function fixture() {
  const userId = newId(),
    grantId = newId(),
    tokenId = newId();
  return {
    userId,
    grantId,
    grant: "grant:" + userId + ":" + grantId,
    token: "token:" + userId + ":" + grantId + ":" + tokenId,
    rotation: "rotation:grant:" + userId + ":" + grantId,
    pin: "oauth:refresh-pin:" + hex(userId) + ":" + grantId,
  };
}
async function pin(
  f: ReturnType<typeof fixture>,
  revoked = false,
  extra: object = {},
) {
  await env.DB.prepare(
    "insert into settings(key,value) values (?,?) on conflict(key) do update set value=excluded.value",
  )
    .bind(
      f.pin,
      JSON.stringify({
        v: 1,
        family: "refresh-pin",
        userId: f.userId,
        grantId: f.grantId,
        revoked,
        ...extra,
      }),
    )
    .run();
}
describe("refresh physical fences (ordinary D1 store contracts)", () => {
  it("projects grant, token and rotation keys onto the same exact fixed pin PK", async () => {
    const f = fixture();
    for (const key of [f.grant, f.token, f.rotation]) {
      const row = await env.DB.prepare(
        "select " +
          refreshGrantKeySQL("?1") +
          " as grantKey," +
          refreshPinKeySQL("?1") +
          " as pinKey",
      )
        .bind(key)
        .first<{ grantKey: string; pinKey: string }>();
      expect(row).toEqual({ grantKey: f.grant, pinKey: f.pin });
    }
    expect(
      await env.DB.prepare("select " + refreshPinKeySQL("?1") + " as pinKey")
        .bind("client:https://example.test/id")
        .first("pinKey"),
    ).toBeNull();
  });
  it("a request cache cannot retain an allow after the exact pin is revoked", async () => {
    const f = fixture(),
      store = new D1KvStore(env.DB);
    await pin(f);
    await store.put(f.grant, "grant-value");
    await store.put(f.token, "token-value");
    expect(await store.get(f.grant)).toBe("grant-value");
    expect(await store.get(f.token)).toBe("token-value");
    await pin(f, true);
    expect(await store.get(f.grant)).toBeNull();
    expect(await store.get(f.token)).toBeNull();
    await store.put(f.grant, "late-write");
    expect(await store.get(f.grant)).toBeNull();
    expect(
      await env.DB.prepare("select value from oauth_kv where key=?")
        .bind(f.grant)
        .first("value"),
    ).toBe("grant-value");
  });
  it("malformed retained pin metadata refuses an allow rather than expiring ownership", async () => {
    const f = fixture(),
      store = new D1KvStore(env.DB);
    await store.put(f.grant, "existing");
    await pin(f, false, { unrecognized: true });
    expect(await store.get(f.grant)).toBeNull();
    await store.put(f.grant, "replacement");
    expect(
      await env.DB.prepare("select value from oauth_kv where key=?")
        .bind(f.grant)
        .first("value"),
    ).toBe("existing");
  });
  it("coalescing an ordinary delete then drop preserves the original last-write contract, not a false pin refusal", async () => {
    const f = fixture(),
      store = new D1KvStore(env.DB);
    await store.put(f.grant, "existing");
    await Promise.all([store.delete(f.grant), store.drop(f.grant)]);
    expect(
      await env.DB.prepare("select key from oauth_kv where key=?")
        .bind(f.grant)
        .first("key"),
    ).toBeNull();
  });
  it("a pin installed after a cached absence still prevents the original delete from starting", async () => {
    const f = fixture(),
      store = new D1KvStore(env.DB);
    await store.put(f.grant, "existing");
    expect(await store.get(f.grant)).toBe("existing");
    await pin(f);
    await expect(store.delete(f.grant)).rejects.toThrow(
      "oauth_refresh_delete_not_started",
    );
    expect(
      await env.DB.prepare("select value from oauth_kv where key=?")
        .bind(f.grant)
        .first("value"),
    ).toBe("existing");
  });
  it("an outcome-shaped descriptor cannot bypass a retained pin without the exact durable actor and executing effect", async () => {
    const f = fixture(),
      store = new D1KvStore(env.DB),
      owner = newId();
    await store.put(f.grant, "existing");
    await pin(f);
    await expect(
      store.delete(f.grant, {
        family: "sdk",
        owner,
        effectId: `oauth:writer-effect:${owner}:0000000000000000`,
        root: { key: `oauth:writer:${owner}`, value: "{}" },
        effect: "{}",
      }),
    ).rejects.toThrow("oauth_refresh_delete_not_started");
    expect(
      await env.DB.prepare("select value from oauth_kv where key=?")
        .bind(f.grant)
        .first("value"),
    ).toBe("existing");
  });
  it("only a post-drain negative fence with a closed release witness is retired by the original cold47 inventory", async (context) => {
    const f = fixture();
    await pin(f, true);
    const invoke = async () => {
      await env.DB.prepare(
        "insert into settings(key,value) values ('oauth:receipt-maintenance:writer-recovery-cursor',?) on conflict(key) do update set value=excluded.value",
      )
        .bind(f.pin.slice(0, -1))
        .run();
      const budget = maintenanceBudget(env.DB, 47);
      const result = await withMaintenanceBudget(budget, () =>
        recoverSettledOAuthWriter({ ...env, OAUTH_STORE: "kv" }),
      );
      expect(result.admitted).toBe(true);
      if (!result.admitted) throw new Error("ordinary cold recovery refused");
      expect(result.value.error).toBeUndefined();
      expect(budget.census.rejected).toBe(0);
      expect(budget.census.statements).toBeLessThanOrEqual(47);
      expect(budget.held).toBe(0);
      await context.annotate(
        JSON.stringify({
          outcome: result.value.outcome,
          census: budget.census,
        }),
        "physical-sql-census",
      );
      return result.value;
    };
    expect((await invoke()).outcome).toBe("retained-physical-fence");
    expect(
      await env.DB.prepare("select key from settings where key=?")
        .bind(f.pin)
        .first("key"),
    ).toBe(f.pin);
    await pin(f, true, { releaseAfter: 0 });
    const raw = await env.DB.prepare("select value from settings where key=?")
      .bind(f.pin)
      .first<string>("value");
    expect(parseRefreshPin(raw as string, f.pin).releaseAfter).toBe(0);
    expect((await invoke()).outcome).toBe("negative-fence-retired");
    expect(
      await env.DB.prepare("select key from settings where key=?")
        .bind(f.pin)
        .first("key"),
    ).toBeNull();
    // A malformed extra field or a timer on an unrevoked owner never becomes
    // positive drain evidence, even if the timestamp is in the past.
    await pin(f, false, { releaseAfter: 0 });
    const invalid = await env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(f.pin)
      .first<string>("value");
    expect(() => parseRefreshPin(invalid as string, f.pin)).toThrow();
  });
  it.each(["kv", "dual", "d1"])(
    "%s sweep retains pinned expired rows and old fences without changing its query bound",
    async (mode) => {
      const f = fixture();
      await pin(f, true);
      for (const key of [f.grant, f.token, f.rotation]) {
        await env.DB.prepare(
          "insert into oauth_kv(key,value,expires_at,metadata) values (?,'',-1,null)",
        )
          .bind(key)
          .run();
      }
      const ordinary = "token:" + newId() + ":" + newId() + ":" + newId();
      await env.DB.prepare(
        "insert into oauth_kv(key,value,expires_at,metadata) values (?,'',1,null)",
      )
        .bind(ordinary)
        .run();
      await sweepOAuthStore({ ...env, OAUTH_STORE: mode }, Date.now(), 1);
      for (const key of [f.grant, f.token, f.rotation])
        expect(
          await env.DB.prepare("select key from oauth_kv where key=?")
            .bind(key)
            .first("key"),
        ).toBe(key);
      expect(
        await env.DB.prepare("select key from oauth_kv where key=?")
          .bind(ordinary)
          .first("key"),
      ).toBeNull();
      expect(
        await env.DB.prepare("select key from settings where key=?")
          .bind(f.pin)
          .first("key"),
      ).toBe(f.pin);
    },
  );
});
