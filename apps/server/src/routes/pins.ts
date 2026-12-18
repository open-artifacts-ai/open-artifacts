import { isId } from "@oa/shared";
import type { Context } from "hono";
import { callerOf, interactiveSession, requireUser } from "../auth/authz.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { pin, unpin } from "../services/pins.js";
import type { AppType } from "./index.js";

/**
 * #3929: pins are a person's own, changed only by that person in a browser:
 * never a PAT, an OAuth grant, an agent or any Authorization header, so an
 * agent can never silently change someone's pins. The route gate already
 * answered 404 while `library.pins` is off (ROUTE_POLICY runtimeFlag).
 */
function pinUser(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (!interactiveSession(c))
    throw new ApiError(
      "human_session_required",
      "Pins are changed by a person in the app. Agents and API tokens can't pin or unpin.",
    );
  return user;
}

const idOf = (c: Context<AppEnv>): string => {
  const id = c.req.param("id");
  if (!id || !isId(id)) throw new ApiError("not_found", "Not found");
  return id;
};

export function mountPins(app: AppType): void {
  const PIN = "/api/v1/artifacts/:id/pin";
  app.post(PIN, async (c) => {
    const user = pinUser(c);
    return c.json(await pin(c.env, callerOf(user), idOf(c)));
  });
  app.delete(PIN, async (c) => {
    const user = pinUser(c);
    return c.json(await unpin(c.env, user.id, idOf(c)));
  });
}
