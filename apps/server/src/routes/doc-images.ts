import { isId } from "@oa/shared";
import type { Context } from "hono";
import { requireUser } from "../auth/authz.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { getDocImage, uploadDocImage } from "../page-reads/index.js";
import type { AppType } from "./index.js";

const param = (c: Context<AppEnv>, name: string): string => {
  const id = c.req.param(name);
  if (!id || !isId(id)) throw new ApiError("not_found", "Not found");
  return id;
};

export function mountDocImages(app: AppType): void {
  const DOC_IMAGES = "/api/v1/artifacts/:id/doc/images";

  app.post(DOC_IMAGES, async (c) => {
    requireUser(c);
    const artifactId = param(c, "id");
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
