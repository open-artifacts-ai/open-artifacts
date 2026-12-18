import {
  INBOX_SEARCH_V2_FLAG,
  InboxBulkBodySchema,
  InboxFacetsQuerySchema,
  InboxSavedFilterCreateBodySchema,
  InboxSavedFilterPatchBodySchema,
  InboxSearchQuerySchema,
  R,
  SYSTEM_ASKS_FLAG,
} from "@oa/shared";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { runtimeFlags } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx, requestCaller } from "../http/middleware.js";
import { bulkTriageInbox } from "../services/inbox-bulk.js";
import {
  createSavedFilter,
  deleteSavedFilter,
  listSavedFilters,
  updateSavedFilter,
} from "../services/inbox-filters.js";
import { inboxFacets, searchInbox } from "../services/inbox-search.js";
import { systemInboxAccess } from "../services/system-asks.js";
import type { AppType } from "./index.js";

// Module-scope warm-up so Zod compiles parsers ahead of first request.
InboxSearchQuerySchema.safeParse({});
InboxFacetsQuerySchema.safeParse({ kind: "page" });
InboxSavedFilterCreateBodySchema.safeParse({});
InboxSavedFilterPatchBodySchema.safeParse({});
InboxBulkBodySchema.safeParse({});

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
        systemAsks: systemInboxAccess(c, flags[SYSTEM_ASKS_FLAG]),
        excludeMemory: !interactiveSession(c),
        permalinks: flags["comments.permalinks"],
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
        systemAsks: systemInboxAccess(c, flags[SYSTEM_ASKS_FLAG]),
        excludeMemory: !interactiveSession(c),
        foldersEnabled: flags["folders.enabled"],
      }),
    );
  });

  // #4145 Slice 2: Saved inbox filters CRUD (gated behind inbox.search_v2).
  app.get(R.inboxFilters, async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    return c.json(await listSavedFilters(c.env, user.id));
  });

  app.post(R.inboxFilters, async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    if (!interactiveSession(c)) {
      throw new ApiError("not_found", "Not found");
    }
    const body = await jsonBody(c, InboxSavedFilterCreateBodySchema);
    return c.json(await createSavedFilter(c.env, user.id, body), 201);
  });

  app.patch("/api/v1/me/inbox/filters/:id", async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    if (!interactiveSession(c)) {
      throw new ApiError("not_found", "Not found");
    }
    const body = await jsonBody(c, InboxSavedFilterPatchBodySchema);
    return c.json(
      await updateSavedFilter(c.env, user.id, c.req.param("id"), body),
    );
  });

  app.delete("/api/v1/me/inbox/filters/:id", async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    if (!interactiveSession(c)) {
      throw new ApiError("not_found", "Not found");
    }
    await deleteSavedFilter(c.env, user.id, c.req.param("id"));
    return c.body(null, 204);
  });

  // #4145 Slice 2: Bulk inbox triage (gated behind inbox.search_v2, interactive session only).
  app.post(R.inboxBulk, async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    if (!flags[INBOX_SEARCH_V2_FLAG]) {
      throw new ApiError("not_found", "Not found");
    }
    if (!interactiveSession(c)) {
      throw new ApiError("not_found", "Not found");
    }
    const who = requestCaller(c);
    if (who.kind !== "user") {
      throw new ApiError("unauthorized", "Login required");
    }
    const body = await jsonBody(c, InboxBulkBodySchema);
    return c.json(
      await bulkTriageInbox(c.env, who, body, {
        ctx: execCtx(c),
        systemAsks: systemInboxAccess(c, flags[SYSTEM_ASKS_FLAG]),
        excludeMemory: !interactiveSession(c),
      }),
    );
  });
}
