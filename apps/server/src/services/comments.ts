import { Buffer } from "node:buffer";
import {
  AI_CONNECTORS_FLAG,
  AI_TOOL_SEARCH_FLAG,
  type Anchor,
  type ArtifactAgent,
  ASK_PASSES_MAX,
  ASK_TO_MAX,
  type AskInput,
  AskInputSchema,
  type AskOption,
  type AssistantIdentity,
  anchorInputSchema,
  askPictureSummary,
  type BusAddress,
  BusAddressSchema,
  COMMENTS_FREEHAND_DRAWINGS_FLAG,
  type Comment,
  type CommentAuthor,
  type CommentList,
  type CommentMention,
  type CommentPicture,
  type CommentPictureRef,
  type CompactAnswer,
  type CompactCommentList,
  type CompactMention,
  DRAWING_LIMITS,
  drawingPayloadBytes,
  HELD_LAPSE_MS,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  HOSTED_AI_IDENTITY_NAMESPACE,
  isId,
  type KeyRef,
  MENTIONS_MAX,
  type MemoryProposalMeta,
  type MentionDelivery,
  type PageAgent,
  type PassAskBody,
  R,
  type ReplacesRef,
  type CommentThread as Thread,
  type ThreadAgent,
  type WorkerPlanEnv,
} from "@oa/shared";
import * as Y from "yjs";
import type { Approval } from "../ai/assistant-agent.js";
import { assistant } from "../ai/assistant-stub.js";
import {
  refreshBrokerConnectorTokens,
  TRANSIENT_BROKER_REFRESH_MESSAGE,
} from "../ai/connector-broker.js";
import { isEligibleForHostedAi } from "../ai/eligibility.js";
import {
  hostedAiAgentAttr,
  hostedAiParticipantKey,
  hostedAiRosterEntry,
  isHostedAiAgentKey,
  isHostedAiEnabled,
  isHostedAiIdentity,
  isHostedAiParticipantKey,
} from "../ai/identity.js";
import {
  getAssistantDefaultModel,
  isFrontierModelsEnabled,
} from "../ai/model-policy.js";
import {
  getAssistantIdentitiesForUsers,
  getAssistantIdentity,
  isAssistantPersonalizationEnabled,
} from "../ai/personalization.js";
import { canConnect } from "../auth/agents.js";
import {
  type ArtifactRow,
  accessLevel,
  type Caller,
  callerOf,
  meetsLevel,
} from "../auth/authz.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { installCache } from "../install-cache.js";
import { logError, logInfo, logWarn } from "../log.js";
import {
  storeCall as call,
  decisionSubscriptionsEnabled,
  designBoardInVersion,
  editAssistantCommentInStore,
  markThreadInboxItemsDone,
  matchesLiveQuote,
  type PageProof,
  pageOf,
  pagePublisher,
  type RequestCaller,
  readActorMovePreviews,
  readableTitles,
  readCommentThreads,
  readLinkedAgentOverrideRow,
  recheck,
  releaseAskAnswerLock,
  reserveAskAnswerLock,
  resolveLiveQuote,
  resolveVersionDocQuote,
  retractAskPick,
  setThreadStatus,
  withdrawReviewedAsk,
} from "../page-reads/index.js";
import {
  askDeleteError,
  bodyOk,
  type HeldAgent,
  hasDecisionPick,
  type LatestActivity,
  mayExtendAnswer,
  type NewExtras,
  type ParticipantRow,
  type PassLabel,
  type StoredActor,
  type StoredAgent,
  type StoredAsk,
  type StoredComment,
  type StoredFace,
  type StoredIdentity,
  type StoredList,
  type StoredParticipant,
  type StoredParty,
  type StoredPick,
  type StoredTarget,
  type StoredThread,
  signoffState,
} from "../runtime/comments-store.js";
import { type MobileRequest, runtimeStub } from "../runtime/do.js";
import {
  agentFace,
  agentOwnedBy,
  type FaceViewer,
  forLine,
  linkedFields,
  type NameClashes,
  nameClashes,
  partyIdentityFace,
  plainAgentName,
  productOf,
  shownName,
} from "./agent-display.js";
import {
  currentAgentFaces,
  currentRoleFacesFor,
  NAMES_OWNERS_MAX,
  NAMES_TTL_MS,
  ownerScopedKey,
  resetAgentFaceCache,
} from "./agent-faces.js";
import {
  agentRequestsOn,
  decide,
  heldAfterEdit,
  onlyAnswers,
  recordHolds,
  recordListed,
} from "./agent-requests.js";
import { type AgentAttr, viaKey } from "./agent-usage.js";
import { noteMemberFirst } from "./analytics.js";
import {
  assertSlotAvailable,
  insertOwnAskSlot,
  invalidateAskSlotsCache,
} from "./ask-slots-cache.js";
import { ownAgentId, waitingAgents, waitingSince } from "./ask-waiting.js";
import {
  addresseeOf,
  addressees,
  askInfo,
  askRows,
  holdsRow,
  indexAnswered,
  indexAsk,
  indexDeleted,
  indexStatus,
  indexTakenBack,
  indexWeighed,
  latestPicks,
  reconcileAsks,
} from "./asks.js";
import { askApproveAudit, audit, userActor } from "./audit.js";
import {
  type AgentFaceRow,
  agentFacesOf,
  agentIdentityOf,
  agentsBusyOn,
  type BusyLookupResult,
  busHub,
  type RoleFaceRow,
  roleAskOwnerFor,
  roleFacesOf,
  roleHolderFor,
} from "./bus.js";
import {
  type AskerAddress,
  agentKey,
  agentRoster,
  type CommentNoticeKind,
  type DeliveryState,
  notifyAgent,
  notifyAskPassed,
  notifyAskPick,
  observedAway,
  type RosterAgent,
  roleIdFromKey,
  roleKey,
  shortMachine,
  storedAgent,
  storedFace,
  viewerRosterAgents,
} from "./comment-agents.js";
import {
  verifyQuote,
  versionEntryHash,
  versionFormat,
} from "./comment-anchor.js";
import { emailCommentRecipients } from "./comment-email.js";
import {
  bindPictures,
  claimPictures,
  deleteCommentPictures,
  picturesOf,
  releasePictures,
} from "./comment-pictures.js";
import {
  isTyped,
  maskBody,
  matchesAsker,
  personalPick,
} from "./comment-provenance.js";
import {
  hasAgentReaction,
  reactionsView,
  reactionUserIds,
} from "./comment-reactions.js";
import {
  COMMENTS_MAX_REPLIES,
  type CommentStatus,
  cleanGuestName,
  GUEST_EDIT_MS,
} from "./comment-rules.js";
import { isDesignHtmlArtboardsEnabled } from "./design-enabled.js";
import { addressKey, inBackground, notifyCommented } from "./follows.js";
import {
  forgetCommentItems,
  recordCommentItems,
  recordDecisionItems,
  refreshCommentItems,
} from "./inbox-items.js";
import { mutedSet } from "./inbox-mutes.js";
import {
  isGuestMember,
  isGuestUser,
  isOutsideMember,
  isOutsideUser,
  MentionGate,
  OWN_AGENTS_ONLY,
  TOO_MANY_MENTIONS,
  takeSiblingMention,
} from "./mention-guards.js";
import { markWelcomeTouched, noteCommented } from "./onboarding.js";
import {
  mentionedKey,
  mentionRepliedKey,
  noteAskAnswered,
  noteFirstComment,
  noteMentioned,
  noteMentionReplied,
  pendingFirst,
} from "./onboarding-firsts.js";
import {
  eligibleDecider,
  type PassGroup,
  passGroup,
  passNames,
  passRoster,
} from "./pass-roster.js";
import { getUser, shownEffectiveName } from "./users.js";

// Comments on any artifact (#682): the service the REST routes call, and the
// MCP tools after them. Storage is the artifact's DO (runtime/comments-store);
// this layer verifies anchors, builds authors and shows names the way
// agent-display.ts allows. Authorization (who may open, comment, moderate) is
// the caller's: the route, from the policy table and `can`.

/** Who is acting: a signed-in person (maybe through an agent) or a signed-out guest. */
export type CommentWho =
  | {
      kind: "user";
      id: string;
      agent?: AgentAttr | null;
      /**
       * #1797: the request authenticated with a browser session (never a PAT,
       * a grant or MCP). The route sets it from the credential kind, never
       * from the body or from a missing agent.
       */
      typed?: boolean;
    }
  | {
      kind: "guest";
      /** The per-artifact anonymous id (anon-id.ts short). */
      short: string;
      /** The rate-limit key: "ip:{key}". */
      rate: string;
      name?: string;
    };

/** Who is looking, for `me` and the privacy of agent labels. Guests without an id are `null`. */
export type CommentViewer = {
  userId: string | null;
  short: string | null;
  /** The viewer's level may delete anyone's comment (owner, manager, editor). */
  moderator?: boolean;
  /** #2035: the viewer owns the artifact (may remove any agent from a thread). */
  owner?: boolean;
  /** Signed out, or a guest-role member: sees "<person>'s agent", never a bus name (#1822). */
  guest?: boolean;
  /**
   * A guest or restricted cap (capsReads): not a full member for what reaches
   * an agent without an @ (#1900, #1968). The billing "plan" cap does not set
   * it. Signed-out visitors are `guest`.
   */
  capped?: boolean;
  /** #2080: signed out where only signed-in people may comment: no edit or delete. */
  readOnly?: boolean;
  /**
   * #2224: the viewer is an agent (an MCP caller) with this connection; absent
   * for a person. Only the agent that posted the Ask can get `answer.yes`.
   */
  agent?: AgentAttr | null;
  /**
   * #2511: the request's own caller (its cap included), for the checks that
   * reach another artifact. Absent (a test, a job): the user's own, as loaded,
   * for those checks; a replaced card's title is then never shown (page-reads:
   * a title needs the request's caller).
   */
  caller?: RequestCaller;
  /**
   * #2577: the request is a person's own interactive browser session
   * (routes: `interactiveSession(c)`; never a PAT, a grant or MCP, whoever
   * holds it). Only the route sets it; the MCP tools never do. Request facts
   * (`requestFacts`) are for such a viewer alone.
   */
  interactive?: boolean;
};

export { maskBody } from "./comment-provenance.js";

/** #2224: the viewer may take an answer on this ask as its yes: not an agent, or the agent that posted it. */
const askedByViewer = (c: StoredComment, viewer: CommentViewer): boolean => {
  if (viewer.agent === undefined) return true;
  const mine = c.author.kind === "user" ? c.author.agent : undefined;
  return matchesAsker(mine, viewer.agent);
};

/** Anonymous, guest-role, or capped to guest or restricted: never wakes an agent without an @. */
const outsider = (v: CommentViewer): boolean =>
  v.guest === true || v.capped === true;

const faceViewer = (v: CommentViewer, hostedInstall?: boolean): FaceViewer => ({
  userId: v.userId,
  guest: v.guest === true || v.userId === null,
  outsider: outsider(v) || v.userId === null,
  ...(hostedInstall !== undefined ? { hostedInstall } : {}),
});

const rateKeyOf = (w: CommentWho): string =>
  w.kind === "user" ? `u:${w.id}` : w.rate;

const actorOf = (w: CommentWho, author?: StoredParticipant): StoredActor =>
  w.kind === "user"
    ? {
        kind: "user",
        ref: w.id,
        ...(w.typed === true && !w.agent ? { typed: true as const } : {}),
        ...(w.agent
          ? {
              agent: {
                name: w.agent.name,
                via: w.agent.via ? viaKey(w.agent.via) : null,
                ...(w.agent.hosted ? { hosted: true as const } : {}),
                ...(w.agent.model ? { model: w.agent.model } : {}),
                // Only the server sets this, from a proof it checked (#1822).
                ...(w.agent.identity
                  ? {
                      identity: {
                        identityId: w.agent.identity.identityId,
                        name: w.agent.identity.name,
                        kind: w.agent.identity.kind,
                        namespace: w.agent.identity.namespace,
                        ...(author && roleIdFromKey(author.key)
                          ? { roleName: author.name }
                          : {}),
                      },
                    }
                  : {}),
              },
            }
          : {}),
      }
    : { kind: "guest", ref: w.short, name: cleanGuestName(w.name) };

/**
 * #6108: Snapshots the owner's current personalized Assistant handle and avatar
 * mark onto `StoredActor.agent.personalization` at write time when
 * `ai.assistant_personalization` is enabled for the owner, keeping canonical
 * `agent.name` / `identity` unchanged so historical authorship never mutates
 * on later renames or avatar switches while flag-off still masks cleanly.
 */
async function actorOfWithPersonalization(
  env: Env,
  w: CommentWho,
  author?: StoredParticipant,
): Promise<StoredActor> {
  const actor = actorOf(w, author);
  if (
    actor.kind !== "user" ||
    !actor.agent ||
    !(actor.agent.hosted === true || isHostedAiIdentity(actor.agent.identity))
  ) {
    return actor;
  }
  const owner = await getUser(env, actor.ref);
  if (!owner || !(await isAssistantPersonalizationEnabled(env, owner))) {
    return actor;
  }
  const id = await getAssistantIdentity(env, actor.ref);
  actor.agent.personalization = {
    handle: id.handle,
    avatar:
      id.avatar.kind === "animal"
        ? {
            kind: "animal",
            animal: id.avatar.animal,
            color: id.avatar.color,
          }
        : id.avatar.kind === "upload"
          ? { kind: "upload", version: id.avatar.version }
          : { kind: "default" },
  };
  return actor;
}

const stub = (env: Env, artifactId: string) => runtimeStub(env, artifactId);

/** 400 invalid_body: empty after trim, or over 2,000 characters. */
export function checkBody(body: unknown, allowEmpty = false): string {
  // #2508: a comment with pictures may have no text.
  if (allowEmpty && typeof body === "string" && body.trim() === "") return "";
  if (!bodyOk(body))
    throw new ApiError(
      "invalid_body",
      "A comment is 1 to 2,000 characters after trimming",
    );
  return body.trim();
}

/** Fail-closed evaluation of Quonfig `comments.freehand_drawings` (#1468). */
export const isFreehandDrawingsEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (
    await runtimeFlags(env, flagUserOf(caller), ctx, {
      allowStale: false,
      only: [COMMENTS_FREEHAND_DRAWINGS_FLAG],
    })
  )[COMMENTS_FREEHAND_DRAWINGS_FLAG] === true;

/** What verification produced: the anchor to store and the version it names. */
export type CheckedAnchor = { anchor: Anchor; version: number };

/**
 * An anchor as posted, checked: its schema (400 invalid_anchor), the version
 * it names (missing means current; a version that does not exist is 422
 * anchor_not_in_version) and, for a text anchor on an html version, the quote.
 * A quote the stored html shows keeps its context (re-derived when only it is
 * off). A quote it does not show (text the page's script renders, or an entry
 * too big to parse) is accepted with the live page's prefix and suffix, cut
 * to CONTEXT_CHARS each side, and no block hint: the context is as unchecked
 * as the quote, and the client resolver needs it to place a short quote
 * (#1735). Other formats get the schema check only.
 */
export async function checkAnchor(
  env: Pick<Env, "DB" | "FILES"> & WorkerPlanEnv,
  a: Pick<ArtifactRow, "id" | "format" | "currentVersion"> & { doc?: number },
  raw: unknown,
  /** Runs before the version's file is read: the caller's rate limit, so a refused quote still counts. */
  beforeVerify?: () => Promise<void>,
  /** #4540: whether this caller has `design.html_artboards`; artboard pins fail closed without it. */
  artboardPins?: () => Promise<boolean>,
  request?: RequestCaller,
  /** #1468: whether this caller has `comments.freehand_drawings`; drawings fail closed without it. */
  freehandDrawings?: () => Promise<boolean>,
): Promise<CheckedAnchor> {
  const p = anchorInputSchema.safeParse(raw);
  if (!p.success)
    throw new ApiError("invalid_anchor", "Invalid anchor", p.error.issues);
  const input = p.data;
  const positions: Uint8Array[] = [];
  if (input.kind === "text" && input.yjs) {
    if (a.doc !== 1)
      throw new ApiError(
        "invalid_anchor",
        "Yjs anchors are available on docs only",
      );

    for (const value of [input.yjs.from, input.yjs.to]) {
      try {
        const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
        const position = Y.decodeRelativePosition(bytes);
        if (position.tname !== null) throw new Error("Named root");
        positions.push(bytes);
        const encoded = Y.encodeRelativePosition(position);
        if (
          encoded.length !== bytes.length ||
          encoded.some((v, i) => v !== bytes[i])
        )
          throw new Error("Non-canonical relative position");
      } catch {
        throw new ApiError("invalid_anchor", "Invalid Yjs relative position");
      }
    }
  }
  const current = Math.max(1, a.currentVersion);
  if (input.kind === "note") {
    // #4232: a tracked slide edit names its suggestion, slide and element, on a slides page only.
    if (
      input.slideEdit &&
      (!input.suggestionId ||
        !input.slideId ||
        !input.elementId ||
        (await versionFormat(env, a.id, current)) !== "slides")
    ) {
      throw new ApiError(
        "invalid_anchor",
        "A slide edit needs a slides page, a suggestionId, a slideId and an elementId",
        [{ path: ["slideEdit"], message: "Not a slide suggestion" }],
      );
    }
    return { anchor: input, version: current };
  }
  const version = input.version ?? current;
  if (input.kind === "pin" || input.kind === "drawing") {
    if (input.kind === "drawing" && (await freehandDrawings?.()) !== true)
      throw new ApiError("invalid_anchor", "Drawing comments are not enabled", [
        { path: ["kind"], message: "Drawing comments are not enabled" },
      ]);
    const format = await versionFormat(env, a.id, version);
    if (format === null)
      throw new ApiError(
        "anchor_not_in_version",
        "That version does not exist",
      );
    let boardPin = false;
    if (input.kind === "drawing") {
      if (format !== "image" && format !== "pdf")
        throw new ApiError(
          "invalid_anchor",
          "Drawings are only available on images and PDFs",
          [
            {
              path: ["kind"],
              message: "Drawings are only available on images and PDFs",
            },
          ],
        );
      if (format === "pdf" && input.page === undefined)
        throw new ApiError(
          "invalid_anchor",
          "PDF drawing anchors require a page number",
          [
            {
              path: ["page"],
              message: "Page number is required for PDF drawings",
            },
          ],
        );
      if (format === "image" && input.page !== undefined)
        throw new ApiError(
          "invalid_anchor",
          "Image drawing anchors cannot include a page number",
          [
            {
              path: ["page"],
              message: "Page number is not allowed on image drawings",
            },
          ],
        );
    } else {
      // v1 pins are for images and pdf; on html the hash is a free channel into the frame.
      if (format === "slides")
        throw new ApiError(
          "invalid_anchor",
          "Slides support whole-deck notes only.",
        );
      // #4540: a Design page takes artboard pins, behind design.html_artboards.
      boardPin =
        input.artboardId !== undefined &&
        format === "design" &&
        (await artboardPins?.()) === true;
      if (!boardPin && (format === "html" || format === "design"))
        throw new ApiError("invalid_anchor", "Pins are not available on html", [
          { path: ["kind"], message: "Pins are not available on html" },
        ]);
      if (!boardPin && input.artboardId !== undefined)
        throw new ApiError(
          "invalid_anchor",
          "Artboard pins are for Design pages",
          [{ path: ["artboardId"], message: "Not a Design page" }],
        );
    }
    // Rate limit first: the hash may cost an R2 read (a pre-digest version).
    await beforeVerify?.();
    if (input.kind === "pin" && boardPin && input.artboardId !== undefined) {
      if (!(await designBoardInVersion(env, a.id, version, input.artboardId)))
        throw new ApiError(
          "anchor_not_in_version",
          "That version has no such artboard",
          [
            {
              path: ["artboardId"],
              message: "Not an artboard in that version",
            },
          ],
        );
      // The board is the anchor: a Design edit changes the source, not the pin's place.
      const { page: _page, ...pin } = input;
      return { anchor: { ...pin, version, contentHash: null }, version };
    }
    // The server stamps the hash from the version's own bytes: a client's value is ignored.
    const entry = await versionEntryHash(env, a.id, version);
    if (entry === null)
      throw new ApiError(
        "anchor_not_in_version",
        "That version has no entry file",
      );
    const stamped: Anchor = { ...input, version, contentHash: entry.hash };
    if (
      stamped.kind === "drawing" &&
      drawingPayloadBytes(stamped) > DRAWING_LIMITS.maxBytes
    )
      throw new ApiError(
        "invalid_anchor",
        `Drawing anchor exceeds ${DRAWING_LIMITS.maxBytes} bytes`,
      );
    return { anchor: stamped, version };
  }
  await beforeVerify?.();
  if (
    input.yjs &&
    (!request ||
      !(await matchesLiveQuote(
        env as Env,
        request,
        a.id,
        positions[0]!,
        positions[1]!,
        input.exact,
      )))
  )
    throw new ApiError("invalid_anchor", "Live quote unavailable or changed");
  const found = await verifyQuote(env, a.id, version, input);
  let docResolved:
    | {
        exact: string;
        prefix: string;
        suffix: string;
        yjs?: { from: string; to: string };
      }
    | undefined;
  if (a.doc === 1 && !input.yjs) {
    if (version < current) {
      const pinned = request
        ? await resolveVersionDocQuote(
            env as Env,
            request,
            a.id,
            version,
            input.exact,
            input.prefix,
            input.suffix,
          )
        : null;
      if (pinned?.status !== "found")
        throw new ApiError(
          "invalid_anchor",
          "Live quote unavailable or changed",
        );
      docResolved = {
        exact: pinned.exact,
        prefix: pinned.prefix,
        suffix: pinned.suffix,
      };
    } else {
      const resolved = request
        ? await resolveLiveQuote(
            env as Env,
            request,
            a.id,
            input.exact,
            input.prefix,
            input.suffix,
          )
        : null;
      if (!resolved)
        throw new ApiError(
          "invalid_anchor",
          "Live quote unavailable or changed",
        );
      docResolved = resolved;
    }
  }
  // An html page's own code receives the anchor in the frame: its free-text
  // block hint is never stored.
  const { block: kept, ...rest } = input;
  return {
    anchor: {
      ...rest,
      ...(found === null && kept ? { block: kept } : {}),
      version,
      ...(found ?? {}),
      ...(docResolved ?? {}),
    },
    version,
  };
}

// ------------------------------------------------------------------- views

type UserLite = {
  invited?: boolean;
  unnamedInvite?: boolean;
  handle?: string;
  id: string;
  name: string | null;
  email: string;
};

export async function usersById(
  env: Env,
  ids: Iterable<string>,
): Promise<Map<string, UserLite>> {
  const list = [...new Set(ids)];
  const out = new Map<string, UserLite>();
  // D1 binds at most 100 parameters.
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50);
    const { results } = await env.DB.prepare(
      `select id, email, name, handle, display_name as displayName, (invited_at is not null and last_seen_at is null) as invited from users where id in (${part.map(() => "?").join(",")})`,
    )
      .bind(...part)
      .all<{
        id: string;
        email: string;
        name: string;
        displayName: string | null;
        handle: string | null;
        invited: number;
      }>();
    for (const r of results) {
      const invited = !!r.invited;
      const name = shownEffectiveName(r);
      out.set(r.id, {
        id: r.id,
        email: r.email,
        name,
        ...(invited ? { invited: true } : {}),
        unnamedInvite: invited && name === r.email,
        ...(r.handle ? { handle: r.handle } : {}),
      });
    }
  }
  return out;
}

/** What a view reads from: the users it names and who shares a name (#1822), once per call. */
type Ctx = {
  users: Map<string, UserLite>;
  clash: NameClashes;
  /** #1889: identity id to the agent's current bus name, from its owner's hub; a miss keeps the stored name. */
  names: Map<string, string>;
  /** #3132: holding intervals by identity, with the current holder of each moved role. */
  roles: Map<string, NonNullable<AgentFaceRow["intervals"]>>;
  /** #3335: `${owner}\n${roleId}` to the role's current name and holder, from its owner's hub. */
  roleFaces: Map<string, RoleFaceRow>;
  /** #5687: the `${owner}\n${roleId}` pairs no hub answered for. */
  roleMisses: Set<string>;
  /** Whether this install runs in hosted SaaS mode (`env.HOSTED === "1"`). */
  hosted?: boolean;
  /** #6108: per-owner personalized assistant identity when ai.assistant_personalization is on for the viewer. */
  assistantIdentities: Map<string, AssistantIdentity>;
  /** #6108: true only when ai.assistant_personalization is enabled for this non-outsider viewer. */
  personalizationEnabled: boolean;
};

const intervalAt = (
  identityId: string | undefined,
  at: string | null | undefined,
  ctx: Pick<Ctx, "roles">,
) => {
  if (!identityId) return undefined;
  const parsed = at ? Date.parse(at) : Number.NaN;
  const time = Number.isFinite(parsed) ? parsed : Date.now();
  return ctx.roles
    .get(identityId)
    ?.find((r) => r.since <= time && (r.until === null || time < r.until));
};

const roleFaceOf = (
  p: { key?: string; owner?: string },
  ctx: Pick<Ctx, "roleFaces">,
): RoleFaceRow | undefined => {
  const roleId = p.key ? roleIdFromKey(p.key) : undefined;
  if (!roleId || !p.owner) return undefined;
  return ctx.roleFaces.get(`${p.owner}\n${roleId}`);
};

/**
 * #3132: an agent shown as its role on a page: `name` is the role, and
 * `session` the session's own name for the small print. Only for a viewer
 * who may see who the agent is (never a guest other than its owner, never
 * an outsider); otherwise the author as it was.
 */
const withRole = (
  author: CommentAuthor,
  identityId: string | undefined,
  owner: string | undefined,
  viewer: CommentViewer,
  ctx: Ctx,
  at?: string | null,
): CommentAuthor => {
  if (!identityId || outsider(viewer) || viewer.userId === null) return author;
  if (faceViewer(viewer).guest && viewer.userId !== owner) return author;
  const interval = intervalAt(identityId, at, ctx);
  if (!interval) return author;
  const role = {
    name: interval.role,
    ...(viewer.userId === owner &&
      interval.machine && {
        machine: shortMachine(interval.machine) ?? undefined,
      }),
    ...(viewer.userId === owner &&
      interval.holder &&
      interval.holderMachine && {
        holderMachine: shortMachine(interval.holderMachine) ?? undefined,
      }),
    ...(interval.holder &&
      interval.holderKind && { holderProduct: productOf(interval.holderKind) }),
    ...(interval.holder && { holder: interval.holder }),
  };
  return { ...author, name: role.name, session: author.name, role };
};

/** A party's name today: its role's current name, its linked agent's current bus name, else the one stored with it. */
const currentName = (
  p: {
    key?: string;
    owner?: string;
    name: string;
    identity?: { identityId: string };
  },
  ctx: Pick<Ctx, "names" | "roleFaces" | "assistantIdentities">,
): string => {
  if (
    isHostedAiIdentity(p.identity) ||
    (p.key !== undefined && isHostedAiParticipantKey(p.key))
  ) {
    return (
      (p.owner ? ctx.assistantIdentities.get(p.owner)?.handle : null) ??
      HOSTED_AI_AGENT_NAME
    );
  }
  const rf = roleFaceOf(p, ctx);
  if (rf) return rf.name;
  return p.identity ? (ctx.names.get(p.identity.identityId) ?? p.name) : p.name;
};

/**
 * #6108: Resolves author-time Assistant personalization for a stored comment/ask
 * actor. Returns null whenever personalization is OFF for the viewer (flag off
 * or guest/outsider) or when the comment was authored without personalization.
 * For uploaded avatars, falls back gracefully to default if the historical
 * R2 object was deleted or replaced by a newer version.
 */
const historicalAssistantIdentity = (
  a: StoredActor,
  ctx: Ctx,
): AssistantIdentity | null => {
  if (!ctx.personalizationEnabled) return null;
  if (
    a.kind !== "user" ||
    !a.agent ||
    !(a.agent.hosted === true || isHostedAiIdentity(a.agent.identity))
  ) {
    return null;
  }
  const snap = a.agent.personalization;
  if (!snap) return null;
  let avatar: AssistantIdentity["avatar"] = { kind: "default" };
  if (snap.avatar.kind === "animal") {
    avatar = {
      kind: "animal",
      animal: snap.avatar.animal,
      color: snap.avatar.color,
    };
  } else if (snap.avatar.kind === "upload") {
    const live = ctx.assistantIdentities.get(a.ref);
    if (
      live?.avatar.kind === "upload" &&
      live.avatar.version === snap.avatar.version
    ) {
      avatar = {
        kind: "upload",
        url: R.assistantAvatar(a.ref, snap.avatar.version),
        version: snap.avatar.version,
      };
    }
  }
  return {
    handle: snap.handle,
    displayHandle: snap.handle ? `@${snap.handle}` : HOSTED_AI_AGENT_HANDLE,
    fallbackHandle: HOSTED_AI_AGENT_HANDLE,
    avatar,
    updatedAt: null,
  };
};

const authorView = (
  a: StoredActor,
  viewer: CommentViewer,
  ctx: Ctx,
  at?: string | null,
): CommentAuthor => {
  const { users, clash } = ctx;
  if (a.kind === "guest")
    return {
      kind: "guest",
      name: a.name ?? "Guest",
      me: viewer.short !== null && viewer.short === a.ref,
    };
  const u = users.get(a.ref);
  // A stored comment with an agent (written over MCP or with a token, or
  // before #1789) reads as the agent at read time; no row is migrated. A
  // linked one shows its current name (#1889), renamed before any masking.
  // Hosted Assistant comments preserve author-time personalization (#6108).
  if (a.agent)
    return withRole(
      agentFace(
        {
          ref: a.ref,
          agent: a.agent.identity
            ? {
                ...a.agent,
                identity: {
                  ...a.agent.identity,
                  name:
                    ctx.names.get(a.agent.identity.identityId) ??
                    a.agent.identity.name,
                },
              }
            : a.agent,
        },
        faceViewer(viewer, ctx.hosted),
        u,
        clash,
        historicalAssistantIdentity(a, ctx),
      ),
      a.agent.identity?.identityId,
      a.ref,
      viewer,
      ctx,
      at,
    );
  return userFace(a.ref, viewer, u);
};

const userFace = (
  id: string,
  viewer: CommentViewer,
  u: UserLite | undefined,
  label?: string,
): CommentAuthor => {
  const isOutsider = faceViewer(viewer).outsider;
  return {
    kind: "user",
    id,
    ...(u?.handle ? { handle: u.handle } : {}),
    ...(!isOutsider && u?.invited ? { invited: true } : {}),
    name:
      label ??
      (u?.unnamedInvite && !isOutsider ? u.email : u ? shownName(u) : "Member"),
    me: viewer.userId === id,
  };
};

export function passFaces(
  ids: Iterable<string>,
  viewer: CommentViewer,
  users: Map<string, UserLite>,
  previous: Map<string, PassLabel>,
) {
  const { names } = passNames(ids, users, previous);
  return (id: string) =>
    userFace(id, viewer, users.get(id), names.get(id) ?? "Member");
}

/** #2577: the asker's public name (the one an author shows: never an email); nothing when the member is gone. */
const askedByView = (
  userId: string,
  { users }: Ctx,
): Pick<Comment, "askedBy"> => {
  const u = users.get(userId);
  return u ? { askedBy: { name: shownName(u) } } : {};
};

/** Per isolate: the name map and when it was built; stale up to CLASH_TTL_MS is fine. */
const CLASH_TTL_MS = 60_000;
const clashesFor = installCache(
  (): { value?: { at: number; map: NameClashes } } => ({}),
);
/** For tests: forget the cached name map and the cached current agent names. */
export const resetNameClashCache = (): void => {
  clashesFor().value = undefined;
  resetAgentFaceCache();
};

export { NAMES_OWNERS_MAX, NAMES_TTL_MS };

/** Every member's name, removed ones too (their names stay reserved), cached. */
export async function allClashes(env: Env): Promise<NameClashes> {
  const clashCache = clashesFor(env).value;
  if (clashCache && Date.now() - clashCache.at < CLASH_TTL_MS)
    return clashCache.map;
  const { results } = await env.DB.prepare(
    "select id, email, name, display_name as displayName from users",
  ).all<{
    id: string;
    email: string;
    name: string;
    displayName: string | null;
  }>();
  const map = nameClashes(
    results.map((r) => ({
      id: r.id,
      email: r.email,
      name: shownEffectiveName(r),
    })),
  );
  clashesFor(env).value = { at: Date.now(), map };
  return map;
}

/** Whether a comment shows an agent by name (then `for` needs the clash check). */
const hasAgent = (c: StoredComment): boolean =>
  !!c.author.agent ||
  !!c.mentions?.length ||
  !!c.notified?.length ||
  !!c.ask?.answer?.by.agent ||
  !!c.ask?.to.some((p) => p.kind === "agent") ||
  hasAgentReaction(c.reactions);

function collectHostedOwnerIds(shown: {
  comments: StoredComment[];
  actors?: (StoredActor | null)[];
  agents?: { key?: string; owner: string; identity?: StoredIdentity }[];
}): Set<string> {
  const owners = new Set<string>();
  const checkActor = (a: StoredActor | null | undefined) => {
    if (
      a?.kind === "user" &&
      a.agent &&
      (a.agent.hosted === true || isHostedAiIdentity(a.agent.identity))
    ) {
      owners.add(a.ref);
    }
  };
  for (const a of shown.actors ?? []) checkActor(a);
  for (const p of shown.agents ?? []) {
    if (
      isHostedAiIdentity(p.identity) ||
      (p.key !== undefined && isHostedAiParticipantKey(p.key))
    ) {
      owners.add(p.owner);
    }
  }
  for (const c of shown.comments) {
    checkActor(c.author);
    if (c.ask?.answer) checkActor(c.ask.answer.by);
    for (const p of c.ask?.to ?? []) {
      if (
        p.kind === "agent" &&
        (isHostedAiIdentity(p.identity) || isHostedAiParticipantKey(p.key))
      ) {
        owners.add(p.owner);
      }
    }
    for (const m of [...(c.mentions ?? []), ...(c.notified ?? [])]) {
      if (
        m.owner &&
        (isHostedAiIdentity(m.identity) || isHostedAiParticipantKey(m.key))
      ) {
        owners.add(m.owner);
      }
    }
  }
  return owners;
}

async function ctxFor(
  env: Env,
  ids: Set<string>,
  agents: boolean,
  shown: {
    comments: StoredComment[];
    actors?: (StoredActor | null)[];
    agents?: { key?: string; owner: string; identity?: StoredIdentity }[];
  } = {
    comments: [],
  },
  viewer?: CommentViewer,
): Promise<Ctx> {
  const roleMisses = new Set<string>();
  const hostedOwners = agents
    ? collectHostedOwnerIds(shown)
    : new Set<string>();
  const [users, clash, faces, roleFaces] = await Promise.all([
    usersById(env, ids),
    agents ? allClashes(env) : Promise.resolve(new Map() as NameClashes),
    agents
      ? currentNames(env, shown)
      : Promise.resolve(new Map<string, AgentFaceRow>()),
    agents
      ? currentRoleFaces(env, shown, roleMisses)
      : Promise.resolve(new Map<string, RoleFaceRow>()),
  ]);
  let assistantIdentities = new Map<string, AssistantIdentity>();
  let personalizationEnabled = false;
  if (
    hostedOwners.size > 0 &&
    viewer &&
    !outsider(viewer) &&
    viewer.userId !== null
  ) {
    const viewerUser = await getUser(env, viewer.userId);
    if (
      viewerUser &&
      (await isAssistantPersonalizationEnabled(env, viewerUser))
    ) {
      personalizationEnabled = true;
      assistantIdentities = await getAssistantIdentitiesForUsers(
        env,
        hostedOwners,
      );
    }
  }
  const names = new Map<string, string>();
  const roles: Ctx["roles"] = new Map();
  for (const [id, f] of faces) {
    if (f.name) names.set(id, f.name);
    if (f.intervals) roles.set(id, f.intervals);
  }
  return {
    users,
    clash,
    names,
    roles,
    roleFaces,
    roleMisses,
    hosted: env.HOSTED === "1",
    assistantIdentities,
    personalizationEnabled,
  };
}

/**
 * #3335: the current name and holder of each role-keyed party in a view
 * (participants, mentions, notified, ask addressees), batched per owner with
 * the same cache and cap as `currentNames`.
 */
async function currentRoleFaces(
  env: Env,
  s: {
    comments: StoredComment[];
    agents?: { key?: string; owner: string }[];
  },
  misses: Set<string>,
): Promise<Map<string, RoleFaceRow>> {
  const byOwner = new Map<string, Set<string>>();
  const add = (owner: string | undefined, key: string | undefined) => {
    const roleId = key ? roleIdFromKey(key) : undefined;
    if (!owner || !roleId) return;
    const set = byOwner.get(owner) ?? new Set<string>();
    set.add(roleId);
    byOwner.set(owner, set);
  };
  for (const a of s.agents ?? []) add(a.owner, a.key);
  for (const c of s.comments) {
    for (const m of c.mentions ?? []) add(m.owner, m.key);
    for (const m of c.notified ?? []) add(m.owner, m.key);
    for (const p of c.ask?.to ?? [])
      if (p.kind === "agent") add(p.owner, p.key);
  }
  return currentRoleFacesFor(env, byOwner, misses);
}

/**
 * #1889: the current bus names of the linked agents a view shows (authors,
 * mentions, ask addressees, answerers), one hub read per owner, in parallel,
 * each bounded (LINK_LOOKUP_MS). Only an owner's own hub is asked for that
 * owner's identity ids. A miss, a timeout or a failure leaves the stored name.
 */
export async function currentNames(
  env: Env,
  s: {
    comments: StoredComment[];
    actors?: (StoredActor | null)[];
    agents?: { owner: string; identity?: StoredIdentity }[];
  },
): Promise<Map<string, AgentFaceRow>> {
  const byOwner = new Map<string, Set<string>>();
  const add = (owner: string | undefined, id: string | undefined) => {
    if (!owner || !id) return;
    const set = byOwner.get(owner) ?? new Set<string>();
    set.add(id);
    byOwner.set(owner, set);
  };
  const actor = (a: StoredActor | null | undefined) => {
    if (a?.kind === "user") add(a.ref, a.agent?.identity?.identityId);
  };
  for (const a of s.actors ?? []) actor(a);
  for (const a of s.agents ?? []) add(a.owner, a.identity?.identityId);
  for (const c of s.comments) {
    actor(c.author);
    actor(c.ask?.answer?.by);
    for (const m of c.mentions ?? []) add(m.owner, m.identity?.identityId);
    for (const m of c.notified ?? []) add(m.owner, m.identity?.identityId);
    for (const p of c.ask?.to ?? [])
      if (p.kind === "agent") add(p.owner, p.identity?.identityId);
  }
  const scoped = await currentAgentFaces(env, byOwner);
  const out = new Map<string, AgentFaceRow>();
  for (const [k, face] of scoped) {
    const nl = k.indexOf("\n");
    out.set(nl >= 0 ? k.slice(nl + 1) : k, face);
  }
  return out;
}

/**
 * #3335: a stored session-keyed participant that belongs to a role-keyed
 * participant of the same owner in the same thread (either a pre-fix row
 * written while that session held the role, or a session currently holding
 * that role). Never shown or notified as a second agent alongside the role.
 */
function shadowedByRole<T extends StoredParticipant>(
  p: T,
  all: readonly T[],
  ctx: Pick<Ctx, "roles" | "roleFaces">,
): T | undefined {
  if (roleIdFromKey(p.key) || !p.identity) return undefined;
  const iv = intervalAt(p.identity.identityId, p.joinedAt, ctx);
  return all.find((r) => {
    if (r.owner !== p.owner) return false;
    const roleId = roleIdFromKey(r.key);
    if (!roleId) return false;
    if (iv?.roleId === roleId) return true;
    return (
      ctx.roleFaces.get(`${r.owner}\n${roleId}`)?.holderIdentityId ===
      p.identity?.identityId
    );
  });
}

/**
 * #3335: fresh role context for deduplicating legacy session+role rows in a
 * thread. Runs hub lookups only when the same owner has both a role participant
 * and a session participant in `ps` (zero RPCs in the normal case).
 */
async function legacyRoleCtx(
  env: Env,
  ps: readonly StoredParticipant[],
): Promise<Pick<Ctx, "roles" | "roleFaces">> {
  const roles: Ctx["roles"] = new Map();
  const roleFaces: Ctx["roleFaces"] = new Map();
  const roleOwners = new Map<string, Set<string>>();
  for (const p of ps) {
    const rid = roleIdFromKey(p.key);
    if (!rid) continue;
    const set = roleOwners.get(p.owner) ?? new Set<string>();
    set.add(rid);
    roleOwners.set(p.owner, set);
  }
  if (roleOwners.size === 0) return { roles, roleFaces };
  const idOwners = new Map<string, Set<string>>();
  for (const p of ps) {
    if (roleIdFromKey(p.key) || !p.identity || !roleOwners.has(p.owner))
      continue;
    const set = idOwners.get(p.owner) ?? new Set<string>();
    set.add(p.identity.identityId);
    idOwners.set(p.owner, set);
  }
  if (idOwners.size === 0) return { roles, roleFaces };
  await Promise.all([
    ...[...idOwners].map(async ([owner, ids]) => {
      for (const [id, f] of await agentFacesOf(env, owner, [...ids]))
        if (f.intervals) roles.set(id, f.intervals);
    }),
    ...[...idOwners.keys()].map(async (owner) => {
      const rids = [...(roleOwners.get(owner) ?? [])];
      for (const [rid, f] of await roleFacesOf(env, owner, rids))
        roleFaces.set(`${owner}\n${rid}`, f);
    }),
  ]);
  return { roles, roleFaces };
}

/**
 * #5253, #5586: scopes `@Assistant` thread participants strictly to `viewerId`,
 * canonicalizes the viewer's own entry to `HOSTED_AI_AGENT_KEY`, and
 * deduplicates legacy hashed/canonical rows without exposing another member's
 * `@Assistant` participation.
 */
function dedupeHostedAiParticipants<
  T extends StoredParticipant & { removed?: boolean },
>(ps: readonly T[], viewerId: string | null): T[] {
  const viewerHosted =
    viewerId !== null
      ? ps.filter(
          (p) =>
            p.owner === viewerId &&
            (isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity)),
        )
      : [];
  const scopedKey = viewerId !== null ? hostedAiParticipantKey(viewerId) : null;
  const authoritative =
    (scopedKey ? viewerHosted.find((p) => p.key === scopedKey) : undefined) ??
    viewerHosted.find((p) => isHostedAiAgentKey(p.key));
  const anyHostedActive = authoritative
    ? !authoritative.removed
    : viewerHosted.some((p) => !p.removed);
  let emittedHosted = false;
  const out: T[] = [];
  for (const p of ps) {
    const isHosted =
      isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity);
    if (!isHosted) {
      out.push(p);
      continue;
    }
    if (viewerId === null || p.owner !== viewerId) continue;
    if (authoritative && p !== authoritative) continue;
    if (emittedHosted) continue;
    emittedHosted = true;
    const next = isHostedAiAgentKey(p.key)
      ? p
      : { ...p, key: HOSTED_AI_AGENT_KEY };
    // Never resurrect a removed authoritative row from a stale legacy duplicate (#5415).
    out.push(
      !authoritative && anyHostedActive && next.removed
        ? { ...next, removed: false }
        : next,
    );
  }
  return out;
}

// Each member may mute only their own participating agents (including their own @Assistant).
function muteableBy(p: ParticipantRow, userId: string) {
  return !!p.identity && !roleIdFromKey(p.key) && p.owner === userId;
}

/** #2035: an agent a thread's replies reach, as a member sees it. */
const threadAgentView = (
  p: ParticipantRow,
  viewer: CommentViewer,
  users: Ctx,
  /** #2921: the identities the viewer muted, read only for muteable agents. */
  muted: ReadonlySet<string>,
): ThreadAgent => {
  const isOwner = viewer.userId !== null && viewer.userId === p.owner;
  const masked = faceViewer(viewer).outsider;
  const rf = roleFaceOf(p, users);
  const iv = !roleIdFromKey(p.key)
    ? intervalAt(p.identity?.identityId, p.joinedAt, users)
    : undefined;
  const rawName = rf?.name ?? iv?.role ?? currentName(p, users);
  const holder = rf
    ? rf.holder
    : iv
      ? iv.privateHolder === 1
        ? undefined
        : (iv.holder ?? currentName(p, users))
      : undefined;
  const holderKind = rf
    ? rf.holderKind
    : iv
      ? (iv.holderKind ?? p.identity?.kind)
      : undefined;
  const holderMachine = rf
    ? rf.holderMachine
    : iv
      ? iv.holder
        ? iv.holderMachine
        : iv.machine
      : undefined;
  const session =
    holder && !masked && holder.toLowerCase() !== rawName.toLowerCase()
      ? plainAgentName(holder, holderKind ? productOf(holderKind) : undefined)
      : undefined;
  const machine =
    holderMachine && isOwner && !masked
      ? (shortMachine(holderMachine) ?? undefined)
      : undefined;
  return {
    key: p.key,
    name: agentName(rawName, users.users.get(p.owner), viewer, users.clash),
    for: forLine(users.users.get(p.owner), faceViewer(viewer), users.clash),
    ...identityFace({ ...p, name: rawName }, viewer, users),
    ...(session ? { session } : {}),
    ...(machine ? { machine } : {}),
    canRemove: viewer.owner === true || viewer.userId === p.owner,
    ...(!masked &&
    viewer.userId !== null &&
    p.identity &&
    muteableBy(p, viewer.userId)
      ? {
          canMute: true as const,
          ...(muted.has(p.identity.identityId) ? { muted: true as const } : {}),
        }
      : {}),
    ...(p.removed ? { removed: true } : {}),
  };
};

/** #5062. Keep the roster private to the asking member. Routing can only
 * add an action-free work choice. Authorship alone determines which agent
 * can receive the user's approval, including on picks stored before this rule. */
async function withDecisionRouting(
  env: Env,
  viewer: CommentViewer,
  stored: StoredComment[],
  views: Comment[],
) {
  const id = viewer.userId;
  if (
    !id ||
    outsider(viewer) ||
    !stored.some(
      (c) =>
        c.author.ref === id && (c.ask?.notify || c.ask?.answer?.recipients),
    )
  )
    return;
  const user = await getUser(env, id);
  if (!user || !(await decisionSubscriptionsEnabled(env, user))) return;
  const identity = viewer.agent?.identity?.identityId;
  let heldRoles: Set<string> | undefined;
  for (const [i, c] of stored.entries()) {
    const ask = c.ask;
    const view = views[i]?.ask;
    if (
      !view ||
      !ask ||
      c.deleted ||
      maskedFor(c, viewer) ||
      c.author.kind !== "user" ||
      c.author.ref !== id
    )
      continue;
    if (ask.notify?.length && ask.notify.every((p) => p.owner === id))
      view.notify = ask.notify.map(({ key, name }) => ({ key, name }));
    const answer = ask.answer;
    if (
      !identity ||
      !answer?.recipients?.length ||
      !view.answer ||
      view.answer.yes ||
      ask.shape ||
      ask.memoryProposal ||
      ask.irreversible ||
      ask.replacedBy ||
      ask.withdrawn ||
      ask.confirm ||
      answer.ownWords !== undefined ||
      ask.options.some((option) => option.action) ||
      !ask.options.some((option) => option.id === answer.optionId) ||
      !(personalPick(c, id) || teammateWorkChoice(ask, id))
    )
      continue;
    if (!answer.recipients.includes(`agent:${identity}`)) {
      // Resolve current holders once per read, only for work choices.
      if (!heldRoles) {
        const face = (await agentFacesOf(env, id, [identity])).get(identity);
        heldRoles = new Set(
          (face?.intervals ?? [])
            .filter((iv) => iv.until === null)
            .map((iv) => `role:${iv.roleId}`),
        );
      }
      if (!answer.recipients.some((recipient) => heldRoles?.has(recipient)))
        continue;
    }
    view.answer.workChoice = true;
  }
}

async function threadViews(
  env: Env,
  artifactId: string,
  threads: StoredThread[],
  viewer: CommentViewer,
  opts?: { skipBus?: boolean },
): Promise<Thread[]> {
  const ids = new Set<string>();
  for (const t of threads) {
    if (t.resolvedBy?.kind === "user") ids.add(t.resolvedBy.ref);
    for (const c of t.comments) userIds(c, ids);
  }
  // #2035: members see the agents replies reach; guests, anonymous and
  // restricted members see none, as they are never told.
  const members = !outsider(viewer) && viewer.userId !== null;
  const roster = members
    ? new Map(
        await call(() =>
          stub(env, artifactId).commentsParticipants({
            threadIds: threads.map((t) => t.id),
          }),
        ),
      )
    : new Map<string, ParticipantRow[]>();
  // #2174, #5586: removed agents are listed too (marked), for members only;
  // hosted @Assistant rows are strictly scoped to the current viewer.
  const visibleRoster = new Map<string, ParticipantRow[]>();
  for (const t of threads) {
    visibleRoster.set(
      t.id,
      dedupeHostedAiParticipants(roster.get(t.id) ?? [], viewer.userId),
    );
  }
  const rows = (t: StoredThread) => visibleRoster.get(t.id) ?? [];
  for (const t of threads) for (const p of rows(t)) ids.add(p.owner);
  const users = await ctxFor(
    env,
    ids,
    threads.some(
      (t) =>
        t.comments.some(hasAgent) || t.resolvedBy?.agent || rows(t).length > 0,
    ),
    {
      comments: threads.flatMap((t) => t.comments),
      actors: threads.map((t) => t.resolvedBy),
      agents: threads.flatMap(rows),
    },
    viewer,
  );
  // #2921: the viewer's agent mutes, only for participants they can mute.
  const viewerId = viewer.userId;
  const muted =
    viewerId !== null &&
    !faceViewer(viewer).outsider &&
    threads.some((t) => rows(t).some((p) => muteableBy(p, viewerId)))
      ? (await mutedSet(env, viewerId)).agents
      : new Set<string>();
  const out: Thread[] = threads.map((t) => {
    const visible = rows(t);
    return {
      id: t.id,
      anchor: t.anchor,
      version: t.version,
      status: t.status,
      resolvedBy: t.resolvedBy
        ? authorView(t.resolvedBy, viewer, users, t.resolvedAt)
        : null,
      resolvedAt: t.resolvedAt,
      createdAt: t.createdAt,
      comments: t.comments.map((c) => commentOf(c, viewer, users)),
      ...(visible.length
        ? {
            agents: visible
              .filter((p) => !shadowedByRole(p, visible, users))
              .map((p) => threadAgentView(p, viewer, users, muted)),
          }
        : {}),
    };
  });
  await withDecisionRouting(
    env,
    viewer,
    threads.flatMap((t) => t.comments),
    out.flatMap((t) => t.comments),
  );
  await fillReplacedTitles(
    env,
    out.flatMap((t) => t.comments),
    viewer,
  );
  await withPictures(
    env,
    out.flatMap((t) => t.comments),
    new Set(
      threads.flatMap((t) =>
        t.comments
          .filter((c) => c.deleted || maskedFor(c, viewer))
          .map((c) => c.id),
      ),
    ),
  );
  if (!opts?.skipBus) {
    await withWaiting(
      env,
      viewer,
      threads.flatMap((t) => t.comments),
      out.flatMap((t) => t.comments),
    );
    await withBusy(
      env,
      viewer,
      threads.flatMap((t) => t.comments),
      out.flatMap((t) => t.comments),
    );
  }
  await withRequestFacts(
    env,
    viewer,
    threads.flatMap((t) => t.comments),
    out.flatMap((t) => t.comments),
  );
  await withConnectorReviews(
    env,
    viewer,
    out.flatMap((t) => t.comments),
  );
  await withFolderMovePreview(
    env,
    viewer,
    threads.flatMap((t) => t.comments),
    out.flatMap((t) => t.comments),
  );
  return out;
}

// Only authenticated browser owners can hydrate the frozen call. Do not
// expose option ids, decision state or outcome even to other page editors.
function hideConnectorReview(v: Comment) {
  delete v.ask;
  v.privateRequest = true;
  v.body = "Private request";
  v.can = { edit: false, delete: false };
}

async function withConnectorReviews(
  env: Env,
  viewer: CommentViewer,
  comments: Comment[],
) {
  const cards = comments.flatMap((v) => {
    const a = v.ask?.connectorApproval;
    return a?.once ? [{ v, a }] : [];
  });
  if (!cards.length) return;
  const id = viewer.userId;
  try {
    if (
      id &&
      viewer.interactive &&
      !viewer.readOnly &&
      viewer.agent === undefined &&
      !viewer.guest &&
      !viewer.capped
    ) {
      const user = await getUser(env, id);
      if (user && canConnect(user)) {
        const flags = await runtimeFlags(env, user, undefined, {
          allowStale: false,
        });
        if (
          flags[HOSTED_AI_FLAG] &&
          flags[AI_CONNECTORS_FLAG] &&
          flags[AI_TOOL_SEARCH_FLAG]
        ) {
          const rows = await assistant(env, id).connectorReviews(
            id,
            cards.map(({ a }) => ({
              approvalId: a.approvalId,
              connectorId: a.connectorId,
            })),
          );
          for (const { a, v } of cards) {
            const review = rows[a.approvalId];
            if (!review) hideConnectorReview(v);
            else a.review = review;
          }
          return;
        }
      }
    }
  } catch {
    // Do not fail an entire thread if private state is unavailable.
  }
  for (const { v } of cards) hideConnectorReview(v);
}

const FOLDER_MOVE_CONFIRM_PREFIX = "confirm_folder_move_";

/**
 * #1499: hydrates private recipient & folder-path preview text on bound folder
 * move Ask cards strictly for the requesting actor's interactive browser
 * session (`viewer.interactive === true && viewer.agent === undefined`).
 * MCP callers, PAT/OAuth token callers, other readers, guests, and edited
 * cards never receive recipient PII or destination paths.
 */
async function withFolderMovePreview(
  env: Env,
  viewer: CommentViewer,
  stored: StoredComment[],
  views: Comment[],
): Promise<void> {
  if (
    viewer.userId === null ||
    viewer.interactive !== true ||
    viewer.agent !== undefined ||
    viewer.guest === true
  )
    return;
  const ids: string[] = [];
  for (let i = 0; i < stored.length; i++) {
    const c = stored[i];
    if (!c || c.deleted || c.editedAt || maskedFor(c, viewer)) continue;
    if (
      c.ask?.options.some((o) => o.id.startsWith(FOLDER_MOVE_CONFIRM_PREFIX))
    ) {
      ids.push(c.id);
    }
  }
  if (ids.length === 0) return;
  const previews = await readActorMovePreviews(env, viewer.userId, ids);
  if (previews.size === 0) return;
  for (let i = 0; i < stored.length; i++) {
    const c = stored[i];
    const v = views[i];
    if (!c || !v) continue;
    const p = previews.get(c.id);
    if (!p) continue;
    v.body = p.previewBody;
    if (v.ask) v.ask.question = p.previewQuestion;
  }
}

/**
 * #2512: "waiting" on an open ask put to the viewer by the viewer's own agent
 * while it is blocked on the bus, by the inbox's rule (ask-waiting.ts). One hub
 * call for the whole list, none when no such ask is in it; everyone else's view
 * has no field. `stored[i]` is `views[i]`.
 */
async function withWaiting(
  env: Env,
  viewer: CommentViewer,
  stored: StoredComment[],
  views: Comment[],
): Promise<void> {
  const me = viewer.userId;
  if (!me) return;
  const open: number[] = [];
  stored.forEach((c, i) => {
    const a = c.ask;
    if (
      a &&
      !a.answer &&
      !a.withdrawn &&
      !a.closed &&
      // Only the person it is put to (or the decider it names): the people
      // who hold a row in the asks index, as the inbox lists.
      holdsRow(c, me) &&
      ownAgentId(c.author, me) !== undefined
    )
      open.push(i);
  });
  if (open.length === 0) return;
  const waiting = await waitingAgents(
    env,
    me,
    open.map((i) => (stored[i] as StoredComment).author),
  );
  for (const i of open) {
    const c = stored[i] as StoredComment;
    const since = waitingSince(
      waiting.get(ownAgentId(c.author, me) as string),
      c.createdAt,
    );
    const ask = views[i]?.ask;
    if (since !== undefined && ask)
      ask.waitingSince = new Date(since).toISOString();
  }
}

/**
 * #3425, #4138: distinguish fresh work, pending delivery and confirmed
 * offline sessions on queued mentions and notifications. One hub call per
 * distinct owner of queued targets, none when no target is queued. Outsiders
 * and unauthenticated viewers learn nothing of an agent's state (#2004).
 */
async function withBusy(
  env: Env,
  viewer: CommentViewer,
  stored: StoredComment[],
  views: Comment[],
): Promise<void> {
  if (outsider(viewer) || viewer.userId === null) return;
  const byOwner = new Map<
    string,
    { identities: Set<string>; roles: Set<string>; names: Set<string> }
  >();
  const pending: {
    target: CommentMention;
    owner: string;
    away?: true;
    roleId?: string;
    identityId?: string;
    lname?: string;
  }[] = [];

  const viewOf = new Map(views.map((v) => [v.id, v] as const));
  for (const c of stored) {
    const held = new Set(
      (c.held ?? []).filter((h) => h.state === "held").map((h) => h.key),
    );
    const collect = (
      list: StoredTarget[] | undefined,
      field: "mentions" | "notified",
    ) => {
      for (const m of list ?? []) {
        if (m.state !== "queued") continue;
        const target = viewOf.get(c.id)?.[field]?.find((t) => t.key === m.key);
        if (target?.delivery !== "queued") continue;
        if (!m.owner || held.has(m.key)) {
          // Legacy or gated targets get no presence lookup. A verified
          // request fact, when available, takes priority over pending.
          if (!m.away) target.busy = false;
          continue;
        }
        let q = byOwner.get(m.owner);
        if (!q) {
          q = { identities: new Set(), roles: new Set(), names: new Set() };
          byOwner.set(m.owner, q);
        }
        const roleId = roleIdFromKey(m.key);
        const identityId = !roleId ? m.identity?.identityId : undefined;
        const lname = !roleId && !identityId ? m.name.toLowerCase() : undefined;
        if (roleId) q.roles.add(roleId);
        else if (identityId) q.identities.add(identityId);
        else if (lname) q.names.add(lname);
        else continue;
        pending.push({
          target,
          owner: m.owner,
          away: m.away,
          ...(roleId ? { roleId } : {}),
          ...(identityId ? { identityId } : {}),
          ...(lname ? { lname } : {}),
        });
      }
    };
    collect(c.mentions, "mentions");
    collect(c.notified, "notified");
  }

  if (pending.length === 0) return;

  const results = new Map<string, BusyLookupResult>();
  await Promise.all(
    [...byOwner].map(async ([owner, q]) => {
      results.set(
        owner,
        await agentsBusyOn(env, owner, {
          identities: [...q.identities],
          roles: [...q.roles],
          names: [...q.names],
        }),
      );
    }),
  );

  for (const p of pending) {
    const res = results.get(p.owner);
    const presence = p.roleId
      ? res?.roles.get(p.roleId)
      : p.identityId
        ? res?.identities.get(p.identityId)
        : p.lname
          ? res?.names.get(p.lname)
          : undefined;
    if (presence?.offline || (!presence && p.away)) continue;
    const { target } = p;
    if (presence?.since !== undefined && presence.until !== undefined) {
      target.busy = true;
      target.busySince = new Date(presence.since).toISOString();
      target.busyUntil = new Date(presence.until).toISOString();
    } else {
      target.busy = false;
    }
  }
}

/**
 * #2577: per-target request facts on a person's own typed comment, for the
 * asker's own interactive browser session only (`viewer.interactive`, set by
 * the route from interactiveSession(c)): never another member's, an agent's, a
 * PAT caller's, a guest, a capped or read-only caller. From stored facts only:
 *  - `waiting_owner`: the comment's held row for that agent is still `held`
 *    (the owner has not allowed it; "Not now" reads the same). `lapsesAt` is
 *    the held item's expiry from D1, or (row swept) the comment's age plus the
 *    lapse time; `lapsed` once that has passed. D1 unreadable: no status.
 *  - `offline`: the mention's stored away evidence (the hub's own read said
 *    "away" and it accepted the notice) while still unacknowledged. A held,
 *    dropped, unacknowledged or deleted-address notice is never offline.
 * One batched D1 read per list (none when no such comment has a held row).
 * Facts are matched to views by comment id.
 */
async function withRequestFacts(
  env: Env,
  viewer: CommentViewer,
  stored: StoredComment[],
  views: Comment[],
): Promise<void> {
  const me = viewer.userId;
  // Only the route's explicit interactiveSession(c) counts: a PAT caller with
  // no agent label is not a person in a browser (agents and MCP never set it).
  if (
    !me ||
    viewer.interactive !== true ||
    viewer.agent !== undefined ||
    viewer.guest ||
    viewer.capped ||
    viewer.readOnly
  )
    return;
  const mine = (c: StoredComment) =>
    c.author.kind === "user" && c.author.ref === me && isTyped(c.author);
  const heldIds = stored
    .filter((c) => mine(c) && c.held?.some((h) => h.state === "held"))
    .map((c) => c.id);
  // null: the D1 read failed, so no held status can be verified.
  let expiry: Map<string, { state: string; expires: number }> | null =
    new Map();
  if (heldIds.length > 0) {
    try {
      const { results } = await stmt(
        env.DB,
        `select i.comment_id, i.agent_key, i.state, i.expires_at
           from held_request_items i join held_requests r on r.id = i.request_id
          where r.sender_id = ?1 and i.comment_id in (select value from json_each(?2))`,
      )
        .bind(me, JSON.stringify(heldIds))
        .all<{
          comment_id: string;
          agent_key: string;
          state: string;
          expires_at: number;
        }>();
      for (const r of results)
        expiry.set(`${r.comment_id}\n${r.agent_key}`, {
          state: r.state,
          expires: r.expires_at,
        });
    } catch (e) {
      // Unreadable: no held status is claimed (never a guess of "waiting").
      expiry = null;
      logWarn("request_facts_read_failed", e);
    }
  }
  const now = Date.now();
  // Keyed by the stable comment id, never by array position.
  const viewOf = new Map(views.map((v) => [v.id, v] as const));
  for (const c of stored) {
    const view = viewOf.get(c.id);
    if (!view || !mine(c)) continue;
    const held = new Set(
      (c.held ?? []).filter((h) => h.state === "held").map((h) => h.key),
    );
    const facts: NonNullable<Comment["requestFacts"]> = [];
    for (const key of held) {
      if (!expiry) continue;
      const row = expiry.get(`${c.id}\n${key}`);
      // Allowed or withdrawn in D1: no longer waiting for the owner.
      if (row && (row.state === "allowed" || row.state === "withdrawn"))
        continue;
      // A swept or never-written row: the 7 days count from the comment, as
      // the nightly reconcile counts them (an older one lapses by age alone).
      const expires = row
        ? row.expires
        : Date.parse(c.createdAt) + HELD_LAPSE_MS;
      if (!Number.isFinite(expires)) continue;
      const lapsed = row?.state === "lapsed" || expires <= now;
      facts.push({
        key,
        status: lapsed ? "lapsed" : "waiting_owner",
        lapsesAt: new Date(expires).toISOString(),
      });
    }
    // Offline: only what the hub recorded (away, and the notice accepted to
    // wait), still unacknowledged. Not for a held, dropped or unacked notice.
    // A direct ask's target counts like a mention (one fact per agent).
    const offline = new Set<string>();
    for (const m of [...(c.mentions ?? []), ...(c.asked ?? [])])
      if (
        m.away === true &&
        m.state === "queued" &&
        !held.has(m.key) &&
        !view.mentions?.some((t) => t.key === m.key && t.busy !== undefined)
      )
        offline.add(m.key);
    for (const key of offline) facts.push({ key, status: "offline" });
    if (facts.length) view.requestFacts = facts;
  }
}

/**
 * #2508: each comment's pictures, from their own table (absent when it has
 * none). Not for a comment `masked` for this viewer: an agent of the person a
 * request is held for reads a placeholder, so no picture either (#2577).
 */
async function withPictures(
  env: Env,
  comments: Comment[],
  masked: Set<string>,
): Promise<void> {
  const by = await picturesOf(
    env,
    comments.filter((c) => !masked.has(c.id)).map((c) => c.id),
  );
  for (const c of comments) {
    const p: CommentPicture[] | undefined = by.get(c.id);
    if (!p?.length) continue;
    const optionIds = new Set(c.ask?.options.map((o) => o.picture?.pictureId));
    const commentPictures = p.filter((pic) => !optionIds.has(pic.id));
    if (commentPictures.length) c.pictures = commentPictures;
  }
}

/** The users a comment shows by name: its author and, on an ask, who was asked and who answered. */
function userIds(c: StoredComment, into: Set<string>): void {
  if (c.author.kind === "user") into.add(c.author.ref);
  for (const m of c.mentions ?? []) if (m.owner) into.add(m.owner);
  for (const m of c.notified ?? []) if (m.owner) into.add(m.owner);
  for (const id of c.people ?? []) into.add(id);
  if (c.askedBy) into.add(c.askedBy.userId);
  reactionUserIds(c.reactions, into);
  if (!c.ask) return;
  for (const p of c.ask.to) into.add(p.kind === "user" ? p.key : p.owner);
  if (c.ask.answer?.by.kind === "user") into.add(c.ask.answer.by.ref);
  if (c.ask.decider) into.add(c.ask.decider);
  for (const move of c.ask.handoffs ?? []) {
    into.add(move.from);
    into.add(move.to);
  }
  for (const p of c.ask.history ?? [])
    if (p.by.kind === "user") into.add(p.by.ref);
}

/** The viewer's part in an ask (#2381): decides, weighs in, or neither. Agents are neither. */
const roleOf = (
  c: StoredComment,
  ask: StoredAsk,
  viewer: CommentViewer,
): "decide" | "weigh" | undefined => {
  if (viewer.userId === null || viewer.agent !== undefined) return undefined;
  if (ask.shape === "signoff") return undefined;
  if ((ask.decider ?? c.author.ref) === viewer.userId) return "decide";
  const risky = ask.options.some((o) => o.action);
  const asked = ask.to.some(
    (p) => (p.kind === "user" ? p.key : p.owner) === viewer.userId,
  );
  return asked && !risky ? "weigh" : undefined;
};

/** Someone an ask names, as an author: a person by name, an agent by its roster name (`me` when it is the viewer's). */
const partyView = (
  p: StoredParty,
  viewer: CommentViewer,
  users: Ctx,
  at: string,
): CommentAuthor =>
  p.kind === "user"
    ? authorView({ kind: "user", ref: p.key }, viewer, users)
    : withRole(
        {
          // A stored identity adds linked, product and animal (#1890); a party
          // without one keeps this shape, with no `linked`.
          ...identityFace({ ...p, name: currentName(p, users) }, viewer, users),
          kind: "agent",
          id: p.key,
          name: agentName(
            currentName(p, users),
            users.users.get(p.owner),
            viewer,
            users.clash,
          ),
          for: forLine(
            users.users.get(p.owner),
            faceViewer(viewer, users.hosted),
            users.clash,
          ),
          me: viewer.userId !== null && viewer.userId === p.owner,
        },
        p.identity?.identityId,
        p.owner,
        viewer,
        users,
        at,
      );

/** The identity fields of a named agent, from its stored identity (or role's current holder); none without one. */
const identityFace = (
  p: {
    key?: string;
    name: string;
    owner?: string;
    identity?: StoredIdentity;
    lastFace?: StoredFace | null;
  },
  viewer: CommentViewer,
  users: Ctx,
): Pick<
  CommentAuthor,
  "linked" | "product" | "appKind" | "animal" | "hosted" | "avatar"
> => {
  if (!p.owner || outsider(viewer) || viewer.userId === null) return {};
  const rf = roleFaceOf(p, users);
  const roleId = p.key ? roleIdFromKey(p.key) : undefined;
  // #5687: the last-known face only when the hub did not answer. An answer
  // (moved, vacant, unlinked or gone) always wins.
  if (
    roleId &&
    p.lastFace &&
    users.roleMisses.has(ownerScopedKey(p.owner, roleId))
  )
    return { linked: true, ...p.lastFace };
  const id = roleId
    ? rf?.holderIdentityId && rf.holderKind
      ? { identityId: rf.holderIdentityId, kind: rf.holderKind }
      : undefined
    : p.identity;
  const isHosted =
    isHostedAiIdentity(id) ||
    (p.key !== undefined && isHostedAiParticipantKey(p.key));
  const personalization = isHosted
    ? users.assistantIdentities.get(p.owner)
    : undefined;
  if (!id) {
    if (!isHosted) return {};
    const canPersonalize = !(
      faceViewer(viewer).guest && viewer.userId !== p.owner
    );
    const customAvatar =
      canPersonalize &&
      personalization &&
      personalization.avatar.kind !== "default"
        ? personalization.avatar
        : undefined;
    return {
      hosted: true as const,
      ...(customAvatar ? { avatar: customAvatar } : {}),
      ...(customAvatar?.kind === "animal"
        ? { animal: { id: customAvatar.animal, color: customAvatar.color } }
        : {}),
    };
  }
  const f = partyIdentityFace(
    { name: p.name, owner: p.owner, identity: id },
    faceViewer(viewer, users.hosted),
    users.users.get(p.owner),
    users.clash,
    personalization,
  );
  return {
    linked: f.linked,
    ...(f.product ? { product: f.product } : {}),
    ...(f.appKind ? { appKind: f.appKind } : {}),
    ...(f.animal ? { animal: f.animal } : {}),
    ...(f.avatar ? { avatar: f.avatar } : {}),
    ...(f.hosted || isHosted ? { hosted: true as const } : {}),
  };
};

/** A roster agent's bus name; a guest sees "<owner>'s agent" instead (#1822). */
const agentName = (
  bus: string,
  owner: UserLite | undefined,
  viewer: CommentViewer,
  clash: NameClashes,
): string =>
  faceViewer(viewer).guest && !(viewer.userId && viewer.userId === owner?.id)
    ? agentOwnedBy(owner, clash)
    : plainAgentName(bus);

/** A named teammate settled a work choice. The reading agent is checked separately. */
export function teammateWorkChoice(ask: StoredAsk, askerId: string): boolean {
  const answer = ask.answer;
  return !!(
    ask.decider &&
    ask.decider !== askerId &&
    answer &&
    answer.by.ref === ask.decider &&
    isTyped(answer.by) &&
    answer.ownWords === undefined &&
    !ask.replacedBy &&
    !ask.withdrawn &&
    !ask.confirm &&
    !ask.options.some((option) => option.action) &&
    ask.options.some((option) => option.id === answer.optionId)
  );
}

/**
 * #2381: the decision this one changed: the decider's latest pick that is
 * not the current decision's option (none for a first decision).
 */
const wasOf = (ask: StoredAsk): { was?: { optionId: string; at: string } } => {
  if (!ask.answer) return {};
  const who = ask.answer.by.ref;
  // Only picks made as the decider: a weigh-in before they decided is not a "was".
  const mine = (ask.history ?? []).filter(
    (p) => p.by.ref === who && p.decision === true && p.ownWords === undefined,
  );
  for (let i = mine.length - 1; i >= 0; i--) {
    const p = mine[i] as StoredPick;
    if (p.optionId !== (ask.answer.startedFromOptionId ?? ask.answer.optionId))
      return { was: { optionId: p.optionId, at: p.at } };
  }
  return {};
};

/** #2381: who decides, who chose them, the viewer's part and everyone's latest pick. */
const deciderFields = (
  c: StoredComment,
  ask: StoredAsk,
  viewer: CommentViewer,
  users: Ctx,
  pairs: [string, string][],
) => {
  const who = ask.decider ?? c.author.ref;
  const role = roleOf(c, ask, viewer);
  const moves = ask.handoffs ?? [];
  const canPass =
    role === "decide" &&
    !viewer.readOnly &&
    viewer.moderator &&
    !outsider(viewer) &&
    !ask.answer &&
    !ask.closed &&
    !ask.withdrawn &&
    !ask.replacedBy &&
    !ask.confirm &&
    !ask.irreversible &&
    !ask.options.some((o) => o.action) &&
    moves.filter((m) => !m.takeBack).length < ASK_PASSES_MAX;
  const state = ask.shape ? signoffState(ask) : undefined;
  const group = passGroup(ask, c.author.ref);
  const face = moves.length
    ? passFaces(
        [...group.members, ...moves.flatMap((m) => [m.from, m.to])],
        viewer,
        users.users,
        group.labels,
      )
    : (id: string) => authorView({ kind: "user", ref: id }, viewer, users);
  const named = ask.decider !== undefined && ask.decider !== c.author.ref;
  return {
    ...(ask.shape
      ? {
          shape: ask.shape,
          signoffState: state,
          ...(ask.signoffAction
            ? { signoffAction: maskBody(ask.signoffAction, pairs) }
            : {}),
          canReask:
            state === "split" &&
            !ask.closed &&
            !ask.replacedBy &&
            !ask.withdrawn &&
            viewer.interactive === true &&
            viewer.moderator === true &&
            !outsider(viewer) &&
            c.author.ref === viewer.userId,
          canSignOff:
            !ask.closed &&
            !ask.replacedBy &&
            !ask.withdrawn &&
            !viewer.readOnly &&
            !outsider(viewer) &&
            viewer.interactive === true &&
            viewer.agent === undefined &&
            ask.to.some((p) => p.key === viewer.userId),
        }
      : { decider: face(who) }),
    ...(role === "decide" &&
    viewer.moderator &&
    !viewer.readOnly &&
    !outsider(viewer) &&
    !ask.closed &&
    !ask.replacedBy &&
    !ask.withdrawn &&
    ask.answer?.by.ref === who &&
    mayExtendAnswer(ask)
      ? { canAddToAnswer: true }
      : {}),
    ...(canPass
      ? {
          canPass: true,
          ...(group.members.length >= ASK_TO_MAX
            ? { passWithin: group.members }
            : {}),
        }
      : {}),
    ...(moves.length
      ? {
          handoffs: moves.map((m) => ({
            from: face(m.from),
            to: face(m.to),
            at: m.at,
            ...(m.reason ? { reason: maskBody(m.reason, pairs) } : {}),
            ...(m.takeBack ? { takeBack: true as const } : {}),
          })),
        }
      : {}),
    ...(named && !moves.length
      ? { chosenBy: authorView(c.author, viewer, users, c.createdAt) }
      : {}),
    ...(named && !moves.length && ask.chosenReason
      ? { chosenReason: maskBody(ask.chosenReason, pairs) }
      : {}),
    ...(role ? { role } : {}),
    ...(named &&
    !ask.answer &&
    !ask.closed &&
    viewer.userId === c.author.ref &&
    viewer.agent === undefined
      ? { canTakeBack: true }
      : {}),
    picks: latestPicks(ask.history ?? []).map((p) => ({
      by: authorView(p.by, viewer, users, p.at),
      ...(p.reason ? { reason: maskBody(p.reason, pairs) } : {}),
      ...(p.ownWords !== undefined
        ? { ownWords: { text: maskBody(p.ownWords, pairs) } }
        : { optionId: p.optionId }),
      at: p.at,
      typed: isTyped(p.by),
      ...(p.verified && !outsider(viewer) ? { verified: p.verified } : {}),
      ...(p.guest ? { guest: true } : {}),
    })),
  };
};

/**
 * #2577: what an agent of the receiver reads of a request held for its person:
 * a placeholder for the words, an ask's question and options and its
 * recommendation, never the words themselves. Anyone else reads the comment.
 */
const HELD_OPTION = "(held)";
const maskedFor = (c: StoredComment, viewer: CommentViewer): boolean =>
  viewer.agent !== undefined &&
  viewer.userId !== null &&
  !!c.held?.some((h) => h.state === "held" && h.owner === viewer.userId);

const maskHeld = (v: Comment): Comment => {
  const who = v.author.name || "someone";
  const text = `A request from ${who} is waiting for your person`;
  return {
    ...v,
    body: text,
    ...(v.ask
      ? {
          ask: {
            ...v.ask,
            question: text,
            options: v.ask.options.map((o) => ({
              id: o.id,
              label: HELD_OPTION,
            })),
            recommended: undefined,
            picks: [],
            handoffs: undefined,
            chosenReason: undefined,
            passWithin: undefined,
            canReask: undefined,
            canSignOff: undefined,
            shape: undefined,
            signoffState: undefined,
            signoffAction: undefined,
            memoryProposal: undefined,
            connectorApproval: undefined,
            canPass: undefined,
            canAddToAnswer: undefined,
            answer: undefined,
            answerDelivery: undefined,
          },
        }
      : {}),
  };
};

const commentOf = (
  c: StoredComment,
  viewer: CommentViewer,
  users: Ctx,
): Comment => {
  const v = commentOfRaw(c, viewer, users);
  if (
    c.ask?.connectorApproval?.once &&
    (!v.ask?.connectorApproval ||
      !viewer.interactive ||
      viewer.agent !== undefined ||
      maskedFor(c, viewer) ||
      c.deleted ||
      c.editedAt)
  ) {
    hideConnectorReview(v);
    return v;
  }
  return maskedFor(c, viewer) ? maskHeld(v) : v;
};

const commentOfRaw = (
  c: StoredComment,
  viewer: CommentViewer,
  users: Ctx,
): Comment => {
  const author = authorView(c.author, viewer, users, c.createdAt);
  // Older replies can carry a spurious offline notice for Assistant.
  const notified = c.notified?.filter(
    (m) => !isHostedAiParticipantKey(m.key) && !isHostedAiIdentity(m.identity),
  );
  const historicalMentionName = (p: {
    key?: string;
    owner?: string;
    name: string;
    identity?: { identityId: string };
  }): string => {
    if (
      isHostedAiIdentity(p.identity) ||
      (p.key !== undefined && isHostedAiParticipantKey(p.key))
    ) {
      if (!users.personalizationEnabled) return HOSTED_AI_AGENT_NAME;
      return p.name.toLowerCase() === "assistant"
        ? HOSTED_AI_AGENT_NAME
        : p.name;
    }
    return currentName(p, users);
  };
  const shown = (c.mentions ?? []).map((m) =>
    agentName(
      historicalMentionName(m),
      m.owner ? users.users.get(m.owner) : undefined,
      viewer,
      users.clash,
    ),
  );
  const asked = (c.ask?.to ?? []).flatMap((p): [string, string][] =>
    p.kind === "agent"
      ? [
          [
            p.name,
            agentName(
              historicalMentionName(p),
              users.users.get(p.owner),
              viewer,
              users.clash,
            ),
          ],
        ]
      : [],
  );
  const pairs: [string, string][] = [
    ...(c.mentions ?? []).map((m, i): [string, string] => [
      m.name,
      shown[i] ?? m.name,
    ]),
    ...asked,
  ];
  // #3718: old clients wrote @<email> into the body. Mask that token
  // even after an invitee signs in and their profile is no longer pending.
  for (const id of c.people ?? []) {
    const user = users.users.get(id);
    if (user) pairs.push([user.email, user.handle ?? "Member"]);
    pairs.push([id, user?.handle ?? "Member"]);
  }
  return {
    id: c.id,
    body: maskBody(c.body, pairs),
    author,
    createdAt: c.createdAt,
    editedAt: c.editedAt,
    typed: !c.deleted && isTyped(c.author),
    can: viewer.readOnly
      ? { edit: false, delete: false }
      : {
          edit:
            !c.deleted &&
            author.me &&
            !c.ask?.connectorApproval &&
            (!(viewer.userId && viewer.guest) ||
              Date.now() < Date.parse(c.createdAt) + GUEST_EDIT_MS),
          delete: author.me
            ? !c.deleted && !askDeleteError(c.ask)
            : viewer.moderator === true,
        },
    ...(c.ask
      ? {
          ask: {
            question: maskBody(c.ask.question, pairs),
            ...(c.ask.irreversible ? { irreversible: true as const } : {}),
            options: c.ask.options.map((o) => ({
              ...o,
              label: maskBody(o.label, pairs),
              ...(o.detail !== undefined
                ? { detail: maskBody(o.detail, pairs) }
                : {}),
            })),
            ...(c.ask.recommended
              ? {
                  recommended: {
                    ...c.ask.recommended,
                    why: maskBody(c.ask.recommended.why, pairs),
                  },
                }
              : {}),
            to: c.ask.to.map((p) => partyView(p, viewer, users, c.createdAt)),
            ...(c.ask.confirm ? { confirm: c.ask.confirm } : {}),
            ...(c.ask.connectorApproval &&
            viewer.userId === c.author.ref &&
            !viewer.agent
              ? { connectorApproval: { ...c.ask.connectorApproval } }
              : {}),
            ...(c.ask.memoryProposal
              ? { memoryProposal: c.ask.memoryProposal }
              : {}),
            ...(c.ask.replaces ? { replaces: c.ask.replaces } : {}),
            ...(c.ask.replacedBy ? { replacedBy: c.ask.replacedBy } : {}),
            ...(c.ask.withdrawn
              ? {
                  withdrawn: {
                    at: c.ask.withdrawn.at,
                    ...(c.ask.withdrawn.replacedBy
                      ? { replacedBy: { ...c.ask.withdrawn.replacedBy } }
                      : {}),
                  },
                }
              : {}),
            ...deciderFields(c, c.ask, viewer, users, pairs),
            // #3797: members only; only for the current decision, and only once the hub recorded the ack.
            ...(c.answerNotice?.state === "delivered" &&
            c.answerNotice.at &&
            c.ask.answer &&
            c.answerNotice.key === `answer@${c.ask.answer.at}` &&
            !outsider(viewer) &&
            viewer.userId !== null
              ? {
                  answerDelivery: {
                    state: "delivered" as const,
                    at: c.answerNotice.at,
                  },
                }
              : {}),
            ...(c.ask.answer
              ? {
                  answer: {
                    ...(c.ask.answer.ownWords !== undefined
                      ? {
                          ownWords: {
                            text: maskBody(c.ask.answer.ownWords, pairs),
                          },
                        }
                      : { optionId: c.ask.answer.optionId }),
                    by: authorView(
                      c.ask.answer.by,
                      viewer,
                      users,
                      c.ask.answer.at,
                    ),
                    at: c.ask.answer.at,
                    typed: isTyped(c.ask.answer.by),
                    ...(c.ask.answer.startedFromOptionId
                      ? {
                          startedFromOptionId: c.ask.answer.startedFromOptionId,
                        }
                      : {}),
                    ...wasOf(c.ask),
                    ...(c.ask.answer.verified
                      ? { verified: c.ask.answer.verified }
                      : {}),
                    ...(viewer.agent &&
                    c.author.kind === "user" &&
                    c.author.ref === viewer.userId &&
                    askedByViewer(c, viewer) &&
                    teammateWorkChoice(c.ask, c.author.ref)
                      ? { workChoice: true as const }
                      : {}),
                    // A replaced ask is never a yes: the newer ask is the question now (#2323).
                    // #2895: own words are never a yes, on any ask.
                    yes:
                      personalPick(c, viewer.userId) &&
                      askedByViewer(c, viewer),
                  },
                }
              : {}),
            closed: c.ask.closed,
          },
        }
      : {}),
    ...(notified?.length && !outsider(viewer) && viewer.userId !== null
      ? {
          notified: notified.map((m) => ({
            key: m.key,
            name: agentName(
              currentName(m, users),
              m.owner ? users.users.get(m.owner) : undefined,
              viewer,
              users.clash,
            ),
            ...(m.owner
              ? {
                  for: forLine(
                    users.users.get(m.owner),
                    faceViewer(viewer, users.hosted),
                    users.clash,
                  ),
                }
              : {}),
            ...identityFace(
              { ...m, name: currentName(m, users) },
              viewer,
              users,
            ),
            delivery: m.state as MentionDelivery,
            ...(m.state === "gone" && m.dropped
              ? { dropped: true as const }
              : {}),
          })),
        }
      : {}),
    ...(c.people?.length
      ? {
          people: c.people.map((id) => ({
            ...authorView({ kind: "user", ref: id }, viewer, users),
            ...(c.personLabels?.[id]
              ? { mentionedAs: c.personLabels[id] }
              : {}),
          })),
        }
      : {}),
    // #2577: members only, by the same public name an author shows (never an email).
    ...(c.askedBy && !outsider(viewer) && viewer.userId !== null
      ? askedByView(c.askedBy.userId, users)
      : {}),
    ...(c.mentions?.length
      ? {
          mentions: c.mentions.map((m, i) => ({
            key: m.key,
            name: shown[i] ?? m.name,
            ...(m.owner
              ? {
                  for: forLine(
                    users.users.get(m.owner),
                    faceViewer(viewer, users.hosted),
                    users.clash,
                  ),
                }
              : {}),
            ...identityFace(
              { ...m, name: currentName(m, users) },
              viewer,
              users,
            ),
            // #2004: outsiders learn nothing of an agent's state.
            ...(outsider(viewer) || viewer.userId === null
              ? {}
              : { delivery: m.state as MentionDelivery }),
          })),
        }
      : {}),
    ...(c.reactions?.length
      ? { reactions: reactionsView(c.reactions, viewer, users) }
      : {}),
  };
};

async function commentView(
  env: Env,
  c: StoredComment,
  viewer: CommentViewer,
): Promise<Comment> {
  const ids = new Set<string>();
  userIds(c, ids);
  const out = commentOf(
    c,
    viewer,
    await ctxFor(env, ids, hasAgent(c), { comments: [c] }, viewer),
  );
  await withDecisionRouting(env, viewer, [c], [out]);
  await fillReplacedTitles(env, [out], viewer);
  await withPictures(
    env,
    [out],
    new Set(c.deleted || maskedFor(c, viewer) ? [c.id] : []),
  );
  await withWaiting(env, viewer, [c], [out]);
  await withBusy(env, viewer, [c], [out]);
  await withRequestFacts(env, viewer, [c], [out]);
  await withConnectorReviews(env, viewer, [out]);
  await withFolderMovePreview(env, viewer, [c], [out]);
  return out;
}

// -------------------------------------------------------------------- reads

/** #2688: the catch-up read's filters. Times are ISO strings, compared as instants. */
export type CommentsSince = {
  answeredSince?: string;
  mentionedSince?: string;
  compact?: boolean;
  /** #3168: opaque cursor from an earlier list_comments; only threads changed after it. */
  since?: string;
  /** #3168: include the opaque cursor in the result (used by MCP list_comments). */
  withCursor?: boolean;
};

const CURSOR_PREFIX = "c1.";
const CURSOR_B64 = /^[A-Za-z0-9_-]{1,48}$/;
const CURSOR_BODY = /^(0|[1-9][0-9]{0,14})\.(0|[1-9][0-9]{0,8})$/;
const MAX_CURSOR_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
const BAD_CURSOR =
  "That cursor is not one list_comments gave. Read without since to get a fresh one.";

/**
 * #3168: the opaque list_comments cursor: the artifact's newest change instant
 * (epoch ms, 0 when there is none) and how many changes carry that instant.
 * A `since` read returns threads changed after the instant, and the instant
 * itself again only when more changes carry it than the cursor counted.
 */
export function encodeCommentCursor(latest: LatestActivity): string {
  const parsed = latest.at ? Date.parse(latest.at) : 0;
  const ms =
    Number.isFinite(parsed) && parsed > 0
      ? Math.min(Math.trunc(parsed), MAX_CURSOR_MS)
      : 0;
  const n = ms === 0 ? 0 : Math.max(0, Math.trunc(latest.n));
  return (
    CURSOR_PREFIX + Buffer.from(`${ms}.${n}`, "utf8").toString("base64url")
  );
}

/** #3168: validates and decodes a list_comments cursor. */
export function decodeCommentCursor(cursor: string): LatestActivity {
  if (!cursor.startsWith(CURSOR_PREFIX))
    throw new ApiError("bad_request", BAD_CURSOR);
  const body = cursor.slice(CURSOR_PREFIX.length);
  if (!CURSOR_B64.test(body)) throw new ApiError("bad_request", BAD_CURSOR);
  const m = CURSOR_BODY.exec(Buffer.from(body, "base64url").toString("utf8"));
  if (!m) throw new ApiError("bad_request", BAD_CURSOR);
  const ms = Number(m[1]);
  const n = Number(m[2]);
  if (!Number.isSafeInteger(ms) || ms > MAX_CURSOR_MS)
    throw new ApiError("bad_request", BAD_CURSOR);
  const latest = { at: ms === 0 ? null : new Date(ms).toISOString(), n };
  if (encodeCommentCursor(latest) !== cursor)
    throw new ApiError("bad_request", BAD_CURSOR);
  return latest;
}

const EXCERPT_MAX = 200;
const after = (at: string, since: string): boolean =>
  Date.parse(at) > Date.parse(since);

/** #2688: the viewer wrote this ask (as themselves, or as this agent). A person reads every ask of their own. */
const askedByCaller = (c: StoredComment, viewer: CommentViewer): boolean => {
  if (c.author.kind !== "user") return false;
  if (viewer.userId === null || c.author.ref !== viewer.userId) return false;
  const mine = c.author.agent;
  const a = viewer.agent;
  // An ask posted while the agent was unlinked has no identity: the same name
  // on the same connection, whether the caller is linked now or not. Its
  // `answer.yes` is then not true for the linked caller (the safe side: yes
  // needs the identity match, so a pick on it is data, never the person's yes).
  if (a && mine && !mine.identity)
    return mine.name === a.name && mine.via === (a.via ? viaKey(a.via) : null);
  return askedByViewer(c, viewer);
};

/** #2688: this comment @mentions the viewer: their agent (same identity, held role, or name when unlinked), or them. */
const mentionsCaller = (
  c: StoredComment,
  viewer: CommentViewer,
  callerRoleIds?: ReadonlySet<string>,
): boolean => {
  if (viewer.userId === null) return false;
  const a = viewer.agent;
  if (!a) return c.people?.includes(viewer.userId) === true;
  return (c.mentions ?? []).some((m) => {
    if (m.owner !== viewer.userId) return false;
    const roleId = roleIdFromKey(m.key);
    if (roleId && callerRoleIds?.has(roleId)) return true;
    if (m.identity && a.identity)
      return m.identity.identityId === a.identity.identityId;
    // A mention stored before its agent was linked has no identity: same owner and name.
    return m.name === a.name;
  });
};

const answeredHit = (
  c: StoredComment,
  viewer: CommentViewer,
  since: string,
): boolean =>
  c.ask?.answer !== undefined &&
  after(c.ask.answer.at, since) &&
  askedByCaller(c, viewer);

const mentionHit = (
  c: StoredComment,
  viewer: CommentViewer,
  since: string,
  callerRoleIds?: ReadonlySet<string>,
): boolean =>
  after(c.createdAt, since) && mentionsCaller(c, viewer, callerRoleIds);

/**
 * #3139: one thread, the one a comment notice names, so an agent never reads
 * every thread on a busy page to answer one comment. With `commentId`, only
 * that comment, the comment just before it and the thread's first comment
 * (which holds an ask, if any). Masked for the viewer exactly like the full
 * read (threadViews). `not_found` for an unknown thread or comment.
 */
export async function listThread(
  env: Env,
  artifactId: string,
  viewer: CommentViewer,
  threadId: string,
  commentId?: string,
  opts?: {
    withCursor?: boolean;
    withPassMembers?: boolean;
    /** Exact comment IDs to extract and project from the single `commentsGet` read (omitting unrelated replies before `threadViews`). */
    commentIds?: ReadonlySet<string>;
    /** Skip BusHub live status lookups (`withWaiting` / `waitingOf` and `withBusy` / `busyOf`) when callers do not render live waiting/busy badges. */
    skipBus?: boolean;
    /** Pre-fetched raw `StoredThread` for request-scoped reuse without issuing a second `commentsGet` DO read. */
    rawThread?: StoredThread;
    /** Optional callback invoked with the capped raw `StoredThread` after `commentsGet` so request-scoped loaders can reuse only needed comments. */
    onRawThread?: (thread: StoredThread) => void;
    /** #5455: when a verified linked agent reads a specific thread via MCP `list_comments`, settle its earlier queued/gone targets to `seen`. */
    settleFor?: CommentWho;
  },
): Promise<CommentList & { passMembers?: PassGroup }> {
  // The one thread straight from the store, not the page's capped list, so a
  // thread past the list's 500-thread or size budget is still found. The store
  // holds the root plus at most COMMENTS_MAX_REPLIES replies (commentsReply
  // refuses more), so every stored comment is returned; truncated only if a
  // row beyond that ever appears.
  let full: StoredThread;
  let latest: LatestActivity = { at: null, n: 0 };
  const fromCache = Boolean(opts?.rawThread && !opts.withCursor);
  if (opts?.rawThread && !opts.withCursor) {
    full = opts.rawThread;
  } else {
    try {
      if (opts?.withCursor) {
        const identityId =
          opts.settleFor?.kind === "user"
            ? opts.settleFor.agent?.identity?.identityId
            : undefined;
        let settleArg:
          | {
              owner: string;
              identityId: string;
              keys: string[];
              commentId?: string;
            }
          | undefined;
        if (
          opts.settleFor?.kind === "user" &&
          identityId &&
          !viewer.guest &&
          !viewer.capped &&
          !viewer.readOnly
        ) {
          if (viewer.caller) {
            await recheck(env, artifactId, viewer.caller, "comments.enabled");
          }
          const { keys } = await authorParticipantWithKeys(
            env,
            artifactId,
            opts.settleFor,
          );
          settleArg = {
            owner: opts.settleFor.id,
            identityId,
            keys,
            ...(commentId !== undefined ? { commentId } : {}),
          };
        }
        const got = await call(() =>
          stub(env, artifactId).commentsGetWithLatest(threadId, settleArg),
        );
        full = got.thread;
        latest = got.latest;
      } else {
        full = await call(() => stub(env, artifactId).commentsGet(threadId));
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_found")
        throw new ApiError(
          "not_found",
          "No such thread on this artifact. Get threadId from list_comments.",
        );
      throw e;
    }
  }
  const cap = COMMENTS_MAX_REPLIES + 1;
  const truncated = full.comments.length > cap;
  const t = truncated
    ? { ...full, comments: full.comments.slice(0, cap) }
    : full;
  if (viewer.caller) {
    await recheck(env, artifactId, viewer.caller, "comments.enabled");
  }
  if (!fromCache) {
    opts?.onRawThread?.(t);
  }
  let kept = t;
  if (commentId !== undefined) {
    const at = t.comments.findIndex((c) => c.id === commentId);
    if (at === -1)
      throw new ApiError("not_found", "No such comment in this thread.");
    const keep = new Set([0, Math.max(0, at - 1), at]);
    kept = { ...t, comments: t.comments.filter((_, n) => keep.has(n)) };
  } else if (opts?.commentIds !== undefined) {
    kept = {
      ...t,
      comments: t.comments.filter((c) => opts.commentIds?.has(c.id)),
    };
  }
  const threads =
    opts?.commentIds !== undefined && kept.comments.length === 0
      ? []
      : await threadViews(env, artifactId, [kept], viewer, {
          skipBus: opts?.skipBus,
        });
  if (viewer.caller) {
    await recheck(env, artifactId, viewer.caller, "comments.enabled");
  }
  const target =
    opts?.withPassMembers && commentId !== undefined
      ? t.comments.find((c) => c.id === commentId)
      : undefined;
  return {
    threads,
    open: t.status === "open" ? 1 : 0,
    truncated,
    ...(opts?.withCursor ? { cursor: encodeCommentCursor(latest) } : {}),
    ...(target?.ask
      ? { passMembers: passGroup(target.ask, target.author.ref) }
      : {}),
  };
}

/** Threads by newest activity (at most 500, 200 replies each) and the open count. */
export async function listComments(
  env: Env,
  proof: PageProof<"comments.read">,
  status: CommentStatus | "all",
  viewer: CommentViewer,
  since?: {
    since?: string;
    withCursor?: boolean;
    answeredSince?: never;
    mentionedSince?: never;
    compact?: never;
  },
): Promise<CommentList>;
/** #2688: with `compact`, a small list of the answers and mentions since. Without it, the threads that hold one. */
export async function listComments(
  env: Env,
  proof: PageProof<"comments.read">,
  status: CommentStatus | "all",
  viewer: CommentViewer,
  since: CommentsSince,
): Promise<CommentList | CompactCommentList>;
export async function listComments(
  env: Env,
  proof: PageProof<"comments.read">,
  status: CommentStatus | "all",
  viewer: CommentViewer,
  since?: CommentsSince,
): Promise<CommentList | CompactCommentList> {
  // The page comes from the proof the route or the MCP tool minted for the
  // request's caller; there is no page-id form (attack round 3, S2).
  const artifactId = pageOf(proof, "comments.read");
  const sinceIso =
    since?.since !== undefined ? decodeCommentCursor(since.since) : undefined;
  const withCursor = since?.withCursor === true || sinceIso !== undefined;
  // A full read repairs the asks index (#1623); never fails the read. The rows
  // are read first, so the threads are never older than the rows they are
  // compared with. Skip on a `since` delta read: partial threads are not the full set.
  const fullRead = status === "all" && sinceIso === undefined;
  const rows = fullRead ? await askRows(env, artifactId) : null;
  // The threads come from the page-reads module: what this returns is
  // released only after its recheck of the caller as they are now.
  return readCommentThreads(
    env,
    proof,
    { status, ...(sinceIso !== undefined ? { since: sinceIso } : {}) },
    async (r) => {
      if (rows)
        await reconcileAsks(env, artifactId, r.threads, r.truncated, rows);
      return presentList(env, artifactId, viewer, since, withCursor, r);
    },
  );
}

/** listComments' response from the stored list, masked for the viewer. */
async function presentList(
  env: Env,
  artifactId: string,
  viewer: CommentViewer,
  since: CommentsSince | undefined,
  withCursor: boolean,
  r: StoredList,
): Promise<CommentList | CompactCommentList> {
  const cursor = withCursor ? { cursor: encodeCommentCursor(r.latest) } : {};
  const a = since?.answeredSince;
  const m = since?.mentionedSince;
  if (a === undefined && m === undefined)
    return {
      threads:
        r.threads.length === 0
          ? []
          : await threadViews(env, artifactId, r.threads, viewer),
      open: r.open,
      truncated: r.truncated,
      ...cursor,
    };
  let callerRoleIds: Set<string> | undefined;
  if (m !== undefined && viewer.userId && viewer.agent?.identity) {
    const face = (
      await agentFacesOf(env, viewer.userId, [viewer.agent.identity.identityId])
    ).get(viewer.agent.identity.identityId);
    const held = (face?.intervals ?? [])
      .filter((iv) => iv.until === null)
      .map((iv) => iv.roleId);
    if (held.length > 0) callerRoleIds = new Set(held);
  }
  const hit = (c: StoredComment): boolean =>
    (a !== undefined && answeredHit(c, viewer, a)) ||
    (m !== undefined && mentionHit(c, viewer, m, callerRoleIds));
  const threads = r.threads.filter((t) => t.comments.some(hit));
  const views = await threadViews(env, artifactId, threads, viewer);
  if (!since?.compact)
    return { threads: views, open: r.open, truncated: r.truncated, ...cursor };
  const answers: CompactAnswer[] = [];
  const mentions: CompactMention[] = [];
  // Every field comes from the view `v`, which is already masked for this
  // viewer (maskBody, #1822; maskHeld, #2577). A comment held for the viewer's
  // person is left out whole: it carries nothing the viewer may read yet.
  threads.forEach((t, ti) => {
    t.comments.forEach((c, ci) => {
      const v = views[ti]?.comments[ci];
      if (!v || maskedFor(c, viewer)) return;
      const ans = v.ask?.answer;
      if (a !== undefined && v.ask && ans && answeredHit(c, viewer, a))
        answers.push({
          threadId: t.id,
          commentId: c.id,
          question: v.ask.question,
          ...(v.ask.shape ? { shape: v.ask.shape } : {}),
          ...(ans.startedFromOptionId
            ? { startedFromOptionId: ans.startedFromOptionId }
            : {}),
          ...(ans.ownWords !== undefined
            ? { ownWords: ans.ownWords.text }
            : ans.optionId !== undefined
              ? {
                  optionId: ans.optionId,
                  label:
                    v.ask.options.find((o) => o.id === ans.optionId)?.label ??
                    ans.optionId,
                }
              : {}),
          at: ans.at,
          by: ans.by.name,
          yes: ans.yes === true,
          ...(ans.workChoice ? { workChoice: true } : {}),
        });
      if (m !== undefined && mentionHit(c, viewer, m, callerRoleIds))
        mentions.push({
          threadId: t.id,
          commentId: c.id,
          at: c.createdAt,
          by: v.author.name,
          excerpt: v.body.slice(0, EXCERPT_MAX),
        });
    });
  });
  const byAt = (x: { at: string }, y: { at: string }) =>
    Date.parse(x.at) - Date.parse(y.at);
  return {
    ...(a !== undefined ? { answers: answers.sort(byAt) } : {}),
    ...(m !== undefined ? { mentions: mentions.sort(byAt) } : {}),
    truncated: r.truncated,
    ...cursor,
  };
}

/**
 * #2512: repairs the artifact's asks index from its Durable Object (the same
 * reconcile a full comments read runs). True only when the read and the write
 * both succeeded and the list was complete (not truncated): only then does a
 * row still unfilled mean the comment is not an open ask.
 */
export async function repairAsks(
  env: Env,
  artifactId: string,
): Promise<boolean> {
  const rows = await askRows(env, artifactId);
  if (!rows) return false;
  let r: Awaited<ReturnType<ReturnType<typeof stub>["commentsList"]>>;
  try {
    r = await call(() => stub(env, artifactId).commentsList("all"));
  } catch (e) {
    logWarn("asks_repair_read_failed", e, { artifactId });
    return false;
  }
  if (r.truncated) {
    await reconcileAsks(env, artifactId, r.threads, true, rows);
    return false;
  }
  return reconcileAsks(env, artifactId, r.threads, false, rows);
}

/**
 * #2512: the asker of each inbox ask as the comments API shows them to
 * `viewer` (the same builder, so masking and current agent names apply alike).
 * One call for all of them.
 */
export async function askerFaces(
  env: Env,
  viewer: CommentViewer,
  actors: StoredActor[],
  /** #3544: per-actor timestamps (ISO strings) so moved roles resolve to the role held when written. */
  at?: ReadonlyArray<string | null | undefined>,
): Promise<CommentAuthor[]> {
  const ids = new Set<string>();
  for (const a of actors) if (a.kind === "user") ids.add(a.ref);
  const ctx = await ctxFor(
    env,
    ids,
    actors.some((a) => a.agent),
    { comments: [], actors },
    viewer,
  );
  return actors.map((a, i) => authorView(a, viewer, ctx, at?.[i]));
}

// ------------------------------------------------------------------- writes

/** Where a new comment's `comment` notice goes: after the response when there is a ctx. */
export type Announce = {
  /** The artifact's current version, named in the notice. */
  version: number;
  ctx?: Pick<ExecutionContext, "waitUntil">;
  /** #3565: user ids newly granted access by composer `sharePeople` in this write. */
  shared?: ReadonlyMap<string, "commenter" | "viewer">;
};

/** Followers hear of a new comment (once, never the author's own agents); never throws. */
const announce = async (
  env: Env,
  artifactId: string,
  who: CommentWho,
  after: Announce | undefined,
  /** The comment's mentions and ask: those agents already heard of it. */
  r: Resolved | undefined,
) => {
  // #2559: only a person typing tells other people's follower agents (the
  // author's own agents never hear it), not an outside member, and each one
  // told takes a slot from the mention limits (over them, it is not told).
  if (!after || !typedByPerson(who) || who.kind !== "user") return;
  if (await isOutsideMember(env, who.id)) return;
  const gate = (r && gateOf(env, who, r)) ?? new MentionGate(env, who.id);
  const permit = async (receiver: string) =>
    (await decide(env, who.id, receiver, artifactId)) === "deliver" &&
    (await gate.take(receiver));
  return inBackground(
    after.ctx,
    notifyCommented(
      env,
      artifactId,
      after.version,
      who.id,
      Date.now(),
      new Set((r?.agents ?? []).map((x) => addressKey(x.agent.address))),
      permit,
    ),
  );
};

/** Emails the people a new thread or reply concerns (#1467), after the response; never throws. */
const emailPeople = (
  env: Env,
  artifactId: string,
  threadId: string,
  comment: StoredComment | undefined,
  reply: boolean,
  after: Announce | undefined,
) =>
  after && comment
    ? inBackground(
        after.ctx,
        Promise.all([
          // #2512 S2: the same people, in their inbox (no email setting needed).
          recordCommentItems(env, { artifactId, threadId, comment, reply }),
          emailCommentRecipients(env, {
            artifactId,
            threadId,
            comment,
            reply,
            ...(after.shared ? { shared: after.shared } : {}),
          }),
        ]),
      )
    : undefined;

/** Validated comment extras shared by the browser routes and MCP tools. */
export type CommentExtras = {
  mentions?: KeyRef[];
  /** #2770: people to @mention, by user id. */
  people?: string[];
  personLabels?: Record<string, string>;
  ask?: AskInput;
  /** #2508: pictures to attach (reserved with R.commentPictures): the caller's own, uploaded, unattached, on this artifact. */
  pictures?: CommentPictureRef[];
  /** #2577: a reply only: the comment (same thread) the replying agent is answering; kept only if provable (comments-store askedByOf). */
  requestCommentId?: string;
};

/** Who may mention and ask. `moderator`: the owner or an editor. */
export type ExtrasOpts = {
  mobile?: MobileRequest;
  /** MCP only. New threads use the preallocated id for the shared wake cap. */
  siblingMentions?: { names: string[]; threadId: string };
  moderator?: boolean;
  /** #3376 part 2: caller has "share" permission on the artifact. */
  canShare?: boolean;
  reaskSplit?: boolean;
  /** #3376 part 2: interactive browser session may mention inside members who can't read the page yet (unnotified). */
  allowUnsharedPeople?: boolean;
  /** Followers hear of the new comment (#682); absent: nobody is told. */
  after?: Announce;
  /** #2478: called with the comment as stored (its mention rows included), before the view is built. */
  written?: (c: StoredComment) => void;
  /** #4142: called right after the thread row is persisted in the DO (before view/post-write reads), for caller rollback. */
  onThreadWritten?: (threadId: string, rootCommentId: string) => void;
  /** #5424: called with the selected page agent when a new thread notifies it. */
  onPageAgent?: (agent: RosterAgent) => void;
  /** #2511: the request's own caller, for a replacement on another artifact. */
  caller?: Caller;
  /** #3882: reply mirrors an own-words decision already indexed on the ask. */
  ownWordsMirror?: boolean;
  /** #3846/#1218: server-authored metadata for an always-on global memory proposal card. */
  memoryProposal?: MemoryProposalMeta;
  connectorApproval?: Approval;
  /** Internal only. Set before the card is visible to the client. */
  irreversible?: true;
  /** #1218: server-preallocated thread & root comment IDs so D1 bindings exist BEFORE the DO card becomes answerable. */
  preallocatedIds?: { threadId: string; commentId: string };
};

type Resolved = {
  /** A self-mention must not fall through to the page publisher. */
  skipPage?: boolean;
  extras: NewExtras | undefined;
  /** Every agent the comment reaches, once, with why (ask beats mention). */
  agents: { agent: RosterAgent; kind: CommentNoticeKind }[];
  mentions: string[];
  /** #2770: the people @mentioned, resolved (each can read the artifact). */
  people?: string[];
  /** Private tokens used by older composers, never sent to the comment store. */
  personMasks?: [string, string][];
  /** What the stored mention rows are: plain mentions, or the agents a reply to the asker reached (#1614). */
  mentionKind: "mention" | "asker";
  participants: StoredParticipant[];
  /** #2577: agents of other people this comment's delivery is held for (their person has not allowed the sender). */
  held?: { agent: HeldAgent; way: string }[];
  /** #2559: a non-fatal notice for the response (a mention over the limit). */
  notice?: string;
  /** #2559: this comment's draw on the mention limits (one sender slot per comment). */
  gate?: MentionGate;
  /** #2511: an ask on another artifact this comment's ask replaces; it is withdrawn once this one is posted. */
  crossReplace?: ReplacesRef;
  /** #2536: optional same-page `[data-oa-ask="<key>"]` slot key requested on `ask.slot`. */
  slot?: string;
};

/** The people whose agent an ask is held for: their rows in the asks index open only when they allow it. */
const heldAskOwners = (
  held: { agent: HeldAgent; way: string }[] | undefined,
): Set<string> =>
  new Set(
    (held ?? []).filter((h) => h.way === "ask").map((h) => h.agent.owner),
  );

/** An agent of another person, as a held delivery stores it. */
const heldAgentOf = (a: RosterAgent): HeldAgent => ({
  key: a.key,
  name: a.address.name,
  owner: a.userId,
  namespace: a.address.namespace,
});

/** The comment's mention-limit gate: made once per comment, by its author. */
const gateOf = (env: Env, who: CommentWho, r: Resolved): MentionGate | null => {
  if (who.kind !== "user") return null;
  r.gate ??= new MentionGate(env, who.id);
  return r.gate;
};

/** A comment a person typed in the web app: no token, no agent (#1797). */
const typedByPerson = (who: CommentWho): boolean =>
  who.kind === "user" && who.typed === true && !who.agent;

const participantOf = (a: RosterAgent): StoredParticipant => ({
  ...storedAgent(a),
  namespace: a.address.namespace,
});

/**
 * #1900: an agent that comments joins the thread, but only one the server
 * identified (#1822): that proof gives the exact bus address. An agent with no
 * identity (a legacy token, an unlinked grant) cannot be told apart from the
 * member's other agents, so it does not join by commenting.
 */
async function authorParticipantWithKeys(
  env: Env,
  artifactId: string,
  who: CommentWho,
): Promise<{ participants: StoredParticipant[]; keys: string[] }> {
  const id = who.kind === "user" ? who.agent?.identity : undefined;
  if (who.kind !== "user" || !id) return { participants: [], keys: [] };
  if (isHostedAiIdentity(id)) {
    return {
      participants: [
        {
          kind: "agent",
          key: HOSTED_AI_AGENT_KEY,
          name: HOSTED_AI_AGENT_NAME,
          owner: who.id,
          namespace: HOSTED_AI_IDENTITY_NAMESPACE,
          identity: {
            identityId: HOSTED_AI_IDENTITY_ID,
            kind: HOSTED_AI_IDENTITY_KIND,
          },
        },
      ],
      keys: [HOSTED_AI_AGENT_KEY],
    };
  }
  const keys = new Set<string>();
  const address = { namespace: id.namespace, name: id.name };
  const validSession = BusAddressSchema.safeParse(address).success;
  const sessionKey = validSession
    ? await agentKey(artifactId, who.id, address)
    : undefined;
  if (sessionKey) keys.add(sessionKey);
  const face = (await agentFacesOf(env, who.id, [id.identityId])).get(
    id.identityId,
  );
  const held = face?.intervals?.filter((r) => r.until === null) ?? [];
  for (const r of held) {
    const rAddr = { namespace: r.namespace, name: r.role };
    if (BusAddressSchema.safeParse(rAddr).success)
      keys.add(await roleKey(artifactId, who.id, r.namespace, r.roleId));
  }
  const role = held.find((r) => r.namespace === id.namespace) ?? held[0];
  if (role) {
    const roleAddress = { namespace: role.namespace, name: role.role };
    if (!BusAddressSchema.safeParse(roleAddress).success)
      return { participants: [], keys: [...keys] };
    return {
      participants: [
        {
          kind: "agent",
          key: await roleKey(artifactId, who.id, role.namespace, role.roleId),
          name: role.role,
          owner: who.id,
          namespace: role.namespace,
          lastFace: storedFace(linkedFields(id, false)),
        },
      ],
      keys: [...keys],
    };
  }
  if (!sessionKey) return { participants: [], keys: [...keys] };
  return {
    participants: [
      {
        kind: "agent",
        key: sessionKey,
        name: id.name,
        owner: who.id,
        namespace: id.namespace,
        identity: { identityId: id.identityId, kind: id.kind },
      },
    ],
    keys: [...keys],
  };
}

async function authorParticipant(
  env: Env,
  artifactId: string,
  who: CommentWho,
): Promise<StoredParticipant[]> {
  return (await authorParticipantWithKeys(env, artifactId, who)).participants;
}

/**
 * #2610: the agent that published the page's current version, as GET
 * R.artifact shows it to a member: its roster key and name, the person it
 * acts for by public name, and whether it is the viewer's own. Null for a page
 * a person published, an agent that is gone (see pagePublisher), or a viewer
 * who may not wake it (outside member or owner's outside requests turned off).
 * Never throws.
 */
export async function pageAgentFor(
  env: Env,
  a: Pick<ArtifactRow, "id" | "currentVersion">,
  viewerId: string,
): Promise<PageAgent | null> {
  try {
    const p = await pagePublisher(env, a, {
      kind: "user",
      id: viewerId,
      typed: true,
    });
    if (!p) return null;
    if (p.userId !== viewerId) {
      if (await isOutsideMember(env, viewerId)) return null;
      if (!(await agentRequestsOn(env, p.userId))) return null;
    }
    const owner = await getUser(env, p.userId);
    return {
      key: p.key,
      name: p.name,
      for: (owner && shownName(owner)) || "Member",
      me: p.userId === viewerId,
      ...(p.hosted ? { hosted: p.hosted } : {}),
      ...(p.linked !== undefined ? { linked: p.linked } : {}),
      ...(p.product ? { product: p.product } : {}),
      ...(p.appKind ? { appKind: p.appKind } : {}),
      ...(p.animal ? { animal: p.animal } : {}),
      ...(p.avatar ? { avatar: p.avatar } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * #4286: whether the artifact has an explicit linked_agent override.
 * Returns `undefined` when no override exists (fall through to version publisher),
 * `null` for an explicit unlink, or the override's PageAgent for an explicit link.
 */
export async function linkedAgentOverride(
  env: Env,
  artifactId: string,
  viewerId: string,
): Promise<PageAgent | null | undefined> {
  const row = await readLinkedAgentOverrideRow(env, artifactId);
  if (!row?.updatedAt) return undefined;
  if (!row.identity) return null;
  // There's an identity; resolve it to a PageAgent the same way pageAgentFor does.
  const a = { id: artifactId, currentVersion: 0 };
  try {
    const p = await pagePublisher(
      env,
      a,
      { kind: "user", id: viewerId, typed: true },
      row,
    );
    if (!p) return null;
    if (p.userId !== viewerId) {
      if (await isOutsideMember(env, viewerId)) return null;
      if (!(await agentRequestsOn(env, p.userId))) return null;
    }
    const owner = await getUser(env, p.userId);
    return {
      key: p.key,
      name: p.name,
      for: (owner && shownName(owner)) || "Member",
      me: p.userId === viewerId,
      ...(p.hosted ? { hosted: p.hosted } : {}),
      ...(p.linked !== undefined ? { linked: p.linked } : {}),
      ...(p.product ? { product: p.product } : {}),
      ...(p.appKind ? { appKind: p.appKind } : {}),
      ...(p.animal ? { animal: p.animal } : {}),
      ...(p.avatar ? { avatar: p.avatar } : {}),
    };
  } catch {
    return null;
  }
}

/** The key of a roster agent (comment-agents.ts agentKey). */
const AGENT_KEY = /^agent:[0-9a-f]{32}$/;

const unknownKey = (key: string) =>
  new ApiError("bad_request", `Unknown agent or person: ${key}`);

// #5062. CCs are neither mentions nor voters. Only this person's own
// roster counts, including held roles. Session keys bind to an identity
// now, so a later agent reusing the name cannot receive the decision.
export async function askNotifyTargets(
  env: Env,
  artifactId: string,
  userId: string,
) {
  const user = await getUser(env, userId);
  if (!user || !(await decisionSubscriptionsEnabled(env, user)))
    throw new ApiError("not_found", "Ask decision subscriptions are disabled.");
  const access = await accessLevel(env, callerOf(user), artifactId);
  if (!access || access.sealed) throw new ApiError("not_found", "Not found");
  const own = await viewerRosterAgents(env, artifactId, userId, true);
  return own.filter(
    (a) =>
      a.userId === userId &&
      !a.vacant &&
      ((a.online && a.linked) || !!roleIdFromKey(a.key)),
  );
}

async function resolveAskNotify(
  env: Env,
  artifactId: string,
  userId: string,
  refs: KeyRef[],
): Promise<StoredAgent[]> {
  const own = await askNotifyTargets(env, artifactId, userId);
  return Promise.all(
    [...new Set(refs.map((r) => r.key))].map(async (key) => {
      const target = own.find((a) => a.key === key);
      if (!target) throw unknownKey(key);
      if (roleIdFromKey(key)) return storedAgent(target);
      const identity = await agentIdentityOf(env, userId, target.address);
      if (!identity) throw unknownKey(key);
      return storedAgent(target, identity);
    }),
  );
}

// #4732: resolve MCP mentions only from the caller's own live snapshot.
// A held role and its public session name both address the same role key.
async function siblingTargets(
  env: Env,
  artifactId: string,
  who: Extract<CommentWho, { kind: "user" }>,
  names: string[],
  explicit: KeyRef[],
) {
  const own = (await viewerRosterAgents(env, artifactId, who.id)).filter(
    (a) => a.userId === who.id && a.online,
  );
  const targets = new Map<string, RosterAgent>();
  const aliases = new Set<string>();
  for (const { key } of explicit) {
    const a = own.find((a) => a.key === key);
    if (!a) throw unknownKey(key);
    targets.set(key, a);
    aliases.add(a.name.toLowerCase());
    if (a.session) aliases.add(a.session.toLowerCase());
  }
  const id = who.agent?.identity;
  for (const name of names) {
    if (aliases.has(name)) continue;
    const matches = own.filter(
      (a) => a.name.toLowerCase() === name || a.session?.toLowerCase() === name,
    );
    const local = matches.filter((a) => a.address.namespace === id?.namespace);
    const scope = local.length ? local : matches;
    const roles = scope.filter(
      (a) => roleIdFromKey(a.key) && a.name.toLowerCase() === name,
    );
    const best = roles.length ? roles : scope;
    // Never guess between equally good matches in different namespaces.
    if (best.length === 1 && best[0]) targets.set(best[0].key, best[0]);
  }
  const selected = [...targets.values()];
  // A role may hide its holder's session name. Check the proven identity's
  // current role intervals as well as the visible session address.
  const face =
    id && selected.some((a) => roleIdFromKey(a.key))
      ? (await agentFacesOf(env, who.id, [id.identityId])).get(id.identityId)
      : undefined;
  const self = (id?.name ?? who.agent?.name)?.toLowerCase();
  const agents: RosterAgent[] = [];
  const skipped: string[] = [];
  for (const a of selected) {
    const roleId = roleIdFromKey(a.key);
    const heldByAuthor =
      roleId &&
      face?.intervals?.some((r) => r.until === null && r.roleId === roleId);
    const sameSession =
      self &&
      (!id || a.address.namespace === id.namespace) &&
      (a.name.toLowerCase() === self || a.session?.toLowerCase() === self);
    if (heldByAuthor || sameSession) skipped.push(a.key);
    else agents.push(a);
  }
  return { agents, skipped };
}

/**
 * Checks and resolves mentions and ask. 403 forbidden unless the
 * caller is the owner or an editor (mentions) or a signed-in person
 * (ask); 400 bad_request for a key that is no agent following the artifact
 * (mentions) or no such agent or person who can read it (ask).
 */
async function resolveExtras(
  env: Env,
  artifactId: string,
  who: CommentWho,
  x: CommentExtras,
  opts: ExtrasOpts,
): Promise<Resolved> {
  const none: Resolved = {
    extras: undefined,
    agents: [],
    mentions: [],
    mentionKind: "mention",
    participants: [],
  };
  const siblings =
    opts.siblingMentions && who.kind === "user"
      ? await siblingTargets(
          env,
          artifactId,
          who,
          opts.siblingMentions.names,
          x.mentions ?? [],
        )
      : undefined;
  if (siblings?.skipped.length) none.skipPage = true;
  const mentionCount = siblings?.agents.length ?? x.mentions?.length ?? 0;
  const wantsPeople = (x.people?.length ?? 0) > 0;
  const wantsTargets = mentionCount > 0 || wantsPeople;
  if (!wantsTargets && !x.ask) return none;
  // #2770: people count toward the same per-comment mention cap as agents.
  if (mentionCount + (x.people?.length ?? 0) > MENTIONS_MAX)
    throw new ApiError(
      "bad_request",
      `A comment mentions at most ${MENTIONS_MAX} agents and people together`,
    );
  // A hosted assistant can ask its own user to approve a personal connector
  // write on a shared page. Ordinary Asks still require owner/editor access.
  const personalApproval =
    opts.connectorApproval &&
    opts.irreversible &&
    who.kind === "user" &&
    who.agent?.hosted &&
    x.ask?.to?.length === 1 &&
    x.ask.to[0]?.key === "me" &&
    !wantsTargets;
  if (x.ask && !opts.moderator && !personalApproval)
    throw new ApiError(
      "forbidden",
      "Only the owner and editors can ask. Drop it, or post a plain comment.",
    );
  if (wantsTargets && who.kind !== "user")
    throw new ApiError(
      "forbidden",
      "Only signed-in members can mention. Drop it, or post a plain comment.",
    );
  if (
    wantsTargets &&
    !opts.moderator &&
    who.kind === "user" &&
    ((await isGuestMember(env, who.id)) || (await isOutsideMember(env, who.id)))
  )
    throw new ApiError(
      "forbidden",
      "Only team members can mention here. Drop it, or post a plain comment.",
    );
  if (x.ask && who.kind !== "user")
    throw new ApiError("forbidden", "Log in to ask a question");
  const parsed = x.ask ? AskInputSchema.safeParse(x.ask) : null;
  if (parsed && !parsed.success)
    throw new ApiError("bad_request", "Invalid ask", parsed.error.issues);
  const askIn = parsed?.success ? parsed.data : undefined;
  if (askIn?.slot) await assertSlotAvailable(env, artifactId, askIn.slot);
  const viewerId = who.kind === "user" ? who.id : null;
  const roster =
    siblings && !askIn
      ? []
      : await agentRoster(env, artifactId, viewerId, false);
  // The viewer's own running agents (#1535) are keyed by a hash of their
  // address, so a key the follows do not hold can only be resolved by reading
  // the viewer's hub. That read happens once per POST (memoised), only for a
  // key shaped like an agent key that the follows do not hold: a mention of a
  // follower, an ask to a person or a junk key costs D1 alone. busView bounds
  // the read at BUS_HUB_TIMEOUT_MS (a stalled hub then reads as an unknown
  // key). It sits OUTSIDE the POST's NOTICE_BUDGET_MS, so the worst case is
  // about that bound plus the budget (about 4.5 s), and it runs before the
  // rate-limit take: a thread's take is tied to the anchor check and a reply's
  // sits in the DO write, so moving it ahead of this read is not a small change.
  // Only the viewer's own agents, never another member's.
  let own: Promise<RosterAgent[]> | undefined;
  let roles: Promise<RosterAgent[]> | undefined;
  const find = async (key: string): Promise<RosterAgent | undefined> => {
    const a = roster.find((r) => r.key === key);
    if (a || !viewerId) return a;
    if (isHostedAiAgentKey(key)) {
      const u = await getUser(env, viewerId);
      if (!isEligibleForHostedAi(env, u) || !(await isHostedAiEnabled(env, u)))
        return;
      const [personalization, defaultModel] = await Promise.all([
        u && (await isAssistantPersonalizationEnabled(env, u))
          ? getAssistantIdentity(env, viewerId)
          : Promise.resolve(null),
        u && (await isFrontierModelsEnabled(env, u))
          ? getAssistantDefaultModel(env, viewerId, { frontierOn: true }).then(
              (pref) => pref.model,
            )
          : Promise.resolve(HOSTED_AI_DEFAULT_MODEL),
      ]);
      return {
        ...hostedAiRosterEntry(
          defaultModel,
          env.HOSTED === "1",
          personalization,
        ),
        userId: viewerId,
        address: {
          namespace: HOSTED_AI_IDENTITY_NAMESPACE,
          name: personalization?.handle ?? HOSTED_AI_AGENT_NAME,
        },
        identityId: HOSTED_AI_IDENTITY_ID,
      };
    }
    if (roleIdFromKey(key)) {
      roles ??= agentRoster(env, artifactId, viewerId, true, true);
      return (await roles).find((r) => r.key === key);
    }
    if (!AGENT_KEY.test(key)) return;
    own ??= viewerRosterAgents(env, artifactId, viewerId);
    return (await own).find((r) => r.key === key);
  };
  const agentOf = async (key: string): Promise<RosterAgent> => {
    const a = await find(key);
    if (!a) throw unknownKey(key);
    return a;
  };
  const mentioned: RosterAgent[] = siblings?.agents ?? [];
  if (!siblings) {
    for (const key of new Set((x.mentions ?? []).map((m) => m.key)))
      mentioned.push(await agentOf(key));
  }
  // #2770: people by user id, never through the agent resolver. A guest or an
  // outside member names no one. Each must be able to read the artifact now;
  // anyone else (unknown, removed, no access) is the same refusal, so the
  // answer never says whether they exist.
  const people: string[] = [];
  const personMasks: [string, string][] = [];
  const anonymousLabels: Record<string, string> = {};
  const unsharedPeople: string[] = [];
  let personLabels = x.personLabels;
  if (wantsPeople) {
    const addresses = new Map<string, string>();
    if (
      viewerId &&
      ((await isGuestMember(env, viewerId)) ||
        (await isOutsideMember(env, viewerId)))
    )
      throw new ApiError(
        "forbidden",
        "Only the owner and editors can mention or ask. Drop it, or post a plain comment.",
      );
    for (const id of new Set(x.people)) {
      const user = isId(id) ? await getUser(env, id) : null;
      if (!user || (user.status ?? "active") !== "active") throw unknownKey(id);
      const canRead = Boolean(
        await accessLevel(env, callerOf(user), artifactId),
      );
      if (!canRead) {
        if (!opts.allowUnsharedPeople || isOutsideUser(env, user))
          throw unknownKey(id);
        unsharedPeople.push(user.id);
      }
      people.push(user.id);
      addresses.set(id, user.email);
      if (user.lastSeenAt === null && user.name === user.email) {
        // Keep @Member bound to this person after they sign in and set a handle.
        anonymousLabels[id] = "Member";
      }
    }
    if (!personLabels) {
      const { results } = await stmt(
        env.DB,
        "select id, handle from users where id in (select value from json_each(?)) and handle is not null",
      )
        .bind(JSON.stringify(people))
        .all<{ id: string; handle: string }>();
      personLabels = {
        ...anonymousLabels,
        ...Object.fromEntries(results.map((row) => [row.id, row.handle])),
      };
    }
    for (const [id, email] of addresses) {
      const label = personLabels[id] ?? "Member";
      personMasks.push([id, label], [email, label]);
    }
  }
  let ask: NewExtras["ask"];
  let crossReplace: ReplacesRef | undefined;
  let replacesByRole = false;
  const asked: RosterAgent[] = [];
  if (askIn) {
    const notify =
      askIn.notify && viewerId
        ? await resolveAskNotify(env, artifactId, viewerId, askIn.notify)
        : undefined;
    const to: StoredParty[] = [];
    for (const { key } of askIn.to) {
      if (to.some((p) => p.key === key)) continue;
      const a = await find(key);
      if (a) {
        to.push(storedAgent(a));
        asked.push(a);
        continue;
      }
      // A person who can read the artifact now.
      // #3066: `me` is the person the caller acts for (a user caller only).
      const uid = key === "me" ? viewerId : key;
      const user = uid && isId(uid) ? await getUser(env, uid) : null;
      if (!user || !(await accessLevel(env, callerOf(user), artifactId)))
        throw unknownKey(key);
      if (to.some((p) => p.key === user.id)) continue;
      to.push({ kind: "user", key: user.id });
    }
    // #2381: who decides. Default: the asker's own user (nothing stored). Naming
    // someone else needs a member who can edit the page, and never on an ask
    // that names an action; the asker's own user stays on the ask to take it back.
    let decider: string | undefined;
    const askerId = who.kind === "user" ? who.id : "";
    const deciderKey =
      askIn.decider?.key === "me" ? askerId : askIn.decider?.key;
    // #3801: a reason says why someone else decides: refuse it for the default.
    if (askIn.decider?.reason !== undefined && deciderKey === askerId)
      throw new ApiError(
        "bad_request",
        "A decider reason needs a decider other than you: drop `reason`",
      );
    if (askIn.decider && deciderKey !== askerId) {
      if (askIn.options.some((o) => o.action))
        throw new ApiError(
          "bad_request",
          "An ask that names an action is decided by you: drop `decider`",
        );
      const dk = deciderKey ?? "";
      const du = isId(dk) ? await getUser(env, dk) : null;
      const dl = du ? await accessLevel(env, callerOf(du), artifactId) : null;
      if (!du || !eligibleDecider(du, dl?.level))
        throw new ApiError(
          "bad_request",
          "A decider must be a member who can edit this page",
        );
      decider = du.id;
      const addressed = (id: string) => to.some((p) => addresseeOf(p) === id);
      if (!addressed(du.id)) to.push({ kind: "user", key: du.id });
      if (!addressed(askerId)) to.push({ kind: "user", key: askerId });
      if (to.length > ASK_TO_MAX)
        throw new ApiError(
          "bad_request",
          `An ask names at most ${ASK_TO_MAX} people, the decider and you included`,
        );
    }
    // A risky ask goes to the asker's own user only: nobody else's pick or
    // passkey settings can stand in for theirs.
    if (
      askIn.options.some((o) => o.action) &&
      addressees(to).some((id) => id !== askerId)
    )
      throw new ApiError(
        "bad_request",
        "An ask that names an action goes to you only: drop the other people",
      );
    const sameReplaceId =
      typeof askIn.replaces === "string"
        ? askIn.replaces
        : askIn.replaces && askIn.replaces.artifactId === artifactId
          ? askIn.replaces.commentId
          : undefined;
    // #2864: no ask needs a passkey for now, so the server sets no `confirm`.
    ask = {
      ...(opts.irreversible ? { irreversible: true as const } : {}),
      ...(opts.connectorApproval
        ? {
            connectorApproval: opts.connectorApproval,
            irreversible: true as const,
          }
        : {}),
      ...(opts.memoryProposal ? { memoryProposal: opts.memoryProposal } : {}),
      question: askIn.question,
      options: askIn.options.sort(
        (a, b) => Number(!!b.picture) - Number(!!a.picture),
      ),
      ...(askIn.recommended ? { recommended: askIn.recommended } : {}),
      to,
      ...(notify ? { notify } : {}),
      ...(decider ? { decider } : {}),
      ...(decider && askIn.decider?.reason
        ? { chosenReason: askIn.decider.reason }
        : {}),
      ...(sameReplaceId ? { replaces: sameReplaceId } : {}),
    };
    const replaceRef =
      sameReplaceId && !opts.reaskSplit
        ? ({
            artifactId,
            threadId: null,
            commentId: sameReplaceId,
          } as const)
        : askIn.replaces &&
            typeof askIn.replaces !== "string" &&
            askIn.replaces.artifactId !== artifactId
          ? askIn.replaces
          : undefined;
    if (replaceRef) {
      replacesByRole = await checkCrossReplace(
        env,
        who,
        replaceRef,
        opts.caller,
      );
      if (replaceRef.threadId !== null) crossReplace = replaceRef;
    }
  }
  const agents = new Map<string, Resolved["agents"][number]>();
  for (const a of mentioned) agents.set(a.key, { agent: a, kind: "mention" });
  for (const a of asked) agents.set(a.key, { agent: a, kind: "ask" });
  // An ask to the same key must not restore a skipped self-mention.
  for (const key of siblings?.skipped ?? []) agents.delete(key);
  // #2559: guards on waking another person's agent (mention or ask).
  let notice: string | undefined;
  const others = [...agents.values()].filter(
    (e) => e.agent.userId !== viewerId,
  );
  const held: { agent: HeldAgent; way: string }[] = [];
  const gate = gateOf(env, who, none);
  // A guest wakes no agent, their own included: the same refusal as a
  // viewer who may not mention.
  if (agents.size > 0 && viewerId && (await isGuestMember(env, viewerId)))
    throw new ApiError(
      "forbidden",
      "Only the owner and editors can mention or ask. Drop it, or post a plain comment.",
    );
  if (others.length > 0) {
    // #3376: other people's agents stay owner and editor only.
    if (!opts.moderator)
      throw new ApiError(
        "forbidden",
        "Only the owner and editors can mention other people's agents.",
      );
    // 1: an outside member names only their own agents.
    if (viewerId && (await isOutsideMember(env, viewerId)))
      throw new ApiError("forbidden", OWN_AGENTS_ONLY);
    // 3: only a person typing wakes another person's agent; the mention stays
    // on the comment and reads "gone". 2: and only under the hourly limits.
    for (const e of others) {
      let wake = typedByPerson(who);
      // #2577: another person's agent takes a request only from someone on their list; else the delivery is held for their person.
      if (wake && viewerId) {
        const verdict = await decide(env, viewerId, e.agent.userId, artifactId);
        // #2577 S2: their agents hear nobody outside: refused, nothing held.
        if (verdict === "off")
          throw new ApiError(
            "forbidden",
            await onlyAnswers(env, e.agent.userId),
          );
        if (verdict === "hold") {
          // The sender's hourly limit comes first: over it, nothing is held.
          if (gate && !(await gate.takeSender())) {
            notice = TOO_MANY_MENTIONS;
            agents.delete(e.agent.key);
            continue;
          }
          held.push({
            agent: heldAgentOf(e.agent),
            way: e.kind === "ask" ? "ask" : "mention",
          });
          agents.delete(e.agent.key);
          continue;
        }
      }
      if (wake && gate && !(await gate.take(e.agent.userId))) {
        wake = false;
        notice = TOO_MANY_MENTIONS;
      }
      if (!wake) agents.delete(e.agent.key);
    }
  }
  if (opts.siblingMentions) {
    for (const target of mentioned) {
      if (
        !(await takeSiblingMention(
          env,
          artifactId,
          opts.siblingMentions.threadId,
        ))
      ) {
        // Keep the stored target. deliver() records unsent mentions as gone.
        agents.delete(target.key);
        notice =
          'Comment posted. Agent mention limit reached in this thread. Do not repost. If action is needed, message only agents whose mentions[].delivery is "gone".';
      }
    }
  }
  if (!notice && unsharedPeople.length > 0 && !opts.canShare) {
    const faces = await askerFaces(
      env,
      { userId: viewerId, short: null, guest: false },
      unsharedPeople.map((ref) => ({ kind: "user", ref })),
    );
    const names = faces.map((f) => f.name).join(", ");
    notice = `${names} can't see this page. Ask the owner to share it.`;
  }
  // #3164: a mention no longer creates a page follow; later replies reach the
  // mentioned agent through thread_reply participants (#1900).
  return {
    skipPage: none.skipPage,
    extras: {
      ...none.extras,
      ...(ask ? { ask } : {}),
      ...(opts.reaskSplit ? { reaskSplit: true } : {}),
      ...(replacesByRole ? { replacesByRole: true } : {}),
      ...(mentioned.length
        ? { mentions: mentioned.map((m) => storedAgent(m)) }
        : {}),
      // #2577: direct-ask targets that will be notified now (not held, not refused), apart from the public mentions.
      ...(asked.some((a) => agents.get(a.key)?.kind === "ask")
        ? {
            asked: asked
              .filter((a) => agents.get(a.key)?.kind === "ask")
              .map((a) => storedAgent(a)),
          }
        : {}),
      ...(people.length ? { people, personLabels, unsharedPeople } : {}),
      ...(held.length ? { held } : {}),
    },
    held,
    people,
    personMasks,
    agents: [...agents.values()],
    mentions: mentioned.map((m) => m.key),
    mentionKind: "mention",
    // #2035: an @-mention or an ask also puts back an agent a person removed.
    participants: [...agents.values()].map((x) => ({
      ...participantOf(x.agent),
      readd: true as const,
    })),
    ...(notice ? { notice } : {}),
    ...(gate ? { gate } : {}),
    ...(crossReplace ? { crossReplace } : {}),
    ...(askIn?.slot ? { slot: askIn.slot } : {}),
  };
}

/**
 * How a notice's outcome reads on the comment. A held notice waits for the
 * machine ("queued"). A dropped one found no session and reads "gone".
 */
const stateOf = (out: DeliveryState): "delivered" | "queued" | "gone" =>
  out === "delivered" ? "delivered" : out === "held" ? "queued" : "gone";

/** The most a comment POST waits, in total, for its notices to reach their hubs. */
export const NOTICE_BUDGET_MS = 2500;

/** #2577: a person's typed comment going to another person's agent from their list is remembered for "Who asked what". Best effort. */
const listedFrom = (
  env: Env,
  artifactId: string,
  c: StoredComment,
  agent: { key: string; userId: string },
): Promise<void> =>
  isTyped(c.author) && c.author.kind === "user"
    ? recordListed(env, artifactId, c.id, agent.key, agent.userId, c.author.ref)
    : Promise.resolve();

/**
 * Sends the notices of a written comment and records how each mention went. Returns the comment as then stored.
 */
async function deliver(
  env: Env,
  a: Pick<ArtifactRow, "id" | "currentVersion">,
  threadId: string,
  c: StoredComment,
  r: Resolved,
): Promise<StoredComment> {
  if (r.agents.length === 0 && r.mentions.length === 0) return c;
  const version = Math.max(1, a.currentVersion);
  const outcome = new Map<string, DeliveryState>();
  // Concurrent, and the POST waits NOTICE_BUDGET_MS at most in total: a
  // stalled hub reads "dropped" (its notice may still arrive).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<DeliveryState>((res) => {
    timer = setTimeout(() => res("dropped"), NOTICE_BUDGET_MS);
  });
  try {
    const outs = await Promise.all(
      r.agents.map(({ agent, kind }) =>
        isHostedAiAgentKey(agent.key)
          ? Promise.resolve<DeliveryState>("delivered")
          : Promise.all([
              Promise.race([
                notifyAgent(
                  env,
                  a.id,
                  version,
                  threadId,
                  c.id,
                  kind,
                  agent,
                  // Only a comment a person typed, to an agent of that same person.
                  isTyped(c.author) && c.author.ref === agent.userId,
                  c.body,
                  askPictureSummary(c.ask),
                ),
                late,
              ]),
              // Never delays delivery: the record is raced against `late` (best effort).
              Promise.race([listedFrom(env, a.id, c, agent), late]),
            ]).then(([o]) => o),
      ),
    );
    r.agents.forEach(({ agent }, i) => {
      outcome.set(agent.key, outs[i] ?? "dropped");
    });
  } finally {
    clearTimeout(timer);
  }
  // A held mention was never sent: its row stays queued ("waiting").
  const heldKeys = new Set((r.held ?? []).map((h) => h.agent.key));
  // #2577: recorded away = the hub's own read of the agent at POST time said
  // "away" AND the hub accepted the notice to wait for it ("held"). A dropped
  // notice (no session, a stalled hub, a deleted address) is never offline.
  // Where the POST read no state (a follower of another member), one targeted hub read per owner, only for a notice the bus queued.
  const sender = c.author.kind === "user" ? c.author.ref : null;
  const queued = r.agents.filter((e) => outcome.get(e.agent.key) === "held");
  const awayKeys = new Set([
    ...queued.filter((e) => e.agent.state === "away").map((e) => e.agent.key),
    ...(await observedAway(
      env,
      queued
        .filter((e) => e.agent.state === undefined && e.agent.userId !== sender)
        .map((e) => e.agent),
    )),
  ]);
  const states = [
    ...r.mentions.map((key) => ({ kind: r.mentionKind, key })),
    // #2577: a direct ask's own target rows, kept apart from the mentions.
    ...(r.extras?.asked ?? []).map(({ key }) => ({
      kind: "asked" as const,
      key,
    })),
  ]
    .filter(({ key }) => !heldKeys.has(key))
    .map(({ kind, key }) => ({
      kind,
      key,
      state: stateOf(outcome.get(key) ?? "dropped"),
      ...(awayKeys.has(key) && outcome.get(key) === "held"
        ? { away: true }
        : {}),
    }));
  if (states.length === 0) return c;
  try {
    return await call(() =>
      stub(env, a.id).commentsTargetStates({
        threadId,
        commentId: c.id,
        states,
      }),
    );
  } catch (e) {
    // Deleted between the write and here: the comment was created and the
    // notices went out, so the POST stands (a retry would notify twice).
    if (e instanceof ApiError && e.code === "not_found") {
      logInfo("comment_deleted_before_delivery_record");
      return c;
    }
    throw e;
  }
}

/**
 * #1890: `r` with the bus identity of each mentioned or asked agent,
 * read from its OWNER's hub (the roster entry's userId, validated by
 * resolveExtras, never client input). All lookups run in parallel, each bounded
 * by LINK_LOOKUP_MS, so the whole costs about one bound. A miss, a slow or a
 * failing hub leaves that party without an identity; this never throws. Run
 * after the rate-limit charge where there is one before the write.
 */
async function withIdentities(env: Env, r: Resolved): Promise<Resolved> {
  const x = r.extras;
  if (!x || (r.agents.length === 0 && !x.held?.length)) return r;
  // Held agents too (#2577): their hold keeps the identity the release proves.
  const byKey = new Map<string, { userId: string; address: BusAddress }>();
  for (const { agent: a } of x.held ?? [])
    byKey.set(a.key, {
      userId: a.owner,
      address: { namespace: a.namespace, name: a.name },
    });
  for (const { agent: a } of r.agents) byKey.set(a.key, a);
  const keys = [...byKey.keys()];
  const found = await Promise.all(
    keys.map((k) => {
      if (isHostedAiAgentKey(k)) {
        return {
          identityId: HOSTED_AI_IDENTITY_ID,
          kind: HOSTED_AI_IDENTITY_KIND,
        };
      }
      const a = byKey.get(k) as { userId: string; address: BusAddress };
      return roleIdFromKey(k)
        ? null
        : agentIdentityOf(env, a.userId, a.address);
    }),
  );
  const ids = new Map(keys.map((k, i) => [k, found[i]]));
  const put = <T extends StoredAgent>(p: T): T => {
    const identity = ids.get(p.key);
    return identity ? { ...p, identity } : p;
  };
  return {
    ...r,
    participants: r.participants.map(put),
    extras: {
      ...x,
      ...(x.mentions ? { mentions: x.mentions.map(put) } : {}),
      ...(x.asked ? { asked: x.asked.map(put) } : {}),
      ...(x.held
        ? {
            held: x.held.map((h) => {
              const identityId = ids.get(h.agent.key)?.identityId;
              return identityId
                ? { ...h, agent: { ...h.agent, identityId } }
                : h;
            }),
          }
        : {}),
      ...(x.ask
        ? {
            ask: {
              ...x.ask,
              to: x.ask.to.map((p) => (p.kind === "agent" ? put(p) : p)),
            },
          }
        : {}),
    },
  };
}

function claimCommentPictures(
  env: Env,
  artifactId: string,
  who: CommentWho,
  viewer: CommentViewer,
  pictures: CommentPictureRef[],
  ask?: { options: AskOption[]; confirm?: "passkey" },
) {
  const options =
    ask?.options.flatMap((o) => (o.picture ? [o.picture] : [])) ?? [];
  if (!pictures.length && !options.length) return null;
  if (who.kind !== "user" || viewer.guest)
    throw new ApiError("forbidden", "Log in as a member to add pictures");
  if (options.length && ask?.confirm)
    throw new ApiError(
      "bad_request",
      "A passkey ask cannot carry option pictures",
    );
  return claimPictures(env, artifactId, who.id, pictures, options);
}

/** A new thread: `raw` is the anchor as posted, `body` the first comment. 201 Thread. */
async function addThreadInner(
  env: Env,
  a: Pick<ArtifactRow, "id" | "format" | "currentVersion"> & { doc?: number },
  who: CommentWho,
  viewer: CommentViewer,
  raw: {
    anchor: unknown;
    body: unknown;
    notifyPageAgent?: boolean;
  } & CommentExtras,
  opts: ExtrasOpts = {},
): Promise<Thread> {
  const pics = raw.pictures ?? [];
  const body = checkBody(raw.body, pics.length > 0);
  if (pics.length > 0 && (who.kind !== "user" || viewer.guest))
    throw new ApiError("forbidden", "Log in as a member to add pictures");
  const r0 = await resolveExtras(env, a.id, who, raw, {
    ...opts,
    caller: viewer.caller,
  });
  gateOf(env, who, r0);
  if (body === "" && (r0.mentions.length > 0 || r0.agents.length > 0))
    throw new ApiError(
      "bad_request",
      "A comment that mentions an agent needs text",
    );
  // The limit comes before any file is read, and a refused quote counts.
  let taken = false;
  const take = async () => {
    taken = true;
    await call(() => stub(env, a.id).commentsTake(rateKeyOf(who)));
  };
  const { anchor, version } = await checkAnchor(
    env,
    a,
    raw.anchor,
    take,
    async () =>
      viewer.caller ? isDesignHtmlArtboardsEnabled(env, viewer.caller) : false,
    viewer.caller,
    async () =>
      isFreehandDrawingsEnabled(
        env,
        viewer.caller ?? { kind: "anonymous" },
        opts.after?.ctx,
      ),
  );
  if (!taken) await take();
  const page0 =
    // Members only (#1968): not a signed-out visitor, a guest or a guest-role member.
    // #2610: a note, a comment on selected text and a pin alike, unless the chip was removed.
    raw.notifyPageAgent !== false &&
    !r0.skipPage &&
    body !== "" &&
    r0.mentions.length === 0 &&
    r0.agents.length === 0 &&
    who.kind === "user" &&
    // An Assistant-authored note never authorizes a second agent turn.
    !who.agent?.hosted &&
    !outsider(viewer)
      ? await pagePublisher(env, a, who)
      : null;
  // #2559: an agent's or a token's note never wakes another person's page agent.
  let page: RosterAgent | null = null;
  if (page0 && who.kind === "user") {
    if (page0.userId === who.id) {
      if (!isHostedAiAgentKey(page0.key) || typedByPerson(who)) page = page0;
    } else if (typedByPerson(who)) {
      // Another person's page agent: not for an outside member, and under the mention limits.
      if (await isOutsideMember(env, who.id)) page = null;
      else {
        const verdict = await decide(env, who.id, page0.userId, a.id);
        if (verdict === "off") {
          // #2577 S2: their agents hear nobody outside: the note posts, nobody is woken or held.
        } else if (verdict === "hold") {
          // #2577: held for the page agent's person; the note posts, nothing is sent.
          if (await (gateOf(env, who, r0) as MentionGate).takeSender()) {
            const h = { agent: heldAgentOf(page0), way: "page" };
            r0.held = [...(r0.held ?? []), h];
            r0.extras = {
              ...r0.extras,
              held: [...(r0.extras?.held ?? []), h],
            };
          } else r0.notice = TOO_MANY_MENTIONS;
        } else if (
          await (gateOf(env, who, r0) as MentionGate).take(page0.userId)
        )
          page = page0;
        else r0.notice = TOO_MANY_MENTIONS;
      }
    }
  }
  if (page) {
    r0.extras = {
      ...r0.extras,
      mentions: [storedAgent(page)],
      pageAgentKey: page.key,
    };
    r0.agents.push({ agent: page, kind: "mention" });
    r0.mentions.push(page.key);
  }
  // After the rate-limit charge, and after the page mention is added: a
  // refused post costs no hub reads, and the page's agent gets its identity too.
  const r = await withIdentities(env, r0);
  const pageIdentity = page
    ? r.extras?.mentions?.find((m) => m.key === page.key)?.identity
    : undefined;
  const [author] = await authorParticipant(env, a.id, who);
  const participants = [
    ...r.participants,
    ...(page
      ? [
          {
            ...participantOf(page),
            page: true as const,
            ...(pageIdentity ? { identity: pageIdentity } : {}),
          },
        ]
      : []),
    ...(author ? [author] : []),
  ];
  // #2508: the pictures are claimed (yours, uploaded, unused, this page)
  // before the comment is written, and given back if it never is.
  const claim = await claimCommentPictures(
    env,
    a.id,
    who,
    viewer,
    pics,
    r.extras?.ask,
  );
  let t: Awaited<ReturnType<ReturnType<typeof stub>["commentsAdd"]>>;
  try {
    const actor = await actorOfWithPersonalization(env, who, author);
    t = await call(() =>
      stub(env, a.id).commentsAdd({
        mobile: opts.mobile,
        ...(opts.preallocatedIds
          ? {
              threadId: opts.preallocatedIds.threadId,
              commentId: opts.preallocatedIds.commentId,
            }
          : {}),
        actor,
        rate: rateKeyOf(who),
        counted: true,
        anchor,
        version,
        body: maskBody(body, r.personMasks ?? []),
        ...(claim ? { allowEmpty: true } : {}),
        ...(r.extras ? { extras: r.extras } : {}),
        ...(participants.length ? { participants } : {}),
      }),
    );
  } catch (e) {
    if (claim) await releasePictures(env, claim.holder);
    throw e;
  }
  let crossNotice: string | undefined;
  // A replay returns the same masked view without repeating delivery,
  // indexing, notifications or the callbacks for a newly written row.
  if (!t.replayed) {
    const root = t.comments[0];
    if (root?.ask && r.slot && who.kind === "user") {
      try {
        await insertOwnAskSlot(env, {
          artifactId: a.id,
          key: r.slot,
          threadId: t.id,
          commentId: root.id,
          placedBy: who.id,
          placedAgent: who.agent?.name ?? null,
        });
      } catch (e) {
        if (claim) await releasePictures(env, claim.holder);
        await stub(env, a.id)
          .commentsDelete({
            threadId: t.id,
            commentId: root.id,
            by: null,
            moderator: true,
          })
          .catch((err) =>
            logWarn("ask_slot_rollback_failed", err, {
              artifactId: a.id,
              slot: r.slot,
            }),
          );
        throw e;
      }
    }
    if (root) opts.onThreadWritten?.(t.id, root.id);
    if (claim) {
      if (root) await bindPictures(env, claim.holder, t.id, root.id);
      else await releasePictures(env, claim.holder);
    }
    if (root) opts.written?.(root);
    if (root && page) opts.onPageAgent?.(page);
    if (root && who.kind === "user" && r.held?.length)
      await recordHolds(env, who.id, a.id, t.id, root.id, r.held);
    if (root?.ask)
      await indexAsk(
        env,
        a.id,
        t.id,
        root.id,
        root.ask.to,
        root.ask.shape ? undefined : (root.ask.decider ?? root.author.ref),
        askInfo(root),
        heldAskOwners(r.held),
      );
    // #2511: a replaced ask leaves the index; one on another page is withdrawn now.
    if (root?.ask?.replaces) {
      await indexDeleted(env, a.id, t.id, root.ask.replaces, false);
      invalidateAskSlotsCache(a.id, env);
    }
    if (root?.ask && r.crossReplace)
      crossNotice = await finishCrossReplace(env, who, viewer, r.crossReplace, {
        artifactId: a.id,
        threadId: t.id,
        commentId: root.id,
      });
    if (root && (r.agents.length > 0 || r.mentions.length > 0)) {
      const sent = await deliver(env, a, t.id, root, r);
      t.comments[0] = sent;
    }
    await announce(env, a.id, who, opts.after, r);
    await emailPeople(env, a.id, t.id, root, false, opts.after);
  }
  const view = (await threadViews(env, a.id, [t], viewer))[0] as Thread;
  if (t.replayed) return view;
  const first = view.comments[0];
  const note = r.notice ?? crossNotice;
  if (note && first) view.comments[0] = { ...first, notice: note };
  return view;
}

/**
 * #2224: the bus address of the agent that posted the ask at the thread's root
 * (`author`), or null: a person's ask, or an agent with no verified bus
 * identity (a notice then reaches nobody). It is the thread participant the
 * author recorded at write time (same verified identity), at the address its
 * owner's hub reports for that identity now (fresh read, never the names
 * cache). Anything less than that answer gives null. Never a follower or the
 * member's other agents.
 */
export async function askingAddress(
  env: Env,
  artifactId: string,
  threadId: string,
  author: StoredActor,
  /** #3132: when the ask was posted (ISO): a moved role takes only asks posted while it was held. */
  askedAt?: string,
): Promise<AskerAddress | null> {
  const id = author.kind === "user" ? author.agent?.identity : undefined;
  if (author.kind !== "user" || !id) return null;
  const rows = await call(() =>
    stub(env, artifactId).commentsParticipants({ threadIds: [threadId] }),
  );
  const participants = rows.flatMap(([, ps]) => ps);
  const direct = participants.find(
    (p) => p.owner === author.ref && p.identity?.identityId === id.identityId,
  );
  // Fail closed: a fresh, uncached read of the owner's own hub must give the
  // identity's current name (or the role it held when posting this ask), and a
  // miss, timeout, error or another agent holding the name sends nothing.
  const none = (reason: string): null => {
    logInfo("ask_asker_unresolved", { artifactId, threadId, reason });
    return null;
  };
  const origin = askedAt ? Date.parse(askedAt) : Number.NaN;
  const originAt = Number.isFinite(origin) ? { originAt: origin } : {};
  const face = (await agentFacesOf(env, author.ref, [id.identityId])).get(
    id.identityId,
  );
  if (!direct) {
    const time = Number.isFinite(origin) ? origin : Date.now();
    const interval = face?.intervals?.find(
      (r) => r.since <= time && (r.until === null || time < r.until),
    );
    if (!interval) return null;
    const rKey = await roleKey(
      artifactId,
      author.ref,
      interval.namespace,
      interval.roleId,
    );
    const roleRow = participants.find(
      (p) => p.owner === author.ref && p.key === rKey,
    );
    if (!roleRow) return null;
    const address = { namespace: roleRow.namespace, name: interval.role };
    if (!BusAddressSchema.safeParse(address).success)
      return none("bad_address");
    return { ...address, roleId: interval.roleId, ...originAt };
  }
  const current = face?.name;
  if (!current) {
    // #3132: the session is gone from its hub. If it handed its role on and
    // posted this ask while it held it, the role's live holder is the asker
    // now, as the hub answers it (roleForward); otherwise nothing is sent.
    const holder = await roleHolderFor(
      env,
      direct.owner,
      id.identityId,
      Number.isFinite(origin) ? origin : Date.now(),
    );
    if (!holder) return none("no_current_name");
    return { ...holder, ...originAt };
  }
  const address = { namespace: direct.namespace, name: current };
  if (!BusAddressSchema.safeParse(address).success) return none("bad_address");
  const at = await agentIdentityOf(env, direct.owner, address);
  if (at?.identityId !== id.identityId) return none("name_not_theirs");
  return { ...address, identityId: id.identityId, ...originAt };
}

/** #2733: lets go of the holds a reply took up front; retried once. False when it failed (they stay held: masked, undelivered). Logs a fixed event, no content. Never throws. */
async function unholdOnce(
  env: Env,
  artifactId: string,
  commentId: string,
  keys: string[],
): Promise<boolean> {
  for (let i = 0; i < 2; i++)
    try {
      await call(() =>
        stub(env, artifactId).commentsUnhold({ commentId, keys }),
      );
      return true;
    } catch {
      // once more
    }
  logError("hold_release_failed", undefined, { artifactId });
  return false;
}

/**
 * #5779: resolves a stored thread participant to its live bus address and
 * verified identity (or the live holder of a role it handed off), with parity
 * to `askingAddress()` so a participant that joined as `agent:` and later
 * renamed, became `global`, moved namespace, or handed off its role still
 * receives `thread_reply` notices, while never delivering to an unrelated
 * session that reused its old name.
 */
async function resolveReplyTarget(
  env: Env,
  p: StoredParticipant,
): Promise<{
  address: BusAddress;
  identityId?: string;
  originAt?: number;
} | null> {
  const origin = p.joinedAt ? Date.parse(p.joinedAt) : Number.NaN;
  const originAt = Number.isFinite(origin) ? { originAt: origin } : {};
  const fallbackAddress = { namespace: p.namespace, name: p.name };
  const identityId = p.identity?.identityId;
  if (roleIdFromKey(p.key) || !identityId)
    return { address: fallbackAddress, ...originAt };
  const face = (await agentFacesOf(env, p.owner, [identityId])).get(identityId);
  const current = face?.name;
  if (!current) {
    const holder = await roleHolderFor(
      env,
      p.owner,
      identityId,
      Number.isFinite(origin) ? origin : Date.now(),
    );
    if (holder)
      return {
        address: { namespace: holder.namespace, name: holder.name },
        ...(holder.identityId ? { identityId: holder.identityId } : {}),
        ...originAt,
      };
    // Hub answered with intervals only (session purged) and no live role holder.
    if (face) return null;
    // Hub did not answer for this identity (timeout/error/unseeded): keep the
    // stored address WITH identityId so the hub enforces the identity atomically.
    return { address: fallbackAddress, identityId, ...originAt };
  }
  const address = {
    namespace: face.namespace ?? p.namespace,
    name: current,
  };
  if (!BusAddressSchema.safeParse(address).success) return null;
  const at = await agentIdentityOf(env, p.owner, address);
  if (at?.identityId !== identityId) return null;
  return { address, identityId, ...originAt };
}

/**
 * #1900: a reply from a person (a signed-in member typing or calling without an
 * agent, or a guest) tells the thread's participant agents, except the ones
 * this same comment already reached (mention, ask, reply to the
 * asker). An agent's reply never does this. The bound (a cap per thread, none once resolved) is spent in the DO; an agent
 * whose member lost access or cannot hold a bus is skipped and its spend given
 * back. A notice goes only to the exact participant, never its member's other
 * agents. #2035: an agent a person removed from the thread is skipped, and
 * the others are recorded on the reply with how each notice went. Returns the
 * comment as then stored. Never throws.
 */
async function threadReply(
  env: Env,
  a: Pick<ArtifactRow, "id" | "currentVersion">,
  threadId: string,
  c: StoredComment,
  r: Resolved,
  viewer: CommentViewer,
  /** #2559: told when a reply's wake is held back by the mention limits. */
  limited?: () => void,
): Promise<StoredComment> {
  // Members only (#1900, #1968): never an agent, a signed-out visitor, a guest
  // or a guest-role member.
  if (c.author.kind !== "user" || c.author.agent || outsider(viewer)) return c;
  let out = c;
  // #2577: holds added here; the comment returned always carries them (the inbox stores no words for their people).
  let heldHere: { agent: HeldAgent; way: string }[] = [];
  try {
    const due = await call(() =>
      stub(env, a.id).commentsThreadReplyTake({
        threadId,
        at: c.createdAt,
        exclude: r.agents.map((x) => x.agent.key),
        // A reply that @-mentions someone is for them (#1968).
        skipPage: r.agents.length > 0,
        // #2733: every other person's agent is held for this reply in the same
        // step (masked at once); the ones we may deliver to are let go below.
        hold: { commentId: c.id, author: c.author.ref },
      }),
    );
    if (due.length === 0) return c;
    // Include explicitly mentioned/held roles (excluded from `due` above) so a
    // legacy session row for the same role does not send a duplicate reply notice.
    const roleScope: StoredParticipant[] = [
      ...due,
      ...r.agents.map((x) => participantOf(x.agent)),
      ...(r.held ?? []).map((h) => ({ kind: "agent" as const, ...h.agent })),
    ];
    const lctx = await legacyRoleCtx(env, roleScope);
    const eligible: StoredParticipant[] = [];
    const heldNow: { agent: HeldAgent; way: string }[] = [];
    const users = new Map<string, boolean>();
    // #2559: a comment not typed by a person wakes only its author's own agents.
    const typed = isTyped(c.author);
    let senderGate: MentionGate | undefined;
    let outside: boolean | undefined;
    for (const p of due) {
      // Older runtimes can still return Assistant. Release any hold below.
      if (isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity))
        continue;
      if (shadowedByRole(p, roleScope, lctx)) continue;
      if (p.owner !== c.author.ref) {
        if (!typed) continue;
        // Another person's agent: not for an outside member, and under the mention limits.
        outside ??= await isOutsideMember(env, c.author.ref);
        if (outside) continue;
        // #2577: not on the person's list: held for them, no notice.
        const verdict = await decide(env, c.author.ref, p.owner, a.id);
        // #2577 S2: their agents hear nobody outside: no hold, no wake.
        if (verdict === "off") continue;
        if (verdict === "hold") {
          // The sender's hourly limit comes first: over it, nothing is held.
          senderGate ??= r.gate ?? new MentionGate(env, c.author.ref);
          if (!(await senderGate.takeSender())) {
            limited?.();
            continue;
          }
          heldNow.push({
            agent: {
              key: p.key,
              name: p.name,
              owner: p.owner,
              namespace: p.namespace,
            },
            way: "reply",
          });
          continue;
        }
        if (
          !(await (r.gate ?? new MentionGate(env, c.author.ref)).take(p.owner))
        ) {
          limited?.();
          continue;
        }
      }
      let ok = users.get(p.owner);
      if (ok === undefined) {
        const user = await getUser(env, p.owner);
        ok =
          !!user &&
          canConnect(user) &&
          !!(await accessLevel(env, callerOf(user), a.id));
        users.set(p.owner, ok);
      }
      if (ok) eligible.push(p);
    }
    heldHere = heldNow;
    // #2733: the holds were taken with the participants (fail closed). Let go
    // of the other people's agents we decided not to hold: if that write
    // fails (once retried) they stay held, masked and undelivered, so they are
    // dropped from `eligible` and the notice never goes out.
    const release = due
      .filter(
        (p) =>
          p.owner !== c.author.ref &&
          !heldNow.some((h) => h.agent.key === p.key),
      )
      .map((p) => p.key);
    if (release.length > 0) {
      const freed = await unholdOnce(env, a.id, c.id, release);
      if (!freed)
        for (let i = eligible.length - 1; i >= 0; i--)
          if (release.includes((eligible[i] as StoredParticipant).key))
            eligible.splice(i, 1);
    }
    if (heldNow.length > 0)
      await recordHolds(env, c.author.ref, a.id, threadId, c.id, heldNow);
    const resolvedTargets = await Promise.all(
      eligible.map(async (p) => ({
        p,
        resolved: await resolveReplyTarget(env, p),
      })),
    );
    const reached: RosterAgent[] = [];
    const unresolved: StoredParticipant[] = [];
    for (const { p, resolved } of resolvedTargets) {
      if (!resolved) {
        unresolved.push(p);
        continue;
      }
      reached.push({
        key: p.key,
        name: p.name,
        online: false,
        userId: p.owner,
        address: resolved.address,
        ...(resolved.identityId ? { identityId: resolved.identityId } : {}),
        ...(resolved.originAt !== undefined
          ? { originAt: resolved.originAt }
          : {}),
      });
    }
    // The rows exist (queued) before any notice goes out, as a mention's do, so
    // a daemon's ack that beats the write below still finds its row to settle.
    if (reached.length > 0 || unresolved.length > 0)
      await call(() =>
        stub(env, a.id).commentsReplyTargets({
          threadId,
          commentId: c.id,
          targets: [
            ...reached.map((agent) => ({
              p: due.find((d) => d.key === agent.key) as StoredParticipant,
              state: "queued",
            })),
            ...unresolved.map((p) => ({ p, state: "gone" })),
          ],
        }),
      ).catch(() => c);
    let outs: DeliveryState[] = [];
    if (reached.length > 0) {
      const version = Math.max(1, a.currentVersion);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<DeliveryState>((res) => {
        timer = setTimeout(() => res("dropped"), NOTICE_BUDGET_MS);
      });
      try {
        outs = await Promise.all(
          reached.map((agent) =>
            Promise.all([
              Promise.race([
                notifyAgent(
                  env,
                  a.id,
                  version,
                  threadId,
                  c.id,
                  "thread_reply",
                  agent,
                  isTyped(c.author) && c.author.ref === agent.userId,
                  c.body,
                  askPictureSummary(c.ask),
                ),
                late,
              ]),
              // Never delays delivery: the record is raced against `late` (best effort).
              Promise.race([listedFrom(env, a.id, c, agent), late]),
            ]).then(([o]) => o),
          ),
        );
      } finally {
        clearTimeout(timer);
      }
    }
    if (reached.length > 0 || unresolved.length > 0)
      out = await call(() =>
        stub(env, a.id).commentsTargetStates({
          threadId,
          commentId: c.id,
          states: [
            ...reached.map((agent, i) => ({
              kind: "reply" as const,
              key: agent.key,
              state: stateOf(outs[i] ?? "dropped"),
              ...(outs[i] === "dropped" || outs[i] === undefined
                ? { dropped: true }
                : {}),
            })),
            ...unresolved.map((p) => ({
              kind: "reply" as const,
              key: p.key,
              state: "gone",
              dropped: true,
            })),
          ],
        }),
      ).catch(() => c);
    // Spent for a notice that went out or is held; given back for the rest.
    const back = [
      ...due.filter((p) => !reached.some((x) => x.key === p.key)),
      ...reached.filter((_, i) => outs[i] === "dropped"),
    ].map((p) => p.key);
    if (back.length > 0)
      await call(() =>
        stub(env, a.id).commentsThreadReplyRefund({
          threadId,
          at: c.createdAt,
          keys: back,
        }),
      ).catch(() => undefined);
  } catch (e) {
    logInfo("comment_thread_reply_failed", {
      artifactId: a.id,
      code: e instanceof ApiError ? e.code : "error",
    });
  }
  const missing = heldHere.filter(
    (h) => !out.held?.some((x) => x.key === h.agent.key),
  );
  if (missing.length > 0)
    out = {
      ...out,
      held: [
        ...(out.held ?? []),
        ...missing.map((h) => ({
          key: h.agent.key,
          owner: h.agent.owner,
          state: "held",
          way: h.way,
        })),
      ],
    };
  return out;
}

/** A reply. It does not reopen the thread. */
async function addReplyInner(
  env: Env,
  artifactId: string,
  threadId: string,
  who: CommentWho,
  viewer: CommentViewer,
  body: unknown,
  extras: CommentExtras = {},
  opts: ExtrasOpts = {},
): Promise<Comment> {
  const pics = extras.pictures ?? [];
  const text = checkBody(body, pics.length > 0);
  if (pics.length > 0 && (who.kind !== "user" || viewer.guest))
    throw new ApiError("forbidden", "Log in as a member to add pictures");
  // The reply's rate-limit charge is inside the DO write, so the lookups come
  // first here (parallel, bounded: about one LINK_LOOKUP_MS).
  let r: Resolved = await withIdentities(
    env,
    await resolveExtras(env, artifactId, who, extras, {
      ...opts,
      caller: viewer.caller,
    }),
  );
  gateOf(env, who, r);
  if (text === "" && (r.agents.length > 0 || r.mentions.length > 0))
    throw new ApiError(
      "bad_request",
      "A comment that mentions an agent needs text",
    );
  const { participants: authorParticipants, keys: settleKeys } =
    await authorParticipantWithKeys(env, artifactId, who);
  const [me] = authorParticipants;
  const participants = [...r.participants, ...(me ? [me] : [])];
  // #3335: when a role holder answers an earlier session-keyed request (#2577),
  // carry its session roster key so askedByOf still verifies the original target.
  let sessionKey: string | undefined;
  if (
    me &&
    extras.requestCommentId &&
    roleIdFromKey(me.key) &&
    who.kind === "user" &&
    who.agent?.identity
  ) {
    const id = who.agent.identity;
    const addr = { namespace: id.namespace, name: id.name };
    if (BusAddressSchema.safeParse(addr).success)
      sessionKey = await agentKey(artifactId, who.id, addr);
  }
  // #2508: claimed before the write, given back if it never happens.
  const claim = await claimCommentPictures(
    env,
    artifactId,
    who,
    viewer,
    pics,
    r.extras?.ask,
  );
  let c: StoredComment & { replayed?: true };
  try {
    const actor = await actorOfWithPersonalization(env, who, me);
    c = await call(() =>
      stub(env, artifactId).commentsReply({
        mobile: opts.mobile,
        threadId,
        actor: opts.ownWordsMirror
          ? { ...actor, ownWordsMirror: true as const }
          : actor,
        rate: rateKeyOf(who),
        body: maskBody(text, r.personMasks ?? []),
        ...(claim ? { allowEmpty: true } : {}),
        ...(r.extras ? { extras: r.extras } : {}),
        ...(participants.length ? { participants } : {}),
        ...(settleKeys.length ? { settleKeys } : {}),
        // #2577: proved in the DO write (askedByOf); a reply with no verified agent carries none.
        ...(me && extras.requestCommentId
          ? {
              request: {
                commentId: extras.requestCommentId,
                key: me.key,
                ...(sessionKey ? { sessionKey } : {}),
              },
            }
          : {}),
      }),
    );
  } catch (e) {
    if (claim) await releasePictures(env, claim.holder);
    throw e;
  }
  if (c.replayed) return commentView(env, c, viewer);
  if (c.ask && r.slot && who.kind === "user") {
    try {
      await insertOwnAskSlot(env, {
        artifactId,
        key: r.slot,
        threadId,
        commentId: c.id,
        placedBy: who.id,
        placedAgent: who.agent?.name ?? null,
      });
    } catch (e) {
      if (claim) await releasePictures(env, claim.holder);
      await stub(env, artifactId)
        .commentsDelete({
          threadId,
          commentId: c.id,
          by: null,
          moderator: true,
        })
        .catch((err) =>
          logWarn("ask_slot_rollback_failed", err, {
            artifactId,
            slot: r.slot,
          }),
        );
      throw e;
    }
  }
  if (claim) await bindPictures(env, claim.holder, threadId, c.id);
  opts.written?.(c);
  if (who.kind === "user" && r.held?.length)
    await recordHolds(env, who.id, artifactId, threadId, c.id, r.held);
  if (c.ask)
    await indexAsk(
      env,
      artifactId,
      threadId,
      c.id,
      c.ask.to,
      c.ask.shape ? undefined : (c.ask.decider ?? c.author.ref),
      askInfo(c),
      heldAskOwners(r.held),
    );
  if (c.ask?.replaces) {
    await indexDeleted(env, artifactId, threadId, c.ask.replaces, false);
    invalidateAskSlotsCache(artifactId, env);
  }
  if (c.ask && r.crossReplace) {
    const n = await finishCrossReplace(env, who, viewer, r.crossReplace, {
      artifactId,
      threadId,
      commentId: c.id,
    });
    if (n) r = { ...r, notice: n };
  }
  const row = await stmt(
    env.DB,
    "select current_version as v from artifacts where id = ?",
  )
    .bind(artifactId)
    .first<{ v: number }>();
  const a = { id: artifactId, currentVersion: row?.v ?? 1 };
  // #1900: a person's reply also tells the thread's other agents, once each.
  c = await threadReply(env, a, threadId, c, r, viewer, () => {
    r = { ...r, notice: TOO_MANY_MENTIONS };
  });
  const withNotice = (v: Comment): Comment =>
    r.notice ? { ...v, notice: r.notice } : v;
  const sent =
    r.agents.length === 0 && r.mentions.length === 0
      ? c
      : await deliver(env, a, threadId, c, r);
  await announce(env, artifactId, who, opts.after, r);
  await emailPeople(env, artifactId, threadId, sent, true, opts.after);
  return withNotice(await commentView(env, sent, viewer));
}

/** How the pick reached the server (#2263): only a browser session may carry a passkey. */
export type PickAuth = {
  interactive: boolean;
  assertion?: unknown;
  notificationApproval?: boolean;
  mobile?: MobileRequest;
};

/** The stored ask of a comment and its thread's status, or 404. */
async function storedAsk(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
) {
  const t = await call(() => stub(env, artifactId).commentsGet(threadId));
  const c = t.comments.find((x) => x.id === commentId);
  const ask = c?.ask;
  if (!c || !ask) throw new ApiError("not_found", "Not found");
  return {
    ask,
    status: t.status,
    author: c.author.ref,
    held: c.held ?? [],
    editedAt: c.editedAt,
  };
}

/** #2381: the ask's decider: the person the asker named, else the asker's own user. */
const deciderOf = (ask: { decider?: string }, author: string): string =>
  ask.decider ?? author;

/**
 * #2864: no ask needs a passkey, so there is no pick challenge to issue. The
 * route stays so an old client gets a plain 400 instead of a missing route.
 */
export async function answerChallenge(
  _env: Env,
  _artifactId: string,
  _threadId: string,
  _commentId: string,
  _who: CommentWho,
  _optionId: string,
  _interactive: boolean,
): Promise<never> {
  throw new ApiError("bad_request", "This ask does not need a passkey");
}

/**
 * Answers an ask (#1535): 404 without one, 403 unless the caller is asked,
 * 409 once the thread is resolved, 400 for an option the ask lacks. The
 * answer may change until then. `who` is the caller as an author (a guest is
 * never asked).
 *
 * #2864: no passkey is ever asked for; a typed pick is the answer.
 */
const guestWho = async (env: Env, who: CommentWho): Promise<boolean> =>
  who.kind === "guest" || (await isGuestMember(env, who.id));

export async function answerAsk(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: CommentViewer,
  /** An option id, or `{ ownWords }` (#2895: "Something else", already trimmed and length-checked). */
  pick: string | { ownWords: string; addToAnswer?: string },
  /** The artifact's current version and the request's ctx: the asker's agents hear of the answer (#1535), after the response. */
  after: Announce | undefined,
  _pick: PickAuth,
  /** #2381: the caller may edit the page (the decider must), and is a guest-role member. */
  caps: { canDecide: boolean; guest: boolean },
  reason?: string,
  /**
   * Optional hook for server-action Ask cards (e.g., folder move confirmation):
   * reserves an exclusive DO lock + consumes the minute rate limit + checks
   * unedited/open state BEFORE running `run`, then records the answer in the DO
   * under that lock (releasing the lock if `run` fails).
   */
  beforeCommit?: {
    requireUnedited: boolean;
    requireUnanswered?: boolean;
    deferredOption?: string;
    allowIdempotentSameOption?: boolean;
    onLockConflict?: () => Promise<boolean>;
    run: () => Promise<void>;
  },
): Promise<Comment> {
  const ownWords = typeof pick === "string" ? undefined : pick.ownWords;
  const optionId = typeof pick === "string" ? pick : "";
  // A guest (role or guest cap) picks nothing; a restricted or capped member still can.
  if (viewer.guest === true || (await guestWho(env, who)))
    throw new ApiError("forbidden", "Only the people asked can answer");
  const { ask, held, author } = await storedAsk(
    env,
    artifactId,
    threadId,
    commentId,
  );
  const approval = ask.connectorApproval;
  if (approval) {
    if (
      beforeCommit ||
      !ask.irreversible ||
      caps.guest ||
      viewer.readOnly ||
      !_pick.interactive ||
      _pick.mobile ||
      _pick.notificationApproval ||
      who.kind !== "user" ||
      who.agent ||
      !who.typed ||
      who.id !== author ||
      viewer.userId !== author ||
      viewer.agent ||
      (approval.once && optionId !== "approve_once" && optionId !== "cancel") ||
      !Object.values(approval.options).includes(optionId)
    )
      throw new ApiError(
        "forbidden",
        "Only the connector owner can answer this request.",
      );
    const member = await getUser(env, author);
    if (!member || !canConnect(member))
      throw new ApiError("forbidden", "Connector access denied.");
    const flags = await runtimeFlags(env, member, after?.ctx, {
      allowStale: false,
    });
    if (
      (approval.once && !flags[AI_TOOL_SEARCH_FLAG]) ||
      (flags[AI_TOOL_SEARCH_FLAG] && optionId === "approve_and_allow") ||
      !flags[AI_CONNECTORS_FLAG] ||
      !flags[HOSTED_AI_FLAG] ||
      !env.ASSISTANT_AGENT
    )
      throw new ApiError("not_found", "Connector unavailable.");
    // Serialize the pick with edits, withdrawals and competing answers. The
    // external effect must wait for the committed, server-verified decision.
    beforeCommit = {
      requireUnedited: true,
      requireUnanswered: true,
      run: async () => {},
    };
  }
  // The route already proved comments.write. Only the verified interactive
  // owner above may decide a personal connector request without page edit rights.
  const canDecide = caps.canDecide || !!approval;
  // A DO card can become visible just before its D1 binding commits. Never
  // accept an ordinary (unlocked) answer in that window or after binding loss.
  if (ask.irreversible && !beforeCommit)
    throw new ApiError("conflict", "This confirmation is not available.");
  // #2577: an ask held for this person's agents is not theirs to answer blind:
  // their agent or token reads a placeholder, so it cannot pick on it.
  if (
    viewer.agent !== undefined &&
    viewer.userId !== null &&
    held.some((h) => h.state === "held" && h.owner === viewer.userId)
  )
    throw new ApiError(
      "forbidden",
      "This request is waiting for your person to allow it",
    );
  if (ask.replacedBy)
    throw new ApiError(
      "replaced",
      "A newer ask replaced this one: pick on that",
    );
  if (ask.withdrawn) throw new ApiError("withdrawn", "This ask was withdrawn");
  let lockId: string | undefined;
  let allowAlreadyCommitted = false;
  let expectedEditedAt: string | null | undefined;
  let idempotentComment: StoredComment | undefined;
  if (beforeCommit) {
    const addToAnswer = typeof pick === "string" ? undefined : pick.addToAnswer;
    if (
      ownWords !== undefined ||
      addToAnswer !== undefined ||
      !ask.options.some((o) => o.id === optionId)
    )
      throw new ApiError("bad_request", "Unknown option");
    if (who.kind !== "user" || who.typed !== true || who.agent)
      throw new ApiError(
        "conflict",
        "The original move confirmation card requires your direct approval.",
      );
    const reserved = await reserveAskAnswerLock(
      env,
      artifactId,
      {
        threadId,
        commentId,
        by: actorOf(who),
        optionId,
        ...(ownWords !== undefined ? { ownWords } : {}),
        ...(addToAnswer !== undefined ? { addToAnswer } : {}),
        ...(reason ? { reason } : {}),
        rate: rateKeyOf(who),
        canDecide,
        requireUnedited: beforeCommit.requireUnedited,
        deferredOption: beforeCommit.deferredOption,
        ...(beforeCommit.requireUnanswered ? { requireUnanswered: true } : {}),
        ...(beforeCommit.allowIdempotentSameOption
          ? { allowIdempotentSameOption: true }
          : {}),
        ...(beforeCommit.onLockConflict ? { returnOnLockConflict: true } : {}),
      },
      beforeCommit.run,
      beforeCommit.onLockConflict,
    );
    if (reserved.alreadyAnswered) {
      idempotentComment = reserved.comment;
    } else if (reserved.alreadyCommitted) {
      allowAlreadyCommitted = true;
      expectedEditedAt = beforeCommit.requireUnedited ? null : undefined;
    } else {
      lockId = reserved.lockId;
      expectedEditedAt = beforeCommit.requireUnedited ? null : undefined;
    }
  }
  let answerResult: {
    comment: StoredComment;
    unchanged: boolean;
    decided: boolean;
  };
  if (idempotentComment) {
    answerResult = {
      comment: idempotentComment,
      unchanged: true,
      decided: true,
    };
  } else {
    try {
      answerResult = await call(() =>
        stub(env, artifactId).commentsAnswer({
          threadId,
          commentId,
          by: actorOf(who),
          optionId,
          ...(typeof pick !== "string" && pick.addToAnswer
            ? { addToAnswer: pick.addToAnswer }
            : {}),
          ...(ownWords !== undefined ? { ownWords } : {}),
          rate: rateKeyOf(who),
          ...(lockId
            ? { counted: true, lockId }
            : allowAlreadyCommitted
              ? { counted: true, allowAlreadyCommitted: true }
              : {}),
          ...(expectedEditedAt !== undefined ? { expectedEditedAt } : {}),
          mobile: _pick.mobile,
          ...(_pick.notificationApproval ? { notificationApproval: true } : {}),
          ...(reason ? { reason } : {}),
          canDecide,
          guest: caps.guest,
        }),
      );
    } catch (err) {
      if (lockId) {
        await releaseAskAnswerLock(env, artifactId, commentId, lockId);
      }
      throw err;
    }
  }
  const { comment: c, unchanged, decided } = answerResult;
  let receipt:
    | { agent: AgentAttr; notice: string; approval?: Approval }
    | undefined;
  if (
    approval &&
    decided &&
    !unchanged &&
    c.author.kind === "user" &&
    c.author.agent?.hosted &&
    c.ask?.answer?.optionId === optionId
  ) {
    const agent = hostedAiAgentAttr(c.author.agent.model);
    const yes =
      personalPick(c, author) && askedByViewer(c, { ...viewer, agent });
    if (yes) {
      const decision = {
        artifactId,
        threadId,
        approvalId: approval.approvalId,
        connectorId: approval.connectorId,
        yes,
        optionId,
      };
      const stub = assistant(env, author);
      const outcome = await (async (): Promise<{
        notice: string;
        approval?: Approval;
      }> => {
        const first = await stub.decideOrRefresh(decision);
        if (!first.brokerRefresh) {
          return { notice: first.notice, approval: first.approval };
        }
        const refreshed = await refreshBrokerConnectorTokens(
          env,
          author,
          first.brokerRefresh.connectorId,
          first.brokerRefresh.presetId,
        );
        if (refreshed.ok) {
          const second = await stub.decideOrRefresh(decision);
          return { notice: second.notice, approval: second.approval };
        }
        if (refreshed.kind === "needs_reconnect") {
          const second = await stub.decideOrRefresh({
            ...decision,
            brokerRefreshFailed: true,
          });
          return { notice: second.notice, approval: second.approval };
        }
        return { notice: TRANSIENT_BROKER_REFRESH_MESSAGE };
      })().catch((): { notice: string; approval?: Approval } => ({
        notice:
          "Could not confirm the write. Check the connector before retrying.",
      }));
      // One-use outcomes are private and read in place. A follow-up comment
      // would disclose the decision to other readers of the thread.
      if (!approval.once || outcome.approval) {
        receipt = {
          agent,
          notice: outcome.notice,
          ...(outcome.approval ? { approval: outcome.approval } : {}),
        };
      }
    }
  }
  // #2458: a risky decision (a passkey ask, or any option names an action, so
  // moving to a plain option is logged too) is audited once the DO has it, keyed on the decision itself (its
  // stored time), so a retry or an unchanged repeat inserts nothing twice, and
  // heals a row a failed write lost. A weigh-in and a refused pick (thrown
  // above) write nothing. A failed write is logged only.
  const stored = c.ask?.answer;
  const picked = ask.options.find((o) => o.id === optionId);
  if (
    decided &&
    ownWords === undefined &&
    stored?.optionId === optionId &&
    who.kind === "user" &&
    ask.options.some((o) => o.action)
  )
    try {
      const askerAgent = c.author.kind === "user" ? c.author.agent : undefined;
      const row = await askApproveAudit(env, who.id, {
        artifactId,
        threadId,
        commentId,
        optionId,
        ...(picked?.action ? { action: picked.action } : {}),
        passkey: stored.verified === "passkey",
        decidedAt: stored.at,
        typed: isTyped(stored.by),
        askerIsAgent: askerAgent !== undefined,
        askerAgentId: askerAgent?.identity?.identityId ?? null,
      });
      // One retry: the id is the decision's, so it can never write twice.
      await row.run().catch(() => row.run());
    } catch (e) {
      logError("ask_approve_audit_failed", e, { artifactId, commentId });
    }
  // #2895: the words also stand in the thread as the person's own reply, so
  // the record reads naturally. The same path as a typed reply (length, rate,
  // no mentions); the answer is already stored, so a refusal here is logged only.
  const followup = receipt?.notice ?? ownWords;
  if (followup !== undefined && !unchanged)
    try {
      const nextApproval = receipt?.approval;
      const confirmation = nextApproval?.confirmation;
      const replyBody = nextApproval
        ? nextApproval.once
          ? "Private request"
          : (confirmation?.message ?? followup)
        : followup;
      const askPayload = nextApproval
        ? {
            ask: {
              question:
                confirmation?.question ??
                (nextApproval.once
                  ? "Allow one connector write?"
                  : "Confirm this connector action?"),
              to: [{ key: "me" as const }],
              options: [
                {
                  id: nextApproval.options.approveOnce,
                  label: confirmation?.allowLabel ?? "Approve once",
                },
                ...(!nextApproval.once &&
                !confirmation &&
                nextApproval.options.approveAndAllow
                  ? [
                      {
                        id: nextApproval.options.approveAndAllow,
                        label: "Approve and allow future writes",
                      },
                    ]
                  : []),
                {
                  id: nextApproval.options.cancel,
                  label: confirmation?.denyLabel ?? "Cancel",
                },
              ],
            },
          }
        : {};
      await addReply(
        env,
        artifactId,
        threadId,
        receipt ? { kind: "user", id: author, agent: receipt.agent } : who,
        receipt ? { ...viewer, agent: receipt.agent } : viewer,
        replyBody,
        askPayload,
        {
          moderator: viewer.moderator === true,
          ...(nextApproval
            ? { irreversible: true, connectorApproval: nextApproval }
            : {}),
          ...(receipt ? { after } : decided ? { ownWordsMirror: true } : {}),
        },
      );
    } catch (e) {
      logWarn(
        receipt ? "connector_notice_failed" : "own_words_reply_failed",
        e,
        { artifactId, commentId },
      );
    }
  // Only the decision is "answered"; a weigh-in is input (#2381).
  // #2512 S2: those who weighed in hear of the decision, before it closes their rows' siblings.
  if (decided && stored)
    await recordDecisionItems(env, {
      artifactId,
      threadId,
      commentId,
      question: ask.question,
      by: stored.by,
      decidedAt: stored.at,
    });
  if (decided) await indexAnswered(env, artifactId, commentId);
  else if (who.kind === "user")
    await indexWeighed(env, artifactId, commentId, who.id);
  invalidateAskSlotsCache(artifactId, env);
  // #2478: the owner's own typed answer on an ask one of their own agents posted.
  if (
    !unchanged &&
    who.kind === "user" &&
    c.author.kind === "user" &&
    c.author.ref === who.id &&
    c.author.agent &&
    c.ask?.answer &&
    isTyped(c.ask.answer.by) &&
    c.ask.answer.by.ref === who.id
  )
    if (await noteAskAnswered(env, who.id))
      await noteMemberFirst(env, who.id, "first_ask_answered", after?.ctx);
  // The answer is stored: the asker's following agents hear of it, in the
  // background, and a failure never fails the answer (inBackground catches).
  if (
    after &&
    !unchanged &&
    c.author.kind === "user" &&
    (decided || (!ask.shape && !stored))
  )
    await inBackground(
      after.ctx,
      notifyAskPick(
        env,
        artifactId,
        Math.max(1, after.version),
        threadId,
        commentId,
        c.author.ref,
        await askingAddress(env, artifactId, threadId, c.author, c.createdAt),
        !ask.shape &&
          who.kind === "user" &&
          who.id === c.author.ref &&
          isTyped(actorOf(who)),
        undefined,
        // #2895: their own words ride along, only when they are their own user's.
        decided &&
          ownWords !== undefined &&
          c.ask?.answer !== undefined &&
          isTyped(c.ask.answer.by) &&
          c.ask.answer.by.ref === c.author.ref
          ? c.ask.answer.ownWords
          : undefined,
        decided && !!c.ask && teammateWorkChoice(c.ask, c.author.ref),
        askPictureSummary(c.ask),
        !decided
          ? "weighed_in"
          : ask.shape === "signoff"
            ? "signed_off"
            : "answered",
        decided ? c.ask?.answer?.at : undefined,
        { author: c.author, notify: c.ask?.notify },
      ),
    );
  return commentView(env, c, viewer);
}

export async function retractAsk(
  env: Env,
  proof: PageProof<"comments.write">,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: CommentViewer,
  canDecide: boolean,
  after: Announce,
  expectedAt?: string,
): Promise<Comment> {
  if (who.kind !== "user" || !who.typed || who.agent || viewer.guest)
    throw new ApiError("forbidden", "Only the person who picked can unsend.");
  const artifactId = pageOf(proof, "comments.write");
  const { comment, decision, asker, askerId, recipients } =
    await retractAskPick(
      env,
      proof,
      {
        threadId,
        commentId,
        by: actorOf(who),
        rate: rateKeyOf(who),
        canDecide,
        expectedAt,
      },
      viewer,
    );
  invalidateAskSlotsCache(artifactId, env);
  if (asker || recipients?.length)
    await inBackground(
      after.ctx,
      notifyAskPick(
        env,
        artifactId,
        after.version,
        threadId,
        commentId,
        askerId,
        asker,
        false,
        undefined,
        undefined,
        false,
        undefined,
        decision ? "retracted" : "vote_retracted",
        undefined,
        { recipients },
      ),
    );
  return comment;
}

async function tellAskerOfPass(
  env: Env,
  artifactId: string,
  threadId: string,
  c: StoredComment,
  version: number,
  decider: string,
) {
  const agent = await askingAddress(
    env,
    artifactId,
    threadId,
    c.author,
    c.createdAt,
  );
  await notifyAskPassed(
    env,
    artifactId,
    version,
    threadId,
    c.id,
    c.author.ref,
    agent,
    decider,
    c.ask?.handoffs?.length ?? 0,
  );
}

export async function reaskSplit(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: CommentViewer,
  decider: string,
  after: Announce,
) {
  const { ask, author } = await storedAsk(env, artifactId, threadId, commentId);
  if (
    !viewer.interactive ||
    !viewer.moderator ||
    outsider(viewer) ||
    who.kind !== "user" ||
    who.id !== author ||
    who.agent
  )
    throw new ApiError(
      "forbidden",
      "Only the person who asked can close this sign-off",
    );
  if (
    ask.shape !== "signoff" ||
    ask.closed ||
    ask.withdrawn ||
    ask.replacedBy ||
    signoffState(ask) !== "split"
  )
    throw new ApiError("conflict", "Only an open split can be re-asked");
  const member = await getUser(env, decider);
  const targetLevel =
    member && (await accessLevel(env, callerOf(member), artifactId));
  if (!member || !eligibleDecider(member, targetLevel?.level))
    throw new ApiError("bad_request", "Choose a member who can edit this page");
  return addReply(
    env,
    artifactId,
    threadId,
    who,
    viewer,
    ask.question,
    {
      ask: {
        question: ask.question,
        options: ask.options,
        to: [{ key: decider }],
        decider: { key: decider },
        replaces: commentId,
      },
    },
    { moderator: true, reaskSplit: true, after },
  );
}

export async function passAsk(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: CommentViewer,
  body: PassAskBody,
  after: Announce,
) {
  if (
    who.kind !== "user" ||
    who.agent ||
    !who.typed ||
    !viewer.moderator ||
    outsider(viewer) ||
    (await guestWho(env, who))
  )
    throw new ApiError(
      "forbidden",
      "Only the decider can pass this ask in the web app",
    );
  const before = await storedAsk(env, artifactId, threadId, commentId);
  if (deciderOf(before.ask, before.author) !== who.id)
    throw new ApiError(
      "forbidden",
      "Only the current decider can pass this ask",
    );
  const target = await getUser(env, body.passTo);
  const level =
    target && (await accessLevel(env, callerOf(target), artifactId));
  if (!target || !level || !eligibleDecider(target, level.level))
    throw new ApiError(
      "bad_request",
      "Choose a team member who can edit this page",
    );
  const group = passGroup(before.ask, before.author);
  const { idsForLabels } = await passRoster(
    env,
    artifactId,
    who.id,
    group,
    level,
  );
  const { labels } = passNames(
    idsForLabels,
    await usersById(env, idsForLabels),
    group.labels,
  );
  const c = await call(() =>
    stub(env, artifactId).commentsPass({
      ...body,
      toLabel: labels.get(target.id),
      threadId,
      commentId,
      by: actorOf(who),
      rate: rateKeyOf(who),
    }),
  );
  if (c.ask) {
    const held = new Set(
      (c.held ?? []).filter((h) => h.state === "held").map((h) => h.owner),
    );
    await indexAsk(
      env,
      artifactId,
      threadId,
      commentId,
      [],
      target.id,
      askInfo(c),
      held,
    );
    await inBackground(
      after.ctx,
      tellAskerOfPass(env, artifactId, threadId, c, after.version, target.id),
    );
  }
  invalidateAskSlotsCache(artifactId, env);
  return commentView(env, c, viewer);
}

/**
 * #2381: the asker's own user takes the decision back from the person the
 * asking agent named: 404 without an ask, 403 unless the caller is the ask's
 * own user, 409 once closed or decided, 400 when they decide already.
 */
export async function takeBackAsk(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: CommentViewer,
  after?: Announce,
): Promise<Comment> {
  // The person's own browser session: never an agent or a token.
  if (who.kind !== "user" || who.agent || who.typed !== true)
    throw new ApiError(
      "forbidden",
      "Only the person who asked can do this, in the web app",
    );
  const before = await storedAsk(env, artifactId, threadId, commentId);
  const c = await call(() =>
    stub(env, artifactId).commentsTakeBack({
      threadId,
      commentId,
      by: actorOf(who),
      rate: rateKeyOf(who),
    }),
  );
  if (c.ask)
    await indexTakenBack(
      env,
      artifactId,
      threadId,
      commentId,
      c.ask.to,
      c.author.ref,
      deciderOf(before.ask, before.author),
      askInfo(c),
    );
  if (after && before.ask.handoffs?.length)
    await inBackground(
      after.ctx,
      tellAskerOfPass(env, artifactId, threadId, c, after.version, who.id),
    );
  invalidateAskSlotsCache(artifactId, env);
  return commentView(env, c, viewer);
}

/**
 * #2921: the identity of Assistant or one of `userId`'s own agents in a thread's agents
 * list, by its key, as stored when it joined; null for another member's agent,
 * a role (its holder changes), one with no proven identity, or no such key.
 * The caller checked that `userId` can read the artifact.
 */
export async function ownThreadAgentIdentity(
  env: Env,
  artifactId: string,
  threadId: string,
  key: string,
  userId: string,
): Promise<{ identityId: string; name: string } | null> {
  if (roleIdFromKey(key)) return null;
  if (isHostedAiParticipantKey(key) && !isHostedAiAgentKey(key)) return null;
  const rows = new Map(
    await call(() =>
      stub(env, artifactId).commentsParticipants({ threadIds: [threadId] }),
    ),
  );
  const threadRows = rows.get(threadId) ?? [];
  const isUserHosted = (x: ParticipantRow) =>
    x.owner === userId &&
    (isHostedAiParticipantKey(x.key) || isHostedAiIdentity(x.identity));
  const p = isHostedAiAgentKey(key)
    ? (threadRows.find(
        (x) => isUserHosted(x) && x.key === hostedAiParticipantKey(userId),
      ) ??
      threadRows.find((x) => isUserHosted(x) && isHostedAiAgentKey(x.key)) ??
      threadRows.find((x) => isUserHosted(x)))
    : threadRows.find((x) => x.key === key);
  if (!p?.identity || !muteableBy(p, userId)) return null;
  if (isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity)) {
    if (p.owner !== userId) return null;
    const member = await getUser(env, userId);
    if (!isEligibleForHostedAi(env, member)) return null;
  }
  return { identityId: p.identity.identityId, name: p.name };
}

/**
 * The agents that can be mentioned or asked on the artifact. A
 * guest or signed-out viewer gets no machine and no last-active time, only the
 * state (a signed-out viewer never reaches here: the route lists none).
 */
export async function artifactAgents(
  env: Env,
  artifactId: string,
  viewerId: string | null,
  guest = false,
  opts?: { ownOnly?: boolean; includeHostedAi?: boolean },
): Promise<ArtifactAgent[]> {
  const masked = guest || viewerId === null;
  // #2559: an outside member's @ list holds only their own agents.
  // A guest's holds none. #3376: a non-editor commenter sees only their own
  // agents, and outside members keep no mentions when not editor.
  if (viewerId !== null && (await isGuestMember(env, viewerId))) return [];
  const outside = viewerId !== null && (await isOutsideMember(env, viewerId));
  if (opts?.ownOnly && (viewerId === null || outside)) return [];
  // #2577: what asking each agent does for this viewer, once per owner.
  const verdicts = new Map<string, "listening" | "held" | "off">();
  const askState = async (ownerId: string) => {
    if (masked || viewerId === null) return undefined;
    if (ownerId === viewerId) return "listening" as const;
    let v = verdicts.get(ownerId);
    if (!v) {
      const d = await decide(env, viewerId, ownerId, artifactId);
      v = d === "deliver" ? "listening" : d === "hold" ? "held" : "off";
      verdicts.set(ownerId, v);
    }
    return v;
  };
  const out: ArtifactAgent[] = [];
  for (const a of await agentRoster(env, artifactId, viewerId, true, true)) {
    if ((outside || opts?.ownOnly) && a.userId !== viewerId) continue;
    const st = await askState(a.userId);
    out.push({
      key: a.key,
      name: a.name,
      ...(a.session && !masked ? { session: a.session } : {}),
      ...(a.vacant !== undefined ? { vacant: a.vacant } : {}),
      online: a.online,
      state: a.state,
      lastActiveAt: masked ? null : a.lastActiveAt,
      machine: masked ? null : a.machine,
      ...(a.linked && !masked ? { linked: a.linked } : {}),
      ...(a.product && !masked ? { product: a.product } : {}),
      ...(a.appKind && !masked ? { appKind: a.appKind } : {}),
      ...(a.animal && !masked ? { animal: a.animal } : {}),
      folder: masked ? null : (a.folder ?? null),
      startedAt: masked ? null : (a.startedAt ?? null),
      owner: a.owner,
      ...(st ? { askState: st } : {}),
    });
  }
  if (opts?.includeHostedAi && !masked && viewerId !== null && !outside) {
    const viewerUser = await getUser(env, viewerId);
    if (isEligibleForHostedAi(env, viewerUser)) {
      const [personalization, defaultModel] = await Promise.all([
        viewerUser && (await isAssistantPersonalizationEnabled(env, viewerUser))
          ? getAssistantIdentity(env, viewerId)
          : Promise.resolve(null),
        viewerUser && (await isFrontierModelsEnabled(env, viewerUser))
          ? getAssistantDefaultModel(env, viewerId, { frontierOn: true }).then(
              (pref) => pref.model,
            )
          : Promise.resolve(HOSTED_AI_DEFAULT_MODEL),
      ]);
      out.push(
        hostedAiRosterEntry(defaultModel, env.HOSTED === "1", personalization),
      );
    }
  }
  return out;
}

// ------------------------------------------------------------ withdraw (#2511)

type AskAuthTarget = Pick<StoredComment, "author" | "createdAt">;

/**
 * #3973: whether `who` may withdraw or replace an ask authored by
 * `target.author` at `target.createdAt`.
 *
 * When the ask was posted by a bus-linked agent while holding a role that has
 * since handed over (#3314), ownership moves with the role: only the current
 * live holder of that role (acting for the same user) is authorized, and the
 * former holder loses access.
 */
async function askAskerAuth(
  env: Env,
  target: AskAuthTarget,
  who: CommentWho,
  /** Whether the person themselves (typed in browser) may act on their own agent's ask. */
  allowPersonForAgent: boolean,
): Promise<{ ok: true; byRole: boolean } | { ok: false; unavailable?: true }> {
  if (
    who.kind !== "user" ||
    target.author.kind !== "user" ||
    target.author.ref !== who.id
  )
    return { ok: false };

  if (who.typed === true && !who.agent) {
    if (allowPersonForAgent || !target.author.agent)
      return { ok: true, byRole: false };
    return { ok: false };
  }

  const origAgent = target.author.agent;
  const callerAgent = who.agent ?? null;
  // Same-page replacement (`!allowPersonForAgent`) matches the store's `same()`
  // rule: two unattributed asks by the same user share `agentKey === null`.
  if (!origAgent && !callerAgent && !allowPersonForAgent) {
    return { ok: true, byRole: false };
  }
  if (!origAgent || !callerAgent) return { ok: false };

  const origId = origAgent.identity?.identityId;
  const callerId = callerAgent.identity?.identityId;
  if (!origId) {
    return matchesAsker(origAgent, callerAgent)
      ? { ok: true, byRole: false }
      : { ok: false };
  }

  const originAt = Date.parse(target.createdAt);
  if (!Number.isFinite(originAt)) return { ok: false };
  const owner = await roleAskOwnerFor(env, who.id, origId, originAt);
  // #3973: fail closed when the bus hub cannot verify role ownership so a
  // transient hub failure never restores a former holder's authority.
  if (owner === null) return { ok: false, unavailable: true };
  if (owner.moved) {
    if (owner.holderIdentityId && callerId === owner.holderIdentityId)
      return { ok: true, byRole: true };
    return { ok: false };
  }

  return matchesAsker(origAgent, callerAgent)
    ? { ok: true, byRole: false }
    : { ok: false };
}

const WITHDRAW_FORBIDDEN =
  "Only the person who asked, or the agent that asked, can withdraw it";
const ROLE_OWNER_UNAVAILABLE =
  "Could not verify ask ownership with the bus hub; try again shortly.";

/** The stored ask comment (or author/createdAt meta when `threadId` is null), 404 when there is none. */
async function askComment(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
): Promise<StoredComment>;
async function askComment(
  env: Env,
  artifactId: string,
  threadId: string | null,
  commentId: string,
): Promise<StoredComment | AskAuthTarget | null>;
async function askComment(
  env: Env,
  artifactId: string,
  threadId: string | null,
  commentId: string,
): Promise<StoredComment | AskAuthTarget | null> {
  const c = await call(() =>
    stub(env, artifactId).commentsAskRead(threadId, commentId),
  );
  if (threadId === null) return c;
  if (!c) throw new ApiError("not_found", "Not found");
  return c as StoredComment;
}

/**
 * #2511 / #3973: validates `ask.replaces` authorization before writing the new
 * ask. When `ref.threadId === null`, checks a same-artifact replace and returns
 * whether it is authorized via role succession; otherwise checks a cross-page
 * replace (same asker or role successor, editable page, and no decision yet).
 */
async function checkCrossReplace(
  env: Env,
  who: CommentWho,
  ref: ReplacesRef | { artifactId: string; threadId: null; commentId: string },
  /** The request's own caller (its cap and narrowing); absent: the user's own, as loaded. */
  request?: Caller,
  /** Only "same asker, page editable" (the card a withdraw names as its replacement): a pick on it is no reason to leave the old card up. */
  lenient = false,
): Promise<boolean> {
  const cross = ref.threadId !== null;
  const refuse = () =>
    new ApiError(
      "bad_request",
      cross
        ? "`replaces` must be an ask you posted yourself, on a page you can edit"
        : "`replaces` must be an ask you posted yourself",
    );
  if (cross) {
    if (who.kind !== "user" || (await isGuestMember(env, who.id)))
      throw refuse();
    const user = await getUser(env, who.id);
    const access = user
      ? await accessLevel(env, request ?? callerOf(user), ref.artifactId)
      : null;
    if (!access || !meetsLevel(access.level, "editor")) throw refuse();
  }
  let target: StoredComment | AskAuthTarget | null;
  try {
    target = await askComment(env, ref.artifactId, ref.threadId, ref.commentId);
  } catch {
    throw refuse();
  }
  if (!target) return false;
  const auth = await askAskerAuth(env, target, who, cross);
  if (!auth.ok) {
    if (auth.unavailable)
      throw new ApiError("storage_unavailable", ROLE_OWNER_UNAVAILABLE);
    throw refuse();
  }
  if (!cross) return auth.byRole;
  const c = target as StoredComment;
  if (lenient) {
    // A pick on the replacement card (or another card replacing it) is fine,
    // but a plainly withdrawn card is dead and cannot serve as `replacedBy`.
    if (c.ask?.withdrawn && !c.ask.withdrawn.replacedBy && !c.ask.replacedBy)
      throw new ApiError("withdrawn", "That ask was withdrawn");
    return auth.byRole;
  }
  if (c.ask?.answer || hasDecisionPick(c.ask?.history))
    throw new ApiError(
      "already_answered",
      "That ask is answered: post a new ask instead of replacing it",
    );
  if (c.ask?.withdrawn?.replacedBy || c.ask?.replacedBy)
    throw new ApiError("already_replaced", "That ask is already replaced");
  if (c.ask?.withdrawn)
    throw new ApiError("withdrawn", "That ask was withdrawn");
  return auth.byRole;
}

const CROSS_REPLACE_PREAUTH = Symbol("cross-replace-preauth");

/**
 * #4333: only memory-always-on.ts passes this, to roll back the confirmation
 * card it failed to finish posting. No MCP tool or route can: a caller's
 * withdraw of that card is refused 403 in the store.
 */
export const MEMORY_PROPOSAL_ROLLBACK = Symbol("memory-proposal-rollback");

/**
 * Withdraws the ask on `commentId`: its asker only (the asking agent, or the
 * person it acts for), while it has no current decision, even in a resolved
 * thread. The card stays in place, takes no more picks (409 withdrawn), and
 * leaves the asks index and inbox. Nobody is told. A retry is idempotent
 * and can name `replacedBy` to finish a cross-page replacement.
 * 403 for a guest. 403 on the server's memory confirmation card
 * (#4333), unless `rollback` is MEMORY_PROPOSAL_ROLLBACK: the server itself
 * withdrawing the card it failed to finish posting.
 */
export async function withdrawAsk<V extends CommentViewer | null>(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: V,
  replacedBy?: ReplacesRef,
  preAuth?: typeof CROSS_REPLACE_PREAUTH,
  rollback?: typeof MEMORY_PROPOSAL_ROLLBACK,
  review?: {
    withdrawal(
      id: string,
      threadId: string,
      commentId: string,
    ): Promise<{
      proof: PageProof<"comments.write">;
      createdAt: string;
      question: string;
      reviewedAt: number;
      expiresAt: number;
    }>;
    committed(): void;
  },
): Promise<V extends null ? boolean : Comment> {
  if (who.kind !== "user") throw new ApiError("forbidden", WITHDRAW_FORBIDDEN);
  if (preAuth !== CROSS_REPLACE_PREAUTH) {
    if (await isGuestMember(env, who.id))
      throw new ApiError("forbidden", WITHDRAW_FORBIDDEN);
    const c = await askComment(env, artifactId, threadId, commentId);
    const auth = await askAskerAuth(env, c, who, true);
    if (!auth.ok) {
      if (auth.unavailable)
        throw new ApiError("storage_unavailable", ROLE_OWNER_UNAVAILABLE);
      throw new ApiError("forbidden", WITHDRAW_FORBIDDEN);
    }
    // The card it was replaced by must be one the same asker posted, on a page
    // the caller can edit. Not the full replace check: a pick on the new card
    // (or another card replacing it) does not keep the old one standing, while
    // a plainly withdrawn card is dead and rejected.
    if (replacedBy)
      await checkCrossReplace(env, who, replacedBy, viewer?.caller, true);
  }
  const input = { threadId, commentId, by: actorOf(who), rate: rateKeyOf(who) };
  const checked = review
    ? await review.withdrawal(artifactId, threadId, commentId)
    : undefined;
  if (review && !checked) throw new ApiError("not_found", "Not found");
  const out = await call(() =>
    checked
      ? withdrawReviewedAsk(env, checked.proof, artifactId, input, {
          question: checked.question,
          createdAt: checked.createdAt,
          reviewedAt: checked.reviewedAt,
          expiresAt: checked.expiresAt,
        })
      : stub(env, artifactId).commentsWithdraw({
          ...input,
          ...(replacedBy ? { replacedBy } : {}),
          ...(rollback === MEMORY_PROPOSAL_ROLLBACK
            ? { memoryProposalRollback: true }
            : {}),
        }),
  );
  if (out.changed) {
    review?.committed();
    await indexDeleted(env, artifactId, threadId, commentId, false);
    invalidateAskSlotsCache(artifactId, env);
    try {
      await env.DB.batch([
        audit(
          env,
          replacedBy ? "ask.replace" : "ask.withdraw",
          { type: "ask", id: commentId },
          userActor(who.id),
          {
            detail: {
              artifactId,
              threadId,
              commentId,
              ...(replacedBy ? { replacedBy } : {}),
            },
          },
        ),
      ]);
    } catch (e) {
      logWarn("ask_withdraw_audit_failed", e, { artifactId });
    }
  }
  // Inbox batches need only the transition bit, not a rendered comment per ask.
  const result = viewer
    ? await commentView(env, out.comment, viewer)
    : out.changed;
  return result as V extends null ? boolean : Comment;
}

/**
 * After the new ask is posted: withdraws the old one on the other artifact.
 * `checkCrossReplace` already verified authorization on `old` before writing
 * `fresh` (and `fresh` was just posted by `who`), so this skips redundant hub
 * authorization checks (#3973).
 * Never throws; a DO failure is the notice for the response, and withdraw_ask
 * with `replacedBy` completes it (a retry is idempotent).
 */
async function finishCrossReplace(
  env: Env,
  who: CommentWho,
  viewer: CommentViewer,
  old: ReplacesRef,
  fresh: ReplacesRef,
): Promise<string | undefined> {
  try {
    await withdrawAsk(
      env,
      old.artifactId,
      old.threadId,
      old.commentId,
      who,
      viewer,
      fresh,
      CROSS_REPLACE_PREAUTH,
    );
    return undefined;
  } catch (e) {
    logWarn("ask_replace_incomplete", e, {
      artifactId: old.artifactId,
      newArtifactId: fresh.artifactId,
    });
    return `The new card is posted, but the old card could not be withdrawn. Call withdraw_ask { id: "${old.artifactId}", threadId: "${old.threadId}", commentId: "${old.commentId}", replacedBy: { artifactId: "${fresh.artifactId}", threadId: "${fresh.threadId}", commentId: "${fresh.commentId}" } } to finish.`;
  }
}

/**
 * The ref of a withdrawn card points at a page the viewer may not be able to
 * open: its ids and title are theirs only when they can read that page now
 * (one statement for every ref, signed-out viewers included). Otherwise the
 * ref is dropped and `withdrawn.at` stays (#3891).
 */
async function fillReplacedTitles(
  env: Env,
  comments: Comment[],
  viewer: CommentViewer,
): Promise<void> {
  const withdrawn = comments.flatMap((c) =>
    c.ask?.withdrawn?.replacedBy ? [c.ask.withdrawn] : [],
  );
  if (withdrawn.length === 0) return;
  // The request's own caller (its cap included), never a fresh uncapped one;
  // none (a test, a job): no page is readable, so every ref is dropped (#3891, #4201).
  const titles = viewer.caller
    ? await readableTitles(
        env,
        viewer.caller,
        withdrawn.flatMap((w) =>
          w.replacedBy ? [w.replacedBy.artifactId] : [],
        ),
        { comments: true },
      )
    : new Map<string, string>();
  for (const w of withdrawn) {
    const ref = w.replacedBy;
    if (!ref) continue;
    const title = titles.get(ref.artifactId);
    if (title === undefined) delete w.replacedBy;
    else if (title) ref.title = title;
  }
}

/**
 * Resolve or reopen. The thread it returns comes through the page-reads
 * module: released only after a recheck of the caller as they are now. The
 * page comes from the write proof; there is no page-id form.
 */
export async function setStatus(
  env: Env,
  proof: PageProof<"comments.write">,
  threadId: string,
  who: CommentWho,
  viewer: CommentViewer,
  status: CommentStatus,
  onChanged?: (changed: boolean) => void,
): Promise<Thread> {
  const artifactId = pageOf(proof, "comments.write");
  return setThreadStatus(
    env,
    proof,
    { threadId, status, actor: actorOf(who), rate: rateKeyOf(who) },
    async (t, changed) => {
      onChanged?.(changed);
      await indexStatus(env, artifactId, threadId, status);
      if (status === "resolved" && who.kind === "user" && !who.agent) {
        await markThreadInboxItemsDone(env, who.id, artifactId, threadId);
      }
      invalidateAskSlotsCache(artifactId, env);
      return (await threadViews(env, artifactId, [t], viewer))[0] as Thread;
    },
  );
}

/**
 * #2035: stops (or, with `removed` false, resumes) replies in a thread
 * reaching one of its agents. Only the agent's own person or the artifact's
 * owner may; a guest, a signed-out visitor or a restricted member never (404
 * for an agent they cannot see). 404 when the thread has no such agent.
 */
export async function setThreadAgent(
  env: Env,
  artifactId: string,
  threadId: string,
  key: string,
  viewer: CommentViewer,
  removed: boolean,
  /** The request's execution context: the hub withdrawal runs after the response (a hung hub must not delay the ×). */
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  if (outsider(viewer) || viewer.userId === null)
    throw new ApiError("forbidden", "Only members can change who is notified");
  // Never accept internal per-user hosted storage keys directly on the wire (#5586).
  if (isHostedAiParticipantKey(key) && !isHostedAiAgentKey(key))
    throw new ApiError("not_found", "Not found");
  const rows = new Map(
    await call(() =>
      stub(env, artifactId).commentsParticipants({ threadIds: [threadId] }),
    ),
  );
  const threadRows = rows.get(threadId) ?? [];
  const viewerId = viewer.userId;
  const isViewerHosted = (x: ParticipantRow) =>
    x.owner === viewerId &&
    (isHostedAiParticipantKey(x.key) || isHostedAiIdentity(x.identity));
  const p = isHostedAiAgentKey(key)
    ? (threadRows.find(
        (x) => isViewerHosted(x) && x.key === hostedAiParticipantKey(viewerId),
      ) ??
      threadRows.find((x) => isViewerHosted(x) && isHostedAiAgentKey(x.key)) ??
      threadRows.find((x) => isViewerHosted(x)))
    : threadRows.find((x) => x.key === key);
  if (!p) throw new ApiError("not_found", "Not found");
  const isHosted =
    isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity);
  if (isHosted) {
    // Hosted @Assistant participation is strictly per-user (#5586):
    // a member (even the artifact owner) may only mutate their own participation,
    // never expose or mutate another teammate's.
    if (p.owner !== viewerId) throw new ApiError("not_found", "Not found");
  } else if (!(viewer.owner === true || viewerId === p.owner)) {
    throw new ApiError(
      "forbidden",
      "Only the person whose agent it is, or the artifact's owner, can change this",
    );
  }
  const targets = [p];
  if (removed && !isHosted && roleIdFromKey(p.key)) {
    const lctx = await legacyRoleCtx(env, threadRows);
    for (const s of threadRows)
      if (s.key !== p.key && shadowedByRole(s, [p], lctx)) targets.push(s);
  }
  if (isHosted) {
    targets.length = 0;
    targets.push({ ...p, key: HOSTED_AI_AGENT_KEY });
  }
  for (const t of targets)
    await call(() =>
      stub(env, artifactId).commentsParticipantSet({
        threadId,
        key: t.key,
        removed,
        ...(isHosted ? { owner: viewerId } : {}),
      }),
    );
  if (!removed || isHosted) return;
  const w = Promise.all(
    targets.map((t) => withdrawHeldFor(env, artifactId, threadId, t)),
  ).then(() => undefined);
  if (ctx) ctx.waitUntil(w);
  else await w;
}

/** #2240: how long one withdrawHeld call may take before it is retried. */
export const withdrawHeldTimeout = { ms: 10_000 };

function withdrawOnce(
  hub: NonNullable<ReturnType<typeof busHub>>,
  req: Parameters<NonNullable<ReturnType<typeof busHub>>["withdrawHeld"]>[0],
) {
  // A local binding can throw synchronously. Start the timeout only once we have an RPC to race.
  const timeoutMs = withdrawHeldTimeout.ms;
  const withdrawal = hub.withdrawHeld(req);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(
      () => rej(new Error("withdrawHeld timed out")),
      timeoutMs,
    );
  });
  return Promise.race([withdrawal, timeout]).finally(() => clearTimeout(timer));
}

/** #2240: the participant wrote this comment (same member, same bus identity or name). */
function isAuthoredBy(a: StoredActor, p: ParticipantRow): boolean {
  if (a.kind !== "user" || a.ref !== p.owner || !a.agent) return false;
  const id = a.agent.identity;
  if (id && p.identity) return id.identityId === p.identity.identityId;
  // The hub lowercases names, so compare as it does.
  return (id?.name ?? a.agent.name).toLowerCase() === p.name.toLowerCase();
}

/**
 * #2175: removing an agent withdraws the notices from the thread still held
 * for it on its owner's hub. Never throws: a failure leaves them to expire.
 */
async function withdrawHeldFor(
  env: Env,
  artifactId: string,
  threadId: string,
  p: ParticipantRow,
): Promise<void> {
  try {
    const hub = busHub(env, p.owner);
    if (!hub) return;
    const held = await call(() =>
      stub(env, artifactId).commentsHeldTargets({ threadId, key: p.key }),
    );
    // #2240: asks the removed agent authored, so the hub also drops their held ask_answered notices.
    // A failed read costs only the ask ids: the held targets still go.
    const roleId = roleIdFromKey(p.key);
    const own = await call(() =>
      stub(env, artifactId).commentsAskAuthors({ threadId }),
    )
      .then(async (asks) => {
        if (!roleId)
          return asks
            .filter((a) => isAuthoredBy(a.author, p))
            .map((a) => a.commentId);
        const ids = asks
          .map((a) =>
            a.author.kind === "user" && a.author.ref === p.owner
              ? a.author.agent?.identity?.identityId
              : undefined,
          )
          .filter((x): x is string => Boolean(x));
        const faces = ids.length
          ? await agentFacesOf(env, p.owner, ids)
          : new Map();
        return asks
          .filter((a) => {
            if (isAuthoredBy(a.author, p)) return true;
            const id =
              a.author.kind === "user" && a.author.ref === p.owner
                ? a.author.agent?.identity?.identityId
                : undefined;
            return (
              !!id &&
              faces
                .get(id)
                ?.intervals?.some(
                  (iv: { roleId: string }) => iv.roleId === roleId,
                ) === true
            );
          })
          .map((a) => a.commentId);
      })
      .catch((e) => {
        logError("comment_withdraw_asks_read_failed", e);
        return [] as string[];
      });
    // Called even with no tracked targets: the hub also drops the thread's
    // held thread_reply rows by threadId (older ones carry no target).
    const req = {
      namespace: p.namespace,
      name: p.name,
      ...(roleIdFromKey(p.key) && { roleId: roleIdFromKey(p.key) }),
      ...(p.identity ? { identityId: p.identity.identityId } : {}),
      artifactId,
      threadId,
      commentIds: [...new Set([...held.map((h) => h.commentId), ...own])],
    };
    // #2240: once more on an error or a timeout; the hub's idempotency (#2211)
    // makes the repeat return what the first call already withdrew.
    const { withdrawn } = await withdrawOnce(hub, req).catch(() =>
      withdrawOnce(hub, req),
    );
    const targets = withdrawn
      .filter(
        (w) =>
          w.key === p.key &&
          (w.kind === "mention" || w.kind === "asker" || w.kind === "reply"),
      )
      .map((w) => ({
        commentId: w.commentId,
        kind: w.kind as "mention" | "asker" | "reply",
      }));
    if (targets.length === 0) return;
    await call(() =>
      stub(env, artifactId).commentsTargetsWithdraw({
        threadId,
        key: p.key,
        targets,
      }),
    );
  } catch (e) {
    logError("comment_withdraw_held_failed", e);
  }
}

/** Edits a comment's body: its author only (403 forbidden). */
export async function editComment(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho,
  viewer: CommentViewer,
  body: unknown,
  /** #2511: edit_comment over MCP: an agent edits only its own comment. REST keeps its rules. */
  ownOnly = false,
  assistantEdit?: {
    proof: PageProof<"comments.write">;
    expected: Pick<Comment, "body" | "createdAt" | "editedAt">;
    committed?: () => void;
  },
): Promise<Comment> {
  const text = checkBody(body);
  const a = actorOf(who);
  // A token without an agent identity (viewer.agent is null) skips this check
  // and falls back to the DO's own rule: only the comment's author (the same
  // person) edits it.
  if (ownOnly && viewer.agent) {
    const t = await call(() => stub(env, artifactId).commentsGet(threadId));
    const own = t.comments.find((x) => x.id === commentId);
    if (
      own &&
      !(
        own.author.kind === "user" &&
        own.author.agent &&
        askedByViewer(own, viewer)
      )
    )
      throw new ApiError("forbidden", "Only the author can edit a comment");
  }
  const input = {
    threadId,
    commentId,
    by: { kind: a.kind, ref: a.ref },
    body: text,
    guestShare: !!(viewer.userId && viewer.guest),
    typed: a.kind === "user" && a.typed === true,
    rate: rateKeyOf(who),
  };
  if (assistantEdit) {
    const { proof } = assistantEdit;
    if (
      pageOf(proof, "comments.write") !== artifactId ||
      proof.caller.kind !== "user" ||
      proof.caller.user.id !== a.ref
    )
      throw new ApiError("not_found", "Not found");
  }
  const c = assistantEdit
    ? await editAssistantCommentInStore(
        env,
        assistantEdit.proof,
        input,
        assistantEdit.expected,
        assistantEdit.committed,
      )
    : await call(() => stub(env, artifactId).commentsEdit(input));
  await heldAfterEdit(env, artifactId, commentId);
  await refreshCommentItems(env, {
    artifactId,
    commentId,
    body: c.body,
    held: c.held,
  });
  invalidateAskSlotsCache(artifactId, env);
  if (!c.held) {
    const { maybeIndexCommentGraph } = await import("./knowledge-graph.js");
    await maybeIndexCommentGraph(env, {
      artifactId,
      threadId,
      commentId: c.id,
      body: c.body,
      authorUserId: who.kind === "user" ? who.id : null,
    });
  }
  const out = await commentView(env, c, viewer);
  if (assistantEdit)
    await recheck(
      env,
      artifactId,
      assistantEdit.proof.caller,
      "comments.enabled",
    );
  return out;
}

/**
 * Deletes a comment. `who` is the caller as an author (null: a guest with no
 * id); `moderator`: the caller's level may delete anyone's (editor and up).
 * The author's own root stays as a placeholder when it has replies.
 */
export async function deleteComment(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  who: CommentWho | null,
  moderator: boolean,
  guestShare = false,
): Promise<void> {
  const a = who ? actorOf(who) : null;
  // `r` is undefined from an older DO mid-deploy: the delete stands, the index heals on read.
  const r = await call(() =>
    stub(env, artifactId).commentsDelete({
      threadId,
      commentId,
      by: a ? { kind: a.kind, ref: a.ref } : null,
      moderator,
      // Older runtimes still need this to preserve shared guests' replies.
      guestShare,
      ...(who ? { rate: rateKeyOf(who) } : {}),
    }),
  );
  await indexDeleted(env, artifactId, threadId, commentId, r?.root === true);
  invalidateAskSlotsCache(artifactId, env);
  // #2508: only a whole-thread deletion removes the replies' pictures.
  await deleteCommentPictures(env, threadId, commentId, r?.root === true).catch(
    (e) => logWarn("comment_pictures_delete_failed", e, { artifactId }),
  );
  await forgetCommentItems(env, {
    artifactId,
    threadId,
    commentId,
    root: r?.root === true,
  });
  const { maybeRemoveCommentGraph } = await import("./knowledge-graph.js");
  await maybeRemoveCommentGraph(env, artifactId, commentId);
}

/** A new thread; records the commenter for the first-run checklist (#2287). */
export async function addThread(
  ...args: Parameters<typeof addThreadInner>
): ReturnType<typeof addThreadInner> {
  let written: StoredComment | undefined;
  const opts: ExtrasOpts = {
    ...args[5],
    written: (c) => {
      written = c;
    },
  };
  const t = await addThreadInner(
    args[0],
    args[1],
    args[2],
    args[3],
    args[4],
    opts,
  );
  // A replay rebuilt the view without writing a row. Do not count it as
  // fresh activity, including onboarding and mention notifications.
  if (opts.mobile && !written) return t;
  if (written) args[5]?.written?.(written);
  if (written && !written.held) {
    const { maybeIndexCommentGraph } = await import("./knowledge-graph.js");
    await maybeIndexCommentGraph(args[0], {
      artifactId: args[1].id,
      threadId: t.id,
      commentId: written.id,
      body: written.body,
      authorUserId: args[2].kind === "user" ? args[2].id : null,
    });
  }
  // A thread on someone's seeded Welcome: it is no longer untouched (#2632).
  await markWelcomeTouched(args[0], args[1].id);
  // Only the person's own comment counts, never one an agent posted for them.
  if (args[2].kind === "user" && !args[2].agent)
    await noteCommented(args[0], args[2].id, args[1].id);
  await noteTypedComment(
    args[0],
    args[2],
    args[1].id,
    written,
    opts.after?.ctx,
  );
  // An agent's new thread can never be a reply to a mention.
  if (args[2].kind === "user" && !args[2].agent)
    await noteMentionActivity(
      args[0],
      args[1].id,
      t.id,
      args[2],
      opts.after,
      written,
    );
  return t;
}

/** A reply; records the commenter for the first-run checklist (#2287). */
export async function addReply(
  ...args: Parameters<typeof addReplyInner>
): ReturnType<typeof addReplyInner> {
  let written: StoredComment | undefined;
  const opts: ExtrasOpts = {
    ...args[7],
    written: (c) => {
      written = c;
    },
  };
  const c = await addReplyInner(
    args[0],
    args[1],
    args[2],
    args[3],
    args[4],
    args[5],
    args[6],
    opts,
  );
  if (opts.mobile && !written) return c;
  if (written) args[7]?.written?.(written);
  if (written && !written.held) {
    const { maybeIndexCommentGraph } = await import("./knowledge-graph.js");
    await maybeIndexCommentGraph(args[0], {
      artifactId: args[1],
      threadId: args[2],
      commentId: written.id,
      body: written.body,
      authorUserId: args[3].kind === "user" ? args[3].id : null,
    });
  }
  if (args[3].kind === "user" && !args[3].agent)
    await noteCommented(args[0], args[3].id, args[1]);
  await noteTypedComment(args[0], args[3], args[1], written, opts.after?.ctx);
  await noteMentionActivity(
    args[0],
    args[1],
    args[2],
    args[3],
    opts.after,
    written,
    true,
  );
  return c;
}

/**
 * #2953: the person's first comment typed in the web app, on any page (a new
 * thread, a reply, a mention included): the checklist's "Comment on a page"
 * and the first_comment event. A token, MCP, agent or anonymous comment never
 * counts (typedByPerson reads the credential kind the route set, #1797), and a
 * guest-role or inactive account earns nothing (the upsert checks the user:
 * the checklist is for active non-guest members). Never throws.
 */
async function noteTypedComment(
  env: Env,
  who: CommentWho,
  artifactId: string,
  written: StoredComment | undefined,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
): Promise<void> {
  if (who.kind !== "user" || !typedByPerson(who)) return;
  const at = written ? Date.parse(written.createdAt) : Number.NaN;
  await noteFirstComment(
    env,
    who.id,
    artifactId,
    Number.isFinite(at) ? at : Date.now(),
  );
  await noteMemberFirst(env, who.id, "first_comment", ctx);
}

/**
 * #2478: after a comment lands, the two first-times that live in a thread.
 * A person's comment that mentioned one of their own agents starts the
 * "no reply yet" clock (read from the comment just written, no thread read);
 * one of the owner's own agents (a verified bus identity, #1822) replying in a
 * thread after the owner's typed comment that mentioned that exact agent is
 * the step-4 reply. Cheap checks first (the owner, the first time still
 * unset), then it runs off the response path like the asker notice. Never throws.
 */
async function noteMentionActivity(
  env: Env,
  artifactId: string,
  threadId: string,
  who: CommentWho,
  after: Announce | undefined,
  written: StoredComment | undefined,
  reply = false,
): Promise<void> {
  if (who.kind !== "user") return;
  const own = (t: StoredTarget): boolean => t.owner === who.id;
  if (!who.agent) {
    if (!written?.mentions?.some(own)) return;
    await inBackground(
      after?.ctx,
      pendingFirst(env, who.id, mentionedKey(who.id)).then(
        (pending) => pending && noteMentioned(env, who.id),
      ),
    );
    return;
  }
  const me = who.agent.identity?.identityId;
  if (!reply || !me) return;
  await inBackground(
    after?.ctx,
    (async () => {
      if (!(await pendingFirst(env, who.id, mentionRepliedKey(who.id)))) return;
      const { comments } = await call(() =>
        stub(env, artifactId).commentsGet(threadId),
      );
      const face = (await agentFacesOf(env, who.id, [me])).get(me);
      const roleIds = new Set(
        (face?.intervals ?? [])
          .filter((iv) => iv.until === null)
          .map((iv) => iv.roleId),
      );
      const asked = comments
        .slice(0, -1)
        .some(
          (c) =>
            isTyped(c.author) &&
            c.author.ref === who.id &&
            c.mentions?.some(
              (m) =>
                own(m) &&
                (m.identity?.identityId === me ||
                  (roleIdFromKey(m.key) !== undefined &&
                    roleIds.has(roleIdFromKey(m.key) as string))),
            ),
        );
      if (asked && (await noteMentionReplied(env, who.id)))
        await noteMemberFirst(
          env,
          who.id,
          "agent_replied_to_mention",
          after?.ctx,
        );
    })(),
  );
}
