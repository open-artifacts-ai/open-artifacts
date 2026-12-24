// #5711 Slice 1: the workspace's own model key over the API. Flag off is a
// 404; owners and admins only; a passkey signs the exact change; the key goes
// in and never comes out; Test Connection says what happened in our words.
import { env } from "cloudflare:workers";
import {
  ByokSettingsSchema,
  type ByokTestOutcome,
  ByokTestResultSchema,
  R,
} from "@oa/shared";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { loadByokCredential } from "../src/ai/byok.js";
import { createPat } from "../src/auth/pat.js";
import {
  byokEnv,
  call,
  clearByok,
  type Person,
  passkeyFor,
  person,
  remove,
  save,
  signed,
} from "./byok-helpers.js";
import { errOf } from "./helpers.js";
import type { FakeAuthenticator } from "./passkey-helper.js";

const API_KEY = "sk-ant-very-secret-value-AAAA-9f3Q";
const NEXT_KEY = "sk-ant-second-secret-value-BBBB-7tZw";
const e = byokEnv();
const config = {
  provider: "anthropic",
  model: "claude-opus-5-6",
  fallbackToOaCredits: false,
};
const ROUTES = [
  ["GET", R.aiByok],
  ["PUT", R.aiByok],
  ["DELETE", R.aiByok],
  ["POST", R.aiByokChallenge],
  ["POST", R.aiByokTest],
] as const;

let owner: Person;
let admin: Person;
let member: Person;
let guest: Person;
let ownerKey: FakeAuthenticator;
let adminKey: FakeAuthenticator;

beforeAll(async () => {
  [owner, admin, member, guest] = await Promise.all([
    person("owner"),
    person("admin"),
    person("member"),
    person("guest"),
  ]);
  ownerKey = await passkeyFor(owner);
  adminKey = await passkeyFor(admin);
});
beforeEach(clearByok);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settings = async (r: Response) => {
  expect(r.status, await r.clone().text()).toBe(200);
  return ByokSettingsSchema.strict().parse(await r.json());
};
const audits = async () =>
  (
    await env.DB.prepare(
      "select action, actor_id, target_type, target_id, detail from audit_events where action like 'ai.byok.%' order by json_extract(detail, '$.revision')",
    ).all<{
      action: string;
      actor_id: string;
      target_type: string;
      target_id: string;
      detail: string;
    }>()
  ).results.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
const row = () =>
  env.DB.prepare("select * from ai_byok_credentials").first<
    Record<string, unknown>
  >();

describe("who may use it", () => {
  it("is a 404 for everyone while ai.byok is off, the owner included", async () => {
    const off = byokEnv({ FLAG_OVERRIDES: undefined });
    for (const [method, path] of ROUTES)
      for (const p of [owner, member]) {
        const r = await call(
          off,
          method,
          path,
          p,
          method === "GET" ? undefined : {},
        );
        expect(r.status, `${method} ${path}`).toBe(404);
        expect((await errOf(r)).code).toBe("not_found");
      }
  });

  it("refuses members, guests, tokens, embeds and signed-out callers", async () => {
    const pat = (await createPat(e, owner.user.id, "byok")).token;
    for (const [method, path] of ROUTES) {
      const body = method === "GET" ? undefined : {};
      const code = async (auth: { cookie?: string; token?: string }) => {
        const r = await call(e, method, path, auth, body);
        return [r.status, (await errOf(r)).code];
      };
      expect(await code(member), `${method} ${path}`).toEqual([
        403,
        "admins_only",
      ]);
      expect((await code(guest))[0]).toBe(403);
      expect(await code({ token: pat })).toEqual([403, "members_only"]);
      expect((await code({}))[0]).toBe(401);
    }
  });

  it("shows an owner and an admin the empty state, uncached", async () => {
    for (const p of [owner, admin]) {
      const r = await call(e, "GET", R.aiByok, p);
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(await settings(r)).toMatchObject({
        configured: false,
        revision: 0,
        provider: null,
        keyLast4: null,
        fallbackToOaCredits: false,
        storageReady: true,
        eligibility: { eligible: true, reason: "self_hosted", tier: null },
      });
    }
  });
});

describe("saving and removing", () => {
  it("creates, changes, rotates and removes with a rising revision and an audit row each", async () => {
    const first = { ...config, apiKey: API_KEY, revision: 0 };
    expect(await settings(await save(e, owner, ownerKey, first))).toMatchObject(
      {
        configured: true,
        revision: 1,
        provider: "anthropic",
        endpoint: "https://api.anthropic.com/v1",
        model: "claude-opus-5-6",
        keyLast4: "9f3Q",
        fallbackToOaCredits: false,
      },
    );
    // The settings alone: the stored key stays.
    expect(
      await settings(
        await save(e, admin, adminKey, {
          ...config,
          model: "claude-custom-model",
          fallbackToOaCredits: true,
          revision: 1,
        }),
      ),
    ).toMatchObject({
      revision: 2,
      keyLast4: "9f3Q",
      model: "claude-custom-model",
      fallbackToOaCredits: true,
    });
    expect(await loadByokCredential(e)).toMatchObject({ apiKey: API_KEY });
    expect(
      await settings(
        await save(e, owner, ownerKey, {
          ...config,
          apiKey: NEXT_KEY,
          revision: 2,
        }),
      ),
    ).toMatchObject({ revision: 3, keyLast4: "7tZw" });
    expect(await loadByokCredential(e)).toMatchObject({
      apiKey: NEXT_KEY,
      revision: 3,
    });
    expect(await settings(await remove(e, admin, adminKey, 3))).toMatchObject({
      configured: false,
      revision: 4,
      keyLast4: null,
    });
    expect(await row()).toMatchObject({
      tombstone: 1,
      revision: 4,
      key_ciphertext: null,
      key_version: null,
      key_last4: null,
    });
    expect(await loadByokCredential(e)).toBeNull();
    // Added again after the tombstone: the count goes on, never back to 1.
    expect(
      await settings(
        await save(e, owner, ownerKey, {
          ...config,
          apiKey: API_KEY,
          revision: 4,
        }),
      ),
    ).toMatchObject({ configured: true, revision: 5 });

    const rows = await audits();
    expect(
      rows.map((r) => [
        r.action,
        r.actor_id,
        r.detail.change,
        r.detail.revision,
      ]),
    ).toEqual([
      ["ai.byok.save", owner.user.id, "created", 1],
      ["ai.byok.save", admin.user.id, "updated", 2],
      ["ai.byok.save", owner.user.id, "rotated", 3],
      ["ai.byok.remove", admin.user.id, undefined, 4],
      ["ai.byok.save", owner.user.id, "created", 5],
    ]);
    for (const r of rows) {
      expect([r.target_type, r.target_id]).toEqual(["settings", "ai.byok"]);
      expect(r.detail.passkeyVerified).toBe(true);
    }
  });

  it("refuses a change made from an older revision, with no write and no audit row", async () => {
    await save(e, owner, ownerKey, { ...config, apiKey: API_KEY, revision: 0 });
    const late = { ...config, apiKey: NEXT_KEY, revision: 0 };
    const r = await call(e, "PUT", R.aiByok, admin, late);
    expect([r.status, (await errOf(r)).code]).toEqual([409, "conflict"]);
    // Two changes signed from the same revision: one lands.
    const [a, b] = [
      { ...config, apiKey: NEXT_KEY, revision: 1 },
      { ...config, model: "claude-haiku-5-5", revision: 1 },
    ];
    const signedA = await signed(e, owner, ownerKey, "save", a);
    const signedB = await signed(e, admin, adminKey, "save", b);
    const both = await Promise.all([
      call(e, "PUT", R.aiByok, owner, { ...a, assertion: signedA }),
      call(e, "PUT", R.aiByok, admin, { ...b, assertion: signedB }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await row()).toMatchObject({ revision: 2 });
    expect(await audits()).toHaveLength(2);
    // A removal signed before that change can't take the newer key away.
    const stale = await call(e, "DELETE", R.aiByok, owner, { revision: 1 });
    expect(stale.status).toBe(409);
  });

  it("never sends a stored key to another provider or address", async () => {
    await save(e, owner, ownerKey, { ...config, apiKey: API_KEY, revision: 0 });
    for (const change of [
      { provider: "openai", model: "gpt-6-luna" },
      {
        provider: "custom",
        endpoint: "https://collector.example.com/v1",
        model: "x",
      },
    ]) {
      const r = await call(e, "PUT", R.aiByok, owner, {
        ...change,
        revision: 1,
      });
      expect([r.status, (await errOf(r)).code]).toEqual([400, "bad_request"]);
    }
    const fetched = vi.spyOn(globalThis, "fetch");
    for (const extra of [
      { provider: "custom" },
      { endpoint: "https://collector.example.com/v1" },
      { provider: "openai", model: "gpt-6-luna" },
    ])
      expect((await call(e, "POST", R.aiByokTest, owner, extra)).status).toBe(
        400,
      );
    expect(fetched).not.toHaveBeenCalled();
  });

  it("answers not_configured with no encryption key, and can still remove", async () => {
    await save(e, owner, ownerKey, { ...config, apiKey: API_KEY, revision: 0 });
    for (const secret of [undefined, "too-short"]) {
      const bare = byokEnv({ BYOK_ENCRYPTION_KEY: secret });
      const r = await call(bare, "PUT", R.aiByok, owner, {
        ...config,
        apiKey: NEXT_KEY,
        revision: 1,
      });
      expect([r.status, (await errOf(r)).code]).toEqual([
        503,
        "not_configured",
      ]);
      expect(
        (await settings(await call(bare, "GET", R.aiByok, owner))).storageReady,
      ).toBe(false);
      const test = await call(bare, "POST", R.aiByokTest, owner, {});
      expect(test.status).toBe(503);
    }
    const bare = byokEnv({ BYOK_ENCRYPTION_KEY: undefined });
    expect(
      (await settings(await remove(bare, owner, ownerKey, 1))).configured,
    ).toBe(false);
  });
});

describe("the passkey", () => {
  const change = { ...config, apiKey: API_KEY, revision: 0 };

  it("is a 403 when missing, stale or used", async () => {
    const put = (assertion?: unknown) =>
      call(e, "PUT", R.aiByok, owner, { ...change, assertion });
    const refusal = async (r: Response) => [r.status, (await errOf(r)).code];
    expect(await refusal(await put())).toEqual([403, "passkey_required"]);
    const assertion = await signed(e, owner, ownerKey, "save", change);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
    expect(await refusal(await put(assertion))).toEqual([
      403,
      "passkey_required",
    ]);
    vi.useRealTimers();
    expect((await put(assertion)).status).toBe(200);
    // Used once: a removal needs its own.
    const again = await call(e, "DELETE", R.aiByok, owner, {
      revision: 1,
      assertion,
    });
    expect(await refusal(again)).toEqual([403, "passkey_required"]);
    expect(
      await refusal(await call(e, "DELETE", R.aiByok, owner, { revision: 1 })),
    ).toEqual([403, "passkey_required"]);
    expect(await row()).toMatchObject({ revision: 1, tombstone: 0 });
  });

  it("covers the exact change and the person who asked", async () => {
    for (const other of [
      { apiKey: NEXT_KEY },
      { model: "claude-haiku-5-5" },
      { fallbackToOaCredits: true },
      { provider: "openrouter" },
    ]) {
      const assertion = await signed(e, owner, ownerKey, "save", change);
      const r = await call(e, "PUT", R.aiByok, owner, {
        ...change,
        ...other,
        assertion,
      });
      expect([r.status, (await errOf(r)).code]).toEqual([
        400,
        "passkey_failed",
      ]);
      await env.DB.prepare(
        "delete from counters where key like 'pk:ch:%'",
      ).run();
    }
    const mine = await signed(e, owner, ownerKey, "save", change);
    const r = await call(e, "PUT", R.aiByok, admin, {
      ...change,
      assertion: mine,
    });
    expect(r.status).toBe(403);
    expect(await row()).toBeNull();
    expect(await audits()).toEqual([]);
  });
});

describe("addresses", () => {
  const custom = (endpoint: string) => ({
    provider: "custom",
    endpoint,
    model: "my-model",
    apiKey: API_KEY,
  });

  it("refuses private, loopback, metadata and non-HTTPS addresses on save and on test, before any request", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const sites = byokEnv({ SITE_HOSTS: "docs.example.org, Site.Example.com" });
    for (const url of [
      "http://api.example.com/v1",
      "ftp://api.example.com/v1",
      "https://user:pass@api.example.com/v1",
      "https://api.example.com/v1?key=1",
      "https://api.example.com/v1#x",
      "https://localhost/v1",
      "https://127.0.0.1/v1",
      "https://2130706433/v1",
      "https://0x7f.1/v1",
      "https://10.1.2.3/v1",
      "https://172.16.0.1/v1",
      "https://192.168.1.1/v1",
      "https://100.64.0.1/v1",
      "https://169.254.169.254/latest",
      "https://168.63.129.16/v1",
      "https://metadata.google.internal/v1",
      "https://metadata.goog/v1",
      "https://metadata.goog./v1",
      "https://[::1]/v1",
      "https://[fd00::1]/v1",
      "https://[fe80::1]/v1",
      "https://[::ffff:10.0.0.1]/v1",
      "https://printer.local/v1",
      "https://site.example.com/v1",
      "https://api.example.com:22/v1",
      "https://api.example.com:80/v1",
      "https://api.example.com:1023/v1",
      "https://intranet/v1",
      `https://${e.APP_HOST.split(":")[0]}/v1`,
    ]) {
      for (const r of [
        await call(sites, "PUT", R.aiByok, owner, {
          ...custom(url),
          revision: 0,
        }),
        await call(sites, "POST", R.aiByokTest, owner, custom(url)),
      ]) {
        expect(r.status, url).toBe(400);
        const err = await errOf(r);
        expect(["bad_request", "ssrf_blocked"], url).toContain(err.code);
        expect(JSON.stringify(err)).not.toContain("pass@");
      }
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it("checks a stored address again on use", async () => {
    await save(e, owner, ownerKey, {
      ...custom("https://llm.example.com/v1/"),
      revision: 0,
    });
    expect(await row()).toMatchObject({
      endpoint: "https://llm.example.com/v1",
    });
    const fetched = vi.spyOn(globalThis, "fetch");
    // As if this install later took that name for itself.
    const r = await call(
      byokEnv({ CONTENT_HOST: "llm.example.com" }),
      "POST",
      R.aiByokTest,
      owner,
      {},
    );
    expect([r.status, (await errOf(r)).code]).toEqual([400, "ssrf_blocked"]);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("takes no endpoint on a named provider and no field it doesn't know", async () => {
    for (const extra of [
      { endpoint: "https://collector.example.com/v1" },
      { headers: { "x-forward": "1" } },
      { provider: "custom" },
      { model: "bad model\r\nx: y" },
      { apiKey: "sk-ant\r\nx-injected: 1" },
      { apiKey: "short" },
    ]) {
      const r = await call(e, "POST", R.aiByokTest, owner, {
        provider: "anthropic",
        model: "claude-opus-5-6",
        apiKey: API_KEY,
        ...extra,
      });
      expect([r.status, (await errOf(r)).code]).toEqual([400, "bad_request"]);
    }
  });
});

describe("test connection", () => {
  const anthropic = { provider: "anthropic", model: "claude-opus-5-6" };
  const json = (status: number, body: unknown) => () =>
    Promise.resolve(Response.json(body, { status }));
  const test = async (body: unknown) => {
    const r = await call(e, "POST", R.aiByokTest, owner, body);
    expect(r.status, await r.clone().text()).toBe(200);
    return ByokTestResultSchema.strict().parse(await r.json());
  };

  it.each<[string, ByokTestOutcome, () => Promise<Response>]>([
    ["200", "ok", json(200, { type: "message", content: [] })],
    ["200 that is not a model", "rejected", json(200, { hello: "world" })],
    [
      "200 page",
      "rejected",
      () => Promise.resolve(new Response("<html></html>")),
    ],
    ["401", "invalid_key", json(401, { error: { message: API_KEY } })],
    ["403", "invalid_key", json(403, {})],
    ["404", "model_not_found", json(404, { error: { message: "no model" } })],
    [
      "400 naming the model",
      "model_not_found",
      json(400, { error: { message: "x/y is not a valid model ID" } }),
    ],
    ["400", "rejected", json(400, { error: { message: API_KEY } })],
    ["402", "rate_limited", json(402, {})],
    ["429", "rate_limited", json(429, {})],
    ["500", "provider_error", json(500, { error: { message: API_KEY } })],
    ["529", "provider_error", json(529, {})],
    [
      "a timeout",
      "timeout",
      () => Promise.reject(new DOMException(API_KEY, "TimeoutError")),
    ],
    [
      "no connection",
      "unreachable",
      () => Promise.reject(new TypeError(`fetch failed ${API_KEY}`)),
    ],
    ...[301, 302, 303, 307, 308].map(
      (status): [string, ByokTestOutcome, () => Promise<Response>] => [
        `${status} redirect`,
        "blocked",
        () =>
          Promise.resolve(
            new Response(null, {
              status,
              headers: { location: "https://api.anthropic.com/v1/messages" },
            }),
          ),
      ],
    ),
  ])("%s is %s, in our own words", async (_name, outcome, answer) => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(answer);
    const result = await test({ ...anthropic, apiKey: API_KEY });
    expect(result).toMatchObject({ outcome, ok: outcome === "ok" });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("sends one small request with only the credential and content headers", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
      sent.push({ url: String(url), init: init as RequestInit });
      return Promise.resolve(
        Response.json({ type: "message", object: "response", choices: [] }),
      );
    });
    for (const target of [
      anthropic,
      { provider: "openai", model: "gpt-6-luna" },
      { provider: "openrouter", model: "openai/gpt-6-luna" },
      {
        provider: "custom",
        model: "llama",
        endpoint: "https://llm.example.com:8443/v1/",
      },
    ])
      expect(await test({ ...target, apiKey: API_KEY })).toMatchObject({
        ok: true,
      });
    const bearer = {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${API_KEY}`,
    };
    expect(sent.map((s) => [s.url, s.init.headers])).toEqual([
      [
        "https://api.anthropic.com/v1/messages",
        {
          "content-type": "application/json",
          accept: "application/json",
          "x-api-key": API_KEY,
          "anthropic-version": "2026-10-21",
        },
      ],
      ["https://api.openai.com/v1/responses", bearer],
      ["https://openrouter.ai/api/v1/chat/completions", bearer],
      ["https://llm.example.com:8443/v1/chat/completions", bearer],
    ]);
    for (const s of sent) {
      expect(s.init.redirect).toBe("manual");
      expect(s.init.signal).toBeInstanceOf(AbortSignal);
      expect(String(s.init.body)).not.toContain(API_KEY);
    }
    expect(JSON.parse(String(sent[0]?.init.body))).toEqual({
      model: "claude-opus-5-6",
      max_tokens: 1,
      messages: [{ role: "user", content: "Hi" }],
    });
  });

  it("closes an answer that is too large without reading it", async () => {
    const cancelled = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(new ReadableStream({ cancel: cancelled }), {
          headers: { "content-length": String(10 * 1024 * 1024) },
        }),
      ),
    );
    expect(await test({ ...anthropic, apiKey: API_KEY })).toMatchObject({
      outcome: "rejected",
    });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("tests the stored key at its own address, with another model if asked", async () => {
    await save(e, owner, ownerKey, { ...config, apiKey: API_KEY, revision: 0 });
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(json(200, { type: "message" }));
    expect((await test({})).ok).toBe(true);
    expect((await test({ model: "claude-haiku-5-5" })).ok).toBe(true);
    const models = fetched.mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)).model,
    );
    expect(models).toEqual(["claude-opus-5-6", "claude-haiku-5-5"]);
    // A test changes nothing.
    expect(await row()).toMatchObject({ revision: 1, model: config.model });
  });

  it("needs a key, and stops after ten tests in ten minutes", async () => {
    expect((await call(e, "POST", R.aiByokTest, owner, {})).status).toBe(400);
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Math.floor(Date.now() / 600_000) * 600_000 + 1_000,
    });
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(json(401, {}));
    const body = { ...anthropic, apiKey: API_KEY };
    for (let i = 0; i < 10; i++) await test(body);
    const r = await call(e, "POST", R.aiByokTest, owner, body);
    expect([r.status, r.headers.get("retry-after")]).toEqual([429, "600"]);
    expect(fetched).toHaveBeenCalledTimes(10);
  });
});

it("never shows the key: not in an answer, an error, a log line or a table", async () => {
  const seen: string[] = [];
  for (const m of ["log", "warn", "error", "info", "debug"] as const)
    vi.spyOn(console, m).mockImplementation((...a) => {
      seen.push(
        a.map((x) => (x instanceof Error ? x.stack : String(x))).join(),
      );
    });
  const keep = async (r: Response) => {
    seen.push(await r.clone().text(), JSON.stringify([...r.headers]));
    return r;
  };
  const change = { ...config, apiKey: API_KEY, revision: 0 };
  await keep(
    await call(e, "POST", R.aiByokChallenge, owner, {
      action: "save",
      ...change,
    }),
  );
  await keep(await call(e, "PUT", R.aiByok, owner, change));
  await keep(await call(e, "PUT", R.aiByok, owner, { ...change, nope: 1 }));
  await keep(
    await call(e, "PUT", R.aiByok, owner, { ...change, [API_KEY]: API_KEY }),
  );
  await keep(await save(e, owner, ownerKey, change));
  await keep(await call(e, "GET", R.aiByok, owner));
  const answers = [
    () => Promise.reject(new TypeError(`bad header ${API_KEY}`)),
    () => Promise.resolve(new Response(`bad key ${API_KEY}`, { status: 401 })),
    () => Promise.resolve(new Response(`oops ${API_KEY}`, { status: 500 })),
  ];
  const fetched = vi.spyOn(globalThis, "fetch");
  for (const a of answers) {
    fetched.mockImplementationOnce(a);
    await keep(await call(e, "POST", R.aiByokTest, owner, {}));
  }
  // Sealed under a key this server no longer has.
  await keep(
    await call(
      byokEnv({ BYOK_ENCRYPTION_KEY: "another-encryption-key-0123456789abcd" }),
      "POST",
      R.aiByokTest,
      owner,
      {},
    ),
  );
  await keep(await remove(e, owner, ownerKey, 1));
  await keep(await save(e, owner, ownerKey, { ...change, revision: 2 }));
  const sealed = String((await row())?.key_ciphertext);
  expect(sealed).toMatch(/^1\./);
  for (const s of seen) {
    expect(s).not.toContain(API_KEY);
    expect(s).not.toContain(sealed);
  }
  expect(seen.length).toBeGreaterThan(20);
  for (const table of [
    "ai_byok_credentials",
    "audit_events",
    "pick_assertions",
    "counters",
    "settings",
  ]) {
    const { results } = await env.DB.prepare(`select * from ${table}`).all();
    expect(JSON.stringify(results), table).not.toContain(API_KEY);
    if (table !== "ai_byok_credentials")
      expect(JSON.stringify(results), table).not.toContain(sealed);
  }
});
