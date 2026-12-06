import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import { shareRows } from "../src/db/schema.js";
import { moveUserEmail } from "../src/services/email-move.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import {
  completeDirectoryDeletionFixture as deleteUser,
  completeErasedCutoffFixture as eraseMember,
  completeStatusCutoffFixture as setUserStatus,
} from "./auth-helpers.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499, "Address changes": every treatment that drops or re-keys an address's
// page shares does the same to its email share rows, in the same batch.

const tag = newId().slice(0, 6).toLowerCase();
const db = () => getDb(env);
let owner: string;
beforeAll(async () => {
  owner = (await login(`lc-owner-${tag}@x.com`, "member")).userId;
});

const folder = () => insertFolder({ spaceId: owner, createdBy: owner });
const row = (
  resourceId: string,
  granteeId: string,
  role: "viewer" | "commenter" | "editor",
) => insertShareRow({ resourceId, granteeId, role, createdBy: owner });
const rowsOf = (email: string) =>
  db()
    .select({
      resourceId: shareRows.resourceId,
      role: shareRows.role,
      createdBy: shareRows.createdBy,
    })
    .from(shareRows)
    .where(
      and(eq(shareRows.granteeKind, "email"), eq(shareRows.granteeId, email)),
    );

describe("moving an address re-keys its folder rows with its page shares", () => {
  it("moves each row to the new address, the higher role winning, and leaves none behind", async () => {
    const from = `lc-from-${tag}@x.com`;
    const to = `lc-to-${tag}@x.com`;
    const u = await login(from, "member");
    const [f1, f2, f3] = [await folder(), await folder(), await folder()];
    await row(f1, from, "viewer");
    await row(f2, from, "editor");
    await row(f3, from, "viewer");
    // The new address already holds rows on two of them.
    await row(f1, to, "editor");
    await row(f3, to, "viewer");
    // Someone else's row is never touched.
    await row(f1, `lc-other-${tag}@x.com`, "viewer");
    expect(await moveUserEmail(env, u.userId, from, to)).not.toBeNull();
    expect(await rowsOf(from)).toEqual([]);
    const got = Object.fromEntries(
      (await rowsOf(to)).map((r) => [r.resourceId, r.role]),
    );
    expect(got).toEqual({ [f1]: "editor", [f2]: "editor", [f3]: "viewer" });
    expect(await rowsOf(`lc-other-${tag}@x.com`)).toHaveLength(1);
  });

  it("a move that does not happen (the address is taken) leaves the rows where they are", async () => {
    const from = `lc-keep-${tag}@x.com`;
    const taken = `lc-taken-${tag}@x.com`;
    const u = await login(from, "member");
    await login(taken, "member");
    const f = await folder();
    await row(f, from, "viewer");
    expect(await moveUserEmail(env, u.userId, from, taken)).toBeNull();
    expect(await rowsOf(from)).toHaveLength(1);
    expect(await rowsOf(taken)).toEqual([]);
  });
});

describe("a removed person's address loses its folder rows", () => {
  it("member erase drops them in the same batch as their page shares", async () => {
    const email = `lc-erase-${tag}@x.com`;
    const u = await login(email, "member");
    const f = await folder();
    await row(f, email, "editor");
    await row(f, `lc-bystander-${tag}@x.com`, "viewer");
    await setUserStatus(env, u.userId, "removed", "admin_remove", SYSTEM_ACTOR);
    expect(await rowsOf(email)).toHaveLength(1);
    await eraseMember(env, u.userId, SYSTEM_ACTOR);
    expect(await rowsOf(email)).toEqual([]);
    expect(await rowsOf(`lc-bystander-${tag}@x.com`)).toHaveLength(1);
  });

  it("directory deletion drops them before the address becomes a placeholder, never the owner's", async () => {
    const email = `lc-dir-${tag}@x.com`;
    const u = await login(email, "member");
    const f = await folder();
    await row(f, email, "viewer");
    await deleteUser(env, u.userId, "directory_delete", () => {});
    expect(await rowsOf(email)).toEqual([]);
    expect(
      (
        await env.DB.prepare("select email from users where id = ?")
          .bind(u.userId)
          .first<{ email: string }>()
      )?.email,
    ).toBe(`removed+${u.userId}@invalid`);
    // The row is gone with the address: nothing keyed to the placeholder either.
    expect(await rowsOf(`removed+${u.userId}@invalid`)).toEqual([]);
  });
});
