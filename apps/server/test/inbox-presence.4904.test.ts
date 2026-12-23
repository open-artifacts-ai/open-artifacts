import { runInDurableObject } from "cloudflare:test";
import { INBOX_STALE_DAYS, InboxSearchResponseSchema, newId } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import type { StoredActor } from "../src/runtime/comments-store.js";
import { NAMES_OF_MAX } from "../src/services/agent-usage.js";
import {
  agentPresenceOf,
  FACE_LOOKUP_MS,
  LINK_LOOKUP_MS,
  lookupBounds,
} from "../src/services/bus.js";
import { searchInbox } from "../src/services/inbox-search.js";
import { getUser } from "../src/services/users.js";
import {
  closing,
  connectBusAgents,
  e,
  hubOf,
  member,
  seedNoticeArtifact,
} from "./bus/helpers.js";

const DAY = 86_400_000;
const WEEK = INBOX_STALE_DAYS * DAY;
const RECENT = 45 * 60_000;
const namespace = "test.local/inbox";
const session = (name: string) => ({ identityId: name, name, namespace });

async function inbox(...names: string[]) {
  const { userId } = await member();
  const user = await getUser(e, userId);
  if (!user) throw new Error("Missing test user");
  const caller = mintRequestCaller({ kind: "user", user });
  if (caller.kind !== "user") throw new Error("Expected member");
  const artifact = newId();
  await seedNoticeArtifact(artifact, userId);
  const socket = await connectBusAgents(userId, names.map(session));
  const hub = await hubOf(userId);
  const now = Date.now();
  const ask = async (
    id: string,
    age: number,
    agent: NonNullable<StoredActor["agent"]> | string,
    ref = userId,
  ) => {
    const actor: StoredActor = {
      kind: "user",
      ref,
      agent:
        typeof agent === "string"
          ? {
              name: agent,
              via: null,
              identity: { ...session(agent), kind: "opencode" },
            }
          : agent,
    };
    await e.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
       values (?, ?, ?, ?, 1, 0, ?, ?, ?)`,
    )
      .bind(
        artifact,
        newId(),
        id,
        userId,
        id,
        JSON.stringify(actor),
        new Date(now - age).toISOString(),
      )
      .run();
  };
  const search = async (q = "", env: Env = e) =>
    InboxSearchResponseSchema.parse(
      await searchInbox(
        env,
        caller,
        { q, scope: "needs_you", group: "date", page: 1, limit: 25 },
        {},
        now,
      ),
    );
  return { ask, search, hub, socket, now, userId };
}

describe("Inbox presence and the >7d drawer (#4904)", () => {
  beforeEach(() => {
    // Let real hub calls finish, even under CI load (#2700).
    lookupBounds.link = null;
    lookupBounds.face = null;
  });
  afterEach(() => {
    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
    vi.useRealTimers();
  });

  it.each(["self-hosted", "hosted"])(
    "keeps live sessions visible and filters only verified agents (%s)",
    async (mode) => {
      const { ask, hub, search, now } = await inbox("Idle", "Waiting");
      const env =
        mode === "hosted" ? { ...e, HOSTED: "1", FEATURES: "bus" } : e;
      await runInDurableObject(hub, (_, st) => {
        st.storage.sql.exec(
          `update agents set status = case identity_id when 'Waiting' then 'waiting_on_owner' else 'idle' end, status_at = ?`,
          now - RECENT,
        );
      });
      await ask("idle", 10 * DAY, "Idle");
      await ask("waiting", RECENT, "Waiting");
      await ask("machine", RECENT, {
        name: "Leo-Workstation",
        via: "m:workstation",
      });
      await ask("pat", RECENT, { name: "Idle", via: "t:token" });
      await ask("missing", RECENT, "Missing");
      // A different member's agent must not pick up a match in the viewer's hub.
      await ask("peer", RECENT, "Idle", (await member()).userId);

      const { items, splitLiveAway } = await search("", env);
      expect(splitLiveAway).toEqual({
        enabled: true,
        staleDays: 7,
        liveCount: 6,
        awayCount: 0,
      });
      expect(items.every((i) => i.liveBucket === "live" && !i.awaySince)).toBe(
        true,
      );
      const get = (id: string) => items.find((i) => i.id === `ask:${id}`);
      expect(get("idle")).toMatchObject({
        urgency: "plain",
        agentState: "live",
      });
      expect(get("waiting")).toMatchObject({
        urgency: "waiting",
        agentState: "live",
      });
      for (const id of ["machine", "pat", "missing", "peer"])
        expect(get(id)?.agentState, id).toBeNull();
      expect(get("machine")?.actor?.linked).toBe(false);
      expect((await search("agent:live", env)).items.map((i) => i.id)).toEqual([
        "ask:waiting",
        "ask:idle",
      ]);
      expect((await search("agent:away", env)).total).toBe(0);
    },
  );

  it("keeps matches aligned past one hub batch, including gaps and repeated identities", async () => {
    const { userId, now } = await inbox("Idle");
    const targets = Array.from({ length: NAMES_OF_MAX + 2 }, (_, index) => ({
      identityId: index === 0 || index === NAMES_OF_MAX ? "Idle" : "Missing",
      originAt: now - index,
    }));
    const result = await agentPresenceOf(e, userId, targets);
    expect(result).toEqual(
      targets.map(({ identityId }) =>
        identityId === "Idle" ? { state: "live" } : null,
      ),
    );
  });

  it("requires both the Ask and the actual absence to be strictly older than seven days", async () => {
    const { ask, hub, search, now } = await inbox(
      "LongGone",
      "JustLeft",
      "Boundary",
    );
    await runInDurableObject(hub, (_, st) => {
      st.storage.sql.exec(
        `update agents set live = 0, away_since = case identity_id
           when 'LongGone' then ? when 'JustLeft' then ? else ? end`,
        now - WEEK - 1,
        now - RECENT,
        now - WEEK,
      );
    });
    await ask("fresh", RECENT, "LongGone");
    await ask("exact-item", WEEK, "LongGone");
    await ask("old", WEEK + 1, "LongGone");
    await ask("recent-disconnect", 20 * DAY, "JustLeft");
    await ask("exact-absence", 20 * DAY, "Boundary");

    const result = await search();
    expect(result.splitLiveAway).toMatchObject({ liveCount: 4, awayCount: 1 });
    expect(
      result.items.filter((i) => i.liveBucket === "away").map((i) => i.id),
    ).toEqual(["ask:old"]);
    expect(result.items.at(-1)).toMatchObject({
      id: "ask:old",
      agentState: "away",
      awaySince: new Date(now - WEEK - 1).toISOString(),
    });
    expect(
      result.items.find((i) => i.id === "ask:recent-disconnect"),
    ).toMatchObject({
      agentState: "away",
      awaySince: new Date(now - RECENT).toISOString(),
      liveBucket: "live",
    });
    expect((await search("agent:live")).total).toBe(0);
    expect((await search("agent:away")).total).toBe(5);
    expect((await search("-agent:away")).total).toBe(0);
  });

  it("uses the last socket disconnect, even if a waiting session's live row is still open", async () => {
    const { ask, socket, hub, search, now } = await inbox("Offline");
    await ask("offline", RECENT, "Offline");
    await runInDurableObject(hub, (_, st) => {
      st.storage.sql.exec(
        "update agents set status = 'waiting_on_owner', status_at = ?",
        now - RECENT,
      );
    });
    await closing(hub, () => socket.close());
    const disconnected = await runInDurableObject(
      hub,
      (_, st) =>
        st.storage.sql
          .exec<{ t: number }>("select disconnected_at as t from machines")
          .one().t,
    );
    expect(disconnected).toBeGreaterThanOrEqual(now);
    expect((await search()).items[0]).toMatchObject({
      agentState: "away",
      awaySince: new Date(disconnected).toISOString(),
      liveBucket: "live",
    });
  });

  it("follows a live role successor only for Asks from the original holder's tenure", async () => {
    const { ask, hub, search, now } = await inbox("Original", "Successor");
    await runInDurableObject(hub, (_, st) => {
      const sql = st.storage.sql;
      sql.exec(
        "update agents set live = 0, away_since = ? where identity_id = 'Original'",
        now - 8 * DAY,
      );
      sql.exec(
        `insert into roles (id, org_id, namespace, name, lname, agent_id, set_at)
         select 'role-id', org_id, namespace, 'Maintainer', 'maintainer', id, ? from agents where identity_id = 'Successor'`,
        now - 8 * DAY,
      );
      sql.exec(
        `insert into role_moves (id, org_id, role_id, from_agent_id, from_ns, from_lname, from_identity, to_agent_id, held_from, at)
         select 'move', a.org_id, r.id, a.id, a.namespace, lower(a.name), a.identity_id, r.agent_id, ?, ?
         from agents a join roles r on r.id = 'role-id' where a.identity_id = 'Original'`,
        now - 10 * DAY,
        now - 8 * DAY,
      );
    });
    await ask("before", 11 * DAY, "Original");
    await ask("during", 9 * DAY, "Original");
    expect((await search()).items).toMatchObject([
      {
        id: "ask:during",
        actor: { role: { name: "Maintainer" } },
        agentState: "live",
        liveBucket: "live",
      },
      { id: "ask:before", agentState: "away", liveBucket: "away" },
    ]);
  });

  it("fails open even for an old Ask when the presence deadline expires", async () => {
    const { ask, search } = await inbox("Slow");
    await ask("old", 20 * DAY, "Slow");
    const bus = e.BUS_HUB;
    if (!bus) throw new Error("Missing test bus");
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const slow = {
      ...e,
      BUS_HUB: {
        idFromName: (name: string) => bus.idFromName(name),
        get: (id: DurableObjectId) =>
          new Proxy(bus.get(id), {
            get(stub, key) {
              if (key === "presenceOf")
                return async () => {
                  entered();
                  await blocked;
                  return [{ state: "away", awaySince: 1 }];
                };
              return Reflect.get(stub, key, stub);
            },
          }),
      },
    } as unknown as Env;
    lookupBounds.link = LINK_LOOKUP_MS;
    lookupBounds.face = FACE_LOOKUP_MS;
    vi.useFakeTimers();
    try {
      const pending = search("", slow);
      await started;
      await vi.advanceTimersByTimeAsync(LINK_LOOKUP_MS);
      const result = await pending;
      expect(result.items).toMatchObject([
        { id: "ask:old", agentState: null, liveBucket: "live" },
      ]);
      expect(result.items[0]?.awaySince).toBeUndefined();
      expect(result.splitLiveAway?.awayCount).toBe(0);
    } finally {
      finish();
    }
  });
});
