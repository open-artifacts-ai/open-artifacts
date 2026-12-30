import {
  ASSISTANT_AVATAR_MAX_BYTES,
  AssistantIdentityPatchSchema,
  isId,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import { requireEligible } from "../ai/library.js";
import {
  checkAssistantHandleAvailability,
  deleteAssistantAvatar,
  getAssistantAvatarObject,
  getAssistantIdentity,
  updateAssistantIdentity,
  uploadAssistantAvatar,
} from "../ai/personalization.js";
import { interactiveSession } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX, readCapped } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import type { AppType } from "./index.js";

const AVATAR_SERVE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-disposition": "inline",
  "content-security-policy": "default-src 'none'",
  "cache-control": "private, max-age=300",
} as const;

function ownerMember(c: Context<AppEnv>) {
  const user = c.var.user;
  if (!user) throw new ApiError("unauthorized", "Login required");
  if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
    throw new ApiError("forbidden", "Hosted AI is not available in an embed");
  }
  if (!interactiveSession(c)) {
    throw new ApiError(
      "forbidden",
      "Sign in from a browser to manage assistant identity.",
    );
  }
  requireEligible(c.env, user);
  return user;
}

/**
 * #6108: Per-member Assistant personalization routes, fail-closed behind
 * `[ai.assistant_personalization, agents.hosted_ai]` in ROUTE_POLICY (404 when off).
 */
export function mountAssistantIdentity(app: AppType): void {
  app.get(R.assistantIdentity, async (c) => {
    const user = ownerMember(c);
    return c.json(await getAssistantIdentity(c.env, user.id));
  });

  app.get(R.assistantIdentityHandle, async (c) => {
    const user = ownerMember(c);
    const handle = c.req.query("handle") ?? "";
    return c.json(
      await checkAssistantHandleAvailability(c.env, user.id, handle),
    );
  });

  app.patch(R.assistantIdentity, async (c) => {
    const user = ownerMember(c);
    const patch = await cappedJson(
      c,
      AssistantIdentityPatchSchema,
      JSON_BODY_MAX,
    );
    return c.json(await updateAssistantIdentity(c.env, user, patch));
  });

  app.put(R.assistantIdentityAvatar, async (c) => {
    const user = ownerMember(c);
    const raw = await readCapped(
      c,
      ASSISTANT_AVATAR_MAX_BYTES,
      "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.",
    );
    return c.json(await uploadAssistantAvatar(c.env, user, raw));
  });

  app.delete(R.assistantIdentityAvatar, async (c) => {
    const user = ownerMember(c);
    return c.json(await deleteAssistantAvatar(c.env, user));
  });

  app.get("/api/v1/assistant/avatars/:userId", async (c) => {
    ownerMember(c);
    const targetUserId = c.req.param("userId") ?? "";
    if (!isId(targetUserId)) throw new ApiError("not_found", "Not found");
    const rawV = c.req.query("v");
    let expectedVersion: number | undefined;
    if (rawV !== undefined) {
      if (!/^[1-9]\d{0,9}$/.test(rawV)) {
        throw new ApiError("not_found", "Not found");
      }
      expectedVersion = Number(rawV);
    }
    const obj = await getAssistantAvatarObject(
      c.env,
      targetUserId,
      expectedVersion,
    );
    const etag = `"${targetUserId}:${obj.version}"`;
    if (c.req.header("if-none-match") === etag) {
      await obj.body.cancel().catch(() => {});
      return new Response(null, {
        status: 304,
        headers: {
          ...AVATAR_SERVE_HEADERS,
          etag,
        },
      });
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...AVATAR_SERVE_HEADERS,
        "content-type": obj.type,
        "content-length": String(obj.bytes),
        etag,
      },
    });
  });
}
