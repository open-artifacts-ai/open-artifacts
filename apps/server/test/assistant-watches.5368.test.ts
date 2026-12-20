import { env } from "cloudflare:workers";
import { MICRO_USD_PER_AI_CREDIT, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  claimWatchEvent,
  endWatch,
  enqueueWatchEvent,
  insertWatch,
  MAX_ACTIVE_WATCHES,
  ownerWatches,
  runningWatch,
  settleWatch,
  WATCH_COOLDOWN_MS,
  type WatchInput,
} from "../src/ai/watch-store.js";
import { applyGroupDiff } from "../src/directory/apply.js";
import { disconnectGithubApp } from "../src/services/github-app.js";
import {
  restoreMember,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../src/services/members.js";
import {
  deleteRestrictedGroup,
  putRestrictedGroup,
  setMemberRestricted,
} from "../src/services/spaces.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

const start = 1_800_000_000_000;
const now = start + 100;
const db = env.DB;
async function fixture() {
  const { userId: owner } = await login(
    `watch-${newId().toLowerCase()}@x.com`,
    "member",
  );
  const input: WatchInput = {
    operation: newId(),
    destination: newId(),
    thread: newId(),
    request: newId(),
    source: newId(),
    event: "comment",
    hours: 1,
    credits: 1,
  };
  const row = await insertWatch(db, owner, input, start);
  return {
    owner,
    input,
    ...{ id: row.id, expires: row.expires, cap: row.cap },
  };
}
describe("personal watch limits (#5368)", () => {
  it("rejects guest creation without allocating a row", async () => {
    const { input } = await fixture();
    const guest = await login(`guest-${newId().toLowerCase()}@x.com`, "guest");
    await expect(
      insertWatch(db, guest.userId, input, now),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await ownerWatches(db, guest.userId, now)).toEqual([]);
  });
  it.each(["removed", "suspended"] as const)(
    "permanently pauses watches when the owner becomes %s",
    async (state) => {
      const { id, owner, input } = await fixture();
      await setUserStatus(
        env,
        owner,
        state,
        state === "removed" ? "admin_remove" : "admin_suspend",
        SYSTEM_ACTOR,
      );
      await expect(
        insertWatch(db, owner, { ...input, operation: newId() }, now),
      ).rejects.toMatchObject({ code: "forbidden" });
      if (state === "removed") {
        const admin = await login(
          `admin-${newId().toLowerCase()}@x.com`,
          "admin",
        );
        const actor = await getUser(env, admin.userId);
        if (!actor) throw new Error("Missing admin fixture");
        await restoreMember(env, owner, actor);
      } else
        await setUserStatus(
          env,
          owner,
          "active",
          "admin_restore",
          SYSTEM_ACTOR,
        );
      expect(
        await db
          .prepare("select status from users where id=?")
          .bind(owner)
          .first("status"),
      ).toBe("active");
      expect(await enqueueWatchEvent(db, id, "later", now, now)).toBe(false);
      expect(await endWatch(db, owner, id, "stopped")).toMatchObject({
        state: "access",
      });
    },
  );
  it("binds the save to its owner and exact parameters without extending expiry", async () => {
    const { owner, input, id, expires } = await fixture();
    expect(await insertWatch(db, owner, input, now)).toMatchObject({
      id,
      expires,
    });
    await expect(
      insertWatch(db, owner, { ...input, credits: 2 }, now),
    ).rejects.toMatchObject({ code: "conflict" });
    for (const changes of [
      { hours: 3 },
      { credits: 0 },
      { credits: 1.5 },
      { event: "all" },
      { owner: "spoof" },
    ]) {
      await expect(
        insertWatch(db, owner, { ...input, ...changes } as WatchInput, now),
      ).rejects.toThrow();
    }
    expect(await ownerWatches(db, newId(), now)).toEqual([]);
    expect(await endWatch(db, newId(), id, "stopped")).toBeNull();
    for (let i = 0; i < 2; i++)
      expect(await endWatch(db, owner, id, "stopped")).toMatchObject({
        state: "stopped",
      });
    expect(await insertWatch(db, owner, input, now)).toMatchObject({
      state: "stopped",
    });
    expect(await enqueueWatchEvent(db, id, "later", now, now)).toBe(false);
  });
  it("reserves once under contention and services queued events in order", async () => {
    const { id, owner, cap } = await fixture();
    expect(cap).toBe(MICRO_USD_PER_AI_CREDIT);
    expect(await enqueueWatchEvent(db, id, "two", now, now)).toBe(true);
    expect(await enqueueWatchEvent(db, id, "one", now - 1, now)).toBe(true);
    const claims = await Promise.all([
      claimWatchEvent(db, id, cap, now),
      claimWatchEvent(db, id, cap, now),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({
      running: "one",
      reserved: cap,
      used: 0,
    });
    expect(await settleWatch(db, id, "two", 42, null, now)).toBeNull();
    expect(await settleWatch(db, id, "one", cap + 1, null, now)).toBeNull();
    expect(await settleWatch(db, id, "one", 42, null, now)).toMatchObject({
      used: 42,
      reserved: 0,
    });
    expect(await settleWatch(db, id, "one", 42, null, now)).toBeNull();
    expect(await enqueueWatchEvent(db, id, "one", now, now)).toBe(false);
    expect(await claimWatchEvent(db, id, cap - 42, now)).toBeNull();
    expect(
      await claimWatchEvent(db, id, cap - 42, now + WATCH_COOLDOWN_MS),
    ).toMatchObject({
      running: "two",
      reserved: cap - 42,
    });
    expect(
      await settleWatch(db, id, "two", cap - 42, null, now + WATCH_COOLDOWN_MS),
    ).toMatchObject({ state: "cap", used: cap });
    expect((await ownerWatches(db, owner, now))[0]).toMatchObject({
      reserved: 0,
      state: "cap",
    });
  });
  it("blocks pending runs on stop and still accounts for incurred charges", async () => {
    const { id, owner } = await fixture();
    await enqueueWatchEvent(db, id, "first", now, now);
    await enqueueWatchEvent(db, id, "second", now + 1, now + 1);
    await claimWatchEvent(db, id, 100, now + 1);
    expect(await runningWatch(db, id, "first", now + 1)).toBeTruthy();
    await endWatch(db, owner, id, "stopped");
    expect(await runningWatch(db, id, "first", now + 2)).toBeNull();
    expect(
      await settleWatch(db, id, "first", 50, "failed", now + 3),
    ).toMatchObject({ used: 50, reserved: 0, state: "stopped" });
    expect(await claimWatchEvent(db, id, 100, now + 4)).toBeNull();
  });
  it("rejects stale, future and expired deliveries and closes a queued watch on expiry", async () => {
    const { owner, id, expires } = await fixture();
    for (const occurred of [start - 1, start, now + 1])
      expect(await enqueueWatchEvent(db, id, "bad", occurred, now)).toBe(false);
    expect(await enqueueWatchEvent(db, id, "a", now, now)).toBe(true);
    expect(await enqueueWatchEvent(db, id, "b", expires, expires)).toBe(false);
    expect(await claimWatchEvent(db, id, 100, expires)).toBeNull();
    expect((await ownerWatches(db, owner, expires))[0].state).toBe("expired");
    expect(await endWatch(db, owner, id, "stopped")).toMatchObject({
      state: "expired",
    });
  });
  it("never restarts after access loss, unbounded pricing, an abandoned run or an insufficient cap", async () => {
    const { owner, id, cap } = await fixture();
    await enqueueWatchEvent(db, id, "one", now, now);
    await expect(claimWatchEvent(db, id, 0, now)).rejects.toThrow();
    expect(await claimWatchEvent(db, id, cap + 1, now)).toBeNull();
    expect((await ownerWatches(db, owner, now))[0].state).toBe("cap");
    expect(await endWatch(db, owner, id, "stopped")).toMatchObject({
      state: "cap",
    });
    const other = await fixture();
    await enqueueWatchEvent(db, other.id, "one", now, now);
    await claimWatchEvent(db, other.id, 42, now);
    expect(await runningWatch(db, other.id, "one", now + 120000)).toBeNull();
    expect(await claimWatchEvent(db, other.id, 42, now + 120000)).toBeNull();
    expect((await ownerWatches(db, other.owner, now + 120000))[0].state).toBe(
      "failed",
    );
    const paused = await fixture();
    await endWatch(db, paused.owner, paused.id, "access");
    expect(await enqueueWatchEvent(db, paused.id, "later", now, now)).toBe(
      false,
    );
  });
});
it("atomically caps racing creates, prevents duplicates and keeps active controls above history", async () => {
  const f = await fixture();
  const create = () =>
    insertWatch(
      db,
      f.owner,
      { ...f.input, operation: newId(), source: newId() },
      now,
    );
  await expect(
    insertWatch(db, f.owner, { ...f.input, operation: newId() }, now),
  ).rejects.toMatchObject({ code: "conflict" });
  const results = await Promise.allSettled(
    Array.from({ length: MAX_ACTIVE_WATCHES + 2 }, create),
  );
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(
    MAX_ACTIVE_WATCHES - 1,
  );
  expect((await insertWatch(db, f.owner, f.input, now)).id).toBe(f.id);
  const first = (await ownerWatches(db, f.owner, now)).find(
    (x) => x.id !== f.id,
  );
  if (!first) throw Error("missing second task");
  await endWatch(db, f.owner, first.id, "stopped");
  for (let i = 0; i < 15; i++) {
    const w = await insertWatch(
      db,
      f.owner,
      { ...f.input, operation: newId(), source: newId() },
      now + 1 + i,
    );
    await endWatch(db, f.owner, w.id, "stopped");
  }
  const rows = await ownerWatches(db, f.owner, now + 20, first.operation);
  expect(rows).toHaveLength(MAX_ACTIVE_WATCHES + 5);
  expect(
    rows.slice(0, MAX_ACTIVE_WATCHES - 1).every((r) => r.state === "watching"),
  ).toBe(true);
  expect(rows.some((r) => r.id === f.id)).toBe(true);
  expect(rows.some((r) => r.id === first.id)).toBe(true);
});
it("expires an old save even when retried before listing", async () => {
  const f = await fixture();
  expect(await insertWatch(db, f.owner, f.input, f.expires)).toMatchObject({
    id: f.id,
    state: "expired",
  });
});
it.each(["manual", "group", "membership"])(
  "permanently stops on %s restriction",
  async (mode) => {
    const f = await fixture();
    const admin = await login(`admin-${newId().toLowerCase()}@x.com`, "admin");
    const actor = await getUser(env, admin.userId);
    if (!actor) throw Error("no admin");
    const google = { ...env, FEATURES: "spaces,sync_google" };
    const group = newId();
    const sync = { kind: "sync", id: null } as const;
    await db
      .prepare("insert into directory_groups (group_id,email) values (?,?)")
      .bind(group, group.toLowerCase() + "@x.com")
      .run();
    if (mode === "manual") await setMemberRestricted(env, actor, f.owner, true);
    else {
      if (mode === "group")
        await db
          .prepare(
            "insert into directory_members (group_id,user_id) values (?,?)",
          )
          .bind(group, f.owner)
          .run();
      await putRestrictedGroup(google, actor, group);
      if (mode === "membership")
        await applyGroupDiff(google, group, [f.owner], [], sync);
    }
    await expect(
      insertWatch(db, f.owner, { ...f.input, operation: newId() }, now),
    ).rejects.toMatchObject({ code: "forbidden" });
    if (mode === "manual")
      await setMemberRestricted(env, actor, f.owner, false);
    else await deleteRestrictedGroup(google, actor, group);
    expect(await insertWatch(db, f.owner, f.input, now)).toMatchObject({
      state: "access",
    });
  },
);
it("disconnect stops only repository watches", async () => {
  const f = await fixture();
  const actor = await getUser(env, f.owner);
  if (!actor) throw Error("no member");
  const input = {
    ...f.input,
    operation: newId(),
    source: "demo/private",
    event: "pr_merged" as const,
  };
  await insertWatch(db, f.owner, input, now);
  await disconnectGithubApp(env, actor);
  expect(await insertWatch(db, f.owner, input, now)).toMatchObject({
    state: "access",
  });
  expect(await insertWatch(db, f.owner, f.input, now)).toMatchObject({
    state: "watching",
  });
});
