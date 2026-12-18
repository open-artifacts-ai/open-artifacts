import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import {
  artifacts,
  shareRows,
  spaceMembers,
  spaces,
} from "../src/db/schema.js";
import { inheritedShares } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { hookAfterFirstD1 } from "./d1-hook.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499 review block 3, findings 3 and 4: the inherited list reads in one
// snapshot, and its cursor round-trips the largest valid tuple.

const tag = newId().slice(0, 6).toLowerCase();
const db = () => getDb(env);
let owner: Member;
let manager: Member;
let space: string;
let page: string;
let folder: string;
beforeAll(async () => {
  owner = (await getUser(
    env,
    (
      await login(`sn-own-${tag}@x.com`, "member")
    ).userId,
  )) as Member;
  manager = (await getUser(
    env,
    (
      await login(`sn-mgr-${tag}@x.com`, "member")
    ).userId,
  )) as Member;
  space = newId();
  await db()
    .insert(spaces)
    .values({
      id: space,
      kind: "shared",
      name: `sn-${tag}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
  await db().insert(spaceMembers).values({
    spaceId: space,
    userId: manager.id,
    role: "manager",
    source: "manual",
    createdAt: Date.now(),
  });
  folder = await insertFolder({ spaceId: space, createdBy: owner.id });
  page = newId();
  await db().insert(artifacts).values({
    id: page,
    ownerId: owner.id,
    spaceId: space,
    folderId: folder,
    title: "T",
    format: "html",
    visibility: "private",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
});

describe("the inherited list reads authority and grants in one snapshot", () => {
  it("a Manager who is revoked, then a new grant, between the old read boundaries: the new address never reaches them", async () => {
    const early = `sn-early-${tag}@x.com`;
    const late = `sn-late-${tag}@x.com`;
    await insertShareRow({
      resourceId: folder,
      granteeId: early,
      role: "viewer",
      createdBy: owner.id,
    });
    // Sanity: the Manager lists it.
    expect(
      (await inheritedShares(env, manager, page)).inherited.map((s) => s.email),
    ).toEqual([early]);
    // The write lands directly after the first database call the service
    // makes: revoke the Manager, then grant a new address.
    const hooked = hookAfterFirstD1(env, async () => {
      await db()
        .delete(spaceMembers)
        .where(
          and(
            eq(spaceMembers.spaceId, space),
            eq(spaceMembers.userId, manager.id),
          ),
        );
      await insertShareRow({
        resourceId: folder,
        granteeId: late,
        role: "editor",
        createdBy: owner.id,
      });
    });
    const got = await inheritedShares(hooked, manager, page).then(
      (r) => JSON.stringify(r),
      (e) => String(e),
    );
    expect(got).not.toContain(late);
    // After the revoke the Manager reads nothing at all.
    await expect(inheritedShares(env, manager, page)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("the inherited cursor", () => {
  it("round-trips the largest valid tuple: a 254-character address and a 32-character row id end a page", async () => {
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    const p = newId();
    await db().insert(artifacts).values({
      id: p,
      ownerId: owner.id,
      spaceId: owner.id,
      folderId: f,
      title: "T",
      format: "html",
      visibility: "private",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const long = `z${"y".repeat(254 - "z@x.com".length)}@x.com`;
    expect(long).toHaveLength(254);
    const mk = (granteeId: string, id: string) => ({
      id,
      resourceKind: "folder" as const,
      resourceId: f,
      granteeKind: "email" as const,
      granteeId,
      role: "viewer" as const,
      createdBy: owner.id,
      createdAt: Date.now(),
    });
    const rows = [
      // 199 short addresses sort before the long one, which is the 200th.
      ...Array.from({ length: 199 }, (_, n) =>
        mk(`a${String(n).padStart(3, "0")}-${tag}@x.com`, newId()),
      ),
      mk(long, "0123456789abcdef0123456789abcdef"),
      mk(`zz-${tag}@x.com`, newId()),
    ];
    for (let k = 0; k < rows.length; k += 10)
      await db()
        .insert(shareRows)
        .values(rows.slice(k, k + 10));
    const first = await inheritedShares(env, owner, p);
    expect(first.inherited).toHaveLength(200);
    expect(first.inherited[199]?.email).toBe(long);
    expect(first.nextCursor).not.toBeNull();
    expect(first.nextCursor?.length).toBeGreaterThan(400);
    const second = await inheritedShares(env, owner, p, first.nextCursor ?? "");
    expect(second.inherited.map((s) => s.email)).toEqual([`zz-${tag}@x.com`]);
    expect(second.nextCursor).toBeNull();
  });

  it("refuses a cursor whose fields are not a valid address and row id", async () => {
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    const p = newId();
    await db().insert(artifacts).values({
      id: p,
      ownerId: owner.id,
      spaceId: owner.id,
      folderId: f,
      title: "T",
      format: "html",
      visibility: "private",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const enc = (o: unknown) =>
      btoa(JSON.stringify(o))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    for (const bad of [
      { e: "x".repeat(255), i: "a" },
      { e: "a@x.com", i: "x".repeat(33) },
      { e: "", i: "a" },
      { e: "a@x.com", i: "has space" },
      { e: 5, i: "a" },
    ])
      await expect(
        inheritedShares(env, owner, p, enc(bad)),
      ).rejects.toMatchObject({ code: "bad_request" });
  });
});
