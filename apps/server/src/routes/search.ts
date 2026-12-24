import { OwnerCandidateQuerySchema, R, SearchQuerySchema } from "@oa/shared";
import { caller, interactiveSession } from "../auth/authz.js";
import { ApiError } from "../http/errors.js";
import { execCtx, restSearchCredential } from "../http/middleware.js";
import { withPins } from "../services/pins.js";
import { search, searchOwners } from "../services/search.js";
import type { AppType } from "./index.js";

// Module-scope warm-up: zod builds the parser on first parse (see artifacts.ts).
SearchQuerySchema.safeParse({ q: "a" });

export function mountSearch(app: AppType): void {
  app.get(R.searchOwners, async (c) => {
    const who = caller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    const filters = OwnerCandidateQuerySchema.safeParse(c.req.query());
    if (!filters.success)
      throw new ApiError("bad_request", "Invalid query", filters.error.issues);
    return c.json({
      items: await searchOwners(
        c.env,
        who,
        filters.data.q,
        filters.data.owners,
        { excludeMemory: !interactiveSession(c) },
      ),
    });
  });
  app.get(R.search, async (c) => {
    const q = SearchQuerySchema.safeParse(c.req.query());
    if (!q.success) {
      // Anonymous → 401 before any validation detail.
      if (!c.var.user) throw new ApiError("unauthorized", "Login required");
      throw new ApiError("bad_request", "Invalid query", q.error.issues);
    }
    const who = caller(c);
    const page = await search(
      c.env,
      who,
      q.data.q,
      q.data.cursor,
      q.data.limit,
      q.data.spaceId,
      q.data.agentVia,
      {
        ...q.data,
        excludeMemory: !interactiveSession(c),
        credential: restSearchCredential(c),
      },
    );
    // #3929: `pinned` and `pinnedAt` on each hit while library.pins is on.
    await withPins(c.env, who, page.items, execCtx(c));
    return c.json(page);
  });
}
