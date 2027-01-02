import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.js";
import {
  type AssertExactMethods,
  createLazyDoProxy,
  createLazyModuleLoader,
  defineLazyMethods,
  type PublicMethodNames,
} from "../lazy-do.js";
import type { DocRoom as RealDocRoom } from "./room.js";

const GET_IMPL = Symbol("getDocRoomImpl");
const IMPL = Symbol("docRoomImpl");
const loadDocRoom = createLazyModuleLoader(() => import("./room.js"));

const METHODS = [
  "exportMigrationSnapshot",
  "importMigrationSnapshot",
  "accessChangedAt",
  "closeSockets",
  "closeAllSockets",
  "closeActor",
  "flush",
  "compact",
  "noteEdit",
  "saveVersion",
  "saveBeforeAgentEdit",
  "restore",
  "matchesQuote",
  "resolveQuote",
  "applyOps",
  "applyPublishRevision",
  "rollbackSuggestions",
  "markdown",
  "json",
  "state",
  "size",
] as const satisfies readonly (keyof RealDocRoom & string)[];

type _CheckMethods = AssertExactMethods<
  Exclude<
    PublicMethodNames<RealDocRoom, DurableObject<Env>>,
    "fetch" | "alarm" | "webSocketMessage" | "webSocketClose" | "webSocketError"
  >,
  (typeof METHODS)[number]
>;
const _checkMethods: _CheckMethods = true;
void _checkMethods;

/**
 * Lightweight Worker entrypoint shell for DocRoom.
 * Defers importing Yjs, lib0, ProseMirror, Markdown-it, and page-reads until
 * a DocRoom DO instance actually wakes (loaded inside `blockConcurrencyWhile`).
 */
export class DocRoom extends DurableObject<Env> {
  [IMPL]: RealDocRoom | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await this[GET_IMPL]();
    });
    // biome-ignore lint/correctness/noConstructorReturn: lazy DO proxy forwards instance property and test-hook access to the loaded implementation
    return createLazyDoProxy(this, (self) => self[IMPL]);
  }

  async [GET_IMPL](): Promise<RealDocRoom> {
    if (!this[IMPL]) {
      const { DocRoom: Real } = await loadDocRoom();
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

  override async webSocketClose(ws: WebSocket): Promise<void> {
    return (await this[GET_IMPL]()).webSocketClose(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    return (await this[GET_IMPL]()).webSocketError(ws);
  }
}

defineLazyMethods<RealDocRoom>(
  DocRoom.prototype,
  METHODS,
  (self) => (self as DocRoom)[GET_IMPL](),
  (self) => (self as DocRoom)[IMPL],
);
