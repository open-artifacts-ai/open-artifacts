// #3619: a guest viewer's GET R.artifact names the person who shared the page
// with them (`sharedBy`), so the guest bar can say "Shared by {name} · You're a
// guest". Everyone else gets no such field: a member sees the page through the
// team, and a guest who reached it another way was not shared with.
import { env } from "cloudflare:workers";
import { R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { direct, uniq } from "./auth-helpers.js";
import { login } from "./helpers.js";

const app = createApp();
/** The sharer's display name: what the guest bar should say. */
const SHARER = "Ada Lovelace";
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const SESSION = sessionCookieName(env);

const call = (e: Env, path: string, cookie?: string) =>
  app.fetch(
    new Request(`http://app.localhost${path}`, {
      headers: {
        "x-oa-request": "1",
        ...(cookie ? { cookie } : {}),
      },
    }),
    e,
    ctx,
  );

/** An artifact published by a fresh owner, shared with `email` at `role`. */
async function shared(
  email: string | null,
  role: "viewer" | "editor" = "editor",
): Promise<{ id: string; ownerName: string; ownerId: string }> {
  const ownerEmail = uniq("own");
  const o = await login(ownerEmail);
  // A real display name, so the name shown is the person's and not a fallback.
  await env.DB.prepare("update users set display_name = ? where id = ?")
    .bind(SHARER, o.userId)
    .run();
  const owner = await getUser(env, o.userId);
  const { id } = await publish(
    env,
    owner as never,
    { title: "t", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  if (email)
    await env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, ?, ?, ?)",
    )
      .bind(id, email, role, o.userId, Date.now())
      .run();
  return { id, ownerName: SHARER, ownerId: o.userId };
}

type Got = { sharedBy?: { name: string } };

describe("#3619: GET R.artifact names the sharer to a guest viewer", () => {
  it("a guest with a share sees sharedBy with the sharer's name", async () => {
    const email = uniq("g", "x.com");
    const { id, ownerName } = await shared(email);
    const guest = await login(email, "guest");
    const r = await call(direct(), R.artifact(id), guest.cookie);
    expect(r.status).toBe(200);
    const body = (await r.json()) as Got;
    expect(body.sharedBy).toEqual({ name: ownerName });
  });

  it("the owner gets no sharedBy (nobody shared it with them)", async () => {
    const { id, ownerId } = await shared(null);
    const cookie = `${SESSION}=${await signSession(env, ownerId, Date.now(), {
      provider: "access",
      epoch: 0,
    })}`;
    const body = (await (
      await call(direct(), R.artifact(id), cookie)
    ).json()) as Got;
    expect(body.sharedBy).toBeUndefined();
  });

  it("a member gets no sharedBy, even when the page is shared with them", async () => {
    const email = uniq("m", "x.com");
    const { id } = await shared(email);
    const member = await login(email, "member");
    const body = (await (
      await call(direct(), R.artifact(id), member.cookie)
    ).json()) as Got;
    expect(body.sharedBy).toBeUndefined();
  });

  it("a guest who reached a public page without a share gets no sharedBy", async () => {
    const { id, ownerId } = await shared(null);
    await env.DB.prepare(
      "update artifacts set visibility = 'public' where id = ?",
    )
      .bind(id)
      .run();
    const guest = await login(uniq("g", "x.com"), "guest");
    expect(guest.userId).not.toBe(ownerId);
    const body = (await (
      await call(direct(), R.artifact(id), guest.cookie)
    ).json()) as Got;
    expect(body.sharedBy).toBeUndefined();
  });
});
