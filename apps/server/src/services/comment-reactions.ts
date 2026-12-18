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
import {
  agentOwnedBy,
  cleanName,
  fnv1a,
  knownProduct,
  type NameClashes,
  plainAgentName,
  productOf,
  shownName,
} from "./agent-display.js";
import type { AgentAttr } from "./agent-usage.js";
import {
  allClashes,
  type CommentViewer,
  type CommentWho,
  usersById,
} from "./comments.js";

/** User & clash lookup context needed to render reaction actor names live from D1. */
export type ReactionsViewCtx = {
  users: ReadonlyMap<
    string,
    {
      id: string;
      name: string | null;
      email: string;
      unnamedInvite?: boolean;
    }
  >;
  clash: NameClashes;
};

type ParsedActorKey =
  | { kind: "user"; userId: string }
  | { kind: "agent"; ref: string; tag: "i" | "g" | "t" };

/** Short deterministic opaque hash (12 hex chars) — never reveals input fields. */
function shortHash(input: string): string {
  const h1 = fnv1a(`rx1:${input}`).toString(16).padStart(8, "0");
  const h2 = fnv1a(`rx2:${input}`).toString(16).padStart(8, "0");
  return `${h1}${h2}`.slice(0, 12);
}

/**
 * #3999: canonical bounded reaction actor key (always <= 64 chars so DO storage
 * never truncates and mismatches `viewerReactionKey`). Never embeds raw PAT labels.
 */
function buildActorKey(userId: string, agent?: AgentAttr | null): string {
  if (!agent) return `u:${userId}`;
  if (agent.identity) {
    return `a:${userId}:i:${shortHash(agent.identity.identityId)}`;
  }
  if (agent.via?.kind === "grant") {
    return `a:${userId}:g:${shortHash(agent.via.id)}`;
  }
  if (agent.via?.kind === "token") {
    return `a:${userId}:t:${shortHash(agent.via.id)}`;
  }
  const fallback = plainAgentName(cleanName(agent.name) ?? "Agent");
  return `a:${userId}:t:${shortHash(fallback)}`;
}

function parseActorKey(actorKey: string): ParsedActorKey | null {
  if (actorKey.startsWith("u:")) {
    const userId = actorKey.slice(2);
    return userId ? { kind: "user", userId } : null;
  }
  if (actorKey.startsWith("a:")) {
    const parts = actorKey.split(":");
    const ref = parts[1];
    if (!ref) return null;
    const rawTag = parts[2];
    const tag: "i" | "g" | "t" =
      rawTag === "i" || rawTag === "g" || rawTag === "t" ? rawTag : "t";
    return { kind: "agent", ref, tag };
  }
  return null;
}

/** Collect every D1 userId referenced by reactions (human actors and agent owners). */
export function reactionUserIds(
  rows: readonly StoredReactionRow[] | undefined,
  into: Set<string>,
): void {
  if (!rows?.length) return;
  for (const r of rows) {
    const parsed = parseActorKey(r.actorKey);
    if (!parsed) continue;
    into.add(parsed.kind === "user" ? parsed.userId : parsed.ref);
  }
}

/** Whether any reaction row is from an agent (needs name-clash lookup for `<owner>'s agent`). */
export function hasAgentReaction(
  rows: readonly StoredReactionRow[] | undefined,
): boolean {
  return !!rows?.some((r) => r.actorKey.startsWith("a:"));
}

/** #3999: canonical reaction actor key for a viewer (null for signed-out viewers). */
function viewerReactionKey(viewer: CommentViewer): string | null {
  if (!viewer.userId) return null;
  return buildActorKey(viewer.userId, viewer.agent);
}

/** #3999: group raw stored reaction rows into the wire CommentReaction[] shape. */
export function reactionsView(
  rows: StoredReactionRow[] | undefined,
  viewer: CommentViewer,
  ctx: ReactionsViewCtx,
): CommentReaction[] {
  if (!rows?.length) return [];
  const myKey = viewerReactionKey(viewer);
  const isOutsider =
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
      const parsed = parseActorKey(r.actorKey);
      if (parsed?.kind === "user") {
        // Resolve human names live from D1 users (same rule as authorView: never leak emails,
        // reflect renames and GDPR erasures immediately).
        const u = ctx.users.get(parsed.userId);
        const name =
          u?.unnamedInvite && !isOutsider
            ? u.email
            : u
              ? shownName(u)
              : "Member";
        const id = isOutsider ? `u:${shortHash(r.actorKey)}` : parsed.userId;
        entry.actors.push({ id, name });
      } else if (parsed?.kind === "agent") {
        // Never emit raw actorKey, PAT label, tokenId, grantId, or ownerId.
        const id = `agent:${shortHash(r.actorKey)}`;
        let name: string;
        if (isOutsider) {
          name = "Agent";
        } else if (viewer.userId === parsed.ref) {
          name = plainAgentName(cleanName(r.actorName) ?? "Agent");
        } else {
          const owner = ctx.users.get(parsed.ref);
          if (parsed.tag === "i") {
            name = plainAgentName(cleanName(r.actorName) ?? "Agent");
          } else if (parsed.tag === "g") {
            name = knownProduct(r.actorName) ?? agentOwnedBy(owner, ctx.clash);
          } else {
            // Private PAT label: never shown to anyone other than the token's owner.
            name = agentOwnedBy(owner, ctx.clash);
          }
        }
        entry.actors.push({ id, name: name.trim() === "" ? "Agent" : name });
      } else {
        entry.actors.push({
          id: `actor:${shortHash(r.actorKey)}`,
          name: "Member",
        });
      }
    }
  }
  return [...byEmoji.values()];
}

/** #3999: resolve the reaction actorKey & stored actorName for a signed-in user or agent. */
function reactionActorOf(who: Extract<CommentWho, { kind: "user" }>): {
  actorKey: string;
  actorName: string;
} {
  const actorKey = buildActorKey(who.id, who.agent);
  if (!who.agent) {
    // Human names are NEVER stored in DO SQLite (resolved live from D1 users).
    return { actorKey, actorName: "" };
  }
  if (who.agent.identity) {
    const product = productOf(who.agent.identity.kind);
    const actorName = plainAgentName(
      cleanName(who.agent.identity.name) ?? product ?? "Agent",
      product,
    );
    return { actorKey, actorName };
  }
  const actorName = cleanName(who.agent.name) ?? "Agent";
  return { actorKey, actorName };
}

async function resolveReactionsView(
  env: Env,
  rows: StoredReactionRow[] | undefined,
  viewer: CommentViewer,
): Promise<CommentReaction[]> {
  if (!rows?.length) return [];
  const ids = new Set<string>();
  reactionUserIds(rows, ids);
  const [users, clash] = await Promise.all([
    ids.size > 0 ? usersById(env, ids) : Promise.resolve(new Map()),
    hasAgentReaction(rows) ? allClashes(env) : Promise.resolve(new Map()),
  ]);
  return reactionsView(rows, viewer, { users, clash });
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
  const { actorKey, actorName } = reactionActorOf(who);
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
    (c) => resolveReactionsView(env, c.reactions, viewer),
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
  const { actorKey, actorName } = reactionActorOf(who);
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
    (c) => resolveReactionsView(env, c.reactions, viewer),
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
