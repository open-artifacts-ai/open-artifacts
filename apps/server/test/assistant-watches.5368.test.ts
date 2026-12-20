import { env } from "cloudflare:workers";
import { MICRO_USD_PER_AI_CREDIT, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  claimWatchEvent,
  endWatch,
  enqueueWatchEvent,
  insertWatch,
  ownerWatches,
  runningWatch,
  settleWatch,
  type WatchInput,
} from "../src/ai/watch-store.js";
import {
  restoreMember,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../src/services/members.js";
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
    expect(await claimWatchEvent(db, id, cap - 42, now)).toMatchObject({
      running: "two",
      reserved: cap - 42,
    });
    expect(await settleWatch(db, id, "two", cap - 42, null, now)).toMatchObject(
      { state: "cap", used: cap },
    );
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
