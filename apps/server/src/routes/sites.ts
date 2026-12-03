// #3313: the custom-domain site registry, on APP_HOST only. Reads for the org
// owner or an admin; writes for the same, in an interactive cookie session
// (a PAT or grant gets 404, as with settings and the bus version).
import { R, SitePutSchema, SiteSchema } from "@oa/shared";
import type { Context } from "hono";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { audit, userActor } from "../services/audit.js";
import { deleteSite, listSites, upsertSite } from "../services/sites.js";
import type { AppType } from "./index.js";

const notFound = () => new ApiError("not_found", "Not found");

/** A hostname as a site key: lowercase, no trailing dot, no port (never a URL). */
const siteHost = (raw: string): string | null => {
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
    host,
  )
    ? host
    : null;
};

export function mountSites(app: AppType): void {
  app.get(R.sites, async (c) => {
    requireUser(c);
    return c.json((await listSites(c.env)).map((s) => SiteSchema.parse(s)));
  });

  app.put(`${R.sites}/:host`, async (c) => {
    const user = requireUser(c);
    // #3313 (Leo's decision gqTvNx99vUZk2vDP): binding a domain is a person in
    // a browser. A PAT or an OAuth grant gets 404, as with settings.
    if (!interactiveSession(c)) throw notFound();
    const host = siteHost(c.req.param("host") ?? "");
    if (host === null) throw notFound();
    const body = await jsonBody(c, SitePutSchema);
    const site = await upsertSite(c.env, user.id, host, body, Date.now());
    await audit(
      c.env,
      "site.upsert",
      { type: "site", id: host },
      userActor(user.id),
      { detail: { artifactId: site.artifactId, mode: site.mode } },
    ).run();
    return c.json(SiteSchema.parse(site), 200);
  });

  app.delete(`${R.sites}/:host`, async (c) => {
    const user = requireUser(c);
    // biome-ignore lint/suspicious/noConsole: debug
    console.log(
      "SITE-WRITE",
      c.req.method,
      c.req.path,
      "auth=",
      c.get("authMethod"),
      "authz=",
      c.req.header("authorization") !== undefined,
      "interactive=",
      interactiveSession(c),
    );
    if (!interactiveSession(c)) throw notFound();
    const host = siteHost(c.req.param("host") ?? "");
    if (host === null) throw notFound();
    if (await deleteSite(c.env, host))
      await audit(
        c.env,
        "site.delete",
        { type: "site", id: host },
        userActor(user.id),
      ).run();
    return c.body(null, 204);
  });
}
