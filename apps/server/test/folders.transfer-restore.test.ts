import { env } from "cloudflare:workers";
import { type Member, newId, TransferInputSchema } from "@oa/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import { artifacts, folders, shareRows, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { publish, softDelete, undelete } from "../src/services/artifacts.js";
import { listMembers, SYSTEM_ACTOR } from "../src/services/members.js";
import { transferPersonal, transferSummary } from "../src/services/spaces.js";
import { getUser } from "../src/services/users.js";
import { completeErasedCutoffFixture as eraseMember } from "./auth-helpers.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499 slice 1: the existing bulk paths honour the sealed folder (memory,
// #1218) and a page restore honours its folder. There is no folder writer in
// this slice: folders are inserted directly.

const ON = { ...(env as object), FEATURES: "spaces" } as unknown as Env;
const db = () => getDb(env);
const tag = newId().slice(0, 6).toLowerCase();

const member = async (name: string, role: "member" | "admin" = "member") => {
  const l = await login(`${name}-${tag}@x.com`, role);
  return (await getUser(env, l.userId)) as Member;
};
const page = async (m: Member, folderId: string | null = null) => {
  const { id } = await publish(
    env,
    m,
    { title: "T", format: "markdown", content: "x" } as never,
    null,
    undefined,
    "create",
  );
  if (folderId)
    await db().update(artifacts).set({ folderId }).where(eq(artifacts.id, id));
  return id;
};
const spaceOf = async (id: string) =>
  (
    await db()
      .select({ s: artifacts.spaceId, o: artifacts.ownerId })
      .from(artifacts)
      .where(eq(artifacts.id, id))
  )[0];
const code = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e) => (e instanceof ApiError ? e.code : String(e)),
  );

/** A departed member with one plain page, one sealed page and one trashed sealed page. */
async function departed(name: string) {
  const m = await member(name);
  const sealed = await insertFolder({
    spaceId: m.id,
    createdBy: m.id,
    kind: "sealed",
  });
  const plain = await page(m);
  const mem = await page(m, sealed);
  const trashedMem = await page(m, sealed);
  await db()
    .update(artifacts)
    .set({ deletedAt: Date.now() })
    .where(eq(artifacts.id, trashedMem));
  await env.DB.prepare("update users set status = 'suspended' where id = ?")
    .bind(m.id)
    .run();
  return { m, plain, mem, trashedMem };
}

describe("transfer leaves a sealed folder's pages with the departed member", () => {
  it("to a user: counts, selection and update skip them; remaining reaches zero", async () => {
    const admin = await member("adm1", "admin");
    const succ = await member("succ1");
    const d = await departed("gone1");
    // The counts leave the sealed pages out (live 1, trash 0).
    expect(await transferSummary(env, admin, d.m.id)).toEqual({
      live: 1,
      deleted: 0,
    });
    const r = await transferPersonal(
      env,
      admin,
      d.m.id,
      TransferInputSchema.parse({ to: { kind: "user", userId: succ.id } }),
    );
    expect(r).toEqual({ moved: 1, remaining: 0, nextCursor: null });
    expect((await spaceOf(d.plain))?.s).toBe(succ.id);
    for (const sealed of [d.mem, d.trashedMem])
      expect(await spaceOf(sealed)).toEqual({ s: d.m.id, o: d.m.id });
    // Only sealed pages remain: nothing to move, nothing remaining.
    expect(
      await transferPersonal(
        env,
        admin,
        d.m.id,
        TransferInputSchema.parse({ to: { kind: "user", userId: succ.id } }),
      ),
    ).toEqual({ moved: 0, remaining: 0, nextCursor: null });
    expect(await transferSummary(env, admin, d.m.id)).toEqual({
      live: 0,
      deleted: 0,
    });
    // And the list no longer calls the member transferable.
    const row = (await listMembers(env, ["suspended"])).find(
      (x) => x.id === d.m.id,
    );
    expect(row?.transferable).toBeUndefined();
  });

  it("to a shared space: the same exclusion", async () => {
    const admin = await member("adm2", "admin");
    const d = await departed("gone2");
    const sp = newId();
    await db()
      .insert(spaces)
      .values({
        id: sp,
        kind: "shared",
        name: `tr-${tag}`,
        allMembersRole: null,
        publicLinks: 1,
        createdAt: Date.now(),
      });
    const r = await transferPersonal(
      ON,
      admin,
      d.m.id,
      TransferInputSchema.parse({ to: { kind: "space", spaceId: sp } }),
    );
    expect(r).toEqual({ moved: 1, remaining: 0, nextCursor: null });
    expect((await spaceOf(d.plain))?.s).toBe(sp);
    for (const sealed of [d.mem, d.trashedMem])
      expect((await spaceOf(sealed))?.s).toBe(d.m.id);
  });

  it("a member with only sealed pages is not transferable", async () => {
    const admin = await member("adm3", "admin");
    const m = await member("gone3");
    const f = await insertFolder({
      spaceId: m.id,
      createdBy: m.id,
      kind: "sealed",
    });
    await page(m, f);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(m.id)
      .run();
    expect(await transferSummary(env, admin, m.id)).toEqual({
      live: 0,
      deleted: 0,
    });
    expect(
      (await listMembers(env, ["removed"])).find((x) => x.id === m.id)
        ?.transferable,
    ).toBeUndefined();
  });
});

describe("restoring a page refuses a trashed folder (parent_in_trash)", () => {
  it("answers parent_in_trash before the update and inside it; a live folder restores", async () => {
    const m = await member("rest1");
    const f = await insertFolder({ spaceId: m.id, createdBy: m.id });
    const p = await page(m, f);
    await softDelete(env, m, p);
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, f));
    expect(await code(undelete(env, m, p))).toBe("parent_in_trash");
    const [still] = await db()
      .select({ d: artifacts.deletedAt })
      .from(artifacts)
      .where(eq(artifacts.id, p));
    expect(still?.d).not.toBeNull();
    // The folder comes back (the later writer's job): the page restores.
    await db()
      .update(folders)
      .set({ deletedAt: null })
      .where(eq(folders.id, f));
    await undelete(env, m, p);
    const [back] = await db()
      .select({ d: artifacts.deletedAt })
      .from(artifacts)
      .where(eq(artifacts.id, p));
    expect(back?.d).toBeNull();
  });

  it("a page at the root restores as before", async () => {
    const m = await member("rest2");
    const p = await page(m);
    await softDelete(env, m, p);
    await undelete(env, m, p);
    const [back] = await db()
      .select({ d: artifacts.deletedAt })
      .from(artifacts)
      .where(eq(artifacts.id, p));
    expect(back?.d).toBeNull();
  });
});

describe("erasing a removed member takes their sealed folder with them", () => {
  const remove = (id: string) =>
    env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(id)
      .run();
  const gone = async (id: string) =>
    (
      await db()
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(eq(artifacts.id, id))
    ).length === 0;
  const erased = async (id: string) =>
    (
      await env.DB.prepare("select erased_at as e from users where id = ?")
        .bind(id)
        .first<{ e: number | null }>()
    )?.e != null;

  it("a member holding only sealed pages, live and trashed, is erasable: pages, folders and rows are purged", async () => {
    const m = await member("er-only");
    const root = await insertFolder({
      spaceId: m.id,
      createdBy: m.id,
      kind: "sealed",
    });
    const child = await insertFolder({
      spaceId: m.id,
      parentId: root,
      createdBy: m.id,
      kind: "sealed",
    });
    const live = await page(m, root);
    const inner = await page(m, child);
    const trashed = await page(m, root);
    await db()
      .update(artifacts)
      .set({ deletedAt: Date.now() })
      .where(eq(artifacts.id, trashed));
    // A stray row on the sealed folder goes with it.
    await insertShareRow({
      resourceId: root,
      granteeId: `er-stray-${tag}@x.com`,
      role: "viewer",
      createdBy: m.id,
    });
    await remove(m.id);
    await eraseMember(env, m.id, SYSTEM_ACTOR);
    for (const id of [live, inner, trashed]) expect(await gone(id)).toBe(true);
    expect(
      await db().select().from(folders).where(eq(folders.spaceId, m.id)),
    ).toEqual([]);
    expect(
      await db().select().from(shareRows).where(eq(shareRows.resourceId, root)),
    ).toEqual([]);
    expect(await erased(m.id)).toBe(true);
  });

  it("sealed plus transferable pages: erase refuses first and purges nothing; after the transfer it succeeds", async () => {
    const admin = await member("er-adm", "admin");
    const succ = await member("er-succ");
    const m = await member("er-both");
    const root = await insertFolder({
      spaceId: m.id,
      createdBy: m.id,
      kind: "sealed",
    });
    const mem = await page(m, root);
    const plain = await page(m);
    await remove(m.id);
    expect(await code(eraseMember(env, m.id, SYSTEM_ACTOR))).toBe(
      "member_owns_artifacts",
    );
    // The refusal destroyed nothing: Memory is still there.
    expect(await gone(mem)).toBe(false);
    expect(await erased(m.id)).toBe(false);
    await transferPersonal(
      env,
      admin,
      m.id,
      TransferInputSchema.parse({ to: { kind: "user", userId: succ.id } }),
    );
    expect((await spaceOf(plain))?.s).toBe(succ.id);
    await eraseMember(env, m.id, SYSTEM_ACTOR);
    expect(await gone(mem)).toBe(true);
    expect(await erased(m.id)).toBe(true);
    // The transferred page is the successor's, untouched.
    expect(await gone(plain)).toBe(false);
  });
});
