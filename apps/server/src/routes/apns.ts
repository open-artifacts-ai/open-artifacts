import { ApnsRegisterBodySchema, R } from "@oa/shared";
import type { Context } from "hono";
import { isInteractiveAuthMethod, requireUser } from "../auth/authz.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { apnsConfig } from "../services/apns.js";
import {
  addApnsDevice,
  listApnsDevices,
  removeApnsDevice,
} from "../services/apns-devices.js";
import type { AppType } from "./index.js";

/**
 * #4453 Slice 2: an iPhone's Apple Push registration. The route policy answers
 * 404 while `mobile.apns_push` is off, before auth. Here:
 *
 * - Without all four APNS_* secrets every route is 404 (APNs is not set up).
 * - WHO may call (list, register and unregister alike): a signed-in person in a
 *   browser (an interactive cookie session), or a full-access personal token
 *   (`authMethod` "pat" with `tokenScope` "full"): the one the iOS app holds
 *   from /auth/desktop/token. Everyone else gets 404: a read-only token (the
 *   route gate refuses it with insufficient_scope first), an MCP grant or
 *   OAuth access token (they never reach REST as a user), a share link or any
 *   non-user caller. This differs from Web Push, which wants a browser, because
 *   the iPhone app has no browser session; the "an agent must not ring a phone"
 *   rule is kept by the token being the member's own full-access one, and by a
 *   registration only ever sending to a device the member's app holds.
 */
function apnsUser(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (!apnsConfig(c.env)) throw new ApiError("not_found", "Not found");
  const method = c.get("authMethod");
  const browser =
    !!method &&
    isInteractiveAuthMethod(method) &&
    c.req.header("authorization") === undefined;
  const fullToken = method === "pat" && c.var.tokenScope === "full";
  if (!browser && !fullToken) throw new ApiError("not_found", "Not found");
  return user;
}

export function mountApns(app: AppType): void {
  app.get(R.meApnsDevices, async (c) => {
    const user = apnsUser(c);
    return c.json(await listApnsDevices(c.env, user.id));
  });

  app.post(R.meApnsDevices, async (c) => {
    const user = apnsUser(c);
    const body = await jsonBody(c, ApnsRegisterBodySchema);
    // A PAT caller ties the device to its token (#4579); a browser stores null.
    const tokenId = c.get("authMethod") === "pat" ? c.var.tokenId : null;
    return c.json(
      {
        id: await addApnsDevice(
          c.env,
          user.id,
          body,
          Date.now(),
          tokenId ?? null,
        ),
      },
      201,
    );
  });

  app.delete("/api/v1/me/push/apns/:id", async (c) => {
    const user = apnsUser(c);
    const tokenId = c.get("authMethod") === "pat" ? c.var.tokenId : null;
    if (
      !(await removeApnsDevice(
        c.env,
        user.id,
        c.req.param("id"),
        tokenId ?? null,
      ))
    )
      throw new ApiError("not_found", "Not found");
    return c.body(null, 204);
  });
}
