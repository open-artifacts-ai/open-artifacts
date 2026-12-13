import type { Context } from "hono";
import { z } from "zod";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { requireFreshReauth } from "../auth/reauth.js";
import { frameTicket } from "../content/xshare.js";
import { cappedJson } from "../http/body.js";
import { appOrigin } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  listIncoming,
  listNetwork,
  revokeNetwork,
  setNetwork,
  sharingHome,
  updateIncoming,
} from "../services/xshare-in.js";
import { absent, gatePost, unavailable } from "../services/xshare-transport.js";
import type { AppType } from "./index.js";

function viewer(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (
    !interactiveSession(c) ||
    c.req.header("sec-fetch-site") === "cross-site" ||
    (c.req.method !== "GET" && c.req.header("origin") !== appOrigin(c.env))
  )
    throw absent();
  c.header("cache-control", "private, no-store");
  return user.id;
}
const network = z.object({ allow: z.boolean() }).strict();
const confirm = z
  .object({
    installId: z.string().regex(/^i[a-z0-9]{11}$/),
    appHost: z
      .string()
      .max(253)
      .regex(/^[a-z0-9.-]+$/)
      .optional(),
    generation: z.number().int().positive(),
  })
  .strict();

export function mountXShare(app: AppType) {
  app.get("/api/v1/xshare/inbox", async (c) =>
    c.json(await listIncoming(c.env, viewer(c), c.req.query("cursor"))),
  );
  for (const action of ["accept", "hide", "block"] as const) {
    app.post(`/api/v1/xshare/inbox/:id/${action}`, async (c) => {
      await updateIncoming(c.env, viewer(c), c.req.param("id"), action);
      return c.body(null, 204);
    });
  }
  app.post("/api/v1/xshare/inbox/:id/open", async (c) =>
    c.json(await frameTicket(c.env, viewer(c), c.req.param("id"))),
  );
  app.put("/api/v1/xshare/inbox/:id/network", async (c) => {
    const uid = viewer(c);
    const { allow } = await cappedJson(c, network, 256);
    await setNetwork(c.env, uid, c.req.param("id"), allow);
    return c.body(null, 204);
  });
  app.get("/api/v1/xshare/network", async (c) =>
    c.json(await listNetwork(c.env, viewer(c))),
  );
  app.delete("/api/v1/xshare/network/:id", async (c) => {
    await revokeNetwork(c.env, viewer(c), c.req.param("id"));
    return c.body(null, 204);
  });
  app.post("/api/v1/xshare/home/confirm", async (c) => {
    const home = await sharingHome(c.env, viewer(c));
    if (!home) throw absent();
    requireFreshReauth(c, "/settings/profile");
    const input = await cappedJson(c, confirm, 512);
    const result = await gatePost(
      "/xshare/v1/confirm-home",
      JSON.stringify({ ...input, email: home.user.email }),
    );
    if (result.status === 404) throw absent();
    if (result.status !== 204) throw unavailable();
    return c.body(null, 204);
  });
}
