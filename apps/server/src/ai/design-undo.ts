import { DesignElementIdSchema, DesignLabelSchema } from "@oa/shared";
import { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { ownsArtifact } from "../auth/policy.js";
import type { Env } from "../env.js";
import { toolConfig } from "../mcp/tool-defs.js";
import {
  authorizePage,
  nativeCommandState,
  type RequestCaller,
} from "../page-reads/index.js";
import { requireDesignEnabled } from "../services/design-enabled.js";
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
export const undoInput = toolConfig("design_undo").inputSchema;

// Internal review data only. The model never receives labels, receipt
// material or the authority minted for the native command.
export async function previewLabelUndo(
  env: Env,
  who: RequestCaller,
  request: z.infer<typeof undoInput>,
) {
  const { id, ...command } = undoInput.parse(request);
  if (who.kind !== "user" || capOfCaller(who) !== null || command.version < 2)
    throw unavailable();
  await requireDesignEnabled(env, who);
  const proof = await authorizePage(env, who, id, "publish");
  if (!ownsArtifact(who.user, proof.artifact) || proof.sealed)
    throw unavailable();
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
  const fresh = await authorizePage(env, who, id, "publish");
  if (
    !ownsArtifact(who.user, fresh.artifact) ||
    fresh.sealed ||
    fresh.artifact.currentVersion !== snapshot.version
  )
    throw unavailable();
  return {
    currentVersion: snapshot.version,
    changeVersion: command.version,
    fields,
  };
}
