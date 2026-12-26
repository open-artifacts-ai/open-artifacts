import {
  AI_GUARDED_AUTHORING_FLAG,
  contentTypeFor,
  HOSTED_AI_FLAG,
  IdSchema,
  isTextContentType,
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

// Keep every path discoverable through get_artifact.
const maxFiles = 20;
const maxBytes = 128 * 1024;
const Slides = z.strictObject({
  format: z.literal("slides"),
  visibility: z.literal("private").optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: PublishToolInputSchema.shape.description,
  id: IdSchema.optional(),
  expectedVersion: z.int().positive().optional(),
  message: z.string().max(500).optional(),
  entry: z.string().min(1).max(256),
  files: z.record(z.string().min(1).max(256), z.string()),
  presenterNotes: PresenterNotesSchema.optional(),
});

export function slidesOn(flags: RuntimeFlags) {
  return flags[HOSTED_AI_FLAG] && flags[AI_GUARDED_AUTHORING_FLAG];
}
// Show the model the same minimal valid file in both tool catalogs and
// when it needs to repair a malformed bundle. Never echo files or notes.
export const slideBundleHint =
  'Use format slides, entry deck.html and files with up to 20 text strings. Omit content. Put HTML in files["deck.html"]. Include the entry and slides.json as a JSON string like {"schemaVersion":1,"assets":[],"slides":[{"id":"cover","title":"Intro","text":"","alt":[]}]}. Put private notes only in top-level presenterNotes keyed by slide ID.';
const revisionHint =
  " For revisions preserve paths and slide IDs, omit title, description, visibility and unchanged notes. Clear a note with an empty string before removing its slide in a later revision.";

export const slideDescription = ` ${slideBundleHint} Create privately.${revisionHint}`;
export const slideRevisionDescription = ` ${slideBundleHint}${revisionHint}`;

// Only input validation before any write can invite a corrected submission.
export class InvalidSlideBundle extends ApiError {
  constructor() {
    super("bad_request", slideBundleHint);
  }
}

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

// Models sometimes unpack JSON-valued strings and echo the HTML entry in
// content. Normalize only these equivalent representations, without editing
// the tool history. The canonical file, manifest and publish checks still run.
export function normalizeSlideBundle(raw: Record<string, unknown>) {
  const { files, entry, content } = raw;
  if (!files || typeof files !== "object" || Array.isArray(files)) return raw;
  const bundle = files as Record<string, unknown>;
  const manifest = bundle["slides.json"];
  const normalized = { ...raw };
  if (
    typeof entry === "string" &&
    /\.html$/i.test(entry) &&
    typeof content === "string" &&
    Object.hasOwn(bundle, entry) &&
    bundle[entry] === content
  )
    delete normalized.content;
  if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
    const encoded = JSON.stringify(manifest);
    if (
      new TextEncoder().encode(encoded).byteLength > maxBytes ||
      !SlidesManifestSchema.safeParse(manifest).success
    )
      throw new InvalidSlideBundle();
    normalized.files = { ...bundle, "slides.json": encoded };
  }
  return normalized;
}

// Notes go directly from the authorized storage read into the version write.
// Neither the model nor the tool result receives existing private notes.
export async function prepareSlides(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) {
  const { fresh, flags } = await currentAuthor(ctx);
  if (!slidesOn(flags)) throw unavailable();
  const { env } = ctx;
  const { caller, user } = fresh;
  const parsed = Slides.safeParse(normalizeSlideBundle(raw));
  if (!parsed.success) throw new InvalidSlideBundle();
  const input = parsed.data;
  if (
    Object.keys(input.files).length > maxFiles ||
    new TextEncoder().encode(JSON.stringify(input)).byteLength > maxBytes
  )
    throw new ApiError("too_large", "Slides need a smaller bundle.");
  if (
    Object.keys(input.files).some(
      (path) => !isTextContentType(contentTypeFor(path)),
    )
  )
    throw new ApiError("bad_request", "Slides require text files only.");
  let manifest: z.infer<typeof SlidesManifestSchema>;
  try {
    manifest = SlidesManifestSchema.parse(
      JSON.parse(input.files["slides.json"] ?? ""),
    );
  } catch {
    throw new InvalidSlideBundle();
  }
  if (
    !Object.hasOwn(input.files, input.entry) ||
    !/\.html$/i.test(input.entry) ||
    manifest.assets.some((path) => !Object.hasOwn(input.files, path))
  )
    throw new InvalidSlideBundle();
  await refuseMemoryWrite(
    env,
    user.id,
    memoryTargets("tool", "publish_artifact", { input }),
  );
  if (input.id) {
    if (
      !input.expectedVersion ||
      input.title !== undefined ||
      input.description !== undefined ||
      input.visibility !== undefined
    )
      throw new ApiError(
        "bad_request",
        "Supply the current version and omit title, description and visibility when revising a deck.",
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
          !isTextContentType(f.contentType),
      )
    )
      throw new ApiError(
        "bad_request",
        "Only complete text bundles from an Assistant deck can be revised here.",
      );
    const { notes } = await readPresenterNotes(env, caller, input.id, version);
    const ids = new Set(manifest.slides.map((s) => s.id));
    if (
      Object.entries(notes).some(
        ([id, text]) => text.length > 0 && !ids.has(id),
      )
    )
      throw new ApiError(
        "bad_request",
        "Keep all slides that have private notes.",
      );
    input.presenterNotes = { ...notes, ...input.presenterNotes };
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
  // An explicit empty string clears the old note. Prune after merging so
  // omitted notes survive and cleared slide IDs cannot block later edits.
  if (input.presenterNotes) {
    input.presenterNotes = PresenterNotesSchema.parse(
      Object.fromEntries(
        Object.entries(input.presenterNotes).filter(
          ([, text]) => text.length > 0,
        ),
      ),
    );
  }
  const plan = PublishToolInputSchema.parse(
    input.id ? input : { ...input, visibility: "private" },
  );
  return { plan, user };
}

export async function publishSlides(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) {
  const { plan, user } = await prepareSlides(ctx, raw);
  const result = await publish(
    ctx.env,
    user,
    plan,
    ctx.agent,
    ctx.exec,
    plan.id ? "version" : "any",
  );
  const { id, version, url } = result;
  ctx.effects.published.push({ id, version, url });
  return { ok: true, output: { id, version, url } };
}
