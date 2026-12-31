import { DurableObject } from "cloudflare:workers";
import type { Agent } from "agents";
import type { Env } from "../env.js";
import {
  type AssertExactMethods,
  createLazyDoProxy,
  createLazyModuleLoader,
  defineLazyMethods,
  type PublicMethodNames,
} from "../lazy-do.js";
import type { AssistantAgent as RealAssistantAgent } from "./assistant-agent.js";

const GET_IMPL = Symbol("getAssistantAgentImpl");
const IMPL = Symbol("assistantAgentImpl");
const loadAssistantAgent = createLazyModuleLoader(
  () => import("./assistant-agent.js"),
);

const METHODS = [
  "step",
  "report",
  "scratchPut",
  "scratchRead",
  "scratchClear",
  "sweepScratch",
  "rememberPdf",
  "lookupPdf",
  "busSelf",
  "setBusStatus",
  "listBusAgents",
  "sendBusMessage",
  "librarySendLedger",
  "clearLibrarySends",
  "startLibraryTurn",
  "runLibraryTurn",
  "watchdogLibraryTurn",
  "stopLibraryTurn",
  "checkLibraryTurn",
  "clearLibraryTurnMarker",
  "receiveBusMessage",
  "searchCatalog",
  "resolveConnector",
  "servers",
  "eraseConnectors",
  "manage",
  "invoke",
  "connectorReviews",
  "libraryApprovalStates",
  "clearLibraryApprovals",
  "decide",
  "decideOrRefresh",
] as const satisfies readonly (keyof RealAssistantAgent & string)[];

type _CheckMethods = AssertExactMethods<
  PublicMethodNames<RealAssistantAgent, Agent<Env & Cloudflare.Env>>,
  (typeof METHODS)[number]
>;
const _checkMethods: _CheckMethods = true;
void _checkMethods;

/**
 * Lightweight Worker entrypoint shell for AssistantAgent.
 * Defers importing `agents`, AI SDK providers, and `@modelcontextprotocol/client`
 * until an AssistantAgent DO instance actually handles a request, alarm, or RPC.
 */
export class AssistantAgent extends DurableObject<Env> {
  [IMPL]: RealAssistantAgent | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // biome-ignore lint/correctness/noConstructorReturn: lazy DO proxy forwards instance property and test-hook access to the loaded implementation
    return createLazyDoProxy(this, (self) => self[IMPL]);
  }

  async [GET_IMPL](): Promise<RealAssistantAgent> {
    if (!this[IMPL]) {
      const { AssistantAgent: Real } = await loadAssistantAgent();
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
    await (await this[GET_IMPL]()).webSocketMessage?.(ws, message);
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    await (await this[GET_IMPL]()).webSocketClose?.(ws, code, reason, wasClean);
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await (await this[GET_IMPL]()).webSocketError?.(ws, error);
  }
}

defineLazyMethods<RealAssistantAgent>(
  AssistantAgent.prototype,
  METHODS,
  (self) => (self as AssistantAgent)[GET_IMPL](),
  (self) => (self as AssistantAgent)[IMPL],
);
