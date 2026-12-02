import type { Env } from "../env.js";

/**
 * #3313: custom-domain site requests, dispatched here for an allowed
 * SITE_HOSTS hostname (see `isSiteHost` in index.ts). The site registry and
 * the serving modes live in this folder; the plain 404 below is what an
 * unknown host gets, and stays the answer for a host with no site row.
 */
export const siteApp = {
  async fetch(
    _req: Request,
    _env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    return new Response("Not found", { status: 404 });
  },
};
