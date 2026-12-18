// #3998 Slice 3b: `oa-bus keys create --scope stream`. A machine token only
// opens a pending request; a person approves it in a browser (the machine's
// own user, form CSRF); the CLI claims the key exactly once with its polling
// secret. The machine token never mints access.
import { env } from "cloudflare:workers";
import {
  InboxSchema,
  R,
  type StreamKeyPollResult,
  type StreamKeyRequestCreated,
  SystemAskSchema,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { REQUEST_TTL_MS, RL_KEYS } from "../../src/bus/stream-key-requests.js";
import { fetchAndWait } from "../helpers.js";
import { machine, member } from "./helpers.js";

const app = createApp();
const APP = "http://app.localhost";
const ON = { ...env, FLAG_OVERRIDES: "artifacts.streams=true" };
const OFF = { ...env, FLAG_OVERRIDES: "artifacts.streams=false" };

const call = (
  path: string,
  init: {
    method?: string;
    auth?: string;
    cookie?: string;
    body?: unknown;
    form?: Record<string, string>;
    /** Leave content-length off (chunked or HTTP/2), or send this value. */
    length?: "none" | string;
    headers?: Record<string, string>;
  },
  e: unknown = ON,
) =>
  fetchAndWait(
    app,
    new Request(`${APP}${path}`, {
      method: init.method ?? "POST",
      headers: {
        ...(init.auth ? { authorization: `Bearer ${init.auth}` } : {}),
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        ...(init.form
          ? { "content-type": "application/x-www-form-urlencoded" }
          : {}),
        "x-oa-request": "1",
        ...(init.form && init.length !== "none"
          ? {
              "content-length":
                init.length ??
                String(new URLSearchParams(init.form).toString().length),
            }
          : {}),
        ...init.headers,
      },
      body: init.form
        ? new URLSearchParams(init.form).toString()
        : init.body === undefined
          ? undefined
          : JSON.stringify(init.body),
    }),
    e,
  );

async function setup(stream = "ci-build-logs") {
  const m = await member();
  const mach = await machine("Leo's MacBook", m.userId);
  return { m, mach, stream };
}
const open = async (
  s: { mach: { token: string }; stream: string },
  body: Record<string, unknown> = {},
  e: unknown = ON,
) => {
  const r = await call(
    R.busStreamKeyRequests,
    {
      auth: s.mach.token,
      body: { stream: s.stream, ...body },
    },
    e,
  );
  expect(r.status, await r.clone().text()).toBe(200);
  return (await r.json()) as StreamKeyRequestCreated;
};
const pathOf = (u: string) => new URL(u).pathname;
/** A poll as the CLI makes it, one interval after its last (the pace limit has its own test). */
const poll = async (token: string, pollSecret: string, e: unknown = ON) => {
  await env.DB.prepare(
    "update stream_key_requests set last_poll_at = null",
  ).run();
  return call(R.busStreamKeyPoll, { auth: token, body: { pollSecret } }, e);
};
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1];
const decide = async (
  cookie: string,
  approveUrl: string,
  decision: string,
  extra: Record<string, string> = {},
) => {
  const page = await call(pathOf(approveUrl), { method: "GET", cookie });
  const csrf = csrfOf(await page.text());
  return call(pathOf(approveUrl), {
    cookie,
    form: { csrf: csrf ?? "", decision, ...extra },
  });
};
const keyCount = async (uid: string) =>
  (
    await env.DB.prepare("select count(*) c from stream_keys where user_id = ?")
      .bind(uid)
      .first<{ c: number }>()
  )?.c;

describe("stream key requests (#3998 Slice 3b)", () => {
  it("opens a pending request that mints nothing", async () => {
    const s = await setup();
    const c = await open(s);
    expect(c.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(c.pollSecret.length).toBeGreaterThanOrEqual(40);
    expect(await keyCount(s.m.userId)).toBe(0);
    const r = (await (
      await poll(s.mach.token, c.pollSecret)
    ).json()) as StreamKeyPollResult;
    expect(r).toEqual({ status: "pending" });
    // The server keeps only a hash of the polling secret.
    const row = await env.DB.prepare(
      "select poll_hash, sealed_key from stream_key_requests where user_code = ?",
    )
      .bind(c.userCode)
      .first<{ poll_hash: string; sealed_key: string | null }>();
    expect(row?.poll_hash).not.toBe(c.pollSecret);
    expect(row?.sealed_key).toBeNull();
  });

  it("approve in the browser, then the CLI claims the key exactly once", async () => {
    const s = await setup();
    const c = await open(s, { label: "ci" });
    const page = await call(pathOf(c.approveUrl), {
      method: "GET",
      cookie: s.m.cookie,
    });
    const html = await page.text();
    expect(html).toContain("Approve write-only stream key?");
    expect(html).toContain(c.userCode);
    expect(html).toContain("Blocked:");
    const done = await decide(s.m.cookie, c.approveUrl, "approve", {
      label: "ci box",
    });
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Stream key issued to your terminal");
    // Sealed at rest: not the plaintext token.
    const sealed = await env.DB.prepare(
      "select sealed_key s from stream_key_requests where user_code = ?",
    )
      .bind(c.userCode)
      .first<{ s: string }>();
    expect(sealed?.s).toBeTruthy();
    expect(sealed?.s).not.toContain("oa_pat_");
    const first = (await (
      await poll(s.mach.token, c.pollSecret)
    ).json()) as StreamKeyPollResult;
    if (first.status !== "approved") throw new Error(first.status);
    expect(first.key).toMatch(/^oa_pat_/);
    expect(first.stream).toBe(s.stream);
    // Plaintext never stored; ciphertext erased after the claim.
    const after = await env.DB.prepare(
      "select sealed_key s from stream_key_requests where user_code = ?",
    )
      .bind(c.userCode)
      .first<{ s: string | null }>();
    expect(after?.s).toBeNull();
    const again = await (await poll(s.mach.token, c.pollSecret)).json();
    expect(again).toEqual({ status: "claimed" });
    expect(JSON.stringify(again)).not.toContain(first.key);
    // The key is the approver's label, bound to its stream, in stream_keys.
    const row = await env.DB.prepare(
      "select label, stream_name from stream_keys where user_id = ?",
    )
      .bind(s.m.userId)
      .first<{ label: string; stream_name: string }>();
    expect(row).toEqual({ label: "ci box", stream_name: s.stream });
  });

  it("a machine token alone never gets a key", async () => {
    const s = await setup();
    const c = await open(s);
    for (let i = 0; i < 3; i++) {
      const r = (await (
        await poll(s.mach.token, c.pollSecret)
      ).json()) as StreamKeyPollResult;
      expect(r.status === "pending" || r.status === undefined).toBe(true);
      expect(JSON.stringify(r)).not.toContain("oa_pat_");
    }
    expect(await keyCount(s.m.userId)).toBe(0);
    // A wrong secret is a 404, another machine's token cannot poll it.
    const other = await machine("Other", (await member()).userId);
    expect((await poll(other.token, c.pollSecret)).status).toBe(404);
    expect((await poll(s.mach.token, "x".repeat(43))).status).toBe(404);
  });

  it("polling faster than the interval is told to slow down", async () => {
    const s = await setup();
    const c = await open(s);
    expect((await poll(s.mach.token, c.pollSecret)).status).toBe(200);
    const fast = await call(R.busStreamKeyPoll, {
      auth: s.mach.token,
      body: { pollSecret: c.pollSecret },
    });
    expect(fast.status).toBe(429);
  });

  it("deny ends the request; nothing minted", async () => {
    const s = await setup();
    const c = await open(s);
    const r = await decide(s.m.cookie, c.approveUrl, "deny");
    expect(await r.text()).toContain("Stream key request denied");
    expect(await (await poll(s.mach.token, c.pollSecret)).json()).toEqual({
      status: "denied",
    });
    expect(await keyCount(s.m.userId)).toBe(0);
    // A decided request cannot be approved afterwards: the page shows the
    // outcome with no form, and a replayed POST changes nothing.
    const again = await call(pathOf(c.approveUrl), {
      method: "GET",
      cookie: s.m.cookie,
    });
    const html = await again.text();
    expect(html).toContain("Stream key request denied");
    expect(html).not.toContain('name="csrf"');
    const late = await decide(s.m.cookie, c.approveUrl, "approve");
    expect(late.status).toBe(403);
    expect(await keyCount(s.m.userId)).toBe(0);
  });

  it("a different user cannot view or approve", async () => {
    const s = await setup();
    const c = await open(s);
    const other = await member();
    const g = await call(pathOf(c.approveUrl), {
      method: "GET",
      cookie: other.cookie,
    });
    expect(g.status).toBe(403);
    const p = await call(pathOf(c.approveUrl), {
      cookie: other.cookie,
      form: { csrf: "x", decision: "approve" },
    });
    expect(p.status).toBe(403);
    expect(await keyCount(s.m.userId)).toBe(0);
    expect(await keyCount(other.userId)).toBe(0);
  });

  it("the approve POST needs the form token and a same-site request", async () => {
    const s = await setup();
    const c = await open(s);
    const noCsrf = await call(pathOf(c.approveUrl), {
      cookie: s.m.cookie,
      form: { decision: "approve" },
    });
    expect(noCsrf.status).toBe(403);
    const bad = await call(pathOf(c.approveUrl), {
      cookie: s.m.cookie,
      form: { csrf: "nope", decision: "approve" },
    });
    expect(bad.status).toBe(403);
    const page = await call(pathOf(c.approveUrl), {
      method: "GET",
      cookie: s.m.cookie,
    });
    const cross = await call(pathOf(c.approveUrl), {
      cookie: s.m.cookie,
      form: { csrf: csrfOf(await page.text()) ?? "", decision: "approve" },
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(cross.status).toBe(403);
    expect(await keyCount(s.m.userId)).toBe(0);
  });

  it("the approve POST accepts a missing content-length, refuses a bad or oversize one", async () => {
    const s = await setup();
    const c = await open(s);
    const page = await call(pathOf(c.approveUrl), {
      method: "GET",
      cookie: s.m.cookie,
    });
    const csrf = csrfOf(await page.text()) ?? "";
    const form = { csrf, decision: "approve" };
    for (const length of ["", "abc", "-1", "9999999999", "99999"]) {
      const r = await call(pathOf(c.approveUrl), {
        cookie: s.m.cookie,
        form,
        length,
      });
      expect(r.status, `content-length ${JSON.stringify(length)}`).toBe(400);
    }
    // A body over the cap with no (or a lying) content-length is cut by bytes.
    const big = await call(pathOf(c.approveUrl), {
      cookie: s.m.cookie,
      form: { ...form, label: "x".repeat(20_000) },
      length: "none",
    });
    expect(big.status).toBe(400);
    const lie = await call(pathOf(c.approveUrl), {
      cookie: s.m.cookie,
      form: { ...form, label: "x".repeat(20_000) },
      length: "10",
    });
    expect(lie.status).toBe(400);
    expect(await keyCount(s.m.userId)).toBe(0);
    // No content-length (chunked, HTTP/2): decided normally.
    const ok = await call(pathOf(c.approveUrl), {
      cookie: s.m.cookie,
      form,
      length: "none",
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Stream key issued");
    expect(await keyCount(s.m.userId)).toBe(1);
  });

  it("no session redirects to sign-in; a PAT and a stream key cannot create or approve", async () => {
    const s = await setup();
    const c = await open(s);
    const anon = await call(pathOf(c.approveUrl), { method: "GET" });
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toContain("/auth/login");
    const pat = await createPat(env, s.m.userId, "p", "full");
    const viaPat = await call(R.busStreamKeyRequests, {
      auth: pat.token,
      body: { stream: s.stream },
    });
    expect(viaPat.status).toBe(401);
    const viaPatApprove = await call(pathOf(c.approveUrl), {
      auth: pat.token,
      form: { csrf: "x", decision: "approve" },
    });
    expect([302, 401, 403]).toContain(viaPatApprove.status);
    expect(await keyCount(s.m.userId)).toBe(0);
  });

  it("flag off: every route is 404", async () => {
    const s = await setup();
    const c = await open(s);
    const mk = await call(
      R.busStreamKeyRequests,
      { auth: s.mach.token, body: { stream: s.stream } },
      OFF,
    );
    expect(mk.status).toBe(404);
    expect((await poll(s.mach.token, c.pollSecret, OFF)).status).toBe(404);
    const pg = await call(
      pathOf(c.approveUrl),
      { method: "GET", cookie: s.m.cookie },
      OFF,
    );
    expect(pg.status).toBe(404);
    const dec = await call(
      pathOf(c.approveUrl),
      { cookie: s.m.cookie, form: { csrf: "x", decision: "approve" } },
      OFF,
    );
    expect(dec.status).toBe(404);
  });

  it("rejects a bad stream name and caps pending requests per user", async () => {
    const s = await setup();
    const bad = await call(R.busStreamKeyRequests, {
      auth: s.mach.token,
      body: { stream: "Not A Name!" },
    });
    expect(bad.status).toBe(400);
    for (let i = 0; i < 5; i++) await open(s, { label: `l${i}` });
    const over = await call(R.busStreamKeyRequests, {
      auth: s.mach.token,
      body: { stream: s.stream },
    });
    expect(over.status).toBe(429);
  });

  describe("expiry", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("a pending request lapses after ten minutes", async () => {
      const s = await setup();
      const c = await open(s);
      vi.setSystemTime(Date.now() + REQUEST_TTL_MS + 1000);
      expect(await (await poll(s.mach.token, c.pollSecret)).json()).toEqual({
        status: "expired",
      });
      const page = await call(pathOf(c.approveUrl), {
        method: "GET",
        cookie: s.m.cookie,
      });
      expect(await page.text()).toContain("This stream key request expired");
      expect(await keyCount(s.m.userId)).toBe(0);
    });

    it("an approved request past its window cannot be claimed, even with the row still holding the key", async () => {
      const s = await setup();
      const c = await open(s);
      await decide(s.m.cookie, c.approveUrl, "approve");
      // The row's window closes (the clock is not touched): the claim must not hand the key out.
      await env.DB.prepare(
        "update stream_key_requests set expires_at = ? where user_id = ?",
      )
        .bind(Date.now() - 1, s.m.userId)
        .run();
      const r = (await (
        await poll(s.mach.token, c.pollSecret)
      ).json()) as StreamKeyPollResult;
      expect(r).toEqual({ status: "expired" });
      expect(JSON.stringify(r)).not.toContain("oa_pat_");
    });

    it("an approved key nobody claimed in time is revoked and unclaimable", async () => {
      const s = await setup();
      const c = await open(s);
      await decide(s.m.cookie, c.approveUrl, "approve");
      expect(await keyCount(s.m.userId)).toBe(1);
      vi.setSystemTime(Date.now() + REQUEST_TTL_MS + 1000);
      expect(await (await poll(s.mach.token, c.pollSecret)).json()).toEqual({
        status: "expired",
      });
      const live = await env.DB.prepare(
        "select count(*) c from stream_keys where user_id = ? and revoked_at is null",
      )
        .bind(s.m.userId)
        .first<{ c: number }>();
      expect(live?.c).toBe(0);
      const sealed = await env.DB.prepare(
        "select count(*) c from stream_key_requests where user_id = ? and sealed_key is not null",
      )
        .bind(s.m.userId)
        .first<{ c: number }>();
      expect(sealed?.c).toBe(0);
    });
  });
});

describe("standalone stream key Asks (#4730)", () => {
  const SYSTEM = {
    ...env,
    FLAG_OVERRIDES:
      "artifacts.streams=true,asks.system=true,inbox.search_v2=true",
  };
  const start = async (e: unknown = SYSTEM) => {
    const s = await setup();
    const c = await open(s, {}, e);
    const id = `stream_${pathOf(c.approveUrl).split("/").at(-1)}`;
    const cookie = s.m.cookie;
    const get = (path: string, who = cookie, flags: unknown = SYSTEM) =>
      call(path, { method: "GET", cookie: who }, flags);
    const answer = (body: unknown, who = cookie) =>
      call(R.systemAskAnswer(id), { body, cookie: who }, SYSTEM);
    const inbox = async () =>
      InboxSchema.parse(await (await get(R.meInbox)).json());
    const row = () =>
      env.DB.prepare("select * from ask_effects where id=?").bind(id).first();
    return { s, c, id, cookie, get, answer, inbox, row };
  };

  it("binds without an artifact, accepts exactly one intent and leaves the sealed key for the CLI", async () => {
    const { s, c, id, get, answer, inbox, row } = await start();
    expect(await row()).toMatchObject({
      ask_ref: `system:${id}`,
      kind: "stream_key_mint",
      ask_artifact_id: null,
      actor_id: s.m.userId,
      status: "pending",
    });
    const response = await get(R.systemAsk(id));
    expect(response.status, await response.clone().text()).toBe(200);
    const card = SystemAskSchema.parse(await response.json());
    expect(card).toMatchObject({
      id,
      artifactId: null,
      ask: {
        decider: { id: s.m.userId },
        irreversible: true,
        closed: false,
        options: [{ id: "approve", action: "share" }, { id: "deny" }],
      },
    });
    const page = await inbox();
    expect(page.needsYou).toMatchObject([
      {
        id: `system:${id}`,
        artifact: null,
        systemAsk: card,
        href: pathOf(c.approveUrl),
      },
    ]);
    expect(page.counts.needsYou).toBe(1);
    const body = { optionId: "approve", label: "Build output" };
    const r = await answer(body);
    expect(r.status, await r.clone().text()).toBe(200);
    const result = await r.json();
    expect(result).toMatchObject({
      result: { outcome: "approved" },
      systemAsk: {
        ask: {
          closed: true,
          answer: { optionId: "approve", by: { id: s.m.userId } },
        },
      },
    });
    expect(await (await answer(body)).json()).toEqual(result);
    expect((await answer({ ...body, label: "different" })).status).toBe(409);
    expect((await answer({ optionId: "deny" })).status).toBe(409);
    expect((await inbox()).needsYou).toHaveLength(0);
    expect(await keyCount(s.m.userId)).toBe(1);
    expect(await (await poll(s.mach.token, c.pollSecret)).json()).toMatchObject(
      { status: "approved", key: expect.stringMatching(/^oa_pat_/) },
    );
    expect(await (await poll(s.mach.token, c.pollSecret)).json()).toEqual({
      status: "claimed",
    });
    const surfaces = JSON.stringify([page, result, await row()]);
    for (const secret of [
      c.pollSecret,
      s.mach.token,
      "oa_pat_",
      "sealed_key",
      c.userCode,
    ])
      expect(surfaces).not.toContain(secret);
  });

  it("includes the same standalone item in search, snooze, Later, wake and counts", async () => {
    const { id, cookie, get, inbox, answer } = await start();
    const key = `system:${id}`;
    const me = async () => await (await get(R.me)).json();
    const search = async () =>
      await (await get(`${R.inboxSearch}?scope=needs_you`)).json();
    expect(await search()).toMatchObject({
      items: [{ id: key, systemAsk: { id } }],
    });
    expect(await me()).toMatchObject({
      inbox: { needsYou: 1, openDecisions: 0 },
    });
    const bulk = (action: string) =>
      call(
        R.inboxBulk,
        {
          cookie,
          body: {
            action,
            itemIds: [key, "system:stream_foreign"],
            ...(action === "snooze" ? { until: "hour" } : {}),
          },
        },
        SYSTEM,
      );
    expect(await (await bulk("snooze")).json()).toMatchObject({
      updated: 1,
      skipped: 1,
      updatedIds: [key],
    });
    expect(await inbox()).toMatchObject({ needsYou: [], later: [{ id: key }] });
    expect(await me()).toMatchObject({ inbox: { needsYou: 0 } });
    expect(await (await bulk("unsnooze")).json()).toMatchObject({
      updated: 1,
      skipped: 1,
    });
    expect(
      (
        await call(
          R.meInboxLater(key),
          { cookie, body: { until: "hour" } },
          SYSTEM,
        )
      ).status,
    ).toBe(200);
    await env.DB.prepare("update inbox_later set until=1 where item_id=?")
      .bind(key)
      .run();
    expect(await inbox()).toMatchObject({
      needsYou: [{ id: key, backFromLater: true }],
      later: [],
    });
    expect((await answer({ optionId: "deny" })).status).toBe(200);
    expect(
      (
        await call(
          R.meInboxLater(key),
          { cookie, body: { until: "hour" } },
          SYSTEM,
        )
      ).status,
    ).toBe(404);
  });

  it("adopts a pre-upgrade request once and honors the old approval form", async () => {
    const { c, cookie, id, get, inbox, row, answer } = await start(ON);
    expect(await row()).toBeNull();
    expect((await get(R.systemAsk(id), cookie, ON)).status).toBe(404);
    expect(
      (
        await call(
          R.systemAskAnswer(id),
          { cookie, body: { optionId: "deny" } },
          ON,
        )
      ).status,
    ).toBe(404);
    expect(await (await get(R.meInbox, cookie, ON)).json()).toMatchObject({
      needsYou: [],
    });
    expect((await inbox()).needsYou[0]?.systemAsk?.id).toBe(id);
    expect((await inbox()).counts.needsYou).toBe(1);
    const path = pathOf(c.approveUrl);
    const csrf = csrfOf(await (await get(path)).text()) ?? "";
    expect(
      (
        await call(
          path,
          { cookie, form: { csrf: "bad", decision: "deny" } },
          SYSTEM,
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(path, { cookie, form: { csrf, decision: "deny" } }, SYSTEM))
        .status,
    ).toBe(200);
    expect(await row()).toMatchObject({ status: "cancelled" });
    expect(await (await answer({ optionId: "deny" })).json()).toMatchObject({
      result: { outcome: "denied" },
    });
  });

  it("keeps the decider, kind, target, actor and session server-owned", async () => {
    const { s, id, cookie, get, answer, row } = await start();
    const other = await member();
    expect((await get(R.systemAsk(id), other.cookie)).status).toBe(404);
    // Both embed signals force anonymous access even with the owner's cookie.
    expect((await get(`${R.systemAsk(id)}?embed=1`)).status).toBe(401);
    const embedded = await get(`${R.meInbox}?embed=1`);
    expect(embedded.status).toBe(401);
    expect(await embedded.text()).not.toContain(id);
    const embeddedAnswer = await call(
      R.systemAskAnswer(id),
      {
        cookie,
        headers: { "X-OA-Embed": "1" },
        body: { optionId: "approve" },
      },
      SYSTEM,
    );
    expect(embeddedAnswer.status).toBe(401);
    expect((await answer({ optionId: "approve" }, other.cookie)).status).toBe(
      404,
    );
    const pat = await createPat(env, s.m.userId, "p", "full");
    for (const auth of [pat.token, s.mach.token]) {
      for (const path of [R.systemAsk(id), R.systemAskAnswer(id)]) {
        const res = await call(
          path,
          {
            auth,
            cookie,
            ...(path === R.systemAsk(id)
              ? { method: "GET" }
              : { body: { optionId: "approve" } }),
          },
          SYSTEM,
        );
        expect([401, 403, 404]).toContain(res.status);
      }
    }
    for (const body of [
      { optionId: "yes" },
      { optionId: "approve", actorId: other.userId },
      { optionId: "approve", kind: "bus_reach_link" },
      { optionId: "deny", label: "bad" },
    ])
      expect((await answer(body)).status).toBe(400);
    expect(
      (
        await call(
          R.systemAskAnswer(id),
          {
            cookie,
            body: { optionId: "approve" },
            headers: { origin: "https://other.invalid" },
          },
          SYSTEM,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await get(R.systemAsk(id), cookie, {
          ...env,
          FLAG_OVERRIDES: "asks.system=true,artifacts.streams=false",
        })
      ).status,
    ).toBe(404);
    expect(await row()).toMatchObject({ status: "pending", claim_token: null });
    expect(await keyCount(s.m.userId)).toBe(0);
  });

  it("never executes opposing answers twice, even when submitted together", async () => {
    const { s, answer, row } = await start();
    const answers = await Promise.all([
      answer({ optionId: "approve" }),
      answer({ optionId: "deny" }),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const approved = answers[0]?.status === 200;
    expect(await keyCount(s.m.userId)).toBe(approved ? 1 : 0);
    expect(await row()).toMatchObject({
      claim_token: null,
      status: approved ? "committed" : "cancelled",
    });
  });

  it("uses the browser approval rate limit before claiming the card", async () => {
    const { s, id, cookie, row, answer } = await start();
    const blocked = RL_KEYS.approve + s.m.userId;
    const keys: string[] = [];
    const result = await call(
      R.systemAskAnswer(id),
      { cookie, body: { optionId: "approve" } },
      {
        ...SYSTEM,
        RL_ANON: {
          async limit({ key }: { key: string }) {
            keys.push(key);
            return { success: key !== blocked };
          },
        },
      },
    );
    expect(keys).toContain(blocked);
    expect(result.status).toBe(429);
    expect(await row()).toMatchObject({ status: "pending", claim_token: null });
    expect(await keyCount(s.m.userId)).toBe(0);
    expect((await answer({ optionId: "deny" })).status).toBe(200);
  });

  it("refuses an edited or expired binding and an unexpired claim without minting", async () => {
    const { s, id, answer, row } = await start();
    const update = (set: string) =>
      env.DB.prepare(`update ask_effects set ${set} where id=?`).bind(id).run();
    await update("require_unedited=0");
    expect((await answer({ optionId: "approve" })).status).toBe(409);
    await update(
      "require_unedited=1,claim_token='other',claim_until=9000000000000",
    );
    expect((await answer({ optionId: "approve" })).status).toBe(409);
    await update("claim_until=1,expires_at=1");
    expect((await answer({ optionId: "approve" })).status).toBe(409);
    expect(await row()).toMatchObject({ status: "expired", result_json: null });
    expect(await keyCount(s.m.userId)).toBe(0);
  });
});
