import { AttachArtifactInputSchema, isId } from "@oa/shared";
import type { Context } from "hono";
import { caller, requireUser } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { attach, detach, listAttachments } from "../services/attachments.js";
import type { AppType } from "./index.js";

/**
 * #4363 document attachments. The route gate already answered 404 while
 * `artifacts.attachments` is off and checked read (GET) or edit (POST,
 * DELETE) on the page (ROUTE_POLICY); the service checks the attached page.
 */
const param = (c: Context<AppEnv>, name: string): string => {
  const id = c.req.param(name);
  if (!id || !isId(id)) throw new ApiError("not_found", "Not found");
  return id;
};

export function mountAttachments(app: AppType): void {
  const ATTACHMENTS = "/api/v1/artifacts/:id/attachments";
  app.get(ATTACHMENTS, async (c) =>
    c.json(await listAttachments(c.env, caller(c), param(c, "id"))),
  );
  app.post(ATTACHMENTS, async (c) => {
    requireUser(c);
    const input = await cappedJson(c, AttachArtifactInputSchema, JSON_BODY_MAX);
    const r = await attach(c.env, caller(c), param(c, "id"), input);
    return c.json(r.item, r.created ? 201 : 200);
  });
  app.delete(`${ATTACHMENTS}/:attachedId`, async (c) => {
    requireUser(c);
    await detach(c.env, caller(c), param(c, "id"), param(c, "attachedId"));
    return c.body(null, 204);
  });
}
