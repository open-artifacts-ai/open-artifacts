import { BusAddressSchema } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { type ArtifactRow, accessLevel, callerOf } from "../auth/authz.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { linkedFields } from "../services/agent-display.js";
import {
  type AgentFaceRow,
  agentFacesOf,
  agentIdentityOf,
  busView,
  roleFacesOf,
} from "../services/bus.js";
import {
  agentKey,
  type RosterAgent,
  roleKey,
} from "../services/comment-agents.js";
import type { CommentWho } from "../services/comments.js";
import { getUser } from "../services/users.js";
import {
  type LinkedAgentOverrideRow,
  readLinkedAgentOverrideRow,
} from "./relink-agent.js";

/**
 * #4286: resolve a linked_agent override to a RosterAgent. The identity JSON
 * and userId come from the artifacts row, not the version.
 */
async function resolveLinkedAgent(
  env: Env,
  a: Pick<ArtifactRow, "id" | "currentVersion">,
  who: CommentWho,
  identityJson: string,
  userId: string | null,
): Promise<RosterAgent | null> {
  if (!userId) return null;
  let id: {
    identityId?: unknown;
    namespace?: unknown;
    name?: unknown;
    kind?: unknown;
  };
  try {
    id = JSON.parse(identityJson);
  } catch {
    return null;
  }
  const address = BusAddressSchema.safeParse({
    namespace: id.namespace,
    name: id.name,
  });
  if (!address.success) return null;
  if (who.kind === "user" && who.agent?.identity?.identityId === id.identityId)
    return null;
  const user = await getUser(env, userId);
  if (
    !user ||
    !canConnect(user) ||
    !(await accessLevel(env, callerOf(user), a.id))
  )
    return null;
  const view = await busView(env, userId, {});
  if (!view.read) return null;
  const targetName = (
    typeof id.name === "string" ? id.name : address.data.name
  ).toLowerCase();
  const candidates = view.agents.filter(
    (x) => x.name.toLowerCase() === targetName,
  );
  const ordered = [
    ...candidates.filter(
      (x) => x.namespace === address.data.namespace || x.global,
    ),
    ...candidates.filter(
      (x) => x.namespace !== address.data.namespace && !x.global,
    ),
  ];
  for (const cand of ordered) {
    const liveAddr = { namespace: cand.namespace, name: cand.name };
    if (!BusAddressSchema.safeParse(liveAddr).success) continue;
    let resolved: { identityId: string; kind: string } | null = null;
    if (typeof id.identityId === "string") {
      const at = await agentIdentityOf(env, userId, liveAddr);
      if (at?.identityId !== id.identityId) continue;
      resolved = at;
    }
    return {
      key: await agentKey(a.id, userId, liveAddr),
      name: liveAddr.name,
      online: cand.state === "live",
      userId,
      address: liveAddr,
      ...(resolved
        ? { identityId: resolved.identityId, ...linkedFields(resolved, false) }
        : { linked: false }),
    };
  }
  return null;
}

/**
 * #1968: the agent that published the version a page-wide thread starts on, as
 * a roster agent, or null. Only a linked one counts: the version carries the
 * server-set identity (#1822) of the bus session that proved itself on the
 * publisher's own hub, so the address is exact and never another member's.
 * Null for a web publish, an unlinked agent, a publisher who can no longer
 * read the artifact or hold a bus, and the author's own agent.
 */
export async function pagePublisher(
  env: Env,
  a: Pick<ArtifactRow, "id" | "currentVersion">,
  who: CommentWho,
  existingOverride?: LinkedAgentOverrideRow,
): Promise<RosterAgent | null> {
  // #4286: an explicit linked_agent override takes precedence over the
  // version's natural publisher. linked_agent_updated_at non-null with
  // linked_agent_identity null is an explicit unlink.
  const override =
    existingOverride ?? (await readLinkedAgentOverrideRow(env, a.id));
  if (override?.updatedAt != null) {
    if (!override.identity) return null;
    return resolveLinkedAgent(env, a, who, override.identity, override.userId);
  }

  const row = await stmt(
    env.DB,
    "select agent_identity as identity, created_by as userId, created_at as createdAt from versions where artifact_id = ? and version = ?",
  )
    .bind(a.id, a.currentVersion)
    .first<{ identity: string | null; userId: string; createdAt: number }>();
  if (!row?.identity) return null;
  let id: {
    identityId?: unknown;
    namespace?: unknown;
    name?: unknown;
    kind?: unknown;
  };
  try {
    id = JSON.parse(row.identity);
  } catch {
    return null;
  }
  const address = BusAddressSchema.safeParse({
    namespace: id.namespace,
    name: id.name,
  });
  if (!address.success) return null;
  if (who.kind === "user" && who.agent?.identity?.identityId === id.identityId)
    return null;
  const user = await getUser(env, row.userId);
  if (
    !user ||
    !canConnect(user) ||
    !(await accessLevel(env, callerOf(user), a.id))
  )
    return null;
  const read = () =>
    Promise.all([
      busView(env, row.userId, { roles: true }),
      typeof id.identityId === "string"
        ? agentFacesOf(env, row.userId, [id.identityId])
        : Promise.resolve(new Map<string, AgentFaceRow>()),
    ]);
  let [view, faces] = await read();
  // #3610: a sleeping hub can miss the lookup's bound on its first read (that
  // read wakes it). A miss is asked once more, so a cold hub never drops the
  // page agent from the composer's chip or from the first note's notice. A
  // gone agent misses twice and stays none.
  if (
    !view.read ||
    (typeof id.identityId === "string" && !faces.has(id.identityId))
  )
    [view, faces] = await read();
  if (!view.read) return null;
  const face =
    typeof id.identityId === "string" ? faces.get(id.identityId) : undefined;
  const role = face?.intervals?.find(
    (r) =>
      r.since <= row.createdAt && (r.until === null || row.createdAt < r.until),
  );
  if (role && (!view.roles || view.roles.some((r) => r.id === role.roleId))) {
    if (
      who.kind === "user" &&
      who.id === row.userId &&
      who.agent?.identity &&
      (await agentFacesOf(env, who.id, [who.agent.identity.identityId]))
        .get(who.agent.identity.identityId)
        ?.intervals?.some((r) => r.until === null && r.roleId === role.roleId)
    )
      return null;
    const rf = (await roleFacesOf(env, row.userId, [role.roleId])).get(
      role.roleId,
    );
    const roleName = rf?.name ?? role.role;
    const holderId = rf
      ? rf.holderIdentityId && rf.holderKind
        ? { identityId: rf.holderIdentityId, kind: rf.holderKind }
        : null
      : role.until === null &&
          typeof id.identityId === "string" &&
          typeof id.kind === "string"
        ? { identityId: id.identityId, kind: id.kind }
        : null;
    const roleAddr = { namespace: role.namespace, name: roleName };
    if (BusAddressSchema.safeParse(roleAddr).success)
      return {
        key: await roleKey(a.id, row.userId, role.namespace, role.roleId),
        name: roleName,
        online: false,
        userId: row.userId,
        address: roleAddr,
        ...(holderId
          ? {
              identityId: holderId.identityId,
              ...linkedFields(holderId, false),
            }
          : { linked: false }),
      };
  }
  // #2610 / #3372: only offer or notify a publishing agent that still exists
  // on its owner's bus (open on a connected or temporarily offline unrevoked
  // machine). A closed, revoked, or absent session would drop immediately as
  // "gone", and a different session that later took the same name must never
  // inherit the publisher's threads.
  if (typeof id.identityId === "string" && !face?.name) return null;
  const targetName = (face?.name ?? address.data.name).toLowerCase();
  const candidates = view.agents.filter(
    (x) => x.name.toLowerCase() === targetName,
  );
  const ordered = [
    ...candidates.filter(
      (x) => x.namespace === address.data.namespace || x.global,
    ),
    ...candidates.filter(
      (x) => x.namespace !== address.data.namespace && !x.global,
    ),
  ];
  for (const cand of ordered) {
    const liveAddr = { namespace: cand.namespace, name: cand.name };
    if (!BusAddressSchema.safeParse(liveAddr).success) continue;
    let resolved: { identityId: string; kind: string } | null = null;
    if (typeof id.identityId === "string") {
      const at = await agentIdentityOf(env, row.userId, liveAddr);
      if (at?.identityId !== id.identityId) continue;
      resolved = at;
    }
    return {
      key: await agentKey(a.id, row.userId, liveAddr),
      name: liveAddr.name,
      online: cand.state === "live",
      userId: row.userId,
      address: liveAddr,
      ...(resolved
        ? { identityId: resolved.identityId, ...linkedFields(resolved, false) }
        : { linked: false }),
    };
  }
  return null;
}
