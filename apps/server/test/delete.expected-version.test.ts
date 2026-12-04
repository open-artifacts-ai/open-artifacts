import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { ApiError } from "../src/http/errors.js";
import { softDelete } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// softDelete's expectedVersion (compare-and-set, like #1216 on publish) and reason.

const app = createApp();
let owner: { cookie: string; userId: string };

beforeAll(async () => {
  owner = await login(`del-${newId().slice(0, 6).toLowerCase()}@x.com`);
});

const post = (path: string, body: unknown) =>
  api(app, path, owner.cookie, { method: "POST", body });

const make = async () => {
  const r = await post(R.artifacts, {
    title: "t",
    format: "html",
    content: "<p>a</p>",
  });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
};

const user = async () => {
  const u = await getUser(env, owner.userId);
  if (!u) throw new Error("no user");
  return u;
};

const del = async (
  id: string,
  opts?: { expectedVersion?: number; reason?: string },
) => {
  try {
    await softDelete(env, await user(), id, undefined, opts);
    return null;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
};

const deletedAt = async (id: string) =>
  (
    await env.DB.prepare("select deleted_at d from artifacts where id = ?")
      .bind(id)
      .first<{ d: number | null }>()
  )?.d ?? null;

const auditRows = async (id: string) =>
  (
    await env.DB.prepare(
      "select detail from audit_events where target_id = ? and action = 'artifact.delete'",
    )
      .bind(id)
      .all<{ detail: string }>()
  ).results.map((r) => JSON.parse(r.detail) as Record<string, unknown>);

const searchRows = async (id: string) =>
  (
    await env.DB.prepare(
      "select count(*) n from artifact_search where rowid = (select rowid from artifacts where id = ?)",
    )
      .bind(id)
      .first<{ n: number }>()
  )?.n;

describe("softDelete expectedVersion", () => {
  it("a stale expectedVersion is version_conflict naming the current version, and deletes nothing", async () => {
    const id = await make();
    await post(R.versions(id), { format: "html", content: "<p>b</p>" });
    const e = await del(id, { expectedVersion: 1 });
    expect(e?.code).toBe("version_conflict");
    expect(e?.details).toMatchObject({ currentVersion: 2 });
    expect(await deletedAt(id)).toBeNull();
    expect(await auditRows(id)).toEqual([]);
    expect(await searchRows(id)).toBe(1);
  });

  it("a matching expectedVersion deletes", async () => {
    const id = await make();
    expect(await del(id, { expectedVersion: 1 })).toBeNull();
    expect(await deletedAt(id)).not.toBeNull();
    expect(await auditRows(id)).toHaveLength(1);
    expect(await searchRows(id)).toBe(0);
  });

  it("an already deleted artifact is not_found", async () => {
    const id = await make();
    expect(await del(id)).toBeNull();
    expect((await del(id, { expectedVersion: 1 }))?.code).toBe("not_found");
  });

  it("two concurrent deletes with the same expectedVersion: one wins, one conflicts or is not found", async () => {
    const id = await make();
    const rs = await Promise.all([
      del(id, { expectedVersion: 1 }),
      del(id, { expectedVersion: 1 }),
    ]);
    expect(rs.filter((r) => r === null)).toHaveLength(1);
    const lost = rs.find((r) => r !== null);
    expect(["version_conflict", "not_found"]).toContain(lost?.code);
    expect(await auditRows(id)).toHaveLength(1);
  });

  it("an expectedVersion that is not a positive whole number is bad_request and deletes nothing", async () => {
    const id = await make();
    for (const v of [1.5, 0, -1, Number.NaN]) {
      expect((await del(id, { expectedVersion: v }))?.code).toBe("bad_request");
    }
    expect(await deletedAt(id)).toBeNull();
  });

  it("reason lands in the audit row's detail", async () => {
    const id = await make();
    expect(
      await del(id, { expectedVersion: 1, reason: "no longer true" }),
    ).toBeNull();
    expect(await auditRows(id)).toEqual([{ note: "no longer true" }]);
  });

  it("a reason over 200 characters is refused and deletes nothing", async () => {
    const id = await make();
    const e = await del(id, { reason: "x".repeat(201) });
    expect(e?.code).toBe("bad_request");
    expect(await deletedAt(id)).toBeNull();
    expect(await del(id, { reason: "x".repeat(200) })).toBeNull();
  });

  it("without options it behaves as before: deletes, audits once, a second delete is not_found", async () => {
    const id = await make();
    expect(await del(id)).toBeNull();
    expect(await auditRows(id)).toEqual([{}]);
    expect((await del(id))?.code).toBe("not_found");
    expect(await auditRows(id)).toHaveLength(1);
  });

  it("the REST route stays as it was: no new input", async () => {
    const id = await make();
    const r = await api(
      app,
      `${R.artifact(id)}?expectedVersion=9`,
      owner.cookie,
      {
        method: "DELETE",
      },
    );
    expect(r.status).toBeLessThan(300);
    expect(await deletedAt(id)).not.toBeNull();
  });
});

describe("softDelete re-checks delete authority in the same write (#1218)", () => {
  it("a transfer between the authorization and the batch: the successor's artifact, search row and follows survive, not_found, no delete audit", async () => {
    const id = await make();
    const successor = await login(
      `succ-${newId().slice(0, 6).toLowerCase()}@x.com`,
    );
    await env.DB.prepare(
      "insert into follows (user_id, artifact_id, namespace, agent_name, created_at) values (?, ?, 'ns-x', 'a', ?)",
    )
      .bind(successor.userId, id, Date.now())
      .run();
    const arrived = deferred<void>();
    const release = deferred<void>();
    // Signal-controlled: the first batch (the delete's) waits until the test
    // has transferred the artifact.
    const db = new Proxy(env.DB, {
      get(t, k) {
        if (k === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            arrived.resolve();
            await release.promise;
            return t.batch(stmts);
          };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const racing = softDelete(
      { ...env, DB: db } as typeof env,
      await user(),
      id,
      undefined,
      { expectedVersion: 1 },
    ).then(
      () => null,
      (e: unknown) => e as ApiError,
    );
    await arrived.promise;
    // Transfer needs the spaces feature on.
    const t = await api(
      app,
      R.transferArtifact(id),
      owner.cookie,
      { method: "POST", body: { userId: successor.userId } },
      { ...(env as object), PLAN: "paid", FEATURES: "spaces" },
    );
    expect(t.status).toBe(200);
    release.resolve();
    const e = await racing;
    expect(e?.code).toBe("not_found");
    expect(e?.details).toBeUndefined();
    expect(await deletedAt(id)).toBeNull();
    expect(await searchRows(id)).toBe(1);
    expect(await auditRows(id)).toEqual([]);
    const f = await env.DB.prepare(
      "select count(*) n from follows where artifact_id = ?",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(f?.n).toBe(1);
  });
});

function deferred<T>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
