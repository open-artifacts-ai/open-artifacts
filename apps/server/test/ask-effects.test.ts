import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { askRef, type EffectRow, lookupEffect } from "../src/db/ask-effects.js";
import {
  effectHandler,
  prepareAskEffect,
} from "../src/services/ask-effects.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

const artifactId = newId(),
  threadId = newId(),
  commentId = newId();
const id = newId();
const effect: EffectRow = {
  id,
  kind: "signing_send_invites",
  askRef: askRef(artifactId, threadId, commentId),
  actorId: newId(),
  askArtifactId: artifactId,
  targetArtifactId: null,
  confirmOptionId: `send_signing_invites_${id}`,
  cancelOptionId: "keep_unsent",
  requireUnedited: 1,
  payloadJson: JSON.stringify({ requestId: id }),
  status: "pending",
  resultJson: null,
  expiresAt: null,
  createdAt: Date.now(),
  decidedAt: null,
};

async function createArtifacts(userId: string, host: string, target: string) {
  await env.DB.batch(
    [host, target].map((page) =>
      env.DB.prepare(
        "insert into artifacts (id,owner_id,space_id,title,format,visibility,created_at,updated_at) values (?,?,?,'T','html','private',1,1)",
      ).bind(page, userId, userId),
    ),
  );
}

describe("AskEffectRegistry", () => {
  it("binds only registered, validated effects and exact option IDs", () => {
    expect(effect.askRef).toBe(
      `artifact:${artifactId}:${threadId}:${commentId}`,
    );
    const handler = effectHandler(effect.kind);
    expect(handler.bind(effect, effect.confirmOptionId).cancelling).toBe(false);
    expect(handler.bind(effect, "keep_unsent").cancelling).toBe(true);
    expect(() => handler.bind(effect, "other")).toThrow();
    expect(() =>
      handler.bind({ ...effect, payloadJson: "{}" }, effect.confirmOptionId),
    ).toThrow();
    for (const kind of ["unknown", "constructor", "__proto__"])
      expect(() => effectHandler(kind)).toThrow();
    for (const kind of ["folder_move", "memory_always_on"])
      expect(() =>
        effectHandler(kind).bind(effect, effect.confirmOptionId),
      ).toThrow();
  });

  it.each(["ask", "target"])(
    "cleans up an adopted binding when its %s artifact is deleted",
    async (side) => {
      const { userId } = await login(`cascade-${newId()}@x.com`);
      const host = newId(),
        target = newId();
      const proposal = newId();
      await createArtifacts(userId, host, target);
      await env.DB.prepare(`insert into memory_always_on_proposals
        (id,user_id,artifact_id,version,title,ask_artifact_id,thread_id,comment_id,created_at)
        values (?,?,?,1,'T',?,?,?,1)`)
        .bind(proposal, userId, target, host, threadId, commentId)
        .run();
      const lookup = () => lookupEffect(env, host, threadId, commentId);
      expect(await lookup()).toMatchObject({
        id: proposal,
        askArtifactId: host,
        targetArtifactId: target,
      });
      await env.DB.prepare("delete from artifacts where id=?")
        .bind(side === "ask" ? host : target)
        .run();
      expect(await lookup()).toBeNull();
    },
  );

  it("does not revive a legacy move when the target is deleted but the card survives", async () => {
    const { userId } = await login(`move-${newId()}@x.com`);
    const host = newId(),
      target = newId();
    await createArtifacts(userId, host, target);
    await env.DB.prepare(`insert into folder_move_confirms
      (id,comment_id,ask_artifact_id,thread_id,actor_id,action,item_id,confirm_token,preview_body,preview_question,created_at,expires_at)
      values (?,?,?,?,?,'artifact.move_folder',?,'token','preview','move?',1,2)`)
      .bind(id, commentId, host, threadId, userId, target)
      .run();
    const lookup = () => lookupEffect(env, host, threadId, commentId);
    expect(await lookup()).toMatchObject({
      askArtifactId: host,
      targetArtifactId: target,
    });
    await env.DB.prepare("delete from artifacts where id=?").bind(target).run();
    expect(await lookup()).toBeNull();
    expect(
      await env.DB.prepare("select id from folder_move_asks where id=?")
        .bind(id)
        .first(),
    ).toBeNull();
  });

  it("isolates ordinary cards and refuses replay under another actor, option or session", async () => {
    const owner = await login(`owner-${newId()}@x.com`);
    const other = await login(`other-${newId()}@x.com`);
    const user = await getUser(env, owner.userId);
    if (!user) throw new Error("Missing owner");
    const on = { ...env, FLAG_OVERRIDES: "artifacts.esigning=true" };
    expect(
      await prepareAskEffect(
        on,
        artifactId,
        threadId,
        commentId,
        "yes",
        user,
        true,
      ),
    ).toBeUndefined();
    const result = { invitations: { sent: 1 } };
    const insert = () =>
      env.DB.prepare(`insert into ask_effects
      (id,ask_ref,kind,actor_id,confirm_option_id,cancel_option_id,payload_json,status,result_json,created_at)
      values(?,?,?,?,?,?,?,'committed',?,?)`)
        .bind(
          newId(),
          effect.askRef,
          effect.kind,
          user.id,
          effect.confirmOptionId,
          effect.cancelOptionId,
          effect.payloadJson,
          JSON.stringify({ optionId: effect.confirmOptionId, result }),
          Date.now(),
        )
        .run();
    await insert();
    await expect(insert()).rejects.toThrow(/unique/i);
    expect(await lookupEffect(on, artifactId, newId(), commentId)).toBeNull();
    const prepare = (pick: string, actor = user, interactive = true) =>
      prepareAskEffect(
        on,
        artifactId,
        threadId,
        commentId,
        pick,
        actor,
        interactive,
      );
    await expect(
      prepare(effect.confirmOptionId, { ...user, id: other.userId }),
    ).rejects.toMatchObject({ code: "human_session_required" });
    await expect(
      prepare(effect.confirmOptionId, user, false),
    ).rejects.toMatchObject({ code: "human_session_required" });
    const replay = await prepare(effect.confirmOptionId);
    expect(replay?.beforeCommit).toMatchObject({
      requireUnanswered: true,
      requireUnedited: true,
    });
    await replay?.beforeCommit.run();
    expect(await replay?.result()).toEqual(result);
    const wrong = await prepare("keep_unsent");
    await expect(wrong?.beforeCommit.run()).rejects.toMatchObject({
      code: "conflict",
    });
  });
});
