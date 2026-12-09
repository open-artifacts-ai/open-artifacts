import { CommentPictureReserveSchema } from "@oa/shared";
import { interactiveSession } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx, requestCaller } from "../http/middleware.js";
import { recheck } from "../page-reads/index.js";
import { getChatPicture, isPageChatEnabled } from "../services/chat.js";
import {
  getPicture,
  putPicture,
  reservePicture,
} from "../services/comment-pictures.js";
import { openChat } from "./chat.js";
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
  "cache-control": "private, max-age=300",
  "content-security-policy": "default-src 'none'",
} as const;

export function mountCommentPictures(app: AppType): void {
  mountPictures(app, "comment");
  mountPictures(app, "chat");
}
function mountPictures(app: AppType, kind: "chat" | "comment") {
  const chat = kind === "chat";
  const table = chat ? "chat_pictures" : "comment_pictures";
  const pictures = chat
    ? "/api/v1/artifacts/:id/chat/pictures"
    : "/api/v1/artifacts/:id/pictures";
  const picture = `${pictures}/:pictureId`;
  app.post(pictures, async (c) => {
    const { id } = chat ? await openChat(c) : await open(c, "comments.write");
    const input = await jsonBody(c, CommentPictureReserveSchema);
    if (chat && !interactiveSession(c))
      throw new ApiError("not_found", "Not found");
    const user = c.var.user;
    // Guests and signed-out visitors can't add pictures (yet). After the body
    // check, so every caller the policy admits answers a bad body the same.
    if (!user || isGuestRole(user.role))
      throw new ApiError("forbidden", "Log in as a member to add pictures");
    return c.json(
      await reservePicture(c.env, user, id, input, Date.now(), table),
      201,
    );
  });

  // Authorized by its signature alone (app.ts exempts the session and CSRF).
  app.put(picture, async (c) => {
    if (chat && !(await isPageChatEnabled(c.env, requestCaller(c), execCtx(c))))
      throw new ApiError("chat_off", "Chat is off for this page");
    const pic = await putPicture(
      c.env,
      c.req.param("id") ?? "",
      c.req.param("pictureId") ?? "",
      c.req.query("exp") ?? "",
      c.req.query("sig") ?? "",
      c.req.raw,
      Date.now(),
      table,
    );
    return c.json(pic, 200);
  });

  app.get(picture, async (c) => {
    const { id, who, artifact } = chat
      ? await openChat(c)
      : await open(c, "comments.read");
    const pictureId = c.req.param("pictureId") ?? "";
    const hit = chat
      ? await getChatPicture(c.env, id, pictureId)
      : await getPicture(
          c.env,
          id,
          pictureId,
          c.var.user?.id ?? null,
          interactiveSession(c) ? "browser" : "agent",
        );
    // #4201: recheck live comments.read before releasing bytes.
    try {
      await recheck(c.env, id, who, chat ? "chat.enabled" : "comments.enabled");
    } catch (e) {
      await hit.body.cancel().catch(() => {});
      throw e;
    }
    // #4201: prevent post-downgrade browser cache reuse on authenticated or non-public pictures.
    const noStore =
      chat || c.var.user != null || artifact.visibility !== "public";
    return new Response(hit.body, {
      status: 200,
      headers: {
        ...SERVED,
        ...(noStore ? { "cache-control": "private, no-store" } : {}),
        "content-type": hit.type,
        "content-length": String(hit.bytes),
      },
    });
  });
}
