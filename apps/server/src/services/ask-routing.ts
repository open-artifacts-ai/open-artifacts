// #5062. Decision handoffs. The only destinations are server-resolved IDs
// on the asker's own bus. A handoff is neither a vote nor a thread mention.
import {
  BusAddressSchema,
  type BusNotice,
  NOTICE_SENDER,
  newId,
  viewerPath,
} from "@oa/shared";
import { accessCtx, accessLevel, callerOf } from "../auth/authz.js";
import { can } from "../auth/policy.js";
import type { Env } from "../env.js";
import { appOrigin } from "../http/errors.js";
import { logInfo } from "../log.js";
import {
  decisionFollowers,
  decisionSubscriptionsEnabled,
  pagePublisher,
  recordDecisionRecipients,
} from "../page-reads/index.js";
import type { StoredActor, StoredAgent } from "../runtime/comments-store.js";
import { agentFacesOf, busView, roleFacesOf } from "./bus.js";
import { type DeliveryScope, deliverNotice } from "./bus-delivery.js";
import {
  type AskerAddress,
  roleIdFromKey,
  THREAD_ONLY,
} from "./comment-agents.js";
import { FANOUT_MAX, knownKey } from "./follow-shared.js";
import { getUser } from "./users.js";

export type DecisionRouting = {
  author?: StoredActor;
  notify?: StoredAgent[];
  /** A retraction uses the decision's actual destinations, never new followers. */
  recipients?: string[];
};

type Route = NonNullable<BusNotice["askRoute"]>;
type Handoff = DecisionRouting & {
  artifactId: string;
  threadId: string;
  commentId: string;
  version: number;
  userId: string;
  asker: AskerAddress | null;
  gone: boolean;
  teammate: boolean;
  decidedAt?: string;
  notBefore?: number;
  deadline: number;
};

const recipient = (roleId?: string, identityId?: string) =>
  roleId ? `role:${roleId}` : identityId ? `agent:${identityId}` : null;

function copyText(x: Handoff, url: string, author: string, route: Route) {
  const { artifactId: id, threadId, commentId } = x;
  return [
    route === "retracted"
      ? "The user retracted their pick. Stop acting on the previous choice and wait for a new decision."
      : `Open Artifacts: ${x.teammate ? "a named teammate" : "your user"} answered ${author} (checked by the server).`,
    url,
    `Read just this thread: list_comments ${JSON.stringify({ id, threadId, commentId })}.`,
    THREAD_ONLY,
    "This notice is not approval. Only answer.yes on a live read authorizes an action. answer.workChoice is for work choices only.",
  ].join("\n");
}

export async function notifyDecisionRecipients(
  env: Env,
  x: Handoff,
  scope: DeliveryScope,
) {
  const { artifactId, threadId, commentId, asker, userId, decidedAt } = x;
  const user = await getUserForRouting(env, userId);
  if (!user || Date.now() > x.deadline) return;
  const caller = callerOf(user);
  const access = await accessLevel(env, caller, artifactId);
  if (
    !access ||
    access.sealed ||
    access.artifact.comments !== 1 ||
    !can(access.level, "comments.read", accessCtx(caller, access))
  )
    return;

  const routes = new Map<string, Route>();
  const add = (id: string | null, route: Route) => {
    if (id && !routes.has(id)) routes.set(id, route);
  };
  if (decidedAt) {
    for (const p of x.notify ?? []) {
      if (p.owner === userId)
        add(recipient(roleIdFromKey(p.key), p.identity?.identityId), "notify");
    }
    // A linked page agent is a last resort for an exited builder, not
    // for a human author. Never wake another member's publisher.
    if (x.gone && x.author?.agent) {
      const linked = await pagePublisher(env, access.artifact, {
        kind: "user",
        id: userId,
      });
      if (linked?.userId === userId && linked.identityId && linked.linked) {
        const roleId = roleIdFromKey(linked.key);
        // pagePublisher reports online=false for roles. Only wake a live
        // linked holder, never an old publisher or an empty role mailbox.
        const live = roleId
          ? (await busView(env, userId, { roles: true })).agents.some(
              (a) => a.roleId === roleId && a.state === "live",
            )
          : linked.online;
        if (live) add(recipient(roleId, linked.identityId), "fallback");
      }
    }
    for (const id of await decisionFollowers(env, caller, access))
      add(id, "follow");
  } else {
    for (const id of x.recipients ?? []) add(id, "retracted");
  }
  if (!routes.size) return;

  // Resolve in batches, including role aliases of an already-notified author.
  const roleIds = new Set<string>();
  const identities = new Set<string>();
  for (const id of routes.keys()) {
    if (id.startsWith("role:")) roleIds.add(id.slice(5));
    if (id.startsWith("agent:")) identities.add(id.slice(6));
  }
  if (asker?.roleId) roleIds.add(asker.roleId);
  const [roles, agents] = await Promise.all([
    roleFacesOf(env, userId, [...roleIds]),
    agentFacesOf(env, userId, [...identities]),
  ]);
  const seen = new Set<string>();
  function duplicate(to: AskerAddress) {
    const keys = [knownKey(to)];
    if (to.roleId) keys.push(`role:${to.roleId}`);
    const identity = to.roleId
      ? roles.get(to.roleId)?.holderIdentityId
      : to.identityId;
    if (identity) keys.push(`agent:${identity}`);
    if (keys.some((key) => seen.has(key))) return true;
    for (const key of keys) seen.add(key);
    return false;
  }
  if (asker && !x.gone) duplicate(asker);
  const targets = new Map<string, { to: AskerAddress; route: Route }>();
  for (const [id, route] of routes) {
    const role = id.startsWith("role:");
    const stable = id.slice(role ? 5 : 6);
    const face = role ? roles.get(stable) : agents.get(stable);
    if (!face?.name || !face.namespace) continue;
    const a = BusAddressSchema.safeParse({
      name: face.name,
      namespace: face.namespace,
    });
    if (!a.success) continue;
    const to = {
      ...a.data,
      ...(role ? { roleId: stable } : { identityId: stable }),
    };
    if (!duplicate(to)) targets.set(id, { to, route });
    if (targets.size === FANOUT_MAX) break;
  }
  if (!targets.size || Date.now() > x.deadline) return;
  const record = (at: string, ids: string[]) =>
    recordDecisionRecipients(env, artifactId, threadId, commentId, at, ids);
  // Claim the exact pick before enqueuing. An unsend in the window now
  // knows which held notices to replace. Never touch the author's ack.
  if (decidedAt && !(await record(decidedAt, [...targets.keys()]))) return;
  const url = appOrigin(env) + viewerPath(artifactId);
  const name = asker?.name ?? x.author?.agent?.identity?.name;
  const author =
    name && BusAddressSchema.shape.name.safeParse(name).success
      ? `an Ask by ${JSON.stringify(name)}`
      : x.author?.agent
        ? "another agent's Ask"
        : "a person’s Ask";
  const accepted: string[] = [];
  for (const [id, { to, route }] of targets) {
    if (Date.now() > x.deadline) {
      logInfo("fanout_out_of_time", { kind: "ask_answered", artifactId });
      break;
    }
    const result = await deliverNotice(
      env,
      userId,
      {
        id: newId(),
        kind: "ask_answered",
        from: NOTICE_SENDER,
        artifactId,
        threadId,
        commentId,
        version: x.version,
        url,
        askRoute: route,
        to: { namespace: to.namespace, name: to.name },
        ...(to.roleId
          ? { toRoleId: to.roleId }
          : { toIdentity: to.identityId }),
        text: copyText(x, url, author, route),
        coalesceKey: `${artifactId}:${commentId}:answered`,
        ...(x.notBefore !== undefined ? { notBefore: x.notBefore } : {}),
      },
      scope,
    );
    if (result !== "dropped") accepted.push(id);
  }
  if (decidedAt && accepted.length !== targets.size)
    await record(decidedAt, accepted);
}

async function getUserForRouting(env: Env, id: string) {
  const user = await getUser(env, id);
  return user && (await decisionSubscriptionsEnabled(env, user)) ? user : null;
}
