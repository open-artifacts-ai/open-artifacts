import { env } from "cloudflare:workers";
import { type Member, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { authorize, callerOf, withCap } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  addReply,
  addThread,
  type CommentViewer,
  type CommentWho,
  listComments,
  setStatus,
} from "../src/services/comments.js";
import { recheckAccess } from "../src/services/page-reads.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
import { api, login } from "./helpers.js";

// A writer that returns stored words (a thread, another person's comment) ends
// with a recheck made after the store call, and the recheck sees a restriction
// made since the request came in (#3898, attack round 2).

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
const view = (id: string): CommentViewer => ({
  userId: id,
  short: null,
  moderator: true,
});
const typed = (id: string): CommentWho => ({ kind: "user", id, typed: true });
const SECRET = "SECRET-REPLY-after-revoke";

async function page(owner: Member, visibility: string) {
  const id = (
    await publish(
      E,
      owner,
      {
        title: "t",
        format: "html",
        content: "<p>x</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;
  await E.DB.prepare("update artifacts set visibility = ? where id = ?")
    .bind(visibility, id)
    .run();
  return id;
}
const stored = (id: string) =>
  ({ id, format: "html", currentVersion: 1 }) as never;

describe("recheck sees a restriction made since the proof", () => {
  it("a plan-capped member restricted after authorize is refused at the recheck", async () => {
    const o = await login(`wr-o1-${tag}@x.com`, "member");
    const owner = (await getUser(E, o.userId)) as Member;
    const id = await page(owner, "team");
    const m = await login(`wr-m1-${tag}@x.com`, "member");
    const planned = withCap((await getUser(E, m.userId)) as Member, "plan");
    const proof = await authorize(E, callerOf(planned), id, "comments.read");
    await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(m.userId)
      .run();
    await expect(recheckAccess(E, proof, "comments.read")).rejects.toThrow();
    await addThread(
      E,
      stored(id),
      typed(o.userId),
      view(o.userId),
      { anchor: { kind: "note" }, body: "team words" },
      { moderator: true },
    );
    await expect(
      listComments(E, proof, "all", view(m.userId)),
    ).rejects.toThrow();
  });

  it("control: a plan-capped member who is not restricted passes the recheck", async () => {
    const o = await login(`wr-o2-${tag}@x.com`, "member");
    const owner = (await getUser(E, o.userId)) as Member;
    const id = await page(owner, "team");
    const m = await login(`wr-m2-${tag}@x.com`, "member");
    const planned = withCap((await getUser(E, m.userId)) as Member, "plan");
    const proof = await authorize(E, callerOf(planned), id, "comments.read");
    await expect(
      recheckAccess(E, proof, "comments.read"),
    ).resolves.toBeUndefined();
  });
});

describe("a writer that returns stored words rechecks after the store call", () => {
  async function setup(name: string) {
    const o = await login(`wr-${name}o-${tag}@x.com`, "member");
    const owner = (await getUser(E, o.userId)) as Member;
    const id = await page(owner, "private");
    const rEmail = `wr-${name}r-${tag}@x.com`;
    const r = await login(rEmail, "member");
    await putShare(E, owner, id, { email: rEmail, role: "commenter" });
    const t = await addThread(
      E,
      stored(id),
      typed(o.userId),
      view(o.userId),
      { anchor: { kind: "note" }, body: "first" },
      { moderator: true },
    );
    const revokeAndReply = async () => {
      await E.DB.prepare(
        "delete from shares where artifact_id = ? and email = ?",
      )
        .bind(id, rEmail)
        .run();
      await addReply(
        E,
        id,
        t.id,
        typed(o.userId),
        view(o.userId),
        SECRET,
        {},
        { moderator: true },
      );
    };
    return { o, owner, id, r, t, rEmail, revokeAndReply };
  }

  it("REST PATCH /comments/:thread returns not_found, not the thread, after a revoke", async () => {
    const s = await setup("p");
    const e2 = raced(E, /"shares"/, "after", s.revokeAndReply);
    const res = await api(
      app,
      R.commentThread(s.id, s.t.id),
      s.r.cookie,
      { method: "PATCH", body: { status: "resolved" } },
      e2,
    );
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(SECRET);
  });

  it("control: PATCH with access kept returns the thread", async () => {
    const s = await setup("c");
    const res = await api(app, R.commentThread(s.id, s.t.id), s.r.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(res.status).toBe(200);
  });

  it("setStatus refuses after a revoke made between the store call and the release", async () => {
    const s = await setup("s");
    const e2 = raced(E, /status|index/i, "after", s.revokeAndReply);
    await expect(
      setStatus(
        e2,
        s.id,
        s.t.id,
        typed(s.r.userId),
        view(s.r.userId),
        "resolved",
      ),
    ).rejects.toThrow();
  });
});
