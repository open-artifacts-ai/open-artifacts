import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import { createSealedFolder } from "../src/services/folders.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { embedUserWords } from "../src/services/user-word-recall.js";
import { getUser } from "../src/services/users.js";
import { deferred, login } from "./helpers.js";
import { close, connect, oauthToken, textOf, tool } from "./mcp-helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

// Hold the lookup after keyword candidates have been read. The pending
// request itself must withhold the row, even if AI fails after resuming.
it.each([
  ["comments disabled", false],
  ["comments disabled", true],
  ["share revoked", false],
  ["share revoked", true],
  ["share narrowed to viewer", false],
  ["visibility narrowed", false],
  ["page removed", true],
  ["sealed", false],
  ["role downgraded", false],
  ["member removed", false],
  ["member restricted", true],
  ["word removed", false],
  ["revision changed", true],
  ["agent revision changed", false],
  ["PAT revoked", false],
  ["PAT revoked", true],
  ["OAuth grant revoked", false],
  ["OAuth grant revoked", true],
  ["text refreshed", false],
] as const)(
  "rechecks in-flight decisions when %s (AI failure %s)",
  async (change, fallback) => {
    const ai = fakeAi();
    const e = withRecall(env as unknown as Env, ai, fakeVectorize());
    const email = `decisions-${newId().toLowerCase()}@example.org`;
    const member = await login(email, "member");
    const uid = member.userId;
    const ownerId =
      change.startsWith("share") || change === "visibility narrowed"
        ? (await login(`author-${newId()}@example.org`, "member")).userId
        : uid;
    const owner = await getUser(e, ownerId);
    if (!owner) throw new Error("Missing owner");
    const id = newId();
    const { DB } = e;
    await DB.batch([
      DB.prepare(`insert into artifacts(id,owner_id,title,format,visibility,comments,created_at,updated_at)
      values(?,?,'Decision','markdown',?,1,1,1)`).bind(
        id,
        ownerId,
        change === "visibility narrowed" ? "team" : "private",
      ),
      DB.prepare(`insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
      values(?,'thread','comment','decision',?,'2026-01-01T00:00:00.000Z','saffron original','saffron',0,'["saffron"]','["saffron"]')`).bind(
        id,
        uid,
      ),
    ]);
    if (change.startsWith("share"))
      await putShare(e, owner, id, { email, role: "commenter" });
    await embedUserWords(e);
    const pat = await createPat(e, uid, "live access");
    const token =
      change === "OAuth grant revoked"
        ? (await oauthToken(email, "Decision Agent", member, e)).accessToken
        : pat.token;
    const client = await connect(token, { env: e });
    const find = async () => {
      const r = await tool(client, "list_user_decisions", {
        artifactId: id,
        q: "saffron",
      });
      expect(r.isError, textOf(r)).toBeFalsy();
      return r.structuredContent;
    };
    const entered = deferred<void>();
    const release = deferred<void>();
    try {
      expect(await find()).toMatchObject({
        recall: "hybrid",
        entries: [{ text: "saffron original" }],
      });
      ai.holdNext = { entered: entered.resolve, release: release.promise };
      const pending = find();
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("Skipped semantic lookup");
        }),
      ]);
      switch (change) {
        case "visibility narrowed":
          await DB.prepare(
            "update artifacts set visibility='private' where id=?",
          )
            .bind(id)
            .run();
          break;
        case "page removed":
          await DB.prepare("update artifacts set deleted_at=1 where id=?")
            .bind(id)
            .run();
          break;
        case "comments disabled":
          await DB.prepare("update artifacts set comments=0 where id=?")
            .bind(id)
            .run();
          break;
        case "share revoked":
          await deleteShare(e, owner, id, email);
          break;
        case "share narrowed to viewer":
          await putShare(e, owner, id, { email, role: "viewer" });
          break;
        case "sealed": {
          const folder = await createSealedFolder(e, uid, null, "Memory");
          await DB.prepare("update artifacts set folder_id=? where id=?")
            .bind(folder.id, id)
            .run();
          break;
        }
        case "role downgraded":
          await DB.prepare("update users set role='guest' where id=?")
            .bind(uid)
            .run();
          break;
        case "member removed":
          await DB.prepare("update users set status='removed' where id=?")
            .bind(uid)
            .run();
          break;
        case "member restricted":
          await DB.prepare("update users set restricted_manual=1 where id=?")
            .bind(uid)
            .run();
          break;
        case "word removed":
          await DB.prepare("delete from user_words where artifact_id=?")
            .bind(id)
            .run();
          break;
        case "revision changed":
          await DB.prepare(
            "update user_words set at='2026-01-02T00:00:00.000Z' where artifact_id=?",
          )
            .bind(id)
            .run();
          break;
        case "agent revision changed":
          await DB.prepare(
            "update user_words set filter_agent='another agent' where artifact_id=?",
          )
            .bind(id)
            .run();
          break;
        case "PAT revoked":
          await DB.prepare("update tokens set revoked_at=1 where id=?")
            .bind(pat.id)
            .run();
          break;
        case "OAuth grant revoked":
          await oauthApi(e).revokeGrant(token.split(":")[1] as string, uid);
          break;
        case "text refreshed":
          await DB.prepare(
            "update user_words set text='saffron current' where artifact_id=?",
          )
            .bind(id)
            .run();
          break;
      }
      if (fallback) ai.failWith = new Error("unavailable");
      release.resolve();
      const result = await pending;
      expect(result).toMatchObject({
        recall: fallback ? "keyword" : "hybrid",
        entries:
          change === "text refreshed" ? [{ text: "saffron current" }] : [],
        nextCursor: null,
      });
      expect(JSON.stringify(result)).not.toContain("saffron original");
    } finally {
      release.resolve();
      await close(client);
    }
  },
);
