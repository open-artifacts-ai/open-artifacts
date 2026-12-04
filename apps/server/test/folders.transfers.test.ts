import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import { artifacts, spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { captureMovedPages } from "../src/runtime/revoke-outbox.js";
import { undelete } from "../src/services/artifacts.js";
import { createSealedFolder, makeFolder } from "../src/services/folders.js";
import {
  eraseMember,
  SEALED_PURGE_MAX,
  SYSTEM_ACTOR,
} from "../src/services/members.js";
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

const closedAt = (id: string) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    (o) => o.accessChangedAt(),
  );
const outboxTotal = () =>
  env.DB.prepare("select count(*) as n from revoke_outbox")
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
    // A refused move writes nothing: no outbox row for the page or the
    // folder's grantee, and no socket of the page closes.
    await h.run();
    expect(await outbox("artifact", p)).toBe(0);
    expect(await outbox("user", grantee.id)).toBe(0);
    expect(await closedAt(p)).toBeNull();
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

  it("a transfer refused in SQL writes no outbox row either: the capture is gated on the update's own predicate", async () => {
    const f = await makeFolder(ON, own.m, { name: "Gate" });
    const gp = await person("gate-grantee");
    await insertShareRow({
      resourceId: f.id,
      granteeId: gp.email,
      role: "viewer",
      createdBy: own.id,
    });
    const p = await mkPage(own.id, f.id);
    // A gate that fails (a successor that stopped qualifying): nothing captured.
    await env.DB.batch(
      captureMovedPages(
        env as unknown as Env,
        "artifact transferred",
        [p],
        Date.now(),
        {
          sql: "id = ?4 and deleted_at is null and space_id = ?5",
          params: [p, "not-the-space"],
        },
      ),
    );
    expect(await outbox("artifact", p)).toBe(0);
    expect(await outbox("user", gp.id)).toBe(0);
    // The same gate holding captures the page and the grantee.
    await env.DB.batch(
      captureMovedPages(
        env as unknown as Env,
        "artifact transferred",
        [p],
        Date.now(),
        {
          sql: "id = ?4 and deleted_at is null and space_id = ?5",
          params: [p, own.id],
        },
      ),
    );
    expect(await outbox("artifact", p)).toBe(1);
    expect(await outbox("user", gp.id)).toBe(1);
  });

  it("a bulk transfer whose source was restored since the read captures and closes nobody (the gate is per page)", async () => {
    const gone = await person("bulk-gone");
    const admin = await person("bulk-adm", "owner");
    const f = await makeFolder(ON, gone.m, { name: "Bulk gate" });
    const gp = await person("bulk-grantee");
    await insertShareRow({
      resourceId: f.id,
      granteeId: gp.email,
      role: "viewer",
      createdBy: gone.id,
    });
    const pages = [await mkPage(gone.id, f.id), await mkPage(gone.id, null)];
    await env.DB.prepare("update users set status = 'suspended' where id = ?")
      .bind(gone.id)
      .run();
    // Between the read of the departed member's pages and the batch, they are
    // restored: the guarded update moves no row, so nothing may be captured.
    let fired = false;
    const DB = new Proxy(ON.DB, {
      get(t, k) {
        if (k === "batch")
          return async (st: unknown[]) => {
            if (!fired) {
              fired = true;
              await env.DB.prepare(
                "update users set status = 'active' where id = ?",
              )
                .bind(gone.id)
                .run();
            }
            return t.batch(st as never);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function"
          ? (v as (...a: unknown[]) => unknown).bind(t)
          : v;
      },
    });
    const racing = { ...(ON as object), DB } as unknown as Env;
    await expect(
      transferPersonal(racing, admin.m, gone.id, {
        to: { kind: "user", userId: successor.id },
      } as never),
    ).rejects.toBeInstanceOf(ApiError);
    for (const p of pages) {
      expect(await pageOf(p)).toMatchObject({ s: gone.id, o: gone.id });
      expect(await outbox("artifact", p)).toBe(0);
    }
    expect(await outbox("user", gp.id)).toBe(0);
  });

  it("transferArtifact captures a former grantee of the old grandparent", async () => {
    const top = await makeFolder(ON, own.m, { name: "Grand" });
    const mid = await makeFolder(ON, own.m, {
      name: "Parent",
      parentId: top.id,
    });
    const gp = await person("grand-grantee");
    await insertShareRow({
      resourceId: top.id,
      granteeId: gp.email,
      role: "viewer",
      createdBy: own.id,
    });
    const p = await mkPage(own.id, mid.id);
    const h = held();
    await transferArtifact(ON, own.m, p, successor.id, h.ctx);
    expect(await outbox("artifact", p)).toBe(1);
    expect(await outbox("user", gp.id)).toBe(1);
    await h.run();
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

describe("erase takes a bounded share of sealed pages per call", () => {
  /** An env whose DB counts every query (a batch is one). */
  function counted(base: Env) {
    let n = 0;
    const DB = new Proxy(base.DB, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k === "batch")
          return (...a: unknown[]) => {
            n++;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        if (k === "prepare")
          return (sql: string) => {
            const st = t.prepare(sql);
            return new Proxy(st, {
              get(s, kk) {
                const f = Reflect.get(s, kk) as unknown;
                if (typeof f !== "function") return f;
                if (kk === "bind")
                  return (...a: unknown[]) => {
                    const b = (f as (...x: unknown[]) => unknown).apply(s, a);
                    return new Proxy(b as object, {
                      get(bs, bk) {
                        const g = Reflect.get(bs, bk) as unknown;
                        if (typeof g !== "function") return g;
                        return (...ga: unknown[]) => {
                          if (
                            ["first", "all", "run", "raw"].includes(String(bk))
                          )
                            n++;
                          return (g as (...x: unknown[]) => unknown).apply(
                            bs,
                            ga,
                          );
                        };
                      },
                    });
                  };
                return f.bind(s);
              },
            });
          };
        return typeof v === "function"
          ? (v as (...a: unknown[]) => unknown).bind(t)
          : v;
      },
    });
    return {
      env: { ...(base as object), DB } as unknown as Env,
      count: () => n,
      reset: () => {
        n = 0;
      },
    };
  }
  const FREE = {
    ...(env as object),
    FEATURES: "spaces",
  } as unknown as Env;

  it("on Free a person with more sealed pages than the share finishes on retries, each a retryable 409 inside the query budget, never a 500", async () => {
    const gone = await person("erase-many");
    const root = await createSealedFolder(FREE, gone.id, null, "Memory");
    const n = SEALED_PURGE_MAX.free * 2 + 5;
    for (let i = 0; i < n; i++) await mkPage(gone.id, root.id);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(gone.id)
      .run();
    const c = counted(FREE);
    const outcomes: string[] = [];
    for (let i = 0; i < 4 && outcomes.at(-1) !== "ok"; i++) {
      c.reset();
      try {
        await eraseMember(c.env, gone.id, SYSTEM_ACTOR);
        outcomes.push("ok");
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        outcomes.push(e.code);
      }
      // One call stays under the 50 queries a Free invocation has.
      expect(c.count()).toBeLessThan(50);
    }
    expect(outcomes).toEqual([
      "member_owns_artifacts",
      "member_owns_artifacts",
      "ok",
    ]);
    const left = await env.DB.prepare(
      "select (select count(*) from artifacts where space_id = ?1) + (select count(*) from folders where space_id = ?1) as n",
    )
      .bind(gone.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  }, 60_000);

  it("a person with exactly the share still gets their sealed folders removed in the same call", async () => {
    const gone = await person("erase-exact");
    const root = await createSealedFolder(FREE, gone.id, null, "Memory");
    for (let i = 0; i < SEALED_PURGE_MAX.free; i++)
      await mkPage(gone.id, root.id);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(gone.id)
      .run();
    await eraseMember(FREE, gone.id, SYSTEM_ACTOR);
    const left = await env.DB.prepare(
      "select count(*) n from folders where space_id = ?",
    )
      .bind(gone.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  }, 60_000);
});
