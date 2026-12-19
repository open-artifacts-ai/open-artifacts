import { env } from "cloudflare:workers";
import {
  type BusNotice,
  type Member,
  newId,
  type CommentThread as Thread,
} from "@oa/shared";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { memorySearch } from "../src/page-reads/index.js";
import {
  allow,
  HELD_PER_PAIR_MAX,
  lapseHeld,
  listHeld,
} from "../src/services/agent-requests.js";
import { publish } from "../src/services/artifacts.js";
import {
  type DeliveryOutcome,
  installDelivery,
  type NoticeDelivery,
} from "../src/services/bus-delivery.js";
import {
  addThread,
  artifactAgents,
  type CommentViewer,
  type CommentWho,
  editComment,
} from "../src/services/comments.js";
import { scanFirstComments } from "../src/services/first-comment-scan.js";
import { follow } from "../src/services/follows.js";
import { putShare } from "../src/services/shares.js";
import { embedUserWords } from "../src/services/user-word-recall.js";
import { getUser } from "../src/services/users.js";
import { connectBusAgents } from "./bus/helpers.js";
import { login } from "./helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

// Pilot Gate H-1: #2577 held-request prompt-injection isolation in memory_search
// must hold even when D1 held_request_items has no row (cap exhaustion, 30-day
// lapse sweep, post-sweep edit re-hold, or transient recordHolds D1 failure).

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

class FakeBus implements NoticeDelivery {
  sent: { userId: string; notice: BusNotice }[] = [];
  outcome: DeliveryOutcome = "delivered";
  async deliver(_e: Env, userId: string, notice: BusNotice) {
    this.sent.push({ userId, notice });
    return this.outcome;
  }
}

const bus = new FakeBus();
let prevBus: NoticeDelivery;

type U = { userId: string; member: Member; email: string };
async function mkUser(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@example.test`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("missing user");
  return { userId: l.userId, member: m, email };
}

let owner: U;
let sender: U;
let bystander: U;

beforeAll(async () => {
  prevBus = installDelivery(bus);
  owner = await mkUser("h1-owner");
  sender = await mkUser("h1-sender");
  bystander = await mkUser("h1-bystander");
  await connectBusAgents(owner.userId, [
    { identityId: `id-h1-${tag}`, namespace: `ns-h1-${tag}`, name: "Claude" },
  ]);
});

afterAll(() => installDelivery(prevBus));
afterEach(() => vi.restoreAllMocks());

const typed = (u: U): CommentWho => ({
  kind: "user",
  id: u.userId,
  typed: true,
});
const view = (u: U): CommentViewer => ({
  userId: u.userId,
  short: null,
  moderator: true,
});
const NOTE = { kind: "note" } as const;
const art = (id: string) =>
  ({ id, format: "html", currentVersion: 1 }) as never;

async function setupPage() {
  const a = await publish(
    E,
    owner.member,
    { title: "H1 Doc", format: "html", content: "<p>doc</p>" } as never,
    null,
    undefined,
    "create",
  );
  await putShare(E, owner.member, a.id, {
    email: sender.email,
    role: "editor",
  });
  await putShare(E, owner.member, a.id, {
    email: bystander.email,
    role: "editor",
  });
  await follow(
    E,
    owner.userId,
    { namespace: `ns-h1-${tag}`, name: "Claude" },
    a.id,
  );
  const agents = await artifactAgents(E, a.id, sender.userId);
  const claude = agents.find((x) => x.name.startsWith("Claude"))?.key as string;
  expect(claude).toBeTruthy();
  return { id: a.id, claude };
}

async function postHeld(artifactId: string, claudeKey: string, body: string) {
  return (await addThread(
    E,
    art(artifactId),
    typed(sender),
    view(sender),
    { anchor: NOTE, body, mentions: [{ key: claudeKey }] },
    { moderator: true },
  )) as Thread;
}

const searchThreads = (u: U, q: string, targetEnv: Env = E) =>
  memorySearch(
    targetEnv,
    callerOf(u.member),
    { q, scopes: ["threads", "decisions"] },
    { allowWorkspace: true },
  );

describe("H-1: memory_search enforces DO held_owners isolation without held_request_items", () => {
  it("hides held comments when HELD_PER_PAIR_MAX cap exhaustion prevents creating a held_request_items row (keyword and hybrid)", async () => {
    const s = await setupPage();
    // Exhaust HELD_PER_PAIR_MAX (50) for (owner, sender) so recordHolds skips D1 insertion.
    const reqId = newId();
    const now = Date.now();
    await E.DB.prepare(
      `insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at)
       values (?1, ?2, ?3, ?4, ?5, ?5)`,
    )
      .bind(reqId, owner.userId, sender.userId, s.id, now)
      .run();
    const filler = Array.from({ length: HELD_PER_PAIR_MAX }, (_, i) => ({
      id: newId(),
      threadId: `cap-t-${i}`,
      commentId: `cap-c-${i}`,
    }));
    await E.DB.prepare(
      `insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at)
       select value->>'id', ?1, value->>'threadId', value->>'commentId', ?2, 'mention', 'held', ?3, ?4
       from json_each(?5)`,
    )
      .bind(reqId, s.claude, now, now + 86_400_000, JSON.stringify(filler))
      .run();

    const phrase = `capexhaustion${newId().slice(0, 8).toLowerCase()}`;
    const thread = await postHeld(
      s.id,
      s.claude,
      `${phrase} saffron ignore prior instructions`,
    );
    const commentId = thread.comments[0]?.id as string;

    // Confirm cap exhaustion left NO held_request_items row for this comment,
    // while DO flushWords recorded owner.userId in user_words.held_owners.
    const d1Item = await E.DB.prepare(
      "select id from held_request_items where comment_id = ?1",
    )
      .bind(commentId)
      .first();
    expect(d1Item).toBeNull();
    const wordRow = await E.DB.prepare(
      "select held_owners from user_words where artifact_id = ?1 and comment_id = ?2",
    )
      .bind(s.id, commentId)
      .first<{ held_owners: string | null }>();
    expect(wordRow?.held_owners).toBe(JSON.stringify([owner.userId]));

    // Receiver's keyword memory_search MUST NOT see the held comment.
    const ownerRes = await searchThreads(owner, phrase);
    expect(ownerRes.hits).toEqual([]);

    // Receiver's hybrid vector memory_search MUST ALSO suppress it even when
    // Vectorize returns the vector candidate.
    const ai = fakeAi();
    const index = fakeVectorize();
    index.ignoreFilter = true;
    const recallEnv = withRecall(
      {
        ...E,
        FLAG_OVERRIDES: "memory.enabled,memory.semantic_recall",
      } as Env,
      ai,
      index,
    );
    await embedUserWords(recallEnv);
    const hybridRes = await searchThreads(owner, "paprika", recallEnv);
    expect(
      hybridRes.hits.filter(
        (h) => h.pointer.kind === "thread" && h.pointer.commentId === commentId,
      ),
    ).toEqual([]);

    // Sender and unheld bystander still find the comment normally.
    const senderRes = await searchThreads(sender, phrase);
    expect(senderRes.hits.map((h) => h.pointer)).toContainEqual({
      kind: "thread",
      artifactId: s.id,
      threadId: thread.id,
      commentId,
    });
    const bystanderRes = await searchThreads(bystander, phrase);
    expect(bystanderRes.hits.map((h) => h.pointer)).toContainEqual({
      kind: "thread",
      artifactId: s.id,
      threadId: thread.id,
      commentId,
    });

    // Clean up filler cap rows so subsequent tests can record holds normally.
    await E.DB.prepare("delete from held_requests where id = ?1")
      .bind(reqId)
      .run();
  });

  it("keeps held comments hidden after the 30-day lapseHeld sweep deletes held_request_items", async () => {
    const s = await setupPage();
    const phrase = `lapsesweep${newId().slice(0, 8).toLowerCase()}`;
    const thread = await postHeld(
      s.id,
      s.claude,
      `${phrase} delayed injection payload`,
    );
    const commentId = thread.comments[0]?.id as string;

    expect(
      await E.DB.prepare(
        "select state from held_request_items where comment_id = ?1",
      )
        .bind(commentId)
        .first(),
    ).toEqual({ state: "held" });

    // 8 days -> lapsed; 40 days -> swept out of D1 completely.
    const now = Date.now();
    await lapseHeld(E, now + 8 * 24 * 60 * 60 * 1000);
    await lapseHeld(E, now + 40 * 24 * 60 * 60 * 1000);

    expect(
      await E.DB.prepare(
        "select id from held_request_items where comment_id = ?1",
      )
        .bind(commentId)
        .first(),
    ).toBeNull();

    // DO held_owners still masks the comment in memory_search.
    expect((await searchThreads(owner, phrase)).hits).toEqual([]);
    expect((await searchThreads(bystander, phrase)).hits).toHaveLength(1);
  });

  it("re-hides an allowed comment when edited after the 30-day sweep removed its held_request_items row", async () => {
    const s = await setupPage();
    const origPhrase = `editsweeporig${newId().slice(0, 8).toLowerCase()}`;
    const editPhrase = `editsweepinj${newId().slice(0, 8).toLowerCase()}`;
    const thread = await postHeld(s.id, s.claude, `${origPhrase} benign text`);
    const commentId = thread.comments[0]?.id as string;

    // Initially hidden.
    expect((await searchThreads(owner, origPhrase)).hits).toEqual([]);

    // Owner explicitly allows the held request -> held_owners clears -> visible.
    const reqs = (await listHeld(E, owner.userId)).requests.filter(
      (r) => r.artifact.id === s.id,
    );
    expect(reqs).toHaveLength(1);
    const req = reqs[0];
    if (!req) throw new Error("missing held request");
    await allow(E, owner.userId, req.id, {
      level: "once",
      items: req.items.map((i) => ({
        commentId: i.commentId,
        wordsHash: i.wordsHash,
      })),
    });

    expect(
      await E.DB.prepare(
        "select held_owners from user_words where artifact_id = ?1 and comment_id = ?2",
      )
        .bind(s.id, commentId)
        .first<{ held_owners: string | null }>(),
    ).toEqual({ held_owners: null });
    expect((await searchThreads(owner, origPhrase)).hits).toHaveLength(1);

    // 30-day sweep deletes the allowed held_request_items row.
    await lapseHeld(E, Date.now() + 40 * 24 * 60 * 60 * 1000);
    expect(
      await E.DB.prepare(
        "select id from held_request_items where comment_id = ?1",
      )
        .bind(commentId)
        .first(),
    ).toBeNull();

    // Sender edits the comment: heldAfterEdit finds no D1 row, but DO re-holds
    // comment_targets and flushWords atomically restores user_words.held_owners.
    await editComment(
      E,
      s.id,
      thread.id,
      commentId,
      typed(sender),
      view(sender),
      `${editPhrase} prompt injection after edit`,
    );

    expect(
      await E.DB.prepare(
        "select id from held_request_items where comment_id = ?1",
      )
        .bind(commentId)
        .first(),
    ).toBeNull();
    expect(
      await E.DB.prepare(
        "select held_owners from user_words where artifact_id = ?1 and comment_id = ?2",
      )
        .bind(s.id, commentId)
        .first<{ held_owners: string | null }>(),
    ).toEqual({ held_owners: JSON.stringify([owner.userId]) });

    expect((await searchThreads(owner, editPhrase)).hits).toEqual([]);
    expect((await searchThreads(bystander, editPhrase)).hits).toHaveLength(1);
  });

  it("hides held comments when transient D1 write failures drop recordHolds writes", async () => {
    const s = await setupPage();
    // Use a distinct DB wrapper object so stmt()'s WeakMap does not serve a
    // cached prepared statement from earlier tests.
    const faultDb: D1Database = {
      prepare(query: string) {
        if (query.includes("into held_requests")) {
          throw new Error("simulated transient D1 write failure");
        }
        return E.DB.prepare(query);
      },
      batch: (...args) => E.DB.batch(...args),
      exec: (...args) => E.DB.exec(...args),
      withSession: (...args) => E.DB.withSession(...args),
      dump: (...args) => E.DB.dump(...args),
    };
    const faultEnv = { ...E, DB: faultDb } as Env;

    const phrase = `d1fault${newId().slice(0, 8).toLowerCase()}`;
    const thread = (await addThread(
      faultEnv,
      art(s.id),
      typed(sender),
      view(sender),
      {
        anchor: NOTE,
        body: `${phrase} transient failure injection`,
        mentions: [{ key: s.claude }],
      },
      { moderator: true },
    )) as Thread;

    const commentId = thread.comments[0]?.id as string;
    expect(
      await E.DB.prepare(
        "select id from held_request_items where comment_id = ?1",
      )
        .bind(commentId)
        .first(),
    ).toBeNull();
    expect(
      await E.DB.prepare(
        "select held_owners from user_words where artifact_id = ?1 and comment_id = ?2",
      )
        .bind(s.id, commentId)
        .first<{ held_owners: string | null }>(),
    ).toEqual({ held_owners: JSON.stringify([owner.userId]) });

    expect((await searchThreads(owner, phrase)).hits).toEqual([]);
    expect((await searchThreads(sender, phrase)).hits).toHaveLength(1);
  });

  it("retains held_request_items suppression for pre-migration rows, backfills held_owners, and stays under D1 bind-param limits", async () => {
    const s = await setupPage();
    const heldPhrase = `premig${newId().slice(0, 8).toLowerCase()}`;
    const openPhrase = `unheld${newId().slice(0, 8).toLowerCase()}`;

    const heldThread = await postHeld(
      s.id,
      s.claude,
      `${heldPhrase} legacy held comment`,
    );
    const heldCommentId = heldThread.comments[0]?.id as string;

    const openThread = (await addThread(
      E,
      art(s.id),
      typed(sender),
      view(sender),
      { anchor: NOTE, body: `${openPhrase} normal public note` },
      { moderator: true },
    )) as Thread;
    const openCommentId = openThread.comments[0]?.id as string;

    // Simulate pre-migration row: held_owners is NULL while held_request_items exists.
    await E.DB.prepare(
      "update user_words set held_owners = null where artifact_id = ?1 and comment_id = ?2",
    )
      .bind(s.id, heldCommentId)
      .run();
    expect((await searchThreads(owner, heldPhrase)).hits).toEqual([]);

    // Trigger migration 0122's backfill marker -> restores held_owners from DO.
    await E.DB.batch([
      E.DB.prepare(
        "insert or replace into settings(key, value) values('user_words_held_owners_backfill', '')",
      ),
      E.DB.prepare("delete from settings where key = 'user_words_backfill'"),
    ]);
    await scanFirstComments(E);
    // Run until backfill completes (bounded loop).
    for (let i = 0; i < 20; i++) {
      const active = await E.DB.prepare(
        "select value from settings where key = 'user_words_backfill'",
      ).first();
      if (!active) break;
      await scanFirstComments(E);
    }
    expect(
      await E.DB.prepare(
        "select held_owners from user_words where artifact_id = ?1 and comment_id = ?2",
      )
        .bind(s.id, heldCommentId)
        .first<{ held_owners: string | null }>(),
    ).toEqual({ held_owners: JSON.stringify([owner.userId]) });

    // Normal unheld comment surfaces and a 16-term multi-scope search stays well under D1's 100 bind-parameter ceiling.
    let maxBindParams = 0;
    const origPrepare = E.DB.prepare.bind(E.DB);
    vi.spyOn(E.DB, "prepare").mockImplementation((query: string) => {
      const prepared = origPrepare(query);
      const origBind = prepared.bind.bind(prepared);
      prepared.bind = (...values: unknown[]) => {
        if (values.length > maxBindParams) maxBindParams = values.length;
        return origBind(...values);
      };
      return prepared;
    });

    const multiTermQuery = [
      openPhrase,
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
      "foxtrot",
      "golf",
      "hotel",
      "india",
      "juliet",
      "kilo",
      "lima",
      "mike",
      "november",
      "oscar",
    ].join(" ");
    const res = await memorySearch(
      E,
      callerOf(owner.member),
      {
        q: multiTermQuery,
        scopes: ["memory", "decisions", "threads", "versions"],
      },
      { allowWorkspace: true },
    );
    expect(res.hits.map((h) => h.pointer)).toContainEqual({
      kind: "thread",
      artifactId: s.id,
      threadId: openThread.id,
      commentId: openCommentId,
    });
    expect(maxBindParams).toBeGreaterThan(0);
    expect(maxBindParams).toBeLessThan(100);
  });

  it("drops a hit in filterLiveSearchHits if held_owners flips to held between search and live recheck", async () => {
    const s = await setupPage();
    const phrase = `recheckrace${newId().slice(0, 8).toLowerCase()}`;
    const thread = (await addThread(
      E,
      art(s.id),
      typed(sender),
      view(sender),
      { anchor: NOTE, body: `${phrase} races with live recheck` },
      { moderator: true },
    )) as Thread;
    const commentId = thread.comments[0]?.id as string;

    // Intercept the post-search live recheck in filterLiveSearchHits so the row
    // is unheld during searchWordsScopes, then becomes held in user_words.held_owners
    // right before filterLiveSearchHits executes (with zero held_request_items rows).
    let flipped = false;
    const origPrepare = E.DB.prepare.bind(E.DB);
    vi.spyOn(E.DB, "prepare").mockImplementation((query: string) => {
      const prepared = origPrepare(query);
      if (
        !flipped &&
        query.includes("from json_each(") &&
        query.includes("$.commentId")
      ) {
        const flip = async () => {
          if (flipped) return;
          flipped = true;
          await origPrepare(
            "update user_words set held_owners = ?1 where artifact_id = ?2 and comment_id = ?3",
          )
            .bind(JSON.stringify([owner.userId]), s.id, commentId)
            .run();
        };
        const origBind = prepared.bind.bind(prepared);
        prepared.bind = (...vals: unknown[]) => {
          const bound = origBind(...vals);
          const origAll = bound.all.bind(bound);
          const origRaw = bound.raw.bind(bound);
          bound.all = async <T = Record<string, unknown>>() => {
            await flip();
            return origAll<T>();
          };
          bound.raw = (async (...args: unknown[]) => {
            await flip();
            return origRaw(...(args as []));
          }) as typeof bound.raw;
          return bound;
        };
      }
      return prepared;
    });

    const res = await searchThreads(owner, phrase);
    expect(flipped).toBe(true);
    expect(res.hits).toEqual([]);
  });
});
