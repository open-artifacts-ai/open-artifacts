import { DesignElementIdSchema, DesignLabelSchema } from "@oa/shared";
import { z } from "zod";
import { capOfCaller, privateRevisionTarget } from "../auth/authz.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { toolConfig } from "../mcp/tool-defs.js";
import {
  authorizePage,
  mintHostedAiJobCaller,
  nativeCommandState,
  type RequestCaller,
} from "../page-reads/index.js";
import { getSummary } from "../services/artifacts.js";
import { unavailable } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";

// A field review cannot stand in for a component, layout or whole-board
// change. Refuse the entire inverse if any field cannot be shown exactly.
const safeLabel = DesignLabelSchema.refine(
  (v) =>
    !/[\p{Cc}\p{Cf}]|https?:\/\/|(?:Bearer\s+|-----BEGIN |[a-z0-9_-]{40,})/iu.test(
      v,
    ),
);
const inverse = z
  .array(
    z.strictObject({
      field: z.string().regex(/^element\.[0-9a-fA-F-]{36}$/),
      revision: z.uuid(),
      value: safeLabel,
    }),
  )
  .min(1)
  .max(8);
export const undoInput = toolConfig("design_undo").inputSchema.extend({
  version: z.int().min(2).max(999_999_999),
});

// Internal review data only. The model never receives labels, receipt
// material or the authority minted for the native command.
export async function previewLabelUndo(
  env: Env,
  who: RequestCaller,
  request: z.infer<typeof undoInput>,
) {
  try {
    return await readPreview(env, who, request);
  } catch {
    // Invalid receipts, hidden properties and revoked rights all look the
    // same to the proposal service. Never include a label in an error.
    throw unavailable();
  }
}

async function readPreview(
  env: Env,
  who: RequestCaller,
  request: z.infer<typeof undoInput>,
) {
  const parsed = undoInput.safeParse(request);
  if (!parsed.success || who.kind !== "user" || capOfCaller(who) !== null)
    throw unavailable();
  const { id, ...command } = parsed.data;
  const owner = who.user.id;
  const target = async () => {
    const actor = await mintHostedAiJobCaller(env, owner);
    if (
      !actor ||
      capOfCaller(actor.caller) !== null ||
      !(await runtimeFlags(env, actor.user, undefined, { allowStale: false }))[
        "design.enabled"
      ]
    )
      throw unavailable();
    const proof = await authorizePage(env, actor.caller, id, "publish");
    if (
      !privateRevisionTarget(actor.user, proof, true) ||
      (await getSummary(env, actor.caller, id)).shareCount !== 0
    )
      throw unavailable();
    return { proof, epoch: actor.sessionEpoch };
  };
  const { proof, epoch } = await target();
  const state = await nativeCommandState(
    env,
    proof,
    hostedAiAgentAttr(),
    command,
  );
  const snapshot = state.current;
  const native = snapshot?.native;
  if (
    !snapshot ||
    !native ||
    state.restored ||
    !state.prior ||
    snapshot.version < command.version
  )
    throw unavailable();
  const changes = inverse.parse(JSON.parse(state.prior.inverse));
  const seen = new Set<string>();
  const fields = changes.map(({ field, revision, value }) => {
    const layerId = DesignElementIdSchema.parse(field.slice("element.".length));
    const label = native.elements[layerId];
    if (
      seen.has(layerId) ||
      !label ||
      label.revision !== revision ||
      label.value === value
    )
      throw unavailable();
    seen.add(layerId);
    for (const page of native.layout.value) {
      for (const board of page.boards) {
        const layer = board.elements.find((e) => e.id === layerId);
        if (!layer) continue;
        if (layer.kind === "instance") throw unavailable();
        return {
          boardId: board.id,
          boardName: safeLabel.parse(board.name),
          layerId,
          kind: layer.kind,
          revision,
          before: value,
          after: safeLabel.parse(label.value),
        };
      }
    }
    throw unavailable();
  });
  const fresh = await target();
  if (
    fresh.epoch !== epoch ||
    fresh.proof.artifact.currentVersion !== snapshot.version
  )
    throw unavailable();
  return {
    currentVersion: snapshot.version,
    changeVersion: command.version,
    fields,
  };
}
