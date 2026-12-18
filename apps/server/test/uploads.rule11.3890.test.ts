import { env } from "cloudflare:workers";
import { type Member, newId, R } from "@oa/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { artifacts, users } from "../src/db/schema.js";
import { ApiError } from "../src/http/errors.js";
import { createUpload } from "../src/services/uploads.js";
import { getUser } from "../src/services/users.js";
import {
  cachePlan,
  clearBilling,
  fakeBilling,
  H,
  send,
} from "./billing-helpers.js";
import { api, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";
import { pinMiddayUtc } from "./midday.js";

// #3890: an upload reservation answers alike for a missing id and a page the
// caller cannot read (rule 11), for capped callers and the unpaid Solo lock;
// the caller's own reserved id and readable page behave as before.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string };
let guest: { cookie: string; userId: string };
let stranger: { cookie: string; userId: string };
let hidden: string;
let own: string;

beforeAll(async () => {
  owner = await login(`u3890-own-${tag}@x.com`);
  guest = await login(`u3890-gst-${tag}@x.com`);
  // A restricted member: capped (reads only) and able to connect an agent.
  await getDb(env)
    .update(users)
    .set({ restrictedManual: 1 })
    .where(eq(users.id, guest.userId));
  stranger = await login(`u3890-str-${tag}@x.com`);
  const now = Date.now();
  const mk = async (ownerId: string) => {
    const id = newId();
    await getDb(env).insert(artifacts).values({
      id,
      ownerId,
      spaceId: ownerId,
      title: "t",
      format: "html",
      visibility: "private",
      createdAt: now,
      updatedAt: now,
    });
    return id;
  };
  hidden = await mk(owner.userId);
  own = await mk(guest.userId);
});

const body = (artifactId: string) => ({ path: "a.bin", size: 3, artifactId });

describe("create upload: a missing id and an unreadable page answer alike", () => {
  it("REST, restricted member: same status and body", async () => {
    const miss = await api(app, R.uploads, guest.cookie, {
      method: "POST",
      body: body(newId()),
    });
    const hide = await api(app, R.uploads, guest.cookie, {
      method: "POST",
      body: body(hidden),
    });
    expect(miss.status).toBe(404);
    expect({ status: hide.status, body: await hide.json() }).toEqual({
      status: miss.status,
      body: await miss.json(),
    });
  });

  describe("unpaid Solo (view-only lock)", () => {
    const { props } = fakeBilling();
    beforeAll(async () => {
      pinMiddayUtc();
      await clearBilling();
      await cachePlan(
        {
          tier: "solo",
          status: "lapsed",
          trialEndsAt: 1,
          graceUntil: null,
          version: 2,
        },
        Date.now(),
      );
    });
    afterAll(async () => {
      vi.useRealTimers();
      await clearBilling();
    });

    it("REST: same status and body", async () => {
      const miss = await send(props, R.uploads, stranger.cookie, {
        method: "POST",
        body: body(newId()),
      });
      const hide = await send(props, R.uploads, stranger.cookie, {
        method: "POST",
        body: body(hidden),
      });
      expect({ status: hide.status, body: await hide.json() }).toEqual({
        status: miss.status,
        body: await miss.json(),
      });
    });

    it("MCP: same error", async () => {
      const c = await connect(
        (await createPat(env, stranger.userId, "s")).token,
        { env: H, props },
      );
      try {
        const miss = await tool(c, "create_upload", body(newId()));
        const hide = await tool(c, "create_upload", body(hidden));
        expect(miss.isError).toBe(true);
        expect(hide).toEqual(miss);
      } finally {
        await close(c);
      }
    });

    it("service: same ApiError", async () => {
      const m = (await getUser(env, stranger.userId)) as Member;
      const err = async (id: string) =>
        createUpload(env, m, { path: "a.bin", size: 3, artifactId: id }).then(
          () => null,
          (e) => (e instanceof ApiError ? [e.code, e.message] : e),
        );
      expect(await err(newId())).toEqual(["not_found", "Not found"]);
      expect(await err(hidden)).toEqual(["not_found", "Not found"]);
    });
  });

  it("the caller's own readable page still takes an upload; their reserved id still reserves", async () => {
    const r = await api(app, R.uploads, guest.cookie, {
      method: "POST",
      body: body(own),
    });
    // A restricted member cannot upload into a page (reads only): a plain 404, as
    // authorize() has always answered for them.
    expect([r.status]).toEqual([404]);
    const ok = await api(app, R.uploads, owner.cookie, {
      method: "POST",
      body: body(hidden),
    });
    expect(ok.status).toBe(201);
    const reserve = await api(app, R.uploads, owner.cookie, {
      method: "POST",
      body: { path: "a.bin", size: 3 },
    });
    const { artifactId } = (await reserve.json()) as { artifactId: string };
    const again = await api(app, R.uploads, owner.cookie, {
      method: "POST",
      body: body(artifactId),
    });
    expect(again.status).toBe(201);
  });
});
