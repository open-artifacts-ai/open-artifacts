import {
  COMMENT_REACTION_ACTORS_CAP,
  type CommentReaction,
  type CommentReactionEmoji,
  type ToggleReactionResult,
} from "@oa/shared";
import type { Env } from "../env.js";
import {
  type PageProof,
  setCommentReactionInStore,
  toggleCommentReactionInStore,
} from "../page-reads/index.js";
import type { StoredReactionRow } from "../runtime/comments-store.js";
import { plainAgentName } from "./agent-display.js";
import { viaKey } from "./agent-usage.js";
import type { CommentViewer, CommentWho } from "./comments.js";
import { getUser } from "./users.js";

/** #3999: canonical reaction actor key for a viewer (null for signed-out viewers). */
function viewerReactionKey(viewer: CommentViewer): string | null {
  if (!viewer.userId) return null;
  if (viewer.agent) {
    const label = plainAgentName(viewer.agent.name) || "Agent";
    const idPart =
      viewer.agent.identity?.identityId ??
      (viewer.agent.via ? `${label}|${viaKey(viewer.agent.via)}` : label);
    return `a:${viewer.userId}:${idPart}`;
  }
  return `u:${viewer.userId}`;
}

/** #3999: group raw stored reaction rows into the wire CommentReaction[] shape. */
export function reactionsView(
  rows: StoredReactionRow[] | undefined,
  viewer: CommentViewer,
): CommentReaction[] {
  if (!rows?.length) return [];
  const myKey = viewerReactionKey(viewer);
  const hideAgentNames =
    viewer.guest === true || viewer.capped === true || viewer.userId === null;
  const byEmoji = new Map<CommentReactionEmoji, CommentReaction>();
  for (const r of rows) {
    let entry = byEmoji.get(r.emoji);
    if (!entry) {
      entry = { emoji: r.emoji, count: 0, reactedByMe: false, actors: [] };
      byEmoji.set(r.emoji, entry);
    }
    entry.count++;
    if (myKey !== null && r.actorKey === myKey) entry.reactedByMe = true;
    if (entry.actors.length < COMMENT_REACTION_ACTORS_CAP) {
      const name =
        hideAgentNames && r.actorKey.startsWith("a:") ? "Agent" : r.actorName;
      entry.actors.push({ id: r.actorKey, name });
    }
  }
  return [...byEmoji.values()];
}

/** #3999: resolve the reaction actorKey & display name for a signed-in user or agent. */
async function reactionActorOf(
  env: Env,
  who: Extract<CommentWho, { kind: "user" }>,
): Promise<{ actorKey: string; actorName: string }> {
  if (who.agent) {
    const label = plainAgentName(who.agent.name) || "Agent";
    const idPart =
      who.agent.identity?.identityId ??
      (who.agent.via ? `${label}|${viaKey(who.agent.via)}` : label);
    return { actorKey: `a:${who.id}:${idPart}`, actorName: label };
  }
  const u = await getUser(env, who.id);
  const actorName = u?.name?.trim() || "Member";
  return { actorKey: `u:${who.id}`, actorName };
}

/** #3999: toggle a signed-in caller's emoji reaction on a comment. */
export async function toggleCommentReaction(
  env: Env,
  proof: PageProof<"comments.write">,
  threadId: string,
  commentId: string,
  who: Extract<CommentWho, { kind: "user" }>,
  viewer: CommentViewer,
  emoji: CommentReactionEmoji,
): Promise<ToggleReactionResult> {
  const { actorKey, actorName } = await reactionActorOf(env, who);
  const out = await toggleCommentReactionInStore(
    env,
    proof,
    {
      threadId,
      commentId,
      actorKey,
      actorName,
      emoji,
      rate: `u:${who.id}`,
    },
    async (c) => reactionsView(c.reactions, viewer),
  );
  return {
    threadId,
    commentId,
    emoji,
    reacted: out.added,
    ...(out.comment.length ? { reactions: out.comment } : {}),
  };
}

/** #3999: idempotently add or remove a caller's emoji reaction (MCP react_to_comment). */
export async function setCommentReaction(
  env: Env,
  proof: PageProof<"comments.write">,
  threadId: string,
  commentId: string,
  who: Extract<CommentWho, { kind: "user" }>,
  viewer: CommentViewer,
  emoji: CommentReactionEmoji,
  active: boolean,
): Promise<ToggleReactionResult & { changed: boolean }> {
  const { actorKey, actorName } = await reactionActorOf(env, who);
  const out = await setCommentReactionInStore(
    env,
    proof,
    {
      threadId,
      commentId,
      actorKey,
      actorName,
      emoji,
      active,
      rate: `u:${who.id}`,
    },
    async (c) => reactionsView(c.reactions, viewer),
  );
  return {
    threadId,
    commentId,
    emoji,
    reacted: out.added,
    changed: out.changed,
    ...(out.comment.length ? { reactions: out.comment } : {}),
  };
}
