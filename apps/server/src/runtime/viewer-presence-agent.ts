import { type AgentTouch, type Member, VIEWER_PRESENCE_FLAG } from "@oa/shared";
import type { Context } from "hono";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { logError } from "../log.js";
import {
  cleanName,
  knownProduct,
  productOf,
  shownName,
} from "../services/agent-display.js";
import { type AgentAttr, viaKey } from "../services/agent-usage.js";
import { viewerPresenceKey } from "./viewer-presence-key.js";

/** Request facts only. Raw credential and session identifiers never reach the DO. */
export type ViewerAgent = Pick<
  AgentTouch,
  "ownerActor" | "owner" | "authzAt" | "label" | "product" | "verified"
> & {
  identity: string;
};

export function viewerAgent(
  user: Member,
  agent: AgentAttr,
  authzAt: number,
  session: string | null,
  connection = agent.via ? viaKey(agent.via) : `c:${user.id}`,
): ViewerAgent {
  return {
    ownerActor: `u:${user.id}`,
    owner: shownName(user),
    authzAt,
    // A verified bus session is the same face across connections. Unlinked
    // calls sharing a credential cannot borrow a proved session's identity.
    identity: agent.identity
      ? `b:${user.id}\0${agent.identity.identityId}`
      : `a:${user.id}\0${connection}\0${session ?? ""}`,
    ...(agent.identity && {
      verified: {
        ...agent.identity,
        ...(agent.version && { version: agent.version }),
      },
    }),
    product: agent.identity
      ? (productOf(agent.identity.kind) ?? null)
      : agent.via?.kind === "grant"
        ? knownProduct(agent.name)
        : null,
    label: agent.via?.kind === "token" ? cleanName(agent.name) : null,
  };
}

/** REST sessions are people. Only a verified PAT represents an agent. */
export async function restViewerAgent(
  c: Context<AppEnv>,
): Promise<ViewerAgent | undefined> {
  const { user, tokenId, tokenLabel, authzAt } = c.var;
  if (!user || !tokenId || !authzAt) return;
  if (
    !(
      await runtimeFlags(c.env, user, execCtx(c), {
        only: [VIEWER_PRESENCE_FLAG],
      })
    )[VIEWER_PRESENCE_FLAG]
  )
    return;
  return viewerAgent(
    user,
    {
      name: tokenLabel ?? "",
      version: null,
      via: { kind: "token", id: tokenId },
    },
    authzAt,
    null,
  );
}

export async function agentTouch(
  env: Env,
  artifactId: string,
  agent: ViewerAgent | undefined,
  write: boolean,
  activity?: string,
): Promise<AgentTouch | undefined> {
  if (!agent) return;
  try {
    const { identity, ...facts } = agent;
    return {
      ...facts,
      key: await viewerPresenceKey(env, artifactId, identity),
      write,
      activity: cleanName(activity ?? null),
    };
  } catch (e) {
    logError("viewer_presence_touch_failed", e);
  }
}
