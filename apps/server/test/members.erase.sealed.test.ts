import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getDb } from "../src/db/client.js";
import { artifacts, folders } from "../src/db/schema.js";
import { ApiError } from "../src/http/errors.js";
import { purgeSealed as purgePages } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import {
  claimErase,
  purgeSealed,
  restoreMember,
  SYSTEM_ACTOR,
} from "../src/services/members.js";
import { getUser } from "../src/services/users.js";
import { completeErasedCutoffFixture as eraseMember } from "./auth-helpers.js";
import { hookAfterFirstD1 } from "./d1-hook.js";
import { insertFolder } from "./folder-fixtures.js";
import { deferred, login } from "./helpers.js";

// #1499 review block 3, findings 1 and 5: member erase claims the erase before
// it purges (a restore and the purge cannot both win), and a larger erase
// answers erase_in_progress until it is done.

const db = () => getDb(env);
const tag = newId().slice(0, 6).toLowerCase();

const member = async (name: string, role: "member" | "admin" = "member") => {
  const l = await login(`${name}-${tag}@x.com`, role);
  return (await getUser(env, l.userId)) as Member;
};
const remove = (id: string) =>
  env.DB.prepare("update users set status = 'removed' where id = ?")
    .bind(id)
    .run();
const code = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e) => (e instanceof ApiError ? e.code : String(e)),
  );
const sealedPage = async (m: Member, folderId: string) => {
  const { id } = await publish(
    env,
    m,
    { title: "T", format: "markdown", content: "memory" } as never,
    null,
    undefined,
    "create",
  );
  await db().update(artifacts).set({ folderId }).where(eq(artifacts.id, id));
  return id;
};
const exists = async (id: string) =>
  (
    await db()
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(eq(artifacts.id, id))
  ).length > 0;
const filesOf = async (id: string) =>
  (await env.FILES.list({ prefix: `files/${id}/` })).objects.length;
const userRow = (id: string) =>
  env.DB.prepare(
    "select status, erased_at as erasedAt, erase_claimed_at as claimed from users where id = ?",
  )
    .bind(id)
    .first<{
      status: string;
      erasedAt: number | null;
      claimed: number | null;
    }>();
async function memoryOf(name: string) {
  const m = await member(name);
  const root = await insertFolder({
    spaceId: m.id,
    createdBy: m.id,
    kind: "sealed",
  });
  const page = await sealedPage(m, root);
  await remove(m.id);
  return { m, root, page };
}

describe("erase and restore race on the claim", () => {
  it("restore commits between the erase's precheck and its claim: nothing is purged, Memory and files stay", async () => {
    const { m, root, page } = await memoryOf("rc-1");
    expect(await filesOf(page)).toBeGreaterThan(0);
    const hooked = hookAfterFirstD1(env, async () => {
      // The restore's commit, after the erase read the row as removed.
      await env.DB.prepare("update users set status = 'active' where id = ?")
        .bind(m.id)
        .run();
    });
    expect(await code(eraseMember(hooked, m.id, SYSTEM_ACTOR))).toBe(
      "member_active",
    );
    expect(await exists(page)).toBe(true);
    expect(await filesOf(page)).toBeGreaterThan(0);
    expect(
      await db().select().from(folders).where(eq(folders.id, root)),
    ).toHaveLength(1);
    const u = await userRow(m.id);
    expect(u?.erasedAt).toBeNull();
    expect(u?.claimed).toBeNull();
  });

  it("the claim commits first: restore is refused with erase_in_progress, and the retry purges from the claim", async () => {
    const admin = await member("rc-adm", "admin");
    const { m, page } = await memoryOf("rc-2");
    expect(await claimErase(env, m.id, 1, "")).toBe(true);
    expect((await userRow(m.id))?.claimed).not.toBeNull();
    expect(await code(restoreMember(env, m.id, admin))).toBe(
      "erase_in_progress",
    );
    expect((await userRow(m.id))?.status).toBe("removed");
    // The claim is held, nothing purged yet; the retry resumes and finishes.
    expect(await exists(page)).toBe(true);
    await eraseMember(env, m.id, SYSTEM_ACTOR);
    expect(await exists(page)).toBe(false);
    expect((await userRow(m.id))?.erasedAt).not.toBeNull();
  });

  it("a restore that wins before any claim: the later erase refuses and the person keeps everything", async () => {
    const admin = await member("rc-adm2", "admin");
    const { m, page } = await memoryOf("rc-3");
    await restoreMember(env, m.id, admin);
    expect(await code(eraseMember(env, m.id, SYSTEM_ACTOR))).toBe(
      "member_active",
    );
    expect(await exists(page)).toBe(true);
    expect(await filesOf(page)).toBeGreaterThan(0);
  });

  it("a refusal before anything is purged gives a fresh claim back", async () => {
    const m = await member("rc-4");
    await publish(
      env,
      m,
      { title: "Plain", format: "markdown", content: "x" } as never,
      null,
      undefined,
      "create",
    );
    await remove(m.id);
    expect(await code(eraseMember(env, m.id, SYSTEM_ACTOR))).toBe(
      "member_owns_artifacts",
    );
    expect((await userRow(m.id))?.claimed).toBeNull();
  });
});

describe("a larger erase is bounded and says so", () => {
  it.each(["pending", "failed"])(
    "settles the current group before reporting a %s page, leaving the next group untouched",
    async (state) => {
      const m = await member(`group-${state}`);
      const root = await insertFolder({
        spaceId: m.id,
        createdBy: m.id,
        kind: "sealed",
      });
      await env.DB.batch(
        Array.from({ length: 5 }, () =>
          env.DB.prepare(
            "insert into artifacts(id,owner_id,space_id,folder_id,title,format,visibility,created_at,updated_at) values(?1,?2,?2,?3,'T','html','private',1,1)",
          ).bind(newId(), m.id, root),
        ),
      );
      const entered = deferred<void>();
      const release = deferred<void>();
      const started: string[] = [];
      let completed = 0;
      const outcome = purgePages(env, m.id, async (_, id) => {
        started.push(id);
        if (started.length === 1) {
          if (state === "failed") throw new Error("failed");
          return false;
        }
        if (started.length === 4) entered.resolve();
        await release.promise;
        completed++;
        return true;
      })
        .then(
          (ok) => (ok ? "done" : "pending"),
          (err: Error) => err.message,
        )
        .then((result) => ({ result, completed }));
      await Promise.race([entered.promise, outcome]);
      try {
        expect(new Set(started).size).toBe(4);
        expect(
          await db().select().from(folders).where(eq(folders.spaceId, m.id)),
        ).toHaveLength(1);
      } finally {
        release.resolve();
      }
      expect(await outcome).toEqual({ result: state, completed: 3 });
      expect(started).toHaveLength(4);
    },
  );

  it("pages: purgeSealed takes at most the bound a call and reports what is left", async () => {
    const m = await member("pb-1");
    const root = await insertFolder({
      spaceId: m.id,
      createdBy: m.id,
      kind: "sealed",
    });
    const pages: string[] = [];
    for (let i = 0; i < 5; i++) pages.push(await sealedPage(m, root));
    const limits = { pages: 2, folders: 50 };
    const live = async () =>
      (await Promise.all(pages.map(exists))).filter(Boolean).length;
    expect(await purgeSealed(env, m.id, limits)).toBe(false);
    expect(await live()).toBe(3);
    expect(await purgeSealed(env, m.id, limits)).toBe(false);
    expect(await live()).toBe(1);
    // The last page and the folders fit in one call.
    expect(await purgeSealed(env, m.id, limits)).toBe(true);
    expect(await live()).toBe(0);
    expect(
      await db().select().from(folders).where(eq(folders.spaceId, m.id)),
    ).toEqual([]);
  });

  it("pages past the bound: erase answers erase_in_progress, never member_owns_artifacts, and the retry finishes", async () => {
    const m = await member("pb-2");
    const root = await insertFolder({
      spaceId: m.id,
      createdBy: m.id,
      kind: "sealed",
    });
    const ids = Array.from({ length: 201 }, () => newId());
    const now = Date.now();
    for (let k = 0; k < ids.length; k += 50)
      await env.DB.batch(
        ids
          .slice(k, k + 50)
          .map((id) =>
            env.DB.prepare(
              "insert into artifacts (id, owner_id, space_id, folder_id, title, format, visibility, created_at, updated_at) values (?1, ?2, ?2, ?3, 'T', 'html', 'private', ?4, ?4)",
            ).bind(id, m.id, root, now),
          ),
      );
    await remove(m.id);
    expect(await code(eraseMember(env, m.id, SYSTEM_ACTOR))).toBe(
      "erase_in_progress",
    );
    const left = (
      await env.DB.prepare(
        "select count(*) as n from artifacts where space_id = ?",
      )
        .bind(m.id)
        .first<{ n: number }>()
    )?.n;
    expect(left).toBe(1);
    await eraseMember(env, m.id, SYSTEM_ACTOR);
    expect((await userRow(m.id))?.erasedAt).not.toBeNull();
  });

  it("a wide tree of empty folders takes several calls, each erase_in_progress, and the claim blocks a restore between them", async () => {
    const admin = await member("fw-adm", "admin");
    const m = await member("fw-1");
    const root = await insertFolder({
      spaceId: m.id,
      createdBy: m.id,
      kind: "sealed",
    });
    const kids = Array.from({ length: 120 }, () => newId());
    const now = Date.now();
    for (let k = 0; k < kids.length; k += 8) {
      const part = kids.slice(k, k + 8);
      await env.DB.batch([
        ...part.map((id) =>
          env.DB.prepare(
            "insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at) values (?1, ?2, ?3, ?4, 'sealed', 2, ?2, ?5, ?5)",
          ).bind(id, m.id, root, `k-${id}`, now),
        ),
        ...part.flatMap((id) => [
          env.DB.prepare(
            "insert into folder_paths (folder_id, ancestor_id, distance) values (?1, ?1, 0)",
          ).bind(id),
          env.DB.prepare(
            "insert into folder_paths (folder_id, ancestor_id, distance) values (?1, ?2, 1)",
          ).bind(id, root),
        ]),
      ]);
    }
    await remove(m.id);
    const codes: (string | null)[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push(await code(eraseMember(env, m.id, SYSTEM_ACTOR)));
      if (codes[i] === null) break;
      expect(await code(restoreMember(env, m.id, admin))).toBe(
        "erase_in_progress",
      );
    }
    expect(codes).toEqual(["erase_in_progress", "erase_in_progress", null]);
    expect(
      await db().select().from(folders).where(eq(folders.spaceId, m.id)),
    ).toEqual([]);
    expect((await userRow(m.id))?.erasedAt).not.toBeNull();
  });
});
