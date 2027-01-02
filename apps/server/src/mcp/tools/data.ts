import type { McpServer } from "@modelcontextprotocol/server";
import { authorize, canCtx } from "../../auth/authz.js";
import { evalCan } from "../../auth/dafny-policy/runtime.js";
import { dataWriteCreates, isGuestRole } from "../../auth/policy.js";
import { activeFreeCaps, requireFreeData } from "../../billing/caps.js";
import { recordDataCreator } from "../../billing/creators.js";
import { ApiError } from "../../http/errors.js";
import {
  type RuntimeStub,
  runtimeCall,
  runtimeStub,
} from "../../runtime/do.js";
import { capsOf } from "../../runtime/routes.js";
import { agentTouch } from "../../runtime/viewer-presence-agent.js";
import { guard, ok, type ToolEnv } from "../server.js";
import {
  MCP_DEFAULT_DATA_LIST_LIMIT,
  MCP_DEFAULT_JSON_BUDGET_BYTES,
} from "../size-budget.js";
import { toolConfig } from "../tool-defs.js";

// Leave room for escaped JSON and framing in the 24k model tool result.
// Limit inside the runtime so cursors always point at the first unread row.
const ASSISTANT_PAGE_BYTES = 11000;

/**
 * The artifact's runtime DO after the access check, as on the REST runtime
 * routes (spec §6.7): `can(level, "data.read" | "data.write")` (else 404),
 * then the `db` capability (403 capability_denied, since access is already
 * proven), except for the uncapped personal owner, so an agent can seed data
 * before declaring db (B14, narrowed: `can(level, "data.seed")`). Capped
 * callers can't write.
 */
export async function store(
  t: Pick<ToolEnv, "env" | "caller">,
  id: string,
  action: "data.read" | "data.write",
): Promise<RuntimeStub> {
  return (await storeOf(t, id, action)).s;
}

/** Hosted billing's free-tier data caps (billing/caps.ts), before a write. */
const freeDataCap = (
  env: ToolEnv["env"],
  s: RuntimeStub,
  col: string,
  id: string,
  adds: boolean,
  creator: boolean,
) =>
  requireFreeData(
    env,
    () => runtimeCall(() => s.capUsage(col, id)),
    adds,
    !creator,
  );

/** store(), and whether a write counts its caller as a creator (editor level or above). */
async function storeOf(
  t: Pick<ToolEnv, "env" | "caller">,
  id: string,
  action: "data.read" | "data.write",
): Promise<{ s: RuntimeStub; creator: boolean }> {
  const { level, artifact: a } = await authorize(t.env, t.caller, id, action);
  if (
    !capsOf(a.capabilities).db &&
    !evalCan(level, "data.seed", canCtx(t.caller, a))
  )
    throw new ApiError(
      "capability_denied",
      "This artifact does not declare the db capability",
    );
  return {
    s: runtimeStub(t.env, id),
    creator:
      action === "data.write" &&
      t.caller.kind === "user" &&
      dataWriteCreates(level),
  };
}

export function registerDataTools(server: McpServer, t: ToolEnv): void {
  // Same actor as the user's REST writes: one rate bucket per user.
  const actor = `u:${t.user.id}`;
  /** After a successful write: CREATOR (an agent counts for its owner). */
  const counted = (creator: boolean) =>
    creator ? recordDataCreator(t.env, t.user.id, Date.now()) : undefined;
  /** #5715: a verified session's write answers its own data agent actions. */
  const writer = () =>
    t.agent?.identity && {
      userId: t.user.id,
      identityId: t.agent.identity.identityId,
    };
  const where = (id: string, collection: string) =>
    `${id} collection "${collection}"`;

  server.registerTool(
    "artifact_data_get",
    toolConfig("artifact_data_get"),
    (i) =>
      guard(async () => {
        const s = await store(t, i.id, "data.read");
        const touch = await agentTouch(
          t.env,
          i.id,
          t.viewerAgent,
          false,
          i.activity,
        );
        const doc = await runtimeCall(() =>
          s.get(i.collection, i.docId, touch),
        );
        return ok(
          `${doc ? "Found" : "No"} document "${i.docId}" in ${where(i.id, i.collection)}`,
          { doc },
        );
      }),
  );

  server.registerTool(
    "artifact_data_list",
    toolConfig("artifact_data_list"),
    (i) =>
      guard(async () => {
        const s = await store(t, i.id, "data.read");
        const touch = await agentTouch(
          t.env,
          i.id,
          t.viewerAgent,
          false,
          i.activity,
        );
        const page = await runtimeCall(() =>
          t.credential?.kind === "assistant_read"
            ? s.listBudgeted(
                i.collection,
                i.cursor,
                i.limit ?? MCP_DEFAULT_DATA_LIST_LIMIT,
                ASSISTANT_PAGE_BYTES,
                touch,
              )
            : i.limit !== undefined
              ? s.list(i.collection, i.cursor, i.limit, touch)
              : s.listBudgeted(
                  i.collection,
                  i.cursor,
                  MCP_DEFAULT_DATA_LIST_LIMIT,
                  MCP_DEFAULT_JSON_BUDGET_BYTES,
                  touch,
                ),
        );
        const hasOversized = page.items.some(
          (d) => "truncated" in d && d.truncated === true,
        );
        return ok(
          `${page.items.length} documents in ${where(i.id, i.collection)}${
            hasOversized
              ? " (oversized item summarized: call artifact_data_get for full doc)"
              : ""
          }${page.nextCursor ? " (more: pass cursor)" : ""}`,
          page,
        );
      }),
  );

  server.registerTool(
    "artifact_data_query",
    toolConfig("artifact_data_query"),
    (i) =>
      guard(async () => {
        const s = await store(t, i.id, "data.read");
        const touch = await agentTouch(
          t.env,
          i.id,
          t.viewerAgent,
          false,
          i.activity,
        );
        const page = await runtimeCall(() =>
          t.credential?.kind === "assistant_read"
            ? s.queryBudgeted(
                i.collection,
                i.query,
                ASSISTANT_PAGE_BYTES,
                touch,
              )
            : s.query(i.collection, i.query, touch),
        );
        return ok(
          `${page.items.length} matching documents in ${where(i.id, i.collection)}${page.nextCursor ? " (more: pass cursor)" : ""}`,
          page,
        );
      }),
  );

  server.registerTool(
    "artifact_data_set",
    toolConfig("artifact_data_set"),
    (i) =>
      guard(async () => {
        const create = t.agent?.hosted ? t.assistantCreateRecord : undefined;
        if (t.agent?.hosted && !create)
          throw new ApiError("not_found", "Not found");
        const { s, creator } = await storeOf(t, i.id, "data.write");
        if (create && !creator) throw new ApiError("not_found", "Not found");
        // Cap checks can charge the daily write counter. Refuse stale
        // claims first and recheck access after any cap I/O.
        const recheck = await create?.claim(i);
        await freeDataCap(t.env, s, i.collection, i.docId, true, creator);
        if (recheck && activeFreeCaps(t.env)) await recheck();
        const touch = create
          ? undefined
          : await agentTouch(t.env, i.id, t.viewerAgent, true, i.activity);
        const doc = await runtimeCall(() =>
          create
            ? s.createMissingRecord(i.collection, i.docId, i.data, actor)
            : s.set(
                i.collection,
                i.docId,
                i.data,
                actor,
                isGuestRole(t.user.role),
                touch,
                writer(),
              ),
        );
        create?.committed(doc.updatedAt);
        await counted(creator);
        return ok(`Set "${i.docId}" in ${where(i.id, i.collection)}`, doc);
      }),
  );

  server.registerTool(
    "artifact_data_update",
    toolConfig("artifact_data_update"),
    (i) =>
      guard(async () => {
        const guardRecord = t.agent?.hosted ? t.assistantRecord : undefined;
        if (t.agent?.hosted && !guardRecord)
          throw new ApiError("not_found", "Not found");
        const { s, creator } = await storeOf(t, i.id, "data.write");
        // An Assistant patch can only change a previously read row. Ordinary
        // MCP retains its upsert and viewer activity behavior.
        await freeDataCap(
          t.env,
          s,
          i.collection,
          i.docId,
          !guardRecord,
          creator,
        );
        const expected = await guardRecord?.claim(i, creator);
        const touch = guardRecord
          ? undefined
          : await agentTouch(t.env, i.id, t.viewerAgent, true, i.activity);
        const doc = await runtimeCall(() =>
          s.update(
            i.collection,
            i.docId,
            i.patch,
            actor,
            isGuestRole(t.user.role),
            touch,
            expected,
            writer(),
          ),
        );
        guardRecord?.committed(doc.updatedAt);
        await counted(creator);
        return ok(`Updated "${i.docId}" in ${where(i.id, i.collection)}`, doc);
      }),
  );

  server.registerTool(
    "artifact_data_delete",
    toolConfig("artifact_data_delete"),
    (i) =>
      guard(async () => {
        const approval = t.agent?.hosted ? t.assistantDeleteRecord : undefined;
        if (t.agent?.hosted && !approval)
          throw new ApiError("not_found", "Not found");
        const { s, creator } = await storeOf(t, i.id, "data.write");
        if (approval && !creator) throw new ApiError("not_found", "Not found");
        const grant = await approval?.claim(i);
        await freeDataCap(t.env, s, i.collection, i.docId, false, creator);
        if (approval) {
          if (!grant) throw new ApiError("not_found", "Not found");
          if (activeFreeCaps(t.env)) await grant.recheck();
          const { expected, reviewedAt, expiresAt } = grant;
          const deleted = await runtimeCall(() =>
            s.deleteReviewedRecord(
              i.collection,
              i.docId,
              actor,
              expected,
              reviewedAt,
              expiresAt,
            ),
          );
          if (deleted !== true)
            throw new ApiError("conflict", "Record changed.");
          approval.committed();
        } else {
          const touch = await agentTouch(
            t.env,
            i.id,
            t.viewerAgent,
            true,
            i.activity,
          );
          await runtimeCall(() =>
            s.delete(i.collection, i.docId, actor, touch, writer()),
          );
        }
        await counted(creator);
        return ok(`Deleted "${i.docId}" from ${where(i.id, i.collection)}`, {
          id: i.id,
          collection: i.collection,
          docId: i.docId,
          deleted: true,
        });
      }),
  );
}
