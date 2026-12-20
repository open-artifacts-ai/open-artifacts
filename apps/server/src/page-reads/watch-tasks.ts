import { HOSTED_AI_IDENTITY_ID } from "@oa/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import { meetsLevel } from "../auth/authz.js";
import {
  artifacts,
  agentCommentActivity as replies,
  shares,
  spaces,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { StoredThread } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import { getSummary } from "../services/artifacts.js";
import { isTyped } from "../services/comment-provenance.js";
import { mutedSet } from "../services/inbox-mutes.js";
import type { RequestCaller } from "./caller.js";
import { pageDb } from "./db.js";
import {
  callerShareOn,
  commentsReadableSql,
  recheck,
  sameUserSql,
} from "./guard.js";
import { assistantFollowsThread } from "./hosted-ai.js";
import { authorizePage, pageOf } from "./proof.js";
import { notSealedPageSql } from "./sealed.js";
import { storeCall } from "./store-call.js";

type TaskRef = { destination: string; thread: string; request?: string };

// An activity row is a discovery hint only. Bind to the original typed request
// and a subsequent verified Assistant response for this member. A later prompt
// must never silently change what an existing watch resumes.
function taskIn(t: StoredThread, owner: string, request?: string) {
  if (t.status !== "open") return null;
  let replied = false;
  for (let i = t.comments.length - 1; i >= 0; --i) {
    const c = t.comments[i];
    if (!c) continue;
    if (c.author.agent) {
      if (
        !c.deleted &&
        !c.editedAt &&
        c.author.kind === "user" &&
        c.author.ref === owner &&
        c.author.origin !== "copy" &&
        c.author.agent.hosted === true &&
        c.author.agent.identity?.identityId === HOSTED_AI_IDENTITY_ID
      )
        replied = true;
      continue;
    }
    if (
      replied &&
      (!request || request === c.id) &&
      isTyped(c.author) &&
      c.author.ref === owner &&
      !c.author.ownWordsMirror &&
      !c.deleted &&
      !c.editedAt &&
      !c.ask &&
      !c.held?.length &&
      c.body.trim()
    )
      return { request: c.id, prompt: c.body };
    replied = false;
  }
  return null;
}

export async function watchTask(env: Env, who: RequestCaller, ref: TaskRef) {
  if (who.kind !== "user") return null;
  const owner = who.user.id;
  const { destination, thread } = ref;
  try {
    const proof = await authorizePage(env, who, destination, "comments.write");
    if (
      proof.sealed ||
      proof.artifact.comments !== 1 ||
      !meetsLevel(proof.level, "editor")
    )
      return null;
    const id = pageOf(proof, "comments.write");
    if (
      (await mutedSet(env, owner)).pages.has(id) ||
      !(await assistantFollowsThread(env, proof, thread, owner))
    )
      return null;
    const stored = await storeCall(() =>
      runtimeStub(env, id).commentsGet(thread),
    );
    const task = taskIn(stored, owner, ref.request);
    if (!task) return null;
    // Only an unshared personal page can receive context from another source.
    const a = proof.artifact;
    const personal =
      a.ownerId === owner &&
      a.spaceId === owner &&
      a.visibility === "private" &&
      (await getSummary(env, who, id)).shareCount === 0;
    await recheck(env, id, who, "comments.enabled");
    return { destination: id, title: a.title, thread, ...task, personal };
  } catch (e) {
    if (
      e instanceof ApiError &&
      ["not_found", "forbidden", "comments_off"].includes(e.code)
    )
      return null;
    throw e;
  }
}

export async function watchTasks(env: Env, who: RequestCaller) {
  if (who.kind !== "user") return [];
  const rows = await pageDb(env)
    .select({ destination: artifacts.id, thread: replies.threadId })
    .from(replies)
    .innerJoin(artifacts, eq(replies.artifactId, artifacts.id))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(replies.ownerId, who.user.id),
        eq(replies.identityId, HOSTED_AI_IDENTITY_ID),
        sameUserSql(who),
        isNull(artifacts.deletedAt),
        notSealedPageSql(),
        commentsReadableSql(who),
        eq(artifacts.comments, 1),
      ),
    )
    .orderBy(desc(replies.createdAt))
    .limit(12);
  const recent = new Map(
    rows.map((row) => [JSON.stringify([row.destination, row.thread]), row]),
  );
  const tasks = [];
  for (const ref of recent.values()) {
    const current = await watchTask(env, who, ref);
    if (current)
      tasks.push({ ...current, prompt: current.prompt.slice(0, 200) });
    if (tasks.length >= 10) break;
  }
  return tasks;
}
