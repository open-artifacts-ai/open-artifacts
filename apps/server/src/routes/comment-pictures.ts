import { CommentPictureReserveSchema } from "@oa/shared";
import { interactiveSession } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { recheck } from "../page-reads/index.js";
import {
  getPicture,
  putPicture,
  reservePicture,
} from "../services/comment-pictures.js";
import { open } from "./comments.js";
import type { AppType } from "./index.js";

// Pictures on comments (#2508). Reserve like writing a comment (members and
// agents, never a guest or a signed-out visitor); the signed PUT stores the
// checked bytes; the GET serves them to whoever may read the page's comments,
// checked on every request.

/** What a served picture must never be: the type is the server's, the browser may not sniff or run it. */
const SERVED = {
  "x-content-type-options": "nosniff",
  "content-disposition": "inline",
  // #4201: never allow browser cache reuse after a page goes private or comments turn off.
  "cache-control": "private, no-store",
  "content-security-policy": "default-src 'none'",
} as const;

export function mountCommentPictures(app: AppType): void {
  const pictures = "/api/v1/artifacts/:id/pictures";
  const picture = `${pictures}/:pictureId`;
  app.post(pictures, async (c) => {
    const { id } = await open(c, "comments.write");
    const input = await jsonBody(c, CommentPictureReserveSchema);
    const user = c.var.user;
    // Guests and signed-out visitors can't add pictures (yet). After the body
    // check, so every caller the policy admits answers a bad body the same.
    if (!user || isGuestRole(user.role))
      throw new ApiError("forbidden", "Log in as a member to add pictures");
    return c.json(await reservePicture(c.env, user, id, input), 201);
  });

  // Authorized by its signature alone (app.ts exempts the session and CSRF).
  app.put(picture, async (c) => {
    const pic = await putPicture(
      c.env,
      c.req.param("id") ?? "",
      c.req.param("pictureId") ?? "",
      c.req.query("exp") ?? "",
      c.req.query("sig") ?? "",
      c.req.raw,
    );
    return c.json(pic, 200);
  });

  app.get(picture, async (c) => {
    const { id, who } = await open(c, "comments.read");
    const pictureId = c.req.param("pictureId") ?? "";
    const hit = await getPicture(
      c.env,
      id,
      pictureId,
      c.var.user?.id ?? null,
      interactiveSession(c) ? "browser" : "agent",
    );
    // #4201: recheck live comments.read before releasing bytes.
    try {
      await recheck(c.env, id, who, "comments.enabled");
    } catch (e) {
      await hit.body.cancel().catch(() => {});
      throw e;
    }
    return new Response(hit.body, {
      status: 200,
      headers: {
        ...SERVED,
        "content-type": hit.type,
        "content-length": String(hit.bytes),
      },
    });
  });
}
