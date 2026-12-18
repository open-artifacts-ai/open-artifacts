import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { type Member, newId, R } from "@oa/shared";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { DIRECTORY_SYNC_CRON, RECOVERY_CRON, scheduled } from "../src/cron.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/services/folders.js";
import {
  type MaintenanceRequest,
  runMaintenance,
} from "../src/services/maintenance.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import {
  agentKey,
  embedUserWords,
  RECALL_DIMENSIONS,
  RECALL_METADATA_INDEXES,
  RECALL_MIN_SCORE,
  RECALL_MODEL,
  RECALL_PAUSE_KEY,
  recallMode,
  revision,
  vectorId,
} from "../src/services/user-word-recall.js";
import { fuseRanks, listUserDecisions } from "../src/services/user-words.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { storeSignoff } from "./legacy-signoff.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";
import {
  embedText,
  fakeAi,
  fakeVectorize,
  withRecall,
} from "./recall-fakes.js";

// Part C of #2324: recall by meaning over a user's recorded words. Workers AI
// and Vectorize cannot run locally, so fakes (recall-fakes.ts) are injected
// as env overrides, as the thumbnail and mail tests do.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
const ai = fakeAi();
const index = fakeVectorize();
const bound = () => withRecall(E, ai, index);

type U = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  token: string;
};
const clients: Client[] = [];
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email);
  const member = (await getUser(E, l.userId)) as Member;
  const { token } = await createPat(env, l.userId, prefix);
  return { ...l, member, email, token };
}
async function client(u: U, e: Env = bound(), token = u.token) {
  const c = await connect(token, { env: e });
  clients.push(c);
  return c;
}
let owner: U;
let reader: U;
beforeAll(async () => {
  owner = await mk("rc-owner");
  reader = await mk("rc-reader");
});
afterAll(async () => {
  await Promise.all(clients.map((c) => close(c)));
});
afterEach(async () => {
  index.ignoreFilter = false;
  index.lag = false;
  index.failWrites = null;
  index.failQuery = null;
  index.hang = false;
  ai.failWith = null;
  ai.failWhen = null;
  ai.hang = false;
  ai.holdNext = null;
  vi.useRealTimers();
  await env.DB.prepare("delete from settings where key=?")
    .bind(RECALL_PAUSE_KEY)
    .run();
});

const pub = async (member = owner.member) =>
  (
    await publish(
      E,
      member,
      {
        title: "doc",
        format: "html",
        content: "<p>hello</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;
const say = async (u: U, id: string, body: string) => {
  const r = await api(app, R.comments(id), u.cookie, {
    method: "POST",
    body: { body, anchor: { kind: "note" } },
  });
  expect(r.status).toBe(201);
  // The REST body shape is not pinned here: read the new row's id from the index.
  const row = await env.DB.prepare(
    "select comment_id as c from user_words where artifact_id=? and user_id=? and text=?",
  )
    .bind(id, u.userId, body)
    .first<{ c: string }>();
  return row?.c as string;
};
type Entry = {
  commentId: string;
  text: string;
  kind: string;
  yes: boolean;
  userId: string;
};
type Found = { entries: Entry[]; nextCursor: string | null; recall?: string };
const find = async (c: Client, args: Record<string, unknown>) => {
  const r = await tool(c, "list_user_decisions", args);
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as Found;
};
const drain = () => embedUserWords(bound());
/** The vector id the drain recorded for a comment (one row per entry). */
const currentVector = async (commentId: string) =>
  (
    await env.DB.prepare(
      "select vector_id as v from user_word_vectors where comment_id=?",
    )
      .bind(commentId)
      .first<{ v: string }>()
  )?.v as string;
const queued = async () =>
  (
    await env.DB.prepare(
      "select count(*) as n from user_words_embed_queue",
    ).first<{ n: number }>()
  )?.n;
const pendingDeletes = async () =>
  (
    await env.DB.prepare(
      "select count(*) as n from user_word_vector_deletes",
    ).first<{ n: number }>()
  )?.n;
const OPTS = [
  { id: "wide", label: "Wide hero" },
  { id: "compact", label: "Compact hero" },
];
const ask = (to: string[]) => ({
  question: "Which layout do we ship?",
  options: OPTS,
  recommended: { optionId: "compact", why: "Loads faster" },
  to: to.map((key) => ({ key })),
});
const decide = async (
  id: string,
  row: { threadId: string; commentId: string },
  body: object,
) => {
  const r = await api(
    app,
    R.commentAnswer(id, row.threadId, row.commentId),
    owner.cookie,
    {
      method: "POST",
      body,
    },
  );
  expect(r.status).toBe(200);
};

describe("recall by meaning", () => {
  it("1: finds words by meaning with no shared keyword, and says hybrid", async () => {
    const id = await pub();
    await say(owner, id, "bandaids on top of bandaids");
    await say(owner, id, "saffron for the paella");
    await drain();
    const c = await client(owner);
    const r = await find(c, { artifactId: id, q: "patching things" });
    expect(r.recall).toBe("hybrid");
    expect(r.entries[0]).toMatchObject({ text: "bandaids on top of bandaids" });
    const q = ai.queries().at(-1);
    expect(q).toBe("task: search result | query: patching things");
    expect(ai.documents().at(-1)).toMatch(/^title: none \| text: /);
    expect(ai.calls.at(-1)).toMatchObject({
      model: RECALL_MODEL,
      dimensions: RECALL_DIMENSIONS,
    });
    expect(index.queries.at(-1)).toMatchObject({
      topK: 100,
      returnMetadata: "none",
      filter: { u: owner.userId, a: id },
    });
  });

  it("1b: an unrelated query gets no meaning hits, but keyword hits still come through", async () => {
    const id = await pub();
    await say(owner, id, "bandaids on top of bandaids");
    await say(owner, id, "saffron for the paella");
    await drain();
    const c = await client(owner);
    const none = await find(c, { artifactId: id, q: "launch" });
    expect(none.recall).toBe("hybrid");
    expect(none.entries).toEqual([]);
    const kw = await find(c, { artifactId: id, q: "paella" });
    expect(kw.entries.map((e: { text: string }) => e.text)).toEqual([
      "saffron for the paella",
    ]);
  });

  it("combines a keyword and a semantic hit, rejecting near misses below the calibrated cutoff", async () => {
    const id = await pub();
    const keyword = await say(owner, id, "launch");
    const related = await say(owner, id, "release");
    const noise = await say(owner, id, "unrelated");
    await drain();
    const hits = [
      { id: await currentVector(related), score: 0.76 },
      { id: await currentVector(noise), score: 0.7544 },
    ];
    expect(RECALL_MIN_SCORE).toBe(0.76);
    const vectors = {
      ...index,
      query: async () => ({ matches: hits, count: hits.length }),
    };
    const c = await client(owner, withRecall(E, ai, vectors));
    const r = await find(c, { artifactId: id, q: "launch" });
    expect(r.entries.map((e) => e.commentId).sort()).toEqual(
      [keyword, related].sort(),
    );
    hits.shift();
    expect((await find(c, { artifactId: id, q: "narwhal" })).entries).toEqual(
      [],
    );
  });

  it("2: another user's words never come back, even when the index ignores its filter", async () => {
    const id = await pub();
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "commenter",
    });
    await say(owner, id, "bandaids on top of bandaids");
    await say(reader, id, "bandaids forever, patches everywhere");
    await drain();
    index.ignoreFilter = true;
    const mine = await find(await client(owner), {
      artifactId: id,
      q: "patching things",
    });
    expect(mine.recall).toBe("hybrid");
    expect(mine.entries.map((e) => e.userId)).toEqual([owner.userId]);
    const theirs = await find(await client(reader), {
      artifactId: id,
      q: "patching things",
    });
    expect(theirs.entries.map((e) => e.userId)).toEqual([reader.userId]);
  });

  it("3: a revoked share, comments off and a deleted page drop vector hits", async () => {
    const id = await pub();
    await putShare(E, owner.member, id, {
      email: reader.email,
      role: "commenter",
    });
    await say(reader, id, "bandaids on top of bandaids");
    await drain();
    const c = await client(reader);
    const q = { artifactId: id, q: "patching things" };
    expect((await find(c, q)).entries).toHaveLength(1);
    await deleteShare(E, owner.member, id, reader.email);
    expect((await find(c, q)).entries).toEqual([]);

    const off = await pub();
    await say(owner, off, "bandaids on top of bandaids");
    await drain();
    const o = await client(owner);
    expect(
      (await find(o, { artifactId: off, q: "patching things" })).entries,
    ).toHaveLength(1);
    await api(app, R.artifact(off), owner.cookie, {
      method: "PATCH",
      body: { comments: false },
    });
    expect(
      (await find(o, { artifactId: off, q: "patching things" })).entries,
    ).toEqual([]);

    const gone = await pub();
    await say(owner, gone, "bandaids on top of bandaids");
    await drain();
    expect(
      (await find(o, { artifactId: gone, q: "patching things" })).entries,
    ).toHaveLength(1);
    const del = await api(app, R.artifact(gone), owner.cookie, {
      method: "DELETE",
    });
    expect(del.ok).toBe(true);
    expect(
      (await find(o, { artifactId: gone, q: "patching things" })).entries,
    ).toEqual([]);
  });

  it("4: a changed answer before the drain drops the stale vector; after it, meaning finds the new text", async () => {
    const id = await pub();
    const row = await (async () => {
      const c = await client(owner);
      const r = await tool(c, "add_comment", {
        id,
        body: "Question",
        ask: ask(["me"]),
      });
      return r.structuredContent as { threadId: string; commentId: string };
    })();
    await decide(id, row, { optionId: "wide" });
    await drain();
    const c = await client(owner);
    expect(
      (await find(c, { artifactId: id, q: "design" })).entries,
    ).toHaveLength(1);
    await decide(id, row, {
      ownWords: { text: "bandaids on top of bandaids" },
    });
    // Not drained: the old vector (Wide hero) must not answer, keyword finds the new words once.
    const before = await find(c, { artifactId: id, q: "design" });
    expect(before.entries).toEqual([]);
    expect((await find(c, { artifactId: id, q: "bandaids" })).entries).toEqual([
      expect.objectContaining({
        commentId: row.commentId,
        kind: "own_words_answer",
        text: "bandaids on top of bandaids",
      }),
    ]);
    await drain();
    const after = await find(c, { artifactId: id, q: "patching things" });
    expect(after.entries).toEqual([
      expect.objectContaining({
        commentId: row.commentId,
        kind: "own_words_answer",
        text: "bandaids on top of bandaids",
      }),
    ]);
  });

  it("4b: an edited answer with the same key drops its old vector before the drain (original answer re-check)", async () => {
    const id = await pub();
    const commentId = await say(owner, id, "bandaids on top of bandaids");
    await drain();
    const c = await client(owner);
    expect(
      (await find(c, { artifactId: id, q: "patching things" })).entries[0],
    ).toMatchObject({ commentId });
    const thread = await env.DB.prepare(
      "select thread_id as t, at from user_words where artifact_id=? and comment_id=?",
    )
      .bind(id, commentId)
      .first<{ t: string; at: string }>();
    const e = await api(
      app,
      R.comment(id, thread?.t as string, commentId),
      owner.cookie,
      { method: "PATCH", body: { body: "saffron for the paella" } },
    );
    expect(e.status).toBe(200);
    const row = await env.DB.prepare(
      "select kind, at from user_words where artifact_id=? and comment_id=?",
    )
      .bind(id, commentId)
      .first<{ kind: string; at: string }>();
    // Same key, newer at: the stored vector is for the old words.
    expect(row?.kind).toBe("typed_comment");
    expect(row?.at).not.toBe(thread?.at);
    const stale = await env.DB.prepare(
      "select at from user_word_vectors where artifact_id=? and comment_id=?",
    )
      .bind(id, commentId)
      .first<{ at: string }>();
    expect(stale?.at).toBe(thread?.at);
    expect(
      (await find(c, { artifactId: id, q: "patching things" })).entries,
    ).toEqual([]);
    await drain();
    expect(
      (await find(c, { artifactId: id, q: "spices" })).entries[0],
    ).toMatchObject({ commentId, text: "saffron for the paella" });
  });

  it("4c: the option label alone carries the meaning of a plain pick", async () => {
    const id = await pub();
    const c = await client(owner);
    const r = await tool(c, "add_comment", {
      id,
      body: "Question",
      ask: {
        question: "What do we do?",
        options: [
          { id: "fix", label: "Bandaid fix" },
          { id: "redo", label: "Full rewrite" },
        ],
        recommended: { optionId: "redo", why: "Cleaner" },
        to: [{ key: "me" }],
      },
    });
    const row = r.structuredContent as { threadId: string; commentId: string };
    await decide(id, row, { optionId: "fix" });
    await drain();
    expect(ai.documents().at(-1)).toContain("Bandaid fix");
    const found = await find(c, { artifactId: id, q: "patching things" });
    expect(found.recall).toBe("hybrid");
    expect(found.entries[0]).toMatchObject({
      kind: "decision",
      optionLabel: "Bandaid fix",
    });
  });

  it("5/6: yes is true only for the asking agent; a close match and a sign-off vote never make it true", async () => {
    const id = await pub();
    const asker = await client(owner);
    const post = async (extra: object) =>
      (await tool(asker, "add_comment", { id, body: "Question", ask: extra }))
        .structuredContent as {
        threadId: string;
        commentId: string;
      };
    const one = await post(ask(["me"]));
    await decide(id, one, { optionId: "wide" });
    const group = await post({
      question: "Release review?",
      to: [{ key: "me" }],
      options: [
        { id: "ready", label: "Ready" },
        { id: "not_yet", label: "Not yet" },
      ],
    });
    await storeSignoff(E, id, group.commentId);
    await decide(id, group, { optionId: "ready" });
    await drain();
    const mine = await find(asker, { artifactId: id, q: "design" });
    expect(mine.recall).toBe("hybrid");
    expect(mine.entries.find((e) => e.kind === "decision")?.yes).toBe(true);
    const other = await client(
      owner,
      bound(),
      (await createPat(env, owner.userId, "another")).token,
    );
    const theirs = await find(other, { artifactId: id, q: "design" });
    expect(theirs.entries.find((e) => e.kind === "decision")?.yes).toBe(false);
    const votes = (
      await find(asker, { artifactId: id, q: "shipping release" })
    ).entries.filter((e) => e.kind === "signoff_vote");
    expect(votes.length).toBeGreaterThan(0);
    expect(votes.every((v) => v.yes === false)).toBe(true);
  });

  it("7: offset cursor pages, is capped, and rejects the keyset form and bad input", async () => {
    const id = await pub();
    for (const n of [1, 2, 3]) await say(owner, id, `patch number ${n}`);
    await drain();
    const c = await client(owner);
    const q = { artifactId: id, q: "patching" };
    const all = (await find(c, { ...q, limit: 3 })).entries;
    expect(all).toHaveLength(3);
    const one = await find(c, { ...q, limit: 1 });
    expect(one.nextCursor).toMatch(/^r\./);
    const two = await find(c, { ...q, limit: 1, cursor: one.nextCursor });
    expect([one.entries[0], two.entries[0]]).toEqual(all.slice(0, 2));
    const last = await find(c, { ...q, limit: 2, cursor: one.nextCursor });
    expect(last.entries).toEqual(all.slice(1));
    expect(last.nextCursor).toBeNull();
    const bad = async (cursor: string, args: object = q) => {
      const r = await tool(c, "list_user_decisions", { ...args, cursor });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/Invalid decisions cursor/);
    };
    await bad("2026-01-01T00:00:00.000Z|a|b|typed_comment");
    await bad("r.not-base64!");
    await bad(`r.${btoa(JSON.stringify({ o: 101 }))}`);
    await bad(`r.${btoa(JSON.stringify({ o: -1 }))}`);
    await bad(one.nextCursor as string, { artifactId: id });
  });

  it("8: the embedded text is the guest-masked text", async () => {
    const id = await pub();
    await env.DB.prepare(
      `insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,question,text,guest_question,guest_text,keywords,guest_keywords,eligible,asker)
       values(?,?,?,?,?,?,?,?,?,?,'["privatehandle","patching"]','["agent","patching"]',0,null)`,
    )
      .bind(
        id,
        "th1",
        "cm1",
        "typed_comment",
        owner.userId,
        "2026-01-01T00:00:00.000Z",
        null,
        "ask @PRIVATEHANDLE about patching",
        null,
        "ask agent about patching",
      )
      .run();
    const guest = {
      kind: "user" as const,
      user: { ...owner.member, role: "guest" as const },
    };
    const guestSearch = (q: string) =>
      listUserDecisions(E, guest, null, { artifactId: id, q });
    expect((await guestSearch("privatehandle absent")).entries).toEqual([]);
    expect((await guestSearch("agent absent")).entries[0]?.text).toBe(
      "ask agent about patching",
    );
    const before = ai.documents().length;
    await drain();
    const sent = ai.documents().slice(before).join("\n");
    expect(sent).toContain("ask agent about patching");
    expect(sent).not.toContain("PRIVATEHANDLE");
  });
});

describe("keyword fallback", () => {
  const seed = async () => {
    const id = await pub();
    await say(owner, id, "bandaids on top of bandaids");
    await drain();
    return id;
  };

  it("9: no bindings means keyword mode, same entries as before", async () => {
    const id = await pub();
    await say(owner, id, "bandaids on top of bandaids");
    // Not having the bindings is normal on self-host: an info line, not a warning.
    const warn = vi.spyOn(console, "log").mockImplementation(() => {});
    const keyword = await find(await client(owner, E), {
      artifactId: id,
      q: "bandaids",
    });
    expect(keyword.recall).toBe("keyword");
    expect(keyword.entries).toHaveLength(1);
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "user_words_recall_fallback",
    );
    const half = await find(await client(owner, withRecall(E, ai, null)), {
      artifactId: id,
      q: "bandaids",
    });
    expect(half.recall).toBe("keyword");
    expect(half.entries).toEqual(keyword.entries);
    // Without q nothing changes: no recall field, newest first.
    const plain = await find(await client(owner, E), { artifactId: id });
    expect(plain.recall).toBeUndefined();
    warn.mockRestore();
  });

  it("9b: the keyword list ranks by matched terms, then newest, and a natural question still finds words", async () => {
    const id = await pub();
    const both = await say(owner, id, "bandaids and saffron");
    const one = await say(owner, id, "only bandaids");
    await say(owner, id, "nothing relevant");
    const c = await client(owner, E);
    const r = await find(c, { artifactId: id, q: "bandaids saffron" });
    expect(r.entries.map((e) => e.commentId)).toEqual([both, one]);
    const nat = await find(c, {
      artifactId: id,
      q: "what did we decide about bandaids",
    });
    expect(nat.entries.map((e) => e.commentId)).toEqual([one, both]);
  });

  it("ranks rare evidence ahead of repeated question words, folds inflections and keeps literals", async () => {
    const id = await pub();
    const flight = await say(owner, id, "TestFlight beta distribution");
    const pin = await say(owner, id, "Keep the pinned header");
    const flags = await say(owner, id, "Experimental features");
    const lit = await say(owner, id, "IT");
    await say(owner, id, "build");
    for (let n = 0; n < 6; n++) {
      await say(
        owner,
        id,
        `What goes into the first build? Who should be able to switch on the build? ${n}`,
      );
    }
    const c = await client(owner, E);
    const top = async (q: string) =>
      (await find(c, { artifactId: id, q })).entries[0]?.commentId;
    expect(await top("What goes into the first TestFlight build?")).toBe(
      flight,
    );
    expect(
      await top("Who should be able to switch on experimental features?"),
    ).toBe(flags);
    // A one-word document wins length and recency, but loses on IDF.
    expect(await top("build TestFlight")).toBe(flight);
    expect(await top("pin toolbar")).toBe(pin);
    expect(await top("IT")).toBe(lit);
    expect(await top("What should we do about narwhals?")).toBeUndefined();
    await say(owner, id, "pin");
    expect(
      (await find(c, { artifactId: id, q: "pinned" })).entries.map(
        (e) => e.text,
      ),
    ).toContain("pin");
  });

  it("excludes revoked rows from document frequency as well as results", async () => {
    const visible = await pub();
    const revoked = await pub();
    for (const id of [visible, revoked]) {
      await putShare(E, owner.member, id, {
        email: reader.email,
        role: "commenter",
      });
    }
    await say(reader, visible, "alpha");
    const newer = await say(reader, visible, "beta");
    await say(reader, revoked, "beta");
    await deleteShare(E, owner.member, revoked, reader.email);
    const c = await client(reader, E);
    const r = await find(c, { q: "alpha beta" });
    expect(r.entries.map((e) => e.text)).toEqual(["beta", "alpha"]);
    expect(r.entries[0]?.commentId).toBe(newer);
  });

  it("10: an AI error falls back to keywords; a quota error pauses until 00:00 UTC", async () => {
    const id = await seed();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = await client(owner);
    ai.failWith = new Error("boom");
    const r = await find(c, { artifactId: id, q: "bandaids" });
    expect(r.recall).toBe("keyword");
    expect(r.entries).toHaveLength(1);
    expect(warn.mock.calls.flat().join(" ")).toMatch(
      /user_words_recall_fallback.*error/,
    );
    expect(await recallMode(bound())).toBe("hybrid");
    ai.failWith = new Error("3036: Account limited");
    expect((await find(c, { artifactId: id, q: "bandaids" })).recall).toBe(
      "keyword",
    );
    expect(await recallMode(bound())).toBe("keyword");
    const calls = ai.calls.length;
    expect((await find(c, { artifactId: id, q: "bandaids" })).recall).toBe(
      "keyword",
    );
    expect(ai.calls.length).toBe(calls);
    warn.mockRestore();
  });

  it("11: an index error, an index that lags and a timeout all fall back; new words are found by keyword at once", async () => {
    const id = await seed();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = await client(owner);
    index.failQuery = new Error("vectorize down");
    expect((await find(c, { artifactId: id, q: "bandaids" })).recall).toBe(
      "keyword",
    );
    index.failQuery = null;
    // A word saved seconds ago: no vector yet, keyword finds it immediately.
    await say(owner, id, "hotfix for the launch");
    const fresh = await find(c, { artifactId: id, q: "hotfix" });
    expect(fresh.recall).toBe("hybrid");
    expect(fresh.entries.map((e) => e.text)).toContain("hotfix for the launch");
    // Lagging index: vectors written but not visible yet.
    index.lag = true;
    await say(owner, id, "workaround for the layout");
    await drain();
    const lagged = await find(c, { artifactId: id, q: "workaround" });
    expect(lagged.entries.map((e) => e.text)).toContain(
      "workaround for the layout",
    );
    index.lag = false;
    index.reveal();
    // Timeout: the index never answers.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    index.hang = true;
    const pending = find(c, { artifactId: id, q: "bandaids" });
    await vi.advanceTimersByTimeAsync(1600);
    const timed = await pending;
    vi.useRealTimers();
    expect(timed.recall).toBe("keyword");
    expect(timed.entries).toHaveLength(1);
    expect(warn.mock.calls.flat().join(" ")).toMatch(
      /user_words_recall_fallback.*timeout/,
    );
    warn.mockRestore();
  });
});

describe("the drain", () => {
  it("12: deleting a comment queues it; the drain deletes the vector and its row", async () => {
    const id = await pub();
    const commentId = await say(owner, id, "bandaids on top of bandaids");
    await drain();
    const vid = await currentVector(commentId as string);
    expect(index.store.has(vid)).toBe(true);
    const meta = index.store.get(vid)?.metadata;
    expect(meta).toMatchObject({ u: owner.userId, a: id, s: "word" });
    expect(typeof meta?.t).toBe("number");
    const thread = await env.DB.prepare(
      "select thread_id as t from user_words where comment_id=?",
    )
      .bind(commentId)
      .first<{ t: string }>();
    const del = await api(
      app,
      R.comment(id, thread?.t as string, commentId as string),
      owner.cookie,
      {
        method: "DELETE",
      },
    );
    expect(del.ok).toBe(true);
    expect(await queued()).toBeGreaterThan(0);
    await drain();
    expect(index.store.has(vid)).toBe(false);
    expect(index.deletes.flat()).toContain(vid);
    const row = await env.DB.prepare(
      "select 1 as n from user_word_vectors where vector_id=?",
    )
      .bind(vid)
      .first();
    expect(row).toBeNull();
    expect(await queued()).toBe(0);
  });

  it("13: purging an artifact (FK cascade) queues its words and the drain deletes the orphan vector", async () => {
    const id = await pub();
    const commentId = await say(owner, id, "bandaids on top of bandaids");
    await drain();
    const vid = await currentVector(commentId as string);
    expect(index.store.has(vid)).toBe(true);
    await env.DB.prepare("delete from artifacts where id=?").bind(id).run();
    expect(
      await env.DB.prepare("select 1 as n from user_words where artifact_id=?")
        .bind(id)
        .first(),
    ).toBeNull();
    // The delete trigger fired on the cascade: the key is queued.
    const q = await env.DB.prepare(
      "select count(*) as n from user_words_embed_queue where artifact_id=?",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(q?.n).toBe(1);
    await drain();
    expect(index.store.has(vid)).toBe(false);
    expect(
      await env.DB.prepare(
        "select 1 as n from user_word_vectors where artifact_id=?",
      )
        .bind(id)
        .first(),
    ).toBeNull();
  });

  it("14: an unchanged row is not embedded again; a rewrite with the same at makes no AI call", async () => {
    const id = await pub();
    const commentId = await say(owner, id, "bandaids on top of bandaids");
    await drain();
    await drain();
    // Re-flush as flushWords does: delete and insert the same row.
    const row = await env.DB.prepare(
      "select * from user_words where comment_id=?",
    )
      .bind(commentId)
      .first<Record<string, unknown>>();
    await env.DB.prepare("delete from user_words where comment_id=?")
      .bind(commentId)
      .run();
    const cols = Object.keys(row ?? {}).filter((k) => k !== "id");
    await env.DB.prepare(
      `insert into user_words(${cols.join(",")}) values(${cols.map(() => "?").join(",")})`,
    )
      .bind(...cols.map((k) => (row as Record<string, unknown>)[k]))
      .run();
    expect(await queued()).toBeGreaterThan(0);
    const calls = ai.calls.length;
    const writes = index.upserts.length;
    await drain();
    expect(ai.calls.length).toBe(calls);
    expect(index.upserts.length).toBe(writes);
    expect(await queued()).toBe(0);
  });

  it("14b: only the changed row is embedded again", async () => {
    const id = await pub();
    await say(owner, id, "first words");
    const second = await say(owner, id, "second words");
    await drain();
    const before = ai.documents().length;
    await env.DB.prepare("update user_words set at=?1 where comment_id=?2")
      .bind("2030-01-01T00:00:00.000Z", second)
      .run();
    await env.DB.prepare("delete from user_words where comment_id=?")
      .bind("nothing")
      .run();
    // Simulate flushWords rewriting just the second row.
    const row = await env.DB.prepare(
      "select * from user_words where comment_id=?",
    )
      .bind(second)
      .first<Record<string, unknown>>();
    await env.DB.prepare("delete from user_words where comment_id=?")
      .bind(second)
      .run();
    const cols = Object.keys(row ?? {}).filter((k) => k !== "id");
    await env.DB.prepare(
      `insert into user_words(${cols.join(",")}) values(${cols.map(() => "?").join(",")})`,
    )
      .bind(...cols.map((k) => (row as Record<string, unknown>)[k]))
      .run();
    await drain();
    expect(ai.documents().slice(before)).toEqual([
      "title: none | text: second words",
    ]);
  });

  it("a quota error pauses the drain and leaves the queue; an index write failure pauses too; other errors retry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await pub();
    await say(owner, id, "words to embed");
    ai.failWith = new Error("boom");
    await drain();
    expect(await queued()).toBeGreaterThan(0);
    expect(await recallMode(bound())).toBe("hybrid");
    ai.failWith = Object.assign(new Error("Account limited"), {
      code: 3036,
      status: 429,
    });
    await drain();
    expect(await recallMode(bound())).toBe("keyword");
    const paused = await env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(RECALL_PAUSE_KEY)
      .first<{ value: string }>();
    const next = new Date();
    expect(Number(paused?.value)).toBe(
      Date.UTC(
        next.getUTCFullYear(),
        next.getUTCMonth(),
        next.getUTCDate() + 1,
      ),
    );
    await env.DB.prepare("delete from settings where key=?")
      .bind(RECALL_PAUSE_KEY)
      .run();
    ai.failWith = null;
    index.failWrites = new Error("write failed");
    await drain();
    expect(await recallMode(bound())).toBe("keyword");
    expect(await queued()).toBeGreaterThan(0);
    // Tomorrow it resumes, past the failed writer's settlement window.
    index.failWrites = null;
    await env.DB.prepare("delete from settings where key=?")
      .bind(RECALL_PAUSE_KEY)
      .run();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400000);
    try {
      await drain();
      expect(await queued()).toBe(0);
    } finally {
      clock.mockRestore();
      warn.mockRestore();
    }
  });

  it("one bad row cannot block the queue: it is retried alone, then dropped, and its neighbours embed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await pub();
    await say(owner, id, "poison words that the model rejects");
    const good = await say(owner, id, "bandaids on top of bandaids");
    ai.failWhen = (t) => t.includes("poison");
    await drain();
    const c = await client(owner);
    expect(
      (await find(c, { artifactId: id, q: "patching things" })).recall,
    ).toBe("hybrid");
    expect(
      (await find(c, { artifactId: id, q: "patching things" })).entries[0],
    ).toMatchObject({ commentId: good });
    expect(await queued()).toBe(1);
    await drain();
    await drain();
    expect(await queued()).toBe(0);
    expect(
      warn.mock.calls.some((a) =>
        String(a[0]).includes("user_words_embed_dropped"),
      ),
    ).toBe(true);
    warn.mockRestore();
  });

  it("does nothing, and never throws, without the bindings", async () => {
    await expect(embedUserWords(E)).resolves.toBeUndefined();
    await expect(
      embedUserWords(withRecall(E, ai, null)),
    ).resolves.toBeUndefined();
  });
});

describe("agent filter and overlapping drains", () => {
  it("17: the asking-agent filter applies before the nearest 100 are cut", async () => {
    const id = await pub();
    const c = await client(owner);
    const r = (
      await tool(c, "add_comment", { id, body: "Question", ask: ask(["me"]) })
    ).structuredContent as { threadId: string; commentId: string };
    await decide(id, r, { optionId: "wide" });
    // The asking agent is the one the ask was written through, not set by hand.
    const written = await env.DB.prepare(
      "select filter_agent as f from user_words where artifact_id=? and kind='decision'",
    )
      .bind(id)
      .first<{ f: string | null }>();
    const asker = written?.f as string;
    expect(asker).toBeTruthy();
    // 100 vectors that sit nearer to the query than the real entry, all from other agents.
    const near = embedText("design hero layout");
    const other = await agentKey("some-other-agent");
    for (let n = 0; n < 100; n++)
      index.store.set(`decoy-${tag}-${n}`, {
        values: near,
        metadata: {
          u: owner.userId,
          a: id,
          t: Date.now(),
          s: "word",
          fa: other,
          ga: other,
        },
        visible: true,
      });
    await drain();
    const want = await find(c, {
      artifactId: id,
      q: "design",
      agent: asker,
    });
    expect(want.recall).toBe("hybrid");
    expect(want.entries).toHaveLength(1);
    expect(want.entries[0]?.kind).toBe("decision");
    const asked = index.queries.at(-1)?.filter as Record<string, unknown>;
    expect(asked.fa).toBe(await agentKey(asker));
    // The exact D1 filter still decides: another agent name returns nothing.
    const none = await find(c, {
      artifactId: id,
      q: "design",
      agent: "some-other-agent",
    });
    expect(none.entries).toEqual([]);
    for (const k of [...index.store.keys()])
      if (k.startsWith("decoy-")) index.store.delete(k);
  });

  it("18: a slow old drain that loses to a newer one cleans up after itself and the new text stays recallable", async () => {
    const id = await pub();
    const c = await client(owner);
    const commentId = await say(owner, id, "saffron for the paella");
    const row = async () =>
      (await env.DB.prepare(
        "select thread_id as t, at, filter_agent as fa, guest_agent as ga from user_words where artifact_id=? and comment_id=?",
      )
        .bind(id, commentId)
        .first<{
          t: string;
          at: string;
          fa: string | null;
          ga: string | null;
        }>()) as {
        t: string;
        at: string;
        fa: string | null;
        ga: string | null;
      };
    const idAt = (w: { at: string; fa: string | null; ga: string | null }) =>
      vectorId(
        id,
        commentId,
        owner.userId,
        "typed_comment",
        revision(w.at, w.fa, w.ga),
      );
    const v1 = await idAt(await row());
    // The old drain embeds v1 and parks before any write.
    let entered = () => {};
    const parked = new Promise<void>((res) => {
      entered = res;
    });
    let release = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    ai.holdNext = { entered, release: gate };
    const old = drain();
    await parked;
    // The text changes and a newer drain finishes first.
    const edit = await api(
      app,
      R.comment(id, (await row()).t, commentId),
      owner.cookie,
      {
        method: "PATCH",
        body: { body: "bandaids on top of bandaids" },
      },
    );
    expect(edit.status).toBe(200);
    const v2 = await idAt(await row());
    expect(v2).not.toBe(v1);
    await drain();
    expect(await currentVector(commentId)).toBe(v2);
    expect(await queued()).toBe(0);
    // The old drain resumes and refuses to dispatch v1 after the edit.
    release();
    await old;
    expect(await currentVector(commentId)).toBe(v2);
    expect(index.store.has(v2)).toBe(true);
    expect(index.store.has(v1)).toBe(false);
    expect(index.upserts.flat().map((v) => v.id)).not.toContain(v1);
    // No further edit and no further drain: meaning still finds the new text.
    const found = await find(c, { artifactId: id, q: "patching things" });
    expect(found.entries[0]).toMatchObject({
      text: "bandaids on top of bandaids",
    });
  });

  it("18b: the newer drain wins after the older one finished: it deletes the vector it replaced", async () => {
    const id = await pub();
    const commentId = await say(owner, id, "saffron for the paella");
    await drain();
    const v1 = await currentVector(commentId);
    const thread = await env.DB.prepare(
      "select thread_id as t from user_words where comment_id=?",
    )
      .bind(commentId)
      .first<{ t: string }>();
    const edit = await api(
      app,
      R.comment(id, thread?.t as string, commentId),
      owner.cookie,
      { method: "PATCH", body: { body: "bandaids on top of bandaids" } },
    );
    expect(edit.status).toBe(200);
    let entered = () => {};
    const parked = new Promise<void>((res) => {
      entered = res;
    });
    let release = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    ai.holdNext = { entered, release: gate };
    const next = drain();
    await parked;
    // The edit retires v1 even when its replacement cannot finish.
    expect(index.store.has(v1)).toBe(false);
    release();
    await next;
    const v2 = await currentVector(commentId);
    expect(v2).not.toBe(v1);
    expect(index.store.has(v2)).toBe(true);
    expect(index.store.has(v1)).toBe(false);
    expect(index.deletes.flat()).toContain(v1);
    expect(await pendingDeletes()).toBe(0);
  });

  it("19: a comment deleted while an older drain embeds leaves no vector and no row", async () => {
    const id = await pub();
    const commentId = await say(owner, id, "saffron for the paella");
    await drain();
    const v0 = await currentVector(commentId);
    const thread = await env.DB.prepare(
      "select thread_id as t from user_words where comment_id=?",
    )
      .bind(commentId)
      .first<{ t: string }>();
    const edit = await api(
      app,
      R.comment(id, thread?.t as string, commentId),
      owner.cookie,
      { method: "PATCH", body: { body: "bandaids on top of bandaids" } },
    );
    expect(edit.status).toBe(200);
    let entered = () => {};
    const parked = new Promise<void>((res) => {
      entered = res;
    });
    let release = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    ai.holdNext = { entered, release: gate };
    const old = drain(); // embeds the edited version and parks
    await parked;
    const del = await api(
      app,
      R.comment(id, thread?.t as string, commentId),
      owner.cookie,
      { method: "DELETE" },
    );
    expect(del.ok).toBe(true);
    await drain(); // the cleanup removes v0 and its row
    expect(index.store.has(v0)).toBe(false);
    release();
    await old; // finds the entry gone before dispatch
    await drain();
    const rows = await env.DB.prepare(
      "select count(*) as n from user_word_vectors where comment_id=?",
    )
      .bind(commentId)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
    const left = [...index.store.values()].filter(
      (v) => v.metadata.u === owner.userId && v.metadata.a === id,
    );
    expect(left).toHaveLength(0);
    expect(await pendingDeletes()).toBe(0);
    expect(await queued()).toBe(0);
  });

  it("20: a failed index delete is kept and retried on the next tick", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await pub();
    const commentId = await say(owner, id, "saffron for the paella");
    await drain();
    const vid = await currentVector(commentId);
    const thread = await env.DB.prepare(
      "select thread_id as t from user_words where comment_id=?",
    )
      .bind(commentId)
      .first<{ t: string }>();
    await api(
      app,
      R.comment(id, thread?.t as string, commentId),
      owner.cookie,
      {
        method: "DELETE",
      },
    );
    index.failWrites = new Error("delete failed");
    await drain();
    // D1 forgot the vector, the index still has it, and the id is recorded.
    expect(index.store.has(vid)).toBe(true);
    expect(await pendingDeletes()).toBe(1);
    index.failWrites = null;
    await drain();
    expect(index.store.has(vid)).toBe(false);
    expect(await pendingDeletes()).toBe(0);
    warn.mockRestore();
  });

  it("21: a changed asking agent re-embeds the entry with new metadata, on a new vector id and no stale vector", async () => {
    const id = await pub();
    const c = await client(owner);
    const r = (
      await tool(c, "add_comment", { id, body: "Question", ask: ask(["me"]) })
    ).structuredContent as { threadId: string; commentId: string };
    await decide(id, r, { optionId: "wide" });
    await drain();
    const entry = await env.DB.prepare(
      "select comment_id as c from user_words where artifact_id=? and kind='decision'",
    )
      .bind(id)
      .first<{ c: string }>();
    const vid = await currentVector(entry?.c as string);
    await drain();
    const before = ai.documents().length;
    await drain();
    expect(ai.documents().length).toBe(before); // unchanged: no new embedding
    await env.DB.prepare(
      "update user_words set filter_agent='renamed-agent', guest_agent='renamed-guest' where artifact_id=? and kind='decision'",
    )
      .bind(id)
      .run();
    await env.DB.prepare(
      "insert or ignore into user_words_embed_queue(artifact_id,comment_id,user_id,kind) values(?,?,?,'decision')",
    )
      .bind(id, entry?.c, owner.userId)
      .run();
    await drain();
    expect(ai.documents().length).toBe(before + 1);
    const vid2 = await currentVector(entry?.c as string);
    expect(vid2).not.toBe(vid);
    expect(index.store.has(vid)).toBe(false);
    expect(index.store.get(vid2)?.metadata).toMatchObject({
      fa: await agentKey("renamed-agent"),
      ga: await agentKey("renamed-guest"),
    });
    const row = await env.DB.prepare(
      "select fa, ga from user_word_vectors where vector_id=?",
    )
      .bind(vid2)
      .first<{ fa: string; ga: string }>();
    expect(row).toEqual({
      fa: await agentKey("renamed-agent"),
      ga: await agentKey("renamed-guest"),
    });
    const hit = await find(c, {
      artifactId: id,
      q: "design",
      agent: "renamed-agent",
    });
    expect(hit.entries).toHaveLength(1);
    expect(index.queries.at(-1)?.filter?.fa).toBe(
      await agentKey("renamed-agent"),
    );
  });

  it("23: an agent change at a fixed at while the old embed is paused: the older drain finishing last leaves the entry in agent-filtered search", async () => {
    const id = await pub();
    const c = await client(owner);
    const commentId = await say(owner, id, "saffron for the paella");
    await env.DB.prepare(
      "update user_words set filter_agent='old-agent', guest_agent='old-agent' where artifact_id=? and comment_id=?",
    )
      .bind(id, commentId)
      .run();
    const vidFor = async () => {
      const w = (await env.DB.prepare(
        "select at, filter_agent as fa, guest_agent as ga from user_words where artifact_id=? and comment_id=?",
      )
        .bind(id, commentId)
        .first<{ at: string; fa: string | null; ga: string | null }>()) as {
        at: string;
        fa: string | null;
        ga: string | null;
      };
      return vectorId(
        id,
        commentId,
        owner.userId,
        "typed_comment",
        revision(w.at, w.fa, w.ga),
      );
    };
    const v1 = await vidFor();
    let entered = () => {};
    const parked = new Promise<void>((res) => {
      entered = res;
    });
    let release = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    ai.holdNext = { entered, release: gate };
    const old = drain();
    await parked;
    // Same at, new agent keys; the queue row is still there from the insert.
    await env.DB.prepare(
      "update user_words set filter_agent='new-agent', guest_agent='new-agent' where artifact_id=? and comment_id=?",
    )
      .bind(id, commentId)
      .run();
    const v2 = await vidFor();
    expect(v2).not.toBe(v1);
    await drain();
    expect(await currentVector(commentId)).toBe(v2);
    expect(await queued()).toBe(0);
    release();
    await old;
    expect(await currentVector(commentId)).toBe(v2);
    expect(index.store.has(v2)).toBe(true);
    expect(index.store.has(v1)).toBe(false);
    expect(await queued()).toBe(0);
    const hit = await find(c, {
      artifactId: id,
      q: "spices",
      agent: "new-agent",
    });
    expect(hit.entries).toHaveLength(1);
  });

  it("22: a guest caller filters by the guest-visible agent (ga)", async () => {
    // A guest cannot connect an agent (index.ts), so the entry is written
    // while a member and the real service is then called as a guest.
    const person = await mk("rc-guest");
    const id = (
      await publish(
        E,
        person.member,
        {
          title: "doc",
          format: "html",
          content: "<p>hello</p>",
          comments: "everyone",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const c = await client(person);
    const r = (
      await tool(c, "add_comment", { id, body: "Question", ask: ask(["me"]) })
    ).structuredContent as { threadId: string; commentId: string };
    const done = await api(
      app,
      R.commentAnswer(id, r.threadId, r.commentId),
      person.cookie,
      { method: "POST", body: { optionId: "wide" } },
    );
    expect(done.status).toBe(200);
    const stored = await env.DB.prepare(
      "select guest_agent as g from user_words where artifact_id=? and kind='decision'",
    )
      .bind(id)
      .first<{ g: string | null }>();
    const name = stored?.g as string;
    expect(name).toBeTruthy();
    await drain();
    await env.DB.prepare("update users set role = 'guest' where id = ?")
      .bind(person.userId)
      .run();
    const user = (await getUser(E, person.userId)) as Member;
    const got = await listUserDecisions(bound(), { kind: "user", user }, null, {
      artifactId: id,
      q: "design",
      agent: name,
    } as never);
    expect(got.recall).toBe("hybrid");
    expect(got.entries).toHaveLength(1);
    const asked = index.queries.at(-1)?.filter as Record<string, unknown>;
    expect(asked.ga).toBe(await agentKey(name));
    expect(asked.fa).toBeUndefined();
  });
});

describe("fuseRanks", () => {
  const h = (n: string, at: string) => ({
    at,
    artifactId: "a",
    commentId: n,
    kind: "typed_comment",
  });
  it("15: an item in both lists outranks items in one", () => {
    const a = h("a", "2026-01-01");
    const b = h("b", "2026-01-02");
    const c = h("c", "2026-01-03");
    expect(
      fuseRanks([
        [a, b],
        [c, a],
      ]).map((x) => x.commentId),
    ).toEqual(["a", "c", "b"]);
  });
  it("keeps a top hit above two weak ranks", () => {
    const top = h("top", "2026-01-02");
    const tail = h("tail", "2026-01-03");
    const fillers = (key: string) =>
      Array.from({ length: 20 }, (_, i) => h(key + i, "2026-01-01"));
    expect(
      fuseRanks([
        [top, ...fillers("k"), tail],
        [...fillers("v"), tail],
      ])[0],
    ).toBe(top);
  });
  it("breaks ties newest first, then by key", () => {
    const old = h("x", "2026-01-01");
    const newer = h("y", "2026-01-02");
    expect(fuseRanks([[old], [newer]]).map((x) => x.commentId)).toEqual([
      "y",
      "x",
    ]);
    const p = h("p", "2026-01-01");
    const q = h("q", "2026-01-01");
    expect(fuseRanks([[p], [q]]).map((x) => x.commentId)).toEqual(["q", "p"]);
  });
});

describe("shape", () => {
  it("names the metadata indexes setup creates", () => {
    expect(
      RECALL_METADATA_INDEXES.map((m) => `${m.propertyName}:${m.type}`),
    ).toEqual([
      "u:string",
      "a:string",
      "t:number",
      "s:string",
      "fa:string",
      "ga:string",
    ]);
  });
  it("a vector id fits 64 bytes", async () => {
    expect(
      (
        await vectorId(
          "a".repeat(40),
          "c".repeat(40),
          "u".repeat(40),
          "typed_comment",
          new Date().toISOString(),
        )
      ).length,
    ).toBeLessThanOrEqual(64);
  });
});

describe("cron wiring", () => {
  const tickOf = async (cron: string) => {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => void pending.push(p),
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    // 12:00 UTC on a day off the daily slot.
    const e = bound();
    const real = e.DIRECTORY_SYNC;
    if (!real) throw new Error("missing_fixed_maintenance_binding");
    let tail: Promise<unknown> = Promise.resolve();
    // Match this fixture's fake AI/vector bindings in the fixed child too.
    // This proves wiring+real frame effects, not cross-RPC installation;
    // cron-integrated-ordinary separately uses the real namespace/ledgers.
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
    await scheduled(
      { cron, scheduledTime: Date.UTC(2026, 0, 6, 12, 0) },
      e,
      ctx,
    );
    await Promise.all(pending);
  };
  for (const cron of [RECOVERY_CRON, DIRECTORY_SYNC_CRON]) {
    it(`16: ${cron} drains the embed queue`, async () => {
      const id = await pub();
      const commentId = await say(owner, id, "wired into the tick");
      expect(await currentVector(commentId)).toBeUndefined();
      await tickOf(cron);
      expect(index.store.has(await currentVector(commentId))).toBe(true);
    });
  }
});

describe("recall and Memory pages (#1217)", () => {
  // Use a fresh user per mode. Earlier tests have matching words whose
  // tied vector scores would make the control's rank depend on random IDs.
  async function pair(user: U) {
    const root = await createSealedFolder(E, user.userId, null, "Memory");
    const sealed = await createSealedPage(E, user.member, root.id, {
      title: "Memory",
      format: "markdown",
      content: "private rules",
      comments: "everyone",
    } as never);
    const control = await pub(user.member);
    // #4759: give the sealed hit the strongest semantic match. It must
    // lose its slot before pagination even when it would rank first.
    const sealedHit = await say(user, sealed.id, "bandaids");
    const visible = [
      await say(user, control, "bandaids on top of bandaids"),
      await say(user, control, "more bandaids"),
    ];
    await drain();
    return { sealed: sealed.id, sealedHit, control, visible: visible.sort() };
  }
  const pages = (r: Found) =>
    r.entries.map((e) => (e as Entry & { url: string }).url);

  it("hybrid: the token's meaning and keyword candidates leave the sealed hit out; the session keeps it", async () => {
    const user = await mk("rc-memory-hybrid");
    const { sealed, sealedHit, control, visible } = await pair(user);
    const c = await client(user);
    const via = await find(c, { q: "bandaids" });
    expect(via.recall).toBe("hybrid");
    expect(pages(via).some((u) => u.includes(sealed))).toBe(false);
    expect(pages(via).some((u) => u.includes(control))).toBe(true);
    expect(via.entries.map((e) => e.commentId).sort()).toEqual(visible);
    const q = "patching things";
    const byMeaning = await find(c, { q });
    expect(byMeaning.recall).toBe("hybrid");
    expect(pages(byMeaning).some((u) => u.includes(sealed))).toBe(false);
    expect(byMeaning.entries.map((e) => e.commentId).sort()).toEqual(visible);
    // Two visible hits mean exactly two full pages and one cursor.
    const first = await find(c, { q, limit: 1 });
    expect(first.entries).toEqual(byMeaning.entries.slice(0, 1));
    expect(first.nextCursor).toBeTruthy();
    const last = await find(c, { q, limit: 1, cursor: first.nextCursor });
    expect(last.entries).toEqual(byMeaning.entries.slice(1));
    expect(last.nextCursor).toBeNull();
    // The session sees the sealed hit ahead of both visible comments.
    const open = await listUserDecisions(bound(), callerOf(user.member), null, {
      q,
    });
    expect(open.entries[0]).toMatchObject({
      commentId: sealedHit,
      url: expect.stringContaining(sealed),
    });
    expect(open.entries.slice(1).every((e) => e.url.includes(control))).toBe(
      true,
    );
    expect(
      open.entries
        .slice(1)
        .map((e) => e.commentId)
        .sort(),
    ).toEqual(visible);
  });

  it("keyword only: the same", async () => {
    const user = await mk("rc-memory-keyword");
    const { sealed, control } = await pair(user);
    const via = await find(await client(user, E), { q: "bandaids" });
    expect(via.recall).toBe("keyword");
    expect(pages(via).some((u) => u.includes(sealed))).toBe(false);
    expect(pages(via).some((u) => u.includes(control))).toBe(true);
    const open = await listUserDecisions(E, callerOf(user.member), null, {
      q: "bandaids",
    } as never);
    expect(open.entries.some((e) => e.url.includes(sealed))).toBe(true);
  });
});
