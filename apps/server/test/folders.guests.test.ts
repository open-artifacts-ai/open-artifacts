import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { authConfig } from "../src/auth/config.js";
import { anyOutsideGrantRaw } from "../src/auth/grants.js";
import { getDb } from "../src/db/client.js";
import { artifacts, shareRows, shares, users } from "../src/db/schema.js";
import { pageIsOpen } from "../src/services/agent-requests.js";
import { codeEligibility } from "../src/services/identity.js";
import { removeGuestIfUnshared } from "../src/services/shares.js";
import { upsertOnLogin } from "../src/services/users.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499, "Email grantees work exactly as page shares do": a folder row lets an
// address in, and keeps the guest, exactly as a page share does.

const tag = newId().slice(0, 6).toLowerCase();
const addr = (n: string) => `${n}-${tag}@outside.test`;
const db = () => getDb(env);

let owner: string;
beforeAll(async () => {
  owner = (await login(`own-${tag}@x.com`, "member")).userId;
});

const folder = (deletedAt: number | null = null) =>
  insertFolder({ spaceId: owner, createdBy: owner, deletedAt });
const row = (resourceId: string, email: string) =>
  insertShareRow({
    resourceId,
    granteeId: email,
    role: "viewer",
    createdBy: owner,
  });

async function page(folderId: string | null): Promise<string> {
  const id = newId();
  const now = Date.now();
  await db()
    .insert(artifacts)
    .values({
      id,
      ownerId: owner,
      spaceId: owner,
      folderId,
      title: `page-${id}`,
      format: "html",
      visibility: "private",
      createdAt: now,
      updatedAt: now,
    });
  return id;
}
const pageShare = (artifactId: string, email: string) =>
  db().insert(shares).values({
    artifactId,
    email,
    role: "viewer",
    createdBy: owner,
    createdAt: Date.now(),
  });
const status = async (email: string) =>
  (await db().select().from(users).where(eq(users.email, email)))[0]?.status;
const lapse = async (email: string, artifactId: string) => {
  try {
    return await removeGuestIfUnshared(env, email, {
      artifactId,
      actorId: owner,
    });
  } catch (error) {
    const { isPendingPostCutoffGrantDemand } = await import(
      "../src/mcp/oauth-receipts.js"
    );
    if (!isPendingPostCutoffGrantDemand(error)) throw error;
    const user = (
      await db().select().from(users).where(eq(users.email, email))
    )[0];
    if (!user) throw error;
    const { settlePostCutoffDemand } = await import("./auth-helpers.js");
    await settlePostCutoffDemand(env, user.id, "guest-lapse");
    return removeGuestIfUnshared(env, email, { artifactId, actorId: owner });
  }
};

describe("sign-in", () => {
  it("a folder row alone lets an address sign in and creates the guest", async () => {
    const e = addr("alone");
    const f = await folder();
    expect(await upsertOnLogin(env, e, null)).toBeNull();
    expect(await codeEligibility(env, authConfig(env), e)).toMatchObject({
      kind: "none",
    });
    await row(f, e);
    expect(await codeEligibility(env, authConfig(env), e)).toEqual({
      kind: "guest",
      userId: null,
    });
    const m = await upsertOnLogin(env, e, null);
    expect(m).toMatchObject({ email: e, role: "guest" });
  });

  it("first sign-in still counts a page share on a trashed page, as before", async () => {
    const e = addr("trashed-page");
    const a = await page(null);
    await pageShare(a, e);
    await db()
      .update(artifacts)
      .set({ deletedAt: Date.now() })
      .where(eq(artifacts.id, a));
    expect(await upsertOnLogin(env, e, null)).toMatchObject({
      email: e,
      role: "guest",
    });
  });

  it("a trashed folder's row grants no sign-in", async () => {
    const e = addr("trashed");
    await row(await folder(Date.now()), e);
    expect(await upsertOnLogin(env, e, null)).toBeNull();
    expect((await codeEligibility(env, authConfig(env), e)).kind).toBe("none");
  });

  it("unknown kinds admit no sign-in", async () => {
    const f = await folder();
    const kinds = [
      { granteeKind: "group" },
      { granteeKind: "remote" },
      { resourceKind: "artifact" },
    ] as const;
    for (const k of kinds) {
      const e = addr(`kind-${Object.values(k)[0]}`);
      await insertShareRow({
        resourceId: f,
        granteeId: e,
        role: "viewer",
        createdBy: owner,
        ...k,
      });
      expect(await upsertOnLogin(env, e, null)).toBeNull();
      expect((await codeEligibility(env, authConfig(env), e)).kind).toBe(
        "none",
      );
    }
  });
});

describe("a guest lapses only when neither kind of grant remains", () => {
  it("a folder row keeps a guest with no page share", async () => {
    const e = addr("keep");
    const f = await folder();
    await row(f, e);
    await upsertOnLogin(env, e, null);
    await lapse(e, f);
    expect(await status(e)).toBe("active");
  });

  it("removing the folder row lapses a guest that holds nothing else", async () => {
    const e = addr("gone");
    const f = await folder();
    await row(f, e);
    await upsertOnLogin(env, e, null);
    await db().delete(shareRows).where(eq(shareRows.granteeId, e));
    await lapse(e, f);
    expect(await status(e)).toBe("removed");
  });

  it("a trashed folder's row no longer keeps the guest", async () => {
    const e = addr("trashlapse");
    const f = await folder();
    await row(f, e);
    await upsertOnLogin(env, e, null);
    await env.DB.prepare("update folders set deleted_at = ?1 where id = ?2")
      .bind(Date.now(), f)
      .run();
    await lapse(e, f);
    expect(await status(e)).toBe("removed");
  });

  it("a page share keeps the guest when the folder row goes, and the other way round", async () => {
    const e = addr("both");
    const f = await folder();
    const p = await page(null);
    await row(f, e);
    await pageShare(p, e);
    await upsertOnLogin(env, e, null);
    await db().delete(shareRows).where(eq(shareRows.granteeId, e));
    await lapse(e, p);
    expect(await status(e)).toBe("active");
    await row(f, e);
    await db().delete(shares).where(eq(shares.email, e));
    await lapse(e, p);
    expect(await status(e)).toBe("active");
  });
});

describe("agent requests", () => {
  it("a page under a folder shared with a guest is open", async () => {
    const e = addr("open");
    const f = await folder();
    const under = await page(f);
    const beside = await page(null);
    expect(await pageIsOpen(env, under)).toBe(false);
    await row(f, e);
    await upsertOnLogin(env, e, null);
    expect(await pageIsOpen(env, under)).toBe(true);
    expect(await pageIsOpen(env, beside)).toBe(false);
  });
});

describe("the first-read outside-sharing probe", () => {
  const probe = async (domains: string[]) =>
    (await env.DB.prepare(anyOutsideGrantRaw("?1"))
      .bind(JSON.stringify(domains))
      .first()) !== null;

  it("sees an outside address named only by a row on a live folder", async () => {
    // Every address so far is in outside.test: none is outside that domain.
    expect(await probe(["outside.test"])).toBe(false);
    await row(await folder(Date.now()), `trashed-${tag}@far.test`);
    expect(await probe(["outside.test"])).toBe(false);
    await row(await folder(), `live-${tag}@far.test`);
    expect(await probe(["outside.test"])).toBe(true);
  });
});
