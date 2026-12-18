import {
  type AgentProfile,
  type AgentProfileSource,
  busAgentStarting,
} from "@oa/shared";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  artifacts,
  artifactAsks as asks,
  agentCommentActivity as replies,
  shares,
  spaces,
  versions,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { runtimeStub } from "../runtime/do.js";
import {
  appKindOf,
  faceOf,
  linkedAgentName,
  productOf,
  SCRUBBED_VIA,
  shownName,
} from "../services/agent-display.js";
import { shortMachine } from "../services/agent-usage.js";
import { hidesAgents } from "../services/artifacts.js";
import {
  agentSessionOf,
  busHub,
  hasConnectedMachine,
  roleFacesOf,
} from "../services/bus.js";
import { roleIdFromKey } from "../services/comment-agents.js";
import { getUser } from "../services/users.js";
import type { RequestCaller } from "./caller.js";
import { pageDb } from "./db.js";
import {
  callerNow,
  callerShareOn,
  commentsReadableSql,
  readableSql,
  recheck,
  sameUserSql,
} from "./guard.js";
import { authorizePage, pageOf } from "./proof.js";
import { notSealedPageSql } from "./sealed.js";
import { storeCall } from "./store-call.js";

const missing = () => new ApiError("not_found", "Not found");
type Subject = {
  owner: string;
  identity: {
    identityId: string;
    kind: string;
    name: string;
    namespace?: string;
    machine?: string;
    version?: string;
  };
  seen?: number;
};

// A profile URL names a face, never a bus address. Resolve it again on each
// read so a copied link cannot outlive access to its page or comment.
async function resolveFace(
  env: Env,
  who: RequestCaller,
  id: string,
  source: AgentProfileSource,
): Promise<Subject> {
  if ("viewer" in source) {
    const page = pageOf(await authorizePage(env, who, id, "view"), "view");
    const agent = await storeCall(() =>
      runtimeStub(env, page).viewerAgentProfile(source.viewer),
    );
    if (!agent) throw missing();
    return agent;
  }
  const proof = await authorizePage(env, who, id, "comments.read");
  const page = pageOf(proof, "comments.read");
  if (!proof.artifact.comments) throw missing();
  const thread = await storeCall(() =>
    runtimeStub(env, page).commentsGet(source.thread),
  );
  const comment = thread.comments.find((c) => c.id === source.comment);
  if (!comment || comment.deleted) throw missing();
  if (!source.mention) {
    const { kind, ref, agent } = comment.author;
    if (kind !== "user" || !agent?.identity || agent.via === SCRUBBED_VIA)
      throw missing();
    return { owner: ref, identity: agent.identity };
  }
  const mention = comment.mentions?.find((m) => m.key === source.mention);
  if (!mention?.owner) throw missing();
  const owner = mention.owner;
  const roleId = roleIdFromKey(mention.key);
  if (roleId) {
    // A role may have changed hands or become vacant since delivery.
    const role = (await roleFacesOf(env, owner, [roleId])).get(roleId);
    if (!role?.holderIdentityId || !role.holderKind) throw missing();
    return {
      owner,
      identity: {
        identityId: role.holderIdentityId,
        name: role.name,
        kind: role.holderKind,
        namespace: role.namespace,
      },
    };
  }
  if (!mention.identity) throw missing();
  return { owner, identity: { ...mention.identity, name: mention.name } };
}

const RECENT = 10;
async function recent(
  env: Env,
  who: RequestCaller & { kind: "user" },
  owner: string,
  identityId: string,
) {
  const db = pageDb(env);
  const title = { artifactId: artifacts.id, title: artifacts.title };
  const page = and(
    sameUserSql(who),
    isNull(artifacts.deletedAt),
    notSealedPageSql(),
  );
  const comments = and(
    page,
    commentsReadableSql(who),
    eq(artifacts.comments, 1),
  );
  // These are independent grants. A readable publication doesn't imply access
  // to its comments, and being addressed doesn't confer access to a page.
  const [published, commented, waiting] = await db.batch([
    db
      .select({ ...title, at: versions.createdAt, version: versions.version })
      .from(versions)
      .innerJoin(artifacts, eq(versions.artifactId, artifacts.id))
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(who))
      .where(
        and(
          eq(versions.createdBy, owner),
          sql`json_valid(${versions.agentIdentity}) and json_extract(${versions.agentIdentity}, '$.identityId') = ${identityId}`,
          sql`${versions.agentVia} is not ${SCRUBBED_VIA}`,
          page,
          readableSql(who),
        ),
      )
      .orderBy(desc(versions.createdAt))
      .limit(RECENT),
    db
      .select({
        ...title,
        at: replies.createdAt,
        thread: replies.threadId,
        comment: replies.commentId,
      })
      .from(replies)
      .innerJoin(artifacts, eq(replies.artifactId, artifacts.id))
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(who))
      .where(
        and(
          eq(replies.ownerId, owner),
          eq(replies.identityId, identityId),
          comments,
        ),
      )
      .orderBy(desc(replies.createdAt))
      .limit(RECENT),
    db
      .select({
        artifactId: asks.artifactId,
        question: asks.question,
        thread: asks.threadId,
        comment: asks.commentId,
      })
      .from(asks)
      .innerJoin(artifacts, eq(asks.artifactId, artifacts.id))
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(who))
      .where(
        and(
          eq(asks.addressee, who.user.id),
          eq(asks.open, 1),
          eq(asks.answered, 0),
          eq(asks.held, 0),
          isNotNull(asks.question),
          sql`json_valid(${asks.asker}) and json_extract(${asks.asker}, '$.ref') = ${owner}
         and json_extract(${asks.asker}, '$.agent.identity.identityId') = ${identityId}
         and json_extract(${asks.asker}, '$.agent.via') is not ${SCRUBBED_VIA}`,
          comments,
        ),
      )
      .orderBy(desc(asks.askedAt))
      .limit(RECENT),
  ]);
  return {
    work: [...published, ...commented]
      .sort((a, b) => b.at - a.at)
      .slice(0, RECENT)
      .map((row) => ({ ...row, at: new Date(row.at).toISOString() })),
    asks: waiting.flatMap((row) =>
      row.question ? [{ ...row, question: row.question }] : [],
    ),
  };
}

export async function agentProfile(
  env: Env,
  who: RequestCaller,
  id: string,
  source: AgentProfileSource,
  detail: boolean,
): Promise<AgentProfile> {
  if (who.kind !== "user" || hidesAgents(who)) throw missing();
  const subject = await resolveFace(env, who, id, source);
  const { identity, owner, seen } = subject;
  const [member, session, lists] = await Promise.all([
    getUser(env, owner),
    agentSessionOf(env, owner, identity.identityId),
    detail ? recent(env, who, owner, identity.identityId) : undefined,
  ]);
  const current = await callerNow(env, who);
  if (!member || !current || hidesAgents(current)) throw missing();
  await recheck(env, id, who, "viewer" in source ? "view" : "comments.enabled");
  const kind = session?.kind ?? identity.kind;
  const machine = session?.machineLabel ?? identity.machine;
  return {
    name: linkedAgentName(identity, { name: session?.role ?? session?.name }),
    owner: shownName(member),
    animal: faceOf(identity.identityId),
    ...(session !== undefined && {
      state: session?.state === "live" ? "live" : "away",
    }),
    ...(owner === who.user.id && {
      mine: {
        machine: machine ? (shortMachine(machine) ?? undefined) : undefined,
        app: productOf(kind) ?? appKindOf(kind),
        version: identity.version,
        namespace: session?.namespace ?? identity.namespace,
        lastActiveAt:
          session?.since ??
          session?.updatedAt ??
          (seen ? new Date(seen).toISOString() : undefined),
        status: session?.statusLabel,
      },
    }),
    ...lists,
  };
}

export async function ownedAgentProfile(
  env: Env,
  who: RequestCaller,
  id: string,
  role: boolean,
): Promise<AgentProfile> {
  if (
    who.kind !== "user" ||
    hidesAgents(who) ||
    !id ||
    !(await hasConnectedMachine(env, who.user.id))
  )
    throw missing();
  const owner = who.user.id;
  const result = await busHub(env, owner)?.ownedProfile(id, role);
  if (!result) throw missing();
  const { session: a, identityId } = result;
  const lists = identityId ? await recent(env, who, owner, identityId) : {};
  const current = await callerNow(env, who);
  if (!current || hidesAgents(current)) throw missing();
  const machine = shortMachine(a.machineLabel) ?? a.machineLabel;
  return {
    name:
      a.role ??
      (a.privateSessionName || a.pendingRole || a.handedOver || a.unnamed
        ? `Session on ${machine}`
        : a.name),
    owner: shownName(who.user),
    animal: identityId ? faceOf(identityId) : null,
    state: a.state === "live" ? "live" : "away",
    mine: {
      machine,
      app: a.product ?? productOf(a.kind) ?? appKindOf(a.kind),
      namespace: a.namespace,
      role: a.role,
      startedAt: a.startedAt,
      lastActiveAt: a.since ?? a.updatedAt,
      status: a.statusLabel,
      connection:
        a.state === "live" && a.waiting?.kind === "permission"
          ? "Waiting for your OK"
          : busAgentStarting(a)
            ? "Starting"
            : a.state === "queued"
              ? "Queued"
              : undefined,
    },
    ...lists,
  };
}
