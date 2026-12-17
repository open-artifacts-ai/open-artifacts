import { env } from "cloudflare:workers";
import { type CommentList, type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  accessQuery,
  authorize,
  type Caller,
  callerOf,
  withCap,
} from "../src/auth/authz.js";
import { getDb } from "../src/db/client.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { pageDb } from "../src/page-reads/db.js";
import {
  authorizePage,
  listensFor,
  type RequestCaller,
  readableTitles,
  readCommentThreads,
  readMobileReceipt,
} from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import {
  addReply,
  addThread,
  type CommentWho,
  listComments,
  setStatus,
} from "../src/services/comments.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { createSpace, putSpaceMember } from "../src/services/spaces.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
import { api, login, requestCallerFor, viewerProof } from "./helpers.js";

// docs/design/page-reads.md: content fetched from a store that can change is
// released only after a recheck of the caller as they are NOW. Each case
// revokes (or demotes, or restricts) at a fixed point, with no sleeps:
// - a stale proof: authorize passed, then the revoke and the owner's new
//   words, then the read (an in-flight request);
// - between the fetch and the release (raced: a hook before the recheck);
// and each has a control where access is kept and the words are released.
// The DO read is the comment threads (listComments, REST GET comments); the
// write that returns content is resolve/reopen (setStatus, REST PATCH).

const E = env as unknown as Env;
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const NOTE = { kind: "note" };

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string, role: "member" | "admin" = "member") {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email } as U;
}
let owner: U;
let reader: U;
beforeAll(async () => {
  owner = await mk("pr-owner");
  reader = await mk("pr-reader");
});

const who = (u: U): CommentWho => ({ kind: "user", id: u.userId });
/** The caller as the request's auth step mints it. */
const rc = (m: Member) => requestCallerFor(callerOf(m));
const view = (u: U, c: Caller = callerOf(u.member)) => ({
  userId: u.userId,
  short: null,
  caller: requestCallerFor(c),
});

/** A private page with one thread, shared with `u` as a commenter. */
async function sharedPage(u: U = reader) {
  const a = await publish(
    E,
    owner.member,
    { title: "secret plan", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  await putShare(E, owner.member, a.id, { email: u.email, role: "commenter" });
  const t = await addThread(
    E,
    { id: a.id, format: "html", currentVersion: 1 } as never,
    who(owner),
    view(owner),
    { anchor: NOTE, body: "first words" },
    { moderator: true },
  );
  return { id: a.id, threadId: t.id };
}
/** A team page (no share): members read it through team visibility. */
async function teamPage() {
  const a = await publish(
    E,
    owner.member,
    {
      title: "team plan",
      format: "html",
      content: "<p>x</p>",
      visibility: "team",
    } as never,
    null,
    undefined,
    "create",
  );
  const t = await addThread(
    E,
    { id: a.id, format: "html", currentVersion: 1 } as never,
    who(owner),
    view(owner),
    { anchor: NOTE, body: "first words" },
    { moderator: true },
  );
  return { id: a.id, threadId: t.id };
}
const ownerWrites = (id: string, threadId: string, body: string) =>
  addReply(E, id, threadId, who(owner), view(owner), body);
const revoke = (id: string, u: U = reader) =>
  deleteShare(E, owner.member, id, u.email);
const notFound = (p: Promise<unknown>) =>
  expect(p).rejects.toSatisfy(
    (e) => e instanceof ApiError && e.code === "not_found",
  );
const words = (x: unknown) => JSON.stringify(x);
/** Fires right before the module's (`nth`) recheck statement. */
const beforeRecheck = (f: () => Promise<void>, nth = 1) =>
  raced(E, /page_reads_recheck/, "before", f, nth);

describe("DO read: comment threads (readCommentThreads)", () => {
  it("only releases a mobile receipt to its author while still authorized", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    const key = `mobile:${reader.userId}:${crypto.randomUUID()}`;
    expect(await readMobileReceipt(E, proof, key)).toBe(false);
    await addReply(
      E,
      id,
      threadId,
      who(reader),
      view(reader),
      "From my phone",
      {},
      { mobile: { key, digest: "reply" } },
    );
    expect(await readMobileReceipt(E, proof, key)).toBe(true);
    const other = await authorizePage(E, rc(owner.member), id, "comments.read");
    await notFound(readMobileReceipt(E, other, key));
    const raced = beforeRecheck(() => revoke(id));
    await notFound(readMobileReceipt(raced, proof, key));
  });

  it("a stale proof: revoked, then the owner writes; refused, and no words", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    await revoke(id);
    await ownerWrites(id, threadId, "SECRET-after-revoke");
    await notFound(authorize(E, rc(reader.member), id, "comments.read"));
    await notFound(listComments(E, proof, "all", view(reader)));
  });

  it("control: the same stale proof with access kept releases the new words", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    await ownerWrites(id, threadId, "NEW-while-shared");
    const out = (await listComments(
      E,
      proof,
      "all",
      view(reader),
    )) as CommentList;
    expect(words(out)).toContain("NEW-while-shared");
  });

  it("revoked between the fetch and the release: refused", async () => {
    const { id } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    const r = beforeRecheck(() => revoke(id));
    await notFound(listComments(r, proof, "all", view(reader)));
  });

  it("a shaping callback never sees stored words before the recheck (attack round 3, S1)", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    await revoke(id);
    await ownerWrites(id, threadId, "SECRET-kept-by-present");
    let raw: unknown;
    await notFound(
      readCommentThreads(E, proof, { status: "all" }, async (r) => {
        raw = r;
        return null;
      }),
    );
    expect(raw).toBeUndefined();
  });

  it("revoked while the response is shaped (between the two rechecks): refused", async () => {
    const { id } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    const r = beforeRecheck(() => revoke(id), 2);
    await notFound(listComments(r, proof, "all", view(reader)));
  });

  it("control: an edit between the fetch and the release, access kept: released", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.read",
    );
    const r = beforeRecheck(async () => {
      await ownerWrites(id, threadId, "late words");
    });
    const out = (await listComments(
      r,
      proof,
      "all",
      view(reader),
    )) as CommentList;
    expect(words(out)).toContain("first words");
  });

  it("the caller as they are now: a member demoted to guest mid-read loses a team page", async () => {
    const m = await mk("pr-demoted");
    const { id } = await teamPage();
    const c = rc(m.member);
    const proof = await authorizePage(E, c, id, "comments.read");
    const r = beforeRecheck(async () => {
      await E.DB.prepare("update users set role = 'guest' where id = ?")
        .bind(m.userId)
        .run();
    });
    await notFound(listComments(r, proof, "all", view(m, c)));
    // Control: a member who keeps the role reads the same page.
    const kept = await mk("pr-kept");
    const k = rc(kept.member);
    const p2 = await authorizePage(E, k, id, "comments.read");
    const out = (await listComments(
      beforeRecheck(async () => {}),
      p2,
      "all",
      view(kept, k),
    )) as CommentList;
    expect(words(out)).toContain("first words");
  });

  it("a stale plan cap never hides a restriction made since (only ever tighter)", async () => {
    const m = await mk("pr-restricted");
    const { id } = await teamPage();
    // A non-billing member under a hosted plan lock carries cap "plan", which
    // does not narrow reads: the recheck must take the row's restriction.
    const c = rc(withCap({ ...m.member }, "plan"));
    const proof = await authorizePage(E, c, id, "comments.read");
    const r = beforeRecheck(async () => {
      await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
        .bind(m.userId)
        .run();
    });
    await notFound(listComments(r, proof, "all", view(m, c)));
  });

  it("REST GET comments: revoked and written after the route's access check: 404, no words; kept: 200 with them", async () => {
    const shot = async (lose: boolean) => {
      const { id, threadId } = await sharedPage();
      const r = raced(E, /left join "shares"/, "after", async () => {
        if (lose) await revoke(id);
        await ownerWrites(id, threadId, `SECRET-${lose ? "lost" : "kept"}`);
      });
      return api(app, `/api/v1/artifacts/${id}/comments`, reader.cookie, {}, r);
    };
    const lost = await shot(true);
    expect(lost.status).toBe(404);
    expect(await lost.text()).not.toContain("SECRET-lost");
    const kept = await shot(false);
    expect(kept.status).toBe(200);
    expect(await kept.text()).toContain("SECRET-kept");
  });
});

describe("write that returns content: resolve and reopen (setThreadStatus)", () => {
  it("a stale write proof: revoked, then the owner replies; the write stands, the thread is not released", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.write",
    );
    await revoke(id);
    await ownerWrites(id, threadId, "SECRET-REPLY-after-revoke");
    await notFound(
      setStatus(E, proof, threadId, who(reader), view(reader), "resolved"),
    );
    // The write itself was authorized and stands: the owner sees it resolved.
    const mine = (await listComments(
      E,
      await viewerProof(E, view(owner), id, "comments.read"),
      "all",
      view(owner),
    )) as CommentList;
    expect(mine.threads.find((t) => t.id === threadId)?.status).toBe(
      "resolved",
    );
  });

  it("control: access kept, the returned thread carries the new reply", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.write",
    );
    await ownerWrites(id, threadId, "REPLY-while-shared");
    const t = await setStatus(
      E,
      proof,
      threadId,
      who(reader),
      view(reader),
      "resolved",
    );
    expect(t.status).toBe("resolved");
    expect(words(t)).toContain("REPLY-while-shared");
  });

  it("revoked between the write and the release: refused", async () => {
    const { id, threadId } = await sharedPage();
    const proof = await authorizePage(
      E,
      rc(reader.member),
      id,
      "comments.write",
    );
    const r = beforeRecheck(() => revoke(id));
    await notFound(
      setStatus(r, proof, threadId, who(reader), view(reader), "resolved"),
    );
  });

  it("REST PATCH: revoked and replied after the route's access check: 404, no words; kept: 200 with them", async () => {
    const shot = async (lose: boolean) => {
      const { id, threadId } = await sharedPage();
      const r = raced(E, /left join "shares"/, "after", async () => {
        if (lose) await revoke(id);
        await ownerWrites(id, threadId, `SECRET-${lose ? "lost" : "kept"}`);
      });
      return api(
        app,
        `/api/v1/artifacts/${id}/comments/${threadId}`,
        reader.cookie,
        { method: "PATCH", body: { status: "resolved" } },
        r,
      );
    };
    const lost = await shot(true);
    expect(lost.status).toBe(404);
    expect(await lost.text()).not.toContain("SECRET-lost");
    const kept = await shot(false);
    expect(kept.status).toBe(200);
    expect(await kept.text()).toContain("SECRET-kept");
  });
});

describe("SQL list: the listens list (listensFor)", () => {
  it("names a page and a space only while the owner may read the page and holds a role in the space", async () => {
    const boss = await mk("pr-boss", "admin");
    const listener = await mk("pr-listener");
    const mate = await mk("pr-mate");
    const { id } = await sharedPage(listener);
    const roleSpace = await createSpace(E, callerOf(boss.member), {
      name: `with role ${tag}`,
      allMembersRole: null,
      publicLinks: true,
      addMe: true,
    });
    const noRole = await createSpace(E, callerOf(boss.member), {
      name: `no role ${tag}`,
      allMembersRole: null,
      publicLinks: true,
      addMe: true,
    });
    await putSpaceMember(
      E,
      callerOf(boss.member),
      roleSpace.id,
      listener.userId,
      "viewer",
    );
    const now = Date.now();
    const entry = (
      scope: string,
      artifactId: string | null,
      spaceId: string | null,
    ) =>
      E.DB.prepare(
        `insert into agent_listens (id, owner_id, member_id, scope, artifact_id, space_id, until, created_via, created_at)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'settings', ?8)`,
      )
        .bind(
          newId(),
          listener.userId,
          mate.userId,
          scope,
          artifactId,
          spaceId,
          now + 86_400_000,
          now,
        )
        .run();
    await entry("page", id, null);
    await entry("space", null, roleSpace.id);
    await entry("space", null, noRole.id);
    const list = async () => (await listensFor(E, rc(listener.member))).entries;
    const before = await list();
    expect(before.find((e) => e.scope === "page")?.artifact).toEqual({
      id,
      title: "secret plan",
    });
    const spaces = before.filter((e) => e.scope === "space");
    expect(spaces.map((e) => e.space?.name ?? null).sort()).toEqual(
      [null, `with role ${tag}`].sort(),
    );
    // Rule 11: after the share goes, the entry stays and its page is unnamed.
    await revoke(id, listener);
    const after = await list();
    expect(after.find((e) => e.scope === "page")?.artifact).toBeNull();
    expect(after).toHaveLength(3);
    expect(words(after)).not.toContain("secret plan");
  });
});

describe("callers come from the request (attack round 3, S2)", () => {
  it("a Caller literal, a copy or a cast of a minted caller is refused; a minted caller cannot be raised in place", async () => {
    const { id } = await sharedPage();
    const forged = {
      kind: "user",
      user: { ...reader.member, role: "owner" },
      cap: null,
    } as unknown as RequestCaller;
    await expect(readableTitles(E, forged, [id])).rejects.toThrow(
      "caller not minted",
    );
    await expect(authorizePage(E, forged, id, "comments.read")).rejects.toThrow(
      "caller not minted",
    );
    const minted = rc(reader.member);
    const copy = { ...minted } as RequestCaller;
    await expect(listensFor(E, copy)).rejects.toThrow("caller not minted");
    expect(() => {
      (minted as { user: { role: string } }).user.role = "admin";
    }).toThrow(TypeError);
    // Control: the minted caller itself reads the page it is shared on.
    expect((await readableTitles(E, minted, [id])).get(id)).toBe("secret plan");
  });
});

it("keeps retired fields out of relational and explicit page reads (#4651)", () => {
  const db = pageDb(E);
  expect(Object.keys(db.query)).toEqual([]);
  expect(Object.keys(db._.fullSchema)).toEqual([]);
  const { sql } = accessQuery(E, callerOf(owner.member), newId()).toSQL();
  expect(sql).toContain("comment_access");
  expect(sql).not.toMatch(/\bchat(?:_agent(?:_name)?)?\b/i);
});

describe("getDb() omits page-linked tables (attack round 3, B2)", () => {
  it("outside db exposes no page-linked table on .query, ._.schema, or ._.fullSchema", () => {
    const db = getDb(E);
    const query = db.query as Record<string, unknown>;
    const internal = db._ as {
      schema?: Record<string, unknown>;
      fullSchema: Record<string, unknown>;
    };
    for (const table of [
      "artifacts",
      "versions",
      "shares",
      "uploads",
      "spaces",
      "inboxItems",
      "chatMessages",
      "chatPictures",
      "agentListens",
    ]) {
      expect(query[table]).toBeUndefined();
      expect(internal.schema?.[table]).toBeUndefined();
      expect(internal.fullSchema[table]).toBeUndefined();
    }
    // Control: non-page tables remain present.
    expect(query.users).toBeDefined();
    expect(internal.fullSchema.users).toBeDefined();
    expect(internal.fullSchema.tokens).toBeDefined();
  });
});
