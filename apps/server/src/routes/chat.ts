/**
 * #3624 slice 1A: a page's chat with the agent behind it.
 *
 * GET lists the conversation, POST adds a person's message. Both follow the
 * page's access and its comment settings (or its own chat setting); a guest
 * may read but never write, so a guest never reaches an agent.
 */
import { ChatPostBodySchema, ChatSchema, isId } from "@oa/shared";
import type { Context } from "hono";
import { interactiveSession } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx, requestCaller } from "../http/middleware.js";
import { authorizePage } from "../page-reads/index.js";
import {
  chatOn,
  isPageChatEnabled,
  listChat,
  postChat,
} from "../services/chat.js";
import type { AppType } from "./index.js";

/** The page, the caller's level on it, and its row; chat off is a refusal here. */
export async function openChat(c: Context<AppEnv>) {
  const id = c.req.param("id") ?? "";
  if (!isId(id)) throw new ApiError("not_found", "Not found");
  const who = requestCaller(c);
  const proof = await authorizePage(c.env, who, id, "comments.read");
  const { level, artifact } = proof;
  if (!(await isPageChatEnabled(c.env, who, execCtx(c))) || !chatOn(artifact))
    throw new ApiError("chat_off", "Chat is off for this page");
  return { id, who, level, artifact, proof };
}

export function mountChat(app: AppType): void {
  app.get("/api/v1/artifacts/:id/chat", async (c) => {
    const { proof } = await openChat(c);
    return c.json(ChatSchema.parse(await listChat(c.env, proof)));
  });

  app.post("/api/v1/artifacts/:id/chat", async (c) => {
    const { who, artifact } = await openChat(c);
    // The body is checked before who may write, so a malformed request is the
    // same 400 for every caller the policy admits (as comments do).
    const body = await jsonBody(c, ChatPostBodySchema);
    // Writing needs a person: a signed-out visitor reads along, and the route
    // table turns this 404 into the 401 an anonymous write deserves.
    if (who.kind !== "user") throw new ApiError("not_found", "Not found");
    // #3624: what the shell's box sends counts as typed by that person, so only
    // a person in a browser may write it. A token or an agent grant would store
    // its words as the person's own; it gets the same 404 as elsewhere.
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    const msg = await postChat(
      c.env,
      artifact,
      {
        id: who.user.id,
        name: who.user.name ?? who.user.email,
        guest: isGuestRole(who.user.role),
      },
      body,
      undefined,
      who,
      execCtx(c),
    );
    if ("skipped" in msg)
      throw new ApiError("bad_request", "A message needs text");
    c.header("Cache-Control", "no-store");
    return c.json(msg, 201);
  });
}
