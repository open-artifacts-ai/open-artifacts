// #5425: the Library Assistant. One prompt reads the member's pages and either
// answers with sources or returns a preview. Create saves exactly that preview.
import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type LibraryAskInput,
  type LibraryAskResult,
  type LibraryAudience,
  type LibraryCreateInput,
  type LibraryDraftFormat,
  type LibrarySource,
  type Member,
  newId,
  viewerPath,
} from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  authorizePage,
  libraryDestination,
  libraryPageMade,
  type RequestCaller,
  reserveLibraryPage,
} from "../page-reads/index.js";
import { getSummary, publish } from "../services/artifacts.js";
import { busOn } from "../services/bus.js";
import { docsCreationEnabled } from "../services/docs-available.js";
import { hmacSign, hmacVerify } from "../util/crypto.js";
import { resolveByokRoute } from "./byok.js";
import { isEligibleForHostedAi } from "./eligibility.js";
import { hostedAiAgentAttr } from "./identity.js";
import { draftFiles, type LibraryDraftBody } from "./library-preview.js";
import {
  runHostedAiTurn,
  SYNC_HTTP_MAX_STEPS,
  SYNC_HTTP_MAX_TOOL_CALLS,
  SYNC_HTTP_TOKEN_BUDGET,
  SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
} from "./loop.js";
import type { HostedAiMeter } from "./meter-types.js";
import { getAssistantDefaultModel } from "./model-policy.js";
import { getAssistantIdentity } from "./personalization.js";
import { wrapUntrustedContent } from "./tools.js";

const SOURCES_MAX = 5;

type Args = {
  env: Env;
  user: Member;
  caller: RequestCaller;
  exec?: Pick<ExecutionContext, "waitUntil">;
};

export function requireEligible(env: Env, user: Member) {
  if (!isEligibleForHostedAi(env, user))
    throw new ApiError("forbidden", "Only team members can use @Assistant.");
}

/** Whether this install can run a turn at all, and which pages it can make. */
export async function libraryAvailability({ env, user, exec }: Args) {
  requireEligible(env, user);
  const flags = await runtimeFlags(env, user, exec, { allowStale: false });
  const byokFlagOn = flags[AI_BYOK_FLAG] === true;
  const personalizationOn =
    flags[HOSTED_AI_FLAG] === true &&
    flags[AI_ASSISTANT_PERSONALIZATION_FLAG] === true;
  const frontierOn =
    flags[HOSTED_AI_FLAG] === true && flags[AI_FRONTIER_MODELS_FLAG] === true;
  let byokBlocked = false;
  let byokRoute: Awaited<ReturnType<typeof resolveByokRoute>> = null;
  try {
    byokRoute = await resolveByokRoute(env, flags);
  } catch (err) {
    if (err instanceof ApiError && err.code === "plan_read_only") {
      byokBlocked = true;
    } else {
      throw err;
    }
  }
  const available =
    !byokBlocked && (typeof env.AI?.run === "function" || byokRoute !== null);
  const [docs, assistantIdentity, modelPref] = await Promise.all([
    docsCreationEnabled(env, user, exec),
    personalizationOn
      ? getAssistantIdentity(env, user.id)
      : Promise.resolve(undefined),
    frontierOn
      ? getAssistantDefaultModel(env, user.id, { frontierOn: true })
      : Promise.resolve(undefined),
  ]);
  return {
    available,
    docs,
    slides: true,
    ...(byokFlagOn
      ? {
          byok: byokRoute
            ? { provider: byokRoute.provider, model: byokRoute.model }
            : null,
        }
      : {}),
    ...(assistantIdentity ? { assistant: assistantIdentity } : {}),
    ...(modelPref ? { defaultModel: modelPref.model } : {}),
  };
}

// The signature binds the preview to its author and its page id.
const signed = (userId: string, id: string, d: LibraryDraftBody) =>
  JSON.stringify([
    userId,
    id,
    d.format,
    d.title,
    d.content ?? null,
    d.slides?.map((s) => [s.title, s.text]) ?? null,
  ]);

export async function signPreview(
  env: Env,
  userId: string,
  preview: LibraryDraftBody,
  id: string = newId(),
) {
  return {
    ...preview,
    id,
    token: await hmacSign(
      await deriveKey(env, "oa:assistant-draft"),
      signed(userId, id, preview),
    ),
  };
}

/** Only pages the member can still open, and never private memory. */
async function sourcesOf(
  { env, caller }: Args,
  ids: readonly string[],
): Promise<LibrarySource[]> {
  const sources: LibrarySource[] = [];
  for (const id of new Set(ids)) {
    if (sources.length === SOURCES_MAX) break;
    try {
      const proof = await authorizePage(env, caller, id, "view");
      if (proof.sealed) continue;
      sources.push({ id, title: (await getSummary(env, proof)).title });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  }
  return sources;
}

export async function runLibraryAsk(
  args: Args & {
    input: LibraryAskInput;
    meter?: HostedAiMeter | null;
    now?: () => number;
  },
): Promise<LibraryAskResult> {
  const { env, user, caller, input, exec, meter, now } = args;
  requireEligible(env, user);
  const { docs } = await libraryAvailability(args);
  const formats: LibraryDraftFormat[] = [
    ...(docs ? (["doc"] as const) : []),
    "html",
    "slides",
  ];
  // Refused before the turn: a format nobody can save must not cost one.
  if (input.format && !formats.includes(input.format))
    throw new ApiError("bad_request", "That format isn’t available here.", {
      path: "format",
    });
  const turn = await runHostedAiTurn({
    env,
    user,
    caller,
    prompt: input.prompt,
    model: input.model,
    entryPoint: "library",
    previewFormats: formats,
    exec,
    meter,
    now,
    maxToolCalls: SYNC_HTTP_MAX_TOOL_CALLS,
    maxSteps: SYNC_HTTP_MAX_STEPS,
    wallClockBudgetMs: SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
    tokenBudget: SYNC_HTTP_TOKEN_BUDGET,
    contextLines: [
      "- Task: the user is in their Library. Answer their question, or prepare a new page.",
      "- Answer questions from pages you search and read. Open a page with get_artifact before relying on it. The pages you open are listed as sources under your answer, so leave links out of the text. If nothing matches, say no matching pages were found and suggest a more specific question.",
      "- When they ask you to make, draft, write or turn something into a page, deck, document or site, call preview_page once with the finished page. If it is unclear whether they want a page, answer first.",
      ...(env.ASSISTANT_AGENT && busOn(env)
        ? [
            "- When the user asks to reach one of their connected agents, use list_agents and send_message. Library messages are one-way: replies do not post back here automatically.",
          ]
        : []),
      input.format
        ? `- Use the ${input.format} format.`
        : `- Pick the format from the request. Available: ${formats.join(", ")}.`,
      ...(input.history?.length
        ? [
            "Earlier in this conversation, oldest first: " +
              wrapUntrustedContent(
                "library_conversation",
                JSON.stringify(input.history),
              ),
          ]
        : []),
    ],
  });
  const byokMeta =
    turn.payer === "byok" || turn.payer === "oa_fallback"
      ? {
          payer: turn.payer,
          ...(turn.fallbackReason
            ? { fallbackReason: turn.fallbackReason }
            : {}),
        }
      : {};
  const preview = turn.effects.preview;
  if (preview)
    return {
      reply: "",
      sources: [],
      draft: await signPreview(env, user.id, preview),
      model: turn.model,
      ...byokMeta,
    };
  if (turn.stoppedReason === "unavailable")
    throw new ApiError(
      "ai_unavailable",
      "Assistant couldn’t finish. Please try again.",
    );
  const sources = await sourcesOf(args, turn.effects.read ?? []);
  return {
    reply: turn.reply,
    sources,
    model: turn.model,
    ...(turn.connectorPrompt ? { connectorPrompt: turn.connectorPrompt } : {}),
    ...(docs && turn.stoppedReason === "completed"
      ? {
          saveable: await signPreview(
            env,
            user.id,
            answerPage(args, turn, sources),
          ),
        }
      : {}),
    ...byokMeta,
  };
}

/** The answer as a Doc, its sources linked underneath. */
export function answerPage(
  { env, input }: { env: Env; input: { prompt: string } },
  turn: { reply: string },
  sources: readonly LibrarySource[],
): LibraryDraftBody {
  const line = input.prompt.split(/\r?\n/, 1)[0].trim();
  const links = sources.map(
    (s) =>
      `- [${s.title.replace(/[[\]]/g, "")}](${appOrigin(env)}${viewerPath(s.id)})`,
  );
  return {
    format: "doc",
    title: line.length <= 80 ? line : `${line.slice(0, 77).trim()}...`,
    content: links.length
      ? `${turn.reply}\n\n## Sources\n\n${links.join("\n")}`
      : turn.reply,
  };
}

/**
 * Saves a preview as a private page. Repeating it returns the page it already
 * made, so a lost reply is safe to check by asking again.
 */
export async function createLibraryPage(
  args: Args & { input: LibraryCreateInput },
): Promise<{ id: string }> {
  const { env, user, exec, input } = args;
  requireEligible(env, user);
  const { id, token, spaceId, folderId, audience, ...draft } = input;
  if (
    !(await hmacVerify(
      await deriveKey(env, "oa:assistant-draft"),
      signed(user.id, id, draft),
      token,
    ))
  )
    throw new ApiError(
      "bad_request",
      "This preview can’t be saved. Revise it.",
    );
  if (await libraryPageMade(env, user.id, id)) return { id };
  // Checked now, not at preview time: the audience the user accepted must
  // still be the audience the page gets.
  const dest = await libraryDestination(env, user, { spaceId, folderId });
  const audienceChanged = (now?: LibraryAudience) =>
    new ApiError("conflict", "Who can access this page changed.", {
      reason: "audience_changed",
      ...(now ? { audience: now } : {}),
    });
  if (dest.audience !== audience) throw audienceChanged(dest.audience);
  await reserveLibraryPage(env, user.id, id);
  try {
    await publish(
      env,
      user,
      {
        id,
        title: draft.title,
        ...draftFiles(draft),
        visibility: "private",
        message: "Drafted with @Assistant",
        ...(folderId ? { folderId } : {}),
        ...(dest.spaceId !== user.id ? { spaceId: dest.spaceId } : {}),
      },
      hostedAiAgentAttr(HOSTED_AI_DEFAULT_MODEL),
      exec,
      "create",
      dest.guard ? { writeGuard: dest.guard } : {},
    );
  } catch (err) {
    // Two Creates raced: the other one made this page.
    if (await libraryPageMade(env, user.id, id)) return { id };
    // publish answers a refused write guard with "unauthorized"; the only
    // guard here is the audience one.
    if (dest.guard && err instanceof ApiError && err.code === "unauthorized")
      throw audienceChanged();
    throw err;
  }
  return { id };
}
