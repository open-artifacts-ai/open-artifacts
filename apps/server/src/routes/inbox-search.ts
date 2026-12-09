import {
  INBOX_SEARCH_V2_FLAG,
  InboxFacetsQuerySchema,
  InboxSearchQuerySchema,
  R,
} from "@oa/shared";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { execCtx, requestCaller } from "../http/middleware.js";
import { inboxFacets, searchInbox } from "../services/inbox-search.js";
import type { AppType } from "./index.js";

// Module-scope warm-up so Zod compiles parsers ahead of first request.
InboxSearchQuerySchema.safeParse({});
InboxFacetsQuerySchema.safeParse({ kind: "page" });

export function mountInboxSearch(app: AppType): void {
  // #4145 Slice 1: ACL-scoped GitHub-style inbox search (gated behind inbox.search_v2).
  app.get(R.inboxSearch, async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    const who = requestCaller(c);
    if (who.kind !== "user") {
      throw new ApiError("unauthorized", "Login required");
    }
    const parsed = InboxSearchQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      throw new ApiError("bad_request", "Invalid query", parsed.error.issues);
    }
    return c.json(
      await searchInbox(c.env, who, parsed.data, {
        excludeMemory: !interactiveSession(c),
        foldersEnabled: flags["folders.enabled"],
      }),
    );
  });

  // #4145 Slice 1: ACL-scoped inbox facet autocomplete (gated behind inbox.search_v2).
  app.get(R.inboxFacets, async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    const who = requestCaller(c);
    if (who.kind !== "user") {
      throw new ApiError("unauthorized", "Login required");
    }
    const parsed = InboxFacetsQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      throw new ApiError("bad_request", "Invalid query", parsed.error.issues);
    }
    return c.json(
      await inboxFacets(c.env, who, parsed.data, {
        excludeMemory: !interactiveSession(c),
        foldersEnabled: flags["folders.enabled"],
      }),
    );
  });
}
