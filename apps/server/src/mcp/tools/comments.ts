import { Buffer } from "node:buffer";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  type CommentThread,
  type Comment as CommentView,
  newId,
} from "@oa/shared";
import { canCtx, capOfCaller } from "../../auth/authz.js";
import { evalCan } from "../../auth/dafny-policy/runtime.js";
import { capsReads, isGuestRole } from "../../auth/policy.js";
import { ApiError } from "../../http/errors.js";
import { authorizePage, recheck } from "../../page-reads/index.js";
import { placeAskSlot, removeAskSlot } from "../../services/ask-slots.js";
import {
  getPicture,
  previewForAgent,
  reservePicture,
} from "../../services/comment-pictures.js";
import { setCommentReaction } from "../../services/comment-reactions.js";
import {
  addReply,
  addThread,
  askNotifyTargets,
  type CommentViewer,
  type CommentWho,
  editComment,
  listComments,
  listThread,
  setStatus,
  withdrawAsk,
} from "../../services/comments.js";
import { isOutsideMember } from "../../services/mention-guards.js";
import {
  mentionedHandles,
  mentionTokens,
} from "../../services/person-handles.js";
import { listUserDecisions } from "../../services/user-words.js";
import { observeDesktopProof } from "../desktop-connection.js";
import { guard, ok, type ToolEnv } from "../server.js";
import {
  clipJsonUtf8,
  fitItemsToBudget,
  MCP_DEFAULT_JSON_BUDGET_BYTES,
  utf8Bytes,
} from "../size-budget.js";
import { toolConfig } from "../tool-defs.js";

// #682 part 2: the comments service over /mcp. The same service functions
// as the REST routes (routes/comments.ts), so the limits, the body and
// anchor checks, the rate bucket (`u:<user>`) and the `comment` notice are
// one implementation. The caller is always a signed-in member: a guest has
// no MCP session.

/** The DO's bare "Not found" for a missing thread, said so (the artifact is already proven). */
async function threadOf<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ApiError && e.code === "not_found")
      throw new ApiError(
        "not_found",
        "No such thread on this artifact. Get threadId from list_comments.",
      );
    throw e;
  }
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

function commentForTool(c: CommentView) {
  return c.people?.length
    ? { ...c, mentions: [...(c.mentions ?? []), ...c.people] }
    : c;
}

function threadForTool(thread: CommentThread) {
  return { ...thread, comments: thread.comments.map(commentForTool) };
}

function threadsForTool<T extends { threads: CommentThread[] }>(list: T) {
  return { ...list, threads: list.threads.map(threadForTool) };
}

type ToolThread = ReturnType<typeof threadForTool>;
type ToolComment = ReturnType<typeof commentForTool>;

function elementLabel(thread: {
  id: string;
  anchor: { kind: string; label?: string };
}) {
  return thread.anchor.kind === "element"
    ? ` ${thread.id}: ${JSON.stringify(thread.anchor.label)}`
    : "";
}

/** Bounded (< 2.5 KiB) summary/reference for a single oversized thread on default `list_comments`. */
function summarizeOversizedThread(thread: ToolThread) {
  const first = thread.comments[0];
  const last =
    thread.comments.length > 1
      ? thread.comments[thread.comments.length - 1]
      : undefined;
  const previewAuthor = (a: ToolComment["author"]) => ({
    kind: a.kind,
    ...(a.id !== undefined ? { id: a.id } : {}),
    name: clipJsonUtf8(a.name, 80),
    ...(a.for !== undefined ? { for: clipJsonUtf8(a.for, 80) } : {}),
    ...(a.me ? { me: true } : {}),
  });
  const preview = (c: ToolComment) => ({
    id: c.id,
    author: previewAuthor(c.author),
    createdAt: c.createdAt,
    body: clipJsonUtf8(c.body, 300),
    ...(c.typed ? { typed: true } : {}),
    ...(c.ask
      ? {
          ask: {
            question: clipJsonUtf8(c.ask.question, 200),
            closed: c.ask.closed,
            ...(c.ask.shape
              ? {
                  shape: c.ask.shape,
                  signoffState: c.ask.signoffState,
                  ...(c.ask.signoffAction
                    ? { signoffAction: c.ask.signoffAction }
                    : {}),
                }
              : {}),
            ...(c.ask.confirm ? { confirm: c.ask.confirm } : {}),
            ...(c.ask.answerDelivery
              ? { answerDelivery: c.ask.answerDelivery }
              : {}),
            ...(c.ask.withdrawn
              ? { withdrawn: { at: c.ask.withdrawn.at } }
              : {}),
            ...(c.ask.answer
              ? {
                  answer: {
                    ...(c.ask.answer.optionId !== undefined
                      ? { optionId: c.ask.answer.optionId }
                      : {}),
                    ...(c.ask.answer.ownWords !== undefined
                      ? {
                          ownWords: {
                            text: clipJsonUtf8(c.ask.answer.ownWords.text, 200),
                          },
                        }
                      : {}),
                    ...(c.ask.answer.startedFromOptionId
                      ? {
                          startedFromOptionId: c.ask.answer.startedFromOptionId,
                        }
                      : {}),
                    by: previewAuthor(c.ask.answer.by),
                    at: c.ask.answer.at,
                    typed: c.ask.answer.typed,
                    ...(c.ask.answer.was ? { was: c.ask.answer.was } : {}),
                    ...(c.ask.answer.verified
                      ? { verified: c.ask.answer.verified }
                      : {}),
                    yes: c.ask.answer.yes,
                    ...(c.ask.answer.workChoice ? { workChoice: true } : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  });
  const anchor =
    thread.anchor.kind === "element" ||
    utf8Bytes(JSON.stringify(thread.anchor)) <= 512
      ? thread.anchor
      : { kind: thread.anchor.kind };
  return {
    id: thread.id,
    status: thread.status,
    anchor,
    createdAt: thread.createdAt,
    commentCount: thread.comments.length,
    truncated: true as const,
    comments: [
      ...(first ? [preview(first)] : []),
      ...(last ? [preview(last)] : []),
    ],
  };
}

/** #3473 P3: trim default thread lists (including a lone oversized thread) to <= 10 KiB unless `verbose` is set. */
function budgetThreads<T extends { threads: ToolThread[]; truncated: boolean }>(
  list: T,
  verbose: boolean | undefined,
) {
  if (verbose || list.threads.length === 0) return list;
  const wrapperBytes = utf8Bytes(
    JSON.stringify({ ...list, threads: [], truncated: true }),
  );
  const {
    items: threads,
    trimmed,
    oversized,
  } = fitItemsToBudget(
    list.threads,
    wrapperBytes,
    MCP_DEFAULT_JSON_BUDGET_BYTES,
    summarizeOversizedThread,
    (thread) =>
      utf8Bytes(JSON.stringify(thread)) + utf8Bytes(elementLabel(thread)),
  );
  return trimmed || oversized ? { ...list, threads, truncated: true } : list;
}

/**
 * #3163: what a write returns by default: ids and status, not the comment.
 * Kept: `notice` (a non-fatal note, such as a cross-page replace that did not
 * finish), `askedBy`, and the mentioned agents a notice could not reach.
 * `status` only when it is known: a plain reply never says the thread's.
 */
function compact(
  threadId: string,
  c: CommentView | undefined,
  status?: string,
): Record<string, unknown> {
  const gone = (c?.mentions ?? [])
    .filter((m) => m.delivery === "gone")
    .map((m) => m.name);
  return {
    threadId,
    ...(c ? { commentId: c.id } : {}),
    ...(status ? { status } : {}),
    ...(c?.ask ? { askId: c.id } : {}),
    ...(c?.askedBy ? { askedBy: c.askedBy } : {}),
    ...(c?.mentions?.length || c?.people?.length
      ? { mentions: commentForTool(c).mentions }
      : {}),
    ...(c?.notice ? { notice: c.notice } : {}),
    ...(gone.length ? { notReached: gone } : {}),
  };
}

export async function openComments<
  A extends "comments.read" | "comments.write",
>(t: ToolEnv, id: string, action: A) {
  const { env, caller } = t;
  const proof = await authorizePage(env, caller, id, action);
  const { level, artifact } = proof;
  if (artifact.comments !== 1)
    throw new ApiError(
      "comments_off",
      "Comments are off for this artifact. The owner can turn them on in its settings.",
    );
  const viewer: CommentViewer = {
    agent: t.agentNow() ?? null,
    userId: t.user.id,
    short: null,
    guest: isGuestRole(t.user.role),
    capped: capsReads(capOfCaller(caller)),
    moderator: evalCan(level, "comments.moderate", canCtx(caller, artifact)),
    caller,
  };
  const who: CommentWho = {
    kind: "user",
    id: t.user.id,
    agent: t.agentNow(),
  };
  return { artifact, viewer, who, proof };
}

export function registerCommentTools(server: McpServer, t: ToolEnv): void {
  const { env, caller } = t;

  const open = <A extends "comments.read" | "comments.write">(
    id: string,
    action: A,
  ) => openComments(t, id, action);

  server.registerTool(
    "list_user_decisions",
    toolConfig("list_user_decisions"),
    (i) =>
      guard(async () => {
        if (!t.credential) throw new ApiError("unauthorized", "Sign in first.");
        const result = await listUserDecisions(env, caller, t.agentNow(), i, {
          excludeMemory: true,
          credential: t.credential,
        });
        return ok(`Found ${result.entries.length} entries.`, result);
      }),
  );
  server.registerTool("list_comments", toolConfig("list_comments"), (i) =>
    guard(async () => {
      const { viewer, proof, who } = await open(i.id, "comments.read");
      if (i.notifyTargets) {
        if (
          viewer.guest ||
          viewer.capped ||
          (await isOutsideMember(env, t.user.id))
        )
          throw new ApiError("not_found", "Not found");
        if (
          Object.keys(i).some(
            (k) => !["id", "notifyTargets", "verbose"].includes(k),
          )
        )
          throw new ApiError("bad_request", "Use notifyTargets alone with id.");
        const targets = (await askNotifyTargets(env, i.id, t.user.id)).map(
          ({ key, name, address }) => ({
            key,
            name,
            namespace: address.namespace,
          }),
        );
        await recheck(env, i.id, caller, "comments.enabled");
        const notifyTargets = i.verbose
          ? targets
          : fitItemsToBudget(targets, 64, MCP_DEFAULT_JSON_BUDGET_BYTES).items;
        const truncated = notifyTargets.length < targets.length;
        return ok(
          `Found ${notifyTargets.length} recipients for ask.notify.${truncated ? " Use verbose for all." : ""}`,
          { notifyTargets, truncated },
        );
      }
      // A queued notification or a web view cannot complete the Desktop
      // proof. Check only the comments actually returned to this agent.
      const threadListResult = (
        summary: string,
        list: Pick<ReturnType<typeof budgetThreads>, "threads">,
      ) => {
        if (
          t.desktopProof &&
          list.threads.some(
            (thread) =>
              "comments" in thread &&
              thread.comments.some((c) => c.typed && c.author.me),
          )
        )
          observeDesktopProof(t, "delivered", i.id);
        return ok(summary + list.threads.map(elementLabel).join(""), list);
      };
      if (i.commentId !== undefined && i.threadId === undefined)
        throw new ApiError("bad_request", "commentId needs threadId.");
      if (i.threadId !== undefined) {
        if (
          i.answeredSince !== undefined ||
          i.mentionedSince !== undefined ||
          i.compact ||
          i.since !== undefined
        )
          throw new ApiError(
            "bad_request",
            "threadId reads one thread; leave out since, answeredSince, mentionedSince and compact.",
          );
        const one = await listThread(
          env,
          i.id,
          viewer,
          i.threadId,
          i.commentId,
          {
            withCursor: true,
            ...(t.tokenScopes != null
              ? t.tokenScopes.includes("comments:write")
                ? { settleFor: who }
                : {}
              : t.tokenScope !== "read"
                ? { settleFor: who }
                : {}),
          },
        );
        const n = one.threads[0]?.comments.length ?? 0;
        return threadListResult(
          `Thread ${i.threadId} on ${i.id}: ${plural(n, "comment")}${
            i.commentId !== undefined
              ? " (that comment, the one before it and the first)"
              : ""
          }.`,
          threadsForTool(one),
        );
      }
      // #3168: delta read from an earlier list_comments cursor.
      if (i.since !== undefined) {
        if (
          i.answeredSince !== undefined ||
          i.mentionedSince !== undefined ||
          i.compact
        )
          throw new ApiError(
            "bad_request",
            "since combines with status only; leave out answeredSince, mentionedSince and compact.",
          );
        const out = await listComments(env, proof, i.status ?? "all", viewer, {
          since: i.since,
          withCursor: true,
        });
        if (out.threads.length === 0)
          return ok(`No changes on ${i.id} since your cursor.`, out);
        return threadListResult(
          `${plural(out.threads.length, "changed thread")} on ${i.id} since your cursor (${out.open} open)${
            out.truncated ? ", more exist than are shown" : ""
          }.`,
          threadsForTool(out),
        );
      }
      if (
        i.compact &&
        i.answeredSince === undefined &&
        i.mentionedSince === undefined
      )
        throw new ApiError(
          "bad_request",
          "compact needs answeredSince or mentionedSince.",
        );
      if (i.answeredSince !== undefined || i.mentionedSince !== undefined) {
        const found = await listComments(
          env,
          proof,
          i.status ?? "all",
          viewer,
          {
            ...(i.answeredSince !== undefined
              ? { answeredSince: i.answeredSince }
              : {}),
            ...(i.mentionedSince !== undefined
              ? { mentionedSince: i.mentionedSince }
              : {}),
            ...(i.compact ? { compact: true } : {}),
            withCursor: true,
          },
        );
        if ("threads" in found) {
          return threadListResult(
            `${plural(found.threads.length, "thread")} on ${i.id} since your time (${found.open} open)${
              found.truncated ? ", more exist than are shown" : ""
            }.`,
            threadsForTool(found),
          );
        }
        return ok(
          `${plural(found.answers?.length ?? 0, "answer")}, ${plural(found.mentions?.length ?? 0, "mention")} on ${i.id} since your time.`,
          found,
        );
      }
      const out = await listComments(env, proof, i.status ?? "all", viewer, {
        withCursor: true,
      });
      const capped = budgetThreads(threadsForTool(out), i.verbose);
      return threadListResult(
        `${plural(capped.threads.length, "thread")} on ${i.id} (${capped.open} open)${
          capped.truncated ? ", more exist than are shown" : ""
        }.`,
        capped,
      );
    }),
  );

  server.registerTool(
    "create_comment_picture",
    toolConfig("create_comment_picture"),
    ({ id, ...input }) =>
      guard(async () => {
        const { viewer } = await open(id, "comments.write");
        if (viewer.guest)
          throw new ApiError("forbidden", "Log in as a member to add pictures");
        const picture = await reservePicture(env, t.user, id, input);
        return ok(
          `Picture ${picture.pictureId} reserved for artifact ${id}. PUT the bytes to ${picture.url} before ${picture.expiresAt}.`,
          picture,
        );
      }),
  );

  server.registerTool(
    "get_comment_picture",
    toolConfig("get_comment_picture"),
    (i) =>
      guard(async () => {
        // The same gate as list_comments; the id is checked after it, so a
        // caller without access learns nothing from the id's shape.
        await open(i.id, "comments.read");
        const hit = await getPicture(
          env,
          i.id,
          i.pictureId,
          t.user.id,
          "agent",
        );
        try {
          await recheck(env, i.id, caller, "comments.enabled");
        } catch (e) {
          await hit.body.cancel().catch(() => {});
          throw e;
        }
        const preview = await previewForAgent(env, hit);
        await recheck(env, i.id, caller, "comments.enabled");
        return {
          content: [
            {
              type: "image" as const,
              data: Buffer.from(preview.data).toString("base64"),
              mimeType: preview.mimeType,
            },
          ],
        };
      }),
  );

  server.registerTool("add_comment", toolConfig("add_comment"), (i) =>
    guard(async () => {
      const { artifact, viewer, who } = await open(i.id, "comments.write");
      const canMention =
        !viewer.guest &&
        !viewer.capped &&
        !(await isOutsideMember(env, t.user.id));
      if (!canMention && i.ask?.notify)
        throw new ApiError("not_found", "Not found");
      if (!canMention && i.mentions?.length)
        throw new ApiError("forbidden", "Only team members can mention here.");
      // A model-generated @name cannot authorize a notification. Assistant can
      // only pass a roster key verified against the user's live typed request.
      const tokens =
        canMention && !t.agent?.hosted ? mentionTokens(i.body) : [];
      const labels = tokens.length
        ? await mentionedHandles(env, tokens, i.id)
        : {};
      // Keep human handles working and avoid silently notifying two parties.
      const people = new Set(Object.values(labels));
      const names = tokens
        .filter((token) => !people.has(token))
        .map((token) => token.replace(/\.+$/, ""))
        .filter((name) => name && !people.has(name));
      const targets = names.length > 0 || !!i.mentions?.length;
      const threadId = i.threadId ?? newId();
      const extras = {
        mentions: i.mentions,
        people: Object.keys(labels),
        personLabels: labels,
        pictures: i.pictures,
        ...(i.ask ? { ask: i.ask } : {}),
      };
      const opts = {
        ...(targets ? { siblingMentions: { names, threadId } } : {}),
        ...(targets && !i.threadId
          ? { preallocatedIds: { threadId, commentId: newId() } }
          : {}),
        moderator: viewer.moderator === true,
        after: {
          version: artifact.currentVersion,
          ...(t.exec ? { ctx: t.exec } : {}),
        },
      };
      if (i.threadId === undefined && i.requestCommentId !== undefined)
        throw new ApiError(
          "bad_request",
          "`requestCommentId` is for a reply: add `threadId`, or drop it.",
        );
      if (i.threadId !== undefined) {
        if (i.anchor !== undefined)
          throw new ApiError(
            "bad_request",
            "A reply has no anchor. Drop `anchor`, or drop `threadId` to start a new thread.",
          );
        const comment = await threadOf(
          addReply(
            env,
            i.id,
            i.threadId,
            who,
            viewer,
            i.body,
            {
              ...extras,
              ...(i.requestCommentId
                ? { requestCommentId: i.requestCommentId }
                : {}),
            },
            opts,
          ),
        );
        t.onAssistantPost?.(i.threadId, comment);
        // #3163: ids and status by default; verbose: true keeps the full comment.
        return ok(
          `Replied in thread ${i.threadId} on ${i.id}.`,
          i.verbose
            ? { threadId: i.threadId, comment: commentForTool(comment) }
            : compact(
                i.threadId,
                comment,
                comment.ask
                  ? comment.ask.closed
                    ? "resolved"
                    : "open"
                  : undefined,
              ),
        );
      }
      const thread = await addThread(
        env,
        artifact,
        who,
        viewer,
        {
          anchor: i.anchor ?? { kind: "note" },
          ...(t.agent?.hosted ? { notifyPageAgent: false } : {}),
          body: i.body,
          ...extras,
        },
        opts,
      );
      if (thread.comments[0])
        t.onAssistantPost?.(thread.id, thread.comments[0]);
      // #3163: ids and status by default; verbose: true keeps the full thread.
      return ok(
        `Started thread ${thread.id} on ${i.id}.`,
        i.verbose
          ? { thread: threadForTool(thread) }
          : compact(thread.id, thread.comments[0], thread.status),
      );
    }),
  );

  server.registerTool("withdraw_ask", toolConfig("withdraw_ask"), (i) =>
    guard(async () => {
      const hosted = t.agent?.hosted || t.agentNow()?.hosted;
      const decision = hosted ? t.assistantAskChange : undefined;
      if (hosted && (!decision || i.replacedBy))
        throw new ApiError("not_found", "Not found");
      const { viewer, who } = await open(i.id, "comments.write");
      const comment = await threadOf(
        withdrawAsk(
          env,
          i.id,
          i.threadId,
          i.commentId,
          who,
          viewer,
          i.replacedBy,
          undefined,
          undefined,
          decision,
        ),
      );
      // #3163: ids and status by default; verbose: true keeps the full comment.
      return ok(
        `Withdrew the ask ${i.commentId} on ${i.id}.`,
        i.verbose
          ? { threadId: i.threadId, comment }
          : compact(
              i.threadId,
              comment,
              comment.ask?.withdrawn ? "withdrawn" : "open",
            ),
      );
    }),
  );

  server.registerTool("edit_comment", toolConfig("edit_comment"), (i) =>
    guard(async () => {
      const { viewer, who } = await open(i.id, "comments.write");
      if (t.agent?.hosted && !t.assistantEdit)
        throw new ApiError("forbidden", "Read this comment before editing it.");
      const comment = await threadOf(
        editComment(
          env,
          i.id,
          i.threadId,
          i.commentId,
          who,
          viewer,
          i.body,
          true,
          t.agent?.hosted && t.assistantEdit
            ? {
                ...(await t.assistantEdit(i)),
                committed: t.onCollaborationChange,
              }
            : undefined,
        ),
      );
      return ok(`Edited comment ${i.commentId} on ${i.id}.`, {
        threadId: i.threadId,
        comment,
      });
    }),
  );

  server.registerTool("react_to_comment", toolConfig("react_to_comment"), (i) =>
    guard(async () => {
      const { viewer, who, proof } = await open(i.id, "comments.write");
      if (who.kind !== "user")
        throw new ApiError("unauthorized", "Log in to react to comments");
      if (viewer.guest)
        throw new ApiError("forbidden", "Guests cannot react to comments");
      const active = i.remove !== true;
      const result = await threadOf(
        setCommentReaction(
          env,
          proof,
          i.threadId,
          i.commentId,
          who,
          viewer,
          i.emoji,
          active,
        ),
      );
      if (result.changed) t.onCollaborationChange?.();
      return ok(
        result.reacted
          ? `Reacted with ${i.emoji} to comment ${i.commentId} on ${i.id}.`
          : `Removed ${i.emoji} reaction from comment ${i.commentId} on ${i.id}.`,
        {
          threadId: i.threadId,
          commentId: i.commentId,
          emoji: i.emoji,
          reacted: result.reacted,
          ...(result.reactions ? { reactions: result.reactions } : {}),
        },
      );
    }),
  );

  server.registerTool("resolve_comment", toolConfig("resolve_comment"), (i) =>
    guard(async () => {
      const { viewer, who, proof } = await open(i.id, "comments.write");
      const resolved = i.resolved ?? true;
      const thread = await threadOf(
        setStatus(
          env,
          proof,
          i.threadId,
          who,
          viewer,
          resolved ? "resolved" : "open",
          (changed) => {
            if (changed) t.onCollaborationChange?.();
          },
        ),
      );
      // #3163: ids and status by default; verbose: true keeps the full thread.
      return ok(
        `Thread ${i.threadId} on ${i.id} is ${resolved ? "resolved" : "open again"}.`,
        i.verbose
          ? { thread }
          : {
              threadId: thread.id,
              ...(thread.comments[0]
                ? { commentId: thread.comments[0].id }
                : {}),
              status: thread.status,
            },
      );
    }),
  );

  server.registerTool("place_ask", toolConfig("place_ask"), (i) =>
    guard(async () => {
      const slot = await placeAskSlot(env, caller, i, {
        createOnly: !!(t.agent?.hosted || t.agentNow()?.hosted),
        userId: t.user.id,
        agent: t.agentNow()?.name ?? null,
      });
      t.onCollaborationChange?.();
      return ok(
        `Placed ask ${slot.commentId} (from ${slot.homeArtifactId}) in slot "${slot.key}" on ${slot.id}.`,
        slot,
      );
    }),
  );

  server.registerTool("remove_ask_slot", toolConfig("remove_ask_slot"), (i) =>
    guard(async () => {
      const hosted = t.agent?.hosted || t.agentNow()?.hosted;
      const decision = hosted ? t.assistantAskChange : undefined;
      if (hosted && !decision) throw new ApiError("not_found", "Not found");
      const out = await removeAskSlot(env, caller, i.id, i.key, decision);
      if (decision && !out.removed)
        throw new ApiError("conflict", "The placement changed.");
      if (out.removed) decision?.committed();
      return ok(
        out.removed
          ? `Removed ask slot "${out.key}" from ${out.id}.`
          : `No ask slot "${out.key}" on ${out.id}.`,
        out,
      );
    }),
  );
}
