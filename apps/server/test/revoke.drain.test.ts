import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { getDb } from "../src/db/client.js";
import { artifacts } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import type { UserPresence } from "../src/runtime/presence.js";
import {
  closeRuntimeSockets,
  closeRuntimeTargets,
  MAX_CLOSE,
  revokeUserLiveResult,
} from "../src/runtime/revoke.js";
import {
  BACKSTOP_GRANT_TARGETS,
  BACKSTOP_QUERIES,
  DRAIN_RETRY_MS,
  DRAIN_TARGETS,
  drainQueries,
  drainRevokeOutbox,
  PENDING_MAX_AGE_MS,
  REVOKE_DRAINER,
  requestDrainer,
  revokeOutboxBackstop,
  withRevokeDrain,
} from "../src/runtime/revoke-outbox.js";
import { makeFolder, trashFolder } from "../src/services/folders.js";
import {
  type MaintenanceRequest,
  runMaintenance,
} from "../src/services/maintenance.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

// #1499 slice 1, stage C: "Revocation" of the share-row contract. A write that
// shrinks access leaves who and what to close in revoke_outbox, in its own
// batch before it mutates; the request drains after the commit; the drainer
// DO's alarm (set before the batch, guarded by a pending marker) drains one
// budget per run; only acknowledged entries are deleted; the daily cron is the
// backstop.

const tag = newId().slice(0, 6).toLowerCase();
const db = () => getDb(env);

let own: Member;
const drainerStub = () => {
  const ns = env.USER_PRESENCE;
  if (!ns) throw new Error("USER_PRESENCE unbound");
  return ns.get(
    ns.idFromName(REVOKE_DRAINER),
  ) as unknown as DurableObjectStub<UserPresence>;
};
const inDrainer = <T>(cb: (p: UserPresence) => T | Promise<T>) =>
  runInDurableObject(drainerStub(), cb);
/** The runtime must not fire an alarm on its own mid-test. */
const FAR = () => Date.now() + 3_600_000;

const outboxCount = async () =>
  (
    await env.DB.prepare("select count(*) n from revoke_outbox").first<{
      n: number;
    }>()
  )?.n ?? 0;

async function mkPages(
  n: number,
  folderId: string | null = null,
): Promise<string[]> {
  const ids = Array.from({ length: n }, () => newId());
  const now = Date.now();
  for (const id of ids)
    await db().insert(artifacts).values({
      id,
      ownerId: own.id,
      spaceId: own.id,
      folderId,
      title: id,
      format: "html",
      visibility: "private",
      createdAt: now,
      updatedAt: now,
    });
  return ids;
}
async function addEntries(
  kind: "user" | "artifact",
  targets: string[],
  reason = "folder_trash",
  createdAt = Date.now(),
) {
  for (const t of targets)
    await env.DB.prepare(
      "insert into revoke_outbox (id, kind, target_id, reason, created_at) values (?, ?, ?, ?, ?)",
    )
      .bind(newId(), kind, t, reason, createdAt)
      .run();
}
const clearOutbox = () => env.DB.prepare("delete from revoke_outbox").run();
// Unit binding overrides do not cross a real DO RPC. Delegate the fixed child
// body using this fixture's bindings; real RPC/ledger tests remain separate.
function fixedChildWithBindings(e: Env): Env {
  const real = e.DIRECTORY_SYNC;
  if (!real) throw new Error("missing_fixed_maintenance_binding");
  let tail: Promise<unknown> = Promise.resolve();
  e.DIRECTORY_SYNC = new Proxy(real, {
    get(target, key) {
      if (key === "get")
        return (...args: Parameters<typeof real.get>) => {
          const stub = target.get(...args);
          return new Proxy(stub, {
            get(child, method) {
              if (method === "maintenance")
                return (request: MaintenanceRequest) => {
                  const work = tail.then(() => runMaintenance(e, request));
                  tail = work.catch(() => {});
                  return work;
                };
              const value = Reflect.get(child, method, child);
              return typeof value === "function" ? value.bind(child) : value;
            },
          });
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return e;
}

const closedAt = (id: string) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    (o) => o.accessChangedAt(),
  );
const held = () => {
  const jobs: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => void jobs.push(p) },
    run: () => Promise.all(jobs),
  };
};

beforeAll(async () => {
  const { userId } = await login(`own-${tag}@x.com`);
  own = (await getUser(env, userId)) as Member;
});
afterEach(async () => {
  await clearOutbox();
  vi.restoreAllMocks();
});

describe("close helpers return a result per target", () => {
  it("closeRuntimeTargets lists each target; closeRuntimeSockets logs a truncation past MAX_CLOSE", async () => {
    const ids = [newId(), newId()];
    const rs = await closeRuntimeTargets(env, ids, "x");
    expect(rs).toEqual(ids.map((id) => ({ id, ok: true })));
    expect(await closedAt(ids[0] as string)).not.toBeNull();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const many = Array.from({ length: MAX_CLOSE + 3 }, () => newId());
    expect(await closeRuntimeTargets(env, many, "x")).toHaveLength(MAX_CLOSE);
    await closeRuntimeSockets(env, many, "x");
    const alerts = warn.mock.calls.filter((c) =>
      String(c[0]).includes("close_sockets_truncated"),
    );
    expect(alerts.length).toBe(2);
    expect(JSON.parse(String(alerts[0]?.[0]))).toMatchObject({
      evt: "close_sockets_truncated",
      total: MAX_CLOSE + 3,
      cap: MAX_CLOSE,
    });
  });

  it("revokeUserLiveResult is ok when the presence DO acknowledged, not ok without the binding", async () => {
    expect(await revokeUserLiveResult(env, own.id, "x")).toEqual({
      id: own.id,
      ok: true,
    });
    const noPresence = {
      ...(env as object),
      USER_PRESENCE: undefined,
    } as unknown as Env;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await revokeUserLiveResult(noPresence, own.id, "x")).toEqual({
      id: own.id,
      ok: false,
    });
  });
});

describe("the outbox and its drain", () => {
  it("a folder trash leaves the pages in the outbox in its own batch; the request's drain closes them and deletes them", async () => {
    const f = await makeFolder(env, own, { name: `Drain ${newId()}` });
    const ids = await mkPages(3, f.id);
    const real = requestDrainer.run;
    let go: () => void = () => {};
    const gate = new Promise<void>((r) => {
      go = r;
    });
    // The request's drain is held back, to see what the batch itself wrote.
    requestDrainer.run = async (e) => {
      await gate;
      return real(e);
    };
    onTestFinished(() => {
      requestDrainer.run = real;
    });
    const h = held();
    await trashFolder(env, own, f.id, h.ctx);
    // Captured by the batch; the drain waits in waitUntil.
    const rows = await env.DB.prepare(
      "select kind, reason from revoke_outbox where target_id in (select value from json_each(?))",
    )
      .bind(JSON.stringify(ids))
      .all<{ kind: string; reason: string }>();
    expect(rows.results).toHaveLength(3);
    expect(new Set(rows.results.map((r) => `${r.kind}:${r.reason}`))).toEqual(
      new Set(["artifact:folder_trash"]),
    );
    for (const id of ids) expect(await closedAt(id)).toBeNull();
    go();
    await h.run();
    for (const id of ids) expect(await closedAt(id)).not.toBeNull();
    expect(
      await env.DB.prepare(
        "select count(*) n from revoke_outbox where target_id in (select value from json_each(?))",
      )
        .bind(JSON.stringify(ids))
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
  });

  it("with the request's drain dead, the alarm set before the batch closes the sockets", async () => {
    const f = await makeFolder(env, own, { name: `Alarm ${newId()}` });
    const ids = await mkPages(2, f.id);
    await inDrainer(async (p) => {
      p.now = FAR;
    });
    // The request dies after the commit: its drain never runs.
    const real = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: true,
    });
    onTestFinished(() => {
      requestDrainer.run = real;
    });
    await trashFolder(env, own, f.id, { waitUntil: () => {} });
    // The marker is gone (the batch finished) and an alarm is waiting.
    expect(await inDrainer((p) => p.pendingWrites())).toEqual([]);
    expect(
      await runInDurableObject(drainerStub(), (_p, state) =>
        state.storage.getAlarm(),
      ),
    ).not.toBeNull();
    for (const id of ids) expect(await closedAt(id)).toBeNull();
    expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
    for (const id of ids) expect(await closedAt(id)).not.toBeNull();
    expect(await outboxCount()).toBe(0);
  });

  it("an alarm that fires before the batch commits keeps the marker and drains after the request dies (early alarm, lost request)", async () => {
    const t0 = Date.now();
    await inDrainer(async (p) => {
      p.now = () => t0;
      await p.markPending("w-early");
    });
    // The alarm fires with an empty outbox and a fresh marker: it re-arms.
    expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
    const next = await runInDurableObject(drainerStub(), (_p, s) =>
      s.storage.getAlarm(),
    );
    expect(next).not.toBeNull();
    expect(await inDrainer((p) => p.pendingWrites())).toHaveLength(1);
    // The batch commits, the request dies before it clears or drains.
    const [page] = await mkPages(1);
    await addEntries("artifact", [page as string]);
    expect(await closedAt(page as string)).toBeNull();
    expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
    expect(await closedAt(page as string)).not.toBeNull();
    expect(await outboxCount()).toBe(0);
    // The marker stays while it is young, so the drainer keeps watching ...
    expect(
      await runInDurableObject(drainerStub(), (_p, s) => s.storage.getAlarm()),
    ).not.toBeNull();
    // ... and a marker past its 10 minutes is cleared after one last drain.
    await inDrainer(async (p) => {
      p.now = () => t0 + PENDING_MAX_AGE_MS + 1;
    });
    expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
    expect(await inDrainer((p) => p.pendingWrites())).toEqual([]);
    expect(
      await runInDurableObject(drainerStub(), (_p, s) => s.storage.getAlarm()),
    ).toBeNull();
  });

  it("withRevokeDrain sets the marker and the alarm before the write runs, not after", async () => {
    await runInDurableObject(drainerStub(), (_p, s) => s.storage.deleteAlarm());
    const pendingBefore = (await inDrainer((p) => p.pendingWrites())).length;
    let seen: { pending: number; alarm: number | null } | null = null;
    await withRevokeDrain(
      env,
      undefined,
      async () => {
        // The request is inside its write: the batch is not sent yet.
        seen = {
          pending: (await inDrainer((p) => p.pendingWrites())).length,
          alarm: await runInDurableObject(drainerStub(), (_p, s) =>
            s.storage.getAlarm(),
          ),
        };
        return 1;
      },
      { drain: false },
    );
    expect(seen).not.toBeNull();
    const at = seen as unknown as { pending: number; alarm: number | null };
    expect(at.pending).toBe(pendingBefore + 1);
    expect(at.alarm).not.toBeNull();
    // After the write the marker is gone.
    expect(await inDrainer((p) => p.pendingWrites())).toHaveLength(
      pendingBefore,
    );
  });

  // An idle drainer (no marker, no alarm) whose marker cannot be recorded:
  // the write must not be sent, because nothing would wake the outbox.
  const brokenMarker = () => {
    const calls = { mark: 0, clear: 0 };
    const e = {
      ...(env as object),
      USER_PRESENCE: {
        idFromName: () => "x",
        get: () => ({
          markPending: async () => {
            calls.mark++;
            throw new Error("marker down");
          },
          clearPending: async () => {
            calls.clear++;
          },
        }),
      },
    } as unknown as Env;
    return { e, calls };
  };

  it("a failed marker on an idle drainer refuses the write with a retryable error and sends nothing", async () => {
    const { e, calls } = brokenMarker();
    let sent = 0;
    const err = await withRevokeDrain(e, undefined, async () => {
      sent++;
      return 1;
    }).catch((x: unknown) => x);
    expect(err).toMatchObject({ code: "storage_unavailable" });
    expect(sent).toBe(0);
    expect(calls.mark).toBe(1);
  });

  it("a folder trash with a failed marker changes nothing: the folder stays live and no outbox row exists", async () => {
    const f = await makeFolder(env, own, { name: `no marker ${newId()}` });
    const before = await outboxCount();
    const { e } = brokenMarker();
    await expect(trashFolder(e, own, f.id)).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    const row = await env.DB.prepare(
      "select deleted_at d from folders where id = ?",
    )
      .bind(f.id)
      .first<{ d: number | null }>();
    expect(row?.d).toBeNull();
    expect(await outboxCount()).toBe(before);
  });

  it("without a context the request awaits its own drain; with one it is left to waitUntil", async () => {
    const real = requestDrainer.run;
    let finished = 0;
    requestDrainer.run = async () => {
      await Promise.resolve();
      finished++;
      return { closed: 0, failed: 0, remaining: false };
    };
    onTestFinished(() => {
      requestDrainer.run = real;
    });
    await withRevokeDrain(env, undefined, async () => 1);
    expect(finished).toBe(1);
    const jobs: Promise<unknown>[] = [];
    await withRevokeDrain(
      env,
      { waitUntil: (p: Promise<unknown>) => void jobs.push(p) },
      async () => 1,
    );
    expect(jobs).toHaveLength(1);
    await Promise.all(jobs);
    expect(finished).toBe(2);
  });

  it("an alarm run does not delete the alarm that clearPending set for entries committed during its drain", async () => {
    const [page] = await mkPages(1);
    await inDrainer(async (p) => {
      await p.markPending("w-late");
      // The run's drain reads D1 and returns "nothing left" while a write
      // commits and its clearPending runs: it sees the entry and arms an alarm.
      p.drainer = async () => {
        await addEntries("artifact", [page as string]);
        await p.clearPending("w-late");
        return { remaining: false };
      };
    });
    onTestFinished(() =>
      inDrainer((p) => {
        p.drainer = drainRevokeOutbox;
      }),
    );
    expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
    // The marker is gone and the run saw no entries: only clearPending's alarm covers them.
    expect(await inDrainer((p) => p.pendingWrites())).toEqual([]);
    expect(
      await runInDurableObject(drainerStub(), (_p, s) => s.storage.getAlarm()),
    ).not.toBeNull();
    // That alarm drains them.
    await inDrainer((p) => {
      p.drainer = drainRevokeOutbox;
    });
    expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
    expect(await closedAt(page as string)).not.toBeNull();
    expect(await outboxCount()).toBe(0);
  });

  it("the daily backstop runs the drains its slot pays for on Free (one) and leaves the rest of a backlog to the alarm", async () => {
    const budget = DRAIN_TARGETS.free;
    // Free: 2 fixed + one run of drainQueries(1) = 10; a second would pass the slot.
    expect(2 + drainQueries(BACKSTOP_GRANT_TARGETS.free)).toBe(
      BACKSTOP_QUERIES.free,
    );
    const pages = await mkPages(budget * 2 + 5);
    await addEntries("artifact", pages);
    expect(await revokeOutboxBackstop(env, Date.now())).toBe(budget + 5);
    // A slot too small for the empty check and the closing count starts nothing.
    expect(await revokeOutboxBackstop(env, Date.now(), 1)).toBe(0);
    expect(await outboxCount()).toBe(budget + 5);
    // Paid has the room: the same call drains the rest.
    const paid = { ...(env as object), PLAN: "paid" } as unknown as Env;
    expect(await revokeOutboxBackstop(paid, Date.now())).toBe(0);
  });

  it("a backlog of three budgets drains in three alarm runs", async () => {
    const budget = DRAIN_TARGETS.free; // the test env is not on a paid plan
    const pages = await mkPages(budget * 2 + 5);
    await addEntries("artifact", pages);
    await inDrainer(async (p) => {
      p.now = FAR;
      await p.markPending("w-backlog");
      await p.clearPending("w-backlog");
    });
    const left: number[] = [];
    for (let i = 0; i < 3; i++) {
      expect(await runDurableObjectAlarm(drainerStub())).toBe(true);
      left.push(await outboxCount());
    }
    expect(left).toEqual([budget + 5, 5, 0]);
    // Empty and no marker: nothing re-armed it.
    expect(
      await runInDurableObject(drainerStub(), (_p, s) => s.storage.getAlarm()),
    ).toBeNull();
    for (const id of pages) expect(await closedAt(id)).not.toBeNull();
  });

  it("only acknowledged entries are deleted; a failed close stays with attempts + 1", async () => {
    const [page] = await mkPages(1);
    await addEntries("artifact", [page as string]);
    await addEntries("user", [own.id]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Without the presence binding the user's close cannot be acknowledged.
    const noPresence = {
      ...(env as object),
      USER_PRESENCE: undefined,
    } as unknown as Env;
    const r = await drainRevokeOutbox(fixedChildWithBindings(noPresence));
    expect(r).toMatchObject({ closed: 1, failed: 1, remaining: true });
    const rows = await env.DB.prepare(
      "select kind, target_id as t, attempts from revoke_outbox",
    ).all<{ kind: string; t: string; attempts: number }>();
    expect(rows.results).toEqual([{ kind: "user", t: own.id, attempts: 1 }]);
    // With the binding the retry is acknowledged and the entry goes.
    expect(await drainRevokeOutbox(env)).toMatchObject({
      closed: 1,
      failed: 0,
      remaining: false,
    });
    expect(await outboxCount()).toBe(0);
  });

  it("the daily backstop drains and alerts on an entry older than 10 minutes that survives", async () => {
    const [page] = await mkPages(1);
    const old = Date.now() - 11 * 60_000;
    await addEntries("artifact", [page as string], "folder_trash", old);
    await addEntries("user", [own.id], "folder_unshare", old);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const noPresence = {
      ...(env as object),
      USER_PRESENCE: undefined,
    } as unknown as Env;
    // The user entry cannot be closed: the page one drains, the user one is stale.
    expect(
      await revokeOutboxBackstop(
        fixedChildWithBindings(noPresence),
        Date.now(),
      ),
    ).toBe(1);
    const alert = warn.mock.calls
      .map((c) => String(c[0]))
      .find((c) => c.includes("revoke_outbox_stale"));
    expect(JSON.parse(alert ?? "{}")).toMatchObject({
      evt: "revoke_outbox_stale",
      count: 1,
    });
    // A healthy drainer empties it, with no alert.
    warn.mockClear();
    expect(await revokeOutboxBackstop(env, Date.now())).toBe(0);
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("revoke_outbox_stale")),
    ).toBe(false);
  });

  it("the drainer name is no user's: it refuses a user's calls", async () => {
    await expect(inDrainer((p) => p.touch("a", Date.now()))).rejects.toThrow();
    await expect(inDrainer((p) => p.closeAll("x"))).rejects.toThrow();
    const ns = env.USER_PRESENCE;
    const other = ns?.get(
      ns.idFromName(`u-${newId()}`),
    ) as unknown as DurableObjectStub<UserPresence>;
    await expect(
      runInDurableObject(other, (p) => p.markPending("w")),
    ).rejects.toThrow();
  });

  it("the retry delay is 30 seconds", () => {
    expect(DRAIN_RETRY_MS).toBe(30_000);
  });
});
