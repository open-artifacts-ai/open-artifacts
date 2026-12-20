import {
  AI_GUARDED_AUTHORING_FLAG,
  HOSTED_AI_FLAG,
  IdSchema,
  MAX_EDITS,
  PublishEditSchema,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { authorizePage, mintHostedAiJobCaller } from "../page-reads/index.js";
import { listVersions } from "../services/artifacts.js";
import type { HostedAiToolContext } from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

// The existing inline publishing surface stays unchanged when the extension
// is disabled. Neither settings nor file replacement fields are patch inputs.
export const EntryPatch = z.strictObject({
  id: IdSchema,
  expectedVersion: z.int().positive(),
  edits: z.array(PublishEditSchema).min(1).max(MAX_EDITS),
  message: z.string().max(500).optional(),
});

function enabled(flags: RuntimeFlags) {
  return flags[HOSTED_AI_FLAG] && flags[AI_GUARDED_AUTHORING_FLAG];
}

export function authoringTools(
  definitions: AiToolDefinition[],
  flags?: RuntimeFlags | null,
) {
  if (!flags || !enabled(flags)) return definitions;
  return definitions.map((tool) => {
    const fn = tool.function;
    if (fn.name !== "publish_artifact") return tool;
    const props = fn.parameters.properties as Record<string, unknown>;
    return {
      ...tool,
      function: {
        ...fn,
        description:
          fn.description +
          " For any existing page, read the current version and supply expectedVersion. For HTML, Markdown or code, prefer edits to preserve all other files. Each old string must match exactly once in order. With edits send only id, expectedVersion and an optional message. Never retry a conflict without reading the new version.",
        parameters: {
          ...fn.parameters,
          properties: {
            ...props,
            edits: {
              type: "array",
              minItems: 1,
              maxItems: MAX_EDITS,
              items: {
                type: "object",
                properties: {
                  old: { type: "string", minLength: 1 },
                  new: { type: "string" },
                },
                required: ["old", "new"],
                additionalProperties: false,
              },
            },
          },
        },
      },
    };
  });
}

export async function revisionAuthor(
  ctx: HostedAiToolContext,
  input: {
    id?: string;
    expectedVersion?: number;
    format?: string;
    edits?: unknown;
  },
) {
  if (input.id === undefined) return ctx.user;
  const { env, caller, user, exec } = ctx;
  const fresh = await mintHostedAiJobCaller(env, user.id);
  const unavailable = () => new ApiError("not_found", "Revision unavailable.");
  if (
    !fresh ||
    caller.kind !== "user" ||
    caller.user.id !== user.id ||
    !canConnect(user) ||
    !canConnect(caller.user) ||
    !canConnect(fresh.user)
  )
    throw unavailable();
  const flags = await runtimeFlags(env, fresh.user, exec, {
    allowStale: false,
  });
  if (!enabled(flags)) {
    if (input.edits !== undefined) throw unavailable();
    return user;
  }
  if (!input.expectedVersion)
    throw new ApiError(
      "bad_request",
      "Read the current page and supply expectedVersion before revising it.",
    );
  const proof = await authorizePage(env, caller, input.id, "publish");
  if (proof.sealed) throw unavailable();
  const live = await authorizePage(env, fresh.caller, input.id, "publish");
  if (live.sealed) throw unavailable();
  const current = live.artifact.currentVersion;
  if (current !== input.expectedVersion)
    throw new ApiError(
      "version_conflict",
      "Read the current version before applying edits.",
      { currentVersion: current },
    );
  if (input.edits === undefined) {
    const [version] = await listVersions(
      env,
      fresh.caller,
      input.id,
      current + 1,
    );
    if (!version || version.version !== current) throw unavailable();
    if (version.files.length !== 1)
      throw new ApiError(
        "bad_request",
        "Use edits to preserve the other files in this bundle.",
      );
    if (input.format !== undefined && input.format !== version.format)
      throw new ApiError("bad_request", "Keep the original page format.");
  }
  // The ordinary publisher rechecks access and atomically compares the version.
  return fresh.user;
}
