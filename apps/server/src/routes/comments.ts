import type { AccessLevel } from "@oa/shared";
import {
  ANON_ID_HEADER,
  AnswerBodySchema,
  ASK_SLOT_HOMES_MAX,
  type AskInput,
  type AskSlot,
  COMMENT_KEY_RE,
  COMMENT_STATUS_CHANGED_HEADER,
  COMMENTS_FREEHAND_DRAWINGS_FLAG,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HUMAN_ASK_CREATE_FLAG,
  type HumanAskInput,
  isId,
  LIVE_ASK_SEEN_MAX,
  MENTIONS_MAX,
  MentionCandidatesBodySchema,
  MOBILE_NATIVE_ACTIONS_FLAG,
  MOBILE_NATIVE_COMMENTS_FLAG,
  NewThreadBodySchema,
  OWN_WORDS_MAX,
  PassAskBodySchema,
  PlaceAskBodySchema,
  type RateKey,
  ReplyBodySchema,
  TakeBackBodySchema,
  ToggleReactionBodySchema,
  WithdrawBodySchema,
} from "@oa/shared";
import type { Context } from "hono";
import { z } from "zod";
import { scheduleHostedAiCommentReply } from "../ai/dispatch.js";
import { isEligibleForHostedAi } from "../ai/eligibility.js";
import {
  bodyMentionsHostedAi,
  isHostedAiAgentKey,
  isHostedAiEnabled,
} from "../ai/identity.js";
import type { Access, ArtifactRow } from "../auth/authz.js";
import {
  accessCtx,
  accessLevel,
  authorize,
  caller,
  callerOf,
  canCtx,
  canReadAgentNames,
  capOfCaller,
  interactiveSession,
  meetsLevel,
} from "../auth/authz.js";
import {
  can,
  capsReads,
  isGuestRole,
  type PolicyAction,
} from "../auth/policy.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { JSON_BODY_MAX, readCapped } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, requestCaller } from "../http/middleware.js";
import { logWarn } from "../log.js";
import {
  assistantFollowsThread,
  authorizePage,
  findMemoryAlwaysOnProposalByCard,
  isDiscardedV1ProposalOption,
  listAskCandidates,
  markArtifactInboxUpdatesRead,
  readableAskHomes,
  readMobileReceipt,
} from "../page-reads/index.js";
import { readAnonId, resolveAnonId } from "../runtime/anon-id.js";
import { ipKey } from "../runtime/routes.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { apnsConfig, apnsFlagOn } from "../services/apns.js";
import { prepareAskEffect } from "../services/ask-effects.js";
import {
  getCachedAskSlotsEntries,
  placeAskSlot,
  removeAskSlot,
  setCachedAskSlots,
  slotsOfPage,
  userDisplayNames,
} from "../services/ask-slots.js";
import { toggleCommentReaction } from "../services/comment-reactions.js";
import {
  addReply,
  addThread,
  answerAsk,
  answerChallenge,
  artifactAgents,
  type CommentViewer,
  type CommentWho,
  deleteComment,
  editComment,
  listComments,
  listThread,
  passAsk,
  reaskSplit,
  retractAsk,
  setStatus,
  setThreadAgent,
  takeBackAsk,
  withdrawAsk,
} from "../services/comments.js";
import { mentionCandidates } from "../services/mention-candidates.js";
import { isGuestUser, isOutsideUser } from "../services/mention-guards.js";
import type { PassGroup } from "../services/pass-roster.js";
import { putShare } from "../services/shares.js";
import { getUser } from "../services/users.js";
import { sha256Hex } from "../util/crypto.js";
import { utf8Decoder } from "../util/text.js";
import type { AppType } from "./index.js";

// Comments on any artifact (#682, part 1): REST over the artifact's DO.
// The policy table is the floor (open access; writes by anyone who can open
// the artifact, a signed-out visitor on any public artifact, never a capped
// caller); the handlers add the embed refusal, comments_off, the per-IP limit
// on every signed-out write (post, reply, status, edit, delete) and who may
// edit or delete.

const ART = "/api/v1/artifacts/:id";
const COMMENTS = `${ART}/comments`;
const THREAD = `${COMMENTS}/:threadId`;
const REPLIES = `${THREAD}/replies`;
const COMMENT = `${THREAD}/comments/:commentId`;
const ANSWER = `${COMMENT}/answer`;
const ANSWER_CHALLENGE = `${ANSWER}/challenge`;
const ASK_DECIDER = `${COMMENT}/ask/decider`;
const WITHDRAW = `${COMMENT}/withdraw`;
const REACTIONS = `${THREAD}/:commentId/reactions`;
const ASK_SLOTS = `${ART}/ask-slots`;
const AGENTS = `${ART}/agents`;
const THREAD_AGENT = `${THREAD}/agents/:key`;

/** A body is at most 2,000 characters; the anchor adds under 3 KB. */
const MAX_BODY = JSON_BODY_MAX;

// A mobile write can outlive its HTTP response. Scope the receipt to this
// member on this page, and bind it to the operation, target and payload.
// The marker never substitutes for normal comment or decision authorization.
async function mobileKey(c: Context<AppEnv>) {
  const id = c.req.header("X-OA-Mobile-Request");
  if (id === undefined) return;
  if (!c.var.user || !interactiveSession(c))
    throw new ApiError("not_found", "Not found");
  const flags = await runtimeFlags(c.env, c.var.user, execCtx(c));
  if (!flags[MOBILE_NATIVE_ACTIONS_FLAG] || !flags[MOBILE_NATIVE_COMMENTS_FLAG])
    throw new ApiError("not_found", "Not found");
  if (!z.uuid().safeParse(id).success)
    throw new ApiError("bad_request", "Invalid request ID");
  return `mobile:${c.var.user.id}:${id.toLowerCase()}`;
}

async function mobileRequest(c: Context<AppEnv>, payload: unknown) {
  const key = await mobileKey(c);
  if (!key) return;
  return {
    key,
    digest: await sha256Hex(JSON.stringify([c.req.path, payload])),
  };
}

// Only a successful action by the person reading this thread clears their
// notices. A failed receipt must never make the caller retry a posted reply.
async function readAfterAction(
  c: Context<AppEnv>,
  artifactId: string,
  threadId: string,
  seenThrough: string,
) {
  if (!interactiveSession(c)) return;
  const who = requestCaller(c);
  if (who.kind !== "user") return;
  await markArtifactInboxUpdatesRead(c.env, who, {
    artifactId,
    threadId,
    seenThrough,
  }).catch((error) => logWarn("inbox_thread_read_failed", error));
}

/** Thread and comment ids are ids; anything else is not a resource. */
const idParam = (c: Context<AppEnv>, name: string): string => {
  const v = c.req.param(name);
  if (!v || !isId(v)) throw new ApiError("bad_request", `Invalid ${name}`);
  return v;
};

async function jsonOf(c: Context<AppEnv>): Promise<unknown> {
  const buf = await readCapped(c, MAX_BODY);
  try {
    return JSON.parse(utf8Decoder.decode(buf));
  } catch {
    throw new ApiError("bad_request", "Invalid JSON body");
  }
}

/** REST attribution: a token is an agent, named by its label (a blank one reads "Agent"). */
const agentOf = (c: Context<AppEnv>): AgentAttr | null =>
  c.var.tokenId
    ? {
        name: c.var.tokenLabel ?? "",
        version: null,
        via: { kind: "token", id: c.var.tokenId },
      }
    : null;

/**
 * Authorization shared by every comment route: access for `action` (404
 * otherwise), then no embeds (403), then comments on (403 comments_off).
 */
export async function open<A extends PolicyAction>(
  c: Context<AppEnv>,
  action: A,
  /** A write even though the policy floor is read access (delete). */
  write = action === "comments.write",
) {
  const id = c.req.param("id") ?? "";
  const who = requestCaller(c);
  // The proof travels to the readers that release page content (page-reads).
  const proof = await authorizePage(c.env, who, id, action);
  const { level, artifact } = proof;
  if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1")
    throw new ApiError("forbidden", "Comments are not available in an embed");
  if (artifact.comments !== 1)
    throw new ApiError("comments_off", "Comments are off for this artifact");
  // #2080: where only signed-in people may comment, a signed-out caller
  // (anonymous id header included) may read but never write.
  if (write && artifact.commentAccess === "signed-in" && !c.var.user)
    throw new ApiError("comments_signed_in_only", "Log in to comment.");
  return { id, who, level, artifact, proof };
}

/** The signed-in person, or a signed-out visitor's anonymous identity (minted when `mint`). */
async function identity(
  c: Context<AppEnv>,
  artifactId: string,
  mint: boolean,
  moderator = false,
): Promise<{
  who: CommentWho | null;
  viewer: CommentViewer;
  issued: string | null;
}> {
  const user = c.var.user;
  if (user)
    return {
      who: {
        kind: "user",
        id: user.id,
        agent: agentOf(c),
        // From the credential kind: a browser session only (#1797). Never
        // from the body, nor from a missing agent (a PAT may carry no label).
        typed: interactiveSession(c),
      },
      viewer: {
        userId: user.id,
        short: null,
        moderator,
        guest: isGuestRole(user.role),
        capped: capsReads(capOfCaller(callerOf(user))),
        // #2224: a token is an agent, not the person: its `answer.yes` is for
        // asks that same agent posted. Only a browser session reads as the person.
        agent: interactiveSession(c) ? undefined : agentOf(c),
        // #2511: the request's own caller, for checks on another artifact.
        caller: requestCaller(c),
        // #2577: request facts are for an interactive browser session only.
        interactive: interactiveSession(c),
      },
      issued: null,
    };
  const token = c.req.header(ANON_ID_HEADER);
  if (!mint) {
    // Reads, edits, deletes and status changes: who a current token says; an
    // expired or v1 one says nobody. Never a new token.
    const short = await readAnonId(c.env, artifactId, token);
    return {
      who: null,
      viewer: {
        userId: null,
        short,
        moderator,
        guest: true,
        caller: requestCaller(c),
      },
      issued: null,
    };
  }
  const anon = await resolveAnonId(c.env, artifactId, token, true);
  if (!anon) throw new Error("anonId not minted");
  const viewer = {
    userId: null,
    short: anon.short,
    moderator,
    guest: true,
    caller: requestCaller(c),
  };
  // The per-IP key the DO limits by (10 a minute): an IPv6 address by its /64.
  const key = ipKey(c.req.header("cf-connecting-ip") ?? "");
  if (!key)
    throw new ApiError("rate_limited", "Anonymous access is unavailable");
  return {
    who: { kind: "guest", short: anon.short, rate: `ip:${key}` },
    viewer,
    issued: anon.issued,
  };
}

/** `res` carrying a newly minted anonymous id token, as data writes do. */
function withAnon(issued: string | null, res: Response): Response {
  if (!issued) return res;
  const out = new Response(res.body, res);
  out.headers.set(ANON_ID_HEADER, issued);
  out.headers.set("cache-control", "no-store");
  return out;
}

const StatusQuery = z.object({
  status: z.enum(["open", "resolved", "all"]).default("all"),
  // #2688: the catch-up read, as on the MCP list_comments.
  answeredSince: z.string().datetime({ offset: true }).optional(),
  mentionedSince: z.string().datetime({ offset: true }).optional(),
  compact: z.enum(["true", "false"]).optional(),
});
const StatusPatch = z.strictObject({ status: z.enum(["open", "resolved"]) });
/** #2666: the retired `personAsk` shape is still refused, never silently dropped. */
function noLegacyPersonAsk(raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return;
  if ("personAsk" in raw)
    throw new ApiError(
      "bad_request",
      "personAsk is no longer supported; send ask instead",
    );
}

/**
 * #2666: fail closed with 404 before any schema parse or DB write when
 * `asks.human_create` is off.
 */
async function requireHumanAskEnabled(
  c: Context<AppEnv>,
  cw: ReturnType<typeof requestCaller>,
  raw: unknown,
): Promise<void> {
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("ask" in raw) ||
    (raw as { ask?: unknown }).ask === undefined
  )
    return;
  const flags = await runtimeFlags(c.env, flagUserOf(cw), execCtx(c), {
    allowStale: false,
  });
  if (!flags[HUMAN_ASK_CREATE_FLAG])
    throw new ApiError("not_found", "Not found");
}

/**
 * #2666: REST ask creation is restricted to authenticated, interactive
 * (browser session) inside owner/editor members: never guests, outside
 * members, viewers, commenters, read-only tokens, or non-interactive tokens.
 */
function humanAskExtras(
  c: Context<AppEnv>,
  cw: ReturnType<typeof requestCaller>,
  data: { ask?: HumanAskInput; sharePeople?: string },
  moderator: boolean,
): { ask?: AskInput } {
  const ask = data.ask;
  if (!ask) return {};
  const user = c.var.user;
  if (
    !interactiveSession(c) ||
    !user ||
    isGuestUser(user) ||
    isOutsideUser(c.env, user) ||
    capsReads(capOfCaller(cw))
  )
    throw new ApiError(
      "forbidden",
      "Only a team member using the web app can post an ask",
    );
  if (!moderator)
    throw new ApiError(
      "forbidden",
      "Only the owner and editors can ask. Drop it, or post a plain comment.",
    );
  if (data.sharePeople)
    throw new ApiError("bad_request", "Choose people who already have access");
  return { ask };
}
const EditBody = z.strictObject({ body: z.string() });
const ChallengeBodySchema = z.strictObject({
  optionId: z.string().regex(COMMENT_KEY_RE),
});

/**
 * #2895: the pick in an answer body: an option, or the person's own words
 * (trimmed, 1 to 1,000 characters). Both, or neither, is a 400; so is
 * `ownWords.text` empty or too long, with the path and the reason in details.
 */
function pickOf(b: {
  optionId?: string;
  ownWords?: { text: string };
  addToAnswer?: string;
}): string | { ownWords: string; addToAnswer?: string } {
  if (b.ownWords === undefined) {
    if (b.optionId === undefined)
      throw new ApiError(
        "bad_request",
        "Pick an option or answer in your own words",
      );
    if (b.addToAnswer)
      throw new ApiError(
        "bad_request",
        "Write something to add to your answer",
      );
    return b.optionId;
  }
  if (b.optionId !== undefined)
    throw new ApiError("bad_request", "Send optionId or ownWords, not both");
  const text = b.ownWords.text.trim();
  if (text.length === 0)
    throw new ApiError("bad_request", "Say what you'd like instead", {
      path: "ownWords.text",
      reason: "empty",
    });
  if (text.length > OWN_WORDS_MAX)
    throw new ApiError(
      "bad_request",
      `Your own words are at most ${OWN_WORDS_MAX} characters`,
      { path: "ownWords.text", reason: "too_long" },
    );
  return {
    ownWords: text,
    ...(b.addToAnswer ? { addToAnswer: b.addToAnswer } : {}),
  };
}

/** A body that failed its schema: the anchor's issues are invalid_anchor, the body's invalid_body. */
const bad = (issues: { path: PropertyKey[] }[]): never => {
  const first = issues[0]?.path[0];
  if (first === "anchor")
    throw new ApiError("invalid_anchor", "Invalid anchor", issues);
  if (first === "body")
    throw new ApiError(
      "invalid_body",
      "A comment is 1 to 2,000 characters after trimming",
    );
  throw new ApiError("bad_request", "Invalid request body", issues);
};

function placerOf(
  pin: { placedAgent: string | null; placedBy: string | null },
  names: Map<string, string>,
  who: ReturnType<typeof requestCaller>,
) {
  const name = names.get(pin.placedBy ?? "");
  if (!pin.placedAgent) return name ? { name } : undefined;
  return canReadAgentNames(who)
    ? { name: pin.placedAgent, agent: pin.placedAgent }
    : { name: name ? `${name}'s agent` : "An agent" };
}

/** Hydrate one bounded batch from canonical threads, then recheck access before release. */
async function liveAskList(
  c: Context<AppEnv>,
  id: string,
  who: ReturnType<typeof requestCaller>,
  userId: string,
) {
  const asOf = c.req.query("before") ?? new Date().toISOString();
  const after = c.req.query("after");
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new ApiError("bad_request", "Invalid list offset");
  const seen = (c.req.query("seen") ?? "")
    .split(",", LIVE_ASK_SEEN_MAX)
    .filter(isId);
  const keys = (c.req.query("pins") ?? "").split(",").slice(0, 20);
  const placements = keys.some(Boolean) ? await slotsOfPage(c.env, id) : [];
  const pins = keys.flatMap((key) => placements.filter((s) => s.key === key));
  const names = await userDisplayNames(
    c.env,
    pins.map((p) => p.placedBy ?? "").filter(Boolean),
  );
  const candidates = await listAskCandidates(c.env, who, {
    before: asOf,
    after,
    person: c.req.query("person") || userId,
    agent: c.req.query("agent"),
    page: c.req.query("page"),
    seen,
    offset,
    pins: pins.map((p) => p.commentId),
  });
  const items: AskSlot[] = [];
  for (const [i, row] of candidates.slice(0, 10).entries()) {
    try {
      const proof = await authorizePage(
        c.env,
        who,
        row.homeArtifactId,
        "comments.read",
      );
      if (proof.artifact.comments !== 1) continue;
      const { viewer } = await identity(
        c,
        row.homeArtifactId,
        false,
        modOf(who, proof.level, proof.artifact),
      );
      const thread = (
        await listThread(
          c.env,
          row.homeArtifactId,
          { ...viewer, owner: meetsLevel(proof.level, "owner") },
          row.threadId,
          row.commentId,
        )
      ).threads[0];
      const comment = thread?.comments.find(
        (entry) => entry.id === row.commentId,
      );
      const ask = comment?.ask;
      if (
        !ask ||
        ask.withdrawn ||
        ask.replacedBy ||
        ((ask.closed || ask.answer || ask.signoffState === "ready") &&
          !seen.includes(row.commentId))
      )
        continue;
      const pin = pins.find(
        (p) =>
          p.homeArtifactId === row.homeArtifactId &&
          p.commentId === row.commentId,
      );
      const placer = pin && placerOf(pin, names, who);
      items.push({
        ...(pin?.note && { note: pin.note }),
        ...(placer && { placer }),
        key: `row-${offset + i}`,
        home: {
          artifactId: row.homeArtifactId,
          title: proof.artifact.title,
        },
        threadId: row.threadId,
        commentId: row.commentId,
        ask,
        author: comment.author,
      });
    } catch (e) {
      if (
        !(
          e instanceof ApiError &&
          (e.code === "not_found" || e.code === "forbidden")
        )
      )
        throw e;
    }
  }
  const visible = await readableAskHomes(c.env, who, [
    id,
    ...items.map((s) => s.home.artifactId),
  ]);
  if (!visible.has(id)) throw new ApiError("not_found", "Not found");
  return c.json({
    items: items.filter((s) => visible.has(s.home.artifactId)),
    asOf,
    nextOffset: candidates.length > 10 ? offset + 10 : null,
  });
}

export function mountComments(app: AppType): void {
  app.get(COMMENTS, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact: art,
      proof,
    } = await open(c, "comments.read");
    const key = await mobileKey(c);
    const target = c.req.query("mobileThread");
    if (target !== undefined) {
      if (!key) throw new ApiError("not_found", "Not found");
      if (!isId(target)) throw new ApiError("bad_request", "Invalid thread ID");
    }
    // Reconcile an interrupted POST even if the thread has since closed,
    // moved out of the list, or been deleted. Never return another user's ID.
    if (key) {
      const received = await readMobileReceipt(c.env, proof, key);
      c.header("X-OA-Mobile-Received", received ? "1" : "0");
      c.header("Cache-Control", "private, no-store");
      if (received && target)
        return c.json({ threads: [], open: 0, truncated: false });
    }
    const q = StatusQuery.safeParse({
      status: c.req.query("status") ?? undefined,
      answeredSince: c.req.query("answeredSince") ?? undefined,
      mentionedSince: c.req.query("mentionedSince") ?? undefined,
      compact: c.req.query("compact") ?? undefined,
    });
    if (!q.success)
      throw new ApiError(
        "bad_request",
        "Invalid status, answeredSince, mentionedSince or compact",
      );
    const { answeredSince, mentionedSince } = q.data;
    const compact = q.data.compact === "true";
    if (compact && answeredSince === undefined && mentionedSince === undefined)
      throw new ApiError(
        "bad_request",
        "compact needs answeredSince or mentionedSince.",
      );
    const { viewer } = await identity(c, id, false, modOf(cw, level, art));
    // #2080: a signed-out viewer under signed-in-only may edit and delete nothing.
    if (art.commentAccess === "signed-in" && !c.var.user)
      viewer.readOnly = true;
    if (viewer.guest && viewer.userId)
      viewer.readOnly = !can(level, "comments.write", accessCtx(cw, proof));
    const v = { ...viewer, owner: level === "owner" };
    // A reply or decision can outlive the 500-thread page window. Verify
    // its actual thread, with the same access checks as a full read.
    if (target) return c.json(await listThread(c.env, id, v, target));
    if (answeredSince === undefined && mentionedSince === undefined) {
      const list = await listComments(c.env, proof, q.data.status, v);
      // Signed-out readers never get /me. Keep the same rollout and read ACL.
      if (!c.var.user) {
        const flags = await runtimeFlags(c.env, flagUserOf(cw), execCtx(c));
        if (flags["comments.permalinks"]) list.permalinks = true;
        // Wire-compat for older signed-out tabs after comments.reaction_cards retirement (#5109).
        list.reactionCards = true;
        if (flags[COMMENTS_FREEHAND_DRAWINGS_FLAG])
          list.freehandDrawings = true;
      }
      return c.json(list);
    }
    return c.json(
      await listComments(c.env, proof, q.data.status, v, {
        ...(answeredSince !== undefined ? { answeredSince } : {}),
        ...(mentionedSince !== undefined ? { mentionedSince } : {}),
        ...(compact ? { compact } : {}),
      }),
    );
  });

  // #2426 B, #2536: the asks this viewer may see in the page's [data-oa-ask]
  // slots (the contract, jp3RtzkygV1sijvM, section 2). Per viewer and
  // server-filtered: a slot whose home page this viewer cannot open is left
  // out, never masked, and so is every slot of a signed-out visitor's page.
  app.get(ASK_SLOTS, async (c) => {
    const { id, who } = await open(c, "comments.read");
    const view = c.req.query("view");
    const live = view === "list" || view === "references";
    if (live) {
      c.header("Cache-Control", "private, no-store");
      if (!c.var.user) throw new ApiError("not_found", "Not found");
    }
    if (!c.var.user) return c.json([]);
    // #2536: bound fan-out reads per viewer (up to ASK_SLOT_HOMES_MAX DO reads).
    if (
      c.env.RL_ANON &&
      !(
        await c.env.RL_ANON.limit({
          key: `ask-slots:${c.var.user.id}` satisfies RateKey<"askSlots">,
        })
      ).success
    )
      throw new ApiError(
        "rate_limited",
        "Too many requests. Wait a moment and try again.",
      );
    // The cache is keyed by member. An agent's answer.yes also depends on
    // which agent posted the Ask, so token reads must bypass it both ways.
    const cacheable = !live && interactiveSession(c) && canReadAgentNames(who);
    // #4201: never let browsers reuse authenticated ask-slot responses across a role downgrade.
    c.header("Cache-Control", "private, no-store");
    // #3504: keep 5 s per-viewer server caching for normal reads (#2536), while
    // honoring explicit client cache bypass (`Cache-Control: no-cache` /
    // `no-store`) so a post-mutation refresh landing on a different Worker
    // isolate never returns that isolate's separately primed stale cache.
    const reqCc = (c.req.header("cache-control") ?? "").toLowerCase();
    const bypassCache = /\bno-cache\b|\bno-store\b/.test(reqCc);
    const cached =
      !cacheable || bypassCache
        ? null
        : getCachedAskSlotsEntries(id, c.var.user.id, Date.now(), c.env);
    if (cached !== null) {
      // #4201: re-verify live comments.read access on the displayed page AND
      // every home traversed (initial, intermediate replacements, and final home).
      const allHomeIds = new Set<string>([id]);
      for (const entry of cached) {
        for (const h of entry.homes) allHomeIds.add(h);
      }
      const visible = await readableAskHomes(c.env, who, [...allHomeIds]);
      if (!visible.has(id)) throw new ApiError("not_found", "Not found");
      return c.json(
        cached
          .filter((entry) => entry.homes.every((h) => visible.has(h)))
          .map((entry) => entry.slot),
      );
    }
    if (view === "list") return liveAskList(c, id, who, c.var.user.id);
    const slots = await slotsOfPage(c.env, id);
    if (!slots.length) {
      if (cacheable)
        setCachedAskSlots(id, c.var.user.id, [], Date.now(), undefined, c.env);
      return c.json([]);
    }
    const placerNames = await userDisplayNames(
      c.env,
      slots.map((s) => s.placedBy ?? "").filter(Boolean),
    );
    type LoadedHome = {
      title: string;
      threads: CommentThread[];
    };
    // Cache home-page reads per request, bounded by ASK_SLOT_HOMES_MAX.
    const homes = new Map<string, LoadedHome | null>();
    let read = 0;
    const loadHome = async (homeId: string): Promise<LoadedHome | null> => {
      if (homes.has(homeId)) return homes.get(homeId) ?? null;
      if (read >= ASK_SLOT_HOMES_MAX) return null;
      const home = await authorizePage(c.env, who, homeId, "comments.read", {
        allowDeleted: true,
      }).catch(() => null);
      if (!home || home.artifact.deletedAt != null) {
        homes.set(homeId, null);
        return null;
      }
      if (home.artifact.comments !== 1) {
        homes.set(homeId, null);
        return null;
      }
      // The title comes with the access check, never a second read.
      const title = home.artifact.title;
      read += 1;
      const moderator = modOf(who, home.level, home.artifact);
      const { viewer } = await identity(c, homeId, false, moderator);
      const list = await listComments(c.env, home, "all", {
        ...viewer,
        owner: meetsLevel(home.level, "owner"),
      });
      const loaded: LoadedHome = { title, threads: list.threads };
      homes.set(homeId, loaded);
      return loaded;
    };
    const findComment = (
      loaded: LoadedHome,
      threadId: string | null,
      commentId: string,
    ) => {
      if (threadId !== null) {
        const thread = loaded.threads.find((t) => t.id === threadId);
        const comment = thread?.comments.find((x) => x.id === commentId);
        return thread && comment ? { thread, comment } : null;
      }
      for (const thread of loaded.threads) {
        const comment = thread.comments.find((x) => x.id === commentId);
        if (comment) return { thread, comment };
      }
      return null;
    };

    const out: AskSlot[] = [];
    const homesByKey = new Map<string, string[]>();
    const MAX_HOPS = 5;
    for (const row of slots) {
      let homeId = row.homeArtifactId;
      let threadId: string | null = row.threadId;
      let commentId = row.commentId;
      const visited = new Set<string>();
      const visitedHomes = new Set<string>();
      let resolved: {
        homeId: string;
        title: string;
        threadId: string;
        commentId: string;
        ask: NonNullable<
          LoadedHome["threads"][number]["comments"][number]["ask"]
        >;
        author: LoadedHome["threads"][number]["comments"][number]["author"];
      } | null = null;
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const key = `${homeId}:${commentId}`;
        if (visited.has(key)) break;
        visited.add(key);
        visitedHomes.add(homeId);
        const loaded = await loadHome(homeId);
        if (!loaded) break;
        const found = findComment(loaded, threadId, commentId);
        const ask = found?.comment.ask;
        if (!found || !ask) break;
        // #2536: follow replacedBy (same-page or cross-page) when this viewer
        // can read the replacement; drop when withdrawn without replacement or
        // when the replacement is unreadable.
        if (ask.replacedBy) {
          threadId = null;
          commentId = ask.replacedBy;
          continue;
        }
        if (ask.withdrawn) {
          const next = ask.withdrawn.replacedBy;
          if (!next && view !== "references") break;
          if (next) {
            homeId = next.artifactId;
            threadId = next.threadId;
            commentId = next.commentId;
            continue;
          }
        }
        resolved = {
          homeId,
          title: loaded.title,
          threadId: found.thread.id,
          commentId: found.comment.id,
          ask,
          author: found.comment.author,
        };
        break;
      }
      if (!resolved) continue;
      visitedHomes.add(resolved.homeId);
      homesByKey.set(row.key, [...visitedHomes]);
      const placer = placerOf(row, placerNames, who);
      out.push({
        key: row.key,
        home: { artifactId: resolved.homeId, title: resolved.title },
        threadId: resolved.threadId,
        commentId: resolved.commentId,
        ask: resolved.ask,
        author: resolved.author,
        ...(row.note ? { note: row.note } : {}),
        ...(placer && { placer }),
      });
    }
    // Key order, so a page's slots read the same way every time.
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    // #4201: recheck live comments.read on the displayed page AND every home
    // traversed (initial, intermediate replacements, and final home) on ALL cache misses.
    const allMissHomes = new Set<string>([id]);
    for (const hs of homesByKey.values()) {
      for (const h of hs) allMissHomes.add(h);
    }
    const visible = await readableAskHomes(c.env, who, [...allMissHomes]);
    if (!visible.has(id)) throw new ApiError("not_found", "Not found");
    const filtered = out.filter((s) =>
      (homesByKey.get(s.key) ?? [s.home.artifactId]).every((h) =>
        visible.has(h),
      ),
    );
    if (live) {
      return c.json(filtered);
    }
    if (cacheable)
      setCachedAskSlots(
        id,
        c.var.user.id,
        filtered,
        Date.now(),
        homesByKey,
        c.env,
      );
    return c.json(filtered);
  });

  // #2536: place an existing ask into a page's [data-oa-ask="<key>"] slot.
  app.put(`${ASK_SLOTS}/:key`, async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Log in to save changes");
    const id = idParam(c, "id");
    const key = c.req.param("key") ?? "";
    const raw = PlaceAskBodySchema.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    const placed = await placeAskSlot(
      c.env,
      requestCaller(c),
      { id, key, ...raw.data },
      { userId: user.id, agent: c.var.tokenLabel ?? null },
    );
    return c.json(placed, 200);
  });

  // #2536: remove a placed ask slot from a page.
  app.delete(`${ASK_SLOTS}/:key`, async (c) => {
    if (!c.var.user)
      throw new ApiError("unauthorized", "Log in to save changes");
    const id = idParam(c, "id");
    const key = c.req.param("key") ?? "";
    await removeAskSlot(c.env, caller(c), id, key);
    return c.body(null, 204);
  });

  app.post(COMMENTS, async (c) => {
    const {
      id,
      artifact,
      who: cw,
      level,
      proof,
    } = await open(c, "comments.write");
    const bodyJson = await jsonOf(c);
    noLegacyPersonAsk(bodyJson);
    await requireHumanAskEnabled(c, cw, bodyJson);
    const raw = NewThreadBodySchema.safeParse(bodyJson);
    if (!raw.success) return bad(raw.error.issues);
    const moderator = modOf(cw, level, artifact);
    const canShare = shareOf(cw, proof);
    mayTarget(raw.data, Boolean(c.var.user));
    peopleByPerson(c, raw.data);
    const humanAsk = humanAskExtras(c, cw, raw.data, moderator);
    const { who, viewer, issued } = await identity(c, id, true, moderator);
    if (!who) throw new ApiError("unauthorized", "Log in to comment");
    const mobile = await mobileRequest(c, raw.data);
    if (
      mobile &&
      (raw.data.pictures?.length || raw.data.sharePeople || humanAsk.ask)
    )
      throw new ApiError("bad_request", "Only text comments can be retried.");
    const shared = await shareMentionedPeople(
      c,
      id,
      c.var.user,
      raw.data.people,
      raw.data.sharePeople,
    );
    const named = raw.data.guestName;
    const w: CommentWho =
      who.kind === "guest" && named !== undefined
        ? { ...who, name: named }
        : who;
    const body =
      humanAsk.ask && raw.data.body === ""
        ? humanAsk.ask.question
        : raw.data.body;
    const user = c.var.user;
    const eligibleForHostedAi =
      !c.var.tokenId && isEligibleForHostedAi(c.env, user);
    const explicitHostedMention = (raw.data.mentions ?? []).some((m) =>
      isHostedAiAgentKey(m.key),
    );
    const bodyHostedMention =
      !humanAsk.ask &&
      !explicitHostedMention &&
      eligibleForHostedAi &&
      raw.data.notifyPageAgent !== false &&
      bodyMentionsHostedAi(body);
    const hostedAiOn =
      eligibleForHostedAi &&
      (explicitHostedMention || bodyHostedMention) &&
      user !== null &&
      (await isHostedAiEnabled(c.env, user, execCtx(c)));
    const canAppendHostedMention =
      (raw.data.mentions?.length ?? 0) + (raw.data.people?.length ?? 0) <
      MENTIONS_MAX;
    const threadBody = {
      ...raw.data,
      body,
      ...humanAsk,
      ...(humanAsk.ask && raw.data.notifyPageAgent === undefined
        ? { notifyPageAgent: false }
        : {}),
      ...(hostedAiOn && bodyHostedMention && canAppendHostedMention
        ? {
            mentions: [
              ...(raw.data.mentions ?? []),
              { key: HOSTED_AI_AGENT_KEY },
            ],
          }
        : {}),
    };
    let written = false;
    let pageAgentHosted = false;
    const t = await addThread(
      c.env,
      artifact,
      w,
      { ...viewer, owner: level === "owner" },
      threadBody,
      {
        moderator,
        canShare,
        mobile,
        written: () => {
          written = true;
        },
        onPageAgent: (agent) => {
          if (isHostedAiAgentKey(agent.key)) pageAgentHosted = true;
        },
        allowUnsharedPeople: interactiveSession(c),
        after: {
          version: artifact.currentVersion,
          ctx: execCtx(c),
          ...(shared.size ? { shared } : {}),
        },
      },
    );
    if (
      written &&
      user &&
      eligibleForHostedAi &&
      (hostedAiOn || pageAgentHosted)
    ) {
      scheduleHostedAiCommentReply({
        env: c.env,
        user,
        caller: requestCaller(c),
        artifactId: id,
        threadId: t.id,
        commentId: t.comments[0]?.id,
        prompt: body,
        exec: execCtx(c),
      });
    }
    return withAnon(issued, c.json(t, 201));
  });

  app.post(REPLIES, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact,
      proof,
    } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const bodyJson = await jsonOf(c);
    noLegacyPersonAsk(bodyJson);
    await requireHumanAskEnabled(c, cw, bodyJson);
    const raw = ReplyBodySchema.safeParse(bodyJson);
    if (!raw.success) return bad(raw.error.issues);
    const moderator = modOf(cw, level, artifact);
    const canShare = shareOf(cw, proof);
    mayTarget(raw.data, Boolean(c.var.user));
    peopleByPerson(c, raw.data);
    const humanAsk = humanAskExtras(c, cw, raw.data, moderator);
    const { who, viewer, issued } = await identity(c, id, true, moderator);
    if (!who) throw new ApiError("unauthorized", "Log in to comment");
    const mobile = await mobileRequest(c, raw.data);
    if (
      mobile &&
      (raw.data.pictures?.length || raw.data.sharePeople || humanAsk.ask)
    )
      throw new ApiError("bad_request", "Only text comments can be retried.");
    const shared = await shareMentionedPeople(
      c,
      id,
      c.var.user,
      raw.data.people,
      raw.data.sharePeople,
    );
    const w: CommentWho =
      who.kind === "guest" && raw.data.guestName !== undefined
        ? { ...who, name: raw.data.guestName }
        : who;
    const body =
      humanAsk.ask && raw.data.body === ""
        ? humanAsk.ask.question
        : raw.data.body;
    const { people, requestCommentId, notify } = raw.data;
    // An unchecked Assistant must stay off even if its name remains in the text.
    const selected =
      notify === undefined || notify.some((m) => isHostedAiAgentKey(m.key));
    const rawMentions = selected
      ? raw.data.mentions
      : raw.data.mentions?.filter((m) => !isHostedAiAgentKey(m.key));
    const user = c.var.user;
    const eligibleForHostedAi =
      selected && !c.var.tokenId && isEligibleForHostedAi(c.env, user);
    const explicitHostedMention = (rawMentions ?? []).some((m) =>
      isHostedAiAgentKey(m.key),
    );
    const bodyHostedMention =
      !humanAsk.ask &&
      !explicitHostedMention &&
      eligibleForHostedAi &&
      bodyMentionsHostedAi(body);
    const hostedAiOn =
      eligibleForHostedAi &&
      user !== null &&
      (await isHostedAiEnabled(c.env, user, execCtx(c))) &&
      (explicitHostedMention ||
        bodyHostedMention ||
        (!humanAsk.ask &&
          (await assistantFollowsThread(c.env, proof, threadId, user.id))));
    const canAppendHostedMention =
      (rawMentions?.length ?? 0) + (people?.length ?? 0) < MENTIONS_MAX;
    const mentions =
      hostedAiOn && bodyHostedMention && canAppendHostedMention
        ? [...(rawMentions ?? []), { key: HOSTED_AI_AGENT_KEY }]
        : rawMentions;
    const seenThrough = new Date().toISOString();
    let written = false;
    const out = await addReply(
      c.env,
      id,
      threadId,
      w,
      viewer,
      body,
      {
        mentions,
        people,
        pictures: raw.data.pictures,
        requestCommentId,
        ...humanAsk,
      },
      {
        moderator,
        canShare,
        mobile,
        written: () => {
          written = true;
        },
        allowUnsharedPeople: interactiveSession(c),
        after: {
          version: artifact.currentVersion,
          ctx: execCtx(c),
          ...(shared.size ? { shared } : {}),
        },
      },
    );
    // A replay must not mark later replies as seen.
    if (written) await readAfterAction(c, id, threadId, seenThrough);
    if (written && hostedAiOn && user) {
      scheduleHostedAiCommentReply({
        env: c.env,
        user,
        caller: requestCaller(c),
        artifactId: id,
        threadId,
        commentId: out.id,
        prompt: body || "Review the pictures attached to this thread reply.",
        exec: execCtx(c),
      });
    }
    return withAnon(issued, c.json(out, 201));
  });

  app.patch(THREAD, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact,
      proof,
    } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const raw = StatusPatch.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    // No mint here: a guest resolves under the identity they commented with.
    const { who: signed, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    let who = signed;
    if (!who) {
      // A guest with no token still resolves, as "Guest" (me false), against
      // the per-IP limit.
      who = {
        kind: "guest",
        short: viewer.short ?? "",
        rate: guestRate(c),
      };
    }
    let changed = false;
    const seenThrough = new Date().toISOString();
    const out = await setStatus(
      c.env,
      proof,
      threadId,
      who,
      { ...viewer, owner: level === "owner" },
      raw.data.status,
      (v) => {
        changed = v;
      },
    );
    if (raw.data.status === "resolved")
      await readAfterAction(c, id, threadId, seenThrough);
    c.header(COMMENT_STATUS_CHANGED_HEADER, changed ? "1" : "0");
    return c.json(out);
  });

  app.patch(COMMENT, async (c) => {
    const { id, who: cw, level, artifact } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const raw = EditBody.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    // An author edits: a guest by the identity they wrote under, never minted here.
    const { who, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    const actor = who ?? guestOf(c, viewer);
    if (!actor)
      throw new ApiError("forbidden", "Only the author can edit a comment");
    const out = await editComment(
      c.env,
      id,
      threadId,
      commentId,
      actor,
      viewer,
      raw.data.body,
    );
    return c.json(out);
  });

  app.post(REACTIONS, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact,
      proof,
    } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const raw = ToggleReactionBodySchema.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    const { who, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    if (who?.kind !== "user")
      throw new ApiError("unauthorized", "Log in to react to comments");
    if (viewer.guest)
      throw new ApiError("forbidden", "Guests cannot react to comments");
    const result = await toggleCommentReaction(
      c.env,
      proof,
      threadId,
      commentId,
      who,
      viewer,
      raw.data.emoji,
    );
    return c.json(result);
  });

  app.delete(ANSWER, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact,
      proof,
    } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    if (!c.var.user) throw new ApiError("not_found", "Not found");
    const { who, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    if (!who || !interactiveSession(c))
      throw new ApiError("forbidden", "Only the person who picked can unsend.");
    return c.json(
      await retractAsk(
        c.env,
        proof,
        threadId,
        commentId,
        who,
        viewer,
        meetsLevel(level, "editor"),
        { version: artifact.currentVersion, ctx: execCtx(c) },
        c.req.query("at"),
      ),
    );
  });

  app.post(ANSWER, async (c) => {
    let opened: Awaited<ReturnType<typeof open>>;
    let preParsed: ReturnType<typeof AnswerBodySchema.safeParse> | undefined;
    try {
      opened = await open(c, "comments.write");
    } catch (e) {
      // #1218: retrying an owner v1 always-on discard (`dont_save`) after the
      // first discard already trashed the draft completes idempotently (200)
      // when D1 already shows `discarded` for this exact commentId, owner, and optionId.
      if (
        !(e instanceof ApiError && e.code === "not_found") ||
        isEmbedRequest(c.req.raw) ||
        c.req.header("x-oa-embed") === "1" ||
        !c.var.user ||
        !interactiveSession(c)
      ) {
        throw e;
      }
      const candId = c.req.param("id") ?? "";
      const candThread = c.req.param("threadId") ?? "";
      const candComment = c.req.param("commentId") ?? "";
      if (!isId(candId) || !isId(candThread) || !isId(candComment)) throw e;
      let parsedBody: ReturnType<typeof AnswerBodySchema.safeParse>;
      try {
        parsedBody = AnswerBodySchema.safeParse(await jsonOf(c));
      } catch {
        throw e;
      }
      if (!parsedBody.success) throw e;
      let candPick: ReturnType<typeof pickOf>;
      try {
        candPick = pickOf(parsedBody.data);
      } catch {
        throw e;
      }
      if (typeof candPick !== "string") throw e;
      const proposal = await findMemoryAlwaysOnProposalByCard(
        c.env,
        candId,
        candThread,
        candComment,
      );
      if (!isDiscardedV1ProposalOption(proposal, c.var.user.id, candPick)) {
        throw e;
      }
      const who = requestCaller(c);
      const proof = await authorizePage(c.env, who, candId, "comments.write", {
        allowDeleted: true,
      }).catch(() => null);
      if (
        !proof ||
        !proof.sealed ||
        proof.artifact.deletedAt == null ||
        proof.artifact.comments !== 1
      ) {
        throw e;
      }
      opened = {
        id: candId,
        who,
        level: proof.level,
        artifact: proof.artifact,
        proof,
      };
      preParsed = parsedBody;
    }
    const { id, who: cw, level, artifact } = opened;
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const raw = preParsed ?? AnswerBodySchema.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    const pick = pickOf(raw.data);
    // Never minted: a guest has no key, so is never one of the people asked
    // (the DO answers 403 after 404, as for a signed-in stranger).
    const { who: signed, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    const who: CommentWho = signed ?? {
      kind: "guest",
      short: viewer.short ?? "",
      rate: guestRate(c),
    };
    const mobile = await mobileRequest(c, raw.data);
    const effect = await prepareAskEffect(
      c.env,
      id,
      threadId,
      commentId,
      pick,
      c.var.user,
      interactiveSession(c),
      execCtx(c),
    );
    const caps = {
      canDecide: meetsLevel(level, "editor"),
      guest: capsReads(capOfCaller(cw)),
    };
    if (mobile && (effect || typeof pick !== "string" || raw.data.assertion))
      throw new ApiError("conflict", "Open the page to answer this ask.");
    // The marker only tightens the existing interactive answer path.
    const notificationApproval = c.req.header("X-OA-Push-Action") === "approve";
    if (
      notificationApproval &&
      (!c.var.user ||
        !apnsConfig(c.env) ||
        !apnsFlagOn(await runtimeFlags(c.env, c.var.user, execCtx(c))))
    )
      throw new ApiError("not_found", "Not found");
    if (
      notificationApproval &&
      (!interactiveSession(c) || typeof pick !== "string" || effect)
    )
      throw new ApiError("conflict", "Open the page to answer this ask.");
    const out = await answerAsk(
      c.env,
      id,
      threadId,
      commentId,
      who,
      viewer,
      pick,
      { version: artifact.currentVersion, ctx: execCtx(c) },
      // #2263: only a browser session can carry a passkey assertion.
      {
        interactive: interactiveSession(c),
        assertion: raw.data.assertion,
        notificationApproval,
        mobile,
      },
      // Page edits require editor rights. answerAsk verifies personal connector ownership separately.
      caps,
      raw.data.reason,
      effect?.beforeCommit,
    );
    return c.json(effect ? { ...out, ...(await effect.result()) } : out);
  });

  // #2381: the asker's own user takes the decision back.
  app.post(ASK_DECIDER, async (c) => {
    const { id, who: cw, level, artifact } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const input = await jsonOf(c);
    const raw = PassAskBodySchema.or(TakeBackBodySchema.strict())
      .or(z.strictObject({ reaskTo: z.string().refine(isId) }))
      .safeParse(input);
    if (!raw.success) return bad(raw.error.issues);
    const { who, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    if (!who)
      throw new ApiError("forbidden", "Only the person who asked can do this");
    if ("reaskTo" in raw.data)
      return c.json(
        await reaskSplit(
          c.env,
          id,
          threadId,
          commentId,
          who,
          viewer,
          raw.data.reaskTo,
          { version: artifact.currentVersion, ctx: execCtx(c) },
        ),
      );
    return c.json(
      "passTo" in raw.data
        ? await passAsk(c.env, id, threadId, commentId, who, viewer, raw.data, {
            version: artifact.currentVersion,
            ctx: execCtx(c),
          })
        : await takeBackAsk(c.env, id, threadId, commentId, who, viewer, {
            version: artifact.currentVersion,
            ctx: execCtx(c),
          }),
    );
  });

  // #2511: the asker withdraws its ask before any decision.
  app.post(WITHDRAW, async (c) => {
    const { id, who: cw, level, artifact } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const raw = WithdrawBodySchema.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    const { who, viewer } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    if (!who)
      throw new ApiError("forbidden", "Only the person who asked can do this");
    return c.json(
      await withdrawAsk(
        c.env,
        id,
        threadId,
        commentId,
        who,
        viewer,
        raw.data.replacedBy,
      ),
    );
  });

  // #2263: the WebAuthn challenge for a pick on a confirm ask.
  app.post(ANSWER_CHALLENGE, async (c) => {
    const { id, who: cw, level, artifact } = await open(c, "comments.write");
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const raw = ChallengeBodySchema.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    const { who: signed } = await identity(
      c,
      id,
      false,
      modOf(cw, level, artifact),
    );
    // A guest is never asked: the same 403 the answer gives.
    if (!signed)
      throw new ApiError("forbidden", "Only the people asked can answer");
    return c.json(
      await answerChallenge(
        c.env,
        id,
        threadId,
        commentId,
        signed,
        raw.data.optionId,
        interactiveSession(c),
      ),
    );
  });

  // #3376: owners and editors see all agents on the page; a member who can
  // comment sees only their own agents; guests, outside members and read-only
  // viewers see none.
  app.get(AGENTS, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact,
      proof,
    } = await open(c, "comments.read");
    const user = c.var.user;
    const includeHostedAi =
      isEligibleForHostedAi(c.env, user) &&
      (await isHostedAiEnabled(c.env, user, execCtx(c)));
    if (modOf(cw, level, artifact)) {
      return c.json(
        await artifactAgents(
          c.env,
          id,
          user?.id ?? null,
          user ? isGuestRole(user.role) : true,
          { includeHostedAi },
        ),
      );
    }
    if (
      !user ||
      isGuestRole(user.role) ||
      // The full ctx: the merged grant and inherited comment access, never
      // the bare canCtx (which reads as "no Viewer grant" and fails open).
      !can(level, "comments.write", accessCtx(cw, proof))
    )
      return c.json([]);
    return c.json(
      await artifactAgents(c.env, id, user.id, false, {
        ownOnly: true,
        includeHostedAi,
      }),
    );
  });

  // #2770, #3376: who can be @mentioned: any member who can comment on the page
  // may search readers of the page. Guests and outside members name no one.
  app.post(`${ART}/mention-candidates`, async (c) => {
    const {
      id,
      who: cw,
      level,
      artifact,
      proof,
    } = await open(c, "comments.write");
    const user = c.var.user;
    if (!user || isGuestUser(user)) return c.json({ items: [] });
    const { viewer } = await identity(c, id, false, modOf(cw, level, artifact));
    const raw = MentionCandidatesBodySchema.safeParse(await jsonOf(c));
    if (!raw.success) return bad(raw.error.issues);
    const pass = raw.data.passFor;
    let passWithin: string[] | undefined;
    let onAsk: PassGroup | undefined;
    if (pass) {
      if (
        !viewer.interactive ||
        !viewer.moderator ||
        viewer.guest ||
        viewer.capped
      )
        return c.json({ items: [] });
      const result = await listThread(
        c.env,
        id,
        viewer,
        pass.threadId,
        pass.commentId,
        { withPassMembers: pass.rows },
      );
      const ask = result.threads[0]?.comments.find(
        (row) => row.id === pass.commentId,
      )?.ask;
      if (!ask?.canPass && !ask?.canReask) return c.json({ items: [] });
      if (pass.rows) {
        if (!ask.canPass || !result.passMembers) return c.json({ items: [] });
        onAsk = result.passMembers;
      }
      passWithin = ask.passWithin;
    }
    return c.json(
      await mentionCandidates(
        c.env,
        id,
        user,
        viewer,
        raw.data.q,
        undefined,
        pass?.threadId ?? raw.data.threadId,
        pass
          ? {
              within: passWithin,
              onAsk: onAsk && { ...onAsk, access: proof },
            }
          : undefined,
        raw.data.decidersOnly,
      ),
    );
  });

  // #2035: stop replies in a thread reaching one agent (DELETE), or undo (PUT).
  // The agent's own person or the artifact's owner; the service enforces it.
  for (const [method, removed] of [
    ["delete", true],
    ["put", false],
  ] as const)
    app[method](THREAD_AGENT, async (c) => {
      const { id, who: cw, level, artifact } = await open(c, "comments.write");
      const threadId = idParam(c, "threadId");
      const key = c.req.param("key") ?? "";
      if (!COMMENT_KEY_RE.test(key))
        throw new ApiError("bad_request", "Invalid key");
      const { viewer } = await identity(
        c,
        id,
        false,
        modOf(cw, level, artifact),
      );
      await setThreadAgent(
        c.env,
        id,
        threadId,
        key,
        { ...viewer, owner: level === "owner" },
        removed,
        execCtx(c),
      );
      return c.body(null, 204);
    });

  app.delete(COMMENT, async (c) => {
    const guestShare = capOfCaller(caller(c)) === "guest";
    const {
      id,
      who: callerWho,
      level,
      artifact,
    } = await open(c, guestShare ? "comments.write" : "comments.read", true);
    const threadId = idParam(c, "threadId");
    const commentId = idParam(c, "commentId");
    const { who, viewer } = await identity(c, id, false);
    const actor = who ?? guestOf(c, viewer);
    const moderator = modOf(callerWho, level, artifact);
    await deleteComment(
      c.env,
      id,
      threadId,
      commentId,
      actor,
      moderator,
      guestShare,
    );
    return c.body(null, 204);
  });
}

/** The request's execution context, when the runtime has one (tests may not). */
const execCtx = (
  c: Context<AppEnv>,
): Pick<ExecutionContext, "waitUntil"> | undefined => {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
};

/**
 * #2770: people are @mentioned by a person in a browser only. A token, an
 * agent or a grant carrying `people` is a 400, so no agent can fill someone's
 * Needs you.
 */
function peopleByPerson(
  c: Context<AppEnv>,
  b: { people?: unknown[]; sharePeople?: string },
): void {
  if (
    ((b.people?.length ?? 0) > 0 || b.sharePeople !== undefined) &&
    !interactiveSession(c)
  )
    throw new ApiError(
      "bad_request",
      "people can only be mentioned from the web app, not with a token or an agent",
    );
}

/**
 * #3376 part 2 / #3565: grant share access to mentioned inside members who
 * cannot read the artifact yet. Enforces the artifact's "share" permission,
 * never downgrades anyone who can already read it, and returns the user ids
 * newly granted access mapped to their granted role so invited recipients
 * receive the single combined share-and-mention email.
 */
async function shareMentionedPeople(
  c: Context<AppEnv>,
  artifactId: string,
  user: AppEnv["Variables"]["user"],
  people: readonly string[] | undefined,
  role: "commenter" | "viewer" | undefined,
): Promise<Map<string, "commenter" | "viewer">> {
  const shared = new Map<string, "commenter" | "viewer">();
  if (!role || !people?.length) return shared;
  if (!user)
    throw new ApiError("forbidden", "Only signed-in members can share");
  await authorize(c.env, callerOf(user), artifactId, "share");
  for (const uid of new Set(people)) {
    const target = isId(uid) ? await getUser(c.env, uid) : null;
    if (
      !target ||
      (target.status ?? "active") !== "active" ||
      isOutsideUser(c.env, target)
    )
      continue;
    if (await accessLevel(c.env, callerOf(target), artifactId)) continue;
    await putShare(
      c.env,
      user,
      artifactId,
      { email: target.email, role },
      execCtx(c),
    );
    shared.set(target.id, role);
  }
  return shared;
}

/** 403 forbidden for mentions from signed-out callers; member/role rules run in resolveExtras. */
function mayTarget(
  b: { mentions?: unknown[]; people?: unknown[] },
  signedIn: boolean,
): void {
  if ((b.mentions?.length ?? 0) + (b.people?.length ?? 0) > 0 && !signedIn)
    throw new ApiError("forbidden", "Only signed-in members can mention");
}

/** Whether the caller's level may delete anyone's comment. */
const modOf = (
  who: ReturnType<typeof caller>,
  level: AccessLevel,
  artifact: ArtifactRow,
): boolean => can(level, "comments.moderate", canCtx(who, artifact));

/** Whether the caller's level may share the artifact. */
const shareOf = (who: ReturnType<typeof caller>, access: Access): boolean =>
  can(access.level, "share", accessCtx(who, access));

/** The per-IP rate key of a signed-out write; the same refusal as identity() without one. */
function guestRate(c: Context<AppEnv>): string {
  const key = ipKey(c.req.header("cf-connecting-ip") ?? "");
  if (!key)
    throw new ApiError("rate_limited", "Anonymous access is unavailable");
  return `ip:${key}`;
}

/**
 * A guest who only reads back (no mint): as an author for edit and delete.
 * Null without a token. Carries the per-IP rate key, so the write counts.
 */
function guestOf(c: Context<AppEnv>, viewer: CommentViewer): CommentWho | null {
  return viewer.short === null
    ? null
    : { kind: "guest", short: viewer.short, rate: guestRate(c) };
}
