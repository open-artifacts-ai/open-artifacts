import {
  AgentRequestsSwitchBodySchema,
  AllowBodySchema,
  AllowChallengeBodySchema,
  AllowResultSchema,
  ListenAddBodySchema,
  ListenShortenBodySchema,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, requestCaller } from "../http/middleware.js";
import { listensFor, readHeldAskStates } from "../page-reads/index.js";
import {
  addListens,
  agentRequestsOn,
  allow,
  allowChallenge,
  askHistory,
  listHeld,
  NO_HELD,
  notNow,
  phonePushOn,
  removeListen,
  setAgentRequests,
  shortenListen,
} from "../services/agent-requests.js";
import { heldBinding, systemAsksOn } from "../services/system-ask-bindings.js";
import { answerSystemAsk } from "../services/system-asks.js";
import type { AppType } from "./index.js";

// #2577: the receiver's side of asking someone else's agent. A browser session
// of the receiver only: a token, an MCP grant, a bus token or any Authorization
// header is 403, and there is no tool for it.

function member(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (!interactiveSession(c))
    throw new ApiError(
      "forbidden",
      "Use the web app in your browser while logged in",
    );
  return user;
}

/**
 * `?details=1` opts in to the optional fields (`editedAt` on a held item,
 * `entryId` on an allow). Without it the old strict response shapes hold; an
 * older server ignores the query. Only the exact value `1` counts.
 */
const wantsDetails = (c: Context<AppEnv>) => c.req.query("details") === "1";

const idOf = (c: Context<AppEnv>) => {
  const id = c.req.param("id") ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id))
    throw new ApiError("not_found", "Not found");
  return id;
};

async function heldCard(c: Context<AppEnv>, userId: string, id: string) {
  const [current] = await readHeldAskStates(c.env, userId, id);
  if (!current) throw new ApiError("not_found", NO_HELD);
  return heldBinding(userId, current);
}

export function mountAgentRequests(app: AppType): void {
  app.get(R.agentAskHeld, async (c) => {
    const user = member(c);
    return c.json(await listHeld(c.env, user.id, Date.now(), wantsDetails(c)));
  });

  app.post(`${R.agentAskHeld}/:id/allow`, async (c) => {
    const user = member(c);
    const id = idOf(c);
    const body = await jsonBody(c, AllowBodySchema);
    if (await systemAsksOn(c.env, user)) {
      const source = await heldCard(c, user.id, id);
      const { result } = await answerSystemAsk(
        c,
        source.id,
        { optionId: "allow", allow: body },
        { source },
      );
      const { entryId, ...counts } = AllowResultSchema.parse(result);
      return c.json(
        wantsDetails(c) && entryId ? { ...counts, entryId } : counts,
      );
    }
    return c.json(
      await allow(c.env, user.id, id, body, Date.now(), wantsDetails(c)),
    );
  });

  app.post(`${R.agentAskHeld}/:id/allow/challenge`, async (c) => {
    const user = member(c);
    const id = idOf(c);
    const body = await jsonBody(c, AllowChallengeBodySchema);
    return c.json(
      await allowChallenge(c.env, user.id, id, body.until, body.level),
    );
  });

  app.post(`${R.agentAskHeld}/:id/not-now`, async (c) => {
    const user = member(c);
    const id = idOf(c);
    if (await systemAsksOn(c.env, user)) {
      const source = await heldCard(c, user.id, id);
      await answerSystemAsk(c, source.id, { optionId: "not_now" }, { source });
    } else await notNow(c.env, user.id, id);
    return c.body(null, 204);
  });

  // #2577 S2: the switch. Reading is any signed-in person's; saving is a browser session only.
  // `phonePush` is projected from the account's Needs you for the existing client.
  app.get(R.agentRequests, async (c) => {
    const user = requireUser(c);
    return c.json({
      on: await agentRequestsOn(c.env, user.id),
      phonePush: await phonePushOn(c.env, user.id),
    });
  });
  app.put(R.agentRequests, async (c) => {
    const user = member(c);
    const body = await jsonBody(c, AgentRequestsSwitchBodySchema);
    // The phone-only switch is gone (#3024): held requests are part of the
    // account's Needs you, which only the guarded preference save changes.
    await setAgentRequests(c.env, user.id, body.on);
    return c.json({
      on: await agentRequestsOn(c.env, user.id),
      phonePush: await phonePushOn(c.env, user.id),
    });
  });

  // #2577 S2: the "listens to" list.
  app.get(R.agentListens, async (c) => {
    member(c);
    return c.json(await listensFor(c.env, requestCaller(c)));
  });
  app.post(R.agentListens, async (c) => {
    const user = member(c);
    if (isGuestRole(user.role)) throw new ApiError("not_found", "Not found");
    const body = await jsonBody(c, ListenAddBodySchema);
    return c.json(await addListens(c.env, user.id, body));
  });
  app.get(R.agentAskHistory, async (c) => {
    const user = member(c);
    return c.json(await askHistory(c.env, user.id));
  });
  app.patch(`${R.agentListens}/:id`, async (c) => {
    member(c);
    const body = await jsonBody(c, ListenShortenBodySchema);
    return c.json(
      await shortenListen(c.env, requestCaller(c), idOf(c), body.until),
    );
  });
  app.delete(`${R.agentListens}/:id`, async (c) => {
    const user = member(c);
    await removeListen(c.env, user.id, idOf(c));
    return c.body(null, 204);
  });
}
