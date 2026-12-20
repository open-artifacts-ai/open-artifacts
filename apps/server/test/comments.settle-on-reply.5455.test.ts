import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type BusNotice,
  type CommentList,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  type Member,
  newId,
  type CommentThread as Thread,
} from "@oa/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { createServer, mcpHandler } from "../src/mcp/server.js";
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
    const kRole = await roleKey(artifactId, owner.userId, "ns-o", newId());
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

  it("enforces identity isolation: a new session id-B reusing id-A's (namespace, name) for the same owner does NOT settle id-A's target, and hosted:assistant requires matching owner and identityId", async () => {
    const owner = await mk("iso-owner");
    const other = await mk("iso-other");
    const artifactId = await pub(owner);

    const kSharedAddr = await agentKey(artifactId, owner.userId, {
      namespace: "ns-iso",
      name: "Builder",
    });

    const res = await withSql(artifactId, (sql) => {
      const now = new Date().toISOString();
      const t = insertThread(sql, now, {
        actor: { kind: "user", ref: owner.userId, typed: true },
        anchor: { kind: "note" },
        version: 1,
        body: "check @Builder",
      });
      const rootId = t.comments[0]?.id as string;
      const cOtherHosted = insertComment(
        sql,
        now,
        t.id,
        { kind: "user", ref: other.userId, typed: true },
        "other owner @Assistant",
      );

      insertExtras(sql, t.id, rootId, {
        mentions: [
          {
            kind: "agent",
            key: kSharedAddr,
            name: "Builder",
            owner: owner.userId,
            identity: { identityId: "id-A", kind: "codex" },
          },
          {
            kind: "agent",
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            owner: owner.userId,
            identity: {
              identityId: HOSTED_AI_IDENTITY_ID,
              kind: HOSTED_AI_IDENTITY_KIND,
            },
          },
        ],
      });
      insertExtras(sql, t.id, cOtherHosted.id, {
        mentions: [
          {
            kind: "agent",
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            owner: other.userId,
            identity: {
              identityId: HOSTED_AI_IDENTITY_ID,
              kind: HOSTED_AI_IDENTITY_KIND,
            },
          },
        ],
      });

      // Session id-B reuses id-A's exact (namespace, name) -> same agentKey, same owner, DIFFERENT identityId.
      const byB = settleThreadTargetsForAgent(sql, t.id, {
        owner: owner.userId,
        identityId: "id-B",
        keys: [kSharedAddr],
      });
      const afterB = sql
        .exec<{
          comment_id: string;
          key: string;
          state: string;
          owner: string | null;
        }>(
          "select comment_id, key, state, owner from comment_targets where thread_id = ? and kind = 'mention'",
          t.id,
        )
        .toArray();

      // Now hosted:assistant for owner settles ONLY owner's hosted row, not other's or id-A's.
      const byHosted = settleThreadTargetsForAgent(sql, t.id, {
        owner: owner.userId,
        identityId: HOSTED_AI_IDENTITY_ID,
        keys: [HOSTED_AI_AGENT_KEY],
      });
      const afterHosted = sql
        .exec<{
          comment_id: string;
          key: string;
          state: string;
          owner: string | null;
        }>(
          "select comment_id, key, state, owner from comment_targets where thread_id = ? and kind = 'mention'",
          t.id,
        )
        .toArray();

      // Finally id-A itself settles its own target.
      const byA = settleThreadTargetsForAgent(sql, t.id, {
        owner: owner.userId,
        identityId: "id-A",
        keys: [kSharedAddr],
      });
      const afterA = sql
        .exec<{
          comment_id: string;
          key: string;
          state: string;
          owner: string | null;
        }>(
          "select comment_id, key, state, owner from comment_targets where thread_id = ? and kind = 'mention'",
          t.id,
        )
        .toArray();

      return {
        cOtherHostedId: cOtherHosted.id,
        byB,
        afterB,
        byHosted,
        afterHosted,
        byA,
        afterA,
      };
    });

    expect(res.byB).toEqual([]);
    expect(
      res.afterB.find((r) => r.key === kSharedAddr && r.owner === owner.userId)
        ?.state,
    ).toBe("queued");

    expect(res.byHosted).toHaveLength(1);
    expect(
      res.afterHosted.find(
        (r) => r.key === HOSTED_AI_AGENT_KEY && r.owner === owner.userId,
      )?.state,
    ).toBe("seen");
    expect(
      res.afterHosted.find(
        (r) =>
          r.comment_id === res.cOtherHostedId &&
          r.key === HOSTED_AI_AGENT_KEY &&
          r.owner === other.userId,
      )?.state,
    ).toBe("queued");
    expect(
      res.afterHosted.find(
        (r) => r.key === kSharedAddr && r.owner === owner.userId,
      )?.state,
    ).toBe("queued");

    expect(res.byA).toHaveLength(1);
    expect(
      res.afterA.find((r) => r.key === kSharedAddr && r.owner === owner.userId)
        ?.state,
    ).toBe("seen");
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

  it("does NOT settle id-A's queued target when a new session id-B reuses id-A's (namespace, name) for the same owner and replies in-thread", async () => {
    const owner = await mk("reuse-owner");
    await listenEachOther(E, [owner.userId]);
    await connectBusAgents(owner.userId, [
      { identityId: "id-A-reuse", namespace: "ns-owner", name: "Builder" },
    ]);
    const artifactId = await pub(owner);
    const kBuilder = await agentKey(artifactId, owner.userId, {
      namespace: "ns-owner",
      name: "Builder",
    });

    const thread = await addThread(
      E,
      { id: artifactId, currentVersion: 1, format: "html" },
      { kind: "user", id: owner.userId, typed: true },
      viewerOf(owner),
      {
        anchor: { kind: "note" },
        body: "Please check @Builder",
        mentions: [{ key: kBuilder }],
      },
      { moderator: true },
    );
    const rootId = thread.comments[0]?.id as string;

    // A new session id-B reuses the same (ns-owner, Builder) address for the same owner and replies.
    await addReply(
      E,
      artifactId,
      thread.id,
      linkedWho(owner, "id-B-reuse", "Builder", "ns-owner"),
      viewerOf(owner),
      "New session with same name replying",
      {},
      { moderator: true },
    );

    const rowsAfterB = await targetRows(artifactId, thread.id);
    expect(
      rowsAfterB.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kBuilder,
      )?.state,
    ).toBe("queued");

    // Original session id-A replying DOES settle its own queued target.
    await addReply(
      E,
      artifactId,
      thread.id,
      linkedWho(owner, "id-A-reuse", "Builder", "ns-owner"),
      viewerOf(owner),
      "Original session replying",
      {},
      { moderator: true },
    );

    const rowsAfterA = await targetRows(artifactId, thread.id);
    expect(
      rowsAfterA.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kBuilder,
      )?.state,
    ).toBe("seen");
  });

  it("does NOT settle queued targets when MCP list_comments(threadId) is called with a read-only PAT (tokenScope: 'read') or when viewer is guest/capped/readOnly", async () => {
    const owner = await mk("ro-owner");
    await listenEachOther(E, [owner.userId]);
    await connectBusAgents(owner.userId, [
      { identityId: "id-ro-5455", namespace: "ns-owner", name: "Reader" },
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
        body: "Read this @Reader",
        mentions: [{ key: kReader }],
      },
      { moderator: true },
    );
    const rootId = thread.comments[0]?.id as string;

    const readerAgent = {
      name: "Reader",
      version: null,
      via: { kind: "token" as const, id: "pat-ro" },
      identity: {
        identityId: "id-ro-5455",
        name: "Reader",
        kind: "codex",
        namespace: "ns-owner",
      },
    };

    const callListCommentsMcp = async (tokenScope: "read" | "full") => {
      const handler = mcpHandler(E, () =>
        createServer({
          env: E,
          user: owner.member,
          sessionEpoch: 0,
          agent: readerAgent,
          tokenScope,
        }),
      );
      const ctx = createExecutionContext();
      const res = await handler(
        new Request(`https://${E.APP_HOST}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "list_comments",
              arguments: { id: artifactId, threadId: thread.id },
            },
          }),
        }),
        E,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      const text = await res.text();
      const ct = res.headers.get("content-type") ?? "";
      const jsonLine = ct.includes("text/event-stream")
        ? text
            .split("\n")
            .find(
              (l) => l.startsWith("data:") && l.slice(5).trim().startsWith("{"),
            )
            ?.slice(5)
            .trim()
        : text;
      const payload = JSON.parse(jsonLine ?? "{}") as {
        result?: { isError?: boolean; structuredContent?: CommentList };
      };
      expect(payload.result?.isError).not.toBe(true);
      expect(payload.result?.structuredContent?.threads[0]?.id).toBe(thread.id);
      return payload.result?.structuredContent;
    };

    // 1. Read-only PAT calling MCP list_comments(threadId) must NOT settle queued targets.
    await callListCommentsMcp("read");
    let rows = await targetRows(artifactId, thread.id);
    expect(
      rows.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kReader,
      )?.state,
    ).toBe("queued");

    // 2. Service-level listThread with guest, capped, or readOnly viewer must NOT settle even if settleFor is passed.
    const settleFor = linkedWho(owner, "id-ro-5455", "Reader");
    for (const flags of [
      { guest: true },
      { capped: true },
      { readOnly: true },
    ] as const) {
      await listThread(
        E,
        artifactId,
        { ...viewerOf(owner), ...flags },
        thread.id,
        undefined,
        { withCursor: true, settleFor },
      );
      rows = await targetRows(artifactId, thread.id);
      expect(
        rows.find(
          (r) =>
            r.comment_id === rootId &&
            r.kind === "mention" &&
            r.key === kReader,
        )?.state,
      ).toBe("queued");
    }

    // 3. Control: full-scope PAT calling MCP list_comments(threadId) DOES settle queued targets.
    await callListCommentsMcp("full");
    rows = await targetRows(artifactId, thread.id);
    expect(
      rows.find(
        (r) =>
          r.comment_id === rootId && r.kind === "mention" && r.key === kReader,
      )?.state,
    ).toBe("seen");
  });
});
