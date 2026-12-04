import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import { artifacts, spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { undelete } from "../src/services/artifacts.js";
import { createSealedFolder, makeFolder } from "../src/services/folders.js";
import { eraseMember, SYSTEM_ACTOR } from "../src/services/members.js";
import {
  moveArtifact,
  transferArtifact,
  transferPersonal,
} from "../src/services/spaces.js";
import { getUser } from "../src/services/users.js";
import { closureProblems, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// #1499 slice 1, stage C, invariant 6: leaving a space leaves its folders.
// moveArtifact, transferArtifact and transferPersonal set folder_id and
// deleted_via to null in the same UPDATE, capture who to close first, and
// (transferPersonal, erase) leave sealed folders out, per the contract.

const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
} as unknown as Env;
const db = () => getDb(env);

type P = { id: string; email: string; m: Member };
async function person(
  name: string,
  role: Member["role"] = "member",
): Promise<P> {
  const email = `${name}-${tag}@x.com`;
  const { userId } = await login(email, role);
  return { id: userId, email, m: (await getUser(env, userId)) as Member };
}

async function shared(managers: P[]): Promise<string> {
  const id = newId();
  await db()
    .insert(spaces)
    .values({
      id,
      kind: "shared",
      name: `sp-${id}`,
      allMembersRole: null,
      publicLinks: 1,
      createdAt: Date.now(),
    });
  for (const p of managers)
    await db().insert(spaceMembers).values({
      spaceId: id,
      userId: p.id,
      role: "manager",
      source: "manual",
      createdAt: Date.now(),
    });
  return id;
}

async function mkPage(
  ownerId: string,
  folderId: string | null,
  o: { deletedAt?: number; deletedVia?: string } = {},
): Promise<string> {
  const id = newId();
  const now = Date.now();
  await db()
    .insert(artifacts)
    .values({
      id,
      ownerId,
      spaceId: ownerId,
      folderId,
      title: `p ${id}`,
      format: "html",
      visibility: "private",
      createdAt: now,
      updatedAt: now,
      deletedAt: o.deletedAt ?? null,
      deletedVia: o.deletedVia ?? null,
    });
  return id;
}
const pageOf = (id: string) =>
  env.DB.prepare(
    "select folder_id as f, deleted_via as v, deleted_at as d, space_id as s, owner_id as o from artifacts where id = ?",
  )
    .bind(id)
    .first<{
      f: string | null;
      v: string | null;
      d: number | null;
      s: string;
      o: string;
    }>();
const outbox = (kind: string, target: string) =>
  env.DB.prepare(
    "select count(*) as n from revoke_outbox where kind = ? and target_id = ?",
  )
    .bind(kind, target)
    .first<{ n: number }>()
    .then((r) => r?.n ?? 0);

/** A context that holds its background work, so the request's own drain waits. */
const held = () => {
  const jobs: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => void jobs.push(p) },
    run: () => Promise.all(jobs),
  };
};

let own: P;
let grantee: P;
let successor: P;

beforeAll(async () => {
  own = await person("own");
  grantee = await person("grantee");
  successor = await person("successor");
});

describe("a page that leaves a space leaves its folder", () => {
  it("moveArtifact refuses a page in a folder (in_folder) and changes nothing; a page outside one moves, captured and drained", async () => {
    const f = await makeFolder(ON, own.m, { name: "Mv" });
    await insertShareRow({
      resourceId: f.id,
      granteeId: grantee.email,
      role: "viewer",
      createdBy: own.id,
    });
    const p = await mkPage(own.id, f.id);
    const sp = await shared([own]);
    const h = held();
    await expect(moveArtifact(ON, own.m, p, sp, h.ctx)).rejects.toMatchObject({
      code: "in_folder",
    });
    expect(await pageOf(p)).toMatchObject({ f: f.id, s: own.id });
    // The capture is a safe superset (a reconnect checks access again); the
    // refused move changed no row.
    // A page outside a folder (and a stale deleted_via) moves; the page is captured, then drained.
    const q = await mkPage(own.id, null);
    await env.DB.prepare(
      "update artifacts set deleted_via = 'stale' where id = ?",
    )
      .bind(q)
      .run();
    await moveArtifact(ON, own.m, q, sp, h.ctx);
    expect(await pageOf(q)).toMatchObject({ f: null, v: null, s: sp });
    expect(await outbox("artifact", q)).toBe(1);
    await h.run();
    expect(await outbox("artifact", q)).toBe(0);
    expect(await closureProblems()).toEqual([]);
  });

  it("transferArtifact clears them too, and captures the page and the grantees", async () => {
    const f = await makeFolder(ON, own.m, { name: "Tr" });
    await insertShareRow({
      resourceId: f.id,
      granteeId: grantee.email,
      role: "editor",
      createdBy: own.id,
    });
    const p = await mkPage(own.id, f.id);
    const h = held();
    await transferArtifact(ON, own.m, p, successor.id, h.ctx);
    expect(await pageOf(p)).toMatchObject({
      f: null,
      v: null,
      s: successor.id,
      o: successor.id,
    });
    expect(await outbox("artifact", p)).toBe(1);
    expect(await outbox("user", grantee.id)).toBe(1);
    await h.run();
    expect(await outbox("artifact", p)).toBe(0);
  });

  it("a departed member's transfer clears folder_id and deleted_via, leaves sealed pages, reaches remaining 0; the trashed page restores alone", async () => {
    const gone = await person("gone");
    const admin = await person("adm", "owner");
    const f = await makeFolder(ON, gone.m, { name: "Gone folder" });
    const inFolder = await mkPage(gone.id, f.id);
    const trashedWithFolder = await mkPage(gone.id, f.id, {
      deletedAt: Date.now() - 1000,
      deletedVia: f.id,
    });
    const top = await mkPage(gone.id, null);
    const root = await createSealedFolder(ON, gone.id, null, "Memory");
    const sealedPage = await mkPage(gone.id, root.id);
    await env.DB.prepare("update users set status = 'suspended' where id = ?")
      .bind(gone.id)
      .run();
    const h = held();
    const r = await transferPersonal(
      ON,
      admin.m,
      gone.id,
      { to: { kind: "user", userId: successor.id } } as never,
      h.ctx,
    );
    expect(r).toMatchObject({ moved: 3, remaining: 0 });
    for (const id of [inFolder, trashedWithFolder, top])
      expect(await pageOf(id)).toMatchObject({
        f: null,
        v: null,
        s: successor.id,
        o: successor.id,
      });
    expect(await pageOf(sealedPage)).toMatchObject({
      f: root.id,
      s: gone.id,
      o: gone.id,
    });
    expect(await outbox("artifact", inFolder)).toBe(1);
    await h.run();
    // The trashed page restores on its own: it has no folder to wait for.
    await env.DB.prepare(
      "update artifacts set current_version = 1 where id = ?",
    )
      .bind(trashedWithFolder)
      .run();
    const succ = (await getUser(env, successor.id)) as Member;
    await undelete(ON, succ, trashedWithFolder);
    expect((await pageOf(trashedWithFolder))?.d).toBeNull();
    // A second pass has nothing to do: the sealed page is not countable.
    expect(
      await transferPersonal(ON, admin.m, gone.id, {
        to: { kind: "user", userId: successor.id },
      } as never),
    ).toMatchObject({ moved: 0, remaining: 0 });
  });

  it("erasing a removed member purges their sealed folders and pages first", async () => {
    const gone = await person("erase");
    const root = await createSealedFolder(ON, gone.id, null, "Memory");
    const proj = await createSealedFolder(ON, gone.id, root.id, "proj");
    const a = await mkPage(gone.id, proj.id);
    const b = await mkPage(gone.id, root.id, { deletedAt: Date.now() - 5 });
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(gone.id)
      .run();
    await eraseMember(ON, gone.id, SYSTEM_ACTOR);
    expect(await pageOf(a)).toBeNull();
    expect(await pageOf(b)).toBeNull();
    const left = await env.DB.prepare(
      "select count(*) n from folders where space_id = ?",
    )
      .bind(gone.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect(await closureProblems()).toEqual([]);
  });
});
