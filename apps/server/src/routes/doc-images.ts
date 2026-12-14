import { isId } from "@oa/shared";
import type { Context } from "hono";
import { callerOf, requireUser } from "../auth/authz.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { getDocImage, uploadDocImage } from "../page-reads/index.js";
import { authorizeDocEdit } from "../services/doc-edit.js";
import type { AppType } from "./index.js";

const param = (c: Context<AppEnv>, name: string): string => {
  const id = c.req.param(name);
  if (!id || !isId(id)) throw new ApiError("not_found", "Not found");
  return id;
};

export function mountDocImages(app: AppType): void {
  const DOC_IMAGES = "/api/v1/artifacts/:id/doc/images";

  app.post(DOC_IMAGES, async (c) => {
    const user = requireUser(c);
    const artifactId = param(c, "id");
    // Editors and owners upload; so does an explicit Commenter when Suggesting
    // is on, to propose an image as a tracked suggestion (#4400 S3). Anyone
    // else gets what a direct edit gets.
    const who = callerOf(user);
    try {
      await authorizeDocEdit(c.env, who, user, artifactId, false, execCtx(c));
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "forbidden") throw e;
      await authorizeDocEdit(c.env, who, user, artifactId, true, execCtx(c));
    }
    const result = await uploadDocImage(c.env, artifactId, c.req.raw);
    return c.json(result, 201);
  });

  app.get(`${DOC_IMAGES}/:imageId`, async (c) => {
    const artifactId = param(c, "id");
    const imageId = param(c, "imageId");
    const { body, mime, size } = await getDocImage(c.env, artifactId, imageId);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Content-Length": String(size),
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  });
}
