import { DesktopFeedQuerySchema, MCP_UNIFIED_MEMORY_FLAG, R } from "@oa/shared";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { runtimeFlags } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx, requestCaller } from "../http/middleware.js";
import { desktopConnections, desktopQuery } from "../mcp/desktop-connection.js";
import { desktopFeedOf } from "../services/desktop-feed.js";
import { sha256Hex } from "../util/crypto.js";
import type { AppType } from "./index.js";

export function mountDesktopFeed(app: AppType): void {
  app.post(R.desktopConnections, async (c) => {
    const user = requireUser(c);
    const body = await jsonBody(c, desktopQuery);
    const token = c.var.tokenId;
    if (c.var.authMethod !== "pat" || c.var.tokenScope !== "full" || !token)
      throw new ApiError("forbidden", "Desktop sign-in required");
    c.header("Cache-Control", "no-store");
    const [connections, flags] = await Promise.all([
      desktopConnections(
        c.env,
        token,
        user.id,
        new URL(c.req.url).origin,
        body,
      ),
      runtimeFlags(c.env, user, execCtx(c), {
        only: [MCP_UNIFIED_MEMORY_FLAG],
      }),
    ]);
    // #6135: When mcp.unified_memory is ON, Private Memory is unified into /mcp
    // so Desktop omits the separate open-artifacts-memory companion payload.
    if (flags[MCP_UNIFIED_MEMORY_FLAG]) return c.json(connections);
    const memory = { userId: user.id, profile: await sha256Hex(token) };
    return c.json({ ...connections, memory });
  });
  // #4270: the desktop app's feed: the caller's open asks and the unread
  // replies and mentions an agent wrote to them, read with the app's token.
  // Off (Quonfig desktop.app) the route policy answers 404 before any sign-in
  // check. The list is the caller's own, like /me/inbox.
  app.get(R.desktopFeed, async (c) => {
    requireUser(c);
    const who = requestCaller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    c.header("Cache-Control", "no-store");
    const parsed = DesktopFeedQuerySchema.safeParse(c.req.query());
    if (!parsed.success)
      throw new ApiError("bad_request", "Invalid query", parsed.error.issues);
    return c.json(
      await desktopFeedOf(c.env, who, parsed.data.since, {
        // A token never sees a Memory page's rows (#1217).
        excludeMemory: !interactiveSession(c),
      }),
    );
  });
}
