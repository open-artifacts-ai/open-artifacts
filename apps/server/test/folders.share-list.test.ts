import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import { artifacts, folders, shares } from "../src/db/schema.js";
import { publish } from "../src/services/artifacts.js";
import { inheritedShares, listShares } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499, "Lists and labels": the share list shows grants inherited from the
// folders above the page, read-only, and names the source folder only to a
// viewer who can open it (rule 10).

const tag = newId().slice(0, 6).toLowerCase();
const db = () => getDb(env);
let owner: Member;
let stranger: Member;
beforeAll(async () => {
  owner = (await getUser(
    env,
    (
      await login(`sl-own-${tag}@x.com`, "member")
    ).userId,
  )) as Member;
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

describe("listShares carries inherited folder grantees", () => {
  it("lists them read-only after the direct rows, the highest role once per address, source named to the owner", async () => {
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
    const c = `sl-c-${tag}@x.com`;
    await grant(top, a, "viewer");
    await grant(mid, a, "editor");
    await grant(top, b, "commenter");
    await grant(top, c, "viewer");
    // c also holds a direct Editor row: already listed at a higher role.
    await db().insert(shares).values({
      artifactId: p,
      email: c,
      role: "editor",
      canComment: 0,
      createdBy: owner.id,
      createdAt: Date.now(),
    });
    const list = await listShares(env, owner, p);
    const direct = list.filter((s) => !s.inherited);
    expect(direct.map((s) => s.email)).toEqual([c]);
    const inh = list.filter((s) => s.inherited);
    expect(inh.map((s) => [s.email, s.role, s.from?.name])).toEqual([
      [a, "editor", "Mid"],
      [b, "commenter", "Top"],
    ]);
    expect(inh.every((s) => s.createdAt && s.from?.id)).toBe(true);
  });

  it("a page with no folder, or a trashed folder above it, inherits nothing", async () => {
    expect(
      (await listShares(env, owner, await pageIn(null))).filter(
        (s) => s.inherited,
      ),
    ).toEqual([]);
    const f = await insertFolder({ spaceId: owner.id, createdBy: owner.id });
    await grant(f, `sl-t-${tag}@x.com`, "viewer");
    const p = await pageIn(f);
    await db()
      .update(folders)
      .set({ deletedAt: Date.now() })
      .where(eq(folders.id, f));
    expect(await listShares(env, owner, p)).toEqual([]);
  });

  it("names no source folder to a viewer who cannot open it: 'Inherited access' only", async () => {
    const f = await insertFolder({
      spaceId: owner.id,
      createdBy: owner.id,
      name: "Hidden plans",
    });
    await grant(f, `sl-h-${tag}@x.com`, "viewer");
    const p = await pageIn(f);
    const [row] = await db()
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, p));
    const asStranger = await inheritedShares(env, stranger, row as never, []);
    expect(asStranger).toHaveLength(1);
    const body = JSON.stringify(asStranger);
    expect(asStranger[0]).toMatchObject({ inherited: true, role: "viewer" });
    expect(asStranger[0]).not.toHaveProperty("from");
    expect(body).not.toContain("Hidden plans");
    expect(body).not.toContain(f);
    // The owner, who can open it, sees the source.
    expect(
      (await inheritedShares(env, owner, row as never, []))[0]?.from,
    ).toEqual({ id: f, name: "Hidden plans" });
  });
});
