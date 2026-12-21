import { AgentStatusSchema } from "@oa/bus-protocol";
import {
  AI_ASSISTANT_WATCHES_FLAG,
  AI_TOOL_SEARCH_FLAG,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { billingOn } from "../billing/plan.js";
import { busOn } from "../services/bus.js";
import { assistant } from "./assistant-stub.js";
import { currentAuthor } from "./author-access.js";
import type { CatalogTool } from "./tool-catalog.js";
import {
  type HostedAiToolContext,
  type HostedAiToolOutcome,
  wrapUntrustedContent,
} from "./tools.js";
import { threadWatches } from "./watch-access.js";
import { watchReviewEnabled, watchSource } from "./watch-review.js";

export function isBusRead(name: string) {
  return name === "self" || name === "list_agents" || name === "following";
}

function available(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags,
  name: string,
) {
  if (name === "follow" || name === "unfollow")
    return !!(
      ctx.agent.hosted &&
      ctx.artifactId &&
      ctx.threadId &&
      ctx.watchTrigger &&
      billingOn(ctx.env) &&
      watchReviewEnabled(flags)
    );
  if (
    !flags[HOSTED_AI_FLAG] ||
    !flags[AI_TOOL_SEARCH_FLAG] ||
    (!isBusRead(name) && name !== "set_status")
  )
    return false;
  if (name === "following")
    return !!(
      ctx.artifactId &&
      ctx.threadId &&
      billingOn(ctx.env) &&
      flags[AI_ASSISTANT_WATCHES_FLAG]
    );
  return !!(
    ctx.bus &&
    !ctx.mention &&
    ctx.env.ASSISTANT_AGENT &&
    busOn(ctx.env)
  );
}

export function busToolDefinition(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags,
  t: CatalogTool,
): CatalogTool[] {
  if (t.registry !== "bus" || !available(ctx, flags, t.name)) return [];
  if (t.name === "follow" || t.name === "unfollow") {
    const description =
      t.name === "follow"
        ? "Request one watch in this private task. Supply one page ID or repository root. Only the owner can select the event, expiry and total credit cap in their Inbox."
        : "Request a stop for the only active watch of one page or repository in this private task. The owner must confirm. Use Settings for multiple matches.";
    return [
      {
        ...t,
        description,
        summary: description,
        schema: () => {
          const { artifact, target } = t.schema().properties as Record<
            string,
            unknown
          >;
          return {
            ...t.schema(),
            properties: {
              artifact,
              target: {
                ...(target as object),
                description: "Page ID or link, or repository owner/name.",
              },
            },
          };
        },
      },
    ];
  }
  const description =
    t.name === "set_status"
      ? "Report your own status on the member's bus roster for up to 15 minutes. Keep labels brief and free of private details. No notification or role change."
      : t.name === "following"
        ? "List active watches in this private page thread with event, source, expiry and credit limit."
        : t.name === "self"
          ? "Read your actual Assistant bus address, role and outbound scope."
          : "List live peers, their self-reported status and roles in scope. Set all to include away agents. Only live peers can receive a new message.";
  return [{ ...t, summary: description, description }];
}

const list = z.strictObject({ all: z.boolean().optional() });
const empty = z.strictObject({});
const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
export async function requestWatchReview(
  ctx: HostedAiToolContext,
  name: "follow" | "unfollow",
  raw: unknown,
): Promise<HostedAiToolOutcome> {
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (!available(ctx, flags, name) || ctx.effects.watchRequest) return denied;
    const source = watchSource(ctx.env, raw);
    if (!source) return denied;
    ctx.effects.watchRequest = {
      epoch: fresh.sessionEpoch,
      name,
      target: source.source,
    };
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          "No watch changed. Check your private Inbox for an eligible request. Do not claim a request was created.",
      },
    };
  } catch {
    return denied;
  }
}
export async function executeBusStatus(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const input = AgentStatusSchema.parse(args);
    const { fresh, flags } = await currentAuthor(ctx);
    if (!available(ctx, flags, "set_status") || fresh.caller.kind !== "user")
      return denied;
    const saved = await assistant(ctx.env, fresh.user.id).setBusStatus(
      fresh.user.id,
      input,
      fresh.sessionEpoch,
      ctx.artifactId,
    );
    return saved ? { ok: true, output: { reported: true } } : denied;
  } catch {
    return denied;
  }
}

export async function executeBusRead(
  ctx: HostedAiToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !isBusRead(name) ||
      !available(ctx, flags, name) ||
      fresh.caller.kind !== "user"
    )
      return denied;
    const { env, artifactId, threadId } = ctx;
    let result: unknown;
    if (name === "list_agents") {
      const input = list.parse(args);
      result = await assistant(env, fresh.user.id).listBusAgents(
        fresh.user.id,
        artifactId,
        input.all === true,
        true,
      );
    } else {
      empty.parse(args);
      if (name === "following") {
        if (!artifactId || !threadId) return denied;
        result = await threadWatches(env, fresh.caller, artifactId, threadId);
      } else {
        result = await assistant(env, fresh.user.id).busSelf(
          fresh.user.id,
          artifactId,
        );
      }
    }
    if (!result) return denied;
    const live = await currentAuthor(ctx);
    if (
      live.fresh.sessionEpoch !== fresh.sessionEpoch ||
      !available(ctx, live.flags, name)
    )
      return denied;
    return {
      ok: true,
      output: { content: wrapUntrustedContent(name, JSON.stringify(result)) },
    };
  } catch {
    return denied;
  }
}
