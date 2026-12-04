import type { McpServer } from "@modelcontextprotocol/server";
import {
  type Authorized,
  authorize,
  authorizedPage,
  canCtx,
} from "../../auth/authz.js";
import { can, dataWriteCreates, isGuestRole } from "../../auth/policy.js";
import { requireFreeData } from "../../billing/caps.js";
import { recordDataCreator } from "../../billing/creators.js";
import { ApiError } from "../../http/errors.js";
import {
  type RuntimeStub,
  runtimeCall,
  runtimeStub,
} from "../../runtime/do.js";
import { capsOf } from "../../runtime/routes.js";
import {
  dataGetFor,
  dataListBudgetedFor,
  dataListFor,
  dataQueryFor,
} from "../../services/page-reads.js";
import { guard, ok, type ToolEnv } from "../server.js";
import {
  MCP_DEFAULT_DATA_LIST_LIMIT,
  MCP_DEFAULT_JSON_BUDGET_BYTES,
} from "../size-budget.js";
import { toolConfig } from "../tool-defs.js";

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
  if (action === "data.read") {
    const access = await readAccess(t, id);
    // page-read-ok: after-authorize the stub of the page the data.read proof names; the tools read through the page-reads wrappers, this is the seam the tests use
    return runtimeStub(t.env, authorizedPage(access, "data.read"));
  }
  return (await storeOf(t, id, action)).s;
}

/** The db capability, or the seed right of the uncapped personal owner (B14, narrowed). */
function requireDb(
  t: Pick<ToolEnv, "caller">,
  level: Parameters<typeof can>[0],
  a: Parameters<typeof canCtx>[1],
): void {
  if (
    !capsOf(a.capabilities).db &&
    !can(level, "data.seed", canCtx(t.caller, a))
  )
    throw new ApiError(
      "capability_denied",
      "This artifact does not declare the db capability",
    );
}

/**
 * authorize(data.read) and the db capability: the proof the read wrappers of
 * page-reads.ts take (they read the page it names and recheck after the fetch).
 */
export async function readAccess(
  t: Pick<ToolEnv, "env" | "caller">,
  id: string,
): Promise<Authorized<"data.read">> {
  const access = await authorize(t.env, t.caller, id, "data.read");
  requireDb(t, access.level, access.artifact);
  return access;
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
  requireDb(t, level, a);
  // page-read-ok: after-authorize the page data store for a WRITE tool, after authorize(data.write); reads take readAccess and the wrappers of page-reads.ts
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
  const where = (id: string, collection: string) =>
    `${id} collection "${collection}"`;

  server.registerTool(
    "artifact_data_get",
    toolConfig("artifact_data_get"),
    (i) =>
      guard(async () => {
        const access = await readAccess(t, i.id);
        const doc = await dataGetFor(t.env, access, i.collection, i.docId);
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
        const access = await readAccess(t, i.id);
        const page =
          i.limit !== undefined
            ? await dataListFor(t.env, access, i.collection, i.cursor, i.limit)
            : await dataListBudgetedFor(
                t.env,
                access,
                i.collection,
                i.cursor,
                MCP_DEFAULT_DATA_LIST_LIMIT,
                MCP_DEFAULT_JSON_BUDGET_BYTES,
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
        const access = await readAccess(t, i.id);
        const page = await dataQueryFor(t.env, access, i.collection, i.query);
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
        const { s, creator } = await storeOf(t, i.id, "data.write");
        await freeDataCap(t.env, s, i.collection, i.docId, true, creator);
        const doc = await runtimeCall(() =>
          s.set(i.collection, i.docId, i.data, actor, isGuestRole(t.user.role)),
        );
        await counted(creator);
        return ok(`Set "${i.docId}" in ${where(i.id, i.collection)}`, doc);
      }),
  );

  server.registerTool(
    "artifact_data_update",
    toolConfig("artifact_data_update"),
    (i) =>
      guard(async () => {
        const { s, creator } = await storeOf(t, i.id, "data.write");
        await freeDataCap(t.env, s, i.collection, i.docId, true, creator);
        const doc = await runtimeCall(() =>
          s.update(
            i.collection,
            i.docId,
            i.patch,
            actor,
            isGuestRole(t.user.role),
          ),
        );
        await counted(creator);
        return ok(`Updated "${i.docId}" in ${where(i.id, i.collection)}`, doc);
      }),
  );

  server.registerTool(
    "artifact_data_delete",
    toolConfig("artifact_data_delete"),
    (i) =>
      guard(async () => {
        const { s, creator } = await storeOf(t, i.id, "data.write");
        await freeDataCap(t.env, s, i.collection, i.docId, false, creator);
        await runtimeCall(() => s.delete(i.collection, i.docId, actor));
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
