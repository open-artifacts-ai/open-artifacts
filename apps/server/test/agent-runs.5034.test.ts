import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  AGENT_ACTION_COOLDOWN_MS,
  AGENT_RUN_LIMIT,
  type AgentRun,
  newId,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { type AgentRunInput, AgentRuns } from "../src/runtime/agent-runs.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";

const HOUR = 3600_000;
const t = Date.UTC(2026, 1, 1);
const inputs = (actor = newId()): AgentRunInput => ({
  version: 1,
  actor,
  owner: newId(),
  identityId: newId(),
  linkedAt: null,
});
const fresh = () =>
  runtimeStub(env, newId()) as unknown as DurableObjectStub<ArtifactRuntime>;

describe("ArtifactRuntime agent_runs (#5034)", () => {
  it("atomically admits one request per viewer and preserves its pins, digest, alarm and cancellation across migration", async () => {
    const a = fresh();
    const input = {
      ...inputs(),
      clientKey: "send-once",
      digest: "one",
      roleId: newId(),
    };
    const [started, duplicate, other] = await Promise.all([
      a.beginAgentRun(input),
      a.beginAgentRun(input),
      a.beginAgentRun({ ...input, clientKey: "two" }),
    ]);
    if ("error" in started) throw new Error(started.error);
    expect(duplicate).toEqual({ run: started.run, replayed: true });
    expect(other).toEqual({ error: "rate_limited" });
    const { runId } = started.run;
    expect(await a.pendingAgentRun(runId, newId())).toBeUndefined();
    const b = fresh();
    await b.importMigrationSnapshot(await a.exportMigrationSnapshot());
    expect(await b.pendingAgentRun(runId, input.owner)).toMatchObject({
      actor: input.actor,
      roleId: input.roleId,
      identityId: input.identityId,
    });
    expect(await runInDurableObject(b, (_, s) => s.storage.getAlarm())).toBe(
      Date.parse(started.run.createdAt) + HOUR,
    );
    expect(await b.beginAgentRun(input)).toEqual(duplicate);
    expect(await b.beginAgentRun({ ...input, digest: "two" })).toEqual({
      error: "conflict",
    });
    expect(await b.cancelAgentRun(newId(), runId)).toBeNull();
    const result = await b.cancelAgentRun(input.actor, runId);
    expect(result?.run.state).toBe("cancelled");
    expect(await b.settleAgentRun(runId, "delivered")).toEqual(result?.run);
    expect(await b.pendingAgentRun(runId, input.owner)).toBeUndefined();
    expect(await b.agentRunList(input.actor)).toEqual([result?.run]);
    expect(await b.agentRunList(newId())).toEqual([]);
  });

  it("checks cooldown and in-flight limits independently, pins completion to an exact publisher, and expires at 1h / 7d", async () => {
    const instance = fresh();
    await instance.agentRunList(newId());
    await runInDurableObject(instance, (_, s) => {
      const frames: { actor: string; run: AgentRun }[] = [];
      const db = new AgentRuns(s.storage.sql, (actor, run) => {
        frames.push({ actor, run });
      });
      const a = inputs();
      const start = db.begin(a, t);
      if ("error" in start) throw new Error(start.error);
      const id = start.run.runId;
      expect(db.due()).toBe(t + HOUR);
      const publisher = { userId: a.owner, identityId: a.identityId };
      db.publish(2, publisher, t + 1);
      expect(db.list(a.actor)[0]?.state).toBe("queued");
      db.settle(id, "delivered", t + 2);
      db.publish(2, { ...publisher, userId: newId() }, t + 3);
      db.publish(2, { ...publisher, identityId: newId() }, t + 4);
      db.publish(1, publisher, t + 5);
      expect(db.list(a.actor)[0]?.state).toBe("delivered");
      const completed = t + 2 * AGENT_ACTION_COOLDOWN_MS;
      expect(db.begin(a, completed)).toEqual({ error: "rate_limited" });
      db.publish(2, publisher, completed);
      expect(db.list(a.actor)[0]).toMatchObject({
        state: "completed",
        newVersion: 2,
      });
      const next = completed + AGENT_ACTION_COOLDOWN_MS;
      expect(db.begin(a, next - 1)).toEqual({
        error: "rate_limited",
      });
      expect(db.begin(a, next)).toHaveProperty("run");
      db.expire(next + HOUR - 1);
      expect(db.list(a.actor)[0]?.state).toBe("queued");
      db.expire(next + HOUR);
      expect(db.list(a.actor)[0]?.state).toBe("gone");
      expect(frames.map((f) => f.run.state)).toEqual([
        "delivered",
        "completed",
        "gone",
      ]);
      expect(frames.every((f) => f.actor === a.actor)).toBe(true);
      expect(db.due()).toBe(t + 7 * 24 * HOUR);
      db.expire(t + 7 * 24 * HOUR);
      expect(db.list(a.actor)).toHaveLength(1);
      db.expire(next + 7 * 24 * HOUR);
      expect(db.list(a.actor)).toEqual([]);
      expect(db.due()).toBe(Number.POSITIVE_INFINITY);
    });
  });

  it("bounds the whole artifact to 50 receipts without evicting an in-flight request", async () => {
    const instance = fresh();
    await instance.agentRunList(newId());
    await runInDurableObject(instance, (_, s) => {
      const db = new AgentRuns(s.storage.sql, () => {});
      const actor = newId();
      const first = db.begin(inputs(actor), t);
      if ("error" in first) throw new Error(first.error);
      for (let i = 1; i < AGENT_RUN_LIMIT; i++)
        expect(db.begin(inputs(), t + i)).toHaveProperty("run");
      expect(db.begin(inputs(), t + 100)).toEqual({ error: "rate_limited" });
      db.cancel(actor, first.run.runId, t + 101);
      expect(db.begin(inputs(), t + 102)).toHaveProperty("run");
      expect(db.list(actor)).toEqual([]);
      expect(
        s.storage.sql.exec("select count(*) as n from agent_runs").one().n,
      ).toBe(50);
    });
  });

  it("only a fresh working turn by the delivered recipient advances the actor’s run once", async () => {
    const instance = fresh();
    await instance.agentRunList(newId());
    await runInDurableObject(instance, (_, s) => {
      const events: AgentRun[] = [];
      const db = new AgentRuns(s.storage.sql, (_, run) => events.push(run));
      const a = inputs();
      const start = db.begin(a, t);
      if ("error" in start) throw new Error(start.error);
      const { runId } = start.run;
      db.working(a.actor, a.identityId, t + 1);
      expect(db.feed(a.actor, a.owner).deliveredTo).toBeUndefined();
      db.settle(runId, "delivered", t + 2);
      expect(db.feed(a.actor, newId()).deliveredTo).toBeUndefined();
      expect(db.feed(a.actor, a.owner).deliveredTo).toBe(a.identityId);
      db.working(a.actor, a.identityId, t + 1);
      db.working(a.actor, newId(), t + 3);
      db.working(newId(), a.identityId, t + 3);
      expect(db.list(a.actor)[0]?.state).toBe("delivered");
      db.working(a.actor, a.identityId, t + 4);
      db.working(a.actor, a.identityId, t + 5);
      expect(db.list(a.actor)[0]?.state).toBe("working");
      expect(db.feed(a.actor, a.owner).deliveredTo).toBeUndefined();
      db.cancel(a.actor, runId, t + 6);
      db.working(a.actor, a.identityId, t + 7);
      expect(events.map((e) => e.state)).toEqual([
        "delivered",
        "working",
        "cancelled",
      ]);
    });
  });
});
