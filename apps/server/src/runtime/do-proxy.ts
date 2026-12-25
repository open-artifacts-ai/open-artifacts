import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.js";
import {
  type AssertExactMethods,
  createLazyDoProxy,
  createLazyModuleLoader,
  defineLazyMethods,
  type PublicMethodNames,
} from "../lazy-do.js";
import type { ArtifactRuntime as RealArtifactRuntime } from "./do.js";

const GET_IMPL = Symbol("getArtifactRuntimeImpl");
const IMPL = Symbol("artifactRuntimeImpl");
const loadArtifactRuntime = createLazyModuleLoader(() => import("./do.js"));

const METHODS = [
  "exportMigrationSnapshot",
  "importMigrationSnapshot",
  "capUsage",
  "totalBytes",
  "get",
  "count",
  "list",
  "listBudgeted",
  "query",
  "queryBudgeted",
  "createMissingRecord",
  "set",
  "setRaw",
  "update",
  "updateRaw",
  "matchesReviewedRecord",
  "deleteReviewedRecord",
  "delete",
  "replaceRaw",
  "storageGet",
  "storageEntry",
  "storageSet",
  "storageSetRaw",
  "storageDelete",
  "storageList",
  "touchViewerAgent",
  "viewerAgentProfile",
  "accessChangedAt",
  "whenIndexed",
  "scheduleIndex",
  "pendingIndex",
  "thumbnailJob",
  "pendingThumbnail",
  "pushEvent",
  "livePresentationAction",
  "closeSockets",
  "closeActor",
  "closeAllSockets",
  "backfillInboxThreads",
  "backfillWords",
  "dedupLegacyMirrors",
  "beginAgentRun",
  "agentRunFeed",
  "agentRunList",
  "pendingAgentRun",
  "settleAgentRun",
  "cancelAgentRun",
  "broadcastAiStatus",
  "pauseHostedAi",
  "enqueueHostedAiCommentReply",
  "commentsList",
  "commentsTypedFirsts",
  "commentsOpenMentions",
  "commentsGet",
  "commentsGetWithLatest",
  "commentsTake",
  "commentsReceived",
  "commentsAdd",
  "commentsReply",
  "commentsAnswerReserve",
  "commentsAnswerRelease",
  "commentsAnswer",
  "commentsRetract",
  "commentsPass",
  "commentsTakeBack",
  "commentsWithdraw",
  "commentsWithdrawAssistant",
  "commentsTargetStates",
  "commentsAnswerNotice",
  "commentsTargetSettle",
  "commentsEmailClaim",
  "commentsEmailRefund",
  "commentsThreadReplyTake",
  "commentsUnhold",
  "commentsParticipants",
  "commentsParticipantSet",
  "commentsHeldTargets",
  "commentsAskAuthors",
  "commentsAskRead",
  "commentsTargetsWithdraw",
  "commentsHeldRetryArm",
  "pendingHeldRetry",
  "commentsHeldScan",
  "commentsHeldCanon",
  "commentsRelease",
  "commentsFinishHeld",
  "commentsReplyTargets",
  "commentsThreadReplyRefund",
  "commentsStatus",
  "commentsEdit",
  "commentsEditAssistant",
  "commentsDelete",
  "toggleReaction",
  "setReaction",
  "commentsImport",
  "destroy",
] as const satisfies readonly (keyof RealArtifactRuntime & string)[];

type _CheckMethods = AssertExactMethods<
  Exclude<
    PublicMethodNames<RealArtifactRuntime, DurableObject<Env>>,
    | "fetch"
    | "alarm"
    | "webSocketMessage"
    | "webSocketClose"
    | "webSocketError"
    | "now"
    | "indexer"
    | "heldReconciler"
    | "thumbnailer"
    | "livePresentFlagCheck"
    | "hostedAiJobRunner"
  >,
  (typeof METHODS)[number]
>;
const _checkMethods: _CheckMethods = true;
void _checkMethods;

/**
 * Lightweight Worker entrypoint shell for ArtifactRuntime.
 * Defers importing `@oa/shared`, page-reads, inline-edit, search, and comments
 * stores until an ArtifactRuntime DO instance actually wakes.
 */
export class ArtifactRuntime extends DurableObject<Env> {
  [IMPL]: RealArtifactRuntime | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await this[GET_IMPL]();
    });
    // biome-ignore lint/correctness/noConstructorReturn: lazy DO proxy forwards instance property and test-hook access to the loaded implementation
    return createLazyDoProxy(this, (self) => self[IMPL]);
  }

  async [GET_IMPL](): Promise<RealArtifactRuntime> {
    if (!this[IMPL]) {
      const { ArtifactRuntime: Real } = await loadArtifactRuntime();
      this[IMPL] ??= new Real(this.ctx, this.env);
    }
    return this[IMPL];
  }

  override async fetch(request: Request): Promise<Response> {
    return (await this[GET_IMPL]()).fetch(request);
  }

  override async alarm(): Promise<void> {
    return (await this[GET_IMPL]()).alarm();
  }

  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    return (await this[GET_IMPL]()).webSocketMessage(ws, message);
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return (await this[GET_IMPL]()).webSocketClose(ws, code);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    return (await this[GET_IMPL]()).webSocketError(ws);
  }
}

defineLazyMethods<RealArtifactRuntime>(
  ArtifactRuntime.prototype,
  METHODS,
  (self) => (self as ArtifactRuntime)[GET_IMPL](),
  (self) => (self as ArtifactRuntime)[IMPL],
);
