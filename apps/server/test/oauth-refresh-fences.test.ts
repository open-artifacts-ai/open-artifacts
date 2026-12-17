import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  refreshGrantKeySQL,
  refreshPinKeySQL,
} from "../src/mcp/oauth-refresh-fences.js";
import { D1KvStore, sweepOAuthStore } from "../src/mcp/oauth-store.js";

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
