import { env } from "cloudflare:workers";
import {
  type InheritedShare,
  InheritedSharesSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getDb } from "../src/db/client.js";
import { artifacts, folders, shareRows, shares } from "../src/db/schema.js";
import { publish } from "../src/services/artifacts.js";
import { inheritedShares, listShares } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

// #1499, "Lists and labels": the share list shows grants inherited from the
// folders above the page, read-only, and names the source folder only to a
// viewer who can open it (rule 10).

const tag = newId().slice(0, 6).toLowerCase();
const db = () => getDb(env);
let owner: Member;
let ownerCookie: string;
let stranger: Member;
beforeAll(async () => {
  const ol = await login(`sl-own-${tag}@x.com`, "member");
  ownerCookie = ol.cookie;
  owner = (await getUser(env, ol.userId)) as Member;
  stranger = (await getUser(
    env,
    (
      await login(`sl-str-${tag}@x.com`, "member")
    ).userId,
  )) as Member;
});

async function pageIn(folderId: string | null) {
  const { id } = await publish(
    env,
    owner,
    { title: "T", format: "markdown", content: "x" } as never,
    null,
    undefined,
    "create",
  );
  await db().update(artifacts).set({ folderId }).where(eq(artifacts.id, id));
  return id;
}
const grant = (
  folderId: string,
  email: string,
  role: "viewer" | "commenter" | "editor",
) =>
  insertShareRow({
    resourceId: folderId,
    granteeId: email,
    role,
    createdBy: owner.id,
  });

const direct = (pageId: string, email: string, role: "viewer" | "editor") =>
  db().insert(shares).values({
    artifactId: pageId,
    email,
    role,
    canComment: 0,
    createdBy: owner.id,
    createdAt: Date.now(),
  });
/** Every inherited entry, a page at a time. */
async function allInherited(as: Member, pageId: string) {
  const [row] = await db()
    .select()
    .from(artifacts)
    .where(eq(artifacts.id, pageId));
  const out: InheritedShare[] = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const r = await inheritedShares(env, as, row as never, cursor);
    sizes.push(r.inherited.length);
    out.push(...r.inherited);
    if (!r.nextCursor) return { out, sizes };
    cursor = r.nextCursor;
  }
  throw new Error("cursor never ended");
}

describe("the share list keeps direct and inherited entries apart", () => {
  it("listShares returns the page's own shares only: no inherited entry ever reaches the role selector", async () => {
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    const p = await pageIn(f);
    const a = `sl-d-${tag}@x.com`;
    await grant(f, a, "editor");
    await grant(f, `sl-e-${tag}@x.com`, "viewer");
    await direct(p, a, "viewer");
    const list = await listShares(env, owner, p);
    expect(list.map((s) => [s.email, s.role])).toEqual([[a, "viewer"]]);
    expect(JSON.stringify(list)).not.toContain("inherited");
    expect(list.every((s) => !("from" in s))).toBe(true);
  });

  it("overlapping grants: a direct row, a higher and a lower inherited one for one person are all returned", async () => {
    const top = await insertFolder({
      spaceId: owner.id,
      createdBy: owner.id,
      name: "Top",
    });
    const mid = await insertFolder({
      spaceId: owner.id,
      parentId: top,
      createdBy: owner.id,
      name: "Mid",
    });
    const p = await pageIn(mid);
    const a = `sl-a-${tag}@x.com`;
    const b = `sl-b-${tag}@x.com`;
    await grant(top, a, "viewer"); // lower than the direct row
    await grant(mid, a, "editor"); // higher than the direct row
    await grant(top, b, "commenter");
    await direct(p, a, "viewer");
    expect((await listShares(env, owner, p)).map((s) => s.email)).toEqual([a]);
    const { out } = await allInherited(owner, p);
    expect(out.map((s) => [s.email, s.role, s.from?.name]).sort()).toEqual(
      [
        [a, "editor", "Mid"],
        [a, "viewer", "Top"],
        [b, "commenter", "Top"],
      ].sort(),
    );
    expect(out.every((s) => s.createdAt && s.from?.id)).toBe(true);
    // Not one of them carries the direct-entry fields.
    expect(out.every((s) => !("inherited" in s))).toBe(true);
  });

  it("returns every path across ancestors past 200 rows, a page at a time, none lost or repeated", async () => {
    const chain: string[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 3; i++) {
      parent = await insertFolder({
        spaceId: owner.id,
        parentId: parent,
        createdBy: owner.id,
        name: `Deep ${i}`,
      });
      chain.push(parent);
    }
    const p = await pageIn(chain[2] as string);
    // 150 rows per folder (under the 200-per-folder bound): 450 in all. The same
    // 150 addresses sit on every folder, so a dedup by address would keep 150.
    const want = new Set<string>();
    for (const f of chain) {
      const rows = Array.from({ length: 150 }, (_, n) => ({
        id: newId(),
        resourceKind: "folder" as const,
        resourceId: f,
        granteeKind: "email" as const,
        granteeId: `sl-m${String(n).padStart(3, "0")}-${tag}@x.com`,
        role: "viewer" as const,
        createdBy: owner.id,
        createdAt: Date.now(),
      }));
      for (let k = 0; k < rows.length; k += 10)
        await db()
          .insert(shareRows)
          .values(rows.slice(k, k + 10));
      for (const r of rows) want.add(`${r.granteeId}|${f}`);
    }
    const { out, sizes } = await allInherited(owner, p);
    expect(sizes).toEqual([200, 200, 50]);
    expect(out.map((s) => `${s.email}|${s.from?.id}`).sort()).toEqual(
      [...want].sort(),
    );
  });

  it("a page with no folder, or a trashed folder above it, inherits nothing", async () => {
    expect((await allInherited(owner, await pageIn(null))).out).toEqual([]);
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    await grant(f, `sl-t-${tag}@x.com`, "viewer");
    const p = await pageIn(f);
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, f));
    expect((await allInherited(owner, p)).out).toEqual([]);
    expect(await listShares(env, owner, p)).toEqual([]);
  });

  it("names no source folder to a viewer who cannot open it (rule 10), per entry", async () => {
    const hidden = await insertFolder({
      spaceId: owner.id,
      createdBy: owner.id,
      name: "Hidden plans",
    });
    const p = await pageIn(hidden);
    const h = `sl-h-${tag}@x.com`;
    await grant(hidden, h, "viewer");
    const asStranger = (await allInherited(stranger, p)).out;
    expect(asStranger).toHaveLength(1);
    const body = JSON.stringify(asStranger);
    expect(asStranger[0]).toMatchObject({ email: h, role: "viewer" });
    expect(asStranger[0]).not.toHaveProperty("from");
    expect(body).not.toContain("Hidden plans");
    expect(body).not.toContain(hidden);
    // The owner, who can open it, sees the source.
    expect((await allInherited(owner, p)).out[0]?.from).toEqual({
      id: hidden,
      name: "Hidden plans",
    });
  });

  it("a bad cursor is a 400", async () => {
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    const [row] = await db()
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, await pageIn(f)));
    await expect(
      inheritedShares(env, owner, row as never, "not a cursor!"),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("GET shares?inherited=1 pages the inherited list; the bare GET stays the direct list", async () => {
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    const p = await pageIn(f);
    await grant(f, `sl-r-${tag}@x.com`, "editor");
    const cookie = ownerCookie;
    const app = createApp();
    const bare = await api(app, R.shares(p), cookie);
    expect(await bare.json()).toEqual([]);
    const r = await api(app, `${R.shares(p)}?inherited=1`, cookie);
    expect(r.status).toBe(200);
    const body = InheritedSharesSchema.parse(await r.json());
    expect(body.nextCursor).toBeNull();
    expect(body.inherited.map((s) => [s.email, s.role, s.from?.id])).toEqual([
      [`sl-r-${tag}@x.com`, "editor", f],
    ]);
  });
});
