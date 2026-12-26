import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.js";
import {
  type AssertExactMethods,
  createLazyDoProxy,
  createLazyModuleLoader,
  defineLazyMethods,
  type PublicMethodNames,
} from "../lazy-do.js";
import type { BusHub as RealBusHub } from "./hub.js";

const GET_IMPL = Symbol("getBusHubImpl");
const IMPL = Symbol("busHubImpl");
const loadBusHub = createLazyModuleLoader(() => import("./hub.js"));
// Keep in sync with PING/PONG in @oa/bus-protocol (packages/bus-protocol/src/protocol.ts).
const PING = "ping";
const PONG = "pong";

const METHODS = [
  "exportMigrationSnapshot",
  "importMigrationSnapshot",
  "assistantSelf",
  "assistantSetStatus",
  "assistantListAgents",
  "assistantSendMessage",
  "assistantSendStates",
  "assistantStatus",
  "currentAssistantStatus",
  "snapshot",
  "nameReservations",
  "listRoles",
  "listClearedRoles",
  "clearedRolesAcknowledged",
  "restoreClearedRole",
  "dismissClearedRole",
  "setClearedRolesAcknowledged",
  "putRole",
  "handOverRole",
  "pendingRoleMoveAudits",
  "settleRoleMoveAudits",
  "actOnAwayRole",
  "deleteRole",
  "listReach",
  "putReach",
  "deleteReach",
  "deliverNotice",
  "withdrawHeld",
  "agentByProof",
  "agentByNativeRef",
  "confirmNativeRef",
  "proofSeen",
  "awaitProofLink",
  "codexVersionTarget",
  "codexCallCheck",
  "codexCallVerdict",
  "codexCallDecision",
  "childCallDecision",
  "proofMissReason",
  "identityOf",
  "ownedProfile",
  "profileOf",
  "namesOf",
  "rolesOf",
  "roleHolderFor",
  "roleAskOwner",
  "waitingOf",
  "presenceOf",
  "busyOf",
  "linkVerdict",
  "linkReport",
  "ping",
  "listLinks",
  "putLink",
  "deleteLink",
  "proposeLink",
  "pendingNamespaceProposals",
  "viewLinkProposal",
  "decideLinkProposal",
  "proposeReach",
  "viewReachProposal",
  "decideReachProposal",
  "proposeRole",
  "viewRoleProposal",
  "decideRoleProposal",
  "decideRoleProposalById",
  "expireRoleProposalsOf",
  "pendingProposalSources",
  "expireLinkProposalsOf",
  "listRoleProposals",
  "wipe",
  "closeAll",
  "revokeMachine",
  "ownerAwayChanged",
  "installNow",
  "runVersionChanged",
  "observeRelease",
  "activeWaitingKeys",
  "listLocalStdioConnectors",
  "localStdioRequest",
] as const satisfies readonly (keyof RealBusHub & string)[];

type _CheckMethods = AssertExactMethods<
  Exclude<
    PublicMethodNames<RealBusHub, DurableObject<Env>>,
    "fetch" | "alarm" | "webSocketMessage" | "webSocketClose" | "webSocketError"
  >,
  (typeof METHODS)[number]
>;
const _checkMethods: _CheckMethods = true;
void _checkMethods;

/**
 * Lightweight Worker entrypoint shell for BusHub.
 * Sets WebSocket ping/pong auto-response synchronously and loads `./hub.js`
 * inside `blockConcurrencyWhile` when a BusHub DO instance actually wakes.
 */
export class BusHub extends DurableObject<Env> {
  [IMPL]: RealBusHub | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    void ctx.blockConcurrencyWhile(async () => {
      await this[GET_IMPL]();
    });
    // biome-ignore lint/correctness/noConstructorReturn: lazy DO proxy forwards instance property and test-hook access to the loaded implementation
    return createLazyDoProxy(this, (self) => self[IMPL]);
  }

  async [GET_IMPL](): Promise<RealBusHub> {
    if (!this[IMPL]) {
      const { BusHub: Real, initBusHub } = await loadBusHub();
      if (!this[IMPL]) {
        const impl = new Real(this.ctx, this.env, { deferInit: true });
        await initBusHub(impl);
        this[IMPL] = impl;
      }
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

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    return (await this[GET_IMPL]()).webSocketError(ws, error);
  }
}

defineLazyMethods<RealBusHub>(
  BusHub.prototype,
  METHODS,
  (self) => (self as BusHub)[GET_IMPL](),
  (self) => (self as BusHub)[IMPL],
);
