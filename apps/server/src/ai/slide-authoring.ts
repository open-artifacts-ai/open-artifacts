import {
  AI_GUARDED_AUTHORING_FLAG,
  HOSTED_AI_FLAG,
  IdSchema,
  PresenterNotesSchema,
  PublishToolInputSchema,
  type RuntimeFlags,
  SlidesManifestSchema,
} from "@oa/shared";
import { z } from "zod";
import { capOfCaller, suspendedMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { ApiError } from "../http/errors.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import {
  authorizePage,
  readPresenterNotes,
  refuseMemoryWrite,
} from "../page-reads/index.js";
import { listVersions, publish } from "../services/artifacts.js";
import { currentAuthor, unavailable } from "./author-access.js";
import type { HostedAiToolContext } from "./tools.js";

const maxFiles = 24;
const maxBytes = 128 * 1024;
const Slides = z.strictObject({
  format: z.literal("slides"),
  visibility: z.literal("private").optional(),
  title: z.string().trim().min(1).max(200).optional(),
  id: IdSchema.optional(),
  expectedVersion: z.int().positive().optional(),
  message: z.string().max(500).optional(),
  entry: z.string().min(1).max(256),
  files: z.record(z.string().min(1).max(256), z.string()),
  presenterNotes: PresenterNotesSchema.optional(),
});

export function slidesOn(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags["slides.enabled"]
  );
}
export const slideDescription =
  " For slides supply format slides, entry (HTML path), files (all UTF-8 paths, including slides.json with schemaVersion 1, assets and slides with id, title, text, alt string array), and optional presenterNotes keyed by slide ID. Keep notes out of files. Create privately. Only revise text-only Assistant decks. Omit title and visibility on revisions. Preserve paths and IDs. Omit unchanged notes.";
export const slideFields = {
  format: {
    type: "string",
    enum: ["doc", "markdown", "html", "code", "slides"],
  },
  entry: { type: "string", maxLength: 256 },
  files: {
    type: "object",
    minProperties: 2,
    maxProperties: maxFiles,
    description: "Complete Slides bundle, up to 128 KiB.",
    additionalProperties: { type: "string" },
  },
  presenterNotes: {
    type: "object",
    description:
      "Private speaker notes by slide ID. Only editors can read them.",
    additionalProperties: { type: "string" },
  },
};

// Notes go directly from the authorized storage read into the version write.
// Neither the model nor the tool result receives existing private notes.
export async function publishSlides(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) {
  const { fresh, flags } = await currentAuthor(ctx);
  if (!slidesOn(flags)) throw unavailable();
  const { env } = ctx;
  const { caller, user } = fresh;
  const input = Slides.parse(raw);
  if (
    Object.keys(input.files).length > maxFiles ||
    new TextEncoder().encode(JSON.stringify(input)).byteLength > maxBytes
  )
    throw new ApiError("too_large", "Slides need a smaller bundle.");
  let manifest: z.infer<typeof SlidesManifestSchema>;
  try {
    manifest = SlidesManifestSchema.parse(
      JSON.parse(input.files["slides.json"] ?? ""),
    );
  } catch {
    throw new ApiError("bad_request", "Supply a valid slides.json.");
  }
  if (
    !Object.hasOwn(input.files, input.entry) ||
    !/\.html?$/i.test(input.entry) ||
    manifest.assets.some((path) => !Object.hasOwn(input.files, path))
  )
    throw new ApiError(
      "bad_request",
      "Include the HTML entry and every slide asset.",
    );
  await refuseMemoryWrite(
    env,
    user.id,
    memoryTargets("tool", "publish_artifact", { input }),
  );
  if (input.id) {
    if (
      !input.expectedVersion ||
      input.title !== undefined ||
      input.visibility !== undefined
    )
      throw new ApiError(
        "bad_request",
        "Supply the current version and omit title and visibility when revising a deck.",
      );
    const proof = await authorizePage(env, caller, input.id, "publish");
    if (proof.sealed) throw unavailable();
    const version = proof.artifact.currentVersion;
    if (input.expectedVersion !== version)
      throw new ApiError(
        "version_conflict",
        "Read the current deck before revising.",
        { currentVersion: version },
      );
    const [head] = await listVersions(env, caller, input.id, version + 1);
    // Manual edits may coalesce within one version. A published Assistant
    // version cannot coalesce, so the version comparison fences the read.
    if (
      !head ||
      head.version !== version ||
      head.format !== "slides" ||
      !head.agent?.hosted ||
      head.entry !== input.entry ||
      head.files.some(
        (f) =>
          !Object.hasOwn(input.files, f.path) ||
          !/^text\/|^application\/(json|javascript)$/.test(f.contentType),
      )
    )
      throw new ApiError(
        "bad_request",
        "Only complete text bundles from an Assistant deck can be revised here.",
      );
    const { notes } = await readPresenterNotes(env, caller, input.id, version);
    const ids = new Set(manifest.slides.map((s) => s.id));
    if (Object.keys(notes).some((id) => !ids.has(id)))
      throw new ApiError(
        "bad_request",
        "Keep all slides that have private notes.",
      );
    input.presenterNotes = PresenterNotesSchema.parse({
      ...notes,
      ...input.presenterNotes,
    });
  } else if (
    !input.title ||
    input.expectedVersion !== undefined ||
    !orgCan(user, "artifact.create", {
      cap: capOfCaller(caller),
      suspended: suspendedMember(user),
    })
  ) {
    throw new ApiError(
      "bad_request",
      "A new deck requires creation access and a title. Omit expectedVersion.",
    );
  }
  const plan = PublishToolInputSchema.parse(
    input.id ? input : { ...input, visibility: "private" },
  );
  const result = await publish(
    env,
    user,
    plan,
    ctx.agent,
    ctx.exec,
    input.id ? "version" : "any",
  );
  const { id, version, url } = result;
  ctx.effects.published.push({ id, version, url });
  return { ok: true, output: { id, version, url } };
}
