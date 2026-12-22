import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  DESIGN_FIELDS,
  DesignAppearanceSchema,
  DesignApplyChangesSchema,
  DesignApplyToolSchema,
  DesignFieldSchema,
  DesignLabelSchema,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { ApiError } from "../http/errors.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer } from "../mcp/server.js";
import { authorizePage, refuseMemoryWrite } from "../page-reads/index.js";
import { inspectDesign } from "../services/design.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext } from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

const appearance = DesignAppearanceSchema.pick({
  gap: true,
  padding: true,
  radius: true,
  fontSize: true,
  fill: true,
  color: true,
}).strict();
const change = z.strictObject({
  field: z.union([
    DesignFieldSchema,
    z.string().regex(/^(element|appearance)\.[0-9a-fA-F-]{36}$/),
  ]),
  revision: z.uuid().nullable(),
  value: z.union([z.string().max(160), z.int(), appearance]),
});
const preview = z.strictObject({
  mode: z.literal("preview"),
  id: DesignApplyToolSchema.shape.id,
  baseVersion: z.int().min(1).max(999_999_999),
  changes: z.array(change).min(1).max(8),
});
const apply = z.strictObject({
  mode: z.literal("apply"),
  id: DesignApplyToolSchema.shape.id,
  previewId: DesignApplyToolSchema.shape.requestId,
});
const args = z.discriminatedUnion("mode", [preview, apply]);
const { $schema: _, ...parameters } = z.toJSONSchema(
  preview.partial({ baseVersion: true, changes: true }).extend({
    mode: z.enum(["preview", "apply"]),
    previewId: z.uuid().optional(),
  }),
  { target: "draft-7", io: "input" },
);
const definition: AiToolDefinition = {
  type: "function",
  function: {
    name: "design_apply",
    description:
      "Inspect a Design first. Preview up to eight requested field changes with mode preview, id, baseVersion, changes [{field,revision,value}]. Use inspected sample fields or native element.<id> labels and appearance.<id> style patches. Only after checking the preview, apply exactly that edit with mode apply, id and previewId in the same turn. Never treat a preview as a saved edit.",
    parameters,
  },
};
function enabled(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags[AI_WORKSPACE_READS_FLAG] &&
    flags["design.enabled"]
  );
}
export function designTools(flags: RuntimeFlags) {
  return enabled(flags) ? [definition] : [];
}

// One server-owned, single-use preview per turn. The model cannot replace the
// changes, submit its own request ID, or carry a preview to another turn.
const previews = new WeakMap<
  HostedAiToolContext,
  {
    id: string;
    owner: string;
    epoch: number;
    command: z.infer<typeof DesignApplyChangesSchema>;
  }
>();
const changed = () =>
  new ApiError(
    "version_conflict",
    "Inspect the current Design and preview the changes again.",
  );
export async function designWrite(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) {
  // Consume the prior preview even when the caller or flags have changed.
  const pending = previews.get(ctx);
  previews.delete(ctx);
  const { env } = ctx;
  const { fresh, flags } = await currentAuthor(ctx);
  if (
    !enabled(flags) ||
    !ctx.agent.hosted ||
    capOfCaller(ctx.caller) !== null ||
    capOfCaller(fresh.caller) !== null
  )
    throw unavailable();
  const input = args.parse(raw);
  const { id } = input;
  const { caller, user } = fresh;
  await refuseMemoryWrite(
    env,
    user.id,
    memoryTargets("tool", "design_apply", { input: { id } }),
  );
  const proof = await authorizePage(env, caller, id, "publish");
  if (proof.sealed) throw unavailable();
  if (input.mode === "apply") {
    if (
      !pending ||
      pending.id !== id ||
      pending.owner !== user.id ||
      pending.epoch !== fresh.sessionEpoch ||
      pending.command.requestId !== input.previewId ||
      pending.command.baseVersion !== proof.artifact.currentVersion
    )
      throw changed();
    let claimed = false;
    let receipt: { id: string; version: number; url: string } | undefined;
    const server = createServer({
      env,
      user,
      sessionEpoch: fresh.sessionEpoch,
      agent: ctx.agent,
      exec: ctx.exec,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      assistantDesign: {
        async claim(target, command) {
          if (
            claimed ||
            target !== id ||
            JSON.stringify(command) !== JSON.stringify(pending.command)
          )
            throw changed();
          claimed = true;
          const current = await currentAuthor(ctx);
          if (
            !enabled(current.flags) ||
            current.fresh.user.id !== pending.owner ||
            current.fresh.sessionEpoch !== pending.epoch ||
            capOfCaller(current.fresh.caller) !== null
          )
            throw unavailable();
          return current.fresh.caller;
        },
        committed({ version, url }) {
          // Account for the saved version even if response formatting fails.
          receipt = { id, version, url };
          ctx.effects.published.push(receipt);
        },
      },
    });
    await callRegisteredTool(server, "design_apply", {
      id,
      ...pending.command,
    });
    if (!receipt) throw changed();
    return { ...receipt, applied: true };
  }
  const snapshot = await inspectDesign(env, caller, id);
  if (snapshot.version !== input.baseVersion) throw changed();
  const seen = new Set<string>();
  const diff = input.changes.map(({ field, value, revision }) => {
    if (seen.has(field))
      throw new ApiError("bad_request", "Preview each field only once.");
    seen.add(field);
    const sample = DesignFieldSchema.safeParse(field);
    if (sample.success) {
      const existing = snapshot.fields[sample.data];
      if (snapshot.native || existing.revision !== revision) throw changed();
      return {
        field,
        revision,
        before: existing.value,
        value: DESIGN_FIELDS[sample.data].parse(value),
      };
    }
    const layer = field.split(".")[1];
    const native = snapshot.native;
    if (
      !native ||
      !layer ||
      !native.layout.value.some((page) =>
        page.boards.some((b) =>
          b.elements.some((e) => e.id === layer && e.kind !== "instance"),
        ),
      )
    )
      throw changed();
    if (field.startsWith("element.")) {
      const existing = native.elements[layer];
      if (
        !existing ||
        existing.value === null ||
        existing.revision !== revision
      )
        throw changed();
      return {
        field,
        revision,
        before: existing.value,
        value: DesignLabelSchema.parse(value),
      };
    }
    const existing = native.appearance?.[layer];
    const patch = appearance.parse(value);
    if (!Object.keys(patch).length || (existing?.revision ?? null) !== revision)
      throw changed();
    const before = Object.fromEntries(
      Object.keys(patch).map((k) => [
        k,
        existing?.value?.[k as keyof typeof patch] ?? null,
      ]),
    );
    return { field, revision, before, value: patch, merge: true };
  });
  const command = DesignApplyChangesSchema.parse({
    requestId: crypto.randomUUID(),
    baseVersion: snapshot.version,
    changes: diff.map(({ before: _, ...rest }) => rest),
  });
  previews.set(ctx, { id, owner: user.id, epoch: fresh.sessionEpoch, command });
  return {
    id,
    baseVersion: snapshot.version,
    previewId: command.requestId,
    applied: false,
    diff,
  };
}
