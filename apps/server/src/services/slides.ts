import {
  LIMITS,
  SLIDES_LIMITS,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlidesManifest,
  SlidesManifestSchema,
} from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";

const invalid = (message: string, reason: string, details?: unknown) =>
  new ApiError("bad_request", message, {
    path: SLIDES_MANIFEST_PATH,
    reason,
    details,
  });

export function checkSlidesManifestSize(size: number): void {
  if (size > SLIDES_LIMITS.manifestBytes)
    throw new ApiError(
      "too_large",
      `slides.json is ${size} bytes. Reduce it to ${SLIDES_LIMITS.manifestBytes} bytes or less and publish again.`,
      {
        path: SLIDES_MANIFEST_PATH,
        reason: "too_large",
        actual: size,
        limit: SLIDES_LIMITS.manifestBytes,
      },
    );
}

export function parseSlidesManifest(
  input: string | ArrayBuffer | Uint8Array,
): SlidesManifest {
  let data: unknown;
  try {
    const text =
      typeof input === "string"
        ? input
        : new TextDecoder("utf-8", { fatal: true }).decode(input);
    data = JSON.parse(text);
  } catch {
    throw invalid(
      "Save slides.json as valid UTF-8 JSON and publish again.",
      "invalid_slides_manifest",
    );
  }
  if (data && typeof data === "object") {
    const deck = data as Record<string, unknown>;
    for (const [field, limit] of [
      ["slides", SLIDES_LIMITS.slides],
      ["assets", LIMITS.filesPerVersion],
    ] as const) {
      const list = deck[field];
      if (Array.isArray(list) && list.length > limit)
        throw invalid(
          `slides.json lists ${list.length} ${field}. Reduce the count to ${limit} or less and publish again.`,
          "invalid_slides_manifest",
          { field, actual: list.length, limit },
        );
    }
  }
  const parsed = SlidesManifestSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(
      `Fix slides.json at ${issue?.path.join(".") || "the root"} and publish again. ${issue?.message ?? ""}`,
      "invalid_slides_manifest",
      parsed.error.issues.slice(0, 5),
    );
  }
  return parsed.data;
}

/** Consumes an object already obtained by the validated publish path or the
 * system indexer. This parser accepts neither an R2 binding nor a raw key. */
export async function consumeSlidesManifest(
  obj: R2ObjectBody,
): Promise<SlidesManifest> {
  try {
    checkSlidesManifestSize(obj.size);
  } catch (error) {
    await obj.body?.cancel().catch(() => {});
    throw error;
  }
  return parseSlidesManifest(await obj.arrayBuffer());
}

export const isSlidesEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (await runtimeFlags(env, flagUserOf(caller), ctx))["slides.enabled"];

/** Manual editing on native Slides requires BOTH `slides.enabled` and `slides.manual_edit` (#4232). */
export const isSlidesManualEditEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> => {
  const flags = await runtimeFlags(env, flagUserOf(caller), ctx);
  return (
    flags["slides.enabled"] === true && flags[SLIDES_MANUAL_EDIT_FLAG] === true
  );
};
