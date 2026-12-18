// #3998 Slice 3a: GET /api/v1/streams, the Settings list of the streams a
// member holds a live write-only key for, each with its hub health. Browser
// session only, 404 while artifacts.streams is off.
import { env } from "cloudflare:workers";
import { R, type StreamListItem, type TokenCreated } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { member } from "./bus/helpers.js";
import { api, fetchAndWait } from "./helpers.js";

const app = createApp();
const ON = { ...env, FLAG_OVERRIDES: "artifacts.streams=true" };
const OFF = { ...env, FLAG_OVERRIDES: "artifacts.streams=false" };

async function mint(cookie: string, streamName: string) {
  const r = await api(
    app,
    R.tokens,
    cookie,
    {
      method: "POST",
      body: { label: `k-${streamName}`, scope: "stream", streamName },
    },
    ON,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as TokenCreated;
}

const list = async (cookie: string, e = ON) => {
  const r = await api(app, R.streams, cookie, {}, e);
  return {
    status: r.status,
    body: r.ok ? ((await r.json()) as StreamListItem[]) : null,
  };
};

describe("GET /api/v1/streams (#3998 S3a)", () => {
  it("is 404 while artifacts.streams is off, even with keys", async () => {
    const m = await member();
    await mint(m.cookie, "metrics");
    expect((await list(m.cookie, OFF)).status).toBe(404);
  });

  it("is an empty list for a member with no stream keys", async () => {
    const m = await member();
    expect(await list(m.cookie)).toEqual({ status: 200, body: [] });
  });

  it("groups live keys per stream with the hub's health, and drops revoked keys", async () => {
    const m = await member();
    await mint(m.cookie, "b-stream");
    await mint(m.cookie, "a-stream");
    const second = await mint(m.cookie, "a-stream");
    const gone = await mint(m.cookie, "c-gone");
    const del = await api(
      app,
      R.token(gone.id),
      m.cookie,
      { method: "DELETE" },
      ON,
    );
    expect(del.status).toBe(204);
    const { status, body } = await list(m.cookie);
    expect(status).toBe(200);
    expect(body?.map((s) => [s.name, s.keys])).toEqual([
      ["a-stream", 2],
      ["b-stream", 1],
    ]);
    // No producer has connected: idle, nothing refused, nobody watching.
    expect(body?.[0]?.health).toMatchObject({
      stream: "a-stream",
      producerConnected: false,
      refusedFrames: 0,
      activeViewers: 0,
    });
    expect(JSON.stringify(body)).not.toContain(second.token);
  });

  it("shows only the caller's own streams", async () => {
    const a = await member();
    const b = await member();
    await mint(a.cookie, "mine-only");
    expect((await list(b.cookie)).body).toEqual([]);
    expect((await list(a.cookie)).body?.map((s) => s.name)).toEqual([
      "mine-only",
    ]);
  });

  it("refuses a PAT and a stream key (browser session only)", async () => {
    const m = await member();
    const key = await mint(m.cookie, "metrics");
    const pat = await createPat(env as never, m.userId, "p");
    const r = await api(app, R.streams, pat.token, {}, ON);
    expect(r.status).toBe(403);
    const sk = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.streams}`, {
        headers: { authorization: `Bearer ${key.token}`, "x-oa-request": "1" },
      }),
      ON,
    );
    expect([403, 404]).toContain(sk.status);
    expect((await sk.clone().text()).includes("metrics")).toBe(false);
  });

  it("is 401 for no one signed in (flag on)", async () => {
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.streams}`, {
        headers: { "x-oa-request": "1" },
      }),
      ON,
    );
    expect(r.status).toBe(401);
  });
});
