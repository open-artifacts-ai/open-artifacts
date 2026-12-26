import {
  HostedAiAskInputSchema,
  HostedAiDraftInputSchema,
  IdSchema,
  LibraryAskInputSchema,
  LibraryCreateInputSchema,
  LibraryThreadPromoteSchema,
  LibraryThreadReadSchema,
  LibraryThreadSendSchema,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import { runHostedAiAsk, runHostedAiDraft } from "../ai/dispatch.js";
import {
  createLibraryPage,
  libraryAvailability,
  runLibraryAsk,
} from "../ai/library.js";
import {
  discardLibraryDraft,
  eraseLibraryThread,
  markLibraryRead,
  promoteLibraryThread,
  readLibraryThread,
  sendLibraryMessage,
  stopLibraryTurn,
} from "../ai/library-thread.js";
import { interactiveSession } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx, requestCaller } from "../http/middleware.js";
import { authorizePage, libraryDestination } from "../page-reads/index.js";
import { mountAiByok } from "./ai-byok.js";
import { mountAssistantGithub } from "./ai-github.js";
import type { AppType } from "./index.js";

const ARTIFACT_AI_ASK = "/api/v1/artifacts/:id/ai/ask";

function memberOf(c: Context<AppEnv>) {
  const user = c.var.user;
  if (!user) throw new ApiError("unauthorized", "Login required");
  if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
    throw new ApiError("forbidden", "Hosted AI is not available in an embed");
  }
  return {
    env: c.env,
    user,
    caller: requestCaller(c),
    exec: execCtx(c),
  };
}

// A conversation and a preview are bigger than the usual JSON body.
const ASK_BODY_MAX = 128 * 1024;
const CREATE_BODY_MAX = 512 * 1024;

function optionalId(value: string | undefined) {
  if (value === undefined) return undefined;
  const id = IdSchema.safeParse(value);
  if (!id.success) throw new ApiError("bad_request", "Invalid destination.");
  return id.data;
}

/** #5425: the Library Assistant. */
function mountLibraryAssistant(app: AppType): void {
  app.get(R.aiLibrary, async (c) =>
    c.json(await libraryAvailability(memberOf(c))),
  );
  app.post(R.aiLibrary, async (c) => {
    const who = memberOf(c);
    const input = await cappedJson(c, LibraryAskInputSchema, ASK_BODY_MAX);
    return c.json(await runLibraryAsk({ ...who, input }));
  });
  app.get(R.aiLibraryAudience, async (c) => {
    const who = memberOf(c);
    const { env, user } = who;
    await libraryAvailability(who);
    const { audience } = await libraryDestination(env, user, {
      spaceId: optionalId(c.req.query("spaceId")),
      folderId: optionalId(c.req.query("folderId")),
    });
    return c.json({ audience });
  });
  app.post(R.aiLibraryCreate, async (c) => {
    const who = memberOf(c);
    const input = await cappedJson(
      c,
      LibraryCreateInputSchema,
      CREATE_BODY_MAX,
    );
    return c.json(await createLibraryPage({ ...who, input }), 201);
  });
}

/** #5948: the lasting Library conversation. It is the member's own: a signed-in session only. */
function mountLibraryThread(app: AppType): void {
  const owner = (c: Context<AppEnv>) => {
    const who = memberOf(c);
    if (!interactiveSession(c))
      throw new ApiError("forbidden", "Sign in to use your conversation.");
    return who;
  };
  app.get(R.assistantThread, async (c) => {
    const before = Number(c.req.query("before"));
    return c.json(
      await readLibraryThread({
        ...owner(c),
        ...(Number.isSafeInteger(before) && before > 0 ? { before } : {}),
      }),
    );
  });
  app.delete(R.assistantThread, async (c) =>
    c.json(await eraseLibraryThread(owner(c))),
  );
  app.post(R.assistantThreadMessages, async (c) => {
    const who = owner(c);
    const input = await cappedJson(c, LibraryThreadSendSchema, ASK_BODY_MAX);
    return c.json(await sendLibraryMessage({ ...who, input }), 202);
  });
  app.post(R.assistantThreadStop, async (c) =>
    c.json(await stopLibraryTurn(owner(c))),
  );
  app.post(R.assistantThreadPromote, async (c) => {
    const who = owner(c);
    const input = await cappedJson(
      c,
      LibraryThreadPromoteSchema,
      JSON_BODY_MAX,
    );
    return c.json(await promoteLibraryThread({ ...who, input }), 201);
  });
  app.delete(R.assistantThreadDraft, async (c) => {
    const draftId = c.req.query("draftId") || undefined;
    const revRaw = c.req.query("revision");
    const draftRevision =
      revRaw !== undefined && revRaw !== "" ? Number(revRaw) : undefined;
    if (
      draftRevision !== undefined &&
      (!Number.isSafeInteger(draftRevision) || draftRevision < 1)
    ) {
      throw new ApiError("bad_request", "Invalid draft revision.");
    }
    return c.json(
      await discardLibraryDraft({ ...owner(c), draftId, draftRevision }),
    );
  });
  app.post(R.assistantThreadRead, async (c) => {
    const who = owner(c);
    const { seq } = await cappedJson(c, LibraryThreadReadSchema, JSON_BODY_MAX);
    return c.json(await markLibraryRead(who, seq));
  });
}

/**
 * Hosted built-in agent REST endpoints (#5211), both fail-closed behind
 * Quonfig `agents.hosted_ai` in ROUTE_POLICY (404 when off).
 */
export function mountAi(app: AppType): void {
  mountAssistantGithub(app);
  mountAiByok(app);
  mountLibraryAssistant(app);
  mountLibraryThread(app);
  // "Draft with AI": creates a v1 artifact/doc from a user prompt.
  app.post(R.aiDraft, async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
      throw new ApiError("forbidden", "Hosted AI is not available in an embed");
    }
    const input = await cappedJson(c, HostedAiDraftInputSchema, JSON_BODY_MAX);
    const result = await runHostedAiDraft({
      env: c.env,
      user,
      caller: requestCaller(c),
      input,
      exec: execCtx(c),
    });
    return c.json(result, 201);
  });

  // Live Docs "Ask Agent" / artifact invocation targeting @Assistant.
  app.post(ARTIFACT_AI_ASK, async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
      throw new ApiError("forbidden", "Hosted AI is not available in an embed");
    }
    const id = c.req.param("id") ?? "";
    const caller = requestCaller(c);
    const proof = await authorizePage(c.env, caller, id, "comments.write");
    const input = await cappedJson(c, HostedAiAskInputSchema, JSON_BODY_MAX);
    const result = await runHostedAiAsk({
      env: c.env,
      user,
      caller,
      proof,
      interactive: interactiveSession(c),
      input,
      exec: execCtx(c),
    });
    return c.json(result, 200);
  });
}
