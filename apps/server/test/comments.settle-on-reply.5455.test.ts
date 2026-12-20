import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type BusNotice,
  type CommentList,
  type Member,
  newId,
  type CommentThread as Thread,
} from "@oa/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import {
  COMMENTS_SCHEMA,
  insertComment,
  insertExtras,
  insertThread,
  setTargetState,
  settleThreadTargetsForAgent,
} from "../src/runtime/comments-store.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import {
  type DeliveryOutcome,
  installDelivery,
  type NoticeDelivery,
} from "../src/services/bus-delivery.js";
import { agentKey, roleKey } from "../src/services/comment-agents.js";
import {
  addReply,
  addThread,
  type CommentViewer,
  type CommentWho,
  listComments,
  listThread,
  resetNameClashCache,
} from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { connectBusAgents } from "./bus/helpers.js";
import { listenEachOther } from "./held-listens.js";
import { login, ownerProof } from "./helpers.js";

// #5455: settle queued/gone comment_targets to seen when the target linked agent
// replies in-thread or reads that specific thread via list_comments.

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

class HeldBus implements NoticeDelivery {
  outcome: DeliveryOutcome = "held";
  sent: { userId: string; notice: BusNotice }[] = [];
  async deliver(_e: Env, userId: string, notice: BusNotice) {
    if (notice.kind === "commented") return "delivered" as const;
    this.sent.push({ userId, notice });
    return this.outcome;
  }
  clear() {
    this.outcome = "held";
    this.sent = [];
  }
}

const bus = new HeldBus();
let prev: NoticeDelivery;
beforeAll(() => {
  prev = installDelivery(bus);
});
afterAll(() => {
  installDelivery(prev);
});
beforeEach(async () => {
  bus.clear();
  resetNameClashCache();
  await E.DB.prepare(
    "delete from counters where key like 'notice:mention:%'",
  ).run();
});

type U = { userId: string; cookie: string; member: Member };
async function mk(prefix: string): Promise<U> {
  const l = await login(
    `${prefix}-${tag}-${newId().slice(0, 4)}@x.com`,
    "member",
  );
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m };
}

const viewerOf = (u: U): CommentViewer => ({
  userId: u.userId,
  short: null,
  moderator: true,
});

const pub = async (u: U) =>
  (
    await publish(
      E,
      u.member,
      {
        title: "doc",
        format: "html",
        content: "<p>Audit pin deployment failures</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;

const linkedWho = (
  u: U,
  identityId: string,
  name: string,
  namespace = "ns-owner",
  kind = "codex",
): CommentWho => ({
  kind: "user",
  id: u.userId,
  agent: {
    name,
    version: null,
    via: { kind: "grant", id: "codex" },
    identity: { identityId, name, kind, namespace },
  },
});

const withSql = <T>(
  artifactId: string,
  fn: (sql: SqlStorage) => T,
): Promise<T> =>
  runInDurableObject(
    runtimeStub(E, artifactId) as unknown as DurableObjectStub<ArtifactRuntime>,
    (_inst, state) => {
      state.storage.sql.exec(COMMENTS_SCHEMA);
      return fn(state.storage.sql);
    },
  );

const targetRows = (artifactId: string, threadId: string) =>
  withSql(artifactId, (sql) =>
    sql
      .exec<{
        comment_id: string;
        kind: string;
        key: string;
        state: string;
        owner: string | null;
      }>(
        "select comment_id, kind, key, state, owner from comment_targets where thread_id = ? order by comment_id, kind, key",
        threadId,
      )
      .toArray(),
  );

describe("#5455 settleThreadTargetsForAgent (DO store)", () => {
  it("settles mention, reply, asker, asked targets in queued/gone to seen, removes away markers, and enforces owner/agent/held boundaries", async () => {
    const owner = await mk("st-owner");
    const other = await mk("st-other");
    const artifactId = await pub(owner);

    const kSession = await agentKey(artifactId, owner.userId, {
      namespace: "ns-o",
      name: "Audit",
    });
    const kRenamed = await agentKey(artifactId, owner.userId, {
      namespace: "ns-o",
      name: "OldAudit",
    });
    const kRole = await roleKey(
      artifactId,
      owner.userId,
      "ns-o",
      "0123456789abcdef0123456789abcdef",
    );
    const kSibling = await agentKey(artifactId, owner.userId, {
      namespace: "ns-o",
      name: "Sibling",
    });
    const kOtherOwner = await agentKey(artifactId, other.userId, {
      namespace: "ns-o",
      name: "Audit",
    });

    const settled = await withSql(artifactId, (sql) => {
      const now = new Date().toISOString();
      const t = insertThread(sql, now, {
        actor: { kind: "user", ref: owner.userId, typed: true },
        anchor: { kind: "note" },
        version: 1,
        body: "root",
      });
      const rootId = t.comments[0]?.id as string;
      const c2 = insertComment(
        sql,
        now,
        t.id,
        { kind: "user", ref: owner.userId, typed: true },
        "second",
      );
      const cHeld = insertComment(
        sql,
        now,
        t.id,
        { kind: "user", ref: owner.userId, typed: true },
        "held comment",
      );

      // Matching targets for owner + id-audit:
      insertExtras(sql, t.id, rootId, {
        mentions: [
          {
            kind: "agent",
            key: kSession,
            name: "Audit",
            owner: owner.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
          {
            kind: "agent",
            key: kRenamed,
            name: "OldAudit",
            owner: owner.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
          {
            kind: "agent",
            key: kRole,
            name: "Reviewer",
            owner: owner.userId,
          },
          {
            kind: "agent",
            key: kSibling,
            name: "Sibling",
            owner: owner.userId,
            identity: { identityId: "id-sibling", kind: "codex" },
          },
          {
            kind: "agent",
            key: kOtherOwner,
            name: "Audit",
            owner: other.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
        ],
        asked: [
          {
            kind: "agent",
            key: kSession,
            name: "Audit",
            owner: owner.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
        ],
        asker: [
          {
            kind: "agent",
            key: kSession,
            name: "Audit",
            owner: owner.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
        ],
      });
      // Reply row on rootId, gone state, plus away marker on queued mention:
      sql.exec(
        "insert into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity) values (?, ?, 'reply', ?, 'Audit', 'gone', ?, ?)",
        rootId,
        t.id,
        kSession,
        owner.userId,
        JSON.stringify({ identityId: "id-audit", kind: "codex" }),
      );
      setTargetState(sql, rootId, "mention", kSession, "queued", true);
      setTargetState(sql, rootId, "mention", kRole, "queued", true);
      // Answer row and withdrawn row must never be touched:
      sql.exec(
        "insert into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity) values (?, ?, 'answer', ?, '2026-01-01T00:00:00.000Z', 'queued', ?, ?)",
        rootId,
        t.id,
        kSession,
        owner.userId,
        JSON.stringify({ identityId: "id-audit", kind: "codex" }),
      );
      // c2 has a queued target excluded by commentIds filter:
      insertExtras(sql, t.id, c2.id, {
        mentions: [
          {
            kind: "agent",
            key: kSession,
            name: "Audit",
            owner: owner.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
        ],
      });
      // cHeld has a held row for owner: must NOT settle!
      insertExtras(sql, t.id, cHeld.id, {
        mentions: [
          {
            kind: "agent",
            key: kSession,
            name: "Audit",
            owner: owner.userId,
            identity: { identityId: "id-audit", kind: "codex" },
          },
        ],
        held: [
          {
            agent: {
              key: kSession,
              name: "Audit",
              owner: owner.userId,
              namespace: "ns-o",
              identityId: "id-audit",
            },
            way: "mention",
          },
        ],
      });

      const out = settleThreadTargetsForAgent(sql, t.id, {
        owner: owner.userId,
        identityId: "id-audit",
        keys: [kSession, kRole],
        commentIds: [rootId, cHeld.id],
      });
      const rows = sql
        .exec<{
          comment_id: string;
          kind: string;
          key: string;
          state: string;
          owner: string | null;
        }>(
          "select comment_id, kind, key, state, owner from comment_targets where thread_id = ? order by comment_id, kind, key",
          t.id,
        )
        .toArray();
      return { rootId, c2Id: c2.id, cHeldId: cHeld.id, out, rows };
    });

    const stateOf = (cid: string, kind: string, key: string) =>
      settled.rows.find(
        (r) => r.comment_id === cid && r.kind === kind && r.key === key,
      )?.state;

    // Settled targets on rootId (key, renamed via identityId, role key, asked, asker, reply/gone):
    expect(stateOf(settled.rootId, "mention", kSession)).toBe("seen");
    expect(stateOf(settled.rootId, "mention", kRenamed)).toBe("seen");
    expect(stateOf(settled.rootId, "mention", kRole)).toBe("seen");
    expect(stateOf(settled.rootId, "asked", kSession)).toBe("seen");
    expect(stateOf(settled.rootId, "asker", kSession)).toBe("seen");
    expect(stateOf(settled.rootId, "reply", kSession)).toBe("seen");
    // Stale away markers removed:
    expect(stateOf(settled.rootId, "away", kSession)).toBeUndefined();
    expect(stateOf(settled.rootId, "away", kRole)).toBeUndefined();
    // Unrelated rows untouched:
    expect(stateOf(settled.rootId, "mention", kSibling)).toBe("queued");
    expect(stateOf(settled.rootId, "mention", kOtherOwner)).toBe("queued");
    expect(stateOf(settled.rootId, "answer", kSession)).toBe("queued");
    // commentIds filter respected:
    expect(stateOf(settled.c2Id, "mention", kSession)).toBe("queued");
    // Held comment excluded:
    expect(stateOf(settled.cHeldId, "mention", kSession)).toBe("queued");
    expect(stateOf(settled.cHeldId, "held", kSession)).toBe("held");
    expect(settled.out.length).toBeGreaterThanOrEqual(3);
  });
});

describe("#5455 reply and list_comments thread read settlement", () => {
  it("settles queued targets to seen when the target linked agent replies via addReply, leaving other agents queued and ignoring unlinked replies", async () => {
    const owner = await mk("sr-owner");
    await listenEachOther(E, [owner.userId]);
    await connectBusAgents(owner.userId, [
      { identityId: "id-codex-5455", namespace: "ns-owner", name: "Codex" },
      { identityId: "id-other-5455", namespace: "ns-owner", name: "Helper" },
    ]);
    const artifactId = await pub(owner);
    const kCodex = await agentKey(artifactId, owner.userId, {
      namespace: "ns-owner",
      name: "Codex",
    });
    const kHelper = await agentKey(artifactId, owner.userId, {
      namespace: "ns-owner",
      name: "Helper",
    });

    const thread = await addThread(
      E,
      { id: artifactId, currentVersion: 1, format: "html" },
      { kind: "user", id: owner.userId, typed: true },
      viewerOf(owner),
      {
        anchor: { kind: "note" },
        body: "Please check @Codex and @Helper",
        mentions: [{ key: kCodex }, { key: kHelper }],
      },
      { moderator: true },
    );
    const rootId = thread.comments[0]?.id as string;

    // Seed an away marker on the queued Codex mention.
    await withSql(artifactId, (sql) => {
      setTargetState(sql, rootId, "mention", kCodex, "queued", true);
    });

    // An unlinked agent reply (no verified identityId) does NOT settle Codex.
    await addReply(
      E,
      artifactId,
      thread.id,
      {
        kind: "user",
        id: owner.userId,
        agent: {
          name: "Codex",
          version: null,
          via: { kind: "token", id: "pat" },
        },
      },
      viewerOf(owner),
      "Unlinked reply",
      {},
      { moderator: true },
    );
    let rows = await targetRows(artifactId, thread.id);
    expect(
      rows.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kCodex,
      )?.state,
    ).toBe("queued");

    // Now the verified linked Codex agent replies in-thread.
    await addReply(
      E,
      artifactId,
      thread.id,
      linkedWho(owner, "id-codex-5455", "Codex"),
      viewerOf(owner),
      "On it! Fixed the pin.",
      {},
      { moderator: true },
    );

    rows = await targetRows(artifactId, thread.id);
    expect(
      rows.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kCodex,
      )?.state,
    ).toBe("seen");
    expect(
      rows.find(
        (r) => r.comment_id === rootId && r.kind === "away" && r.key === kCodex,
      ),
    ).toBeUndefined();
    // Helper was NOT the replying agent, so its queued target stays queued.
    expect(
      rows.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kHelper,
      )?.state,
    ).toBe("queued");

    // Public list view reflects `seen` for Codex and `queued` for Helper.
    const listed = (await listComments(
      E,
      await ownerProof(artifactId, "comments.read"),
      "all",
      viewerOf(owner),
    )) as CommentList;
    const root = listed.threads.find((t: Thread) => t.id === thread.id)
      ?.comments[0];
    expect(root?.mentions?.find((m) => m.key === kCodex)?.delivery).toBe(
      "seen",
    );
    expect(root?.mentions?.find((m) => m.key === kHelper)?.delivery).toBe(
      "queued",
    );
  });

  it("settles queued targets when a linked agent calls settleThreadSeen (list_comments threadId) and does not settle a reply's own self-mention", async () => {
    const owner = await mk("ss-owner");
    await listenEachOther(E, [owner.userId]);
    await connectBusAgents(owner.userId, [
      { identityId: "id-reader-5455", namespace: "ns-owner", name: "Reader" },
    ]);
    const artifactId = await pub(owner);
    const kReader = await agentKey(artifactId, owner.userId, {
      namespace: "ns-owner",
      name: "Reader",
    });

    const thread = await addThread(
      E,
      { id: artifactId, currentVersion: 1, format: "html" },
      { kind: "user", id: owner.userId, typed: true },
      viewerOf(owner),
      {
        anchor: { kind: "note" },
        body: "Hey @Reader",
        mentions: [{ key: kReader }],
      },
      { moderator: true },
    );

    const after = await listThread(
      E,
      artifactId,
      viewerOf(owner),
      thread.id,
      undefined,
      {
        withCursor: true,
        settleFor: linkedWho(owner, "id-reader-5455", "Reader"),
      },
    );
    expect(
      after.threads[0]?.comments[0]?.mentions?.find((m) => m.key === kReader)
        ?.delivery,
    ).toBe("seen");

    // A reply that @mentions itself must NOT settle its own newly created target.
    const selfReply = await addReply(
      E,
      artifactId,
      thread.id,
      linkedWho(owner, "id-reader-5455", "Reader"),
      viewerOf(owner),
      "Note to @Reader",
      { mentions: [{ key: kReader }] },
      { moderator: true },
    );
    const rows = await targetRows(artifactId, thread.id);
    expect(
      rows.find(
        (r) =>
          r.comment_id === selfReply.id &&
          r.kind === "mention" &&
          r.key === kReader,
      )?.state,
    ).toBe("queued");
  });
});
