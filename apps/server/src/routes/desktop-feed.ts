import { DesktopFeedQuerySchema, R } from "@oa/shared";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { ApiError } from "../http/errors.js";
import { requestCaller } from "../http/middleware.js";
import { desktopFeedOf } from "../services/desktop-feed.js";
import type { AppType } from "./index.js";

// Module-scope warm-up so Zod compiles the parser ahead of the first request.
DesktopFeedQuerySchema.safeParse({});

export function mountDesktopFeed(app: AppType): void {
  // #4270: the desktop app's feed: the caller's open asks and the unread
  // replies and mentions an agent wrote to them, read with the app's token.
  // Off (Quonfig desktop.app) the route policy answers 404 before any sign-in
  // check. The list is the caller's own, like /me/inbox.
  app.get(R.desktopFeed, async (c) => {
    requireUser(c);
    const who = requestCaller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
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
