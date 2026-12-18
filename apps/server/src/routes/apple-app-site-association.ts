import type { Context } from "hono";
import { errorJson } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";

export const AASA_PATH = "/.well-known/apple-app-site-association";

/** The app host can associate only the shipped iOS bundle, never a configurable wildcard. */
export function appleAppSiteAssociation(appId: string | undefined) {
  if (
    typeof appId !== "string" ||
    !/^[A-Z0-9]{10}\.app\.openartifacts\.ios$/.test(appId)
  )
    return null;

  return {
    applinks: {
      details: [
        {
          appIDs: [appId],
          components: [
            { "/": "/a/*" },
            { "/": "/inbox*" },
            { "/": "/folders/*" },
            { "/": "/f/*" }, // Existing short folder links.
            { "/": "/@*/*" },
          ],
        },
      ],
    },
  };
}

export function serveAssociation(c: Context<AppEnv>) {
  const document = appleAppSiteAssociation(c.env.IOS_APP_ID);
  if (!document)
    return errorJson(404, "not_found", "Not found", undefined, {
      "Cache-Control": "no-store",
    });
  c.header("Cache-Control", "public, max-age=3600");
  return c.json(document);
}
